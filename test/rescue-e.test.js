'use strict';
/* Rescue-E acceptance: timeouts kill trees, evidence is real,
 * results survive network blips, coding sessions resume. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const remote = require('../lib/agent/remote');
const { Executor } = require('../lib/agent/executor');
const { createAudit } = require('../lib/agent/audit');
const { runCommand } = require('../lib/ops');
const { runTask, loadSession } = require('../lib/loop');
const { DEFAULT_BASE } = require('../lib/api');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-rescue-e-'));
  const sandbox = path.join(root, 'project');
  fs.mkdirSync(sandbox, { recursive: true });
  process.env.REFLEX_AGENT_HOME = path.join(root, 'agent-home');
  delete process.env.REFLEX_AGENT_OFF;
  delete process.env.REFLEX_SERVER;
  const logs = [];
  return { root, sandbox, logs, log: (s) => logs.push(String(s)) };
}
function stubFetch(handler) {
  const calls = [];
  const fetchFn = async (url, opts) => {
    const route = new URL(url).pathname;
    const body = opts && opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ route, body });
    const r = await handler(route, body, calls);
    const status = (r && r.status) || 200;
    return { status, ok: status >= 200 && status < 300,
      text: async () => JSON.stringify((r && r.json) || {}) };
  };
  return { fetchFn, calls, to: (route) => calls.filter((c) => c.route === route) };
}
const noSleep = async () => {};

test('api default base is the canonical domain, not the old vercel origin', () => {
  assert.equal(DEFAULT_BASE, 'https://reflexai.online');
});

test('selfupdate legacy entry delegates to the signed updater (no unsigned install)', () => {
  const su = require('../lib/selfupdate');
  const uv = require('../lib/updateverify');
  assert.equal(su.checkAndUpdate, uv.checkAndUpdate);
});

test('runCommand: timeout is flagged, distinct from exit failure', async () => {
  const { sandbox } = setup();
  const r = await runCommand(sandbox,
    process.platform === 'win32' ? 'ping -n 5 127.0.0.1' : 'sleep 5', 300);
  assert.equal(r.timedOut, true);
  const ok = await runCommand(sandbox, 'echo hello-rescue');
  assert.equal(ok.code, 0);
  assert.equal(ok.timedOut, false);
  assert.ok(ok.out.includes('hello-rescue'));
});

test('runCommand: timeout kills grandchildren, not just the shell', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX process-group proof');
  const { root, sandbox } = setup();
  const marker = path.join(root, 'grandchild-lived.txt');
  const r = await runCommand(sandbox,
    '(sleep 1; echo alive > ' + JSON.stringify(marker) + ') & sleep 5', 300);
  assert.equal(r.timedOut, true);
  await new Promise((res) => setTimeout(res, 1600));
  assert.equal(fs.existsSync(marker), false,
    'grandchild must be dead, not left holding ports/files');
});

test('executeTask: shell + copy results become real evidence; result retries a 503', async () => {
  const { root, sandbox, log } = setup();
  fs.writeFileSync(path.join(sandbox, 'a.txt'), 'x');
  let resultCalls = 0;
  /* Updated 2026-12-15 (intentional new behaviour): fs.copy and
   * shell.run are never-auto, so each needs a REAL bound approval
   * (unique id, content hash over the exact params, expiry,
   * single-use) relayed and polled — the old bare {ok:true} stub
   * carried no approvalId, so the runner rightly refused. This
   * stub mirrors the server contract instead of weakening it. */
  const policy = require('../lib/agent/policy');
  const approvals = new Map();
  let approvalSeq = 0;
  const stub = stubFetch((route, body) => {
    if (route.endsWith('/result')) {
      resultCalls++;
      return resultCalls < 2 ? { status: 503, json: {} } : { json: { ok: true } };
    }
    if (route.endsWith('/approval')) {
      const approvalId = 'ap-e1-' + (++approvalSeq);
      const contentHash = policy.approvalContentHash(
        'e1', null, body.action, body.detail, body.params || null);
      const expiresAt = Date.now() + 60000;
      approvals.set(approvalId, { contentHash, expiresAt, action: body.action });
      return { json: { approvalId, contentHash, expiresAt, status: 'pending' } };
    }
    if (route.startsWith('/api/device/approvals/')) {
      const rec = approvals.get(route.split('/').pop());
      if (!rec) return { status: 404, json: {} };
      return { json: { status: 'approved', contentHash: rec.contentHash,
        expiresAt: rec.expiresAt, consumed: false } };
    }
    return { json: { ok: true } };
  });
  const replies = [
    { plan: 'x', done: false, ops: [
      { op: 'fs.copy', from: 'a.txt', to: 'b.txt' },
      { op: 'shell.run', command: 'echo evidence-out' },
    ] },
    { done: true, ops: [], message: 'خلصت واتأكدت' },
  ];
  const api = { chat: async () => JSON.stringify(replies.shift() ||
    { done: true, ops: [], message: 'done' }) };
  const executor = new Executor({
    sandboxDir: sandbox, audit: createAudit(path.join(root, 'audit.jsonl')),
    grants: [], dryOpen: true,
  });
  const r = await remote.executeTask({ id: 'e1', text: 'انسخ وشغل' }, {
    fetchFn: stub.fetchFn, token: 'tok', log, sleepFn: noSleep, executor, api,
  });
  assert.equal(r.ok, true);
  assert.equal(approvals.size, 2, 'copy + shell: one bound approval each');
  assert.deepEqual([...approvals.values()].map((a) => a.action), ['fs.copy', 'shell.run']);
  assert.equal(r.resultPosted, true, 'result survived the 503 via retry');
  const results = stub.to('/api/device/tasks/e1/result');
  assert.equal(results.length, 2);
  const ev = results[1].body.evidence || [];
  assert.ok(ev.some((e) => e.kind === 'file' && e.detail.endsWith('b.txt')),
    'fs.copy {to} is file evidence: ' + JSON.stringify(ev));
  assert.ok(ev.some((e) => e.kind === 'command_output' &&
    e.detail.includes('exit 0') && e.detail.includes('evidence-out')),
    'shell {code,out} is command evidence: ' + JSON.stringify(ev));
});

test('executeTask: 409 on result counts as posted (no re-execution trigger)', async () => {
  const { root, sandbox, log } = setup();
  const stub = stubFetch((route) => route.endsWith('/result')
    ? { status: 409, json: { error: 'task_not_running' } }
    : { json: { ok: true } });
  const api = { chat: async () => JSON.stringify(
    { done: true, ops: [{ op: 'fs.write', path: 'n.txt', content: 'x' }], message: 'تمام' }) };
  const executor = new Executor({
    sandboxDir: sandbox, audit: createAudit(path.join(root, 'audit.jsonl')),
    grants: [], dryOpen: true,
  });
  const r = await remote.executeTask({ id: 'e2', text: 'اكتب' }, {
    fetchFn: stub.fetchFn, token: 'tok', log, sleepFn: noSleep, executor, api,
  });
  assert.equal(r.resultPosted, true);
  assert.equal(stub.to('/api/device/tasks/e2/result').length, 1, 'no retry storm on 409');
});

test('pair: token from another server does not count as already-linked here', async () => {
  const { log } = setup();
  const stub = stubFetch((route) => {
    if (route === '/api/device/pair/start') {
      return { json: { code: 'NEW-CODE', deviceSecret: 's1', pollIntervalMs: 1 } };
    }
    if (route === '/api/device/pair/poll') {
      return { json: { deviceToken: 'tok2', deviceId: 9, accountLabel: 'a@b.co' } };
    }
    return { status: 500, json: { error: 'heartbeat must not be probed on the wrong server' } };
  });
  const r = await remote.pair({
    fetchFn: stub.fetchFn, log, sleepFn: noSleep, open: false,
    existingDevice: { deviceToken: 'old', deviceId: 3, server: 'https://old.example' },
  });
  assert.equal(r.alreadyLinked, undefined);
  assert.equal(r.deviceId, 9);
  assert.equal(stub.to('/api/device/pair/start').length, 1);
});

test('coding loop: session checkpoint each run, resume note, Arabic progress, evidence', async () => {
  const { sandbox, logs, log } = setup();
  fs.writeFileSync(path.join(sandbox, 'package.json'),
    JSON.stringify({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } }));
  const replies = [
    { plan: 'p', done: false, ops: [{ op: 'create', path: 'a.js', content: 'module.exports=1;\n' }] },
    { done: true, ops: [], message: 'done' },
    { done: true, ops: [], message: 'confirmed' },
  ];
  const api = { chat: async () => JSON.stringify(replies.shift()) };
  const r = await runTask({
    api, dir: sandbox, task: 'add a.js', out: log, useGit: false, mode: 'auto', maxIter: 4,
  });
  assert.equal(r.ok, true);
  assert.ok(r.evidence.some((e) => e.kind === 'file' && e.detail === 'a.js'));
  assert.ok(r.evidence.some((e) => e.kind === 'command_output' && /exit 0/.test(e.detail)));
  const sess = loadSession(sandbox);
  assert.equal(sess.status, 'done');
  assert.deepEqual(sess.changed, ['a.js']);
  assert.ok(logs.join('\n').includes('بشتغل'), 'plain Arabic progress');
  assert.ok(logs.join('\n').includes('الاختبارات نجحت'));

  // Simulate a crashed run, then resume: model must be told not to redo work.
  const { saveSessionForTest } = {};
  void saveSessionForTest;
  fs.writeFileSync(path.join(sandbox, '.reflex-forge', 'session.json'), JSON.stringify({
    task: 'add a.js', status: 'running', iterations: 2, changed: ['a.js'],
    lastTest: { cmd: 'npm test', code: 1 }, at: new Date().toISOString(),
  }));
  let seenFirst = '';
  const api2 = { chat: async ({ messages }) => {
    seenFirst = messages.map((m) => m.content).join('\n');
    return JSON.stringify({ done: true, ops: [], message: 'already done, verified' });
  } };
  const r2 = await runTask({
    api: api2, dir: sandbox, task: 'add a.js', out: log, useGit: false,
    mode: 'auto', maxIter: 2, resume: true,
  });
  assert.equal(r2.ok, true);
  assert.ok(seenFirst.includes('RESUME'), 'resume context reaches the model');
  assert.ok(seenFirst.includes('a.js'));
  assert.ok(logs.join('\n').includes('بكمل من حيث وقفنا'));
});

test('coding loop: test timeout is not reported as a test failure verdict', async () => {
  const { sandbox, logs, log } = setup();
  fs.writeFileSync(path.join(sandbox, 'package.json'), JSON.stringify({
    name: 'x',
    scripts: { test: process.platform === 'win32' ? 'ping -n 5 127.0.0.1' : 'sleep 5' },
  }));
  const seen = [];
  const replies = [
    { plan: 'p', done: false, ops: [{ op: 'create', path: 'b.js', content: '1;\n' }] },
    { done: true, ops: [], message: 'done anyway' },
    { done: true, ops: [], message: 'confirmed' },
  ];
  const api = { chat: async ({ messages }) => {
    seen.push(messages.map((m) => m.content).join('\n'));
    return JSON.stringify(replies.shift() || { done: true, ops: [], message: 'x' });
  } };
  const r = await runTask({
    api, dir: sandbox, task: 'add b.js', out: log, useGit: false,
    mode: 'auto', maxIter: 3, testTimeoutMs: 400,
  });
  assert.equal(r.lastTest.timedOut, true);
  assert.ok(seen.join('\n').includes('TIMED OUT'), 'model told timeout != failure');
  assert.ok(logs.join('\n').includes('مش نتيجة فشل'), 'user told in Arabic');
});
