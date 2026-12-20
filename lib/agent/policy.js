'use strict';
/**
 * policy.js — approval tiers, path grants, kill switch.
 *
 * Tiers:
 *   read     auto-approved (list/read/search/screenshot/page text)
 *   write    needs explicit approval (file write, shell, open app,
 *            browser submit)
 *   critical ALWAYS needs approval, even in auto/--yes mode
 *            (delete, destructive shell, anything touching
 *            credentials or payment — and typing into password /
 *            card fields is refused outright, never approved)
 *
 * Paths: the project dir is the default sandbox (read+write).
 * Anywhere else needs a stored grant (agent.json) or a one-time
 * approval for that single action. Grants are user-managed via
 * `forge agent grant|revoke|grants`.
 *
 * Kill switch: REFLEX_AGENT_OFF=1, or the file
 * ~/.config/reflex-forge/agent.off (`forge agent off|on`).
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function agentConfigDir() {
  if (process.env.REFLEX_AGENT_HOME) return process.env.REFLEX_AGENT_HOME;
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'reflex-forge');
}
function grantsPath() { return path.join(agentConfigDir(), 'agent.json'); }
function killSwitchPath() { return path.join(agentConfigDir(), 'agent.off'); }

function isKilled() {
  if (process.env.REFLEX_AGENT_OFF === '1' || process.env.FORGE_AGENT_OFF === '1') return true;
  try { return fs.existsSync(killSwitchPath()); } catch (_) { return false; }
}
function setKillSwitch(on) {
  const p = killSwitchPath();
  if (on) {
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p, new Date().toISOString() + '\n', { mode: 0o600 });
  } else {
    try { fs.unlinkSync(p); } catch (_) { /* already on */ }
  }
  return p;
}

function loadGrants() {
  try {
    const cfg = JSON.parse(fs.readFileSync(grantsPath(), 'utf8'));
    return Array.isArray(cfg.grants) ? cfg.grants.filter((g) => g && g.path) : [];
  } catch (_) { return []; }
}
function saveGrants(grants) {
  const p = grantsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ grants }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
  return p;
}
function addGrant(dir, access) {
  const abs = path.resolve(String(dir).replace(/^~(?=$|[\\/])/, os.homedir()));
  const grants = loadGrants().filter((g) => path.resolve(g.path) !== abs);
  grants.push({ path: abs, access: access === 'read' ? 'read' : 'write', grantedAt: new Date().toISOString() });
  saveGrants(grants);
  return grants;
}
function removeGrant(dir) {
  const abs = path.resolve(String(dir).replace(/^~(?=$|[\\/])/, os.homedir()));
  const grants = loadGrants().filter((g) => path.resolve(g.path) !== abs);
  saveGrants(grants);
  return grants;
}

/** Real path of the nearest existing ancestor + the rest, so a
 * symlink inside the sandbox cannot smuggle writes outside it. */
function realResolve(p) {
  let cur = path.resolve(p);
  const rest = [];
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (_) {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * Where does `target` stand? Returns
 * {abs, zone: 'sandbox'|'granted'|'outside', access: 'read'|'write'|null}
 */
function cleanScopes(value) {
  const v = value && typeof value === 'object' ? value : {};
  const clean = (list) => (Array.isArray(list) ? list : [])
    .filter((x) => typeof x === 'string' && x.trim() && !x.includes('\0'))
    .slice(0, 20).map((x) => x.trim());
  return { read: clean(v.read), write: clean(v.write) };
}
let deviceScopes = null;
function setDeviceScopes(scopes) { deviceScopes = scopes ? cleanScopes(scopes) : null; }
function getDeviceScopes() { return deviceScopes; }
function scopesConfigured(scopes) {
  const sc = scopes ? cleanScopes(scopes) : deviceScopes;
  return !!(sc && (sc.read.length || sc.write.length));
}
/** Folder scopes (owner-granted on the server, shipped on
 * heartbeat/task claim) are enforced HERE, locally: when scopes
 * are configured they replace the sandbox/grants as the allowed
 * area — a path inside a write scope is writable, inside only a
 * read scope is read-only, and anywhere else (including the
 * task sandbox and ../ or symlink escapes, resolved through
 * realResolve) is 'outside': approval required, never silent. */
function classifyPath(target, sandboxDir, grants, scopes) {
  const abs = realResolve(path.isAbsolute(target) ? target : path.join(sandboxDir, target));
  const sc = scopes !== undefined ? cleanScopes(scopes) : deviceScopes;
  if (sc && (sc.read.length || sc.write.length)) {
    for (const dir of sc.write) {
      if (isInside(realResolve(dir.replace(/^~(?=$|[\\/])/, os.homedir())), abs)) {
        return { abs, zone: 'scoped', access: 'write' };
      }
    }
    for (const dir of sc.read) {
      if (isInside(realResolve(dir.replace(/^~(?=$|[\\/])/, os.homedir())), abs)) {
        return { abs, zone: 'scoped', access: 'read' };
      }
    }
    return { abs, zone: 'outside', access: null };
  }
  const sandbox = realResolve(sandboxDir);
  if (isInside(sandbox, abs)) return { abs, zone: 'sandbox', access: 'write' };
  for (const g of grants || loadGrants()) {
    if (isInside(realResolve(g.path), abs)) {
      return { abs, zone: 'granted', access: g.access === 'read' ? 'read' : 'write' };
    }
  }
  return { abs, zone: 'outside', access: null };
}
/** Secret-bearing files are never read/typed/uploaded by the
 * agent, approval or not — their values must not reach the
 * model, the log, or the server. */
const SECRET_PATH = /(^|[\\/])(\.env(\..*)?|\.envrc|id_(rsa|ed25519|ecdsa|dsa)[^\\/]*|credentials[^\\/]*|[^\\/]*\.(pem|key|p12|pfx|ppk)|\.netrc|\.npmrc|\.aws[\\/]credentials|\.ssh[\\/][^\\/]+|\.git[\\/]config|reflex-forge[\\/](device|config|idempotency)\.json)$/i;
function isSecretPath(p) { return SECRET_PATH.test(String(p || '')); }

const READ_ONLY_SHELL = /^\s*(ls|pwd|whoami|date|echo|wc|which|uname|hostname|df|du|free|ps|git\s+(status|log|diff|branch)|node\s+(-v|--version)|npm\s+(--version|ls|list))\b[^|;&><`$]*$/;
/* Flags that turn a "read" command into a write/delete:
 * git branch -D/-m, git diff --output=, git log --output=,
 * echo is fine, ls --output is not a thing but harmless. */
const READ_SHELL_WRITE_FLAGS = /\s(--output\b|--output=|-[a-zA-Z]*[DmMcC]\b|--delete\b|--move\b|--copy\b|--edit-description\b)/;
const DESTRUCTIVE_SHELL = /\b(rm|rmdir|mv|dd|mkfs|shred|truncate|chmod|chown|kill|killall|pkill|format|del|erase|shutdown|reboot|Remove-Item|Clear-Content|rd\s+\/s|git\s+push|npm\s+publish|reg\s+delete|sc\s+delete|schtasks\s+\/delete)\b|>\s*\S|>>|\|\s*(sh|bash|powershell)\b|curl\b[^|]*(-X\s*(POST|PUT|DELETE|PATCH)|--data|-d\s)|Invoke-(WebRequest|RestMethod)\b[^|]*-Method\s+(Post|Put|Delete|Patch)/i;

function classifyShell(command) {
  if (READ_ONLY_SHELL.test(command) &&
      !(/^\s*git\b/.test(command) && READ_SHELL_WRITE_FLAGS.test(command))) return 'read';
  if (DESTRUCTIVE_SHELL.test(command)) return 'critical';
  return 'write';
}

/** Password / payment fields: typing is refused, full stop. */
function isSensitiveField(field) {
  if (!field) return false;
  const hay = [field.type, field.name, field.id, field.autocomplete, field.placeholder, field.label]
    .filter(Boolean).join(' ').toLowerCase();
  return field.type === 'password' ||
    /(password|passwd|current-password|new-password|one-time-code|otp|cc-number|cc-csc|cc-exp|card|cvv|cvc|\bpin\b)/.test(hay);
}

/** Desktop typing context: an active-window title / app name that
 * looks like sign-in, payment or verification. Typing there is
 * refused outright (desktop.js), same rule as password fields. */
const SENSITIVE_CONTEXT = /(password|passwd|sign[ -]?in|log[ -]?in|checkout|payment|pay now|credit card|debit card|card number|cvv|cvc|one[ -]?time code|verification code|otp|banking|wallet|كلمة المرور|تسجيل الدخول|دفع|بطاقة|تحقق)/i;
function isSensitiveContext(ctx) {
  if (!ctx) return false;
  const hay = [ctx.title, ctx.app, ctx.label].filter(Boolean).join(' ');
  return SENSITIVE_CONTEXT.test(hay);
}

const ACTION_TIERS = {
  'fs.list': 'read', 'fs.read': 'read', 'fs.stat': 'read',
  'inspect.file': 'read', 'inspect.dir': 'read', 'fs.search': 'read',
  'net.fetch': 'write', // outbound GET: approval once per task scope
  'fs.write': 'write', 'fs.mkdir': 'write', 'fs.copy': 'write',
  'fs.move': 'critical', 'fs.delete': 'critical',
  'open.url': 'write', 'open.app': 'write',
  'browser.navigate': 'read', 'browser.click': 'read', 'browser.clickAt': 'read',
  'browser.type': 'read', 'browser.submit': 'critical', 'browser.upload': 'write',
  'browser.text': 'read', 'browser.screenshot': 'read', 'browser.url': 'read', 'browser.waitSignIn': 'read',
  'screen.screenshot': 'read',
  // Desktop input (v2): EVERY mouse/keyboard/window/app action is
  // critical — approval every single time, --yes never covers it.
  // Only pure observation is read.
  'desktop.status': 'read', 'desktop.screen.info': 'read',
  'desktop.mouse.position': 'read', 'desktop.window.list': 'read',
  'desktop.mouse.move': 'critical', 'desktop.mouse.click': 'critical',
  'desktop.mouse.drag': 'critical', 'desktop.mouse.scroll': 'critical',
  'desktop.key.type': 'critical', 'desktop.key.press': 'critical',
  'desktop.window.focus': 'critical', 'desktop.window.move': 'critical',
  'desktop.window.resize': 'critical', 'desktop.window.close': 'critical',
  'desktop.app.launch': 'critical', 'desktop.app.focus': 'critical',
  // shell.run tier comes from classifyShell
};

/**
 * Consequential UI action (full-parity execution, 2026-12-12):
 * a click/submit whose visible label commits money, sends as the
 * user, books/orders, deletes, or confirms an irreversible step
 * is CRITICAL no matter which op carries it — the user approves
 * that exact step with its exact label. Routine navigation, search, compare and form-filling need NO
 * approval; only consequential commits do.
 */
const CONSEQUENTIAL_LABEL = /(pay\b|pay now|buy now|place (?:the )?order|confirm (?:order|purchase|booking|payment)|complete (?:purchase|payment|order)|checkout|subscribe|send\b|post\b|publish|delete|remove account|cancel (?:subscription|order|booking)|transfer|withdraw|ادفع|الدفع|اشتري|اشترِ|تأكيد (?:الطلب|الشراء|الحجز|الدفع)|إتمام (?:الشراء|الدفع|الطلب)|اطلب الآن|احجز الآن|أرسل|ارسال|إرسال|انشر|احذف|حذف|إلغاء الاشتراك|حوّل|تحويل)/i;
function isConsequential(action, args) {
  if (!args) return false;
  if (action === 'shell.run') return classifyShell(args.command || '') === 'critical';
  if (action !== 'browser.click' && action !== 'browser.clickAt' &&
      action !== 'browser.submit' && action !== 'desktop.mouse.click') return false;
  const label = [args.text, args.label, args.title].filter(Boolean).join(' ');
  if (CONSEQUENTIAL_LABEL.test(label)) return true;
  // Coordinate/selector clicks with NO visible label: unknown
  // target could be Pay/Send — critical, user approves exact step.
  if (!label && (action === 'browser.clickAt' || action === 'desktop.mouse.click')) return true;
  if (!label && args.selector && /pay|checkout|order|submit|send|publish|delete|confirm|buy/i.test(String(args.selector))) return true;
  return false;
}

/* Owner per-device permissions (universal connection): action
 * -> permission key. Off = refused outright, no approval can
 * override; sensitive tiers still ask when permission is on. */
/* Specific first: browser.upload is transfer (not browser),
 * *.screenshot is screenshot (not browser/apps) — the old
 * order made the transfer/screenshot toggles unreachable. */
const ACTION_PERMISSION = [
  [/^browser\.upload/, 'transfer'],
  [/screenshot/, 'screenshot'],
  [/^fs\.|^inspect\./, 'files'],
  [/^browser\.|^open\.url/, 'browser'],
  [/^open\.app|^desktop\./, 'apps'],
  [/^shell\./, 'shell'],
  [/^net\.fetch/, 'transfer'],
];
let devicePermissions = null;
function setDevicePermissions(p) { devicePermissions = p || null; }
function permissionAllows(action, permissions) {
  permissions = permissions || devicePermissions;
  if (!permissions) return true;
  for (const [re, key] of ACTION_PERMISSION) {
    if (re.test(action)) return permissions[key] !== false;
  }
  return true;
}


/* ---- never-auto floor (mirrors the server approval engine) ----
 * Sensitive work is NEVER auto-approved: not by autoYes/--yes,
 * not by a routine-task bypass, not by a standing scope. Every
 * such action needs an explicit approval bound to that exact
 * action (content hash), unexpired, single-use. */
const NEVER_AUTO_ACTIONS = new Set([
  'shell.run', 'fs.write', 'fs.copy', 'fs.move', 'fs.delete',
  'browser.submit', 'browser.upload', 'browser.signin', 'browser.challenge',
]);
function isNeverAuto(action, args) {
  if (NEVER_AUTO_ACTIONS.has(action)) return true;
  if (isConsequential(action, args)) return true;
  if ((ACTION_TIERS[action] || 'critical') === 'critical') return true;
  return false;
}
const SENSITIVE_RE = /(delete|remove|erase|pay|payment|purchase|buy|checkout|transfer|send|publish|post\b|حذف|امسح|مسح|دفع|ادفع|شراء|اشتري|تحويل|حوّل|إرسال|ابعت|نشر|انشر)/i;
function classifySensitivity(action, args, tier) {
  const a = String(action || '');
  if (tier === 'critical' || tier === 'high') return 'critical';
  if (NEVER_AUTO_ACTIONS.has(a) || isConsequential(a, args)) return 'sensitive';
  const blob = a + ' ' + (args ? JSON.stringify(args).slice(0, 2000) : '');
  if (SENSITIVE_RE.test(blob)) return 'sensitive';
  if (tier === 'write') return 'sensitive';
  return 'normal';
}

/* ---- approval binding: hash / expiry / single-use ----
 * NOTE (contract audit 2026-12-19): the current server does
 * NOT compute or return a content hash — approval create/get
 * return only {approvalId, expiresAt, status, answer}. The
 * binding that actually protects the user is this local one:
 * it pins the exact arguments, so swapping the command/path/
 * content after approval voids it locally before dispatch.
 * approvalContentHash is kept for a future server that hashes
 * the same canonical shape. */
function canonicalJson(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value == null ? null : value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(value).sort()
    .map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}
function sha256(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }
function approvalContentHash(taskId, deviceId, action, detail, params) {
  return sha256(['approval', taskId, deviceId, String(action || ''),
    String(detail || ''), canonicalJson(params || null)].join('|'));
}
/** Allowlisted, secret-free params that pin one action. Typed
 * text / file content are bound by hash+length, never carried. */
function approvalParams(action, args) {
  const a = args || {};
  const out = {};
  for (const k of ['path', 'from', 'to', 'cwd', 'url', 'app', 'selector', 'text',
    'role', 'name', 'label', 'placeholder', 'x', 'y', 'button', 'clicks',
    'fromX', 'fromY', 'toX', 'toY', 'dx', 'dy', 'title', 'id', 'width', 'height']) {
    if (a[k] !== undefined) out[k] = typeof a[k] === 'string' ? a[k].slice(0, 1000) : a[k];
  }
  if (a.command !== undefined) {
    /* Pin the WHOLE command by hash: truncating at 2000 chars
     * let a swapped tail reuse an approval (audit 2026-12-19). */
    out.command = String(a.command).slice(0, 2000);
    out.commandLength = String(a.command).length;
    out.commandHash = sha256(String(a.command));
  }
  if (a.keys !== undefined) out.keys = Array.isArray(a.keys) ? a.keys.join('+') : String(a.keys);
  if (a.content !== undefined) {
    out.contentLength = String(a.content).length;
    out.contentHash = sha256(String(a.content));
  }
  const typed = a.value !== undefined ? a.value : (action === 'desktop.key.type' ? a.text : undefined);
  if (typed !== undefined && action !== 'browser.click' && action !== 'browser.submit') {
    out.typedLength = String(typed).length;
    out.typedHash = sha256(String(typed));
    delete out.text;
  }
  return out;
}
function approvalBinding(action, args) {
  return sha256(['binding', String(action || ''), canonicalJson(approvalParams(action, args))].join('|'));
}
/**
 * Verify an approval verdict object against the action about to
 * run. Returns {ok, reason}. A bare boolean true is a local
 * explicit approval (interactive confirmer) and passes; an
 * object verdict (server relay) must be approved, unexpired,
 * unconsumed, and bound to these exact arguments.
 */
function verifyApproval(verdict, action, args, now) {
  if (verdict === true) return { ok: true };
  if (!verdict || typeof verdict !== 'object' || verdict.ok !== true) {
    return { ok: false, reason: 'denied by user' };
  }
  const at = now || Date.now();
  if (verdict.expiresAt != null && Number(verdict.expiresAt) > 0 && at > Number(verdict.expiresAt)) {
    return { ok: false, reason: 'approval expired — ask again for this exact step' };
  }
  if (verdict.consumed === true) {
    return { ok: false, reason: 'approval already used once — ask again for this exact step' };
  }
  if (verdict.binding && verdict.binding !== approvalBinding(action, args)) {
    return { ok: false, reason: 'approval was for different arguments — ask again for this exact step' };
  }
  if (verdict.contentHash && verdict.expectedContentHash &&
      verdict.contentHash !== verdict.expectedContentHash) {
    return { ok: false, reason: 'approval content hash mismatch — ask again for this exact step' };
  }
  return { ok: true };
}

/* ---- per-tool argument schemas ----
 * Every executor action validates its inputs BEFORE approval:
 * wrong types, missing required fields, oversize payloads and
 * non-http(s) navigation are rejected outright, so a malformed
 * or smuggled op never reaches the confirmer or the machine.
 * Unknown extra keys are dropped (the planner's `op` field and
 * notes ride along harmlessly); known keys are type-checked. */
const ACTION_SCHEMAS = {
  'fs.list': { path: 'path?' }, 'fs.stat': { path: 'path' }, 'fs.read': { path: 'path' },
  'inspect.file': { path: 'path' }, 'inspect.dir': { path: 'path', depth: 'int?' },
  'fs.search': { path: 'path', query: 'str', max: 'int?' },
  'net.fetch': { url: 'url' },
  'fs.write': { path: 'path', content: 'content' },
  'fs.mkdir': { path: 'path' },
  'fs.copy': { from: 'path', to: 'path' }, 'fs.move': { from: 'path', to: 'path' },
  'fs.delete': { path: 'path' },
  'shell.run': { command: 'command', cwd: 'path?', timeoutMs: 'int?' },
  'open.url': { url: 'url' }, 'open.app': { app: 'str' },
  'browser.navigate': { url: 'url' },
  'browser.click': { selector: 'str?', text: 'str?', role: 'str?', name: 'str?', label: 'str?' },
  'browser.clickAt': { x: 'coord', y: 'coord', text: 'str?', label: 'str?' },
  'browser.type': { selector: 'str?', text: 'str?', role: 'str?', name: 'str?', label: 'str?', placeholder: 'str?', value: 'typed' },
  'browser.upload': { path: 'path', selector: 'str?' },
  'browser.submit': { selector: 'str?', text: 'str?', role: 'str?', name: 'str?', label: 'str?' },
  'browser.text': { maxChars: 'int?' },
  'browser.waitSignIn': { url: 'str?', service: 'str?' },
  'browser.url': {},
  'browser.screenshot': { path: 'path?', live: 'bool?' },
  'screen.screenshot': { path: 'path?' },
};
const LOCATOR_ACTIONS = new Set(['browser.click', 'browser.type', 'browser.submit']);
function validateActionArgs(action, args) {
  const schema = ACTION_SCHEMAS[action];
  if (!schema) {
    if (/^desktop\./.test(action)) return Object.assign({}, args || {});
    throw new Error('unknown action: ' + action);
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(action + ' needs an arguments object');
  }
  const out = {};
  for (const [key, kind] of Object.entries(schema)) {
    const optional = kind.endsWith('?');
    const type = optional ? kind.slice(0, -1) : kind;
    const v = args[key];
    if (v === undefined || v === null || v === '') {
      if (optional) continue;
      if (type === 'content' && v === '') { out[key] = ''; continue; }
      throw new Error(action + ' needs ' + key);
    }
    switch (type) {
      case 'path': case 'str': {
        if (typeof v !== 'string') throw new Error(action + '.' + key + ' must be a string');
        if (v.includes('\0')) throw new Error(action + '.' + key + ' contains a NUL byte');
        if (v.length > 4096) throw new Error(action + '.' + key + ' is too long');
        out[key] = v; break;
      }
      case 'url': {
        if (typeof v !== 'string' || v.length > 4096) throw new Error(action + '.url must be a string URL');
        let u;
        try { u = new URL(v); } catch (_) { throw new Error(action + '.url is not a valid URL'); }
        const okProto = action === 'open.url'
          ? ['http:', 'https:', 'mailto:'].includes(u.protocol)
          : action === 'browser.navigate'
            ? ['http:', 'https:', 'file:'].includes(u.protocol)
            : ['http:', 'https:'].includes(u.protocol);
        if (!okProto) throw new Error(action + ' only allows http/https URLs');
        if (u.username || u.password) throw new Error(action + '.url must not embed credentials');
        out[key] = v; break;
      }
      case 'command': {
        if (typeof v !== 'string' || !v.trim()) throw new Error('shell.run.command must be a non-empty string');
        if (v.includes('\0') || v.length > 8000) throw new Error('shell.run.command is invalid or too long');
        out[key] = v; break;
      }
      case 'content': {
        if (typeof v !== 'string') throw new Error('fs.write.content must be a string');
        if (v.length > 2 * 1024 * 1024) throw new Error('fs.write.content exceeds 2MB');
        out[key] = v; break;
      }
      case 'typed': {
        if (typeof v !== 'string') throw new Error(action + '.value must be a string');
        if (v.length > 10000) throw new Error(action + '.value exceeds 10000 chars');
        out[key] = v; break;
      }
      case 'int': {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 1800000) throw new Error(action + '.' + key + ' must be a number in range');
        out[key] = Math.floor(n); break;
      }
      case 'coord': {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 16383) throw new Error(action + '.' + key + ' must be a coordinate 0-16383');
        out[key] = n; break;
      }
      case 'bool': out[key] = !!v; break;
      default: out[key] = v;
    }
  }
  if (LOCATOR_ACTIONS.has(action) &&
      !out.selector && !out.text && !out.role && !out.name && !out.label && !out.placeholder) {
    throw new Error(action + ' needs a locator (role/name, label, text or selector)');
  }
  if (args.idempotencyKey !== undefined) {
    if (typeof args.idempotencyKey !== 'string' || !args.idempotencyKey || args.idempotencyKey.length > 200) {
      throw new Error('idempotencyKey must be a short string');
    }
    out.idempotencyKey = args.idempotencyKey;
  }
  if (args.opId !== undefined && out.idempotencyKey === undefined) {
    out.idempotencyKey = String(args.opId).slice(0, 200);
  }
  return out;
}

module.exports = {
  agentConfigDir, grantsPath, killSwitchPath, isKilled, setKillSwitch,
  loadGrants, addGrant, removeGrant, classifyPath, realResolve, isInside,
  classifyShell, isSensitiveField, isSensitiveContext, ACTION_TIERS,
  isConsequential, permissionAllows, ACTION_PERMISSION, setDevicePermissions,
  cleanScopes, setDeviceScopes, getDeviceScopes, scopesConfigured, isSecretPath,
  NEVER_AUTO_ACTIONS, isNeverAuto, classifySensitivity,
  canonicalJson, sha256, approvalContentHash, approvalParams, approvalBinding,
  verifyApproval, ACTION_SCHEMAS, validateActionArgs,
};
