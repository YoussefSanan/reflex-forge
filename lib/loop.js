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

/* The agent protocol. Sent through the API's per-call
 * `instructions` field (server cap: 4000 chars — this is ~2000). */
const FORGE_INSTRUCTIONS = [
  'You are Reflex Forge, an autonomous coding agent running inside a CLI on the user\'s own machine.',
  'You work on the software project described in the conversation. The first user message gives you a TASK and a PROJECT SNAPSHOT (file tree + file contents).',
  '',
  'RESPONSE PROTOCOL — STRICT: reply with ONE JSON object only. No prose, no markdown fences, nothing outside the JSON.',
  'Shape: {"plan":"<short plan>","ops":[<operations>],"done":false,"message":"<short note>"}',
  '',
  'Operations, applied in order, paths relative to the project root:',
  '- {"op":"write","path":"src/a.js","content":"<full file content>"} create or overwrite a whole file.',
  '- {"op":"edit","path":"src/a.js","find":"<exact text occurring once>","replace":"<replacement>"} targeted edit; copy "find" exactly from the file content you were given.',
  '- {"op":"delete","path":"src/a.js"} delete a file.',
  '- {"op":"read","path":"src/a.js"} ask for a file\'s content (it comes back in the next results message).',
  '- {"op":"run","command":"<shell command>"} run a command in the project root; use sparingly.',
  '',
  'How the loop works: after your ops are applied, the CLI runs the project test/build command and sends you a RESULTS message with each op\'s outcome and the test output. Read failures carefully and fix the actual cause, not the symptom.',
  '',
  'Rules:',
  '- Prefer small, correct changes: "edit" for small fixes, "write" for new files or large rewrites.',
  '- Never invent the contents of a file you have not seen — use a "read" op first.',
  '- File contents you emit must be complete and syntactically valid; escape strings correctly for JSON.',
  '- Set "done":true only when the task is fully complete and, if tests were reported, they pass.',
  '- If the task is already complete, return "ops":[] with "done":true.',
  '- When the first message includes PROJECT CONTEXT from a REFLEX.md file, treat it as the project\'s standing brief: follow its conventions and use the test command it names.',
].join('\n');

const TEST_OUTPUT_CAP = 6000;

function detectTestCommand(dir, override, remembered) {
  return langs.detectTestCommand(dir, override, remembered);
}

async function runTask({ api, dir, task, cmd, maxIter = 5, dry = false, useGit = true, out = console.log,
  mode = 'auto', confirm = null, history = null, onApiCall = null }) {
  const md = loadReflexMd(dir);
  const testCmd = detectTestCommand(dir, cmd, md ? md.testCommand : null);
  const langLabel = langs.detectLabel(dir);
  out('Reflex Forge — run');
  out('  project : ' + dir);
  out('  task    : ' + task);
  out('  stack   : ' + (langLabel || 'not detected (any language works — pass --cmd for its test command)'));
  out('  tests   : ' + (testCmd || '(none detected — pass --cmd to add one)'));
  out('  context : ' + (md ? 'REFLEX.md loaded' + (md.truncated ? ' (truncated)' : '') : 'no REFLEX.md (forge init creates one)'));
  out('  mode    : ' + (dry ? 'dry run (nothing will be applied)' : mode) + ', max ' + maxIter + ' iterations');
  out('');

  if (!dry && useGit) {
    try {
      const hash = git.checkpoint(dir, 'before "' + task.slice(0, 60) + '"');
      out('git checkpoint: ' + (hash ? 'commit ' + hash : 'created (empty tree)'));
    } catch (e) {
      out('git checkpoint FAILED (' + e.message + ') — continuing without one. Pass --no-git to silence.');
    }
  }

  const snapshot = buildSnapshot(dir);
  const firstTurn = 'TASK: ' + task + '\n\n' +
    (md ? 'PROJECT CONTEXT (from REFLEX.md):\n' + md.content + '\n\n' : '') + snapshot;
  const prior = Array.isArray(history) ? history.filter(
    (m) => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant')) : [];
  const messages = prior.concat([{ role: 'user', content: firstTurn }]);

  const changed = new Set();
  let apiCalls = 0;
  let lastTest = null;

  for (let iter = 1; iter <= maxIter; iter++) {
    out('--- iteration ' + iter + '/' + maxIter + ' ---');
    let reply;
    try {
      apiCalls++;
      reply = await api.chat({ messages, instructions: FORGE_INSTRUCTIONS, assistantName: 'Reflex Forge' });
      if (typeof onApiCall === 'function') { try { onApiCall(1); } catch (_) { /* metering never breaks the loop */ } }
    } catch (e) {
      out('API error: ' + e.message);
      return { ok: false, reason: 'api', iterations: iter, apiCalls, changed: [...changed], lastTest, messages };
    }
    messages.push({ role: 'assistant', content: reply });

    let plan;
    try {
      plan = validatePlan(parseReply(reply), dir);
    } catch (e) {
      out('model reply was not valid protocol JSON: ' + e.message);
      messages.push({
        role: 'user',
        content: 'RESULTS: your previous reply was not valid protocol JSON (' + e.message + '). Reply with ONLY the JSON object described in the protocol — no prose, no fences.',
      });
      continue;
    }

    if (plan.plan) out('plan: ' + plan.plan);
    if (plan.message) out('note: ' + plan.message);
    for (const op of plan.ops) out('  op: ' + describeOp(op));

    if (dry) {
      out('');
      out('dry run — ops printed, nothing applied.');
      return { ok: true, dry: true, iterations: iter, apiCalls, changed: [], lastTest: null, messages };
    }

    // Apply ops (permission-gated); stop the round on the first failure.
    const results = [];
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
        results.push('OK  ' + describeOp(op) + (op.op === 'read' || op.op === 'run' ? '\n' + r : ''));
        if (op.op === 'write' || op.op === 'edit' || op.op === 'delete') changed.add(op.path);
      } catch (e) {
        results.push('ERR ' + describeOp(op) + ' -> ' + e.message);
        opFailed = true;
        break;
      }
    }

    // Run the tests (unless a hard op failure already decided the round).
    let testText = 'tests: (no test command)';
    if (testCmd && !opFailed) {
      const r = await runCommand(dir, testCmd);
      lastTest = { cmd: testCmd, code: r.code };
      let tout = r.out || '';
      if (tout.length > TEST_OUTPUT_CAP) tout = tout.slice(-TEST_OUTPUT_CAP) + '\n[earlier output truncated]';
      testText = 'tests: `' + testCmd + '` exited ' + r.code + (tout ? '\n' + tout : '');
      out('tests: `' + testCmd + '` -> exit ' + r.code);
    } else if (testCmd && opFailed) {
      testText = 'tests: skipped this round (an op failed)';
    }

    const testsPass = testCmd ? (lastTest && lastTest.code === 0 && !opFailed) : null;
    if (plan.done && !opFailed && !blockedAny && testsPass !== false) {
      out('');
      out('model reports the task complete.');
      return { ok: true, iterations: iter, apiCalls, changed: [...changed], lastTest, messages };
    }
    if (!plan.ops.length && !opFailed && testsPass === true) {
      out('');
      out('no further ops and tests pass — treating the task as complete.');
      return { ok: true, iterations: iter, apiCalls, changed: [...changed], lastTest, messages };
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
  return { ok: false, reason: 'max-iterations', iterations: maxIter, apiCalls, changed: [...changed], lastTest, messages };
}

module.exports = { runTask, FORGE_INSTRUCTIONS, detectTestCommand };
