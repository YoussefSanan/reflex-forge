'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const vision = require('../lib/agent/vision');
const { Executor } = require('../lib/agent/executor');
const { createAudit } = require('../lib/agent/audit');
const { runDesktopTask, DESKTOP_INSTRUCTIONS } = require('../lib/agent/loop');
const { createClient } = require('../lib/api');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-vision-test-')); }
// 1x1 PNG
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('vision: encodeScreenshot sniffs mime + PNG dims, refuses junk/oversize', () => {
  const dir = tmp();
  const f = path.join(dir, 'shot.png');
  fs.writeFileSync(f, Buffer.from(PNG_B64, 'base64'));
  const img = vision.encodeScreenshot(f);
  assert.equal(img.mime, 'image/png');
  assert.equal(img.width, 1);
  assert.equal(img.height, 1);
  assert.equal(img.base64, PNG_B64);

  const junk = path.join(dir, 'junk.png');
  fs.writeFileSync(junk, 'not an image');
  assert.throws(() => vision.encodeScreenshot(junk), /not PNG\/JPEG\/WebP/);

  const big = path.join(dir, 'big.png');
  fs.writeFileSync(big, Buffer.concat([Buffer.from(PNG_B64, 'base64'), Buffer.alloc(4 * 1024 * 1024)]));
  assert.throws(() => vision.encodeScreenshot(big), /over the 4MB/);
});

test('vision: parseVisionJson tolerant, toPixels converts 0-1000 grid', () => {
  assert.deepEqual(vision.parseVisionJson('```json\n{"done":true}\n```'), { done: true });
  assert.equal(vision.parseVisionJson('no json here'), null);
  assert.deepEqual(vision.toPixels({ x: 500, y: 250 }, { width: 1280, height: 900 }), { x: 640, y: 225 });
  assert.equal(vision.toPixels({ x: 1, y: 1 }, {}), null);
});

test('vision: describe/locate/verify send image + parse replies', async () => {
  const seen = [];
  const api = {
    chat: async (call) => {
      seen.push(call);
      const prompt = call.messages[0].content;
      if (prompt.startsWith('Describe')) {
        return JSON.stringify({ description: 'صفحة فيها زر حفظ', elements: [
          { label: 'حفظ', kind: 'button', x: 500, y: 500 },
          { label: 'خارج', kind: 'button', x: 5000, y: -3 },
        ] });
      }
      if (prompt.startsWith('Find')) {
        return JSON.stringify({ found: true, label: 'حفظ', x: 250, y: 100, confidence: 'high' });
      }
      return JSON.stringify({ done: true, evidence: 'اتحفظ بنجاح', missing: '' });
    },
  };
  const img = { mime: 'image/png', base64: PNG_B64, width: 1280, height: 900 };
  const d = await vision.describe(api, img);
  assert.match(d.description, /زر حفظ/);
  assert.deepEqual(d.elements[0].pixels, { x: 640, y: 450 });
  assert.equal(d.elements[1].x, 1000, 'coords clamped to grid');
  const l = await vision.locate(api, img, 'زر حفظ');
  assert.equal(l.found, true);
  assert.deepEqual(l.pixels, { x: 320, y: 90 });
  const v = await vision.verify(api, img, 'احفظ');
  assert.equal(v.done, true);
  assert.equal(v.evidence, 'اتحفظ بنجاح');
  for (const call of seen) {
    assert.equal(call.images.length, 1);
    assert.equal(call.images[0].mime, 'image/png');
  }
});

test('vision: unparseable verify is honestly not-done; locate miss is found:false', async () => {
  const api = { chat: async () => 'مش عارف' };
  const img = { mime: 'image/png', base64: PNG_B64, width: 100, height: 100 };
  const v = await vision.verify(api, img, 'x');
  assert.equal(v.done, false);
  const l = await vision.locate(api, img, 'y');
  assert.equal(l.found, false);
  const d = await vision.describe(api, img);
  assert.equal(d.raw, true);
});

test('api client: chat passes images through, omits when absent', async () => {
  const bodies = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ reply: 'ok' }) };
  };
  try {
    const client = createClient({ apiKey: 'rfx_test', apiBase: 'http://localhost:9' });
    await client.chat({ messages: [{ role: 'user', content: 'hi' }] });
    await client.chat({ messages: [{ role: 'user', content: 'hi' }],
      images: [{ mime: 'image/png', base64: PNG_B64 }] });
  } finally { global.fetch = realFetch; }
  assert.ok(!('images' in bodies[0]));
  assert.equal(bodies[1].images[0].mime, 'image/png');
});

test('loop: screenshot attaches to next turn; vision gate verifies done', async () => {
  const root = tmp();
  const sandbox = path.join(root, 'project');
  fs.mkdirSync(sandbox, { recursive: true });
  process.env.REFLEX_AGENT_HOME = path.join(root, 'agent-home');
  delete process.env.REFLEX_AGENT_OFF;
  process.env.REFLEX_CHROME_NO_SANDBOX = '1';
  const page = path.join(sandbox, 'page.html');
  fs.writeFileSync(page, '<!doctype html><meta charset="utf-8"><title>Vision Loop</title>' +
    '<body><h1>صفحة الرؤية</h1><p id="s">لسه</p>' +
    '<button onclick="document.getElementById(\'s\').textContent=\'تم بنجاح\'">شغّل</button></body>');
  const audit = createAudit(path.join(root, 'audit.jsonl'));
  const exec = new Executor({ sandboxDir: sandbox, audit, grants: [], confirm: async () => true });

  const calls = [];
  let turn = 0;
  const api = {
    chat: async (call) => {
      calls.push(call);
      const prompt = call.messages[call.messages.length - 1].content;
      if (call.assistantName === 'Reflex Code Vision') {
        // vision.verify at the done gate
        assert.equal(call.images.length, 1);
        return JSON.stringify({ done: true, evidence: 'تم بنجاح', missing: '' });
      }
      turn++;
      if (turn === 1) return JSON.stringify({ plan: 'open + shot', done: false, ops: [
        { op: 'browser.navigate', url: 'file://' + page },
        { op: 'browser.screenshot' },
      ] });
      if (turn === 2) {
        // screenshot image must be attached to THIS turn
        assert.ok(Array.isArray(call.images) && call.images.length === 1, 'screenshot attached');
        assert.equal(call.images[0].mime, 'image/png');
        return JSON.stringify({ plan: 'click', done: false, ops: [
          { op: 'browser.click', text: 'شغّل' },
        ] });
      }
      return JSON.stringify({ done: true, ops: [], message: 'خلصت' });
    },
  };
  const r = await runDesktopTask({ api, dir: sandbox, task: 'شغّل الزر', executor: exec, out: () => {} });
  assert.equal(r.ok, true);
  assert.equal(r.visionVerified, true);
  assert.equal(r.visionEvidence, 'تم بنجاح');
  assert.ok(audit.tail(20).some((row) => row.action === 'vision.verify'));
});

test('loop: vision says not-done -> loop continues instead of accepting', async () => {
  const root = tmp();
  const sandbox = path.join(root, 'project');
  fs.mkdirSync(sandbox, { recursive: true });
  process.env.REFLEX_AGENT_HOME = path.join(root, 'agent-home');
  process.env.REFLEX_CHROME_NO_SANDBOX = '1';
  const page = path.join(sandbox, 'page.html');
  fs.writeFileSync(page, '<!doctype html><meta charset="utf-8"><title>T</title><body><h1>لسه مخلصش</h1></body>');
  const audit = createAudit(path.join(root, 'audit.jsonl'));
  const exec = new Executor({ sandboxDir: sandbox, audit, grants: [], confirm: async () => true });
  let verifyCalls = 0;
  let turn = 0;
  const api = {
    chat: async (call) => {
      if (call.assistantName === 'Reflex Code Vision') {
        verifyCalls++;
        return JSON.stringify(verifyCalls === 1
          ? { done: false, evidence: 'لسه مخلصش', missing: 'الزر متضغطش' }
          : { done: true, evidence: 'تمام', missing: '' });
      }
      turn++;
      if (turn === 1) return JSON.stringify({ done: false, ops: [{ op: 'browser.navigate', url: 'file://' + page }] });
      if (turn === 2) return JSON.stringify({ done: true, ops: [], message: 'بدري' });
      // turn 3: after vision rejection, results must mention it
      assert.match(call.messages[call.messages.length - 1].content, /VISION VERIFY/);
      return JSON.stringify({ done: true, ops: [], message: 'دلوقتي خلصت' });
    },
  };
  const r = await runDesktopTask({ api, dir: sandbox, task: 'اعمل الحاجة', executor: exec, out: () => {} });
  assert.equal(r.ok, true);
  assert.equal(r.visionVerified, true);
  assert.equal(verifyCalls, 2);
});

test('executor: browser.clickAt routine and refuses password field point', { timeout: 20000 }, async () => {
  const root = tmp();
  const sandbox = path.join(root, 'project');
  fs.mkdirSync(sandbox, { recursive: true });
  process.env.REFLEX_AGENT_HOME = path.join(root, 'agent-home');
  process.env.REFLEX_CHROME_NO_SANDBOX = '1';
  const page = path.join(sandbox, 'page.html');
  fs.writeFileSync(page, '<!doctype html><meta charset="utf-8"><title>T</title><body style="margin:0">' +
    '<input id="pw" type="text" autocomplete="cc-number" style="position:absolute;left:100px;top:100px;width:200px;height:40px">' +
    '<button id="go" style="position:absolute;left:100px;top:200px;width:200px;height:40px" ' +
    'onclick="document.title=\'clicked\'">Go</button></body>');
  const audit = createAudit(path.join(root, 'audit.jsonl'));
  const denied = new Executor({ sandboxDir: sandbox, audit, grants: [], confirm: async () => false });
  const blocked = await denied.execute('browser.clickAt', { x: 200, y: 220 });
  assert.equal(blocked.blocked, true, JSON.stringify(blocked));
  await denied.closeBrowser();

  const exec = new Executor({ sandboxDir: sandbox, audit, grants: [], confirm: async () => true,
    onSignIn: async () => ({ ok: true }) });
  let r = await exec.execute('browser.navigate', { url: 'file://' + page });
  assert.equal(r.ok, true);
  r = await exec.execute('browser.clickAt', { x: 200, y: 120 }); // on payment field
  assert.equal(r.ok, false);
  assert.match(r.error, /REFUSED/);
  r = await exec.execute('browser.clickAt', { x: 200, y: 220 }); // on button
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.element, 'Go');
  await exec.closeBrowser();
});

test('instructions pass the server secret-scan (no password/secret words)', () => {
  // Server SECRET_RE rejects per-call instructions containing these
  // words — the desktop + vision instructions must never trip it.
  const re = /api[_-]?key|password|secret|token\s*[:=]/i;
  assert.equal(re.test(DESKTOP_INSTRUCTIONS), false);
  assert.equal(re.test(vision.VISION_SYSTEM), false);
  assert.ok(DESKTOP_INSTRUCTIONS.length <= 8000, 'instructions within server cap');
});
