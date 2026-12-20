'use strict';
/**
 * executor.js — the one door every desktop action goes through.
 *
 *   schema -> control (pause/stop) -> kill-switch -> scope ->
 *   approval (bound, unexpired, single-use) -> execute -> audit
 *
 * Approval rules (enforced here, never trusted to the model):
 *   read     auto (inside scope only)
 *   write    confirm() must say yes for THIS action; autoYes
 *            covers only non-sensitive writes (mkdir/open)
 *   critical / never-auto (shell, fs.write/copy/move/delete,
 *            browser.submit/upload, consequential send/pay/
 *            publish/delete clicks, desktop input): explicit
 *            approval EVERY time — autoYes, routine-task and
 *            standing-scope bypasses do NOT cover it, and with
 *            no confirmer it is denied. Delete moves to a trash
 *            folder, never rm.
 * Paths outside the folder scopes (or sandbox+grants when no
 * scopes are configured) need approval even for reads; a
 * read-only scope never allows writing; secret files are
 * refused outright. Server control commands (task.pause /
 * task.resume / task.stop) are applied for real: stop/pause
 * kill the running shell process tree, pause holds between
 * steps, resume continues from the same point, expired or
 * duplicate commands are acked but never executed.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const policy = require('./policy');
const { createAudit, redactText, redactDeep } = require('./audit');
const { openBrowser } = require('./cdp');
const { DesktopController, isDesktopAction, validateDesktopAction } = require('./desktop');
const { resolveApp } = require('./appmap');
const inspect = require('./inspect');

// Same destructive denylist as the coding ops — blocked in every mode.
let isDeniedCommand = () => false;
try { const ops = require('../ops'); isDeniedCommand = ops.isDeniedCommand || isDeniedCommand; } catch (_) { /* older ops */ }

const SHELL_TIMEOUT_MS = 120000;
const SHELL_TIMEOUT_MAX_MS = 600000;
const OUTPUT_CAP = 8000;
const OUTPUT_KILL_BYTES = 1024 * 1024;

function scrubEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL)/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}

/** Kill a child AND its whole process tree. Unix: the child is
 * spawned detached (own process group) so -pid reaches every
 * grandchild; SIGTERM first, SIGKILL after a grace period.
 * Windows: taskkill /T /F walks the tree. */
function killTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    try { execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {}); } catch (_) {}
    try { child.kill(); } catch (_) {}
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch (_) {
    try { child.kill('SIGTERM'); } catch (_) {}
  }
  const t = setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {}
  }, 1200);
  if (t.unref) t.unref();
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

/** Spawn with timeout, output cap and tree kill. `registry`
 * (a Set) tracks the live child so pause/stop can kill it
 * mid-flight; `interrupt` is filled by the registry owner. */
function runSpawned(cmd, args, opts, registry) {
  opts = opts || {};
  const timeoutMs = Math.min(Math.max(Number(opts.timeout) || SHELL_TIMEOUT_MS, 100), SHELL_TIMEOUT_MAX_MS);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd, env: scrubEnv(),
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (e) {
      return resolve({ code: 1, out: String(e && e.message || e), timedOut: false, interrupted: null });
    }
    const entry = { child, interrupted: null };
    if (registry) registry.add(entry);
    let out = '';
    let timedOut = false;
    let overflow = false;
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (registry) registry.delete(entry);
      let text = out;
      if (text.length > OUTPUT_CAP) text = text.slice(0, OUTPUT_CAP) + '\n[output truncated]';
      resolve({ code, out: redactText(text, OUTPUT_CAP + 64), timedOut, overflow,
        interrupted: entry.interrupted });
    };
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const onData = (d) => {
      out += d;
      if (out.length > OUTPUT_KILL_BYTES && !overflow) { overflow = true; killTree(child); }
    };
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);
    child.on('error', (e) => { out += String(e && e.message || e); finish(1); });
    child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
  });
}

class Executor {
  /**
   * opts: {sandboxDir, confirm(action, preview, tier, pathInfo,
   *        binding)->bool|{ok,approvalId,expiresAt,consumed,binding},
   *        autoYes (non-sensitive writes only), audit, grants,
   *        scopes {read:[],write:[]}, taskId, deviceId,
   *        browserOpts, dryOpen (tests: don't really open apps),
   *        idempotencyPath, indicatorPath}
   */
  constructor(opts) {
    opts = opts || {};
    this.sandboxDir = path.resolve(opts.sandboxDir || process.cwd());
    this.confirm = opts.confirm || null;
    this.autoYes = !!opts.autoYes;
    this.audit = opts.audit || createAudit(opts.auditPath);
    this.grants = opts.grants || null; // null = load from disk each time
    this.scopes = opts.scopes ? policy.cleanScopes(opts.scopes) : null;
    this.taskId = opts.taskId != null ? opts.taskId : null;
    this.deviceId = opts.deviceId != null ? opts.deviceId : null;
    this.browserOpts = opts.browserOpts || {};
    this.dryOpen = !!opts.dryOpen;
    this.desktop = opts.desktop || null; // lazy DesktopController
    this.desktopOpts = opts.desktopOpts || {};
    this.browser = null;
    this.onChallenge = opts.onChallenge || null; // async (url)->bool user tapped
    this.onSignIn = opts.onSignIn || null;
    this.permissions = opts.permissions || null; // owner per-device permissions
    /* Control state (server task.pause/resume/stop). */
    this.control = { state: 'running', taskId: this.taskId, lastCommandId: null };
    this._seenCommands = new Set();
    this._pauseWaiters = [];
    this._activeShells = new Set();
    /* Idempotency registry: key -> {action, binding, state,
     * result, at}. Persisted so a reconnect/restart never
     * re-executes a sensitive action whose outcome is unknown. */
    this.idempotencyPath = opts.idempotencyPath ||
      path.join(policy.agentConfigDir(), 'idempotency.json');
    this._idem = this._loadIdempotency();
    /* On-device control indicator: a status file any local UI /
     * the user can inspect + the process title. Honest limits:
     * this is not an OS overlay window; it proves state on disk
     * and in the runner window title, nothing more. */
    this.indicatorPath = opts.indicatorPath ||
      path.join(policy.agentConfigDir(), 'control-status.json');
    this._baseTitle = process.title;
  }

  setTaskContext(ctx) {
    ctx = ctx || {};
    if (ctx.taskId !== undefined) {
      /* A NEW task starts running: the previous task's pause/stop
       * must not poison it (journey 2026-12-15: after a stopped
       * task, the next task instantly failed «وقفت بطلبك» because
       * the reset check ran after control.taskId was overwritten).
       * Same task id (resume/re-entry) keeps its control state. */
      if (String(ctx.taskId) !== String(this.control.taskId) &&
          this.control.state !== 'running') {
        this.control.state = 'running';
        this._wakePauseWaiters();
      }
      this.taskId = ctx.taskId; this.control.taskId = ctx.taskId;
    }
    if (ctx.deviceId !== undefined) this.deviceId = ctx.deviceId;
    if (ctx.scopes !== undefined) this.scopes = ctx.scopes ? policy.cleanScopes(ctx.scopes) : null;
    if (ctx.permissions !== undefined) this.permissions = ctx.permissions;
  }

  writeIndicator(state, action) {
    const payload = {
      state, action: action || null, taskId: this.taskId,
      pid: process.pid, updatedAt: new Date().toISOString(),
      note: 'Reflex is controlling this device. Pause/stop from Reflex, or run: reflex agent off',
    };
    try {
      fs.mkdirSync(path.dirname(this.indicatorPath), { recursive: true, mode: 0o700 });
      const tmp = this.indicatorPath + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.indicatorPath);
    } catch (_) { /* indicator must never break execution */ }
    try {
      process.title = state === 'idle'
        ? this._baseTitle
        : 'Reflex Agent — ' + state + (action ? ' (' + action + ')' : '') + ' — controlling this device';
    } catch (_) {}
    return payload;
  }

  killActiveShells(reason) {
    let killed = 0;
    for (const entry of [...this._activeShells]) {
      entry.interrupted = reason;
      killTree(entry.child);
      killed++;
    }
    return killed;
  }

  /**
   * Apply one server control command {type, taskId, commandId,
   * issuedAt, expiresAt}. Returns {applied, ack, reason, state}.
   * Expired / wrong-task / duplicate commands are acked (so the
   * server stops redelivering) but NEVER executed — a stale
   * command arriving after reconnect is verified, not obeyed.
   */
  applyCommand(cmd, now) {
    const at = now || Date.now();
    const type = cmd && cmd.type;
    const commandId = cmd && cmd.commandId != null ? Number(cmd.commandId) : null;
    const ack = commandId != null && Number.isFinite(commandId);
    if (!['task.pause', 'task.resume', 'task.stop'].includes(type)) {
      return { applied: false, ack: false, reason: 'unknown command type', state: this.control.state };
    }
    if (cmd.taskId != null && this.taskId != null &&
        String(cmd.taskId) !== String(this.taskId)) {
      return { applied: false, ack, commandId, reason: 'command for another task', state: this.control.state };
    }
    if (commandId != null && this._seenCommands.has(commandId)) {
      return { applied: false, ack, commandId, reason: 'duplicate command', state: this.control.state };
    }
    if (cmd.expiresAt != null && Number(cmd.expiresAt) > 0 && at > Number(cmd.expiresAt)) {
      if (commandId != null) this._seenCommands.add(commandId);
      return { applied: false, ack, commandId, reason: 'command expired', state: this.control.state };
    }
    if (commandId != null) {
      this._seenCommands.add(commandId);
      this.control.lastCommandId = commandId;
    }
    if (type === 'task.stop') {
      this.control.state = 'stopped';
      const killed = this.killActiveShells('stopped');
      this._wakePauseWaiters();
      this.writeIndicator('stopped');
      this.audit.record({ action: 'task.stop', tier: 'critical', approval: 'approved',
        args: { commandId }, result: 'stopped; killed ' + killed + ' shell tree(s)' });
      return { applied: true, ack, commandId, state: 'stopped', killed };
    }
    if (type === 'task.pause') {
      if (this.control.state === 'stopped') {
        return { applied: false, ack, commandId, reason: 'already stopped', state: 'stopped' };
      }
      this.control.state = 'paused';
      /* In-flight shell is killed, not left running behind the
       * user's back; its result reports 'interrupted: paused'
       * honestly and resume does NOT silently re-run it. */
      const killed = this.killActiveShells('paused');
      this.writeIndicator('paused');
      this.audit.record({ action: 'task.pause', tier: 'critical', approval: 'approved',
        args: { commandId }, result: 'paused; killed ' + killed + ' shell tree(s)' });
      return { applied: true, ack, commandId, state: 'paused', killed };
    }
    // task.resume
    if (this.control.state === 'stopped') {
      return { applied: false, ack, commandId, reason: 'stopped task cannot resume', state: 'stopped' };
    }
    const was = this.control.state;
    this.control.state = 'running';
    this._wakePauseWaiters();
    this.writeIndicator('running');
    this.audit.record({ action: 'task.resume', tier: 'critical', approval: 'approved',
      args: { commandId }, result: 'resumed from ' + was });
    return { applied: true, ack, commandId, state: 'running' };
  }
  _wakePauseWaiters() {
    const waiters = this._pauseWaiters.splice(0);
    for (const resolve of waiters) resolve(this.control.state);
  }
  /** Hold between steps while paused. Resolves 'running' on
   * resume, 'stopped' on stop — same point, no step skipped. */
  async waitWhilePaused() {
    while (this.control.state === 'paused') {
      await new Promise((resolve) => this._pauseWaiters.push(resolve));
    }
    return this.control.state;
  }
  runFile(cmd, args, opts) {
    return runSpawned(cmd, args, opts, this._activeShells);
  }

  _loadIdempotency() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.idempotencyPath, 'utf8'));
      const map = new Map();
      for (const [k, v] of Object.entries(raw || {})) {
        if (!v || typeof v !== 'object') continue;
        /* A 'running' entry found at startup means the previous
         * process died mid-action: outcome UNKNOWN. It must
         * never be silently re-executed. */
        map.set(k, v.state === 'running'
          ? Object.assign({}, v, { state: 'unknown' }) : v);
      }
      return map;
    } catch (_) { return new Map(); }
  }
  _saveIdempotency() {
    try {
      const entries = [...this._idem.entries()].slice(-200);
      this._idem = new Map(entries);
      fs.mkdirSync(path.dirname(this.idempotencyPath), { recursive: true, mode: 0o700 });
      const tmp = this.idempotencyPath + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.idempotencyPath);
    } catch (_) { /* registry persistence is best-effort on disk-full etc. */ }
  }

  tierFor(action, args) {
    if (action === 'shell.run') {
      const t = policy.classifyShell(args.command || '');
      return t === 'read' ? 'write' : t; // shell is never read-tier auto
    }
    // Money / send-as-user / irreversible clicks are critical
    // even when carried by a routine click op.
    if (policy.isConsequential(action, args)) return 'critical';
    return policy.ACTION_TIERS[action] || 'critical';
  }

  preview(action, args, tier) {
    const bits = [action + ' [' + tier + ']'];
    for (const k of ['path', 'from', 'to', 'command', 'url', 'app', 'selector', 'text', 'role', 'name', 'label', 'x', 'y', 'button', 'clicks', 'fromX', 'fromY', 'toX', 'toY', 'dx', 'dy', 'keys', 'title', 'id', 'width', 'height']) {
      if (args[k] !== undefined) bits.push(k + ': ' + redactText(String(args[k]), 200));
    }
    if (args.content !== undefined) bits.push('content: ' + String(args.content).length + ' chars');
    return bits.join('\n  ');
  }

  classify(action, key, value) {
    return policy.classifyPath(value, this.sandboxDir,
      this.grants || undefined, this.scopes || undefined);
  }

  /** Gate one action. Returns {allowed, approval, reason, tier, pathInfo, binding} */
  async gate(action, args) {
    const tier = this.tierFor(action, args);
    const binding = policy.approvalBinding(action, args);
    if (!policy.permissionAllows(action, this.permissions)) {
      return { allowed: false, approval: 'blocked', tier, binding,
        reason: 'الصلاحية دي مقفولة من إعدادات الجهاز في ريفلكس' };
    }
    if (policy.isKilled()) {
      return { allowed: false, approval: 'blocked', tier, binding, reason: 'kill switch is ON (forge agent on to re-enable)' };
    }
    const neverAuto = policy.isNeverAuto(action, args);
    let needsAsk = tier !== 'read' || neverAuto;
    // Selector-only browser click: unknown target could be
    // Pay/Send — approval for that exact step.
    if (action === 'browser.click' && !args.text && !args.role && !args.name && !args.label) {
      needsAsk = true;
    }
    const pathInfo = {};
    const writeKeys = new Set(['to']);
    /* fs.move deletes the source: a read-only scope must not
     * lose files through move (copy out is fine). */
    if (action === 'fs.move') writeKeys.add('from');
    if (['fs.write', 'fs.mkdir', 'fs.delete', 'browser.upload', 'browser.screenshot', 'screen.screenshot'].includes(action)) {
      writeKeys.add('path');
    }
    for (const key of ['path', 'from', 'to', 'cwd']) {
      if (typeof args[key] === 'string' && args[key]) {
        const info = this.classify(action, key, args[key]);
        pathInfo[key] = info;
        if (policy.isSecretPath(info.abs) &&
            ['fs.read', 'inspect.file', 'browser.upload', 'fs.copy', 'fs.move'].includes(action) &&
            (key === 'path' || key === 'from')) {
          return { allowed: false, approval: 'blocked', tier, pathInfo, binding,
            reason: 'ملف أسرار (' + path.basename(info.abs) + ') ممنوع قراءته أو نقله أو رفعه أبدًا' };
        }
        if (info.zone === 'outside') needsAsk = true;
        if (writeKeys.has(key) && info.access === 'read') {
          return { allowed: false, approval: 'blocked', tier, pathInfo, binding,
            reason: 'المكان ده داخل نطاق قراءة بس: ' + info.abs + ' — الكتابة ممنوعة هناك' };
        }
      }
    }
    /* file:// navigation reads a local file through the
     * browser: same folder-scope rules as fs.read. */
    if (action === 'browser.navigate' && /^file:/i.test(String(args.url || ''))) {
      let filePath = '';
      try { filePath = decodeURIComponent(new URL(args.url).pathname); } catch (_) {}
      if (!filePath) {
        return { allowed: false, approval: 'blocked', tier, pathInfo, binding,
          reason: 'رابط ملف غير صالح' };
      }
      const info = this.classify(action, 'url', filePath);
      pathInfo.urlFile = info;
      if (policy.isSecretPath(info.abs)) {
        return { allowed: false, approval: 'blocked', tier, pathInfo, binding,
          reason: 'ملف أسرار ممنوع فتحه في المتصفح أبدًا' };
      }
      if (info.zone === 'outside') needsAsk = true;
    }
    if (!needsAsk) return { allowed: true, approval: 'auto', tier, pathInfo, binding };
    /* autoYes covers ONLY non-sensitive writes inside scope
     * (mkdir/open). Shell, file write/copy/move/delete, submit,
     * upload, consequential and critical actions always ask. */
    if (tier === 'write' && this.autoYes && !neverAuto &&
        !Object.values(pathInfo).some((i) => i.zone === 'outside')) {
      return { allowed: true, approval: 'approved', tier, pathInfo, binding };
    }
    if (typeof this.confirm !== 'function') {
      return { allowed: false, approval: 'denied', tier, pathInfo, binding,
        reason: tier + ' action needs explicit approval and no approver is attached' };
    }
    const verdict = await this.confirm(action, this.preview(action, args, tier), tier, pathInfo, binding);
    const check = policy.verifyApproval(verdict, action, args);
    return check.ok
      ? { allowed: true, approval: 'approved', tier, pathInfo, binding,
          approvalId: verdict && typeof verdict === 'object' ? verdict.approvalId : null }
      : { allowed: false, approval: 'denied', tier, pathInfo, binding, reason: check.reason };
  }

  async execute(action, args) {
    const rawArgs = args || {};
    // 1) Schema first: malformed ops never reach approval/execution.
    try {
      args = isDesktopAction(action)
        ? validateDesktopAction(action, rawArgs)
        : policy.validateActionArgs(action, rawArgs);
    } catch (e) {
      const tier = this.tierFor(action, rawArgs);
      this.audit.record({ action, tier, approval: 'blocked',
        args: { invalid: true }, result: 'BLOCKED schema: ' + e.message });
      return { ok: false, blocked: true, tier, reason: e.message, code: 'SCHEMA' };
    }
    // Typed text never lands in the audit log verbatim.
    let auditArgs = args;
    if (action === 'browser.type') {
      auditArgs = Object.assign({}, args, { value: '[typed ' + String(args.value || '').length + ' chars]' });
    } else if (action === 'desktop.key.type') {
      const n = String(args.text !== undefined ? args.text : (args.value || '')).length;
      auditArgs = Object.assign({}, args, { text: '[typed ' + n + ' chars]' });
      delete auditArgs.value;
    }
    // 2) Control: stopped refuses new steps; paused holds here
    //    (between steps) until resume/stop, same point.
    if (this.control.state === 'stopped') {
      const tier = this.tierFor(action, args);
      this.audit.record({ action, tier, approval: 'blocked', args: auditArgs, result: 'BLOCKED: task stopped' });
      return { ok: false, blocked: true, tier, code: 'TASK_STOPPED',
        reason: 'المهمة وقفت بطلبك، ومفيش خطوات جديدة هتتنفذ.' };
    }
    if (this.control.state === 'paused') {
      const state = await this.waitWhilePaused();
      if (state === 'stopped') {
        const tier = this.tierFor(action, args);
        return { ok: false, blocked: true, tier, code: 'TASK_STOPPED',
          reason: 'المهمة وقفت بطلبك، ومفيش خطوات جديدة هتتنفذ.' };
      }
    }
    // 3) Idempotency: same key + same binding never runs twice.
    const idemKey = args.idempotencyKey
      ? String(this.taskId == null ? '' : this.taskId) + ':' + args.idempotencyKey : null;
    const binding = policy.approvalBinding(action, args);
    if (idemKey) {
      const prev = this._idem.get(idemKey);
      if (prev) {
        if (prev.binding !== binding) {
          return { ok: false, blocked: true, tier: this.tierFor(action, args),
            code: 'IDEMPOTENCY_CONFLICT',
            reason: 'نفس معرف التنفيذ اتستخدم قبل كده لإجراء مختلف — مش هنفذ تاني.' };
        }
        if (prev.state === 'done') {
          return { ok: true, tier: prev.tier, approval: 'approved',
            deduped: true, result: prev.result };
        }
        // running (concurrent duplicate) or unknown (crash /
        // disconnect mid-sensitive-action): honest state, no repeat.
        return { ok: false, blocked: true, tier: prev.tier || this.tierFor(action, args),
          code: prev.state === 'unknown' ? 'OUTCOME_UNKNOWN' : 'IN_PROGRESS',
          reason: prev.state === 'unknown'
            ? 'الخطوة دي بدأت قبل انقطاع ونتيجتها مش مؤكدة، فمش هكررها. اتأكد من الحالة بنفسك وقولي أكمل إزاي.'
            : 'الخطوة دي شغالة أصلًا بنفس المعرف، مش هنفذها مرتين.' };
      }
    }
    // Desktop typing into password/payment contexts: refuse
    // BEFORE approval (kill switch still wins via gate below).
    if (action === 'desktop.key.type' && !policy.isKilled()) {
      try {
        await this.ensureDesktop().assertTypeAllowed(args);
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
    // Re-check control after a (possibly long) approval wait:
    // stop/pause issued while waiting must still win.
    if (this.control.state === 'stopped') {
      return { ok: false, blocked: true, tier: gate.tier, code: 'TASK_STOPPED',
        reason: 'المهمة وقفت بطلبك قبل تنفيذ الخطوة دي.' };
    }
    if (this.control.state === 'paused') {
      const state = await this.waitWhilePaused();
      if (state === 'stopped') {
        return { ok: false, blocked: true, tier: gate.tier, code: 'TASK_STOPPED',
          reason: 'المهمة وقفت بطلبك قبل تنفيذ الخطوة دي.' };
      }
    }
    if (idemKey) {
      this._idem.set(idemKey, { action, binding, state: 'running',
        tier: gate.tier, at: Date.now() });
      this._saveIdempotency();
    }
    this.writeIndicator('running', action);
    try {
      const rawResult = await this.dispatch(action, args, gate.pathInfo || {});
      const result = redactDeep(rawResult);
      if (idemKey) {
        this._idem.set(idemKey, { action, binding, state: 'done',
          tier: gate.tier, at: Date.now(),
          result: JSON.parse(JSON.stringify(result || null)) });
        this._saveIdempotency();
      }
      this.audit.record({ action, tier: gate.tier, approval: gate.approval, args: auditArgs, result: summarize(result) });
      return { ok: true, tier: gate.tier, approval: gate.approval, result };
    } catch (e) {
      if (idemKey) {
        /* Sensitive dispatch that threw may still have taken
         * effect (send/delete/submit): mark unknown, never
         * auto-repeat. Non-sensitive errors may be retried. */
        const sensitive = policy.isNeverAuto(action, args);
        if (sensitive) {
          this._idem.set(idemKey, { action, binding, state: 'unknown',
            tier: gate.tier, at: Date.now(), error: redactText(e.message, 200) });
        } else {
          this._idem.delete(idemKey);
        }
        this._saveIdempotency();
      }
      /* Dead browser (user closed Chrome / CDP socket died):
         drop the cached handle so the NEXT action relaunches
         instead of failing every step on a corpse. */
      if (action.startsWith('browser.') && /cdp|websocket|socket|closed|econnreset|epipe|target closed|session closed/i.test(String(e && e.message || ''))) {
        const dead = this.browser; this.browser = null;
        if (dead && typeof dead.close === 'function') { try { await dead.close(); } catch (_) {} }
      }
      this.audit.record({ action, tier: gate.tier, approval: gate.approval, args: auditArgs, result: 'ERROR: ' + e.message });
      return { ok: false, tier: gate.tier, error: redactText(e.message, 500),
        ...(e.code ? { code: e.code } : {}),
        ...(e.kind ? { kind: e.kind, state: 'waiting_user' } : {}) };
    } finally {
      if (this.control.state === 'running') this.writeIndicator('running');
    }
  }

  abs(pathInfo, key, args) {
    return (pathInfo[key] && pathInfo[key].abs) ||
      this.classify(null, key, args[key]).abs;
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
    /* Login / MFA / OTP / CAPTCHA after ANY browser action:
     * stop for the user (waiting_user), never bypass, never
     * type credentials, resume the same task afterwards. */
    if (browser && typeof browser.detectGate === 'function') {
      const g = await browser.detectGate().catch(() => null);
      if (g && g.blocked && g.kind !== 'captcha') {
        const resumed = await this.waitForUserSignIn(browser, g);
        const base = (result && typeof result === 'object') ? result : { value: result };
        return Object.assign({}, base, resumed, { resumedAfterSignIn: true, kind: g.kind });
      }
      if (g && g.blocked && g.kind === 'captcha') {
        if (typeof this.onChallenge === 'function') {
          let tapped = false;
          for (let attempt = 0; attempt < 12 && !tapped; attempt++) {
            const r = await this.onChallenge(g.url || '');
            const verdict = (r && typeof r === 'object') ? r : { ok: !!r };
            if (verdict.rejected) break;
            tapped = !!verdict.ok;
          }
          const clear = tapped && typeof browser.waitForChallengeClear === 'function'
            ? await browser.waitForChallengeClear(60000) : tapped;
          if (clear) {
            const base = (result && typeof result === 'object') ? result : { value: result };
            return Object.assign({}, base, { challengeCleared: true, kind: 'captcha' });
          }
        }
        const err = new Error('الموقع واقف عند تأكيد إنك إنسان ومحتاج دوسة منك في نافذة كروم على جهازك. دوس على مربع التحقق وبعدين اطلب مني أكمل.');
        err.code = 'CHALLENGE'; err.kind = 'captcha'; err.url = g.url;
        throw err;
      }
    } else if (browser && typeof browser.detectSignIn === 'function') {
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
        const dir = args.path ? this.abs(pathInfo, 'path', args) : this.sandboxDir;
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
        const dest = path.join(trashDir, Date.now() + '-' + process.pid + '-' + path.basename(file));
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
        const r = await this.runFile(shell.cmd, shell.args,
          { cwd, timeout: Math.min(Math.max(Number(args.timeoutMs) || SHELL_TIMEOUT_MS, 1000), SHELL_TIMEOUT_MAX_MS) });
        return { code: r.code, out: r.out, cwd, timedOut: !!r.timedOut,
          ...(r.interrupted ? { interrupted: r.interrupted,
            note: r.interrupted === 'stopped'
              ? 'الأمر اتقفل هو وكل اللي شغّله لأن المهمة وقفت بطلبك.'
              : 'الأمر اتقفل هو وكل اللي شغّله لأن المهمة وقفت مؤقتًا بطلبك، ومش هيتعاد لوحده بعد الاستئناف.' } : {}),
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
        const r = await this.runFile(cmd, argv, { timeout: 15000 });
        if (r.code !== 0) {
          if (resolved && resolved.url) {
            const alt = openTarget('url', resolved.url);
            const r2 = await this.runFile(alt.cmd, alt.args, { timeout: 15000 });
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
              ? await this.runFile('tasklist', ['/FI', 'IMAGENAME eq ' + p + (p.endsWith('.exe') ? '' : '.exe'), '/NH'], { timeout: 8000 })
              : await this.runFile('pgrep', ['-fi', p], { timeout: 8000 });
            if (check.code === 0 && check.out && !/No tasks|INFO:/i.test(check.out)) { verified = true; break; }
          }
          if (!verified && resolved.url) {
            const alt = openTarget('url', resolved.url);
            const r2 = await this.runFile(alt.cmd, alt.args, { timeout: 15000 });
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
      case 'browser.click': { const b = await this.ensureBrowser(); return this.browserAction(b, () => b.click(locatorOf(args))); }
      case 'browser.clickAt': { const b = await this.ensureBrowser(); return this.browserAction(b, () => b.clickAt(Number(args.x), Number(args.y))); }
      case 'browser.type': { const b = await this.ensureBrowser(); return this.browserAction(b, () => b.type(locatorOf(args), args.value)); }
      case 'browser.upload': { const b = await this.ensureBrowser(); const file = this.abs(pathInfo, 'path', args); return this.browserAction(b, () => b.uploadFile(file, args.selector)); }
      case 'browser.submit': { const b = await this.ensureBrowser(); return this.browserAction(b, () => b.submit(locatorOf(args))); }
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
          const r = await this.runFile(fixed.cmd, fixed.args);
          if (r.code !== 0) throw new Error('screenshot failed: ' + r.out.slice(0, 200));
        } else {
          let done = false;
          for (const [tool, mk] of LINUX_SHOT_TOOLS) {
            const r = await this.runFile(tool, mk(file));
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

function locatorOf(args) {
  const out = {};
  for (const k of ['selector', 'text', 'role', 'name', 'label', 'placeholder']) {
    if (args[k] !== undefined) out[k] = args[k];
  }
  return out;
}
function summarize(result) {
  try {
    const s = JSON.stringify(result);
    return s.length > 400 ? s.slice(0, 400) + '…' : s;
  } catch (_) { return String(result); }
}

module.exports = { Executor, openTarget, screenshotCommand, scrubEnv, killTree, locatorOf };
