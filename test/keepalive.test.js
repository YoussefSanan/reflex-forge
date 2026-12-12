'use strict';
/** Keep-alive battery (2026-12-12 «افتح فيسبوك» → device offline):
 * heartbeat during a long task, crashed task never kills runner,
 * network drop + reconnect, queued task executes, keep-awake
 * commands/mode/battery/intent. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const remote = require('../lib/agent/remote');
const keepawake = require('../lib/agent/keepawake');
const { Executor } = require('../lib/agent/executor');
const { createAudit } = require('../lib/agent/audit');

const TOKEN = 'devtok_KEEPALIVE_SECRET';
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-ka-test-'));
  const sandbox = path.join(root, 'project');
  fs.mkdirSync(sandbox, { recursive: true });
  process.env.REFLEX_AGENT_HOME = path.join(root, 'agent-home');
  delete process.env.REFLEX_AGENT_OFF;
  delete process.env.REFLEX_KEEP_AWAKE;
  keepawake._resetForTests();
  const logs = [];
  return { root, sandbox, logs, log: (s) => logs.push(String(s)) };
}
function executorIn(sandbox, root) {
  return new Executor({
    sandboxDir: sandbox, audit: createAudit(path.join(root, 'audit.jsonl')),
    grants: [], dryOpen: true,
  });
}
function stubFetch(handler) {
  const calls = [];
  const fetchFn = async (url, opts) => {
    const route = new URL(url).pathname;
    const body = opts && opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method: opts.method, route, body });
    const r = await handler(opts.method, route, body, calls);
    const status = (r && r.status) || 200;
    return { status, text: async () => JSON.stringify(r.json || {}) };
  };
  return { fetchFn, calls, to: (route) => calls.filter((c) => c.route === route) };
}
const noSleep = async () => {};
const fakeApi = (steps) => {
  let i = 0;
  return { chat: async () => JSON.stringify(steps[Math.min(i++, steps.length - 1)]) };
};

test('keepalive: heartbeat keeps firing DURING a long task (no offline starvation)', async () => {
  const { root, sandbox, log } = setup();
  let nextCalls = 0;
  const stub = stubFetch((m, route) => {
    if (route === '/api/device/heartbeat') return { json: { ok: true } };
    if (route === '/api/device/tasks/next') {
      nextCalls++;
      return nextCalls === 1
        ? { json: { task: { id: 'ka1', text: 'مهمة طويلة' } } }
        : { json: { task: null } };
    }
    return { json: { ok: true } };
  });
  // Planner takes ~350ms (approval/challenge-style wait).
  const slowApi = { chat: async () => {
    await new Promise((r) => setTimeout(r, 350));
    return JSON.stringify({ done: true, ops: [], message: 'خلصت' });
  } };
  const r = await remote.serve({
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    taskPollMs: 1, heartbeatMs: 50, maxPolls: 2,
    dir: sandbox, api: slowApi, executor: executorIn(sandbox, root),
    keepAwakeOpts: { platform: 'unsupported-test' },
  });
  assert.equal(r.tasksRun, 1);
  const beats = stub.to('/api/device/heartbeat').length;
  assert.ok(beats >= 4, 'heartbeat fired during task, got ' + beats);
});

test('keepalive: crashed task never kills the runner; next task runs', async () => {
  const { root, sandbox, logs, log } = setup();
  let nextCalls = 0;
  const stub = stubFetch((m, route) => {
    if (route === '/api/device/heartbeat') return { json: { ok: true } };
    if (route === '/api/device/tasks/next') {
      nextCalls++;
      if (nextCalls === 1) return { json: { task: { id: 'boom', text: 'هتنهار' } } };
      if (nextCalls === 2) return { json: { task: { id: 'ok2', text: 'مهمة سليمة' } } };
      return { json: { task: null } };
    }
    return { json: { ok: true } };
  });
  let chatCalls = 0;
  const api = { chat: async () => {
    chatCalls++;
    if (chatCalls === 1) throw new Error('planner exploded');
    return JSON.stringify({ done: true, ops: [], message: 'خلصت' });
  } };
  const r = await remote.serve({
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    taskPollMs: 1, heartbeatMs: 60000, maxPolls: 3,
    dir: sandbox, api, executor: executorIn(sandbox, root),
    keepAwakeOpts: { platform: 'unsupported-test' },
  });
  assert.equal(r.tasksRun, 2, 'runner survived and ran the next task');
  assert.equal(stub.to('/api/device/tasks/ok2/result')[0].body.status, 'done');
  assert.ok(!logs.join('\n').includes(TOKEN));
});

test('keepalive: network drop backs off, reconnects, queued task executes', async () => {
  const { root, sandbox, logs, log } = setup();
  let polls = 0;
  const stub = stubFetch((m, route) => {
    if (route === '/api/device/heartbeat') return { json: { ok: true } };
    if (route === '/api/device/tasks/next') {
      polls++;
      if (polls <= 2) throw new Error('ECONNRESET');
      if (polls === 3) return { json: { task: { id: 'q1', text: 'افتح فيسبوك' } } };
      return { json: { task: null } };
    }
    return { json: { ok: true } };
  });
  const r = await remote.serve({
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    taskPollMs: 1, heartbeatMs: 60000, maxPolls: 4,
    dir: sandbox, api: fakeApi([{ done: true, ops: [], message: 'فتح' }]),
    executor: executorIn(sandbox, root),
    keepAwakeOpts: { platform: 'unsupported-test' },
  });
  assert.equal(r.tasksRun, 1);
  assert.equal(stub.to('/api/device/tasks/q1/result')[0].body.status, 'done');
  assert.ok(logs.some((l) => /رجع الاتصال/.test(l)), 'reconnect logged plainly');
});

test('keepawake: platform commands (win32 SetThreadExecutionState, mac caffeinate, linux inhibit)', () => {
  const win = keepawake.keepAwakeCommand('win32');
  assert.equal(win.cmd, 'powershell.exe');
  assert.ok(win.args.join(' ').includes('SetThreadExecutionState'));
  assert.ok(win.args.join(' ').includes('2147483649'));
  assert.deepEqual(keepawake.keepAwakeCommand('darwin'), { cmd: 'caffeinate', args: ['-i'] });
  const lin = keepawake.keepAwakeCommand('linux');
  assert.equal(lin.cmd, 'systemd-inhibit');
  assert.ok(lin.args.includes('--what=sleep'));
  assert.equal(keepawake.keepAwakeCommand('plan9'), null);
});

test('keepawake: refcount acquire/release with injected spawn', () => {
  setup();
  let spawned = 0; let killed = 0;
  const spawnFn = () => { spawned++; return { on() {}, unref() {}, kill() { killed++; } }; };
  assert.equal(keepawake.acquire({ platform: 'darwin', spawnFn }), true);
  assert.equal(keepawake.acquire({ platform: 'darwin', spawnFn }), true);
  assert.equal(spawned, 1, 'one holder process');
  assert.equal(keepawake.isHeld(), true);
  keepawake.release();
  assert.equal(killed, 0, 'still held by second ref');
  keepawake.release();
  assert.equal(killed, 1, 'released at zero: sleep allowed');
  assert.equal(keepawake.isHeld(), false);
});

test('keepawake: chat intent + persistent mode + expiry', () => {
  setup();
  assert.equal(keepawake.detectIntent('متقفلش الجهاز واشتغل طول الليل'), 'on');
  assert.equal(keepawake.detectIntent('اقفل وضع عدم النوم'), 'off');
  assert.equal(keepawake.detectIntent('افتح فيسبوك'), null);
  assert.equal(keepawake.modeState().on, false);
  const m = keepawake.setMode(true, 60000);
  assert.equal(keepawake.modeState().on, true);
  assert.equal(keepawake.modeState(m.until + 1).on, false, 'expired mode reads off');
  keepawake.setMode(true, 60000);
  keepawake.setMode(false);
  assert.equal(keepawake.modeState().on, false);
});

test('keepawake: battery warning on laptop battery, silent on AC', async () => {
  setup();
  const onBatt = await keepawake.batteryState({
    platform: 'win32',
    execFn: async () => '{"BatteryStatus":1,"EstimatedChargeRemaining":42}',
  });
  assert.deepEqual(onBatt, { onBattery: true, percent: 42 });
  assert.ok(/البطارية/.test(keepawake.batteryWarning(onBatt)));
  const onAc = await keepawake.batteryState({
    platform: 'win32',
    execFn: async () => '{"BatteryStatus":2,"EstimatedChargeRemaining":100}',
  });
  assert.equal(keepawake.batteryWarning(onAc), '');
  const mac = await keepawake.batteryState({
    platform: 'darwin',
    execFn: async () => "Now drawing from 'Battery Power'\n -InternalBattery-0 87%; discharging",
  });
  assert.deepEqual(mac, { onBattery: true, percent: 87 });
});

test('keepawake: «متقفلش الجهاز واشتغل طول الليل» task sets mode and confirms', async () => {
  const { root, sandbox, log } = setup();
  const stub = stubFetch(() => ({ json: { ok: true } }));
  const spawnFn = () => ({ on() {}, unref() {}, kill() {} });
  const r = await remote.executeTask(
    { id: 'ka9', text: 'متقفلش الجهاز واشتغل طول الليل' },
    { fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
      dir: sandbox, api: fakeApi([{ done: true, ops: [], message: 'x' }]),
      executor: executorIn(sandbox, root),
      keepAwakeOpts: { platform: 'darwin', spawnFn,
        execFn: async () => "Now drawing from 'Battery Power' 55%" } });
  assert.equal(r.status, 'done');
  assert.ok(/وضع عدم النوم شغال/.test(r.summary));
  assert.ok(/البطارية/.test(r.summary), 'battery warning included');
  assert.equal(keepawake.modeState().on, true);
  keepawake.setMode(false);
  keepawake._resetForTests();
});
