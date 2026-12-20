'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const remote = require('../lib/agent/remote');
const { Executor } = require('../lib/agent/executor');
const { createAudit } = require('../lib/agent/audit');

const TOKEN = 'devtok_SUPER_SECRET_VALUE';
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-remote-test-')); }
function setup() {
  const root = tmp();
  const sandbox = path.join(root, 'project');
  fs.mkdirSync(sandbox, { recursive: true });
  process.env.REFLEX_AGENT_HOME = path.join(root, 'agent-home');
  delete process.env.REFLEX_AGENT_OFF;
  delete process.env.REFLEX_SERVER;
  const logs = [];
  return { root, sandbox, logs, log: (s) => logs.push(String(s)) };
}
function executorIn(sandbox, root, opts) {
  return new Executor(Object.assign({
    sandboxDir: sandbox, audit: createAudit(path.join(root, 'audit.jsonl')),
    grants: [], dryOpen: true,
  }, opts || {}));
}
/** Scripted stub fetch: handler(method, route, body) -> {status, json}. */
function stubFetch(handler) {
  const calls = [];
  const fetchFn = async (url, opts) => {
    const route = new URL(url).pathname;
    const body = opts && opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method: opts.method, url, route, body, headers: opts.headers || {} });
    const r = await handler(opts.method, route, body, calls);
    const status = (r && r.status) || 200;
    const json = r && r.json !== undefined ? r.json : {};
    return { status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(json) };
  };
  return { fetchFn, calls, to: (route) => calls.filter((c) => c.route === route) };
}
function fakeApi(replies) {
  const queue = replies.slice();
  return { chat: async () => {
    if (!queue.length) return JSON.stringify({ done: true, ops: [], message: 'done' });
    const r = queue.shift();
    return typeof r === 'string' ? r : JSON.stringify(r);
  } };
}
const noSleep = async () => {};

test('remote pair: shows code, polls, saves token 0600, never logs it', async () => {
  const { logs, log } = setup();
  let polls = 0;
  /* Updated 2026-12-15 (intentional new behaviour): pair success is
   * announced only after a confirming 2xx heartbeat with the NEW
   * token, so the stub must answer that heartbeat — a minted token
   * alone no longer proves the device shows online. */
  const stub = stubFetch((method, route, body, calls) => {
    if (route === '/api/device/heartbeat') {
      assert.equal(calls[calls.length - 1].headers.Authorization, 'Bearer ' + TOKEN,
        'confirming heartbeat carries the newly minted token');
      return { json: { ok: true, online: true } };
    }
    if (route === '/api/device/pair/start') {
      assert.equal(body.platform, process.platform);
      assert.ok(Array.isArray(body.capabilities));
      return { json: { code: 'ABCD-1234', deviceSecret: 'pair-secret-xyz', pollIntervalMs: 1 } };
    }
    if (route === '/api/device/pair/poll') {
      assert.equal(body.deviceSecret, 'pair-secret-xyz');
      polls++;
      return polls < 2
        ? { json: { status: 'pending' } }
        : { json: { deviceToken: TOKEN, deviceId: 'dev-1' } };
    }
    return { status: 404, json: { error: 'nope' } };
  });
  let openedUrl = null;
  const r = await remote.pair({ fetchFn: stub.fetchFn, log, sleepFn: noSleep, name: 'جهاز الاختبار', openBrowserFn: (u) => { openedUrl = u; } });
  assert.equal(r.deviceId, 'dev-1');
  assert.equal(r.verified, true, 'success claimed only after confirming heartbeat');
  assert.equal(stub.to('/api/device/heartbeat').length, 1);
  assert.equal(openedUrl, 'https://reflexai.online/?pair=ABCD-1234');
  assert.ok(logs.join('\n').includes('ABCD-1234'));
  assert.ok(logs.join('\n').includes('اربط الجهاز'), 'Arabic one-approval instruction');
  assert.ok(!logs.join('\n').includes(TOKEN), 'token must never be logged');
  assert.ok(!logs.join('\n').includes('pair-secret-xyz'), 'pair secret must never be logged');
  const mode = fs.statSync(remote.deviceTokenPath()).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.equal(remote.loadDevice().deviceToken, TOKEN);
  assert.equal(remote.loadDevice().server, 'https://reflexai.online');
  // unlink deletes the token locally
  assert.equal(remote.unlink(), true);
  assert.equal(remote.loadDevice(), null);
  assert.equal(remote.unlink(), false);
});

test('remote pair: denied and expired stop with a clear error', async () => {
  const { log } = setup();
  for (const status of ['denied', 'expired']) {
    const stub = stubFetch((method, route) => route.endsWith('/start')
      ? { json: { code: 'WXYZ-9876', deviceSecret: 's', pollIntervalMs: 1 } }
      : { json: { status } });
    await assert.rejects(
      remote.pair({ fetchFn: stub.fetchFn, log, sleepFn: noSleep }),
      /الربط اترفض|الربط ماكملش/);
  }
});

/* Updated 2026-12-15 (intentional new behaviour): the routine
 * bypass is gone — fs.write is never-auto like fs.delete, so this
 * task now relays TWO bound approvals (write + delete), each
 * decided separately. The old expectation (write free, 1 approval)
 * described the removed bypass, not a safety property. */
test('remote executeTask: write AND delete each relay approval (no routine bypass), approved run', async () => {
  const { root, sandbox, logs, log } = setup();
  fs.writeFileSync(path.join(sandbox, 'old.txt'), 'قديم');
  let approvalSeq = 0;
  const pollsById = {};
  const stub = stubFetch((method, route) => {
    if (route === '/api/device/tasks/t1/approval') {
      return { json: { approvalId: 'ap1-' + (++approvalSeq) } };
    }
    if (route.startsWith('/api/device/approvals/ap1-')) {
      pollsById[route] = (pollsById[route] || 0) + 1;
      return { json: { status: pollsById[route] < 2 ? 'pending' : 'approved' } };
    }
    return { json: { ok: true } };
  });
  const api = fakeApi([
    { plan: 'write', done: false, ops: [{ op: 'fs.write', path: 'note.txt', content: 'محتوى سري ميتسربش' }, { op: 'fs.delete', path: 'old.txt' }] },
    { done: true, ops: [], message: 'كتبت الملف واتأكدت منه' },
  ]);
  const r = await remote.executeTask({ id: 't1', text: 'اكتب ملف' }, {
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    executor: executorIn(sandbox, root), api, approvalPollMs: 1,
  });
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(path.join(sandbox, 'note.txt'), 'utf8'), 'محتوى سري ميتسربش');
  const approvals = stub.to('/api/device/tasks/t1/approval');
  assert.equal(approvals.length, 2, 'write + delete: one bound approval each');
  assert.equal(approvals[0].body.action, 'fs.write');
  assert.equal(approvals[1].body.action, 'fs.delete');
  assert.equal(approvals[1].body.tier, 'critical');
  assert.ok(approvals[1].body.detail.includes('old.txt'));
  assert.equal(fs.existsSync(path.join(sandbox, 'old.txt')), false);
  assert.ok(!approvals[0].body.detail.includes('محتوى سري'), 'file content must not travel in detail');
  assert.equal(approvals[0].headers.Authorization, 'Bearer ' + TOKEN);
  const progress = stub.to('/api/device/tasks/t1/progress').map((c) => c.body.step);
  assert.ok(progress.length >= 3);
  assert.ok(progress.some((s) => s.includes('بدأت المهمة')));
  assert.ok(progress.some((s) => s.includes('مستني موافقتك')));
  for (const s of progress) assert.ok(!EMOJI.test(s), 'progress must have no emojis: ' + s);
  const result = stub.to('/api/device/tasks/t1/result');
  assert.equal(result.length, 1);
  assert.equal(result[0].body.status, 'done');
  assert.ok(result[0].body.summary.includes('كتبت الملف'));
  assert.equal(result[0].body.screenshotBase64, undefined, 'no browser/desktop -> no screenshot');
  assert.ok(!logs.join('\n').includes(TOKEN));
});

test('remote executeTask: rejected approval blocks the delete, result failed', async () => {
  const { root, sandbox, log } = setup();
  fs.writeFileSync(path.join(sandbox, 'nope.txt'), 'x');
  const stub = stubFetch((method, route) => {
    if (route.endsWith('/approval')) return { json: { approvalId: 'ap2' } };
    if (route === '/api/device/approvals/ap2') return { json: { status: 'rejected' } };
    return { json: { ok: true } };
  });
  const api = fakeApi([
    { done: false, ops: [{ op: 'fs.delete', path: 'nope.txt' }] },
    { done: true, ops: [], message: 'المستخدم رفض' },
  ]);
  const r = await remote.executeTask({ id: 't2', text: 'اكتب' }, {
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    executor: executorIn(sandbox, root), api, approvalPollMs: 1,
  });
  assert.equal(r.ok, false);
  assert.equal(fs.existsSync(path.join(sandbox, 'nope.txt')), true);
  const result = stub.to('/api/device/tasks/t2/result')[0];
  assert.equal(result.body.status, 'failed');
  assert.ok(result.body.summary.includes('اترفضت'));
});

test('remote executeTask: approval timeout counts as reject', async () => {
  const { root, sandbox, log } = setup();
  const stub = stubFetch((method, route) => {
    if (route.endsWith('/approval')) return { json: { approvalId: 'ap3' } };
    if (route === '/api/device/approvals/ap3') return { json: { status: 'pending' } };
    return { json: { ok: true } };
  });
  const api = fakeApi([
    { done: false, ops: [{ op: 'shell.run', command: 'rm hacked.txt' }] },
    { done: true, ops: [], message: 'no answer' },
  ]);
  const r = await remote.executeTask({ id: 't3', text: 'شغل أمر' }, {
    fetchFn: stub.fetchFn, token: TOKEN, log,
    executor: executorIn(sandbox, root), api,
    approvalPollMs: 5, approvalTimeoutMs: 30,
  });
  assert.equal(r.ok, false);
  assert.equal(fs.existsSync(path.join(sandbox, 'hacked.txt')), false);
  assert.equal(stub.to('/api/device/tasks/t3/approval')[0].body.tier, 'critical');
  const progress = stub.to('/api/device/tasks/t3/progress').map((c) => c.body.step);
  assert.ok(progress.some((s) => s.includes('خلص وقت انتظار الموافقة')));
});

test('remote executeTask: read auto, critical relays every time even with autoYes', async () => {
  const { root, sandbox, log } = setup();
  fs.writeFileSync(path.join(sandbox, 'a.txt'), 'أ');
  fs.writeFileSync(path.join(sandbox, 'b.txt'), 'ب');
  fs.writeFileSync(path.join(sandbox, 'read.txt'), 'اقرأني');
  let n = 0;
  const stub = stubFetch((method, route) => {
    if (route.endsWith('/approval')) return { json: { approvalId: 'ap' + (++n) } };
    if (route.startsWith('/api/device/approvals/')) return { json: { status: 'approved' } };
    return { json: { ok: true } };
  });
  const api = fakeApi([
    { done: false, ops: [
      { op: 'fs.read', path: 'read.txt' },
      { op: 'fs.delete', path: 'a.txt' },
      { op: 'fs.delete', path: 'b.txt' },
    ] },
    { done: true, ops: [], message: 'خلصت' },
  ]);
  const exec = executorIn(sandbox, root, { autoYes: true }); // must be forced off remotely
  const r = await remote.executeTask({ id: 't4', text: 'نضف' }, {
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    executor: exec, api, approvalPollMs: 1,
  });
  assert.equal(r.ok, true);
  const approvals = stub.to('/api/device/tasks/t4/approval');
  assert.equal(approvals.length, 2, 'read needs none; each critical delete relays');
  assert.ok(approvals.every((c) => c.body.tier === 'critical'));
  assert.equal(fs.existsSync(path.join(sandbox, 'a.txt')), false);
  assert.equal(fs.existsSync(path.join(sandbox, 'b.txt')), false);
});

test('remote executeTask: password field pauses for user sign-in, secret never typed/sent', async () => {
  const { root, sandbox, log } = setup();
  const stub = stubFetch((method, route) => {
    if (route.endsWith('/approval')) return { json: { approvalId: 'ap-signin' } };
    if (route === '/api/device/approvals/ap-signin') {
      stub._signinPolls = (stub._signinPolls || 0) + 1;
      return stub._signinPolls === 1
        ? { json: { status: 'pending', answer: JSON.stringify({ intent: 'open_signin', email: 'owner@example.com' }) } }
        : { json: { status: 'approved' } };
    }
    return { json: { ok: true } };
  });
  const exec = executorIn(sandbox, root);
  let preparedEmail = null;
  exec.browser = {
    prepareSignIn: async (email) => { preparedEmail = email; return { prepared: true, emailFilled: true }; },
    locate: async () => ({ type: 'password', name: 'password', id: 'pw' }),
    type: async () => { throw new Error('must never be called'); },
    detectSignIn: async () => ({ blocked: true, service: 'Google / YouTube' }),
    waitForSignInClear: async () => true,
    url: async () => 'https://www.youtube.com/',
    evaluate: async () => 'YouTube',
    close: async () => {},
  };
  const api = fakeApi([
    { done: false, ops: [{ op: 'browser.type', selector: '#pw', value: 'my-real-password' }] },
    { done: true, ops: [], message: 'signed in and resumed https://www.youtube.com/' },
  ]);
  const r = await remote.executeTask({ id: 't5', text: 'سجل دخول' }, {
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    executor: exec, api, approvalPollMs: 1,
  });
  assert.equal(r.ok, true, 'same task resumes after user sign-in');
  const signinAsks = stub.calls.filter((c) => c.route.endsWith('/approval'));
  assert.equal(signinAsks.length, 1);
  assert.equal(signinAsks[0].body.action, 'browser.signin');
  assert.match(signinAsks[0].body.detail, /خلصت تسجيل الدخول، كمّل/);
  assert.ok(!JSON.stringify(stub.calls.map((c) => c.body)).includes('my-real-password'),
    'typed secret must not travel to the server');
  const progress = stub.to('/api/device/tasks/t5/progress').map((c) => c.body.step);
  assert.ok(progress.some((s) => s.includes('مستنية تسجيل دخولك')));
  assert.equal(preparedEmail, 'owner@example.com', 'card opens device Chrome and prefills email only');
  assert.ok(progress.some((s) => s.includes('فتحت تسجيل الدخول في كروم')));
});

test('remote executeTask: desktop typing detail hides the typed text', async () => {
  const { root, sandbox, log } = setup();
  const stub = stubFetch((method, route) => {
    if (route.endsWith('/approval')) return { json: { approvalId: 'ap6' } };
    if (route === '/api/device/approvals/ap6') return { json: { status: 'approved' } };
    return { json: { ok: true } };
  });
  const exec = executorIn(sandbox, root, {
    desktop: {
      assertTypeAllowed: async () => true,
      perform: async () => ({ typed: true }),
    },
  });
  const api = fakeApi([
    { done: false, ops: [{ op: 'desktop.key.type', text: 'نص خاص جدا' }] },
    { done: true, ops: [], message: 'كتبت' },
  ]);
  const r = await remote.executeTask({ id: 't6', text: 'اكتب على الجهاز' }, {
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    executor: exec, api, approvalPollMs: 1,
    captureScreenshot: async () => ({ note: 'معرفتش آخد لقطة شاشة في الآخر.' }),
  });
  assert.equal(r.ok, true);
  const approval = stub.to('/api/device/tasks/t6/approval')[0];
  assert.equal(approval.body.tier, 'critical');
  assert.ok(!approval.body.detail.includes('نص خاص'), 'typed text must not travel');
  assert.ok(approval.body.detail.includes('حرف'));
});

test('remote executeTask: browser screenshot attached, oversize skipped with note', async () => {
  const { root, sandbox, log } = setup();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const mkExec = () => {
    const exec = executorIn(sandbox, root);
    exec.browser = {
      screenshot: async (file) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, png);
        return { path: file, bytes: png.length };
      },
      close: async () => {},
    };
    return exec;
  };
  const replies = () => fakeApi([
    { done: false, ops: [{ op: 'browser.screenshot' }] },
    { done: true, ops: [], message: 'صورت الصفحة' },
  ]);
  let stub = stubFetch(() => ({ json: { ok: true } }));
  let r = await remote.executeTask({ id: 't7', text: 'صور' }, {
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    executor: mkExec(), api: replies(), approvalPollMs: 1,
  });
  assert.equal(r.ok, true);
  assert.equal(stub.to('/api/device/tasks/t7/result')[0].body.screenshotBase64,
    png.toString('base64'));

  stub = stubFetch(() => ({ json: { ok: true } }));
  r = await remote.executeTask({ id: 't8', text: 'صور' }, {
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    executor: mkExec(), api: replies(), approvalPollMs: 1,
    captureScreenshot: async () => ({ base64: 'A'.repeat(remote.MAX_SCREENSHOT_BASE64 + 1) }),
  });
  assert.equal(r.ok, true);
  const body = stub.to('/api/device/tasks/t8/result')[0].body;
  assert.equal(body.screenshotBase64, undefined);
  assert.ok(body.summary.includes('أكبر من 2 ميجا'));
});

test('remote kill switch: pair/serve refuse, executeTask reports failed, no approvals', async () => {
  const { root, sandbox, logs, log } = setup();
  process.env.REFLEX_AGENT_OFF = '1';
  try {
    const stub = stubFetch(() => ({ json: { ok: true } }));
    await assert.rejects(remote.pair({ fetchFn: stub.fetchFn, log, sleepFn: noSleep }),
      /REFLEX_AGENT_OFF/);
    assert.equal(stub.calls.length, 0, 'pair must not touch the network when killed');

    const served = await remote.serve({
      fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep, maxPolls: 3,
    });
    assert.equal(served.stopped, 'kill-switch');
    assert.equal(stub.calls.length, 0, 'serve must not heartbeat when killed');

    const r = await remote.executeTask({ id: 't9', text: 'اعمل حاجة' }, {
      fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
      executor: executorIn(sandbox, root), api: fakeApi([]),
    });
    assert.equal(r.ok, false);
    const result = stub.to('/api/device/tasks/t9/result')[0];
    assert.equal(result.body.status, 'failed');
    assert.ok(result.body.summary.includes('مفتاح إيقاف'));
    assert.equal(stub.calls.filter((c) => c.route.endsWith('/approval')).length, 0);
    assert.ok(!logs.join('\n').includes(TOKEN));
  } finally {
    delete process.env.REFLEX_AGENT_OFF;
  }
});

test('remote serve: heartbeat payload, task pickup, result, token never logged', async () => {
  const { root, sandbox, logs, log } = setup();
  let nextCalls = 0;
  const stub = stubFetch((method, route) => {
    if (route === '/api/device/heartbeat') return { json: { ok: true } };
    if (route === '/api/device/tasks/next') {
      nextCalls++;
      return nextCalls === 1
        ? { json: { task: { id: 't10', text: 'اكتب ملف ترحيب' } } }
        : { json: { task: null } };
    }
    if (route.endsWith('/approval')) return { json: { approvalId: 'ap10' } };
    if (route === '/api/device/approvals/ap10') return { json: { status: 'approved' } };
    return { json: { ok: true } };
  });
  const api = fakeApi([
    { done: false, ops: [{ op: 'fs.write', path: 'hi.txt', content: 'أهلا' }] },
    { done: true, ops: [], message: 'خلصت' },
  ]);
  const r = await remote.serve({
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    name: 'لابتوب البيت', taskPollMs: 1, heartbeatMs: 60000, maxPolls: 2,
    dir: sandbox, api, executor: executorIn(sandbox, root), approvalPollMs: 1,
  });
  assert.equal(r.tasksRun, 1);
  const hb = stub.to('/api/device/heartbeat')[0];
  assert.equal(hb.body.name, 'لابتوب البيت');
  assert.equal(hb.body.platform, process.platform);
  assert.ok(hb.body.capabilities.includes('browser'));
  assert.equal(hb.headers.Authorization, 'Bearer ' + TOKEN);
  assert.equal(fs.readFileSync(path.join(sandbox, 'hi.txt'), 'utf8'), 'أهلا');
  assert.equal(stub.to('/api/device/tasks/t10/result')[0].body.status, 'done');
  assert.ok(!logs.join('\n').includes(TOKEN), 'token must never be logged');
});

test('remote serve: revoked token (401) stops instead of looping', async () => {
  const { log } = setup();
  const stub = stubFetch(() => ({ status: 401, json: { error: 'revoked' } }));
  const r = await remote.serve({
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep, taskPollMs: 1,
  });
  assert.equal(r.stopped, 'unauthorized');
  assert.equal(r.tasksRun, 0);
});


test('remote executeTask: youtube pipeline txt-only claim is honest failure', async () => {
  const { root, sandbox, log } = setup();
  const stub = stubFetch(() => ({ json: { ok: true } }));
  const api = fakeApi([{ done: true, ops: [], message: 'جهزت العنوان والهاشتاج في ملف نصي' }]);
  const r = await remote.executeTask(
    { id: 'yt1', text: 'اعملي قناه يوتيوب من الصفر وانشرلي عليها فيديو بيتكلم عن حرب الخليج' },
    { fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
      executor: executorIn(sandbox, root), api, approvalPollMs: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'failed');
  assert.ok(r.summary.includes('مفيش رابط قناة أو فيديو'));
});

test('remote executeTask: checkpoint + verifying phase + evidence from real results', async () => {
  const { root, sandbox, log } = setup();
  const stub = stubFetch((method, route) => {
    if (route.endsWith('/approval')) return { json: { approvalId: 'ap9', status: 'approved' } };
    return { json: { ok: true } };
  });
  const api = fakeApi([
    { plan: 'write', done: false, ops: [{ op: 'fs.write', path: 'proof.txt', content: 'x' }] },
    { done: true, ops: [], message: 'كتبت proof.txt واتأكدت' },
  ]);
  const r = await remote.executeTask({ id: 't-ev', text: 'اكتب ملف إثبات' }, {
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    executor: executorIn(sandbox, root), api, approvalPollMs: 1,
  });
  assert.equal(r.ok, true);
  const progress = stub.to('/api/device/tasks/t-ev/progress');
  assert.ok(progress.every((c) => c.body.checkpoint && typeof c.body.checkpoint.steps === 'number'),
    'every progress carries a checkpoint');
  assert.ok(progress.some((c) => c.body.phase === 'verifying'),
    'verifying phase posted before the result');
  const result = stub.to('/api/device/tasks/t-ev/result')[0];
  assert.equal(result.body.status, 'done');
  assert.ok(Array.isArray(result.body.evidence) && result.body.evidence.length >= 1,
    'result carries evidence, not just a summary');
});

test('remote executeTask: resumed task continues from checkpoint, no repeat', async () => {
  const { root, sandbox, log } = setup();
  const stub = stubFetch(() => ({ json: { ok: true } }));
  let seenTask = null;
  const r = await remote.executeTask({
    id: 't-resume', text: 'نظم الملفات', resumed: true,
    checkpoint: { step: 'نقلت ٥ ملفات', steps: 3 },
    steps: [{ step: 'فتحت المجلد' }, { step: 'نقلت ٥ ملفات' }],
  }, {
    fetchFn: stub.fetchFn, token: TOKEN, log, sleepFn: noSleep,
    executor: executorIn(sandbox, root),
    api: fakeApi([]),
    runTask: async (opts) => { seenTask = opts.task; return { ok: true, message: 'كملت من حيث وقفت https://example.com/done' }; },
  });
  assert.equal(r.ok, true);
  assert.ok(seenTask.includes('استئناف بعد انقطاع'), 'planner told this is a resume');
  assert.ok(seenTask.includes('نقلت ٥ ملفات'), 'checkpoint steps handed to planner');
  assert.ok(seenTask.includes('متكررش'), 'planner told not to repeat done steps');
  const result = stub.to('/api/device/tasks/t-resume/result')[0];
  assert.ok(!(result.body.evidence || []).some((e) => e.kind === 'url'),
    'planner-written URL in summary is NOT evidence');
});
