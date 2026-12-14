'use strict';
/**
 * remote.js — RUNNER remote mode: this machine as a Reflex device.
 *
 * The user pairs this computer once (`reflex agent remote pair`),
 * then `reflex agent remote serve` keeps it reachable: Reflex
 * (web/app, signed in as the user) sends tasks, the runner
 * executes them through the SAME desktop agent loop + executor
 * as local use, and every non-read action is relayed back to
 * the user for approval before it runs.
 *
 * Server contract (base: $REFLEX_SERVER or https://reflexai.online):
 *   POST /api/device/pair/start            -> {code, deviceSecret,
 *                                              pollIntervalMs, expiresAt?}
 *   POST /api/device/pair/poll {deviceSecret}
 *                                          -> {status:'pending'} |
 *                                             {deviceToken, deviceId}
 *   POST /api/device/heartbeat  (Bearer)   {name, platform, capabilities}
 *   GET  /api/device/tasks/next (Bearer)   -> {task:{id,text}} | {task:null}
 *   POST /api/device/tasks/:id/approval    {action, tier, detail}
 *                                          -> {approvalId}
 *   GET  /api/device/approvals/:id         -> {status: pending|
 *                                              approved|rejected}
 *   POST /api/device/tasks/:id/progress    {step, checkpoint?,
 *                                           phase?:'verifying'}
 *   POST /api/device/tasks/:id/result      {status, summary,
 *                                           screenshotBase64?,
 *                                           evidence?:[{kind,detail}]}
 * State machine (server): queued -> running -> waiting_approval
 * -> resumed -> verifying -> done|unverified|failed. 'done'
 * needs evidence (screenshot/file/url/state_check/command
 * output) or the server records 'unverified'. A claimed task
 * holds a lease renewed by heartbeat/progress; if this runner
 * dies, the next serve poll resumes the same task with its
 * checkpoint + steps (task.resumed) instead of starting over.
 *
 * Safety rules (same as local, never weakened for remote):
 *   read tier auto; write/shell/browser/desktop relay approval;
 *   critical relays approval EVERY time (autoYes is forced off);
 *   password/payment typing is refused in code BEFORE any
 *   approval is even requested (desktop: executor pre-check;
 *   browser: this module inspects the field first, cdp.js
 *   re-checks at dispatch); typed text / file content never
 *   travels in approval details or progress steps; the device
 *   token is stored 0600 and never logged; REFLEX_AGENT_OFF=1
 *   (or `reflex agent off`) stops pairing, serving and tasks.
 *
 * Response-shape aliases (userCode/id/status wrappers) are
 * tolerated so a server-side rename does not brick the runner.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const policy = require('./policy');
const { redact } = require('./audit');
const { Executor } = require('./executor');
const { runDesktopTask } = require('./loop');
const { openBrowser } = require('../device');
const keepawake = require('./keepawake');
const selfupdate = require('../updateverify'); // signed update, idle only
const crypto = require('crypto');

const DEFAULT_SERVER = 'https://reflexai.online';
const HEARTBEAT_MS = 15000;
const TASK_POLL_MS = 1500; // task starts well under 5s
const APPROVAL_POLL_MS = 2000;
const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000; // timeout = reject
const SIGNIN_TIMEOUT_MS = 30 * 60 * 1000; // sign-in pause: re-asked, never task failure
const PAIR_TIMEOUT_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30000;
const TASK_TIMEOUT_MS = 6 * 60 * 60 * 1000; // absolute cap 6h; long tasks run to completion
// Cap the base64 payload itself at 2MB (raw image ~1.5MB), so
// the result body stays within the contract under either reading.
const MAX_SCREENSHOT_BASE64 = 2 * 1024 * 1024;
const CAPABILITIES = ['fs', 'shell', 'browser', 'desktop', 'screenshot', 'planner', 'ask', 'approve'];
/* Routine ops need NO approval (owner rule 2026-12-13, proven
 * live: a 10-file task asked 12 approvals): navigating,
 * searching, comparing, non-consequential clicks, typing
 * non-sensitive data, opening apps/sites, writing/copying
 * files inside the task folder, fetching a page, and
 * non-destructive shell (write tier). Approval is ONLY for
 * critical: money/send/publish/delete/move/submit, destructive
 * shell, desktop input, passwords. */
const ROUTINE_TASK_OPS = new Set([
  'browser.navigate', 'browser.click', 'browser.clickAt', 'browser.type',
  'open.url', 'open.app',
  'fs.write', 'fs.mkdir', 'fs.copy', 'net.fetch', 'shell.run',
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function abortableSleep(signal) {
  return (ms) => new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
    signal.addEventListener('abort', done, { once: true });
  });
}
function pickSleep(opts) {
  if (opts.sleepFn) return opts.sleepFn;
  return opts.signal ? abortableSleep(opts.signal) : sleep;
}

function serverBase(opts) {
  const raw = (opts && (opts.server || opts.base)) || process.env.REFLEX_SERVER || DEFAULT_SERVER;
  const base = String(raw).replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('REFLEX_SERVER must be an http(s) URL: ' + base);
  return base;
}
function deviceName(opts) {
  return (opts && opts.name) || process.env.REFLEX_DEVICE_NAME || os.hostname() || 'Reflex device';
}
function deviceTokenPath() {
  return path.join(policy.agentConfigDir(), 'device.json');
}

/** Stored pairing {deviceToken, deviceId, server, name, pairedAt} or null. */
function loadDevice() {
  try {
    const cfg = JSON.parse(fs.readFileSync(deviceTokenPath(), 'utf8'));
    if (!cfg || typeof cfg.deviceToken !== 'string' || !cfg.deviceToken) return null;
    return cfg;
  } catch (_) { return null; }
}
function saveDevice(cfg) {
  const p = deviceTokenPath();
  const dir = path.dirname(p);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (_) { /* best effort */ }
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
  try { fs.chmodSync(p, 0o600); } catch (_) { /* best effort */ }
  return p;
}
/** Unlink locally: delete the stored device token. Returns true if one existed. */
function unlink() {
  try { fs.unlinkSync(deviceTokenPath()); return true; } catch (_) { return false; }
}

/** Strip secrets (device token / pair secret) out of any text we log or send. */
function scrub(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const s of secrets || []) {
    if (s) out = out.split(s).join('[redacted]');
  }
  return redact(out);
}
function stripEmoji(text) {
  return String(text || '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * One JSON request. Injectable fetchFn follows the global fetch
 * signature (url, opts) -> {status, text()}. Errors never carry
 * the token: only the route, status and a scrubbed server error.
 */
async function request(fetchFn, base, method, route, body, token) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await (fetchFn || fetch)(base + route, {
      method,
      signal: ctrl.signal,
      headers: Object.assign(
        { 'Content-Type': 'application/json' },
        token ? { Authorization: 'Bearer ' + token } : {}),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('Reflex server did not answer in time - try again (السيرفر مردش، جرّب تاني)');
    throw new Error('Could not reach the Reflex server: ' + scrub(e && e.message ? e.message : e, [token]));
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try {
    const text = typeof res.text === 'function' ? await res.text() : '';
    if (text) json = JSON.parse(text);
  } catch (_) { /* non-JSON (e.g. platform error page) */ }
  return { status: res.status, ok: res.status >= 200 && res.status < 300, json };
}
function serverError(r, token) {
  const msg = r.json && (r.json.error && (r.json.error.message || r.json.error) || r.json.message);
  return scrub(msg ? String(msg) : 'HTTP ' + r.status, [token]).slice(0, 200);
}

/* ---------------- pair ---------------- */

/**
 * Pair this machine: start, show the XXXX-XXXX code, poll until
 * the user enters it in Reflex, save the device token (0600,
 * never logged). Resolves {deviceId, name, server, tokenPath}.
 */
async function pair(opts) {
  opts = opts || {};
  const log = opts.log || console.log;
  const sleepFn = pickSleep(opts);
  if (policy.isKilled()) {
    throw new Error('Agent is OFF (REFLEX_AGENT_OFF) - turn it on first: reflex agent on');
  }
  const base = serverBase(opts);
  const name = deviceName(opts);

  /* Idempotent re-run (Shark failure mode): running the installer
     again used to mint a duplicate device row every time, so the
     panel showed several half-linked devices and tasks went to a
     stale one. If this machine already holds a token the server
     still accepts, linking is already done — say so and stop. */
  if (!opts.force) {
    const existing = opts.existingDevice || loadDevice();
    if (existing && existing.deviceToken && existing.server &&
        String(existing.server).replace(/\/+$/, '') !== base) {
      log('الجهاز مربوط بسيرفر تاني (' + existing.server + ') — بنربطه هنا من جديد.');
    } else if (existing && existing.deviceToken) {
      try {
        const probe = await request(opts.fetchFn, base, 'POST', '/api/device/heartbeat',
          { name, platform: process.platform, capabilities: CAPABILITIES }, existing.deviceToken);
        if (probe.ok) {
          log('الجهاز ده مربوط بريفلكس أصلاً' +
            (existing.accountLabel ? ' بحساب: ' + existing.accountLabel : '') +
            ' — مافيش حاجة تتعمل، سيب النافذة دي مفتوحة واطلب من ريفلكس ينفّذ.');
          return { deviceId: existing.deviceId || null, name: existing.name || name,
            server: base, tokenPath: deviceTokenPath(), alreadyLinked: true };
        }
        if (probe.status !== 401 && probe.status !== 403) {
          log('الجهاز مربوط من قبل، بس السيرفر مردش للتأكيد دلوقتي — هنكمل بالربط الموجود من غير ما نعمل جهاز مكرر.');
          return { deviceId: existing.deviceId || null, name: existing.name || name,
            server: base, tokenPath: deviceTokenPath(), alreadyLinked: true, unverified: true };
        }
        log('الربط القديم اتلغى من الحساب — بنربط من جديد دلوقتي.');
      } catch (_) {
        log('الجهاز مربوط من قبل، والنت مش واصل للتأكيد — هنكمل بالربط الموجود.');
        return { deviceId: existing.deviceId || null, name: existing.name || name,
          server: base, tokenPath: deviceTokenPath(), alreadyLinked: true, unverified: true };
      }
    }
  }

  const maxAttempts = Math.max(1, opts.maxAttempts || 3);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const start = await request(opts.fetchFn, base, 'POST', '/api/device/pair/start',
      { name, platform: process.platform, capabilities: CAPABILITIES });
    if (!start.ok || !start.json || !start.json.deviceSecret) {
      throw new Error('مقدرناش نبدأ الربط: ' + serverError(start) + ' — اتأكد من النت وشغّل ملف الربط تاني.');
    }
    const code = start.json.code || start.json.userCode || start.json.pairCode;
    const deviceSecret = start.json.deviceSecret;
    if (!code) throw new Error('السيرفر مبعتش كود ربط — شغّل ملف الربط تاني.');
    const pairUrl = base + '/?pair=' + encodeURIComponent(code);
    log('خطوة واحدة بس: المتصفح هيفتح دلوقتي — دوس «اربط الجهاز» هناك.');
    log('اتأكد إنك مسجل في المتصفح بنفس حساب ريفلكس اللي هتطلب منه.');
    log('كود الربط: ' + code);
    log('لو المتصفح مفتحش، افتح الرابط ده بنفسك: ' + pairUrl);
    if (opts.open !== false) (opts.openBrowserFn || openBrowser)(pairUrl);
    log('مستني دوسة «اربط الجهاز» في المتصفح…');
    const interval = Math.max(250, Number(start.json.pollIntervalMs) || 2500);
    const expRaw = start.json.expiresAt;
    const expMs = typeof expRaw === 'number' ? expRaw
      : (expRaw ? Date.parse(String(expRaw)) : NaN);
    const deadline = Math.min(
      Date.now() + (opts.timeoutMs || PAIR_TIMEOUT_MS),
      Number.isFinite(expMs) && expMs > 0 ? expMs : Infinity);
    let polls = 0;
    let expired = false;
    while (Date.now() < deadline) {
      await sleepFn(interval);
      polls++;
      if (polls % 12 === 0) {
        const mins = Math.max(1, Math.round((deadline - Date.now()) / 60000));
        log('لسه مستني تأكيدك في المتصفح (الكود صالح حوالي ' + mins + ' دقيقة كمان)…');
      }
      let p;
      try {
        p = await request(opts.fetchFn, base, 'POST', '/api/device/pair/poll', { deviceSecret });
      } catch (_) {
        continue; // transient transport failure — keep waiting for the user
      }
      const j = p.json || {};
      const deviceToken = j.deviceToken || (j.device && j.device.deviceToken);
      if (deviceToken) {
        const deviceId = j.deviceId || (j.device && j.device.id) || null;
        const accountLabel = j.accountLabel || (j.device && j.device.accountLabel) || null;
        const tokenPath = saveDevice({
          deviceToken, deviceId, server: base, name, accountLabel,
          pairedAt: new Date().toISOString(),
        });
        log('اتربط الجهاز بنجاح' + (accountLabel ? ' بحساب: ' + accountLabel : '') + '.');
        if (accountLabel) log('لو ده مش الحساب اللي بتطلب منه، افتح ريفلكس بنفس الحساب ده.');
        log('سيب النافذة دي مفتوحة واطلب من ريفلكس في الشات ينفّذ على جهازك.');
        return { deviceId, name, server: base, tokenPath, accountLabel };
      }
      const status = String(j.status || '').toLowerCase();
      if (status === 'denied' || status === 'rejected') {
        throw new Error('الربط اترفض في المتصفح — شغّل ملف الربط تاني ودوس «اربط الجهاز».');
      }
      if (status === 'expired' || status === 'consumed' || status === 'invalid' || p.status === 404) {
        expired = true;
        break;
      }
      // pending (or anything unrecognised): keep polling until the deadline
    }
    if (attempt < maxAttempts) {
      log(expired
        ? 'الكود انتهى قبل التأكيد — عملت كود جديد لوحده، دوس «اربط الجهاز» في المتصفح.'
        : 'الانتظار طول — عملت كود جديد لوحده، دوس «اربط الجهاز» في المتصفح.');
      continue;
    }
  }
  throw new Error('الربط ماكملش بعد ' + maxAttempts + ' محاولات — شغّل ملف الربط تاني ودوس «اربط الجهاز» أول ما المتصفح يفتح.');
}

/* ---------------- approval relay + progress ---------------- */

const STEP_LABELS = {
  'fs.list': 'ببص على الملفات', 'fs.read': 'بقرأ ملف', 'fs.stat': 'بفحص ملف',
  'fs.write': 'بكتب ملف', 'fs.mkdir': 'بعمل مجلد', 'fs.copy': 'بنسخ ملف',
  'fs.move': 'بنقل ملف', 'fs.delete': 'بحذف ملف (بيروح سلة المحذوفات)',
  'shell.run': 'بشغّل أمر', 'open.url': 'بفتح رابط', 'open.app': 'بفتح تطبيق',
  'browser.navigate': 'بفتح صفحة في المتصفح', 'browser.click': 'بدوس على عنصر في الصفحة',
  'browser.clickAt': 'بدوس في الصفحة', 'browser.type': 'بكتب في الصفحة',
  'browser.submit': 'ببعت النموذج', 'browser.text': 'بقرأ نص الصفحة',
  'browser.url': 'بتأكد من رابط الصفحة', 'browser.screenshot': 'باخد لقطة من المتصفح',
  'screen.screenshot': 'باخد لقطة شاشة',
  'desktop.status': 'بفحص سطح المكتب', 'desktop.screen.info': 'بفحص الشاشة',
  'desktop.mouse.position': 'بفحص مكان الماوس', 'desktop.window.list': 'ببص على النوافذ المفتوحة',
  'desktop.mouse.move': 'بحرك الماوس', 'desktop.mouse.click': 'بدوس بالماوس',
  'desktop.mouse.drag': 'بسحب بالماوس', 'desktop.mouse.scroll': 'بمرر الشاشة',
  'desktop.key.type': 'بكتب على الكيبورد', 'desktop.key.press': 'بدوس اختصار كيبورد',
  'desktop.window.focus': 'بركز على نافذة', 'desktop.window.move': 'بحرك نافذة',
  'desktop.window.resize': 'بغير حجم نافذة', 'desktop.window.close': 'بقفل نافذة',
  'desktop.app.launch': 'بشغّل تطبيق', 'desktop.app.focus': 'بركز على تطبيق',
  'memory.remember': 'بحفظ معلومة في الذاكرة', 'memory.forget': 'بمسح معلومة من الذاكرة',
  'user.ask': 'بسألك قبل ما أكمل', 'user.approve': 'مستني موافقتك على خطوة مهمة',
  'browser.waitSignIn': 'مستني تسجيل دخولك عشان أكمل نفس المهمة', 'browser.signin': 'مستني تسجيل دخولك',
  'task.note': 'بحدّثك بالتقدم',
};
/* Plain Arabic only in the panel (owner 2026-12-13): strip every
   internal token — op names, forge/audit, selectors, task codes,
   raw URLs/paths — from anything user-facing. */
function plainProgress(text, keepUrl) {
  let m = String(text || '')
    .replace(/\(?\b(?:forge|reflex) agent audit\)?/gi, '')
    .replace(/سجل التدقيق[^.。]*/g, '')
    .replace(/\b(?:browser|desktop|fs|shell|open|memory|user|task|vision|inspect|screen|verify)\.[a-zA-Z]+\b/g, '')
    .replace(/\b(?:forge|audit|selector|checkpoint|executor|planner|cdp|devtools)\b/gi, '')
    .replace(/\[\[device-task:[^\]]+\]\]/g, '')
    .replace(/\b[A-Z]{4,}-\d+\b/g, '')
    .replace(keepUrl ? /$^/ : /https?:\/\/\S+/g, '')
    .replace(/[ \t]{2,}/g, ' ').replace(/\s+([،.])/g, '$1').trim();
  if (!m || !/[\u0600-\u06FF]/.test(m)) return 'بشتغل على المهمة وبكمل خطوة بخطوة';
  return m;
}
function stepLabel(action, args) {
  const label = STEP_LABELS[action] || 'بنفّذ خطوة في المهمة';
  const app = args && args.app ? String(args.app).slice(0, 60) : '';
  return stripEmoji(app ? label + ': ' + app : label);
}

/**
 * Approval detail shown to the user. Allowlisted fields only:
 * typed text and file content NEVER travel (length only), and
 * secret-shaped values are redacted.
 */
function approvalDetail(action, args, preview, token) {
  const bits = [];
  if (args) {
    const LABELS = { path: 'المكان', from: 'من', to: 'إلى', app: 'التطبيق', title: 'العنوان' };
    for (const k of ['path', 'from', 'to', 'app', 'title']) {
      if (args[k] !== undefined) bits.push(LABELS[k] + ': ' + String(args[k]).slice(0, 200));
    }
    // Element label for click/submit is fine; typed text is not.
    if ((action === 'browser.click' || action === 'browser.submit') && args.text !== undefined) {
      bits.push('النص: ' + String(args.text).slice(0, 120));
    }
    if (action === 'browser.type') {
      bits.push('النص اللي هيتكتب: [' + String(args.value || '').length + ' حرف]');
    }
    if (action === 'desktop.key.type') {
      bits.push('النص اللي هيتكتب: [' + String(args.text !== undefined ? args.text : (args.value || '')).length + ' حرف]');
    }
    if (args.content !== undefined) bits.push('المحتوى: [' + String(args.content).length + ' حرف]');
  }
  const detail = bits.length ? bits.join('\n') : plainProgress(preview || 'خطوة محتاجة موافقتك');
  return scrub(detail, [token]).slice(0, 1000);
}

/* ---------------- execute one task ---------------- */

function defaultApi(opts, base) {
  if (opts.api) return opts.api;
  const config = require('../config');
  const { createClient } = require('../api');
  const cfg = config.load();
  if (!cfg) return null;
  return createClient({ apiKey: cfg.apiKey, apiBase: cfg.apiBase || base, forgeModelMode: cfg.forgeModelMode });
}

/**
 * Execute one remote task {id, text} and report progress/result
 * to the server. Injectable for tests: fetchFn, executor, api,
 * runTask, captureScreenshot, sleepFn.
 * Resolves {ok, status, summary, approvals, resultPosted}.
 */
async function executeTask(task, opts) {
  opts = opts || {};
  task = task || opts.task;
  if (!task || task.id === undefined || typeof task.text !== 'string') {
    throw new Error('executeTask needs a task {id, text}');
  }
  const log = opts.log || console.log;
  const sleepFn = pickSleep(opts);
  const device = opts.device || loadDevice();
  const token = opts.token || (device && device.deviceToken);
  if (!token) throw new Error('Device not linked yet - run: reflex agent remote pair');
  const base = serverBase(Object.assign({}, opts, { server: opts.server || opts.base || (device && device.server) }));
  const taskRoute = '/api/device/tasks/' + encodeURIComponent(task.id);
  const stats = { approvals: 0, approved: 0, rejected: 0 };
  const used = { browser: false, desktop: false };
  let lastShot = null; // {path, at}
  let lastMutationAt = 0;
  let currentArgs = null; // args of the action currently inside the gate

  let lastLiveShotAt = 0;
  let liveExec = null; // origExecute, set once executor exists
  let capturingShot = false;
  let waitingForUser = false; // sign-in/CAPTCHA: never screenshot the user typing secrets
  let lastActivityAt = Date.now();
  const noteActivity = () => { lastActivityAt = Date.now(); if (typeof opts.onActivity === 'function') { try { opts.onActivity(lastActivityAt); } catch (_) {} } };
  let stepCount = 0;
  let lastAction = null;
  /* Completion evidence collected from REAL executor results —
   * never from the planner's say-so. Kinds the server guard
   * accepts: url | file | state_check | command_output. */
  const evidence = [];
  function addEvidence(kind, detail) {
    const d = stripEmoji(scrub(String(detail || ''), [token])).slice(0, 500).trim();
    if (!d || evidence.length >= 10) return;
    if (evidence.some((e) => e.kind === kind && e.detail === d)) return;
    evidence.push({ kind, detail: d });
  }
  async function freshShotB64() {
    if (capturingShot || waitingForUser) return null;
    capturingShot = true;
    try {
      if (typeof opts.captureScreenshot === 'function') {
        const shot = await opts.captureScreenshot({ executor: null, used, lastShot });
        return shot && shot.base64 ? shot.base64 : null;
      }
      if (liveExec && (used.browser || used.desktop)) {
        const action = used.browser ? 'browser.screenshot' : 'screen.screenshot';
        const r = await liveExec(action, { live: true });
        if (r && r.ok && r.result && r.result.path && fs.existsSync(r.result.path)) {
          lastShot = { path: r.result.path, at: Date.now() };
          return fs.readFileSync(r.result.path).toString('base64');
        }
      }
      if (lastShot && fs.existsSync(lastShot.path)) return fs.readFileSync(lastShot.path).toString('base64');
      return null;
    } catch (_) { return null; } finally { capturingShot = false; }
  }
  async function progress(step, withShot, phase) {
    noteActivity();
    stepCount++;
    const body = {
      step: plainProgress(stripEmoji(scrub(step, [token]))).slice(0, 500),
      checkpoint: { step: plainProgress(stripEmoji(scrub(step, [token]))).slice(0, 200),
        steps: stepCount, lastAction, at: Date.now() },
    };
    if (phase) body.phase = phase;
    /* Live view: attach a fresh screenshot about every 1.5s so
       the user watches execution in the mini panel. */
    if (withShot && Date.now() - lastLiveShotAt > 1200) {
      const b64 = await freshShotB64();
      if (b64 && b64.length <= MAX_SCREENSHOT_BASE64) {
        body.screenshotBase64 = b64;
        lastLiveShotAt = Date.now();
      }
    }
    try {
      await request(opts.fetchFn, base, 'POST', taskRoute + '/progress', body, token);
    } catch (_) { /* progress is best-effort; never breaks the task */ }
  }
  async function postResult(status, summary, screenshotBase64, extraEvidence) {
    const body = { status, summary: stripEmoji(scrub(summary, [token])).slice(0, 4000) };
    if (screenshotBase64) body.screenshotBase64 = screenshotBase64;
    /* Evidence comes only from real executor results. A URL the
     * planner merely wrote in its summary is NOT evidence. */
    const ev = evidence.concat(extraEvidence || []);
    if (ev.length) body.evidence = ev.slice(0, 10);
    /* Retry hard: a result lost to a network blip leaves the
     * task 'running'; its lease then expires and the server
     * RESUMES it — re-executing work that may include a send or
     * delete. 409 = the server already holds a terminal result
     * (our earlier attempt landed), which counts as posted. */
    const attempts = Math.max(1, opts.resultAttempts || 4);
    for (let i = 1; i <= attempts; i++) {
      try {
        const r = await request(opts.fetchFn, base, 'POST', taskRoute + '/result', body, token);
        if (r.ok || r.status === 409) return true;
        if (r.status >= 400 && r.status < 500) {
          log('Could not send the task result to the server: ' + serverError(r, token));
          return false;
        }
      } catch (e) {
        if (i === attempts) {
          log('Could not send the task result to the server: ' + scrub(e.message, [token]));
          return false;
        }
      }
      await sleepFn(Math.min(1000 * i, 4000));
    }
    return false;
  }

  /* Wan 2.2 local video: only when the SERVER flags the task
   * kind (never inferred from task text). Eligibility (>=24GB
   * VRAM) is checked inside before any download/spawn; the
   * adapter heartbeats onActivity on every poll so a silent
   * ~9-minute generation is never read as a stuck task, and
   * submit() idempotency reattaches a resumed task to the same
   * jobId instead of regenerating. No paid fallback, ever. */
  if (task.kind === 'wan-video') {
    if (policy.isKilled()) {
      const summary = 'المهمة متنفذتش: مفتاح إيقاف الوكيل شغال على الجهاز (REFLEX_AGENT_OFF).';
      const resultPosted = await postResult('failed', summary);
      return { ok: false, status: 'failed', summary, approvals: stats, resultPosted };
    }
    const { executeWanTask } = require('./wan-task');
    const wan = await executeWanTask(
      { prompt: task.prompt || task.text, imagePath: task.imagePath || null,
        size: task.size, seed: task.seed },
      { onActivity: noteActivity,
        managerOpts: opts.wanManagerOpts,
        report: (s) => { progress(s.label || 'جارٍ توليد الفيديو على جهازك').catch(() => {}); } });
    const ev = wan.status === 'done' && wan.output
      ? [{ kind: 'file', detail: wan.output }] : [];
    const resultPosted = await postResult(wan.status, wan.summary, null, ev);
    return { ok: wan.status === 'done', status: wan.status, summary: wan.summary,
      approvals: stats, resultPosted, jobId: wan.jobId || null };
  }

  if (policy.isKilled()) {
    const summary = 'المهمة متنفذتش: مفتاح إيقاف الوكيل شغال على الجهاز (REFLEX_AGENT_OFF).';
    const resultPosted = await postResult('failed', summary);
    return { ok: false, status: 'failed', summary, approvals: stats, resultPosted };
  }

  /* «متقفلش الجهاز واشتغل طول الليل»: chat keep-awake toggle.
     Pure toggle = confirm and done; toggle + real work = set
     the mode and still run the task below. */
  const kaIntent = keepawake.detectIntent(task.text);
  let kaNote = '';
  if (kaIntent === 'off') {
    keepawake.setMode(false);
    const summary = 'تمام، قفلت وضع عدم النوم — الجهاز هينام عادي لما يبقى فاضي.';
    const resultPosted = await postResult('done', summary, null,
      [{ kind: 'state_check', detail: 'keepawake=off' }]);
    return { ok: true, status: 'done', summary, approvals: stats, resultPosted };
  }
  if (kaIntent === 'on') {
    const mode = keepawake.setMode(true);
    const held = keepawake.acquire(opts.keepAwakeOpts);
    if (held) keepawake.release(); // serve loop holds the persistent ref
    const batt = await keepawake.batteryState(opts.keepAwakeOpts).catch(() => null);
    const untilTxt = mode.until
      ? ' لحد ' + new Date(mode.until).toLocaleTimeString('ar-EG', { hour: 'numeric', minute: '2-digit' })
      : '';
    kaNote = 'وضع عدم النوم شغال' + untilTxt +
      ' — الجهاز مش هينام وأنا شغال، والمهام المجدولة هتتنفذ في معادها.' +
      (held ? '' : ' بس معرفتش أمنع النوم على النظام ده، فخلي إعدادات الطاقة على «عدم النوم» بنفسك.') +
      keepawake.batteryWarning(batt) +
      ' عشان تقفله قولي: «اقفل وضع عدم النوم».';
    const rest = String(task.text)
      .replace(/متقفلش الجهاز|ما تقفلش الجهاز|متنامش|ما تنامش|اشتغل طول الليل|خليك صاحي|خلي الجهاز صاحي|منع النوم|عدم النوم|keep (the )?(pc|computer|device|it) awake|stay awake|don'?t sleep/gi, '')
      .replace(/[\s،,.و]+/g, ' ').trim();
    if (rest.length < 8) {
      const resultPosted = await postResult('done', kaNote, null,
        [{ kind: 'state_check', detail: 'keepawake=on' }]);
      return { ok: true, status: 'done', summary: kaNote, approvals: stats, resultPosted };
    }
  }

  /** Relay one approval/question to the user, wait for verdict.
   * Returns {ok, answer} — answer carries the user's typed reply
   * for question-tier asks when the UI provides one. */
  async function relay(action, tier, detail, label, timeoutMs, onPendingAnswer) {
    stats.approvals++;
    await progress('مستني موافقتك على: ' + label);
    let approvalId = null;
    try {
      const r = await request(opts.fetchFn, base, 'POST', taskRoute + '/approval',
        { action, tier, detail: scrub(detail, [token]).slice(0, 1000) }, token);
      if (!r.ok) { stats.rejected++; return { ok: false, rejected: true }; }
      const j = r.json || {};
      const immediate = String(j.status || '').toLowerCase();
      if (immediate === 'approved') { stats.approved++; return { ok: true, answer: j.answer || null }; }
      if (immediate === 'rejected' || immediate === 'denied') { stats.rejected++; return { ok: false, rejected: true }; }
      approvalId = j.approvalId || j.id;
    } catch (_) { stats.rejected++; return { ok: false, rejected: true }; }
    if (approvalId == null) { stats.rejected++; return { ok: false, rejected: true }; }
    let lastPendingAnswer = null;
    const deadline = Date.now() + (timeoutMs || opts.approvalTimeoutMs || APPROVAL_TIMEOUT_MS);
    const pollMs = Math.max(50, opts.approvalPollMs || APPROVAL_POLL_MS);
    while (Date.now() < deadline) {
      noteActivity(); // waiting on user is alive, not stuck
      await sleepFn(pollMs);
      if (policy.isKilled() || (opts.signal && opts.signal.aborted)) { stats.rejected++; return { ok: false, rejected: true }; }
      let r;
      try {
        r = await request(opts.fetchFn, base, 'GET',
          '/api/device/approvals/' + encodeURIComponent(approvalId), undefined, token);
      } catch (_) { continue; }
      const j = r.json || {};
      const status = String(j.status || '').toLowerCase();
      if (status === 'pending' && j.answer && j.answer !== lastPendingAnswer &&
          typeof onPendingAnswer === 'function') {
        lastPendingAnswer = j.answer; // prepareSignIn once, never every poll
        try { await onPendingAnswer(j.answer); } catch (_) {}
      }
      if (status === 'approved' || status === 'approve' || status === 'yes') {
        stats.approved++;
        await progress('وافقت، بكمل التنفيذ');
        return { ok: true, answer: j.answer || null };
      }
      if (status === 'rejected' || status === 'denied' || status === 'reject' || status === 'no') {
        stats.rejected++;
        return { ok: false, rejected: true };
      }
    }
    stats.rejected++;
    await progress(action === 'browser.signin'
      ? 'لسه مستني تسجيل دخولك — المهمة واقفة بأمان ومش هتقع، وهفكّرك تاني.'
      : 'خلص وقت انتظار الموافقة، فاعتبرتها مرفوضة وكملت من غير الخطوة دي.');
    return { ok: false, timedOut: true };
  }

  // Standing scheduled task: the user approved the exact scope
  // once at setup (server-composed marker), so routine steps
  // need NO approval at all; critical/money/new-recipient steps
  // still relay and wait, exactly like a normal task.
  const standingTask = task.standing === true; // server flag only, never task text
  let routineApproved = standingTask;
  const approvedOutside = new Set();
  async function confirm(action, preview, tier, pathInfo) {
    const outside = pathInfo && Object.values(pathInfo).some((i) => i && i.zone === 'outside');
    if (outside) {
      const key = action + '|' + Object.values(pathInfo).filter((i) => i && i.zone === 'outside')
        .map((i) => i.abs).join('|');
      if (approvedOutside.has(key)) return true;
      const r = await relay(action, tier,
        approvalDetail(action, currentArgs, preview, token) +
        '\n\nالمكان ده بره مجلد المهمة، فمحتاج موافقتك على الخطوة دي بالذات.',
        stepLabel(action, currentArgs));
      if (r.ok) approvedOutside.add(key);
      return r.ok;
    }
    if (['desktop.mouse.move', 'desktop.mouse.scroll', 'desktop.window.focus',
         'desktop.window.move', 'desktop.window.resize'].includes(action)) return true;
    if (tier === 'write' && ROUTINE_TASK_OPS.has(action) &&
        !policy.isConsequential(action, currentArgs)) {
      return true;
    }
    const detail = approvalDetail(action, currentArgs, preview, token) +
      (tier === 'write' && ROUTINE_TASK_OPS.has(action)
        ? '\n\nالموافقة دي بتغطي خطوات المهمة العادية (تنقل، بحث، مقارنة، تعبئة بيانات غير حساسة). أي دفع أو إرسال أو خطوة لا يمكن التراجع عنها هتطلب موافقة لوحدها بالتفاصيل الدقيقة.'
        : '');
    const r = await relay(action, tier, detail, stepLabel(action, currentArgs));
    if (r.ok && tier === 'write' && ROUTINE_TASK_OPS.has(action)) routineApproved = true;
    return r.ok;
  }
  async function onAsk(question, options) {
    const detail = question + (options && options.length
      ? '\nالاختيارات: ' + options.join(' / ') : '');
    const r = await relay('user.ask', 'question', detail, 'سؤال قبل ما أكمل');
    if (!r.ok) return null;
    return r.answer || 'المستخدم وافق على الاستمرار من غير إجابة مكتوبة — اختر الأنسب وكمل، واذكر اختيارك في النتيجة.';
  }
  async function onApprove(title, detail) {
    const r = await relay('user.approve', 'critical',
      title + (detail ? '\n' + detail : ''), title);
    return r.ok;
  }

  const dir = path.resolve(opts.dir || opts.sandboxDir || process.cwd());
  const executor = opts.executor || new Executor({ sandboxDir: dir, confirm, autoYes: false });
  const saved = { confirm: executor.confirm, autoYes: executor.autoYes, execute: executor.execute, onChallenge: executor.onChallenge, onSignIn: executor.onSignIn };
  executor.onChallenge = async (url) => {
    waitingForUser = true;
    try {
    await progress('الموقع طالب تأكيد إنك إنسان — مستني دوسة منك في نافذة كروم على جهازك');
    const r = await relay('browser.challenge', 'question',
      'الموقع اللي بفتحه على جهازك واقف عند تأكيد «إنك إنسان» ومحتاج دوسة واحدة منك:\n' +
      '١. بص على نافذة كروم اللي فتحتها على جهازك.\n' +
      '٢. دوس على مربع التحقق.\n' +
      '٣. بعد ما الصفحة تفتح، وافق هنا وأنا أكمل على طول.',
      'دوسة تأكيد في كروم', opts.signInTimeoutMs || SIGNIN_TIMEOUT_MS);
    return r;
    } finally { waitingForUser = false; }
  };
  executor.onSignIn = async (info) => {
    waitingForUser = true;
    try {
    const service = (info && info.service) || 'Google / YouTube';
    await progress('المهمة واقفة مستنية تسجيل دخولك في كروم على جهازك — سجّل بنفسك وأنا أكمل نفس المهمة');
    const r = await relay('browser.signin', 'question',
      'المهمة واقفة دلوقتي عند تسجيل دخول ' + service + '، ومش هتقع ولا هتبدأ من الأول.\n' +
      '١. اكتب إيميلك في الكارت الآمن هنا ودوس «افتح تسجيل الدخول على جهازي» — هكتب الإيميل بس في كروم على جهازك.\n' +
      '٢. اكتب كلمة السر ورمز التحقق بنفسك في كروم على جهازك بس. متبعتش كلمة السر أو الرمز هنا أبداً.\n' +
      '٣. أول ما تخلص وتظهر لك صفحة يوتيوب، ارجع هنا ودوس «خلصت تسجيل الدخول، كمّل».\n' +
      'أنا مستني، وأول ما تدوس هكمل نفس المهمة من حيث وقفت.',
      'تسجيل دخولك في كروم', opts.signInTimeoutMs || SIGNIN_TIMEOUT_MS,
      async (answer) => {
        let parsed = null;
        try { parsed = JSON.parse(String(answer || '')); } catch (_) {}
        if (!parsed || parsed.intent !== 'open_signin') return;
        const email = String(parsed.email || '').trim().slice(0, 254);
        try {
          const browser = await executor.ensureBrowser();
          if (browser && typeof browser.prepareSignIn === 'function') {
            await browser.prepareSignIn(email);
          }
          await progress('فتحت تسجيل الدخول في كروم على جهازك' +
            (email ? ' وكتبت الإيميل بس' : '') +
            ' — اكتب كلمة السر هناك بنفسك، وبعدين دوس «خلصت تسجيل الدخول، كمّل»');
        } catch (_) {
          await progress('بص على نافذة كروم على جهازك وسجّل دخولك بنفسك هناك');
        }
      });
    if (r.ok) await progress('تمام، بكمل نفس المهمة من حيث وقفت');
    return r;
    } finally { waitingForUser = false; }
  };
  executor.confirm = confirm;
  executor.autoYes = false; // remote: write/critical ALWAYS relay, never pre-approved
  const origExecute = saved.execute.bind(executor);
  liveExec = origExecute;
  executor.execute = async (action, args) => {
    args = args || {};
    // Password/payment typing: refuse BEFORE any approval is
    // requested. Desktop typing is pre-checked inside the
    // executor; browser fields are inspected here (cdp.js
    // re-checks at dispatch, so this is defence in depth).
    if (action === 'browser.type' && typeof executor.ensureBrowser === 'function') {
      try {
        const browser = await executor.ensureBrowser();
        const el = browser && typeof browser.locate === 'function'
          ? await browser.locate({ selector: args.selector, text: args.text }) : null;
        if (el && policy.isSensitiveField(el)) {
          if (executor.audit) {
            executor.audit.record({ action, tier: 'write', approval: 'blocked',
              args: { selector: args.selector || null }, result: 'PAUSED: user signs in himself; credentials never typed by Reflex' });
          }
          await progress('وصلنا لتسجيل الدخول — سجّل بنفسك في كروم وأنا مستني أكمل نفس المهمة');
          try {
            const resumed = await executor.waitForUserSignIn(browser, {});
            return { ok: true, tier: 'write', result: Object.assign({}, resumed,
              { resumedAfterSignIn: true, note: 'المستخدم سجّل دخوله بنفسه؛ كمّل نفس المهمة من الصفحة الحالية.' }) };
          } catch (e) {
            return { ok: false, blocked: true, tier: 'write', reason: e.message };
          }
        }
      } catch (_) {
        // Could not inspect (browser/element unavailable): fall
        // through — dispatch either errors or refuses in cdp.js.
      }
    }
    currentArgs = args;
    try {
      const r = await origExecute(action, args);
      lastAction = action;
      if (r && r.ok && r.result && typeof r.result === 'object') {
        /* Map the executor's REAL result shapes (fs.copy/move
         * return {from,to}, delete {trashed}, shell {code,out},
         * open {opened}) — the old mapping only saw .path and
         * .output, so shell/file work produced NO evidence and
         * finished tasks landed 'unverified'. */
        const filePath = r.result.path || r.result.to || r.result.trashed;
        if (filePath && action !== 'browser.screenshot' && action !== 'screen.screenshot') {
          addEvidence('file', filePath);
        }
        const url = r.result.url ||
          (/^https?:\/\//i.test(String(r.result.opened || '')) ? r.result.opened : null);
        if (url && !/accounts\.google\.com/i.test(String(url))) {
          addEvidence('url', url);
        }
        const out = r.result.output || r.result.stdout || r.result.out;
        if (/^(shell|exec|command)/.test(action) && typeof r.result.code === 'number') {
          addEvidence('command_output',
            'exit ' + r.result.code + (r.result.timedOut ? ' (timed out)' : '') +
            (out ? ': ' + String(out).slice(0, 260) : ''));
        }
        if (r.result.state != null) addEvidence('state_check', action + '=' + String(r.result.state).slice(0, 120));
        if (r.result.verified === true) addEvidence('state_check', action + '=verified');
      }
      if (action.startsWith('browser.')) used.browser = true;
      if (action.startsWith('desktop.')) used.desktop = true;
      if (r && r.ok) {
        if ((action === 'browser.screenshot' || action === 'screen.screenshot') &&
            r.result && r.result.path) {
          lastShot = { path: r.result.path, at: Date.now() };
        } else if (action.startsWith('browser.') || action.startsWith('desktop.')) {
          lastMutationAt = Date.now();
        }
        await progress('خلصت: ' + stepLabel(action, args),
          action.startsWith('browser.') || action.startsWith('desktop.'));
      } else if (r && r.blocked) {
        await progress('الخطوة دي اتمنعت أو اترفضت: ' + stepLabel(action, args));
      }
      return r;
    } finally {
      currentArgs = null;
    }
  };

  let outcome;
  keepawake.acquire(opts.keepAwakeOpts); // no sleep mid-task
  /* Live screen for the panel every ~2s, independent of steps:
     model thinking / sign-in waiting must still show the screen. */
  const liveShotTimer = setInterval(async () => {
    if (waitingForUser) return;
    if (!used.browser && !used.desktop) return;
    if (Date.now() - lastLiveShotAt < 1500) return;
    const b64 = await freshShotB64();
    if (!b64 || b64.length > MAX_SCREENSHOT_BASE64) return;
    lastLiveShotAt = Date.now();
    try { await request(opts.fetchFn, base, 'POST', taskRoute + '/screenshot', { screenshotBase64: b64 }, token); } catch (_) {}
  }, opts.liveShotMs || 2000);
  if (liveShotTimer.unref) liveShotTimer.unref();
  try {
    await progress(task.resumed
      ? 'رجع الاتصال، بكمل المهمة من حيث وقفت'
      : 'بدأت المهمة: ' + String(task.text).slice(0, 200));
    let api = defaultApi(opts, base);
    if (!api && !opts.api) {
      try {
        const r = await request(opts.fetchFn, base, 'POST', '/api/device/provision-key', {}, token);
        if (r.ok && r.json && r.json.apiKey) {
          try { require('../config').save({ apiKey: r.json.apiKey, apiBase: base }); } catch (_) {}
          api = require('../api').createClient({ apiKey: r.json.apiKey, apiBase: base });
        }
      } catch (_) { /* fall through to honest message */ }
    }
    if (!api) {
      outcome = { ok: false, message: 'الجهاز مربوط، بس مقدرتش أزوّد مفتاح ريفلكس تلقائياً — شغّل ملف الربط على الجهاز تاني واطلبها.' };
    } else {
      const runTask = opts.runTask || runDesktopTask;
      /* Lease resume: hand the planner the checkpoint + steps
       * already done so it continues instead of repeating work
       * (repeating a send/delete would be a real-world bug). */
      let taskText = task.text;
      if (task.resumed) {
        const doneSteps = (Array.isArray(task.steps) ? task.steps : [])
          .map((st) => (typeof st === 'string' ? st : st && st.step)).filter(Boolean).slice(-20);
        taskText = task.text +
          '\n[استئناف بعد انقطاع: المهمة دي بدأت قبل كده والاتصال قطع. الخطوات اللي اتعملت فعلاً: ' +
          (doneSteps.length ? doneSteps.join('؛ ') : 'مش متسجلة') +
          (task.checkpoint && task.checkpoint.step ? ' — آخر نقطة: ' + task.checkpoint.step : '') +
          '. كمّل من حيث وقفت، ومتكررش أي خطوة اتعملت (خصوصاً إرسال أو حذف أو دفع)، واتأكد من الحالة الحالية قبل ما تكمل.]';
      }
      if (executor.browser && typeof executor.browser.resetNavCounts === 'function') {
        executor.browser.resetNavCounts();
      }
      outcome = await runTask({
        api, dir, task: taskText, executor, keepBrowser: true,
        onActivity: noteActivity,
        maxIter: opts.maxIter || 200,
        confirm, autoYes: false,
        onAsk, onApprove,
        onProgress: (step) => progress(step, true),
        out: opts.verbose ? log : () => {},
      });
      /* ماكملتش is not an ending (owner 2026-12-13): one full
         recovery run with the obstacle named, alternate route,
         unless the user himself denied a sensitive step. */
      if (outcome && !outcome.ok && outcome.reason !== 'blocked') {
        await progress('وقفت عند عقبة، بفهم الشاشة وبكمل من طريق تاني');
        const retry = await runTask({
          api, dir, executor, keepBrowser: true, onActivity: noteActivity,
          task: taskText + '\n[محاولة استكمال: المحاولة الأولى وقفت عند: ' +
            plainProgress(outcome.message || outcome.reason || 'عقبة غير واضحة').slice(0, 300) +
            '. افهم الشاشة الحالية الأول، متكررش الخطوة اللي وقفت، خد طريق بديل لنفس الهدف وكمل للآخر واتأكد من النتيجة.]',
          maxIter: opts.maxIter || 200,
          confirm, autoYes: false, onAsk, onApprove,
          onProgress: (step) => progress(step, true),
          out: opts.verbose ? log : () => {},
        });
        if (retry) outcome = retry;
      }
    }
  } catch (e) {
    outcome = { ok: false, message: 'حصلت مشكلة أثناء تنفيذ المهمة: ' + scrub(e && e.message ? e.message : e, [token]) };
  } finally {
    clearInterval(liveShotTimer);
    keepawake.release(); // idle again: sleep allowed
    executor.confirm = saved.confirm;
    executor.autoYes = saved.autoYes;
    executor.execute = saved.execute;
    executor.onChallenge = saved.onChallenge;
    executor.onSignIn = saved.onSignIn;
  }

  // Screenshot: only when browser/desktop were actually used.
  let screenshotBase64 = null;
  let shotNote = '';
  if (used.browser || used.desktop) {
    try {
      const shot = typeof opts.captureScreenshot === 'function'
        ? await opts.captureScreenshot({ executor, used, lastShot })
        : await captureScreenshot(executor, used, lastShot, lastMutationAt);
      if (shot && shot.base64) {
        if (shot.base64.length <= MAX_SCREENSHOT_BASE64) {
          screenshotBase64 = shot.base64;
          if (shot.stale) shotNote = ' اللقطة المرفقة من أثناء الشغل.';
        } else {
          shotNote = ' اللقطة أكبر من 2 ميجا فمبعتهاش.';
        }
      } else if (shot && shot.note) {
        shotNote = ' ' + shot.note;
      }
    } catch (_) {
      shotNote = ' معرفتش آخد لقطة شاشة في الآخر.';
    }
  }

  let status = outcome && outcome.ok ? 'done' : 'failed';
  let message = stripEmoji(scrub((outcome && outcome.message) || '', [token])).slice(0, 2000);
  // YouTube pipeline completion guard (live defect 2026-12-12):
  // the planner wrote a title/hashtag .txt and claimed done with
  // no channel, no video file and no upload. A channel+publish
  // task is only done with a real YouTube channel/video URL in
  // the summary; anything else is an honest incomplete result
  // naming where it stopped (login, channel name, video file).
  const ytPipelineTask = /(?:قناة|قناه|channel)/i.test(task.text) &&
    /(?:يوتيوب|youtube)/i.test(task.text) &&
    /(?:انشر|نشر|ارفع|رفع|publish|upload)/i.test(task.text);
  if (status === 'done' && ytPipelineTask &&
      !evidence.some((e) => e.kind === 'url' &&
        /youtube\.com\/(?:watch\?v=|@|channel\/|shorts\/)/i.test(e.detail))) {
    status = 'failed';
    message = 'المهمة مكملتش: مفيش رابط قناة أو فيديو يوتيوب متأكد منه، فمش هقول خلصت. ' +
      'اللي اتجهز لحد دلوقتي: ' + (message || 'لا شيء مؤكد') +
      ' الخطوة الجاية: اسم القناة وتسجيل دخول جوجل على الجهاز، وبعدها إنشاء القناة ورفع الفيديو كمسودة لموافقتك قبل النشر.';
  }
  let summary;
  if (status === 'done') {
    summary = message || 'خلصت المهمة واتأكدت من النتيجة.';
  } else if (outcome && outcome.reason === 'blocked') {
    summary = 'المهمة مكملتش لأن خطوة لازمة اترفضت أو اتمنعت.' + (message ? ' ' + message : '');
  } else {
    summary = plainFailure(message);
  }
  if (status === 'done' && outcome && outcome.visionVerified === false && used.browser) {
    summary += ' اللقطة مرفقة عشان تشوف النتيجة بنفسك.';
  }
  summary += shotNote;
  if (kaNote) summary += ' ' + kaNote;
  if (screenshotBase64) addEvidence('screenshot', 'final_screenshot');
  /* verifying: execution is over, result is being checked and
   * posted — the server moves running/resumed -> verifying,
   * then judges done vs unverified by the evidence attached. */
  await progress('خلصت التنفيذ، بتحقق من النتيجة قبل ما أبلغك', false, 'verifying');
  const resultPosted = await postResult(status, summary, screenshotBase64);
  log('Task ' + task.id + ': ' + (status === 'done' ? 'done' : 'not completed') +
    ' (approvals: ' + stats.approved + ' approved, ' + stats.rejected + ' rejected)');
  return { ok: status === 'done', status, summary, approvals: stats, resultPosted, outcome };
}

/**
 * Default final screenshot: reuse the task's own last capture;
 * if it predates the last browser/desktop change (or none was
 * taken), try a fresh screen capture. Oversize is reported by
 * the caller (skip + note) — no image library ships with the
 * runner, so there is no honest downscale path.
 */
async function captureScreenshot(executor, used, lastShot, lastMutationAt) {
  const fresh = lastShot && lastShot.at >= (lastMutationAt || 0);
  if (!fresh && typeof executor.execute === 'function') {
    try {
      const r = await executor.execute('screen.screenshot', {});
      if (r && r.ok && r.result && r.result.path) {
        return { base64: fs.readFileSync(r.result.path).toString('base64') };
      }
    } catch (_) { /* fall back to the task's own capture */ }
  }
  if (lastShot && fs.existsSync(lastShot.path)) {
    return {
      base64: fs.readFileSync(lastShot.path).toString('base64'),
      stale: !fresh,
    };
  }
  return { note: 'معرفتش آخد لقطة شاشة في الآخر.' };
}

/**
 * User-facing failure text: plain Egyptian Arabic, reason +
 * next step, ZERO internal jargon (no audit/forge/task codes).
 * Arabic messages from the runner pass through (jargon scrubbed);
 * raw English/internal errors become a clear retry instruction.
 */
function plainFailure(message) {
  const raw = String(message || '');
  let m = /[\u0600-\u06FF]/.test(raw) ? plainProgress(raw, true) : raw.trim();
  if (!m || !/[\u0600-\u06FF]/.test(m)) {
    const e = m.toLowerCase();
    if (/api key|unauthorized|401|invalid key/.test(e)) return 'المهمة مكملتش: مفتاح ريفلكس على الجهاز مش شغال. شغّل ملف الربط تاني واطلبها.';
    if (/chrome|browser|cdp|devtools/.test(e)) return 'المهمة مكملتش: المتصفح على الجهاز مقدرش يفتح أو يتصل. اقفل كروم واطلبها تاني.';
    if (/enoent|not found|no such/.test(e)) return 'المهمة مكملتش: ملف أو برنامج مطلوب مش موجود على الجهاز. اتأكد من الاسم والمكان واطلبها تاني.';
    if (/eacces|eperm|permission/.test(e)) return 'المهمة مكملتش: الجهاز رفض الإذن لخطوة لازمة. وافق على الإذن واطلبها تاني.';
    if (/timeout|timed out|etimedout/.test(e)) return 'المهمة مكملتش: خطوة خدت وقت أطول من اللازم ووقفت. اطلبها تاني وهنكمل.';
    if (/econn|network|fetch failed|socket/.test(e)) return 'المهمة مكملتش: الاتصال قطع أثناء التنفيذ. اتأكد من النت على الجهاز واطلبها تاني.';
    if (/sign.?in|login|password|تسجيل الدخول/.test(e)) return 'المهمة واقفة عند تسجيل الدخول. سجّل بنفسك في نافذة كروم على جهازك، وبعدين دوس «خلصت تسجيل الدخول، كمّل» عشان أكمل نفس المهمة.';
    if (/captcha|verify|human/.test(e)) return 'المهمة وقفت عند تحقق بشري على الجهاز — كمّله بنفسك وبعدين اطلبها تاني.';
    return 'المهمة مكملتش المرة دي. جرّب تطلبها تاني، ولو وقفت عند نفس النقطة قولي وقفت فين بالظبط وأنا أصلحها.';
  }
  return m;
}

/* ---------------- serve loop ---------------- */

/**
 * Serve loop: heartbeat on its OWN timer, poll for tasks,
 * execute them one at a time.
 *
 * Keep-alive rules (2026-12-12, «افتح فيسبوك» → device showed
 * offline): the heartbeat must NEVER be starved by a running
 * task — a task waiting minutes on an approval/challenge used
 * to block the single loop, the server's online window expired,
 * and the next ask was refused as "device disconnected" while
 * the runner was perfectly alive. So: independent heartbeat
 * interval (also during reconnect backoff), executeTask is
 * fully contained (a failed/crashed task can never kill the
 * runner), transient network failures back off and reconnect
 * forever, and stray unhandled errors are logged, not fatal.
 * Stops only on kill switch, 401/403 (token revoked), signal
 * abort, or opts.maxPolls (tests). Token is never logged.
 */
function serveLockPath() {
  return path.join(policy.agentConfigDir(), 'serve.lock');
}
/* One runner per machine: the installer window + the auto-start
   entry used to run two runners on the same token, fighting over
   leases. The second one now says so in Arabic and exits cleanly;
   a stale lock (dead pid) is taken over. */
function acquireServeLock(opts) {
  if (opts && opts.noLock) return { release() {} };
  const lockPath = (opts && opts.lockPath) || serveLockPath();
  try {
    const prev = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (prev && prev.pid && prev.pid !== process.pid) {
      let alive = false;
      try { process.kill(prev.pid, 0); alive = true; } catch (e) { alive = !!(e && e.code === 'EPERM'); }
      if (alive) return null;
    }
  } catch (_) { /* no lock yet */ }
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + '\n', { mode: 0o600 });
  } catch (_) { return { release() {} }; }
  return {
    release() {
      try {
        const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (cur && cur.pid === process.pid) fs.unlinkSync(lockPath);
      } catch (_) {}
    },
  };
}

async function serve(opts) {
  opts = opts || {};
  const log = opts.log || console.log;
  if (!policy.isKilled()) {
    const lock = acquireServeLock(opts);
    if (!lock) {
      log('ريفلكس شغال على الجهاز ده أصلاً في نافذة تانية — الجهاز متصل، مافيش حاجة تتعمل. اقفل النافذة دي.');
      return { stopped: 'already-running', tasksRun: 0 };
    }
    try { return await serveLoop(opts); } finally { lock.release(); }
  }
  return serveLoop(opts);
}

async function serveLoop(opts) {
  opts = opts || {};
  const log = opts.log || console.log;
  const sleepFn = pickSleep(opts);
  if (policy.isKilled()) {
    log('Agent is OFF (REFLEX_AGENT_OFF) - this device will not receive tasks. Turn on: reflex agent on');
    return { stopped: 'kill-switch', tasksRun: 0 };
  }
  const device = opts.device || loadDevice();
  const token = opts.token || (device && device.deviceToken);
  if (!token) throw new Error('الجهاز مش مربوط — شغّل: reflex agent remote pair');
  let updateInfo = null;
  const notifyUpdate = () => {
    if (opts.maxPolls || opts.autoUpdate === false) return;
    (async () => {
      const up = await selfupdate.checkForUpdate({ fetchFn: opts.updateFetchFn });
      if (up && up.updateAvailable) {
        updateInfo = up;
        log('في نسخة جديدة من ريفلكس (' + up.latest + '). نزّلها من هنا لما تحب: ' + up.downloadUrl);
        heartbeat();
      }
      /* Signed auto-update, idle only, rollback inside. A busy
       * runner defers; the button above stays as manual path. */
      await selfupdate.checkAndUpdate({
        log, fetchFn: opts.updateFetchFn,
        isIdle: () => currentTaskId == null,
      });
    })().catch(() => {});
  };
  let lastUpdateCheck = Date.now();
  const base = serverBase(Object.assign({}, opts, { server: opts.server || opts.base || (device && device.server) }));
  const name = deviceName(Object.assign({}, opts, { name: opts.name || (device && device.name) }));
  const heartbeatMs = opts.heartbeatMs || HEARTBEAT_MS;
  const taskPollMs = opts.taskPollMs || TASK_POLL_MS;
  let unauthorized = false;
  const stopped = () => unauthorized || policy.isKilled() || (opts.signal && opts.signal.aborted) ||
    (typeof opts.shouldStop === 'function' && opts.shouldStop());
  log('Device "' + name + '" is online, waiting for tasks from Reflex (' + base + '). (الجهاز شغال ومستني مهام)');
  log('To stop: Ctrl+C, or reflex agent off, or REFLEX_AGENT_OFF=1.');

  let tasksRun = 0;
  let polls = 0;
  let failures = 0;
  let hbInFlight = false;
  let currentTaskId = null; // declared in heartbeat: ONLY this task's lease renews
  const sessionId = opts.sessionId || crypto.randomUUID();
  async function heartbeat() {
    if (hbInFlight || stopped()) return;
    hbInFlight = true;
    try {
      const hb = await request(opts.fetchFn, base, 'POST', '/api/device/heartbeat',
        { name, platform: process.platform, capabilities: CAPABILITIES,
          sessionId,
          runnerVersion: require('../../package.json').version,
          updateVersion: updateInfo ? updateInfo.latest : null,
          activeTaskIds: currentTaskId == null ? [] : [currentTaskId] }, token);
      if (hb.json && hb.json.permissions) policy.setDevicePermissions(hb.json.permissions);
      if (hb.status === 401 || hb.status === 403) {
        unauthorized = true;
        log('Server rejected the device token - it was probably unlinked. Run: reflex agent remote unlink, then pair again.');
      }
    } catch (_) {
      /* transient: the poll loop backs off + reconnects, and
         the next heartbeat tick retries on its own */
    } finally {
      hbInFlight = false;
    }
  }
  const hbTimer = setInterval(heartbeat, heartbeatMs);
  if (hbTimer.unref) hbTimer.unref();
  // A stray async error from task machinery must not kill the
  // device receiver. Log plainly and keep serving.
  const onStray = (e) => {
    try { log('حصلت مشكلة جانبية وكملت شغل عادي: ' + scrub(e && e.message ? e.message : e, [token]).slice(0, 200)); } catch (_) {}
  };
  const guardProcess = !opts.noProcessHandlers && typeof process.on === 'function';
  if (guardProcess) {
    process.on('unhandledRejection', onStray);
    process.on('uncaughtException', onStray);
  }
  let kaHeld = false;
  const syncKeepAwake = () => {
    const want = keepawake.modeState().on;
    if (want && !kaHeld) { const held = keepawake.acquire(opts.keepAwakeOpts); kaHeld = true; if (held) log('وضع عدم النوم شغال — الجهاز مش هينام طول ما في شغل أو مهام مجدولة.'); }
    else if (!want && kaHeld) { keepawake.release(); kaHeld = false; log('وضع عدم النوم خلص — الجهاز هينام عادي وهو فاضي.'); }
  };
  try {
    await heartbeat(); // announce online immediately (new session: server expires dead leases)
    notifyUpdate();
    while (!stopped()) {
      syncKeepAwake();
      if (opts.maxPolls && polls >= opts.maxPolls) break;
      try {
        const next = await request(opts.fetchFn, base, 'GET', '/api/device/tasks/next', undefined, token);
        polls++;
        if (next.status === 401 || next.status === 403) { unauthorized = true; break; }
        if (!next.ok && next.status !== 204) throw new Error('tasks/next ' + serverError(next, token));
        if (failures > 0) log('رجع الاتصال بريفلكس، الجهاز متصل تاني.');
        failures = 0;
        const j = next.json || {};
        const task = j.task || (j.id !== undefined && typeof j.text === 'string' ? j : null);
        if (task && task.id !== undefined && typeof task.text === 'string') {
          tasksRun++;
          currentTaskId = Number(task.id);
          log('New task received: ' + stripEmoji(String(task.text).slice(0, 160)));
          try {
            /* No abandonment: a task is never declared failed
               while it is still running here (that posted a fake
               failure, then ran the next task concurrently on
               the same browser). Long/sign-in tasks run to the
               end; the user can cancel from the panel. A watchdog
               only logs idleness for diagnosis. */
            let lastAct = Date.now();
            let idleLogged = false;
            const watchdog = setInterval(() => {
              if (!idleLogged && Date.now() - lastAct > (opts.taskIdleTimeoutMs || 240000)) {
                idleLogged = true;
                log('المهمة لسه شغالة ومستنية خطوة تخلص — مش هقفلها، وهكمل لحد ما تخلص أو تلغيها من اللوحة.');
              }
            }, 30000);
            if (watchdog.unref) watchdog.unref();
            try {
              await executeTask(task, Object.assign({}, opts, { token, device, server: base, log,
                onActivity: () => { lastAct = Date.now(); } }));
            } finally { clearInterval(watchdog); }
          } catch (e) {
            // Failure NEVER kills the runner (root-cause guard).
            log('المهمة دي مكملتش، بس الجهاز لسه شغال ومتصل: ' +
              scrub(e && e.message ? e.message : e, [token]).slice(0, 200));
          }
          currentTaskId = null;
          heartbeat(); // announce we're free again right away
          continue;
        }
        if (!opts.maxPolls && opts.autoUpdate !== false && Date.now() - lastUpdateCheck > 30 * 60 * 1000) {
          lastUpdateCheck = Date.now();
          notifyUpdate();
        }
        await sleepFn(taskPollMs);
      } catch (e) {
        if (unauthorized) break;
        failures++;
        const wait = Math.min(30000, taskPollMs * Math.pow(2, Math.min(failures, 4)));
        log('الاتصال قطع لحظياً (' + scrub(e.message, [token]) + ') — بحاول أوصل تاني بعد ' +
          Math.round(wait / 1000) + ' ثانية، والجهاز هيظهر متصل أول ما يرجع.');
        await sleepFn(wait);
      }
    }
  } finally {
    if (kaHeld) keepawake.release();
    clearInterval(hbTimer);
    if (guardProcess) {
      process.removeListener('unhandledRejection', onStray);
      process.removeListener('uncaughtException', onStray);
    }
  }
  if (unauthorized) return { stopped: 'unauthorized', tasksRun };
  const reason = policy.isKilled() ? 'kill-switch' : 'stopped';
  log(reason === 'kill-switch'
    ? 'مفتاح إيقاف الوكيل اشتغل — الجهاز وقف استقبال المهام.'
    : 'الجهاز وقف استقبال المهام.');
  return { stopped: reason, tasksRun };
}

module.exports = {
  pair, serve, executeTask,
  unlink, loadDevice, deviceTokenPath, serverBase,
  DEFAULT_SERVER, CAPABILITIES, MAX_SCREENSHOT_BASE64,
  _internals: { approvalDetail, stepLabel, stripEmoji, scrub, captureScreenshot, plainFailure, acquireServeLock, serveLockPath },
};
