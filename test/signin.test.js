'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Executor } = require('../lib/agent/executor');
const remote = require('../lib/agent/remote');

function mkExec(browser, onSignIn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-signin-'));
  const ex = new Executor({ sandboxDir: dir, confirm: async () => true, onSignIn,
    auditPath: path.join(dir, 'audit.log') });
  ex.browser = browser;
  return ex;
}
function googleBrowser() {
  let signedIn = false;
  return {
    signIn() { signedIn = true; },
    async navigate() {
      if (!signedIn) {
        const e = new Error('واقفة مستنية تسجيل دخولك');
        e.code = 'SIGN_IN_REQUIRED'; e.url = 'https://accounts.google.com/signin';
        e.service = 'Google / YouTube'; throw e;
      }
      return { url: 'https://www.youtube.com/', title: 'YouTube' };
    },
    async click() { return { clicked: 'Create channel', url: 'https://accounts.google.com/signin' }; },
    async detectSignIn() {
      return signedIn
        ? { blocked: false, url: 'https://www.youtube.com/', service: 'Google / YouTube' }
        : { blocked: true, url: 'https://accounts.google.com/signin', service: 'Google / YouTube' };
    },
    async waitForSignInClear() { return signedIn; },
    async url() { return signedIn ? 'https://www.youtube.com/' : 'https://accounts.google.com/signin'; },
    async evaluate() { return 'YouTube'; },
  };
}

test('sign-in: navigate pauses, user signs in, same task resumes', async () => {
  const browser = googleBrowser(); let asked = 0; let detail = null;
  const ex = mkExec(browser, async (info) => { asked++; detail = info; browser.signIn(); return { ok: true }; });
  const r = await ex.execute('browser.navigate', { url: 'https://www.youtube.com/create_channel' });
  assert.equal(r.ok, true); assert.equal(asked, 1);
  assert.equal(detail.service, 'Google / YouTube');
  assert.equal(r.result.resumedAfterSignIn, true);
  assert.match(r.result.url, /youtube\.com/);
});

test('sign-in: click landing on Google sign-in pauses instead of failing', async () => {
  const browser = googleBrowser(); let asked = 0;
  const ex = mkExec(browser, async () => { asked++; browser.signIn(); return { ok: true }; });
  const r = await ex.execute('browser.click', { text: 'Create channel' });
  assert.equal(r.ok, true); assert.equal(asked, 1);
  assert.equal(r.result.resumedAfterSignIn, true);
});

test('sign-in: timeout and early confirm re-ask, never fail task', async () => {
  const browser = googleBrowser(); let asked = 0;
  const ex = mkExec(browser, async () => {
    asked++;
    if (asked === 1) return { ok: false, timedOut: true };
    if (asked === 2) return { ok: true }; // confirmed before actually signing in
    browser.signIn(); return { ok: true };
  });
  const r = await ex.execute('browser.waitSignIn', {});
  assert.equal(r.ok, true); assert.equal(asked, 3);
  assert.equal(r.result.signInCleared, true);
});

test('sign-in: explicit decline is plain Arabic, no forge/audit jargon', async () => {
  const browser = googleBrowser();
  const ex = mkExec(browser, async () => ({ ok: false, rejected: true }));
  const r = await ex.execute('browser.navigate', { url: 'https://www.youtube.com/create_channel' });
  assert.equal(r.ok, false);
  assert.match(r.error, /تسجيل الدخول/);
  assert.doesNotMatch(r.error, /forge|audit|SIGN_IN/i);
});

test('sign-in: detection + clear instruction wired end to end', () => {
  const cdp = fs.readFileSync(path.join(__dirname, '..', 'lib/agent/cdp.js'), 'utf8');
  const rem = fs.readFileSync(path.join(__dirname, '..', 'lib/agent/remote.js'), 'utf8');
  const loop = fs.readFileSync(path.join(__dirname, '..', 'lib/agent/loop.js'), 'utf8');
  assert.match(cdp, /accounts\\.google\\.com/);
  assert.match(cdp, /SIGN_IN_REQUIRED/);
  assert.match(rem, /browser\.signin/);
  assert.match(rem, /خلصت تسجيل الدخول، كمّل/);
  assert.match(rem, /متبعتش كلمة السر أو الرمز هنا أبداً/);
  assert.match(loop, /SIGN-IN IS A PAUSE, NEVER A FAILURE/);
  assert.doesNotMatch(remote._internals.plainFailure('sign in required'), /forge|audit/i);
});
