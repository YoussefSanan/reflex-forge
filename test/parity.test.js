'use strict';
/* Full execution parity battery (2026-12-12): Reflex executes
 * any ask end-to-end on the paired device like Muse —
 * domain purchase from scratch stopping at payment approval,
 * booking prep, form fill, error recovery, ask/approve gates,
 * routine task approval scope, consequential-click tier. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { runDesktopTask, DESKTOP_INSTRUCTIONS } = require('../lib/agent/loop');
const policy = require('../lib/agent/policy');
const { Executor } = require('../lib/agent/executor');
const { createAudit } = require('../lib/agent/audit');
const remote = require('../lib/agent/remote');

function fakeApi(replies) {
  const q = replies.slice();
  return { chat: async () => JSON.stringify(q.length ? q.shift()
    : { done: true, ops: [], message: 'done' }) };
}
function fakeExecutor(handler) {
  const calls = [];
  return {
    calls,
    audit: { path: '/tmp/audit', record() {} },
    confirm: null, autoYes: false,
    async execute(action, args) {
      calls.push({ action, args });
      const r = handler ? handler(action, args, calls) : null;
      return r || { ok: true, tier: 'write', result: { action } };
    },
    async closeBrowser() {},
  };
}
const quiet = () => {};

test('instructions: full execution, no refusal, ask/approve gates', () => {
  assert.match(DESKTOP_INSTRUCTIONS, /END TO END/);
  assert.match(DESKTOP_INSTRUCTIONS, /NEVER refuse a doable task/);
  assert.match(DESKTOP_INSTRUCTIONS, /user\.ask/);
  assert.match(DESKTOP_INSTRUCTIONS, /user\.approve/);
  assert.match(DESKTOP_INSTRUCTIONS, /FINAL total/);
  // Server rejects instructions >4000 chars (2026-12-12: 4365 broke EVERY device task)
  assert.ok(DESKTOP_INSTRUCTIONS.length <= 4000, 'instructions ' + DESKTOP_INSTRUCTIONS.length + ' > server limit 4000');
});

test('domain purchase from scratch: search, compare, cart, stop at payment approval', async () => {
  const exec = fakeExecutor((action, args) => {
    if (action === 'browser.text') return { ok: true, result: { text: 'reflex-test.online available 66 EGP first year, renews 1809 EGP' } };
    return null;
  });
  const approvals = [];
  const api = fakeApi([
    { plan: 'search registrar', ops: [
      { op: 'task.note', step: 'بدور على الدومين وبقارن الأسعار' },
      { op: 'browser.navigate', url: 'https://www.hostinger.com/domain-name-search' },
      { op: 'browser.type', selector: '#domain', value: 'reflex-test.online' },
      { op: 'browser.click', text: 'Search' },
      { op: 'browser.text' },
    ], done: false },
    { plan: 'add to cart', ops: [
      { op: 'browser.click', text: 'Add to cart' },
      { op: 'browser.text' },
    ], done: false },
    { plan: 'payment gate', ops: [
      { op: 'user.approve', title: 'تأكيد شراء الدومين',
        detail: 'reflex-test.online — الإجمالي 66 جنيه أول سنة، التجديد 1809 جنيه/سنة. هتقف عند الدفع وتكتب الكارت بنفسك.' },
    ], done: false },
    { plan: 'verify', ops: [{ op: 'browser.text' }], done: false },
    { done: true, ops: [], message: 'جهزت الشراء لحد الدفع ووافقت على السعر النهائي' },
  ]);
  const notes = [];
  const r = await runDesktopTask({
    api, dir: os.tmpdir(), task: 'اشتريلي دومين reflex-test.online',
    executor: exec, out: quiet, visionEnabled: false, useMemory: false,
    onApprove: async (title, detail) => { approvals.push({ title, detail }); return true; },
    onProgress: async (s) => notes.push(s),
  });
  assert.equal(r.ok, true);
  assert.equal(approvals.length, 1);
  assert.match(approvals[0].detail, /66 جنيه/);
  assert.match(approvals[0].detail, /1809/);
  assert.ok(notes.length >= 1);
  assert.ok(exec.calls.some((c) => c.action === 'browser.navigate'));
});

test('missing info: user.ask answer continues the task', async () => {
  const exec = fakeExecutor();
  const api = fakeApi([
    { ops: [{ op: 'user.ask', question: 'تحجز لأي يوم؟', options: ['الجمعة', 'السبت'] }], done: false },
    { ops: [{ op: 'browser.navigate', url: 'https://example.com/book' },
            { op: 'browser.type', selector: '#date', value: 'الجمعة' }], done: false },
    { done: true, ops: [], message: 'حجزت الجمعة' },
  ]);
  let seenResults = '';
  const origChat = api.chat;
  api.chat = async (call) => {
    seenResults += JSON.stringify(call.messages);
    return origChat(call);
  };
  const r = await runDesktopTask({
    api, dir: os.tmpdir(), task: 'احجزلي طيران', executor: exec,
    out: quiet, visionEnabled: false, useMemory: false,
    onAsk: async () => 'الجمعة',
  });
  assert.equal(r.ok, true);
  assert.match(seenResults, /الجمعة/);
});

test('error recovery: failed click, model adapts, verifies', async () => {
  let clicks = 0;
  const exec = fakeExecutor((action) => {
    if (action === 'browser.click' && ++clicks === 1) {
      return { ok: false, error: 'element not found: #submit-old' };
    }
    if (action === 'browser.text') return { ok: true, result: { text: 'تم الاستلام بنجاح' } };
    return null;
  });
  const api = fakeApi([
    { ops: [{ op: 'browser.click', selector: '#submit-old' }], done: false },
    { ops: [{ op: 'browser.click', text: 'إرسال الطلب' },
            { op: 'verify.text', contains: 'تم الاستلام' }], done: false },
    { done: true, ops: [], message: 'اتأكدت: تم الاستلام' },
  ]);
  const r = await runDesktopTask({
    api, dir: os.tmpdir(), task: 'املالي الاستمارة وابعتها', executor: exec,
    out: quiet, visionEnabled: false, useMemory: false,
    onApprove: async () => true,
  });
  assert.equal(r.ok, true);
  assert.equal(clicks, 2);
});

test('approval denied: task does not claim success', async () => {
  const exec = fakeExecutor();
  const api = fakeApi([
    { ops: [{ op: 'user.approve', title: 'دفع 500 جنيه', detail: 'طلب أكل' }], done: false },
    { done: true, ops: [], message: 'وقفت لأنك موافقتش' },
  ]);
  const r = await runDesktopTask({
    api, dir: os.tmpdir(), task: 'اطلبلي أكل', executor: exec,
    out: quiet, visionEnabled: false, useMemory: false,
    onApprove: async () => false,
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'blocked');
});

test('consequential clicks are critical tier in any language', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-parity-'));
  const ex = new Executor({ sandboxDir: root, audit: createAudit(path.join(root, 'a.jsonl')), grants: [] });
  assert.equal(ex.tierFor('browser.click', { text: 'Pay now' }), 'critical');
  assert.equal(ex.tierFor('browser.click', { text: 'تأكيد الطلب' }), 'critical');
  assert.equal(ex.tierFor('browser.click', { text: 'ادفع الآن' }), 'critical');
  assert.equal(ex.tierFor('browser.click', { text: 'Send' }), 'critical');
  assert.equal(ex.tierFor('browser.click', { text: 'Search' }), 'write');
  assert.equal(ex.tierFor('browser.navigate', { url: 'https://x.com' }), 'write');
  assert.equal(policy.isConsequential('browser.type', { text: 'Pay now' }), false);
});

test('remote: one routine approval covers navigation; ask answer flows back', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-parity-remote-'));
  process.env.REFLEX_AGENT_HOME = path.join(root, 'home');
  delete process.env.REFLEX_AGENT_OFF;
  const approvals = [];
  let approvalSeq = 0;
  const fetchFn = async (url, opts) => {
    const route = new URL(url).pathname;
    const body = opts.body ? JSON.parse(opts.body) : {};
    let json = { ok: true };
    if (route.endsWith('/approval')) {
      approvalSeq++;
      approvals.push(body);
      json = { approvalId: approvalSeq };
    } else if (route.startsWith('/api/device/approvals/')) {
      const a = approvals[Number(route.split('/').pop()) - 1];
      json = { status: 'approved', answer: a && a.tier === 'question' ? 'القاهرة' : null };
    }
    return { status: 200, ok: true, text: async () => JSON.stringify(json) };
  };
  const exec = new Executor({
    sandboxDir: root, audit: createAudit(path.join(root, 'a.jsonl')),
    grants: [], dryOpen: true,
  });
  // Stub browser so navigate/click/type succeed without Chrome.
  exec.browser = {
    navigate: async (url) => ({ url }),
    click: async () => ({ clicked: true }),
    type: async () => ({ typed: true }),
    text: async () => 'available',
    locate: async () => null,
    close: async () => {},
  };
  const api = fakeApi([
    { ops: [{ op: 'browser.navigate', url: 'https://example.com' },
            { op: 'browser.click', text: 'Search' },
            { op: 'browser.type', selector: '#city', value: 'test' }], done: false },
    { ops: [{ op: 'user.ask', question: 'أي مدينة؟' }], done: false },
    { ops: [{ op: 'browser.click', text: 'Pay now' }], done: false },
    { done: true, ops: [], message: 'خلصت' },
  ]);
  const r = await remote.executeTask(
    { id: 7, text: 'احجزلي حاجة' },
    { fetchFn, executor: exec, api, token: 'tok', dir: root,
      log: quiet, sleepFn: async () => {}, approvalPollMs: 1 });
  assert.equal(r.ok, true, r.summary);
  // 1 routine (covers 3 ops) + 1 question + 1 critical pay click.
  assert.equal(approvals.length, 3, JSON.stringify(approvals.map((a) => a.action + ':' + a.tier)));
  assert.equal(approvals[0].tier, 'write');
  assert.match(approvals[0].detail, /بتغطي خطوات المهمة العادية/);
  assert.equal(approvals[1].tier, 'question');
  assert.equal(approvals[2].tier, 'critical');
});
