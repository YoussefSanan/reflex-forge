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
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {});
    child.unref();
  } catch (_) { /* printing the URL is the fallback */ }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run the full login. Resolves { apiKey, keyPrefix } on
 * approval; throws an Error with a user-actionable message for
 * denial, expiry, key-limit and transport failures. Transient
 * poll failures are tolerated until the code expires.
 */
async function deviceLogin({ apiBase, open = true, log = () => {}, sleepFn = sleep, postJsonFn = postJson, openBrowserFn = openBrowser } = {}) {
  const base = String(apiBase || DEFAULT_BASE).replace(/\/+$/, '');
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

module.exports = { deviceLogin, openBrowser, postJson };
