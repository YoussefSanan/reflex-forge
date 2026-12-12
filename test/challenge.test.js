'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Executor } = require('../lib/agent/executor');
const remote = require('../lib/agent/remote');
const fs = require('fs'); const os = require('os'); const path = require('path');

function fakeBrowser(states) {
  // states: queue of detectChallenge results via navigate behaviour
  let i = 0;
  return {
    async navigate() {
      const st = states[Math.min(i++, states.length - 1)];
      if (st === 'challenge') { const e = new Error('الموقع طالب تأكيد'); e.code = 'CHALLENGE'; throw e; }
      return { url: 'https://claude.ai/', title: 'Claude' };
    },
    async waitForChallengeClear() { return states[Math.min(i, states.length - 1)] === 'clear'; },
    async url() { return 'https://claude.ai/'; },
    async evaluate() { return 'Claude'; },
  };
}
function mkExec(browser, onChallenge) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-ch-'));
  const ex = new Executor({ sandboxDir: dir, confirm: async () => true, onChallenge,
    auditPath: path.join(dir, 'audit.log') });
  ex.browser = browser;
  return ex;
}

test('challenge: user tap then continue succeeds', async () => {
  let asked = 0;
  const ex = mkExec(fakeBrowser(['challenge', 'clear']), async () => { asked++; return true; });
  const r = await ex.execute('browser.navigate', { url: 'https://claude.ai' });
  assert.equal(r.ok, true); assert.equal(asked, 1);
  assert.equal(r.result.challengeCleared, true);
});
test('challenge: no tap -> plain Arabic next step, no jargon', async () => {
  const ex = mkExec(fakeBrowser(['challenge']), async () => false);
  const r = await ex.execute('browser.navigate', { url: 'https://claude.ai' });
  assert.equal(r.ok, false);
  assert.match(r.error, /دوس على مربع التحقق/);
  assert.doesNotMatch(r.error, /forge|audit|CHALLENGE/i);
});
test('challenge: tap but still blocked -> honest plain failure', async () => {
  const ex = mkExec(fakeBrowser(['challenge', 'challenge']), async () => true);
  const r = await ex.execute('browser.navigate', { url: 'https://claude.ai' });
  assert.equal(r.ok, false); assert.match(r.error, /لسه الموقع طالب تأكيد/);
});
test('plainFailure: zero internal jargon', () => {
  const f = remote._internals.plainFailure;
  assert.doesNotMatch(f(''), /forge|audit/i);
  assert.doesNotMatch(f('CDP timeout: Page.navigate'), /CDP|forge|audit/i);
  assert.match(f(''), /جرّب تطلبها تاني/);
  assert.doesNotMatch(f('المهمة مكملتش — بص على سجل التدقيق على الجهاز (reflex agent audit).'), /audit|سجل التدقيق/i);
});
test('cdp: headed persistent profile, automation flag removed', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'cdp.js'), 'utf8');
  assert.match(src, /browser-profile/);
  assert.match(src, /disable-blink-features=AutomationControlled/);
  assert.match(src, /noDisplay/);
  assert.match(src, /waitForChallengeClear/);
});
