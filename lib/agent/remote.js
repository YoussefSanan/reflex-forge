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
 *   read tier auto inside scope; shell/fs.write/copy/move/
 *   delete/browser.submit/upload, consequential send/pay/
 *   publish/delete steps and desktop input relay an explicit
 *   per-action approval EVERY time (locally hash-bound to the
 *   exact arguments, expiring, single-use; autoYes is forced
 *   off, no routine bypass; the server itself returns no
 *   content hash in the current contract);
 *   server task.pause/resume/stop commands are applied for
 *   real (shell tree killed, steps held) and acked by
 *   commandId; expired/duplicate commands are never executed;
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
const { redactText } = require('./audit');
const { Executor } = require('./executor');
const { runDesktopTask } = require('./loop');
const { openBrowser, normalizeServerUrl, classifyLinkStatus, LINK_EXIT_CODES } = require('../device');
const keepawake = require('./keepawake');
const credentials = require('../credentials');
const taskLedger = require('./task-ledger');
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
/* Actions that may proceed without a relayed approval are
 * exactly the executor's read tier inside scope (navigate,
 * labelled non-consequential click, type into non-sensitive
 * fields, read/list/text/screenshot). Everything else —
 * shell, fs.write/copy/move/delete, submit, upload, desktop
 * input, consequential clicks — relays per action. There is
 * deliberately NO routine/standing bypass list here. */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/* The currently executing task's control channel, so the serve
 * heartbeat (which runs during a task) can deliver pause/
 * resume/stop commands to it immediately. */
let activeTaskControl = null;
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
  /* A planted/saved www or *.vercel.app address is a dead host:
   * normalize to the canonical root before any request. Other
   * addresses (local dev) pass through unchanged. */
  let base = normalizeServerUrl(raw);
  if (!/^https?:\/\//i.test(base)) throw new Error('REFLEX_SERVER must be an http(s) URL: ' + base);
  /* Device token rides in Authorization: plaintext http only
   * to a local dev server, https everywhere else. */
  try {
    const u = new URL(base);
    if (u.protocol === 'http:' &&
        !/^(localhost|127\.\d+\.\d+\.\d+|::1)$/.test(u.hostname)) {
      u.protocol = 'https:';
      base = u.toString().replace(/\/+$/, '');
    }
  } catch (_) { /* normalizeServerUrl already fell back */ }
  return base;
}
function deviceName(opts) {
  return (opts && opts.name) || process.env.REFLEX_DEVICE_NAME || os.hostname() || 'Reflex device';
}
function deviceTokenPath() {
  return path.join(policy.agentConfigDir(), 'device.json');
}

/** Stored pairing {deviceToken, deviceId, server, name, pairedAt} or null.
 * A saved www/*.vercel.app server normalizes to the canonical
 * root and is rewritten in place (every other field preserved)
 * BEFORE any link check, so a dead saved address can never be
 * probed — or reported — as the live one. */
function loadDevice() {
  try {
    const stored = JSON.parse(fs.readFileSync(deviceTokenPath(), 'utf8'));
    /* Windows DPAPI blob -> plaintext in memory only; a blob
     * this user/machine cannot open reads as "not linked" so
     * auto-link re-pairs instead of crashing. Non-Windows and
     * legacy records carry the restricted-file plaintext. */
    const cfg = credentials.unsealDeviceRecord(stored);
    if (!cfg || typeof cfg.deviceToken !== 'string' || !cfg.deviceToken) return null;
    const normalized = normalizeServerUrl(cfg.server || DEFAULT_SERVER);
    if (cfg.server !== normalized) {
      cfg.server = normalized;
      try { saveDevice(cfg); } catch (_) { /* read-only home: normalized value still used */ }
    }
    return cfg;
  } catch (_) { return null; }
}
function saveDevice(cfg) {
  const p = deviceTokenPath();
  const dir = path.dirname(p);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (_) { /* best effort */ }
  /* Seal before anything touches disk: DPAPI ciphertext on
   * Windows, restricted file elsewhere (see credentials.js).
   * The returned path never reveals which; callers that must
   * report a downgrade use credentials.sealDeviceRecord. */
  const sealed = credentials.sealDeviceRecord(cfg);
  saveDevice.lastStorage = sealed.storage;
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(sealed.record, null, 2) + '\n', { mode: 0o600 });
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
  /* redact() caps strings at 500 chars (audit lines) — that
   * silently truncated approval details and result summaries
   * here. Secret-shape scrubbing with a real cap instead. */
  return redactText(out, 8000);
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

/* ---------------- link check + doctor ---------------- */

const UNKNOWN_LINK_MESSAGE =
  'مش متأكد إن الجهاز مربوط — النت أو السيرفر مش بيرد، هنحاول تاني';

/**
 * Classify the stored link with ONE heartbeat (plus bounded
 * retries while the verdict is 'unknown'). Returns
 * {state, code, status, server, device, accountLabel, deviceId}
 * where state is linked|no_token|dead|unknown and code is the
 * installer exit code 0|2|3|4. The stored server is normalized
 * (www/vercel -> canonical, rewritten preserving other fields)
 * before the probe. Never logs or returns the token.
 * opts: {fetchFn, sleepFn, device, token, server, name,
 *        unknownRetries (extra tries on unknown), retryDelayMs}
 */
async function checkLink(opts) {
  opts = opts || {};
  const sleepFn = pickSleep(opts);
  const device = opts.device !== undefined ? opts.device : loadDevice();
  const token = opts.token || (device && device.deviceToken) || null;
  const server = serverBase(Object.assign({}, opts, {
    server: opts.server || opts.base || (device && device.server),
  }));
  /* The returned device copy never carries the token. */
  const publicDevice = device
    ? Object.assign({}, device, { deviceToken: undefined }) : null;
  if (!token) {
    return { state: 'no_token', code: LINK_EXIT_CODES.no_token, status: null,
      server, device: publicDevice, accountLabel: null, deviceId: null };
  }
  const name = deviceName(Object.assign({}, opts, { name: opts.name || (device && device.name) }));
  const extraTries = Math.max(0, Number(opts.unknownRetries) || 0);
  let last = null;
  for (let attempt = 0; attempt <= extraTries; attempt++) {
    if (attempt > 0) await sleepFn(opts.retryDelayMs == null ? 5000 : opts.retryDelayMs);
    try {
      const r = await request(opts.fetchFn, server, 'POST', '/api/device/heartbeat',
        { name, platform: process.platform, capabilities: CAPABILITIES }, token);
      const j = r.json || {};
      last = { state: classifyLinkStatus(r.status), status: r.status,
        /* Current server heartbeat returns permissions (not
         * accountLabel/deviceId — those stay null-tolerated). */
        permissions: j.permissions || null,
        accountLabel: j.accountLabel || (j.device && j.device.accountLabel) || null,
        deviceId: j.deviceId != null ? j.deviceId
          : (j.device && j.device.id != null ? j.device.id : null) };
    } catch (_) {
      last = { state: 'unknown', status: null, accountLabel: null, deviceId: null };
    }
    if (last.state !== 'unknown') break;
  }
  return Object.assign(last, {
    code: LINK_EXIT_CODES[last.state], server, device: publicDevice,
  });
}

/**
 * Honest link diagnosis for `reflex agent remote doctor`:
 * server, token presence, heartbeat verdict, classified state
 * and the user's next step. No secret is ever included.
 */
async function doctor(opts) {
  opts = opts || {};
  const device = opts.device !== undefined ? opts.device : loadDevice();
  const check = await checkLink(Object.assign({}, opts, { device }));
  const accountLabel = check.accountLabel || (device && device.accountLabel) || null;
  const nextStep = {
    linked: 'الجهاز مربوط ومتصل. شغّل: reflex agent remote serve وسيب النافذة مفتوحة، وبعدين اطلب من ريفلكس ينفّذ على جهازك.',
    no_token: 'الجهاز مش مربوط لسه. شغّل ملف الربط، أو: reflex agent remote pair ودوس «اربط الجهاز» في المتصفح.',
    dead: 'الربط القديم اتقطع أو العنوان ميت. شغّل ملف الربط تاني — هيشيل الربط القديم ويربط من جديد على https://reflexai.online.',
    unknown: UNKNOWN_LINK_MESSAGE + '. اتأكد إن النت شغال وشغّل الفحص تاني: reflex agent remote doctor — الربط المحفوظ زي ما هو وماتمسحش.',
  }[check.state];
  const lines = [
    'فحص ربط الجهاز (doctor):',
    'عنوان السيرفر: ' + check.server,
    'توكن الربط: ' + (device && device.deviceToken ? 'موجود على الجهاز' : 'مش موجود'),
    'اسم الجهاز: ' + ((device && device.name) || '-'),
    'الحساب المرتبط: ' + (accountLabel || 'مش معروف من السيرفر'),
    'نتيجة نبض الاتصال (heartbeat): ' +
      (check.state === 'no_token' ? 'مش اتبعت (مافيش توكن)'
        : check.status == null ? 'مافيش رد (نت/مهلة)' : 'HTTP ' + check.status),
    'الحالة: ' + check.state + ' (كود ' + check.code + ')',
    'الخطوة الجاية: ' + nextStep,
  ];
  return { state: check.state, code: check.code, status: check.status,
    server: check.server, hasToken: !!(device && device.deviceToken),
    deviceName: (device && device.name) || null, accountLabel,
    pairedAt: (device && device.pairedAt) || null, nextStep, lines };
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
        normalizeServerUrl(existing.server) !== base) {
      /* Different account/server on file: show it plainly and
       * let the user choose — never silently skip or silently
       * overwrite. confirmRelink(info) -> true re-links here,
       * false keeps the stored link. No callback (installer,
       * non-interactive): re-link to the canonical server, said
       * out loud with the way back. */
      const info = { reason: 'other_server', storedServer: normalizeServerUrl(existing.server),
        server: base, accountLabel: existing.accountLabel || null,
        deviceName: existing.name || null };
      log('الجهاز مربوط بسيرفر تاني (' + info.storedServer + ')' +
        (info.accountLabel ? ' بحساب: ' + info.accountLabel : '') +
        '، والمطلوب الربط على ' + base + '.');
      const answer = typeof opts.confirmRelink === 'function'
        ? await opts.confirmRelink(info) : undefined;
      const relink = answer === undefined ? true : answer;
      if (!relink) {
        log('تمام، سيبنا الربط الموجود زي ما هو. لو عايز تربط هنا بعدين شغّل: reflex agent remote pair --force');
        return { deviceId: existing.deviceId || null, name: existing.name || name,
          server: info.storedServer, tokenPath: deviceTokenPath(),
          alreadyLinked: true, otherServer: true };
      }
      log('بنربط الجهاز هنا من جديد دلوقتي.');
    } else if (existing && existing.deviceToken) {
      const probe = await checkLink({ fetchFn: opts.fetchFn, sleepFn,
        device: existing, server: base, name,
        unknownRetries: opts.unknownRetries == null ? 2 : opts.unknownRetries,
        retryDelayMs: opts.retryDelayMs });
      if (probe.state === 'linked') {
        /* Server says whose account this token belongs to: if it
         * differs from what is stored/expected, surface it and
         * offer re-linking instead of passing silently. */
        const serverAccount = probe.accountLabel;
        const expected = opts.expectedAccount || existing.accountLabel || null;
        if (serverAccount && expected && serverAccount !== expected) {
          const info = { reason: 'account_mismatch', storedAccount: expected,
            serverAccount, server: base, deviceName: existing.name || null };
          log('تنبيه: الجهاز ده مربوط بحساب تاني (' + serverAccount +
            ') غير اللي متسجل عندك (' + expected + ').');
          const answer = typeof opts.confirmRelink === 'function'
            ? await opts.confirmRelink(info) : undefined;
          const relink = answer === undefined ? false : answer;
          if (relink) {
            log('تمام، بنشيل الربط القديم ونربط من جديد — اتأكد إنك مسجل في المتصفح بالحساب الصح.');
            unlink();
          } else {
            log('سيبنا الربط زي ما هو. لو عايز تغيّر الحساب شغّل: reflex agent remote pair --force');
            return { deviceId: existing.deviceId || null, name: existing.name || name,
              server: base, tokenPath: deviceTokenPath(), alreadyLinked: true,
              accountLabel: serverAccount, accountMismatch: true };
          }
        } else {
          log('الجهاز ده مربوط بريفلكس أصلاً' +
            ((serverAccount || existing.accountLabel)
              ? ' بحساب: ' + (serverAccount || existing.accountLabel) : '') +
            ' — مافيش حاجة تتعمل، سيب النافذة دي مفتوحة واطلب من ريفلكس ينفّذ.');
          return { deviceId: existing.deviceId || probe.deviceId || null,
            name: existing.name || name, server: base,
            tokenPath: deviceTokenPath(), alreadyLinked: true,
            accountLabel: serverAccount || existing.accountLabel || null };
        }
      } else if (probe.state === 'dead') {
        /* 401/403 token cut, or 402/404/410 dead host: unlink
         * and re-pair against the canonical server. */
        log('الربط القديم اتقطع من الحساب أو العنوان ميت — بنشيله ونربط من جديد على ' + base + '.');
        unlink();
      } else {
        /* unknown: network/5xx. Honest, bounded retries already
         * done in checkLink; keep the token, claim nothing. */
        log(UNKNOWN_LINK_MESSAGE + '. الربط المحفوظ زي ما هو وماتمسحش — شغّل ملف الربط تاني لما النت يرجع.');
        return { deviceId: existing.deviceId || null, name: existing.name || name,
          server: base, tokenPath: deviceTokenPath(), alreadyLinked: true,
          unverified: true, state: 'unknown' };
      }
    }
  }

  const maxAttempts = Math.max(1, opts.maxAttempts || 3);
  let confirmDeadRetried = false; // dead confirmation heartbeat: ONE re-pair
  let accountRelinkRetried = false;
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
        /* recover:true on every poll: if an earlier poll minted
         * the token but its response was lost, the server
         * re-issues (rotating) it inside a short bounded window
         * instead of leaving us 'consumed' forever. An old
         * server ignores the extra field — safe degradation. */
        p = await request(opts.fetchFn, base, 'POST', '/api/device/pair/poll',
          { deviceSecret, recover: true });
      } catch (_) {
        continue; // transient transport failure — keep waiting for the user
      }
      const j = p.json || {};
      const deviceToken = j.deviceToken || (j.device && j.device.deviceToken);
      if (deviceToken) {
        const deviceId = j.deviceId || (j.device && j.device.id) || null;
        const accountLabel = j.accountLabel || (j.device && j.device.accountLabel) || null;
        const saved = { deviceToken, deviceId, server: base, name, accountLabel,
          permissions: j.permissions || null,
          pairedAt: new Date().toISOString() };
        const tokenPath = saveDevice(saved);
        /* A different account than expected is shown plainly
         * with a re-link choice — never passed over silently. */
        if (accountLabel && opts.expectedAccount && accountLabel !== opts.expectedAccount) {
          log('تنبيه: الجهاز اتربط بحساب (' + accountLabel + ') غير اللي كنت متوقعه (' +
            opts.expectedAccount + ').');
          const relink = typeof opts.confirmRelink === 'function' && !accountRelinkRetried
            ? await opts.confirmRelink({ reason: 'account_mismatch',
                storedAccount: opts.expectedAccount, serverAccount: accountLabel,
                server: base, deviceName: name })
            : false;
          if (relink) {
            accountRelinkRetried = true;
            unlink();
            log('تمام، بنربط من جديد — سجّل في المتصفح بالحساب الصح ودوس «اربط الجهاز».');
            expired = true; // fresh code on the next attempt
            break;
          }
          log('لو ده مش الحساب اللي بتطلب منه، شغّل: reflex agent remote pair --force وانت مسجل بالحساب الصح.');
        }
        /* Success is announced ONLY after a confirming 2xx
         * heartbeat: a minted token alone never proved the
         * device shows online. */
        const confirm = await checkLink({ fetchFn: opts.fetchFn, sleepFn,
          device: saved, server: base, name,
          unknownRetries: opts.unknownRetries == null ? 2 : opts.unknownRetries,
          retryDelayMs: opts.retryDelayMs });
        if (confirm.state === 'linked') {
          log('اتربط الجهاز بنجاح' + (accountLabel ? ' بحساب: ' + accountLabel : '') +
            '، واتأكدنا إنه ظهر متصل.');
          if (accountLabel) log('لو ده مش الحساب اللي بتطلب منه، افتح ريفلكس بنفس الحساب ده.');
          log('سيب النافذة دي مفتوحة واطلب من ريفلكس في الشات ينفّذ على جهازك.');
          return { deviceId, name, server: base, tokenPath, accountLabel,
            verified: true, state: 'linked' };
        }
        if (confirm.state === 'dead') {
          unlink();
          if (!confirmDeadRetried && attempt < maxAttempts) {
            confirmDeadRetried = true;
            log('الربط اتعمل بس السيرفر رفض التوكن في التأكيد — بنربط مرة كمان من جديد.');
            expired = true; // fresh code on the next attempt
            break;
          }
          throw new Error('الربط ماتأكدش: السيرفر رفض التوكن بعد الربط. شغّل ملف الربط تاني ودوس «اربط الجهاز» وانت مسجل بالحساب الصح.');
        }
        /* unknown after bounded retries: honest, no success claim. */
        log('الربط تم بس مش قادرين نتأكد إن الجهاز ظهر متصل — النت أو السيرفر مش بيرد. ' +
          'الربط محفوظ، شغّل ملف الربط تاني لما النت يرجع عشان نتأكد.');
        return { deviceId, name, server: base, tokenPath, accountLabel,
          unverified: true, state: 'unknown' };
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
    const LABELS = { path: 'المكان', from: 'من', to: 'إلى', app: 'التطبيق', title: 'العنوان',
      command: 'الأمر', url: 'الرابط', label: 'العنصر', name: 'العنصر' };
    for (const k of ['path', 'from', 'to', 'app', 'title', 'command', 'url', 'label', 'name']) {
      if (args[k] === undefined) continue;
      const v = String(args[k]);
      /* The approver must SEE what they approve: the old
       * 200-char cut hid the tail of long commands/URLs.
       * Server detail cap is 1000 chars — show up to 850 and
       * name the truncation + hash instead of hiding it. */
      if (v.length > 850) {
        bits.push(LABELS[k] + ': ' + v.slice(0, 700) +
          ' …[+' + (v.length - 700) + ' حرف مش ظاهرين، بصمة sha256:' +
          policy.sha256(v).slice(0, 16) + ']');
      } else {
        bits.push(LABELS[k] + ': ' + v);
      }
    }
    // Element label for click/submit is fine; typed text is not.
    if ((action === 'browser.click' || action === 'browser.submit') && args.text !== undefined && !args.label && !args.name) {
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
  let sensitiveSeq = 0;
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
  /* ---- server control commands (task.pause/resume/stop) ----
   * Delivered in heartbeat / tasks/next / progress / approval
   * responses as commands:[{type,taskId,commandId,issuedAt,
   * expiresAt}]; applied to the executor for real and acked
   * by commandId on the next progress/result post. Expired,
   * duplicate or other-task commands are acked, never run. */
  let controlExecutor = null;
  const pendingAcks = [];
  const queuedCommands = [];
  function handleCommands(commands) {
    if (!Array.isArray(commands) || !commands.length) return [];
    const results = [];
    for (const cmd of commands.slice(0, 10)) {
      if (!controlExecutor) { queuedCommands.push(cmd); continue; }
      const r = controlExecutor.applyCommand(cmd);
      results.push(r);
      if (r.ack && r.commandId != null && !pendingAcks.includes(r.commandId)) {
        pendingAcks.push(r.commandId);
      }
      if (r.applied && r.state === 'paused') {
        progress('المهمة وقفت مؤقتًا بطلبك — هستنى تكملها', false, 'paused').catch(() => {});
      }
      if (r.applied && r.state === 'running' && cmd.type === 'task.resume') {
        progress('كملت المهمة من حيث وقفت').catch(() => {});
      }
    }
    return results;
  }
  function takeAcks() {
    return pendingAcks.splice(0, pendingAcks.length);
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
    const acks = takeAcks();
    if (acks.length) body.commandAcks = acks;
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
      const r = await request(opts.fetchFn, base, 'POST', taskRoute + '/progress', body, token);
      if (r.json && Array.isArray(r.json.commands)) handleCommands(r.json.commands);
      return r;
    } catch (_) { /* progress is best-effort; never breaks the task */ return null; }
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
      const acks = takeAcks();
      if (acks.length) body.commandAcks = (body.commandAcks || []).concat(acks);
      try {
        const r = await request(opts.fetchFn, base, 'POST', taskRoute + '/result', body, token);
        if (r.json && Array.isArray(r.json.commands)) handleCommands(r.json.commands);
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
   * Returns {ok, answer, approvalId, expiresAt, contentHash,
   * binding, consumed} — the executor re-verifies expiry,
   * single-use and the argument binding before dispatch.
   * `extra` = {params, binding} pins the exact action locally:
   * params travel to the server (secret-free allowlist; the
   * current server ignores them and returns no contentHash),
   * and the executor re-verifies the binding before dispatch
   * so changed content voids the approval. */
  async function relay(action, tier, detail, label, timeoutMs, onPendingAnswer, extra) {
    stats.approvals++;
    await progress('مستني موافقتك على: ' + label);
    const params = extra && extra.params ? extra.params : null;
    const binding = extra && extra.binding ? extra.binding : null;
    let approvalId = null;
    let contentHash = null;
    let expiresAt = null;
    try {
      const body = { action, tier, detail: scrub(detail, [token]).slice(0, 1000) };
      if (params) body.params = params;
      const r = await request(opts.fetchFn, base, 'POST', taskRoute + '/approval', body, token);
      if (r.json && Array.isArray(r.json.commands)) handleCommands(r.json.commands);
      if (!r.ok) { stats.rejected++; return { ok: false, rejected: true }; }
      const j = r.json || {};
      contentHash = j.contentHash || null;
      expiresAt = j.expiresAt != null ? Number(j.expiresAt) : null;
      const immediate = String(j.status || '').toLowerCase();
      if (immediate === 'approved') {
        if (j.consumed === true || (expiresAt && Date.now() > expiresAt)) {
          stats.rejected++;
          return { ok: false, rejected: true, reason: 'approval expired or already used' };
        }
        stats.approved++;
        return { ok: true, answer: j.answer || null, approvalId: j.approvalId || j.id || null,
          expiresAt, contentHash, binding, consumed: false };
      }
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
      if (controlExecutor && controlExecutor.control.state === 'stopped') {
        stats.rejected++;
        return { ok: false, rejected: true, reason: 'task stopped' };
      }
      if (controlExecutor && controlExecutor.control.state === 'paused') {
        await controlExecutor.waitWhilePaused();
        if (controlExecutor.control.state === 'stopped') {
          stats.rejected++;
          return { ok: false, rejected: true, reason: 'task stopped' };
        }
        continue;
      }
      let r;
      try {
        const qs = contentHash ? '?contentHash=' + encodeURIComponent(contentHash) : '';
        r = await request(opts.fetchFn, base, 'GET',
          '/api/device/approvals/' + encodeURIComponent(approvalId) + qs, undefined, token);
      } catch (_) { continue; }
      const j = r.json || {};
      if (Array.isArray(j.commands)) handleCommands(j.commands);
      const status = String(j.status || '').toLowerCase();
      if (status === 'pending' && j.answer && j.answer !== lastPendingAnswer &&
          typeof onPendingAnswer === 'function') {
        lastPendingAnswer = j.answer; // prepareSignIn once, never every poll
        try { await onPendingAnswer(j.answer); } catch (_) {}
      }
      if (status === 'approved' || status === 'approve' || status === 'yes') {
        /* Single-use + expiry + hash, verified locally too:
         * a consumed, expired or content-swapped approval is
         * a rejection, never a blank cheque. */
        const exp = j.expiresAt != null ? Number(j.expiresAt) : expiresAt;
        if (j.consumed === true || (exp && Date.now() > exp) ||
            (contentHash && j.contentHash && j.contentHash !== contentHash)) {
          stats.rejected++;
          await progress('الموافقة دي انتهت أو اتستخدمت قبل كده أو المحتوى اتغير، فمش هنفذ الخطوة دي.');
          return { ok: false, rejected: true, reason: 'approval expired, consumed or changed' };
        }
        stats.approved++;
        await progress('وافقت، بكمل التنفيذ');
        return { ok: true, answer: j.answer || null, approvalId,
          expiresAt: exp, contentHash: j.contentHash || contentHash,
          binding, consumed: false };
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

  /* Every gated action relays its own explicit approval —
   * shell, fs.write/copy/move/delete, browser.submit/upload,
   * consequential clicks, desktop input, outside-scope work.
   * No routine bypass, no approved-once cache, no standing
   * scope shortcut on the runner (the server floor also
   * refuses to auto-approve sensitive work). */
  async function confirm(action, preview, tier, pathInfo, binding) {
    const outside = pathInfo && Object.values(pathInfo).some((i) => i && i.zone === 'outside');
    const detail = approvalDetail(action, currentArgs, preview, token) +
      (outside
        ? '\n\nالمكان ده بره النطاق المصرح للمهمة، فمحتاج موافقتك على الخطوة دي بالذات.'
        : '');
    const params = policy.approvalParams(action, currentArgs || {});
    const r = await relay(action, tier, detail, stepLabel(action, currentArgs),
      null, null, { params, binding: binding || policy.approvalBinding(action, currentArgs || {}) });
    return r.ok ? r : false;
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
  /* Task context: folder scopes + permissions shipped by the
   * server on the claim are enforced locally by the executor. */
  if (typeof executor.setTaskContext === 'function') {
    executor.setTaskContext({
      taskId: task.id,
      deviceId: task.deviceId != null ? task.deviceId : (device && device.deviceId),
      scopes: task.scopes !== undefined ? task.scopes : undefined,
      /* Server claim carries no permissions/scopes today;
       * heartbeat is the live source (policy global). Seed from
       * the stored pairing so the first action of a task is
       * gated even before the first in-task heartbeat. */
      permissions: task.permissions !== undefined ? task.permissions
        : (device && device.permissions) || undefined,
    });
  }
  /* Previous task's pause/stop reset lives in
   * Executor.setTaskContext (it must compare task ids BEFORE
   * overwriting control.taskId — the old check here ran after
   * and could never fire). */
  controlExecutor = executor;
  activeTaskControl = { taskId: task.id, handleCommands,
    setScopes: (scopes, permissions) => {
      if (typeof executor.setTaskContext === 'function') {
        executor.setTaskContext({ scopes, permissions });
      }
    } };
  if (queuedCommands.length) handleCommands(queuedCommands.splice(0));
  if (Array.isArray(opts.initialCommands)) handleCommands(opts.initialCommands);
  if (Array.isArray(task.commands)) handleCommands(task.commands);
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
          ? await browser.locate({ selector: args.selector, text: args.text, role: args.role, name: args.name, label: args.label, placeholder: args.placeholder }) : null;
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
    /* Freeze the exact arguments being approved; sensitive
     * steps carry an idempotency key so a duplicate delivery
     * or a resumed replay never executes them twice. */
    args = Object.assign({}, args);
    if (!args.idempotencyKey && policy.isNeverAuto(action, args)) {
      args.idempotencyKey = 'step-' + (++sensitiveSeq) + '-' +
        policy.approvalBinding(action, args).slice(0, 16);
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
  /* Control poller: a long shell step posts no progress, so
   * pause/stop must still arrive. Heartbeat doubles as the
   * command channel (and renews this task's lease). */
  let commandPollInFlight = false;
  const commandTimer = (opts.commandPollMs === 0) ? null : setInterval(async () => {
    if (commandPollInFlight) return;
    commandPollInFlight = true;
    try {
      const r = await request(opts.fetchFn, base, 'POST', '/api/device/heartbeat',
        { name: deviceName(opts), platform: process.platform, capabilities: CAPABILITIES,
          activeTaskIds: [task.id] }, token);
      const j = r.json || {};
      if (j.permissions) policy.setDevicePermissions(j.permissions);
      if (j.scopes) policy.setDeviceScopes(j.scopes);
      if (Array.isArray(j.commands)) handleCommands(j.commands);
      /* Cancel signal on the in-task heartbeat too: stop for
       * real (kills shell trees) the moment the server says
       * the user cancelled this task. */
      if (Array.isArray(j.cancelledTaskIds) &&
          j.cancelledTaskIds.map(Number).includes(Number(task.id))) {
        handleCommands([{ type: 'task.stop', taskId: task.id, commandId: null }]);
      }
    } catch (_) { /* transient: next tick retries */ }
    finally { commandPollInFlight = false; }
  }, Math.max(250, opts.commandPollMs || 2500));
  if (commandTimer && commandTimer.unref) commandTimer.unref();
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
      if (outcome && !outcome.ok && outcome.reason !== 'blocked' && outcome.reason !== 'stopped' &&
          !(executor.control && executor.control.state === 'stopped')) {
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
    if (commandTimer) clearInterval(commandTimer);
    if (activeTaskControl && String(activeTaskControl.taskId) === String(task.id)) {
      activeTaskControl = null;
    }
    keepawake.release(); // idle again: sleep allowed
    executor.confirm = saved.confirm;
    executor.autoYes = saved.autoYes;
    executor.execute = saved.execute;
    executor.onChallenge = saved.onChallenge;
    executor.onSignIn = saved.onSignIn;
  }

  const stoppedByUser = (outcome && outcome.reason === 'stopped') ||
    (executor.control && executor.control.state === 'stopped');
  // Screenshot: only when browser/desktop were actually used.
  let screenshotBase64 = null;
  let shotNote = '';
  if (!stoppedByUser && (used.browser || used.desktop)) {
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
  if (stoppedByUser) {
    status = 'failed';
    summary = 'المهمة وقفت بطلبك، ومفيش خطوات جديدة اتنفذت بعد الوقف.';
  } else if (status === 'done') {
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
  if (!stoppedByUser) {
    await progress('خلصت التنفيذ، بتحقق من النتيجة قبل ما أبلغك', false, 'verifying');
  }
  const resultPosted = await postResult(status, summary, screenshotBase64);
  if (typeof executor.writeIndicator === 'function') {
    executor.writeIndicator(stoppedByUser ? 'stopped' : 'idle');
  }
  log('Task ' + task.id + ': ' + (status === 'done' ? 'done' : 'not completed') +
    ' (approvals: ' + stats.approved + ' approved, ' + stats.rejected + ' rejected)');
  return { ok: status === 'done', status, summary, approvals: stats, resultPosted, outcome, stopped: !!stoppedByUser };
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
   leases. The second one now says so in Arabic and exits cleanly.
   Recovery: a lock whose pid is dead, whose record is corrupt/
   ownerless and old, or whose heartbeat stamp is older than
   maxAgeMs (pid presumably reused by an unrelated process — a
   live runner refreshes its stamp on every heartbeat) is taken
   over. Creation is atomic ('wx') so two simultaneous starters
   cannot both win; release/touch only ever touch our own lock
   (matched by a random token, not just pid). */
const SERVE_LOCK_MAX_AGE_MS = 12 * 60 * 60 * 1000;
function serveLockIsStale(prev, maxAgeMs, nowMs) {
  if (!prev || typeof prev !== 'object') return true; // corrupt record
  const atMs = Date.parse(prev.at || '');
  const old = Number.isFinite(atMs) && (nowMs - atMs) > maxAgeMs;
  if (!prev.pid || typeof prev.pid !== 'number') return old || !Number.isFinite(atMs);
  if (prev.pid === process.pid) return true; // our own earlier lock
  let alive = false;
  try { process.kill(prev.pid, 0); alive = true; } catch (e) { alive = !!(e && e.code === 'EPERM'); }
  if (!alive) return true; // dead process
  return old; // alive but stamp long untouched: pid reuse / hung owner
}
function acquireServeLock(opts) {
  if (opts && opts.noLock) return { release() {}, touch() {} };
  const lockPath = (opts && opts.lockPath) || serveLockPath();
  const maxAgeMs = (opts && opts.lockMaxAgeMs) || SERVE_LOCK_MAX_AGE_MS;
  const token = crypto.randomBytes(12).toString('hex');
  const record = () => JSON.stringify(
    { pid: process.pid, at: new Date().toISOString(), token }) + '\n';
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch (_) { return { release() {}, touch() {} }; }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeSync(fd, record()); } finally { fs.closeSync(fd); }
      return {
        release() {
          try {
            const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (cur && cur.token === token) fs.unlinkSync(lockPath);
          } catch (_) {}
        },
        touch() {
          try {
            const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (cur && cur.token === token) {
              fs.writeFileSync(lockPath, record(), { mode: 0o600 });
            }
          } catch (_) { /* lock vanished: nothing to refresh */ }
        },
      };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return { release() {}, touch() {} };
      let prev = null;
      try { prev = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (_) { prev = null; }
      /* Corrupt file with a fresh mtime could be a starter mid-
       * write; only steal it once it is clearly old. */
      if (prev === null) {
        try {
          const age = Date.now() - fs.statSync(lockPath).mtimeMs;
          if (age < 5000) return null;
        } catch (_) { continue; } // vanished: retry creation
      } else if (!serveLockIsStale(prev, maxAgeMs, Date.now())) {
        return null; // a live runner holds it
      }
      try { fs.unlinkSync(lockPath); } catch (_) { /* raced: retry loop decides */ }
    }
  }
  return null;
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
    try {
      return await serveLoop(Object.assign({}, opts, { _lockTouch: () => lock.touch() }));
    } finally { lock.release(); }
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
  let hbUnknownLogged = false;
  let currentTaskId = null; // declared in heartbeat: ONLY this task's lease renews
  const sessionId = opts.sessionId || crypto.randomUUID();
  /* Commands for a task that is not running here (paused in
   * queue, stop before claim, expired leftovers): ack them via
   * progress so the server stops redelivering. Nothing is
   * executed for a task this runner is not running. */
  function ackIdleCommands(commands) {
    for (const cmd of (commands || []).slice(0, 10)) {
      if (!cmd || cmd.taskId == null || cmd.commandId == null) continue;
      const phase = cmd.type === 'task.pause' ? 'paused' : undefined;
      request(opts.fetchFn, base, 'POST',
        '/api/device/tasks/' + encodeURIComponent(cmd.taskId) + '/progress',
        { step: 'استلمت أمر التحكم', phase, commandAcks: [cmd.commandId] }, token)
        .catch(() => {});
    }
  }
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
      if (hb.json && hb.json.scopes) policy.setDeviceScopes(hb.json.scopes);
      if (hb.json && Array.isArray(hb.json.commands) && hb.json.commands.length) {
        if (activeTaskControl) {
          activeTaskControl.handleCommands(hb.json.commands);
        } else {
          ackIdleCommands(hb.json.commands);
        }
      }
      /* Explicit cancel signal (server 708585f): the user
       * cancelled the task this runner declared active. Apply
       * task.stop for real — executor kills active shell trees
       * and refuses new steps — instead of discovering the
       * cancel via a late 409 while a shell keeps running.
       * Only the CURRENT task is stopped; other ids are ignored
       * (nothing of theirs runs here). Idempotent: a repeated
       * heartbeat re-applies stop, which kills nothing new. */
      if (hb.json && Array.isArray(hb.json.cancelledTaskIds) &&
          currentTaskId != null && activeTaskControl &&
          hb.json.cancelledTaskIds.map(Number).includes(Number(currentTaskId))) {
        log('المهمة اتلغت بطلبك — بوقف التنفيذ وبقفل أي أمر شغال على الجهاز.');
        activeTaskControl.handleCommands([
          { type: 'task.stop', taskId: currentTaskId, commandId: null },
        ]);
      }
      if (typeof opts._lockTouch === 'function') opts._lockTouch();
      const verdict = classifyLinkStatus(hb.status);
      if (verdict === 'dead') {
        /* 401/403 token cut or 402/404/410 dead host: stop so
         * the installer self-heal can unlink + re-pair on the
         * canonical server. Restarting serve can never fix it. */
        unauthorized = true;
        log('الربط اتقطع من الحساب أو العنوان ميت (HTTP ' + hb.status +
          ') — وقفنا الاستقبال. شغّل ملف الربط تاني عشان يربط من جديد.');
      } else if (verdict === 'unknown') {
        /* Network/5xx: keep serving and keep the token; the
         * next heartbeat tick retries on its own. */
        if (!hbUnknownLogged) {
          hbUnknownLogged = true;
          log(UNKNOWN_LINK_MESSAGE + ' — هنفضل نحاول لوحدنا من غير ما نمسح الربط.');
        }
      } else if (hbUnknownLogged) {
        hbUnknownLogged = false;
        log('رجع الاتصال بريفلكس، الجهاز متصل تاني.');
      }
    } catch (_) {
      /* transient: the poll loop backs off + reconnects, and
         the next heartbeat tick retries on its own */
      if (!hbUnknownLogged) {
        hbUnknownLogged = true;
        log(UNKNOWN_LINK_MESSAGE + ' — هنفضل نحاول لوحدنا من غير ما نمسح الربط.');
      }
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
        if (classifyLinkStatus(next.status) === 'dead') { unauthorized = true; break; }
        if (!next.ok && next.status !== 204) throw new Error('tasks/next ' + serverError(next, token));
        if (failures > 0) log('رجع الاتصال بريفلكس، الجهاز متصل تاني.');
        failures = 0;
        const j = next.json || {};
        const task = j.task || (j.id !== undefined && typeof j.text === 'string' ? j : null);
        const nextCommands = Array.isArray(j.commands) ? j.commands : [];
        if (nextCommands.length && !task) ackIdleCommands(nextCommands);
        if (task && task.id !== undefined && typeof task.text === 'string') {
          /* Never execute the same task twice: a redelivery of
           * a task whose result was already confirmed posted
           * (lease expiry / reconnect) is skipped, not repeated.
           * A merely-started task is not in the ledger, so a
           * crash-resumed task still runs. */
          if (!opts.noTaskLedger && taskLedger.hasCompleted(task.id, opts)) {
            log('المهمة دي اتنفذت واتبلغت نتيجتها قبل كده — مش هنفذها تاني.');
            heartbeat();
            continue;
          }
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
              const taskResult = await executeTask(task, Object.assign({}, opts, { token, device, server: base, log,
                initialCommands: nextCommands,
                onActivity: () => { lastAct = Date.now(); } }));
              if (!opts.noTaskLedger && taskResult && taskResult.resultPosted) {
                taskLedger.markCompleted(task.id, opts);
              }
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
  pair, serve, executeTask, checkLink, doctor,
  unlink, loadDevice, saveDevice, deviceTokenPath, serverBase, request, deviceName,
  DEFAULT_SERVER, CAPABILITIES, MAX_SCREENSHOT_BASE64,
  normalizeServerUrl, classifyLinkStatus, LINK_EXIT_CODES, UNKNOWN_LINK_MESSAGE,
  _internals: { approvalDetail, stepLabel, stripEmoji, scrub, captureScreenshot, plainFailure, acquireServeLock, serveLockPath, serveLockIsStale },
};
