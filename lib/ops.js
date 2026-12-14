'use strict';
/**
 * ops.js — the Reflex Code operation protocol.
 *
 * The model answers with ONE JSON object:
 *   { "plan": "...", "ops": [ ... ], "done": false, "message": "..." }
 *
 *   write   { op, path, content }          create/overwrite a whole file
 *   create  { op, path, content }          create a NEW file (fails if it exists)
 *   edit    { op, path, find, replace }    `find` must occur exactly once
 *   delete  { op, path }                   delete one file
 *   read    { op, path }                   no change; content comes back
 *                                          in the results message
 *   search  { op, pattern, path? }         grep the project; matches come
 *                                          back as file:line in results
 *   run     { op, command }                shell command in project root
 *
 * Safety, enforced HERE (never trusted to the model):
 *  - every path is resolved inside the project root; absolute
 *    paths, `..` escapes and writes into .git/.forge/node_modules
 *    are rejected;
 *  - `run` commands pass a destructive-pattern denylist and run
 *    with a timeout, in the project root only;
 *  - extraction tolerates code fences / surrounding prose, and a
 *    repair pass fixes the classic raw-newlines-inside-strings
 *    JSON breakage before giving up.
 */
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { readForModel, walk } = require('./snapshot');

const PROTECTED_DIRS = new Set(['.git', '.forge', 'node_modules']);
const RUN_TIMEOUT_MS = 120000;
const RUN_OUTPUT_CAP = 8000;
const RUN_DENY = [
  /\bsudo\b/,
  /\brm\s+(-[a-z]*\s+)*\//, // rm ... / (rooted target)
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(~|\$HOME|\.\.)\b/,
  /\bmkfs\b/,
  /\bdd\s+[^|]*\bof=\/dev\//,
  /\b(shutdown|reboot|halt|poweroff)\b/,
  /\|\s*(sh|bash|zsh)\b/, // curl ... | sh
  /:\(\)\s*\{/, // fork bomb
  />\s*\/dev\/sd[a-z]/,
];

/* ---------------- extraction ---------------- */

/** Find the first balanced {...} block, respecting strings. */
function firstJsonBlock(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** Escape raw control characters inside string literals — the
 * repair for models that emit literal newlines inside strings. */
function repairControlChars(s) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === '\\') { out += ch; esc = true; continue; }
      if (ch === '"') { out += ch; inStr = false; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') inStr = true;
    out += ch;
  }
  return out;
}

function parseReply(text) {
  if (typeof text !== 'string') throw new Error('reply was not text');
  const block = firstJsonBlock(text);
  if (!block) throw new Error('no JSON object found in the reply');
  try {
    return JSON.parse(block);
  } catch (firstErr) {
    try {
      return JSON.parse(repairControlChars(block));
    } catch (_) {
      throw new Error('JSON parse failed: ' + firstErr.message);
    }
  }
}

/* ---------------- validation ---------------- */

function safeResolve(root, rel) {
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('op is missing its path');
  if (path.isAbsolute(rel)) throw new Error('absolute paths are not allowed: ' + rel);
  const resolved = path.resolve(root, rel);
  const relToRoot = path.relative(root, resolved);
  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    throw new Error('path escapes the project: ' + rel);
  }
  const firstSeg = relToRoot.split(path.sep)[0];
  if (PROTECTED_DIRS.has(firstSeg)) {
    throw new Error('path is inside a protected directory (' + firstSeg + '): ' + rel);
  }
  return { resolved, rel: relToRoot };
}

function validatePlan(obj, root) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('reply JSON is not an object');
  }
  const ops = obj.ops === undefined ? [] : obj.ops;
  if (!Array.isArray(ops)) throw new Error('"ops" must be an array');
  const checked = ops.map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new Error('op #' + i + ' is not an object');
    const kind = String(raw.op || '').toLowerCase();
    switch (kind) {
      case 'write': {
        const { rel } = safeResolve(root, raw.path);
        if (typeof raw.content !== 'string') throw new Error('op #' + i + ' (write) needs string "content"');
        return { op: 'write', path: rel, content: raw.content };
      }
      case 'create': {
        const { rel } = safeResolve(root, raw.path);
        if (typeof raw.content !== 'string') throw new Error('op #' + i + ' (create) needs string "content"');
        return { op: 'create', path: rel, content: raw.content };
      }
      case 'edit': {
        const { rel } = safeResolve(root, raw.path);
        if (typeof raw.find !== 'string' || !raw.find) throw new Error('op #' + i + ' (edit) needs a non-empty "find"');
        if (typeof raw.replace !== 'string') throw new Error('op #' + i + ' (edit) needs string "replace"');
        return { op: 'edit', path: rel, find: raw.find, replace: raw.replace };
      }
      case 'delete': {
        const { rel } = safeResolve(root, raw.path);
        return { op: 'delete', path: rel };
      }
      case 'read': {
        const { rel } = safeResolve(root, raw.path);
        return { op: 'read', path: rel };
      }
      case 'search': {
        const pattern = typeof raw.pattern === 'string' ? raw.pattern :
          (typeof raw.query === 'string' ? raw.query : '');
        if (!pattern) throw new Error('op #' + i + ' (search) needs a non-empty "pattern"');
        const out = { op: 'search', pattern };
        if (raw.path !== undefined && raw.path !== null && raw.path !== '') {
          out.path = safeResolve(root, raw.path).rel;
        }
        return out;
      }
      case 'run': {
        if (typeof raw.command !== 'string' || !raw.command.trim()) {
          throw new Error('op #' + i + ' (run) needs a "command"');
        }
        for (const re of RUN_DENY) {
          if (re.test(raw.command)) throw new Error('op #' + i + ' (run) command is blocked by the Reflex Code safety denylist');
        }
        return { op: 'run', command: raw.command };
      }
      default:
        throw new Error('op #' + i + ' has unknown op type: ' + String(raw.op));
    }
  });
  return {
    plan: typeof obj.plan === 'string' ? obj.plan : '',
    message: typeof obj.message === 'string' ? obj.message : '',
    done: obj.done === true,
    ops: checked,
  };
}

/* ---------------- application ---------------- */

/* Env scrub for model-driven `run` commands (Axis5): the shell
 * inherits PATH/HOME/etc. so builds work, but NEVER credential-
 * shaped variables — same rule as agent/executor.js scrubEnv,
 * plus DATABASE_URL/PRIVATE. Without this, `env` in a run op
 * would print the user's Reflex API key back to the model. */
function scrubEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|DATABASE_URL|PRIVATE)/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}

function shellFor(command, platform) {
  return (platform || process.platform) === 'win32'
    ? { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command] }
    : { cmd: '/bin/sh', args: ['-c', command] };
}

/* Kill the WHOLE process tree, not just the shell: a timed-out
 * `npm test` whose grandchild server survives keeps the port and
 * poisons every later run (and on Windows cmd.exe children are
 * not killed with the parent at all). POSIX: own process group,
 * SIGTERM then SIGKILL. Windows: taskkill /T /F. */
function killTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    try { execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {}); } catch (_) {}
    try { child.kill(); } catch (_) {}
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch (_) {
    try { child.kill('SIGTERM'); } catch (_) {}
  }
  const t = setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {}
  }, 1500);
  if (t.unref) t.unref();
}

/* Spawn with timeout + output cap + tree kill. Resolves
 * {code, out, timedOut} — timedOut is distinct from a failing
 * exit code so callers/model never read a timeout as a test
 * failure (or vice versa). */
function spawnTimed(cmd, args, opts) {
  opts = opts || {};
  const timeoutMs = opts.timeoutMs || RUN_TIMEOUT_MS;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd, env: opts.env || scrubEnv(),
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (e) {
      return resolve({ code: 1, out: String(e && e.message || e), timedOut: false });
    }
    let out = '';
    let timedOut = false;
    let overflow = false;
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (out.length > RUN_OUTPUT_CAP) out = out.slice(0, RUN_OUTPUT_CAP) + '\n[output truncated]';
      resolve({ code, out, timedOut, overflow });
    };
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const onData = (d) => {
      out += d;
      if (out.length > 4 * 1024 * 1024 && !overflow) { overflow = true; killTree(child); }
    };
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);
    child.on('error', (e) => { out += String(e && e.message || e); finish(1); });
    child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
  });
}

function runCommand(root, command, timeoutMs) {
  const sh = shellFor(command);
  return spawnTimed(sh.cmd, sh.args, { cwd: root, timeoutMs });
}

const SEARCH_MATCH_CAP = 100;
const SEARCH_LINE_CAP = 240;

function searchProject(root, pattern, scopeRel) {
  let regex;
  try {
    regex = new RegExp(pattern);
  } catch (_) {
    regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  }
  const matches = [];
  for (const f of walk(root)) {
    if (scopeRel && f.rel !== scopeRel && !f.rel.startsWith(scopeRel + path.sep)) continue;
    let r;
    try { r = readForModel(root, f.rel); } catch (_) { continue; }
    if (r.binary) continue;
    const lines = r.text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      regex.lastIndex = 0;
      if (regex.test(lines[i])) {
        let line = lines[i];
        if (line.length > SEARCH_LINE_CAP) line = line.slice(0, SEARCH_LINE_CAP) + '…';
        matches.push(f.rel + ':' + (i + 1) + ': ' + line);
        if (matches.length >= SEARCH_MATCH_CAP) return { matches, capped: true };
      }
    }
  }
  return { matches, capped: false };
}

/**
 * Apply one validated op. Returns a result string for the log
 * and the results message. Throws on failure (the loop stops
 * the round and feeds the error back to the model).
 */
async function applyOp(root, op) {
  if (op.op === 'run') {
    const r = await runCommand(root, op.command, op.timeoutMs);
    return 'ran `' + op.command + '` -> ' +
      (r.timedOut ? 'TIMED OUT (killed with its whole process tree; split the command or raise the timeout, do not just rerun it)' : 'exit ' + r.code) +
      (r.out ? '\n' + r.out : '');
  }
  if (op.op === 'search') {
    const scope = op.path ? safeResolve(root, op.path).resolved : null;
    void scope;
    const r = searchProject(root, op.pattern, op.path || null);
    return 'search /' + op.pattern + '/' + (op.path ? ' in ' + op.path : '') +
      ' -> ' + r.matches.length + ' match' + (r.matches.length === 1 ? '' : 'es') +
      (r.capped ? ' (capped)' : '') + (r.matches.length ? '\n' + r.matches.join('\n') : '');
  }
  const { resolved } = safeResolve(root, op.path || '');
  switch (op.op) {
    case 'write': {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      const existed = fs.existsSync(resolved);
      fs.writeFileSync(resolved, op.content, 'utf8');
      return (existed ? 'overwrote ' : 'created ') + op.path + ' (' + op.content.length + ' chars)';
    }
    case 'create': {
      if (fs.existsSync(resolved)) throw new Error('create failed: file already exists: ' + op.path);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, op.content, 'utf8');
      return 'created ' + op.path + ' (' + op.content.length + ' chars)';
    }
    case 'edit': {
      const cur = fs.readFileSync(resolved, 'utf8');
      const first = cur.indexOf(op.find);
      if (first < 0) {
        const tokens = [...new Set(op.find.match(/[A-Za-z_$][\w$]{2,}/g) || [])]
          .sort((a, b) => b.length - a.length);
        const token = tokens.find((t) => cur.includes(t)) || '';
        const lines = cur.split('\n');
        const near = token
          ? lines.map((l, i) => (l.includes(token) ? (i + 1) + ': ' + l.slice(0, 160) : null)).filter(Boolean).slice(0, 6)
          : [];
        throw new Error('edit failed: "find" text not found in ' + op.path +
          (near.length ? '. Actual lines containing "' + token + '":\n' + near.join('\n') +
            '\nCopy "find" exactly from these lines.'
            : '. Read the file first, then copy "find" exactly.'));
      }
      if (cur.indexOf(op.find, first + 1) >= 0) {
        const hits = [];
        let at = -1;
        while ((at = cur.indexOf(op.find, at + 1)) >= 0 && hits.length < 6) {
          hits.push(cur.slice(0, at).split('\n').length);
        }
        throw new Error('edit failed: "find" text occurs more than once in ' + op.path +
          ' (lines ' + hits.join(', ') + '). Include surrounding lines so "find" is unique.');
      }
      fs.writeFileSync(resolved, cur.slice(0, first) + op.replace + cur.slice(first + op.find.length), 'utf8');
      return 'edited ' + op.path;
    }
    case 'delete': {
      fs.unlinkSync(resolved);
      return 'deleted ' + op.path;
    }
    case 'read': {
      const r = readForModel(root, op.path);
      if (r.binary) return 'read ' + op.path + ': [binary file, ' + r.size + ' bytes]';
      return 'read ' + op.path + ':\n' + r.text + (r.truncated ? '\n[truncated]' : '');
    }
    default:
      throw new Error('unhandled op ' + op.op);
  }
}

function describeOp(op) {
  switch (op.op) {
    case 'write': return 'write  ' + op.path + ' (' + op.content.length + ' chars)';
    case 'create': return 'create ' + op.path + ' (' + op.content.length + ' chars)';
    case 'edit': return 'edit   ' + op.path;
    case 'delete': return 'delete ' + op.path;
    case 'read': return 'read   ' + op.path;
    case 'search': return 'search /' + op.pattern + '/' + (op.path ? ' in ' + op.path : '');
    case 'run': return 'run    ' + op.command;
    default: return String(op.op);
  }
}

function isDeniedCommand(command) {
  return RUN_DENY.some((re) => re.test(String(command || '')));
}

module.exports = { parseReply, validatePlan, applyOp, describeOp, safeResolve, runCommand, searchProject, isDeniedCommand, scrubEnv, shellFor, spawnTimed, killTree, RUN_TIMEOUT_MS };
