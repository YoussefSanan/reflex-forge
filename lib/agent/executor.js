'use strict';
/**
 * executor.js — the one door every desktop action goes through.
 *
 *   classify tier -> kill-switch check -> approval -> execute -> audit
 *
 * Approval rules (enforced here, never trusted to the model):
 *   read     auto
 *   write    confirm() must say yes (auto mode / --yes counts)
 *   critical confirm() must say yes EVERY time; auto mode and
 *            --yes do NOT cover it, and with no confirmer it is
 *            denied. Delete moves to a trash folder, never rm.
 * Paths outside the sandbox + grants need approval even for
 * reads, and a write grant of "read" never allows writing.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const policy = require('./policy');
const { createAudit } = require('./audit');
const { openBrowser } = require('./cdp');
const { DesktopController, isDesktopAction, validateDesktopAction } = require('./desktop');
const { resolveApp } = require('./appmap');
const inspect = require('./inspect');

// Same destructive denylist as the coding ops — blocked in every mode.
let isDeniedCommand = () => false;
let spawnTimed = null;
try { const ops = require('../ops'); isDeniedCommand = ops.isDeniedCommand || isDeniedCommand; spawnTimed = ops.spawnTimed || null; } catch (_) { /* older ops */ }

const SHELL_TIMEOUT_MS = 120000;
const OUTPUT_CAP = 8000;

function scrubEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL)/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}

function openTarget(kind, target, platform) {
  const plat = platform || process.platform;
  if (kind === 'url') {
    if (!/^(https?|mailto):/i.test(target)) {
      throw new Error('only http/https/mailto URLs can be opened');
    }
  } else if (!/^[\w .@+\-():؀-ۿ]+$/u.test(target)) {
    throw new Error('app name contains characters that are not allowed');
  }
  // execFile with an argv array — no shell, so no injection.
  if (plat === 'win32') {
    return kind === 'url'
      ? { cmd: 'rundll32', args: ['url.dll,FileProtocolHandler', target] }
      : { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', 'start', '', target] };
  }
  if (plat === 'darwin') {
    return kind === 'url' ? { cmd: 'open', args: [target] } : { cmd: 'open', args: ['-a', target] };
  }
  return { cmd: 'xdg-open', args: [target] };
}

function screenshotCommand(file, platform) {
  const plat = platform || process.platform;
  if (plat === 'darwin') return { cmd: 'screencapture', args: ['-x', file] };
  if (plat === 'win32') {
    const ps = 'Add-Type -AssemblyName System.Windows.Forms,System.Drawing;' +
      '$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;' +
      '$bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height;' +
      '$g=[System.Drawing.Graphics]::FromImage($bmp);' +
      '$g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size);' +
      '$bmp.Save(' + JSON.stringify(file) + ')';
    return { cmd: 'powershell', args: ['-NoProfile', '-Command', ps] };
  }
  return null; // linux: probe tools at runtime
}
const LINUX_SHOT_TOOLS = [
  ['gnome-screenshot', (f) => ['-f', f]],
  ['grim', (f) => [f]],
  ['scrot', (f) => ['-o', f]],
  ['import', (f) => ['-window', 'root', f]],
];

function runFile(cmd, args, opts) {
  opts = opts || {};
  /* spawnTimed kills the whole tree on timeout: execFile's
   * timeout killed only cmd.exe/sh and left grandchildren
   * (servers, installers) running against the next step. */
  if (spawnTimed) {
    return spawnTimed(cmd, args, {
      cwd: opts.cwd, env: scrubEnv(),
      timeoutMs: opts.timeout || SHELL_TIMEOUT_MS,
    }).then((r) => ({ code: r.code, out: r.out, timedOut: !!r.timedOut,
      err: r.timedOut ? new Error('timed out') : null }));
  }
  return new Promise((resolve) => {
    execFile(cmd, args, Object.assign({ timeout: SHELL_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, env: scrubEnv() }, opts),
      (err, stdout, stderr) => {
        let out = String(stdout || '') + String(stderr || '');
        if (out.length > OUTPUT_CAP) out = out.slice(0, OUTPUT_CAP) + '\n[output truncated]';
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out, err });
      });
  });
}

class Executor {
  /**
   * opts: {sandboxDir, confirm(action, preview, tier)->bool,
   *        autoYes (covers write tier only), audit, grants,
   *        browserOpts, dryOpen (tests: don't really open apps)}
   */
  constructor(opts) {
    this.sandboxDir = path.resolve(opts.sandboxDir || process.cwd());
    this.confirm = opts.confirm || null;
    this.autoYes = !!opts.autoYes;
    this.audit = opts.audit || createAudit(opts.auditPath);
    this.grants = opts.grants || null; // null = load from disk each time
    this.browserOpts = opts.browserOpts || {};
    this.dryOpen = !!opts.dryOpen;
    this.desktop = opts.desktop || null; // lazy DesktopController
    this.desktopOpts = opts.desktopOpts || {};
    this.browser = null;
    this.onChallenge = opts.onChallenge || null; // async (url)->bool user tapped
    this.onSignIn = opts.onSignIn || null;
    this.permissions = opts.permissions || null; // owner per-device permissions // async ({url,service})->{ok,timedOut,rejected}
  }

  tierFor(action, args) {
    if (action === 'shell.run') return policy.classifyShell(args.command || '');
    // Money / send-as-user / irreversible clicks are critical
    // even when carried by a routine click op.
    if (policy.isConsequential(action, args)) return 'critical';
    return policy.ACTION_TIERS[action] || 'critical';
  }

  preview(action, args, tier) {
    const bits = [action + ' [' + tier + ']'];
    for (const k of ['path', 'from', 'to', 'command', 'url', 'app', 'selector', 'text', 'x', 'y', 'button', 'clicks', 'fromX', 'fromY', 'toX', 'toY', 'dx', 'dy', 'keys', 'title', 'id', 'width', 'height']) {
      if (args[k] !== undefined) bits.push(k + ': ' + String(args[k]).slice(0, 200));
    }
    if (args.content !== undefined) bits.push('content: ' + String(args.content).length + ' chars');
    return bits.join('\n  ');
  }

  /** Gate one action. Returns {allowed, approval, reason, tier, paths} */
  async gate(action, args) {
    const tier = this.tierFor(action, args);
    if (!policy.permissionAllows(action, this.permissions)) {
      return { allowed: false, approval: 'blocked', tier,
        reason: 'الصلاحية دي مقفولة من إعدادات الجهاز في ريفلكس' };
    }
    if (policy.isKilled()) {
      return { allowed: false, approval: 'blocked', tier, reason: 'kill switch is ON (forge agent on to re-enable)' };
    }
    // Path zones can raise the tier: outside = always ask.
    let needsAsk = tier !== 'read';
    const pathInfo = {};
    for (const key of ['path', 'from', 'to', 'cwd']) {
      if (typeof args[key] === 'string' && args[key]) {
        const info = policy.classifyPath(args[key], this.sandboxDir, this.grants || undefined);
        pathInfo[key] = info;
        const writing = tier !== 'read' && (key === 'path' || key === 'to');
        if (info.zone === 'outside') needsAsk = true;
        if (writing && info.zone === 'granted' && info.access === 'read') {
          return { allowed: false, approval: 'blocked', tier, pathInfo,
            reason: 'grant for ' + info.abs + ' is read-only — run: forge agent grant "' + info.abs + '" --write' };
        }
      }
    }
    if (!needsAsk) return { allowed: true, approval: 'auto', tier, pathInfo };
    if (tier === 'write' && this.autoYes && !Object.values(pathInfo).some((i) => i.zone === 'outside')) {
      return { allowed: true, approval: 'approved', tier, pathInfo };
    }
    if (typeof this.confirm !== 'function') {
      return { allowed: false, approval: 'denied', tier, pathInfo,
        reason: tier + ' action needs approval and no approver is attached' };
    }
    const ok = await this.confirm(action, this.preview(action, args, tier), tier, pathInfo);
    return ok
      ? { allowed: true, approval: 'approved', tier, pathInfo }
      : { allowed: false, approval: 'denied', tier, pathInfo, reason: 'denied by user' };
  }

  async execute(action, args) {
    args = args || {};
    // Typed text never lands in the audit log verbatim.
    let auditArgs = args;
    if (action === 'browser.type') {
      auditArgs = Object.assign({}, args, { value: '[typed ' + String(args.value || '').length + ' chars]' });
    } else if (action === 'desktop.key.type') {
      const n = String(args.text !== undefined ? args.text : (args.value || '')).length;
      auditArgs = Object.assign({}, args, { text: '[typed ' + n + ' chars]' });
      delete auditArgs.value;
    }
    // Desktop input: validate arguments and refuse password/
    // payment typing BEFORE any approval prompt — a malformed or
    // forbidden action must never reach the confirmer. The kill
    // switch still wins first (gate below reports it).
    if (isDesktopAction(action) && !policy.isKilled()) {
      try {
        args = validateDesktopAction(action, args);
        if (action === 'desktop.key.type') await this.ensureDesktop().assertTypeAllowed(args);
      } catch (e) {
        const tier = this.tierFor(action, args);
        this.audit.record({ action, tier, approval: 'blocked', args: auditArgs, result: 'BLOCKED: ' + e.message });
        return { ok: false, blocked: true, tier, reason: e.message };
      }
    }
    const gate = await this.gate(action, args);
    if (!gate.allowed) {
      this.audit.record({ action, tier: gate.tier, approval: gate.approval, args: auditArgs, result: 'BLOCKED: ' + gate.reason });
      return { ok: false, blocked: true, tier: gate.tier, reason: gate.reason };
    }
    try {
      const result = await this.dispatch(action, args, gate.pathInfo || {});
      this.audit.record({ action, tier: gate.tier, approval: gate.approval, args: auditArgs, result: summarize(result) });
      return { ok: true, tier: gate.tier, approval: gate.approval, result };
    } catch (e) {
      /* Dead browser (user closed Chrome / CDP socket died):
         drop the cached handle so the NEXT action relaunches
         instead of failing every step on a corpse. */
      if (action.startsWith('browser.') && /cdp|websocket|socket|closed|econnreset|epipe|target closed|session closed/i.test(String(e && e.message || ''))) {
        const dead = this.browser; this.browser = null;
        if (dead && typeof dead.close === 'function') { try { await dead.close(); } catch (_) {} }
      }
      this.audit.record({ action, tier: gate.tier, approval: gate.approval, args: auditArgs, result: 'ERROR: ' + e.message });
      return { ok: false, tier: gate.tier, error: e.message };
    }
  }

  abs(pathInfo, key, args) {
    return (pathInfo[key] && pathInfo[key].abs) ||
      policy.classifyPath(args[key], this.sandboxDir, this.grants || undefined).abs;
  }

  async ensureBrowser() {
    if (!this.browser) this.browser = await openBrowser(this.browserOpts);
    return this.browser;
  }
  ensureDesktop() {
    if (!this.desktop) this.desktop = new DesktopController(this.desktopOpts);
    return this.desktop;
  }
  async closeBrowser() {
    if (this.browser) { await this.browser.close(); this.browser = null; }
  }

  /** Pause ON the sign-in page until the user signs in himself in
   * the visible device browser and confirms in Reflex, then
   * resume the SAME task. Timeout re-asks (never fails the task);
   * only an explicit user rejection ends the pause. */
  async waitForUserSignIn(browser, info) {
    const detail = info || {};
    if (typeof browser.detectSignIn === 'function') {
      const d = await browser.detectSignIn().catch(() => null);
      if (d && !d.blocked) return { signedIn: true, already: true, url: d.url || '' };
      if (d) { detail.url = detail.url || d.url; detail.service = detail.service || d.service; }
    }
    if (typeof this.onSignIn !== 'function') {
      throw new Error('المهمة واقفة عند تسجيل الدخول. سجّل بنفسك في نافذة كروم على جهازك، وبعدين اطلب مني أكمل نفس المهمة.');
    }
    for (let attempt = 0; attempt < 12; attempt++) {
      const r = await this.onSignIn(detail);
      const verdict = (r && typeof r === 'object') ? r : { ok: !!r };
      if (verdict.rejected) {
        const err = new Error('وقفت المهمة عند تسجيل الدخول لأنك اخترت ما تكملش دلوقتي. لما تسجّل دخولك في كروم على جهازك، اطلب مني أكمل وهنبدأ من نفس النقطة.');
        err.code = 'SIGN_IN_DECLINED';
        throw err;
      }
      if (verdict.ok) {
        const clear = typeof browser.waitForSignInClear === 'function'
          ? await browser.waitForSignInClear(60000) : true;
        if (clear) {
          return { signedIn: true, signInCleared: true,
            url: typeof browser.url === 'function' ? await browser.url().catch(() => detail.url || '') : (detail.url || ''),
            title: typeof browser.evaluate === 'function' ? await browser.evaluate('document.title').catch(() => '') : '' };
        }
        detail.stillWaiting = true; // approved early: ask again, do not fail
        continue;
      }
      // Timeout / no answer yet: keep the same task paused and ask again.
    }
    throw new Error('المهمة لسه واقفة عند تسجيل الدخول ومكملتش. سجّل بنفسك في كروم على جهازك وبعدين دوس «خلصت تسجيل الدخول، كمّل».');
  }

  /** Run one browser action; if it lands on sign-in (or a password
   * field refuses), pause for the user and resume instead of
   * returning a task-killing failure. */
  async browserAction(browser, fn) {
    let result;
    try {
      result = await fn();
    } catch (e) {
      if (e && e.code === 'SIGN_IN_REQUIRED') {
        const resumed = await this.waitForUserSignIn(browser, { url: e.url, service: e.service });
        return Object.assign({}, resumed, { resumedAfterSignIn: true });
      }
      if (e && /password\/payment field/i.test(e.message || '')) {
        const d = typeof browser.detectSignIn === 'function'
          ? await browser.detectSignIn().catch(() => null) : null;
        if (d && d.blocked) {
          const resumed = await this.waitForUserSignIn(browser, d);
          return Object.assign({}, resumed, { resumedAfterSignIn: true,
            note: 'المستخدم سجّل دخوله بنفسه؛ كمّل نفس المهمة من الصفحة الحالية.' });
        }
      }
      throw e;
    }
    if (browser && typeof browser.detectSignIn === 'function') {
      const d = await browser.detectSignIn().catch(() => null);
      if (d && d.blocked) {
        const resumed = await this.waitForUserSignIn(browser, d);
        const base = (result && typeof result === 'object') ? result : { value: result };
        return Object.assign({}, base, resumed, { resumedAfterSignIn: true });
      }
    }
    return result;
  }

  async dispatch(action, args, pathInfo) {
    switch (action) {
      case 'fs.list': {
        const dir = this.abs(pathInfo, 'path', args);
        return fs.readdirSync(dir, { withFileTypes: true })
          .map((e) => ({ name: e.name, dir: e.isDirectory() }));
      }
      case 'fs.stat': {
        const st = fs.statSync(this.abs(pathInfo, 'path', args));
        return { size: st.size, dir: st.isDirectory(), modified: st.mtime.toISOString() };
      }
      case 'fs.read': {
        const file = this.abs(pathInfo, 'path', args);
        const buf = fs.readFileSync(file);
        if (buf.includes(0)) return { binary: true, bytes: buf.length };
        return { text: buf.toString('utf8').slice(0, 20000), bytes: buf.length };
      }
      case 'inspect.file':
        return inspect.inspectFile(this.abs(pathInfo, 'path', args));
      case 'inspect.dir':
        return inspect.inspectDir(this.abs(pathInfo, 'path', args), args.depth);
      case 'fs.search':
        return inspect.searchFiles(this.abs(pathInfo, 'path', args), args.query, { max: args.max });
      case 'net.fetch':
        return inspect.fetchInspect(args.url);
      case 'fs.write': {
        const file = this.abs(pathInfo, 'path', args);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const existed = fs.existsSync(file);
        fs.writeFileSync(file, String(args.content == null ? '' : args.content), 'utf8');
        return { path: file, created: !existed, bytes: Buffer.byteLength(String(args.content || '')) };
      }
      case 'fs.mkdir': {
        const dir = this.abs(pathInfo, 'path', args);
        fs.mkdirSync(dir, { recursive: true });
        return { path: dir };
      }
      case 'fs.copy': {
        const from = this.abs(pathInfo, 'from', args);
        const to = this.abs(pathInfo, 'to', args);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.cpSync(from, to, { recursive: true });
        return { from, to };
      }
      case 'fs.move': {
        const from = this.abs(pathInfo, 'from', args);
        const to = this.abs(pathInfo, 'to', args);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(from, to);
        return { from, to };
      }
      case 'fs.delete': {
        // Never rm: move into a dated trash folder, recoverable.
        const file = this.abs(pathInfo, 'path', args);
        const trashDir = path.join(policy.agentConfigDir(), 'trash',
          new Date().toISOString().replace(/[:.]/g, '-'));
        fs.mkdirSync(trashDir, { recursive: true });
        const dest = path.join(trashDir, path.basename(file));
        fs.renameSync(file, dest);
        return { trashed: file, trashPath: dest };
      }
      case 'shell.run': {
        if (isDeniedCommand(args.command)) {
          throw new Error('command blocked by the Reflex safety denylist');
        }
        const cwd = args.cwd ? this.abs(pathInfo, 'cwd', args) : this.sandboxDir;
        const shell = process.platform === 'win32'
          ? { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', args.command] }
          : { cmd: '/bin/sh', args: ['-c', args.command] };
        const r = await runFile(shell.cmd, shell.args,
          { cwd, timeout: Math.min(Math.max(Number(args.timeoutMs) || SHELL_TIMEOUT_MS, 1000), 1800000) });
        return { code: r.code, out: r.out, cwd, timedOut: !!r.timedOut,
          ...(r.timedOut ? { note: 'الأمر خد وقت أطول من اللازم واتقفل هو وكل اللي شغّله — قسّمه أو زوّد المهلة، ومتعيدش نفس الأمر زي ما هو.' } : {}) };
      }
      case 'open.url':
      case 'open.app': {
        /* YouTube in the controlled tab, never a new OS tab
           (2026-12-13: open.url spawned YouTube tab after tab). */
        if (action === 'open.url' && /youtube\.com/i.test(String(args.url || ''))) {
          const browser = await this.ensureBrowser();
          const r = await this.browserAction(browser, () => browser.navigate(String(args.url)));
          return { ...r, rerouted: 'open.url -> browser.navigate (same tab, no new tabs)' };
        }
        const kind = action === 'open.url' ? 'url' : 'app';
        // App names users say («الآلة», Calculator) are not
        // executables — map first, then VERIFY the process is
        // really running before claiming success (2026-12-12:
        // `start Calculator` failed, success was claimed anyway).
        const resolved = kind === 'app' ? resolveApp(String(args.app || '')) : null;
        const target = kind === 'url' ? args.url : resolved.target;
        const { cmd, args: argv } = openTarget(kind, String(target || ''));
        if (this.dryOpen) return { opened: target, requested: args.app || target, via: cmd + ' ' + argv.join(' '), dry: true };
        const r = await runFile(cmd, argv, { timeout: 15000 });
        if (r.code !== 0) {
          if (resolved && resolved.url) {
            const alt = openTarget('url', resolved.url);
            const r2 = await runFile(alt.cmd, alt.args, { timeout: 15000 });
            if (r2.code === 0) return { opened: resolved.url, requested: args.app, via: 'web-fallback', verified: false, note: 'app not found; opened web version instead' };
          }
          throw new Error('could not open ' + (args.app || target) + ': ' + (r.out || '').slice(0, 200));
        }
        let verified = null;
        if (resolved && resolved.proc && resolved.proc.length) {
          await new Promise((res) => setTimeout(res, 1200));
          verified = false;
          for (const p of resolved.proc) {
            const check = process.platform === 'win32'
              ? await runFile('tasklist', ['/FI', 'IMAGENAME eq ' + p + (p.endsWith('.exe') ? '' : '.exe'), '/NH'], { timeout: 8000 })
              : await runFile('pgrep', ['-fi', p], { timeout: 8000 });
            if (check.code === 0 && check.out && !/No tasks|INFO:/i.test(check.out)) { verified = true; break; }
          }
          if (!verified && resolved.url) {
            const alt = openTarget('url', resolved.url);
            const r2 = await runFile(alt.cmd, alt.args, { timeout: 15000 });
            if (r2.code === 0) return { opened: resolved.url, requested: args.app, via: 'web-fallback', verified: false, note: 'app process not seen; opened web version instead' };
          }
          if (!verified) throw new Error('launched ' + target + ' but its process was not seen running — it may not be installed. Tell the user honestly and offer an alternative.');
        }
        return { opened: target, requested: args.app || target, via: cmd, verified };
      }
      case 'browser.navigate': {
        const browser = await this.ensureBrowser();
        try {
          return await this.browserAction(browser, () => browser.navigate(String(args.url || '')));
        } catch (e) {
          if (!e || e.code !== 'CHALLENGE') throw e;
          /* Verification wall survived waiting + one reload.
             Ask the user for ONE tap in the visible Chrome
             window, then continue — never fail silently. */
          if (typeof this.onChallenge !== 'function') throw e;
          /* CAPTCHA is a waiting_user pause like sign-in: a
             timeout re-asks, only explicit rejection ends it. */
          let tapped = false;
          for (let attempt = 0; attempt < 12 && !tapped; attempt++) {
            const r = await this.onChallenge(String(args.url || ''));
            const verdict = (r && typeof r === 'object') ? r : { ok: !!r };
            if (verdict.rejected) break;
            tapped = !!verdict.ok;
          }
          if (!tapped) {
            throw new Error('الموقع واقف عند تأكيد إنك إنسان ومحتاج دوسة منك في نافذة كروم على جهازك. دوس على مربع التحقق وبعدين اطلب مني أكمل.');
          }
          const clear = typeof browser.waitForChallengeClear === 'function'
            ? await browser.waitForChallengeClear(60000) : true;
          if (!clear) {
            throw new Error('لسه الموقع طالب تأكيد إنك إنسان. دوس على مربع التحقق في نافذة كروم على جهازك، وبعد ما الصفحة تفتح اطلب مني أكمل من هنا.');
          }
          return await this.browserAction(browser, async () => ({ url: await browser.url(), title: await browser.evaluate('document.title'), challengeCleared: true }));
        }
      }
      case 'browser.click': { const b = await this.ensureBrowser(); return this.browserAction(b, () => b.click({ selector: args.selector, text: args.text })); }
      case 'browser.clickAt': { const b = await this.ensureBrowser(); return this.browserAction(b, () => b.clickAt(Number(args.x), Number(args.y))); }
      case 'browser.type': { const b = await this.ensureBrowser(); return this.browserAction(b, () => b.type({ selector: args.selector, text: args.text }, args.value)); }
      case 'browser.upload': { const b = await this.ensureBrowser(); const file = this.abs(pathInfo, 'path', args); return this.browserAction(b, () => b.uploadFile(file, args.selector)); }
      case 'browser.submit': { const b = await this.ensureBrowser(); return this.browserAction(b, () => b.submit({ selector: args.selector, text: args.text })); }
      case 'browser.text': { const b = await this.ensureBrowser(); return this.browserAction(b, async () => ({ text: await b.text(args.maxChars) })); }
      case 'browser.waitSignIn': { const b = await this.ensureBrowser(); return this.waitForUserSignIn(b, { url: args.url || '', service: args.service || '' }); }
      case 'browser.url': return { url: await (await this.ensureBrowser()).url() };
      case 'browser.screenshot': {
        const file = args.path
          ? this.abs(pathInfo, 'path', args)
          : path.join(this.sandboxDir, '.reflex-forge', 'shots', 'page-' + Date.now() + '.png');
        return (await this.ensureBrowser()).screenshot(file, { live: !!args.live });
      }
      case 'screen.screenshot': {
        const file = args.path
          ? this.abs(pathInfo, 'path', args)
          : path.join(this.sandboxDir, '.reflex-forge', 'shots', 'screen-' + Date.now() + '.png');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const fixed = screenshotCommand(file);
        if (fixed) {
          const r = await runFile(fixed.cmd, fixed.args);
          if (r.code !== 0) throw new Error('screenshot failed: ' + r.out.slice(0, 200));
        } else {
          let done = false;
          for (const [tool, mk] of LINUX_SHOT_TOOLS) {
            const r = await runFile(tool, mk(file));
            if (r.code === 0 && fs.existsSync(file)) { done = true; break; }
          }
          if (!done) {
            throw new Error('no screenshot tool found (tried gnome-screenshot, grim, scrot, import) — browser.screenshot still works');
          }
        }
        return { path: file, bytes: fs.statSync(file).size };
      }
      default:
        if (isDesktopAction(action)) return this.ensureDesktop().perform(action, args);
        throw new Error('unknown action: ' + action);
    }
  }
}

function summarize(result) {
  try {
    const s = JSON.stringify(result);
    return s.length > 400 ? s.slice(0, 400) + '…' : s;
  } catch (_) { return String(result); }
}

module.exports = { Executor, openTarget, screenshotCommand, scrubEnv };
