'use strict';
/* Conversation-context battery (2026-12-12): owner screenshot —
 * Reflex gave steps to save ai_analyzer.py and run it, he said
 * «اعمله انت على جهازي», task marked «خلصت» asking clarification,
 * nothing executed. Pins: context defines task, empty done
 * rejected, coding write→run→fix→verify. */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const { runDesktopTask, DESKTOP_INSTRUCTIONS } = require('../lib/agent/loop');

function fakeApi(replies) {
  const q = replies.slice();
  const seen = [];
  return { seen, chat: async (call) => { seen.push(JSON.stringify(call.messages));
    return JSON.stringify(q.length ? q.shift() : { done: true, ops: [], message: 'done' }); } };
}
function fakeExecutor(handler) {
  const calls = [];
  return { calls, audit: { path: '/tmp/audit', record() {} },
    async execute(action, args) { calls.push({ action, args });
      const r = handler ? handler(action, args, calls) : null;
      return r || { ok: true, tier: 'write', result: { action } }; },
    async closeBrowser() {} };
}
const quiet = () => {};
const TASK = 'اعمله انت على جهازي\n\n[سياق المحادثة قبل الطلب:\nريفلكس: 1. احفظ الملف باسم ai_analyzer.py\n```python\nprint("hi")\n```\n2. شغّل الأمر: python ai_analyzer.py]';

test('instructions: context is the task, no clarification, coding loop', () => {
  assert.match(DESKTOP_INSTRUCTIONS, /CONTEXT IS THE TASK/);
  assert.match(DESKTOP_INSTRUCTIONS, /NEVER ask the user to clarify/);
  assert.match(DESKTOP_INSTRUCTIONS, /exact code from context/);
});

test('exact scenario: write ai_analyzer.py from context, run, verify', async () => {
  const exec = fakeExecutor((action) => {
    if (action === 'shell.run') return { ok: true, result: { stdout: 'hi\n', exitCode: 0 } };
    return null;
  });
  const api = fakeApi([
    { ops: [{ op: 'fs.write', path: 'ai_analyzer.py', content: 'print("hi")\n' },
            { op: 'shell.run', command: 'python ai_analyzer.py' }], done: false },
    { done: true, ops: [], message: 'عملت ai_analyzer.py وشغلته والناتج hi' },
  ]);
  const r = await runDesktopTask({ api, dir: os.tmpdir(), task: TASK,
    executor: exec, out: quiet, visionEnabled: false, useMemory: false });
  assert.equal(r.ok, true);
  assert.ok(exec.calls.some((c) => c.action === 'fs.write' && /ai_analyzer\.py/.test(c.args.path)));
  assert.ok(exec.calls.some((c) => c.action === 'shell.run'));
  assert.match(api.seen[0], /ai_analyzer\.py/);
});

test('empty done asking clarification is rejected, then executes', async () => {
  const exec = fakeExecutor();
  const api = fakeApi([
    { done: true, ops: [], message: 'أهلاً بك! يرجى توضيح المهمة أو الخطوات التي ترغب في تنفيذها على جهازك' },
    { ops: [{ op: 'fs.write', path: 'ai_analyzer.py', content: 'print("hi")' },
            { op: 'shell.run', command: 'python ai_analyzer.py' }], done: false },
    { done: true, ops: [], message: 'خلصت فعلاً' },
  ]);
  const r = await runDesktopTask({ api, dir: os.tmpdir(), task: TASK,
    executor: exec, out: quiet, visionEnabled: false, useMemory: false });
  assert.equal(r.ok, true);
  assert.ok(exec.calls.length >= 2, 'must execute after rejection');
  assert.match(api.seen.join(''), /REJECTED/);
});

test('coding fix loop: run error, fix file, re-run ok', async () => {
  let runs = 0;
  const exec = fakeExecutor((action) => {
    if (action === 'shell.run') { runs++;
      return runs === 1
        ? { ok: false, error: 'NameError: prnt is not defined' }
        : { ok: true, result: { stdout: 'hi', exitCode: 0 } }; }
    return null;
  });
  const api = fakeApi([
    { ops: [{ op: 'fs.write', path: 'ai_analyzer.py', content: 'prnt("hi")' },
            { op: 'shell.run', command: 'python ai_analyzer.py' }], done: false },
    { ops: [{ op: 'fs.write', path: 'ai_analyzer.py', content: 'print("hi")' },
            { op: 'shell.run', command: 'python ai_analyzer.py' }], done: false },
    { done: true, ops: [], message: 'صلحته واشتغل' },
  ]);
  const r = await runDesktopTask({ api, dir: os.tmpdir(), task: TASK,
    executor: exec, out: quiet, visionEnabled: false, useMemory: false });
  assert.equal(r.ok, true);
  assert.equal(runs, 2);
});
