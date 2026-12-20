'use strict';
/**
 * device.js — browser device-code login (the front door).
 *
 *   POST /api/forge/device/start  -> { userCode, deviceSecret,
 *                                      expiresAt, pollIntervalMs }
 *   POST /api/forge/device/poll   -> { status: pending|approved|
 *                                      denied|expired|consumed|
 *                                      key_limit, apiKey? }
 *
 * `forge login` runs this: it prints the approval URL + code,
 * opens the user's browser at /forge?code=…, and polls until
 * the user approves while signed in (web or Android app). The
 * poll that reports `approved` carries the freshly minted rfx_
 * key — the key is never pasted, never printed, never logged.
 * `forge pair` (manual paste) remains the fallback.
 */
const { spawn } = require('child_process');
const { DEFAULT_BASE } = require('./api');

const REQUEST_TIMEOUT_MS = 30000;

/* ---- link-check contract (mirrors server/src/deviceagent.js
 * classifyLinkStatus / normalizeServerUrl; installers mirror it
 * too). Canonical server is the root domain only: the www host
 * and every *.vercel.app host are dead ends that used to read
 * «غير متصل» forever, so any saved address on them normalizes
 * to the canonical root. Any other address (local dev) is kept.
 * Heartbeat verdicts:
 *   2xx                       -> 'linked'  (exit 0)
 *   no stored token           -> 'no_token' (exit 2)
 *   401/403 (token cut) or
 *   402/404/410 (dead host)   -> 'dead'    (exit 3: unlink+re-pair)
 *   timeout/network/5xx/other -> 'unknown' (exit 4: honest
 *                                «مش متأكد», bounded retry,
 *                                NEVER reported as linked,
 *                                never unlink) */
const CANONICAL_SERVER = 'https://reflexai.online';
const LINK_EXIT_CODES = { linked: 0, no_token: 2, dead: 3, unknown: 4 };
function normalizeServerUrl(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '');
  if (!raw) return CANONICAL_SERVER;
  let host = '';
  try { host = new URL(raw).hostname.toLowerCase(); } catch (_) { return CANONICAL_SERVER; }
  if (host === 'reflexai.online' || host === 'www.reflexai.online' ||
      host.endsWith('.vercel.app')) {
    return CANONICAL_SERVER;
  }
  return raw;
}
function classifyLinkStatus(status) {
  if (status == null) return 'unknown'; // timeout / network error
  const code = Number(status);
  if (code >= 200 && code < 300) return 'linked';
  if (code === 401 || code === 403 || code === 402 ||
      code === 404 || code === 410) return 'dead';
  return 'unknown';
}

async function postJson(base, route, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(base + route, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('The Reflex API did not answer in time — please retry');
    throw new Error('Could not reach the Reflex API: ' + (e && e.message ? e.message : e));
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try { json = await res.json(); } catch (_) { /* non-JSON error page */ }
  return { status: res.status, json };
}

/** Best-effort browser open; any failure is silent (the URL is
 * always printed too). The approval URL carries no secret —
 * only the short user code, which is useless without a signed-
 * in Reflex session approving it. */
function openBrowser(url) {
  /* Only http(s) URLs, ever: a server-supplied authorizeUrl
   * must not become a file:// or protocol-handler launch. */
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    url = u.toString();
  } catch (_) { return false; }
  try {
    let child;
    if (process.platform === 'win32') {
      /* rundll32 FileProtocolHandler takes the URL as ONE argv
       * entry — no cmd shell, so an '&' in the URL can never
       * become a second command (the old `cmd /c start` could). */
      child = spawn('rundll32', ['url.dll,FileProtocolHandler', url],
        { detached: true, stdio: 'ignore' });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {});
    child.unref();
    return true;
  } catch (_) { /* printing the URL is the fallback */ return false; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run the full login. Resolves { apiKey, keyPrefix } on
 * approval; throws an Error with a user-actionable message for
 * denial, expiry, key-limit and transport failures. Transient
 * poll failures are tolerated until the code expires.
 */
async function deviceLogin({ apiBase, open = true, log = () => {}, sleepFn = sleep, postJsonFn = postJson, openBrowserFn = openBrowser } = {}) {
  const base = normalizeServerUrl(apiBase || DEFAULT_BASE);
  const start = await postJsonFn(base, '/api/forge/device/start', {});
  if (start.status !== 201 || !start.json || !start.json.deviceSecret) {
    const msg = (start.json && start.json.error) || ('HTTP ' + start.status);
    throw new Error('Could not start the login: ' + msg);
  }
  const { userCode, deviceSecret, expiresAt } = start.json;
  const approveUrl = base + '/forge?code=' + encodeURIComponent(userCode);
  log('To sign in, open this page and approve the code:');
  log('  ' + approveUrl);
  log('  code: ' + userCode);
  log('You can also approve it in the Reflex Android app: حسابي → Reflex Forge → ربط جهاز جديد.');
  if (open) {
    log('Opening your browser…');
    try { openBrowserFn(approveUrl); } catch (_) { /* URL already printed */ }
  }
  const interval = Math.max(500, start.json.pollIntervalMs || 2500);
  while (Date.now() < expiresAt) {
    await sleepFn(interval);
    let p;
    try {
      p = await postJsonFn(base, '/api/forge/device/poll', { deviceSecret });
    } catch (_) {
      continue; // transient transport failure — keep waiting
    }
    if (p.status === 404) throw new Error('This login request is no longer valid — run `forge login` again.');
    if (!p.json) continue;
    switch (p.json.status) {
      case 'pending': continue;
      case 'approved': return { apiKey: p.json.apiKey, keyPrefix: p.json.keyPrefix };
      case 'denied': throw new Error('The login was denied in the browser/app. Run `forge login` to try again.');
      case 'key_limit': throw new Error('You already hold 10 active API keys — revoke one in Reflex (حسابي → مفاتيح الـAPI), then run `forge login` again.');
      case 'expired':
      case 'consumed':
      case 'invalid':
        throw new Error('The login request expired — run `forge login` again.');
      default: continue;
    }
  }
  throw new Error('Timed out waiting for approval — run `forge login` again.');
}

module.exports = {
  deviceLogin, openBrowser, postJson,
  CANONICAL_SERVER, LINK_EXIT_CODES, normalizeServerUrl, classifyLinkStatus,
};
