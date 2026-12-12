'use strict';
/**
 * keepawake.js — «متقفلش الجهاز واشتغل طول الليل».
 *
 * Prevents system sleep while Reflex work is pending:
 *   Windows: SetThreadExecutionState(ES_CONTINUOUS |
 *            ES_SYSTEM_REQUIRED) held by a helper process
 *   macOS:   caffeinate -i
 *   Linux:   systemd-inhibit --what=sleep
 * Reference-counted: acquire() during a task, release() when
 * idle/done. A persistent user mode (chat toggle, default 12h)
 * holds it across tasks for overnight/scheduled work and
 * expires on its own. Battery state is reported so laptops
 * get an honest warning instead of a dead battery surprise.
 * Everything is best-effort: if the platform tool is missing,
 * work continues and the summary says sleep was not blocked.
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const policy = require('./policy');

const MODE_TTL_MS = 12 * 3600 * 1000;

/** Pure command builder (unit-tested per platform). */
function keepAwakeCommand(platform) {
  if (platform === 'win32') {
    const ps = [
      "$sig = '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
      '$t = Add-Type -MemberDefinition $sig -Name Power -Namespace Reflex -PassThru',
      // ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x1)
      '[void]$t::SetThreadExecutionState([uint32]2147483649)',
      'while ($true) { Start-Sleep -Seconds 60 }',
    ].join('; ');
    return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', ps] };
  }
  if (platform === 'darwin') return { cmd: 'caffeinate', args: ['-i'] };
  if (platform === 'linux') {
    return {
      cmd: 'systemd-inhibit',
      args: ['--what=sleep', '--who=Reflex', '--why=Reflex is working on your tasks',
        '--mode=block', 'sleep', 'infinity'],
    };
  }
  return null;
}

let refs = 0;
let child = null;
let childFailed = false;

function startChild(opts) {
  opts = opts || {};
  const spec = keepAwakeCommand(opts.platform || process.platform);
  if (!spec) { childFailed = true; return false; }
  try {
    child = (opts.spawnFn || spawn)(spec.cmd, spec.args,
      { stdio: 'ignore', windowsHide: true });
    childFailed = false;
    if (child && typeof child.on === 'function') {
      child.on('error', () => { childFailed = true; child = null; });
      child.on('exit', () => { child = null; });
    }
    if (child && child.unref) child.unref();
    return true;
  } catch (_) {
    child = null;
    childFailed = true;
    return false;
  }
}

/** Hold sleep off. Returns true if actually held. */
function acquire(opts) {
  refs++;
  if (refs === 1 && !child) return startChild(opts);
  return !!child && !childFailed;
}

/** Release one hold; sleep allowed again at zero. */
function release() {
  refs = Math.max(0, refs - 1);
  if (refs === 0 && child) {
    try { child.kill(); } catch (_) {}
    child = null;
  }
  return refs;
}

function isHeld() { return refs > 0 && !!child && !childFailed; }
function _resetForTests() { refs = 0; if (child) { try { child.kill(); } catch (_) {} } child = null; childFailed = false; }

/* ---------- persistent user mode (chat toggle) ---------- */

function modePath() { return path.join(policy.agentConfigDir(), 'keepawake.json'); }

function setMode(on, ttlMs) {
  const p = modePath();
  if (!on) {
    try { fs.unlinkSync(p); } catch (_) {}
    return { on: false };
  }
  const until = Date.now() + (ttlMs || MODE_TTL_MS);
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  fs.writeFileSync(p, JSON.stringify({ on: true, until }) + '\n', { mode: 0o600 });
  return { on: true, until };
}

/** {on, until} — expired mode reads as off and cleans itself. */
function modeState(now) {
  if (process.env.REFLEX_KEEP_AWAKE === '1') return { on: true, until: null, env: true };
  try {
    const cfg = JSON.parse(fs.readFileSync(modePath(), 'utf8'));
    if (cfg && cfg.on && Number(cfg.until) > (now || Date.now())) {
      return { on: true, until: Number(cfg.until) };
    }
    if (cfg && cfg.on) { try { fs.unlinkSync(modePath()); } catch (_) {} }
  } catch (_) {}
  return { on: false, until: null };
}

/** Chat intent: «متقفلش الجهاز واشتغل طول الليل» / keep awake,
 * and the off switch «اقفل وضع عدم النوم» / let it sleep. */
function detectIntent(text) {
  const t = String(text || '');
  if (/(اقفل|وقف|الغي|إلغاء|طفي)\s*(وضع\s*)?(عدم النوم|منع النوم|الصحيان)|خلي الجهاز ينام|سيب الجهاز ينام|let (it|the (pc|computer|device)) sleep|keep.?awake off/i.test(t)) {
    return 'off';
  }
  if (/متقفلش الجهاز|ما تقفلش الجهاز|متنامش|ما تنامش|اشتغل طول الليل|خليك صاحي|خلي الجهاز صاحي|منع النوم|عدم النوم|keep (the )?(pc|computer|device|it) awake|stay awake|don'?t sleep/i.test(t)) {
    return 'on';
  }
  return null;
}

/** Battery snapshot {onBattery, percent} or null (desktop /
 * unknown). Injectable execFn for tests. */
function batteryState(opts) {
  opts = opts || {};
  const platform = opts.platform || process.platform;
  const run = opts.execFn || ((cmd, args) => new Promise((resolve) => {
    execFile(cmd, args, { timeout: 8000, windowsHide: true },
      (e, stdout) => resolve(e ? null : String(stdout || '')));
  }));
  if (platform === 'win32') {
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Battery | Select-Object -First 1 BatteryStatus,EstimatedChargeRemaining | ConvertTo-Json -Compress'])
      .then((out) => {
        if (!out) return null;
        try {
          const j = JSON.parse(out);
          // BatteryStatus 1 = discharging (on battery), 2 = AC.
          return { onBattery: Number(j.BatteryStatus) === 1,
            percent: j.EstimatedChargeRemaining == null ? null : Number(j.EstimatedChargeRemaining) };
        } catch (_) { return null; }
      }).catch(() => null);
  }
  if (platform === 'darwin') {
    return run('pmset', ['-g', 'batt']).then((out) => {
      if (!out) return null;
      const m = out.match(/(\d+)%/);
      return { onBattery: /Battery Power/.test(out), percent: m ? Number(m[1]) : null };
    }).catch(() => null);
  }
  if (platform === 'linux') {
    try {
      const base = '/sys/class/power_supply';
      for (const name of fs.readdirSync(base)) {
        if (!/^BAT/.test(name)) continue;
        const status = fs.readFileSync(path.join(base, name, 'status'), 'utf8').trim();
        let percent = null;
        try { percent = Number(fs.readFileSync(path.join(base, name, 'capacity'), 'utf8').trim()); } catch (_) {}
        return Promise.resolve({ onBattery: status === 'Discharging', percent });
      }
    } catch (_) {}
    return Promise.resolve(null);
  }
  return Promise.resolve(null);
}

function batteryWarning(batt) {
  if (!batt || !batt.onBattery) return '';
  return ' تنبيه: الجهاز شغال على البطارية' +
    (batt.percent != null ? ' (' + batt.percent + '٪)' : '') +
    ' — وصّله بالشاحن عشان ميقفلش في النص.';
}

module.exports = {
  keepAwakeCommand, acquire, release, isHeld,
  setMode, modeState, detectIntent, batteryState, batteryWarning,
  MODE_TTL_MS, _resetForTests,
};
