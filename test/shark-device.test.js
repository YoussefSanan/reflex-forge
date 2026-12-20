'use strict';
/* Shark-challenge acceptance: linking that a first-time Windows user
   can finish, and a coding loop that recovers instead of dying. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const remote = require('../lib/agent/remote');
const { runTask, isTransientApiError, trimContext } = require('../lib/loop');
const { applyOp, shellFor } = require('../lib/ops');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-shark-'));
  process.env.REFLEX_AGENT_HOME = path.join(root, 'agent-home');
  delete process.env.REFLEX_AGENT_OFF;
  delete process.env.REFLEX_SERVER;
  const logs = [];
  return { root, logs, log: (s) => logs.push(String(s)) };
}
function stubFetch(handler) {
  const calls = [];
  const fetchFn = async (url, opts) => {
    const route = new URL(url).pathname;
    const body = opts && opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ route, body });
    const r = await handler(route, body, calls);
    const status = (r && r.status) || 200;
    return { status, ok: status >= 200 && status < 300, text: async () => JSON.stringify((r && r.json) || {}) };
  };
  return { fetchFn, calls, to: (route) => calls.filter((c) => c.route === route) };
}
const noSleep = async () => {};

test('pair: already linked machine does NOT mint a duplicate device', async () => {
  const { logs, log } = setup();
  const stub = stubFetch((route) => route === '/api/device/heartbeat'
    ? { json: { ok: true } }
    : { status: 500, json: { error: 'must not be called' } });
  const r = await remote.pair({
    fetchFn: stub.fetchFn, log, sleepFn: noSleep, open: false,
    existingDevice: { deviceToken: 'tok', deviceId: 7, name: 'PC', accountLabel: 'a@b.co' },
  });
  assert.equal(r.alreadyLinked, true);
  assert.equal(stub.to('/api/device/pair/start').length, 0, 'no new pair code');
  assert.ok(logs.join('\n').includes('مربوط'));
  assert.ok(logs.join('\n').includes('a@b.co'), 'account named so mismatch is visible');
});

test('pair: expired code auto-retries with a fresh code, then links with account label', async () => {
  const { logs, log } = setup();
  let starts = 0;
  /* Updated 2026-12-15 (intentional new behaviour): after minting,
   * pair confirms with a heartbeat bearing the NEW token before
   * claiming success; the stub answers it 200 like a real server. */
  const stub = stubFetch((route) => {
    if (route === '/api/device/heartbeat') return { json: { ok: true, online: true } };
    if (route === '/api/device/pair/start') {
      starts++;
      return { json: { code: 'CODE-' + starts, deviceSecret: 's' + starts, pollIntervalMs: 1 } };
    }
    if (route === '/api/device/pair/poll') {
      return starts < 2
        ? { json: { status: 'expired' } }
        : { json: { deviceToken: 'tok2', deviceId: 9, accountLabel: 'shark@x.co' } };
    }
    return { status: 404, json: {} };
  });
  const r = await remote.pair({ fetchFn: stub.fetchFn, log, sleepFn: noSleep, open: false });
  assert.equal(starts, 2, 'fresh code issued automatically');
  assert.equal(r.accountLabel, 'shark@x.co');
  assert.equal(remote.loadDevice().accountLabel, 'shark@x.co');
  assert.ok(logs.join('\n').includes('كود جديد'));
  assert.ok(!logs.join('\n').includes('tok2'));
});

test('pair: revoked old token falls through to a fresh link', async () => {
  const { log } = setup();
  /* Updated 2026-12-15 (intentional new behaviour): heartbeat is
   * now probed twice — the OLD token (401, revoked) and, after the
   * fresh mint, a confirming heartbeat with the NEW token (200).
   * The stub distinguishes them by call order. */
  let heartbeats = 0;
  const stub = stubFetch((route) => {
    if (route === '/api/device/heartbeat') {
      heartbeats++;
      return heartbeats === 1
        ? { status: 401, json: {} }
        : { json: { ok: true, online: true } };
    }
    if (route === '/api/device/pair/start') return { json: { code: 'AAAA-BBBB', deviceSecret: 's', pollIntervalMs: 1 } };
    return { json: { deviceToken: 'tok3', deviceId: 3 } };
  });
  const r = await remote.pair({
    fetchFn: stub.fetchFn, log, sleepFn: noSleep, open: false,
    existingDevice: { deviceToken: 'old', deviceId: 1 },
  });
  assert.equal(r.deviceId, 3);
  assert.ok(!r.alreadyLinked);
  assert.equal(r.verified, true, 'fresh link confirmed by heartbeat');
  assert.equal(heartbeats, 2, 'old-token probe + new-token confirmation');
});

test('serve lock: second runner is refused, stale lock is taken over', async () => {
  const { root, logs, log } = setup();
  const lockPath = path.join(root, 'serve.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid + 100000, at: 'x' }));
  // dead pid -> takeover succeeds and releases cleanly
  const lock = remote._internals.acquireServeLock({ lockPath });
  assert.ok(lock, 'stale lock taken over');
  lock.release();
  assert.ok(!fs.existsSync(lockPath));
  // live pid (this process, written as another owner) -> refused via serve
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 1, at: 'x' }));
  const r = await remote.serve({ log, lockPath, token: 'tok', maxPolls: 1, fetchFn: async () => ({ status: 200, ok: true, text: async () => '{}' }) });
  assert.equal(r.stopped, 'already-running');
  assert.ok(logs.join('\n').includes('شغال على الجهاز ده أصلاً'));
});

test('loop: transient API error retries instead of killing the task', async () => {
  const { root } = setup();
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(root, 'a.js'), 'module.exports = 1;\n');
  let calls = 0;
  const api = { chat: async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('HTTP 503'), { status: 503 });
    return JSON.stringify({ plan: 'done', ops: [{ op: 'write', path: 'a.js', content: 'module.exports = 2;\n' }], done: true });
  } };
  const r = await runTask({ api, dir: root, task: 'bump', cmd: 'node -e "process.exit(0)"', maxIter: 3, mode: 'auto', out: () => {}, useGit: false });
  assert.equal(r.ok, true);
  assert.ok(isTransientApiError(Object.assign(new Error('x'), { status: 429 })));
  assert.ok(!isTransientApiError(Object.assign(new Error('x'), { status: 401 })));
});

test('loop: invalid JSON does not burn a work iteration', async () => {
  const { root } = setup();
  const replies = [
    'sorry, here is prose not json',
    JSON.stringify({ plan: 'work', ops: [{ op: 'write', path: 'b.js', content: 'x' }], done: true }),
    JSON.stringify({ plan: 'review', ops: [], done: true }),
  ];
  const api = { chat: async () => replies.shift() || JSON.stringify({ done: true, ops: [] }) };
  const r = await runTask({ api, dir: root, task: 'make b', cmd: null, maxIter: 1, mode: 'auto', out: () => {}, useGit: false });
  assert.equal(r.ok, true, 'one work iteration still enough after a formatting slip');
  assert.equal(r.reviewed, true, 'self-review runs even with no test command');
});

test('ops: Windows shell + edit anchor hint with actual lines', async () => {
  const { root } = setup();
  assert.equal(shellFor('npm test', 'win32').args[0], '/d');
  assert.equal(shellFor('npm test', 'linux').cmd, '/bin/sh');
  fs.writeFileSync(path.join(root, 'c.js'), 'function fetchUser(id) { return id; }\n');
  await assert.rejects(
    applyOp(root, { op: 'edit', path: 'c.js', find: 'async function fetchUser(id)', replace: 'x' }),
    /Actual lines containing "fetchUser":\n1: function fetchUser/);
});

test('loop context trim keeps task turn and newest turns', () => {
  const msgs = [{ role: 'user', content: 'TASK' }];
  for (let i = 0; i < 20; i++) msgs.push({ role: i % 2 ? 'user' : 'assistant', content: 'x'.repeat(5000) + i });
  trimContext(msgs);
  assert.equal(msgs[0].content, 'TASK');
  assert.ok(msgs.reduce((n, m) => n + m.content.length, 0) <= 60000 + 5000);
  assert.ok(msgs[msgs.length - 1].content.endsWith('19'));
});
