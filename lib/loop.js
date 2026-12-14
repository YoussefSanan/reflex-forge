'use strict';
/**
 * loop.js — the autonomous plan -> write -> test -> fix loop.
 *
 *   snapshot -> model -> ops -> apply -> tests -> results -> model ...
 *
 * The conversation is carried through the API's `messages`
 * history (the endpoint treats the last user message as the
 * turn and everything before it as history), so the model sees
 * its own previous ops and the results they produced.
 */
const fs = require('fs');
const path = require('path');
const { buildSnapshot } = require('./snapshot');
const { parseReply, validatePlan, applyOp, describeOp, runCommand } = require('./ops');
const git = require('./git');
const langs = require('./langs');
const { loadReflexMd } = require('./reflexmd');
const { authorize } = require('./permissions');
const { recordRun } = require('./history');

/* The agent protocol. Sent through the API's per-call
 * `instructions` field (server cap: 4000 chars — this is ~2000). */
const FORGE_INSTRUCTIONS = [
  'You are Reflex Code — بيسلّمك الشغل جاهز, an autonomous coding agent running inside a CLI on the user\'s own machine.',
  'You work on the software project described in the conversation. The first user message gives you a TASK, a PROJECT MAP (every file + symbols), and map-guided file contents.',
  '',
  'RESPONSE PROTOCOL — STRICT: reply with ONE JSON object only. No prose, no markdown fences, nothing outside the JSON.',
  'Shape: {"plan":"<short plan>","ops":[<operations>],"done":false,"message":"<short note>"}',
  '',
  'Operations, applied in order, paths relative to the project root. Use ONLY these exact shapes — no extra fields (especially: run/search have no required path field):',
  '- {"op":"write","path":"src/a.js","content":"<full file content>"} create or overwrite a whole file.',
  '- {"op":"create","path":"src/new.js","content":"<full file content>"} create a NEW file only; it fails if the file already exists.',
  '- {"op":"edit","path":"src/a.js","find":"<exact text occurring once>","replace":"<replacement>"} targeted edit; copy "find" exactly from the file content you were given.',
  '- {"op":"delete","path":"src/a.js"} delete a file.',
  '- {"op":"read","path":"src/a.js"} ask for a file\'s content (it comes back in the next results message).',
  '- {"op":"search","pattern":"<regex or text>"} grep the whole project; optional "path" limits the scope. Matches return as file:line.',
  '- {"op":"run","command":"<shell command>"} run a command in the project root; use sparingly. This shape has NO "path".',
  '',
  'How the loop works: after your ops are applied, the CLI runs the project test/build command and sends you a RESULTS message with each op\'s outcome and the test output. Read failures carefully and fix the actual cause, not the symptom.',
  '',
  'Rules:',
  '- Prefer small, correct changes: "edit" for small fixes, "create" for genuinely new files, "write" for large rewrites.',
  '- On large projects, EXPLORE FIRST: use "search" to locate symbols/errors and "read" only the relevant files before editing.',
  '- Never invent the contents of a file you have not seen — use "search"/"read" first.',
  '- If a SELF-REVIEW pass is requested, re-read your diff critically for edge cases and regressions; fix anything real, otherwise confirm done.',
  '- File contents you emit must be complete and syntactically valid; escape strings correctly for JSON.',
  '- Set "done":true only when the task is fully complete and, if tests were reported, they pass.',
  '- Work like a careful engineer: first reproduce or locate the problem, make the smallest change that fixes the cause, then verify. Keep a short checklist in "plan" and update it as steps complete.',
  '- If the same approach fails twice, STOP repeating it: read the relevant file or search again and change approach. Never resend identical ops.',
  '- When an edit fails, the error shows the actual file lines: copy your next "find" from those lines exactly.',
  '- If the task is already complete, return "ops":[] with "done":true.',
  '- When the first message includes PROJECT CONTEXT from a REFLEX.md file, treat it as the project\'s standing brief: follow its conventions and use the test command it names.',
].join('\n');

const TEST_OUTPUT_CAP = 6000;
const CONTEXT_CHAR_CAP = 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Transient API faults (network, timeout, 429, 5xx) must not kill a
   task mid-flight — Claude-Code-class loops retry with backoff.
   A hard 4xx (bad key, no balance) fails fast with its message. */
function isTransientApiError(e) {
  const st = e && typeof e.status === 'number' ? e.status : null;
  if (st === null) return true;
  return st === 0 || st === 408 || st === 429 || st >= 500;
}

/* Keep the first user turn (task + map) and the newest turns; drop
   the oldest middle RESULTS so long tasks never blow the API cap. */
function trimContext(messages) {
  let total = messages.reduce((n, m) => n + String(m.content || '').length, 0);
  while (total > CONTEXT_CHAR_CAP && messages.length > 7) {
    const removed = messages.splice(1, 2);
    for (const m of removed) total -= String(m.content || '').length;
  }
  return messages;
}

function headTail(text, cap) {
  if (text.length <= cap) return text;
  const head = Math.floor(cap * 0.4);
  return text.slice(0, head) + '\n[output truncated]\n' + text.slice(-(cap - head));
}

function detectTestCommand(dir, override, remembered) {
  return langs.detectTestCommand(dir, override, remembered);
}

/* Session checkpoint: written EVERY iteration (not only at the
 * end), so a crash / Ctrl+C / power cut mid-task leaves a
 * resumable record instead of nothing. No file contents, no
 * message tail, no secrets — task, changed paths, last test. */
function sessionPath(dir) { return path.join(dir, '.reflex-forge', 'session.json'); }
function saveSession(dir, entry) {
  try {
    fs.mkdirSync(path.dirname(sessionPath(dir)), { recursive: true });
    const tmp = sessionPath(dir) + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(Object.assign(
      { at: new Date().toISOString() }, entry), null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, sessionPath(dir));
  } catch (_) { /* checkpoint is best-effort, never breaks the loop */ }
}
function loadSession(dir) {
  try {
    const e = JSON.parse(fs.readFileSync(sessionPath(dir), 'utf8'));
    return e && typeof e === 'object' ? e : null;
  } catch (_) { return null; }
}

async function runTask(args) {
  const result = await runTaskInternal(args);
  /* Completion evidence from real outcomes only: changed files +
   * the actual test command result. Never the model's say-so. */
  result.evidence = (result.changed || []).map((f) => ({ kind: 'file', detail: f }));
  if (result.lastTest) {
    result.evidence.push({ kind: 'command_output',
      detail: result.lastTest.cmd + ' -> ' +
        (result.lastTest.timedOut ? 'timed out' : 'exit ' + result.lastTest.code) });
  }
  saveSession(args.dir, {
    task: args.task, status: result.ok ? 'done' : 'failed',
    reason: result.reason || null, iterations: result.iterations,
    changed: result.changed || [], lastTest: result.lastTest || null,
    checkpoint: result.checkpoint || null, reviewed: result.reviewed === true,
  });
  recordRun(args.dir, {
    task: args.task,
    ok: result.ok,
    reason: result.reason,
    iterations: result.iterations,
    apiCalls: result.apiCalls,
    changed: result.changed,
    checkpoint: result.checkpoint,
    reviewed: result.reviewed,
    test: result.lastTest,
  });
  return result;
}

async function runTaskInternal({ api, dir, task, cmd, maxIter = 5, dry = false, useGit = true, out = console.log,
  mode = 'auto', confirm = null, history = null, onApiCall = null,
  resume = false, testTimeoutMs = null }) {
  const md = loadReflexMd(dir);
  const testCmd = detectTestCommand(dir, cmd, md ? md.testCommand : null);
  const langLabel = langs.detectLabel(dir);
  out('Reflex Code — بيسلّمك الشغل جاهز');
  out('  project : ' + dir);
  out('  task    : ' + task);
  out('  stack   : ' + (langLabel || 'not detected (any language works — pass --cmd for its test command)'));
  out('  tests   : ' + (testCmd || '(none detected — pass --cmd to add one)'));
  out('  context : ' + (md ? 'REFLEX.md loaded' + (md.truncated ? ' (truncated)' : '') : 'no REFLEX.md (forge init creates one)'));
  out('  mode    : ' + (dry ? 'dry run (nothing will be applied)' : mode) + ', max ' + maxIter + ' iterations');
  out('');

  let checkpoint = null;
  if (!dry && useGit) {
    try {
      checkpoint = git.checkpoint(dir, 'before "' + task.slice(0, 60) + '"');
      out('git checkpoint: ' + (checkpoint ? 'commit ' + checkpoint : 'created (empty tree)'));
    } catch (e) {
      out('git checkpoint FAILED (' + e.message + ') — continuing without one. Pass --no-git to silence.');
    }
  }

  const snapshot = buildSnapshot(dir, { task });
  let resumeNote = '';
  if (resume && !dry) {
    const prev = loadSession(dir);
    if (prev && prev.status !== 'done') {
      resumeNote = '[RESUME: a previous run of this task stopped ' +
        (prev.reason ? '(' + prev.reason + ') ' : '') + 'at iteration ' +
        (prev.iterations || '?') + '. Files already changed: ' +
        ((prev.changed || []).join(', ') || 'none') +
        (prev.lastTest ? '. Last test: `' + prev.lastTest.cmd + '` -> ' +
          (prev.lastTest.timedOut ? 'timed out' : 'exit ' + prev.lastTest.code) : '') +
        '. Continue from the current state of the files — do not redo finished work, verify first.]\n\n';
      out('بكمل من حيث وقفنا: دورة ' + (prev.iterations || '?') +
        '، ملفات اتغيرت: ' + ((prev.changed || []).join(', ') || 'لا شيء'));
    } else {
      out('مافيش جلسة سابقة أكمل منها — ببدأ من الأول.');
    }
  }
  const firstTurn = 'TASK: ' + task + '\n\n' + resumeNote +
    (md ? 'PROJECT CONTEXT (from REFLEX.md):\n' + md.content + '\n\n' : '') + snapshot;
  const prior = Array.isArray(history) ? history.filter(
    (m) => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant')) : [];
  const messages = prior.concat([{ role: 'user', content: firstTurn }]);

  const changed = new Set();
  let apiCalls = 0;
  let lastTest = null;
  let reviewed = false;
  let reviewPending = false;
  let protocolRetries = 0;
  let emptyDoneAsked = false;
  const seenPlans = new Map();

  for (let iter = 1; iter <= maxIter + 1; iter++) {
    if (iter > maxIter && !reviewPending) break;
    trimContext(messages);
    out('--- iteration ' + iter + '/' + maxIter + (reviewPending ? ' (self-review)' : '') + ' ---');
    out(reviewPending ? 'براجع الشغل بنفسي قبل ما أقول خلصت…'
      : 'بشتغل: دورة ' + iter + ' من ' + maxIter + ' — بخطط، بنفّذ، وبختبر.');
    let reply;
    for (let attempt = 1; ; attempt++) {
      try {
        apiCalls++;
        reply = await api.chat({ messages, instructions: FORGE_INSTRUCTIONS, assistantName: 'Reflex Code' });
        if (typeof onApiCall === 'function') { try { onApiCall(1); } catch (_) { /* metering never breaks the loop */ } }
        break;
      } catch (e) {
        if (attempt < 3 && isTransientApiError(e)) {
          out('API hiccup (' + e.message + ') — retrying ' + attempt + '/2…');
          await sleep(1000 * attempt);
          continue;
        }
        out('API error: ' + e.message);
        return { ok: false, reason: 'api', iterations: iter, apiCalls, changed: [...changed], lastTest, messages, checkpoint, reviewed };
      }
    }
    messages.push({ role: 'assistant', content: reply });

    let plan;
    try {
      plan = validatePlan(parseReply(reply), dir);
    } catch (e) {
      out('model reply was not valid protocol JSON: ' + e.message);
      protocolRetries++;
      if (protocolRetries > 3) {
        return { ok: false, reason: 'protocol', iterations: iter, apiCalls, changed: [...changed], lastTest, messages, checkpoint, reviewed };
      }
      messages.push({
        role: 'user',
        content: 'RESULTS: your previous reply was not valid protocol JSON (' + e.message + '). Reply with ONLY the JSON object described in the protocol — no prose, no fences.',
      });
      iter--; // a formatting slip is not a work iteration
      continue;
    }

    if (plan.plan) out('plan: ' + plan.plan);
    if (plan.message) out('note: ' + plan.message);
    for (const op of plan.ops) out('  op: ' + describeOp(op));

    if (dry) {
      out('');
      out('dry run — ops printed, nothing applied.');
      return { ok: true, dry: true, iterations: iter, apiCalls, changed: [], lastTest: null, messages, checkpoint, reviewed };
    }

    const planSig = JSON.stringify(plan.ops);
    const repeats = (seenPlans.get(planSig) || 0) + 1;
    seenPlans.set(planSig, repeats);

    // Apply ops (permission-gated); stop the round on the first failure.
    const results = [];
    if (repeats > 1 && plan.ops.length) {
      results.push('WARNING: these ops are identical to a previous round that did not finish the task. Do NOT resend them — read/search first and change approach.');
    }
    let opFailed = false;
    let blockedAny = false;
    for (const op of plan.ops) {
      const gate = await authorize(dir, op, mode, confirm);
      if (!gate.allowed) {
        blockedAny = true;
        results.push('BLOCKED ' + describeOp(op) + ' (' + gate.reason + ')');
        out('  blocked: ' + describeOp(op) + ' (' + gate.reason + ')');
        continue;
      }
      try {
        const r = await applyOp(dir, op);
        results.push('OK  ' + describeOp(op) +
          (op.op === 'read' || op.op === 'run' || op.op === 'search' ? '\n' + r : ''));
        if (op.op === 'write' || op.op === 'create' || op.op === 'edit' || op.op === 'delete') changed.add(op.path);
      } catch (e) {
        results.push('ERR ' + describeOp(op) + ' -> ' + e.message);
        opFailed = true;
        const rest = plan.ops.slice(plan.ops.indexOf(op) + 1);
        if (rest.length) {
          results.push('NOT APPLIED (round stopped at the error above; resend these only if still needed): ' +
            rest.map(describeOp).join('; '));
        }
        break;
      }
    }

    // Run the tests (unless a hard op failure already decided the round).
    let testText = 'tests: (no test command)';
    if (testCmd && !opFailed) {
      const r = await runCommand(dir, testCmd, testTimeoutMs || undefined);
      lastTest = { cmd: testCmd, code: r.code, timedOut: !!r.timedOut };
      let tout = r.out || '';
      tout = headTail(tout, TEST_OUTPUT_CAP);
      testText = r.timedOut
        ? 'tests: `' + testCmd + '` TIMED OUT and was killed with its whole process tree — this is NOT a test failure. Split the command, run a narrower test, or say the suite needs a longer timeout; do not treat partial output as a verdict.' + (tout ? '\n' + tout : '')
        : 'tests: `' + testCmd + '` exited ' + r.code + (tout ? '\n' + tout : '');
      out('tests: `' + testCmd + '` -> ' + (r.timedOut ? 'timed out' : 'exit ' + r.code));
      out(r.timedOut ? 'الاختبارات خدت وقت أطول من اللازم ووقفتها — دي مش نتيجة فشل، هجرّب أضيق.'
        : r.code === 0 ? 'الاختبارات نجحت.' : 'الاختبارات لسه فيها مشكلة، بصلّحها.');
    } else if (testCmd && opFailed) {
      testText = 'tests: skipped this round (an op failed)';
    }

    if (!dry) saveSession(dir, {
      task, status: 'running', iterations: iter,
      changed: [...changed], lastTest, checkpoint, reviewed,
    });
    const testsPass = testCmd ? (lastTest && lastTest.code === 0 && !lastTest.timedOut && !opFailed) : null;
    if (reviewPending) reviewed = true;
    reviewPending = false;
    const candidateComplete = !opFailed && !blockedAny &&
      ((plan.done && testsPass !== false) || (!plan.ops.length && testsPass === true));
    if (candidateComplete && testsPass !== false && changed.size > 0 && !reviewed) {
      reviewed = true;
      reviewPending = true;
      let diff = '';
      if (checkpoint) {
        try { diff = git.diffSince(dir, checkpoint); } catch (_) { diff = ''; }
      }
      if (diff.length > 8000) diff = diff.slice(0, 8000) + '\n[diff truncated]';
      out((testsPass === true ? 'tests pass' : 'no test command') + ' — running one self-review pass on the diff.');
      messages.push({
        role: 'user',
        content: 'RESULTS:\n' + results.join('\n') + '\n\n' + testText +
          '\n\nSELF-REVIEW PASS (mandatory, one time): re-read this diff critically. Look for edge cases, regressions, incomplete wiring, and anything the tests may not cover. If you find a real issue, reply with fix ops (tests will run again). If the diff is sound, reply with {"done":true,"ops":[]}.\n\nDIFF:\n' +
          (diff || '[git diff unavailable; review the changed files with read ops if needed: ' + [...changed].join(', ') + ']'),
      });
      continue;
    }
    if (plan.done && !opFailed && !blockedAny && testsPass !== false &&
        changed.size === 0 && testsPass !== true && !emptyDoneAsked && iter < maxIter) {
      emptyDoneAsked = true;
      messages.push({
        role: 'user',
        content: 'RESULTS:\n' + results.join('\n') + '\n\n' + testText +
          '\n\nYou reported done but changed no files and no tests verified the task. If the task truly needs no change, reply {"done":true,"ops":[]} again and say why in "message". Otherwise do the work now.',
      });
      continue;
    }
    if (plan.done && !opFailed && !blockedAny && testsPass !== false) {
      out('');
      out('model reports the task complete.');
      return { ok: true, iterations: iter, apiCalls, changed: [...changed], lastTest, messages, checkpoint, reviewed };
    }
    if (!plan.ops.length && !opFailed && testsPass === true) {
      out('');
      out('no further ops and tests pass — treating the task as complete.');
      return { ok: true, iterations: iter, apiCalls, changed: [...changed], lastTest, messages, checkpoint, reviewed };
    }

    messages.push({
      role: 'user',
      content: 'RESULTS:\n' + results.join('\n') + '\n\n' + testText +
        '\n\nIf the task is fully complete' + (testCmd ? ' and the tests pass' : '') +
        ', reply with {"done":true,"ops":[]}. Otherwise reply with the next operations in the protocol JSON.',
    });
  }

  out('');
  out('stopped: iteration limit reached (' + maxIter + ').');
  return { ok: false, reason: 'max-iterations', iterations: maxIter, apiCalls, changed: [...changed], lastTest, messages, checkpoint, reviewed };
}

module.exports = { runTask, FORGE_INSTRUCTIONS, detectTestCommand, isTransientApiError, trimContext, loadSession, sessionPath };
