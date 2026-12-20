'use strict';
/**
 * cdp.js — browser control over the Chrome DevTools Protocol,
 * zero dependencies (our own WebSocket client in ws.js).
 *
 * Two ways in:
 *   attach  — the user's own Chrome, if they launched it with
 *             --remote-debugging-port=9222 (we probe 127.0.0.1:9222)
 *   launch  — the user's installed Chrome, VISIBLE, with a
 *             PERSISTENT Reflex profile (~/.reflex/browser-profile)
 *             so sites see a normal returning user with cookies,
 *             not a throwaway headless robot (that got stopped at
 *             "Verifying you are human" walls). Headless only when
 *             explicitly requested (tests/CI).
 * Nothing is downloaded and nothing is paid: if no browser is
 * found we say so plainly instead of pretending.
 *
 * Actions: navigate, click (selector or visible text, real mouse
 * events), type (refuses password/card fields — enforced here,
 * not trusted to the model), submit, page text, screenshot.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const net = require('net');
const { connectWs } = require('./ws');
const { isSensitiveField } = require('./policy');
const youtube = require('./youtube');

/**
 * Human-gate classification (login / CAPTCHA / MFA / OTP).
 * Pure and testable: takes signals collected WITHOUT reading
 * field values ({url,title,text,hasPassword,hasOtp,hasCaptcha,
 * hasEmail}) or raw {html} for tests. The agent NEVER solves,
 * bypasses or types into these — it stops and hands the page
 * to the user (waiting_user), then resumes the same task.
 */
function classifyPageGate(input) {
  const o = input || {};
  let { url = '', title = '', text = '' } = o;
  let hasPassword = !!o.hasPassword;
  let hasOtp = !!o.hasOtp;
  let hasCaptcha = !!o.hasCaptcha;
  let hasEmail = !!o.hasEmail;
  if (typeof o.html === 'string') {
    const html = o.html;
    hasPassword = hasPassword || /<input[^>]+type\s*=\s*["']?password/i.test(html);
    hasOtp = hasOtp || /autocomplete\s*=\s*["']?one-time-code/i.test(html) ||
      /<input[^>]+(?:name|id)\s*=\s*["'][^"']*(?:otp|one[-_]?time|verification[-_]?code|2fa|mfa)[^"']*["']/i.test(html);
    hasCaptcha = hasCaptcha ||
      /(?:g-recaptcha|cf-turnstile|h-captcha|px-captcha|challenges\.cloudflare\.com|recaptcha|id\s*=\s*["'][^"']*captcha)/i.test(html);
    hasEmail = hasEmail || /<input[^>]+type\s*=\s*["']?email/i.test(html) ||
      /autocomplete\s*=\s*["']?username/i.test(html);
    if (!text) text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ');
    if (!title) { const m = html.match(/<title[^>]*>([^<]*)<\/title>/i); title = m ? m[1] : ''; }
  }
  let host = ''; let pathname = '';
  try { const u = new URL(url); host = u.hostname; pathname = u.pathname; } catch (_) {}
  const hay = (title + ' ' + String(text).slice(0, 3000)).toLowerCase();
  const captchaText = /verifying you are human|verify you are human|just a moment|checking your browser|are you a robot|confirm you are human|security check|attention required|complete the security check|enable javascript and cookies|أثبت أنك لست روبوت|تأكيد إنك إنسان/.test(hay);
  const mfaText = /two[- ]factor|2-step verification|multi[- ]factor|authenticator app|verification code|one[- ]time (?:code|password)|enter the code|رمز التحقق|التحقق بخطوتين|كود التأكيد/.test(hay);
  const authHost = host === 'accounts.google.com' || host.startsWith('login.') || host.startsWith('auth.');
  const lp = pathname.toLowerCase();
  const authPath = /signin|sign-in|login|oauth|servicelogin/.test(lp);
  const signWords = /sign in|log in|تسجيل الدخول/.test(hay.slice(0, 1200));
  let kind = null;
  if (hasCaptcha || captchaText) kind = 'captcha';
  else if (hasOtp || (mfaText && (hasPassword || authHost || authPath))) kind = 'mfa';
  else if (authHost || hasPassword || (authPath && (hasEmail || signWords))) kind = 'login';
  const service = /google|youtube/.test((host + ' ' + hay.slice(0, 300)))
    ? 'Google / YouTube' : (host || 'الموقع');
  return { blocked: !!kind, kind, state: kind ? 'waiting_user' : 'ready',
    title: title || '', url: url || '', service };
}
function validateLocator(target, action) {
  const t = target || {};
  const out = {};
  for (const k of ['selector', 'text', 'role', 'name', 'label', 'placeholder']) {
    if (t[k] !== undefined && t[k] !== null && t[k] !== '') {
      if (typeof t[k] !== 'string' || t[k].length > 1000 || t[k].includes('\0')) {
        throw new Error((action || 'browser') + '.' + k + ' must be a short string');
      }
      out[k] = t[k];
    }
  }
  if (!Object.keys(out).length) {
    throw new Error((action || 'browser') + ' needs a locator (role/name, label, text or selector)');
  }
  return out;
}


function chromeCandidates() {
  const env = process.env.REFLEX_CHROME || process.env.CHROME_PATH;
  const list = env ? [env] : [];
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    list.push(
      path.join(pf, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(local, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'));
  } else if (process.platform === 'darwin') {
    list.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    list.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium', '/usr/bin/chromium-browser',
      '/snap/bin/chromium', '/opt/meta-chromium/chrome');
  }
  return list;
}
/**
 * Proxy from the environment (corporate/sandbox networks where
 * direct egress is blocked). Returns {server, username, password}
 * or null. Credentials are kept OUT of the Chrome argv (visible
 * in process lists) — they are supplied later over CDP
 * Fetch.authRequired and never logged or audited.
 */
function proxyFromEnv(env) {
  const e = env || process.env;
  const raw = e.HTTPS_PROXY || e.https_proxy || e.ALL_PROXY || e.all_proxy ||
    e.HTTP_PROXY || e.http_proxy || '';
  if (!raw) return null;
  try {
    const u = new URL(raw.includes('://') ? raw : 'http://' + raw);
    if (!u.hostname) return null;
    return {
      server: u.protocol + '//' + u.hostname + (u.port ? ':' + u.port : ''),
      username: u.username ? decodeURIComponent(u.username) : '',
      password: u.password ? decodeURIComponent(u.password) : '',
      bypass: (e.NO_PROXY || e.no_proxy || '').split(',').map((x) => x.trim()).filter(Boolean).join(';'),
    };
  } catch (_) { return null; }
}

/**
 * Some authenticated proxies reject Chrome's CONNECT because
 * Chrome never sends Proxy-Authorization preemptively (and
 * credentials must not sit in argv). Bridge it: a tiny local
 * proxy on 127.0.0.1 that adds the auth header and forwards
 * CONNECT / absolute-form HTTP to the real upstream proxy.
 * Only started when the env proxy carries credentials; closed
 * with the browser. Credentials never leave this process
 * except to the upstream proxy itself.
 */
function startAuthProxy(proxy) {
  return new Promise((resolve, reject) => {
    const upstream = new URL(proxy.server);
    const auth = 'Basic ' + Buffer.from(proxy.username + ':' + proxy.password).toString('base64');
    const sockets = new Set();
    const server = net.createServer((client) => {
      sockets.add(client);
      client.on('close', () => sockets.delete(client));
      let buf = Buffer.alloc(0);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) { if (buf.length > 65536) client.destroy(); return; }
        client.removeListener('data', onData);
        const head = buf.slice(0, idx).toString('latin1');
        const rest = buf.slice(idx + 4);
        const lines = head.split('\r\n');
        const [method, target] = lines[0].split(' ');
        const up = net.connect(Number(upstream.port) || 80, upstream.hostname, () => {
          sockets.add(up);
          up.on('close', () => sockets.delete(up));
          if (method === 'CONNECT') {
            up.write('CONNECT ' + target + ' HTTP/1.1\r\nHost: ' + target +
              '\r\nProxy-Authorization: ' + auth + '\r\n\r\n');
            let resp = Buffer.alloc(0);
            const onResp = (c2) => {
              resp = Buffer.concat([resp, c2]);
              const j = resp.indexOf('\r\n\r\n');
              if (j === -1) return;
              up.removeListener('data', onResp);
              const status = resp.slice(0, resp.indexOf('\r\n')).toString('latin1');
              if (!/ 200 /.test(status + ' ')) {
                client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
                up.destroy();
                return;
              }
              client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
              const extra = resp.slice(j + 4);
              if (extra.length) client.write(extra);
              if (rest.length) up.write(rest);
              up.pipe(client); client.pipe(up);
            };
            up.on('data', onResp);
          } else {
            lines.splice(1, 0, 'Proxy-Authorization: ' + auth);
            up.write(lines.join('\r\n') + '\r\n\r\n');
            if (rest.length) up.write(rest);
            up.pipe(client); client.pipe(up);
          }
        });
        up.on('error', () => client.destroy());
        client.on('error', () => up.destroy());
      };
      client.on('data', onData);
      client.on('error', () => {});
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ port: server.address().port, close: () => {
        for (const s2 of sockets) { try { s2.destroy(); } catch (_) {} }
        server.close();
      } });
    });
  });
}

function findChrome() {
  // Puppeteer's cache is a common place a usable Chromium lives.
  try {
    const base = path.join(os.homedir(), '.cache', 'puppeteer', 'chrome');
    for (const v of fs.readdirSync(base)) {
      const c = path.join(base, v, 'chrome-linux64', 'chrome');
      if (fs.existsSync(c)) return c;
    }
  } catch (_) { /* not installed */ }
  for (const c of chromeCandidates()) {
    try { if (c && fs.existsSync(c)) return c; } catch (_) { /* keep looking */ }
  }
  return null;
}

async function probeDebugPort(port) {
  try {
    const res = await fetch('http://127.0.0.1:' + (port || 9222) + '/json/version',
      { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const j = await res.json();
    return j.webSocketDebuggerUrl || null;
  } catch (_) { return null; }
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.on('message', (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch (_) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error('CDP ' + msg.error.message));
        else resolve(msg.result || {});
      } else if (msg.method) {
        const key = (msg.sessionId || '') + '|' + msg.method;
        for (const fn of this.listeners.get(key) || []) fn(msg.params || {});
      }
    });
  }
  send(method, params, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params: params || {} };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('CDP timeout: ' + method));
      }, 30000).unref();
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(method, sessionId, fn) {
    const key = (sessionId || '') + '|' + method;
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push(fn);
  }
  once(method, sessionId, timeoutMs) {
    return new Promise((resolve) => {
      const key = (sessionId || '') + '|' + method;
      const fn = (p) => { cleanup(); resolve(p); };
      const timer = setTimeout(() => { cleanup(); resolve(null); }, timeoutMs || 15000);
      const cleanup = () => {
        clearTimeout(timer);
        const arr = this.listeners.get(key) || [];
        this.listeners.set(key, arr.filter((f) => f !== fn));
      };
      if (!this.listeners.has(key)) this.listeners.set(key, []);
      this.listeners.get(key).push(fn);
    });
  }
}

class Browser {
  constructor(cdp, sessionId, proc, userDataDir, authProxy, keepProfile) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.proc = proc || null;
    this.userDataDir = userDataDir || null;
    this.authProxy = authProxy || null;
    this.keepProfile = !!keepProfile; // persistent profile: never delete
  }
  call(method, params) { return this.cdp.send(method, params, this.sessionId); }

  async evaluate(expression) {
    const r = await this.call('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('page error: ' + ((d.exception && d.exception.description) || d.text || 'unknown'));
    }
    return r.result ? r.result.value : undefined;
  }

  /** Collect human-gate signals WITHOUT reading any field
   * value (presence/visibility only), then classify. */
  async detectGate() {
    try {
      const signals = await this.evaluate(`(function(){
        function visible(el){ if(!el) return false; var r=el.getBoundingClientRect(); var st=getComputedStyle(el); return r.width>0 && r.height>0 && st.display!=='none' && st.visibility!=='hidden'; }
        function any(sel){ return Array.prototype.some.call(document.querySelectorAll(sel), visible); }
        return {
          url: location.href || '', title: document.title || '',
          text: document.body ? document.body.innerText.slice(0, 3000) : '',
          hasPassword: any('input[type="password"]'),
          hasOtp: any('input[autocomplete="one-time-code"],input[name*="otp" i],input[id*="otp" i],input[name*="verification" i]'),
          hasEmail: any('input[type="email"],input[autocomplete="username"],input[name="identifier"]'),
          hasCaptcha: any('#challenge-running, #cf-challenge-running, .cf-turnstile, .h-captcha, iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], .g-recaptcha, #px-captcha, [id*="captcha" i]')
        };
      })()`);
      return classifyPageGate(signals || {});
    } catch (e) {
      /* Evaluate can fail mid-redirect; fall back to URL check so a
         Google sign-in redirect is NEVER reported as not-blocked. */
      try {
        const u = await this.url();
        if (/accounts\.google\.com/i.test(u)) {
          return { blocked: true, kind: 'login', state: 'waiting_user', title: '', url: u, service: 'Google / YouTube' };
        }
      } catch (_) {}
      return { blocked: false, kind: null, state: 'ready', title: '', url: '', service: '' };
    }
  }
  async detectChallenge() {
    const g = await this.detectGate();
    return { blocked: g.kind === 'captcha', kind: g.kind, state: g.state, title: g.title, url: g.url };
  }
  async detectSignIn() {
    const g = await this.detectGate();
    return { blocked: g.kind === 'login' || g.kind === 'mfa', kind: g.kind,
      state: g.state, title: g.title, url: g.url, service: g.service };
  }

  /** Secure sign-in card handoff: bring this visible browser to
   * front and prefill ONLY the account identifier/email. The
   * password/OTP is typed by the user directly in this browser;
   * it never passes through Reflex chat or the server. */
  async prepareSignIn(email) {
    try { await this.call('Page.bringToFront'); } catch (_) {}
    const rawEmail = String(email || '').trim().slice(0, 254);
    const safeEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : '';
    return await this.evaluate(`(function(email){
      function visible(el){ if(!el) return false; var r=el.getBoundingClientRect(); var st=getComputedStyle(el); return r.width>0 && r.height>0 && st.display!=='none' && st.visibility!=='hidden'; }
      var fields = Array.prototype.slice.call(document.querySelectorAll(
        'input[type="email"],input[autocomplete="username"],input[name="identifier"],input[name="email"],input[id*="email" i]'));
      var field = fields.filter(visible)[0] || null;
      var filled = false;
      if (field && email && String(field.type || '').toLowerCase() !== 'password') {
        field.focus();
        var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
        if (setter && setter.set) setter.set.call(field, email); else field.value = email;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        filled = field.value === email;
      } else if (field) field.focus();
      return { prepared: true, emailFilled: filled, url: location.href || '' };
    })(${JSON.stringify(safeEmail)})`);
  }

  /** Poll until the user finishes sign-in in this browser. */
  async waitForSignInClear(timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 60000);
    for (;;) {
      const d = await this.detectSignIn();
      if (!d.blocked) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  /** Poll until the verification wall clears. True = page is usable. */
  async waitForChallengeClear(timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 45000);
    for (;;) {
      const d = await this.detectChallenge();
      if (!d.blocked) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  async navigate(url, opts) {
    if (typeof url !== 'string' || !/^(https?|file):\/\//i.test(url)) throw new Error('only http/https/file URLs can be navigated to');
    const o = opts || {};
    /* Anti-loop (live defect 2026-12-13): model kept navigating
       youtube.com/create_channel, which redirects to the EXISTING
       channel, and opening more tabs. Same URL again = no-op with
       the page state + exact next step, never another navigation. */
    const navKey = String(url).replace(/\/+$/, '').toLowerCase();
    const repeat = this._lastNavKey === navKey;
    this._lastNavKey = navKey;
    if (repeat && !o.force) {
      const cur = await this.url().catch(() => '');
      const txt = await this.text(3000).catch(() => '');
      const cls = youtube.classifyPage(cur, txt);
      return { url: cur, deduped: true, youtubeState: cls.state,
        note: 'Already navigated to ' + url + ' — repeating it changes nothing (loop blocked). Current page state: ' + cls.state + '. Next: ' + (cls.next || 'read browser.text and take a different next step.') };
    }
    await this.call('Page.enable');
    const loaded = this.cdp.once('Page.loadEventFired', this.sessionId, 20000);
    const r = await this.call('Page.navigate', { url });
    if (r.errorText) throw new Error('navigation failed: ' + r.errorText);
    await loaded;
    /* Human-verification wall: give it generous time to pass on
       its own (normal profile usually clears in seconds), reload
       once, wait again — only then hand back a CHALLENGE error so
       the caller can ask the user for one tap. Never fail fast. */
    if ((await this.detectChallenge()).blocked) {
      let clear = await this.waitForChallengeClear(o.challengeWaitMs || 45000);
      if (!clear) {
        try { await this.call('Page.reload', {}); } catch (_) { /* keep waiting */ }
        await new Promise((res) => setTimeout(res, 2000));
        clear = await this.waitForChallengeClear(o.challengeRetryWaitMs || 30000);
      }
      if (!clear) {
        const err = new Error('الموقع طالب تأكيد إنك إنسان ومكملش لوحده. دوس على مربع التحقق في نافذة كروم اللي فتحتها على جهازك، وبعدين وافق هنا عشان أكمل.');
        err.code = 'CHALLENGE';
        err.url = url;
        throw err;
      }
    }
    const signIn = await this.detectSignIn();
    if (signIn.blocked) {
      const err = new Error('المهمة واقفة مستنية تسجيل دخولك في نافذة كروم على جهازك. سجّل بنفسك هناك، وبعدين دوس «خلصت تسجيل الدخول، كمّل» هنا وأنا أكمل نفس المهمة من حيث وقفت.');
      err.code = 'SIGN_IN_REQUIRED';
      err.url = signIn.url || url;
      err.service = signIn.service || '';
      throw err;
    }
    const finalUrl = await this.url();
    const out = { url: finalUrl, title: await this.evaluate('document.title') };
    if (/youtube\.com/i.test(finalUrl)) {
      const cls = youtube.classifyPage(finalUrl, await this.text(3000).catch(() => ''));
      out.youtubeState = cls.state;
      if (cls.handle) out.channelHandle = cls.handle;
      out.next = cls.next;
      if (cls.state === 'existing_channel') {
        out.note = 'لقيت قناة موجودة مفتوحة — ده متوقع ومش فشل. القناة الجديدة بتتعمل من channel_switcher في نفس التاب.';
      }
    }
    return out;
  }
  url() { return this.evaluate('location.href'); }
  /** New task, same tab: forget anti-loop navigation memory so
   * a fresh task may navigate to the same page again. */
  resetNavCounts() { this._lastNavKey = null; }
  async text(maxChars) {
    const t = await this.evaluate('document.body ? document.body.innerText : ""');
    const cap = maxChars || 8000;
    return String(t || '').slice(0, cap);
  }

  /** Locate by accessible identity first (role+name, label,
   * placeholder), then visible text, then CSS selector.
   * Coordinates (clickAt) are the last resort, never first. */
  async locate(target) {
    const t = validateLocator(target, 'browser.locate');
    const expr = `(function(){
      const want = ${JSON.stringify(t)};
      function visible(el){ if(!el) return false; var r=el.getBoundingClientRect(); var st=getComputedStyle(el); return r.width>0 && r.height>0 && st.display!=='none' && st.visibility!=='hidden'; }
      function accName(el){
        return (el.getAttribute('aria-label') || el.innerText || el.value ||
          el.placeholder || el.title || '').trim();
      }
      let el = null; let via = null;
      const all = Array.prototype.slice.call(document.querySelectorAll(
        'a,button,input,select,textarea,[role],label,span,div,li,td'));
      if (want.role || want.name) {
        el = all.find(function(c){
          if (!visible(c)) return false;
          const role = c.getAttribute('role') ||
            (c.tagName === 'BUTTON' ? 'button' : c.tagName === 'A' ? 'link' : '');
          if (want.role && role !== want.role) return false;
          if (want.name && accName(c) !== want.name.trim()) return false;
          return true;
        }) || null;
        if (el) via = 'role/name';
      }
      if (!el && want.label) {
        const lab = all.find(function(c){
          return c.tagName === 'LABEL' && (c.innerText || '').trim() === want.label.trim();
        });
        if (lab) {
          el = (lab.htmlFor && document.getElementById(lab.htmlFor)) ||
            lab.querySelector('input,select,textarea') || lab;
          via = 'label';
        }
        if (!el) {
          el = all.find(function(c){ return visible(c) && accName(c) === want.label.trim(); }) || null;
          if (el) via = 'label';
        }
      }
      if (!el && want.placeholder) {
        el = document.querySelector('input[placeholder=' + JSON.stringify(want.placeholder) + '],textarea[placeholder=' + JSON.stringify(want.placeholder) + ']');
        if (el) via = 'placeholder';
      }
      if (!el && want.text) {
        const w = want.text.trim();
        el = all.find(function(c){
          return visible(c) && ((c.innerText || c.value || '').trim() === w);
        }) || null;
        if (el) via = 'text';
      }
      if (!el && want.selector) {
        el = document.querySelector(want.selector);
        if (el) via = 'selector';
      }
      if (!el) return null;
      el.scrollIntoView({block:'center'});
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width/2, y: r.top + r.height/2, via: via,
               tag: el.tagName, type: el.type || '', name: el.name || '',
               id: el.id || '', autocomplete: el.getAttribute('autocomplete') || '',
               placeholder: el.placeholder || '',
               label: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0,80) };
    })()`;
    return this.evaluate(expr);
  }

  async click(target) {
    const el = await this.locate(target);
    if (!el) throw new Error('element not found: ' + JSON.stringify(target));
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.call('Input.dispatchMouseEvent', {
        type, x: el.x, y: el.y, button: 'left', clickCount: 1,
      });
    }
    await new Promise((r) => setTimeout(r, 350));
    return { clicked: el.label || el.tag, url: await this.url() };
  }

  /** Viewport size in CSS pixels (screenshot coordinate space). */
  async viewport() {
    const v = await this.evaluate('({width: window.innerWidth, height: window.innerHeight})');
    return v && v.width ? v : null;
  }

  /**
   * Click at viewport coordinates (vision locate -> pixels).
   * Refuses to land on a password/payment field: the element
   * under the point is inspected first, same sensitive-field
   * rule as type() — vision coordinates never become a way
   * around the credential refusal.
   */
  async clickAt(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 16383 || y > 16383) {
      throw new Error('clickAt needs non-negative finite x,y');
    }
    const el = await this.evaluate(`(function(){
      const el = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)});
      if (!el) return null;
      return { tag: el.tagName, type: el.type || '', name: el.name || '',
               id: el.id || '', autocomplete: el.getAttribute('autocomplete') || '',
               placeholder: el.placeholder || '',
               label: (el.innerText || el.value || '').trim().slice(0,80) };
    })()`);
    if (!el) throw new Error('no element at (' + x + ',' + y + ')');
    if (isSensitiveField(el)) {
      throw new Error('REFUSED: that point lands on a password/payment field — Reflex never interacts with credentials or card data. Do it yourself.');
    }
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.call('Input.dispatchMouseEvent', {
        type, x, y, button: 'left', clickCount: 1,
      });
    }
    await new Promise((r) => setTimeout(r, 350));
    return { clickedAt: { x, y }, element: el.label || el.tag, url: await this.url() };
  }

  async type(target, text) {
    if (typeof text !== 'string' || text.length > 10000) {
      throw new Error('browser.type value must be a string up to 10000 chars');
    }
    const el = await this.locate(target);
    if (!el) throw new Error('element not found: ' + JSON.stringify(target));
    if (isSensitiveField(el)) {
      throw new Error('REFUSED: that field looks like a password/payment field — Reflex never types credentials or card data. Type it yourself.');
    }
    await this.click(target);
    /* Replace, never append to a prefilled value (channel name
       typed after the old name was a real failure shape). */
    for (const type of ['keyDown', 'keyUp']) {
      await this.call('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', modifiers: 2 });
    }
    await this.call('Input.insertText', { text: String(text) });
    return { typed: String(text).length + ' chars into ' + (el.name || el.id || el.tag) };
  }

  async submit(target) {
    // A submit is just a click, but policy tiers it critical;
    // the executor gates it before we ever get here. Refuse to
    // submit a login/MFA/CAPTCHA gate as if it were a form.
    const gate = await this.detectGate();
    if (gate.blocked) {
      const err = new Error('المهمة واقفة عند ' +
        (gate.kind === 'captcha' ? 'تأكيد إنك إنسان' : 'تسجيل الدخول أو رمز التحقق') +
        ' — كمّله بنفسك في نافذة كروم على جهازك، وبعدين اطلب مني أكمل نفس المهمة.');
      err.code = gate.kind === 'captcha' ? 'CHALLENGE' : 'SIGN_IN_REQUIRED';
      err.kind = gate.kind; err.url = gate.url; err.service = gate.service;
      throw err;
    }
    return this.click(target);
  }

  /** Attach a local file to a page file input (YouTube Studio
   * upload has no other route — without this the model tried
   * shell workarounds and approval loops). CDP DOM.setFileInputFiles
   * works on hidden inputs too. Path must exist; never credentials. */
  async uploadFile(file, selector) {
    const abs = path.resolve(String(file || ''));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error('upload file not found: ' + abs);
    }
    await this.call('DOM.enable');
    const doc = await this.call('DOM.getDocument', { depth: 1 });
    const sel = selector === undefined || selector === null || selector === '' ? 'input[type="file"]' : validateLocator({ selector }, 'browser.upload').selector;
    const found = await this.call('DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel });
    if (!found.nodeId) throw new Error('no file input found on page (' + sel + ') — open the upload dialog first, then retry');
    await this.call('DOM.setFileInputFiles', { files: [abs], nodeId: found.nodeId });
    await new Promise((r) => setTimeout(r, 800));
    return { uploaded: path.basename(abs), bytes: fs.statSync(abs).size, url: await this.url().catch(() => '') };
  }

  async screenshot(file, opts) {
    if (typeof file !== 'string' || !file) throw new Error('browser.screenshot needs a file path');
    if (!(opts && opts.allowGate)) {
      const gate = await this.detectGate().catch(() => null);
      if (gate && gate.blocked) {
        const err = new Error('مش هاخد لقطة وانت عند تسجيل الدخول أو رمز التحقق أو تأكيد الإنسان — خلّصه بنفسك في كروم وبعدين أكمل.');
        err.code = 'WAITING_USER'; err.kind = gate.kind;
        throw err;
      }
    }
    const live = opts && opts.live;
    const r = await this.call('Page.captureScreenshot',
      live ? { format: 'jpeg', quality: 55 } : { format: 'png' });
    const buf = Buffer.from(r.data, 'base64');
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, buf);
    const vp = await this.viewport().catch(() => null);
    return { path: path.resolve(file), bytes: buf.length, width: vp ? vp.width : null, height: vp ? vp.height : null };
  }

  async close() {
    try { this.cdp.ws.close(); } catch (_) { /* gone */ }
    if (this.authProxy) { try { this.authProxy.close(); } catch (_) { /* gone */ } }
    if (this.proc) {
      try { this.proc.kill(); } catch (_) { /* gone */ }
    }
    if (this.userDataDir && !this.keepProfile) {
      try { fs.rmSync(this.userDataDir, { recursive: true, force: true }); } catch (_) { /* temp */ }
    }
  }
}

async function attachTo(wsUrl, proc, userDataDir, authProxy, keepProfile) {
  const ws = await connectWs(wsUrl);
  const cdp = new Cdp(ws);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const browser = new Browser(cdp, sessionId, proc, userDataDir, authProxy, keepProfile);
  await browser.call('Page.enable');
  await browser.call('Runtime.enable');
  return browser;
}

/**
 * Open a browser: prefer the user's Chrome on the debug port,
 * else launch their installed Chrome VISIBLE with the persistent
 * Reflex profile. opts: {headless=false (explicit true only for
 * tests/CI), port=9222, attachOnly=false, profileDir,
 * ephemeralProfile=false}
 */
async function openBrowser(opts) {
  const o = opts || {};
  const existing = await probeDebugPort(o.port);
  if (existing) return attachTo(existing, null, null);
  if (o.attachOnly) {
    throw new Error('no Chrome with remote debugging on port ' + (o.port || 9222) +
      ' — start Chrome with --remote-debugging-port=9222, or allow launching a headless browser');
  }
  const chrome = findChrome();
  if (!chrome) {
    throw new Error('no Chrome/Chromium found on this machine (set REFLEX_CHROME to its path). Nothing was downloaded.');
  }
  /* No display (CI/sandbox): headed Chrome cannot start, so fall
     back to headless there. A real user machine always has one. */
  const noDisplay = process.platform === 'linux' &&
    !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  const headless = o.headless === true || (o.headless !== false && noDisplay);
  const persistent = !o.ephemeralProfile && !headless;
  const userDataDir = persistent
    ? (o.profileDir || process.env.REFLEX_BROWSER_PROFILE ||
       path.join(os.homedir(), '.reflex', 'browser-profile'))
    : fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-agent-chrome-'));
  if (persistent) fs.mkdirSync(userDataDir, { recursive: true });
  const args = [
    '--remote-debugging-port=0',
    '--user-data-dir=' + userDataDir,
    '--no-first-run', '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    /* Small window only (Youssef 2026-12-12): device control must
       never take over the screen / pull him out of what he's in. */
    '--window-size=680,760',
    '--window-position=24,24',
  ];
  if (headless) args.push('--headless=new', '--disable-gpu');
  /* Root/container (CI, sandbox): Chrome refuses to start at all
     without --no-sandbox (live YouTube test 2026-12-13 died here
     before sign-in). Normal user machines keep the sandbox. */
  const isRoot = process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0;
  if (process.env.REFLEX_CHROME_NO_SANDBOX === '1' || isRoot) args.push('--no-sandbox', '--disable-dev-shm-usage');
  const proxy = proxyFromEnv();
  let authProxy = null;
  if (proxy && proxy.username) {
    authProxy = await startAuthProxy(proxy);
    args.push('--proxy-server=http://127.0.0.1:' + authProxy.port);
  } else if (proxy) {
    args.push('--proxy-server=' + proxy.server);
  }
  if (proxy && proxy.bypass) args.push('--proxy-bypass-list=' + proxy.bypass);
  // Explicit opt-in only (e.g. a TLS-intercepting corporate/sandbox
  // proxy whose CA Chrome does not trust). Never on by default.
  if (process.env.REFLEX_CHROME_IGNORE_CERT_ERRORS === '1') {
    args.push('--ignore-certificate-errors');
  }
  args.push('about:blank');
  const proc = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let wsUrl;
  try {
  wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Chrome did not start in time')), 20000);
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('Chrome exited early (code ' + code + '): ' + buf.slice(-300)));
    });
  });
  } catch (e) {
    if (authProxy) { try { authProxy.close(); } catch (_) {} }
    try { proc.kill(); } catch (_) {}
    throw e;
  }
  return attachTo(wsUrl, proc, userDataDir, authProxy, persistent);
}

module.exports = { openBrowser, findChrome, probeDebugPort, chromeCandidates, proxyFromEnv, startAuthProxy, Browser, classifyPageGate, validateLocator };
