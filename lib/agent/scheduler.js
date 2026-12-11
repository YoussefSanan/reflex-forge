'use strict';
/**
 * scheduler.js — background / scheduled jobs for the Reflex agent.
 *
 * A job is either a natural-language desktop task (run through
 * the same approval-gated loop as `forge run --desktop`) or a
 * fixed list of ops (deterministic, no model call). Jobs persist
 * in <agent-home>/jobs.json (0600, atomic writes) and fire from
 * a local daemon loop (`forge agent schedule daemon`).
 *
 * Schedule expressions (local time):
 *   in 90s | in 5m | in 2h | in 1d        one-time, relative
 *   at 09:30                               one-time, today/tomorrow
 *   at 2026-12-12 09:30 | at <ISO>         one-time, absolute
 *   daily 09:30                            every day
 *   every 30m | every 2h | every 15 minutes
 *   weekly mon 09:30  (also monday / الاثنين …)
 *   cron 30 9 * * 1                        basic 5-field cron
 *
 * Approval policy in the background (the whole point):
 *   - read actions: auto, as everywhere;
 *   - write actions: auto ONLY inside the job's pre-approved
 *     scope (scope.autoApproveWrite, scope.allowedActions,
 *     scope.allowedPaths) — otherwise the action is QUEUED in
 *     pending.json for the user to approve/reject later;
 *   - critical actions: NEVER auto-approved in the background,
 *     no scope can change that — always queued.
 * Kill switch stops the daemon from firing anything, and the
 * executor blocks every action while it is on.
 *
 * Missed jobs (machine asleep/off at fire time): per-job
 * missedPolicy 'run-once' (default: run once on wake, never
 * catch up repeatedly) or 'skip' (advance to the next slot).
 * A job is "missed" when it is later than missedGraceSec
 * (default 180s) past its slot.
 *
 * Every run writes runs/<runId>.json + runs/<runId>.log and
 * appends to runs/SUMMARY.md. Optional notification: webhook
 * ($REFLEX_AGENT_WEBHOOK_URL or notify.json) and/or Telegram
 * ($REFLEX_TELEGRAM_BOT_TOKEN + $REFLEX_TELEGRAM_CHAT_ID, or
 * notify.json chat id). No secret is ever hardcoded or printed.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const policy = require('./policy');
const { createAudit, redact } = require('./audit');
const { Memory, redactSecrets } = require('./memory');
const { Executor } = require('./executor');

const DEFAULT_GRACE_SEC = 180;
const MIN_INTERVAL_SEC = 5;

/* ---------------- schedule parsing ---------------- */

const WEEKDAYS = {
  sun: 0, sunday: 0, 'الأحد': 0, 'الاحد': 0,
  mon: 1, monday: 1, 'الاثنين': 1, 'الإثنين': 1,
  tue: 2, tues: 2, tuesday: 2, 'الثلاثاء': 2,
  wed: 3, wednesday: 3, 'الأربعاء': 3, 'الاربعاء': 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, 'الخميس': 4,
  fri: 5, friday: 5, 'الجمعة': 5,
  sat: 6, saturday: 6, 'السبت': 6,
};
const UNIT_SEC = { s: 1, sec: 1, secs: 1, second: 1, seconds: 1, m: 60, min: 60, mins: 60, minute: 60, minutes: 60, h: 3600, hr: 3600, hour: 3600, hours: 3600, d: 86400, day: 86400, days: 86400 };

function parseClock(s) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(s || '').trim());
  if (!m) return null;
  const hh = +m[1], mm = +m[2], ss = +(m[3] || 0);
  if (hh > 23 || mm > 59 || ss > 59) return null;
  return { hh, mm, ss };
}

function parseDuration(num, unit) {
  const mult = UNIT_SEC[String(unit || '').toLowerCase()];
  if (!mult || !(num > 0)) return null;
  return Math.round(num * mult);
}

/** Basic cron field: star, star/step, a, a-b, a,b,c, a-b/step. */
function cronField(spec, min, max) {
  const values = new Set();
  for (const part of String(spec).split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return null;
    const step = m[2] ? +m[2] : 1;
    if (step < 1) return null;
    let lo = min, hi = max;
    if (m[1] !== '*') {
      const bits = m[1].split('-').map(Number);
      lo = bits[0]; hi = bits.length > 1 ? bits[1] : bits[0];
      if (lo < min || hi > max || lo > hi) return null;
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values.size ? [...values].sort((a, b) => a - b) : null;
}

function parseCron(expr) {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const minute = cronField(f[0], 0, 59);
  const hour = cronField(f[1], 0, 23);
  const dom = cronField(f[2], 1, 31);
  const month = cronField(f[3], 1, 12);
  let dow = cronField(f[4], 0, 7);
  if (!minute || !hour || !dom || !month || !dow) return null;
  dow = [...new Set(dow.map((d) => (d === 7 ? 0 : d)))].sort((a, b) => a - b);
  return {
    kind: 'cron', minute, hour, dom, month, dow,
    domRestricted: f[2] !== '*', dowRestricted: f[4] !== '*',
  };
}

/**
 * Parse a schedule expression. Throws with a helpful message on
 * anything unrecognised. `now` is injectable for tests.
 */
function parseSchedule(expr, now) {
  const raw = String(expr || '').trim();
  const at = now || new Date();
  if (!raw) throw new Error('empty schedule expression');
  const low = raw.toLowerCase();
  let m;

  if ((m = /^in\s+(\d+(?:\.\d+)?)\s*([a-z]+)$/.exec(low))) {
    const sec = parseDuration(parseFloat(m[1]), m[2]);
    if (sec == null) throw new Error('unknown unit in "' + raw + '" (use s/m/h/d)');
    return { kind: 'once', expr: raw, at: new Date(at.getTime() + sec * 1000).toISOString() };
  }
  if ((m = /^every\s+(\d+(?:\.\d+)?)\s*([a-z]+)$/.exec(low))) {
    const sec = parseDuration(parseFloat(m[1]), m[2]);
    if (sec == null) throw new Error('unknown unit in "' + raw + '" (use s/m/h/d)');
    if (sec < MIN_INTERVAL_SEC) throw new Error('interval too small: minimum ' + MIN_INTERVAL_SEC + 's');
    return { kind: 'interval', expr: raw, intervalSec: sec, anchor: at.toISOString() };
  }
  if ((m = /^daily\s+(\d{1,2}:\d{2}(?::\d{2})?)$/.exec(low))) {
    const clock = parseClock(m[1]);
    if (!clock) throw new Error('bad time in "' + raw + '" (use HH:MM, 24h)');
    return { kind: 'daily', expr: raw, clock };
  }
  if ((m = /^weekly\s+(\S+)\s+(\d{1,2}:\d{2}(?::\d{2})?)$/.exec(low))) {
    const dow = WEEKDAYS[m[1]];
    const clock = parseClock(m[2]);
    if (dow === undefined) throw new Error('unknown weekday "' + m[1] + '" (mon..sun or Arabic day name)');
    if (!clock) throw new Error('bad time in "' + raw + '" (use HH:MM, 24h)');
    return { kind: 'weekly', expr: raw, dow, clock };
  }
  if ((m = /^cron\s+(.+)$/.exec(low))) {
    const cron = parseCron(m[1]);
    if (!cron) throw new Error('bad cron expression "' + m[1] + '" (5 fields: minute hour day-of-month month day-of-week)');
    return Object.assign(cron, { expr: raw });
  }
  if ((m = /^at\s+(.+)$/.exec(low))) {
    const rest = m[1].trim();
    const clock = parseClock(rest);
    if (clock) {
      const d = new Date(at);
      d.setHours(clock.hh, clock.mm, clock.ss, 0);
      if (d.getTime() <= at.getTime()) d.setDate(d.getDate() + 1);
      return { kind: 'once', expr: raw, at: d.toISOString() };
    }
    const dm = /^(\d{4}-\d{2}-\d{2})[ t](\d{1,2}:\d{2}(?::\d{2})?)$/.exec(rest);
    if (dm) {
      const c = parseClock(dm[2]);
      const [y, mo, da] = dm[1].split('-').map(Number);
      const d = new Date(y, mo - 1, da, c.hh, c.mm, c.ss);
      if (isNaN(d)) throw new Error('bad date in "' + raw + '"');
      return { kind: 'once', expr: raw, at: d.toISOString() };
    }
    const iso = new Date(rest);
    if (!isNaN(iso)) return { kind: 'once', expr: raw, at: iso.toISOString() };
    throw new Error('cannot parse time in "' + raw + '" (use at HH:MM or at YYYY-MM-DD HH:MM)');
  }
  throw new Error('unknown schedule "' + raw + '". Examples: "in 30m", "at 09:30", "daily 09:30", "every 2h", "weekly mon 09:30", "cron 30 9 * * 1"');
}

/**
 * Next fire time strictly after `from` (Date), or null when the
 * schedule is exhausted (one-time in the past).
 */
function nextRun(schedule, from) {
  const after = (from || new Date()).getTime();
  switch (schedule.kind) {
    case 'once': {
      const t = Date.parse(schedule.at);
      return t > after ? new Date(t) : null;
    }
    case 'interval': {
      const step = schedule.intervalSec * 1000;
      const anchor = Date.parse(schedule.anchor || new Date(after).toISOString());
      if (after < anchor) return new Date(anchor + step);
      const k = Math.floor((after - anchor) / step) + 1;
      return new Date(anchor + k * step);
    }
    case 'daily':
    case 'weekly': {
      for (let add = 0; add <= 8; add++) {
        const d = new Date(after);
        d.setDate(d.getDate() + add);
        d.setHours(schedule.clock.hh, schedule.clock.mm, schedule.clock.ss || 0, 0);
        if (schedule.kind === 'weekly' && d.getDay() !== schedule.dow) continue;
        if (d.getTime() > after) return d;
      }
      return null;
    }
    case 'cron': {
      // Minute-by-minute scan, up to ~1 year. Fine at this scale.
      const d = new Date(after);
      d.setSeconds(0, 0);
      d.setMinutes(d.getMinutes() + 1);
      for (let i = 0; i < 366 * 24 * 60; i++) {
        const domOk = schedule.dom.includes(d.getDate());
        const dowOk = schedule.dow.includes(d.getDay());
        // Standard cron: when both dom and dow are restricted, either matches.
        const dayOk = schedule.domRestricted && schedule.dowRestricted ? (domOk || dowOk) : (domOk && dowOk);
        if (schedule.minute.includes(d.getMinutes()) && schedule.hour.includes(d.getHours()) &&
            schedule.month.includes(d.getMonth() + 1) && dayOk) {
          return new Date(d);
        }
        d.setMinutes(d.getMinutes() + 1);
      }
      return null;
    }
    default:
      return null;
  }
}

/* ---------------- persistence ---------------- */

function agentHome() { return policy.agentConfigDir(); }
function jobsPath(home) { return path.join(home || agentHome(), 'jobs.json'); }
function pendingPath(home) { return path.join(home || agentHome(), 'pending.json'); }
function runsDir(home) { return path.join(home || agentHome(), 'runs'); }
function notifyPath(home) { return path.join(home || agentHome(), 'notify.json'); }
function daemonPidPath(home) { return path.join(home || agentHome(), 'scheduler.pid'); }
function daemonLogPath(home) { return path.join(home || agentHome(), 'scheduler.log'); }

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (_) { /* best effort */ }
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

function loadJobs(home) {
  const data = readJson(jobsPath(home), { version: 1, jobs: [] });
  return Array.isArray(data.jobs) ? data.jobs : [];
}
function saveJobs(jobs, home) { writeJsonAtomic(jobsPath(home), { version: 1, jobs }); }
function loadPending(home) {
  const data = readJson(pendingPath(home), { version: 1, pending: [] });
  return Array.isArray(data.pending) ? data.pending : [];
}
function savePending(pending, home) { writeJsonAtomic(pendingPath(home), { version: 1, pending }); }

function newId(prefix) {
  return prefix + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
}

/**
 * Create + persist a job.
 * input: {name, expr|schedule, task, ops, dir, missedPolicy,
 *         missedGraceSec, scope:{autoApproveWrite,
 *         allowedActions[], allowedPaths[]}, rememberResult}
 */
function addJob(input, opts) {
  opts = opts || {};
  const now = opts.now || new Date();
  const schedule = input.schedule || parseSchedule(input.expr, now);
  const first = schedule.kind === 'once'
    ? new Date(Date.parse(schedule.at))
    : nextRun(schedule, now);
  if (!first || isNaN(first)) throw new Error('schedule has no future run: ' + (input.expr || schedule.kind));
  if (schedule.kind === 'once' && first.getTime() <= now.getTime()) {
    throw new Error('one-time job is in the past: ' + first.toISOString());
  }
  if (!input.task && !(Array.isArray(input.ops) && input.ops.length)) {
    throw new Error('job needs a task (natural language) or ops (fixed action list)');
  }
  const scope = input.scope || {};
  const job = {
    id: newId('job'),
    name: input.name || (input.task ? String(input.task).slice(0, 60) : 'ops job'),
    task: input.task || null,
    ops: Array.isArray(input.ops) ? input.ops : null,
    dir: path.resolve(input.dir || process.cwd()),
    schedule,
    expr: schedule.expr || input.expr || schedule.kind,
    nextRunAt: first.toISOString(),
    lastRunAt: null,
    lastStatus: null,
    runCount: 0,
    enabled: true,
    missedPolicy: input.missedPolicy === 'skip' ? 'skip' : 'run-once',
    missedGraceSec: Number.isFinite(input.missedGraceSec) ? input.missedGraceSec : DEFAULT_GRACE_SEC,
    scope: {
      autoApproveWrite: !!scope.autoApproveWrite,
      allowedActions: Array.isArray(scope.allowedActions) ? scope.allowedActions : [],
      allowedPaths: (Array.isArray(scope.allowedPaths) ? scope.allowedPaths : [])
        .map((p) => path.resolve(String(p).replace(/^~(?=$|\/)/, os.homedir()))),
    },
    rememberResult: !!input.rememberResult,
    createdAt: now.toISOString(),
  };
  const jobs = loadJobs(opts.home);
  jobs.push(job);
  saveJobs(jobs, opts.home);
  return job;
}

function removeJob(idOrName, home) {
  const jobs = loadJobs(home);
  const kept = jobs.filter((j) => j.id !== idOrName && j.name !== idOrName);
  if (kept.length === jobs.length) return null;
  saveJobs(kept, home);
  return jobs.find((j) => j.id === idOrName || j.name === idOrName);
}

function findJob(idOrName, home) {
  return loadJobs(home).find((j) => j.id === idOrName || j.name === idOrName) || null;
}

function updateJob(id, patch, home) {
  const jobs = loadJobs(home);
  const job = jobs.find((j) => j.id === id);
  if (!job) return null;
  Object.assign(job, patch);
  saveJobs(jobs, home);
  return job;
}

/* ---------------- pending (queued critical/write) ---------------- */

function queuePending(entry, home) {
  const pending = loadPending(home);
  // Args are stored so approval can execute later; secrets are
  // stripped and such an entry becomes non-executable.
  const raw = JSON.stringify(entry.args || {});
  const { text: safeRaw, redactions } = redactSecrets(raw);
  let args = entry.args || {};
  try { args = JSON.parse(safeRaw); } catch (_) { args = {}; }
  const item = {
    id: newId('pend'),
    jobId: entry.jobId || null,
    jobName: entry.jobName || null,
    runId: entry.runId || null,
    action: entry.action,
    tier: entry.tier,
    args,
    dir: entry.dir || process.cwd(),
    reason: entry.reason || 'needs user confirmation (background policy)',
    executable: redactions === 0,
    queuedAt: new Date().toISOString(),
    status: 'pending',
  };
  pending.push(item);
  savePending(pending, home);
  return item;
}

/** Approve a queued action: execute it once, with the user as approver. */
async function approvePending(id, opts) {
  opts = opts || {};
  const pending = loadPending(opts.home);
  const item = pending.find((p) => p.id === id && p.status === 'pending');
  if (!item) throw new Error('no pending action with id ' + id);
  if (!item.executable) throw new Error('queued action had secrets stripped and cannot be executed — run it manually');
  if (policy.isKilled()) throw new Error('kill switch is ON — re-enable with: forge agent on');
  const audit = opts.audit || createAudit(opts.auditPath);
  let result;
  if (item.action === 'memory.remember' || item.action === 'memory.forget') {
    const memory = opts.memory || new Memory({ audit });
    result = item.action === 'memory.remember'
      ? memory.remember(item.args.text, { daily: !!item.args.daily, source: 'pending-approval' })
      : memory.forget(item.args.query);
    result = { ok: true, result };
  } else {
    const exec = opts.executor || new Executor({
      sandboxDir: item.dir, audit, confirm: async () => true, dryOpen: !!opts.dryOpen,
    });
    result = await exec.execute(item.action, item.args);
    await exec.closeBrowser();
  }
  item.status = result.ok ? 'approved-executed' : 'approved-failed';
  item.resolvedAt = new Date().toISOString();
  savePending(pending, opts.home);
  audit.record({ action: 'schedule.pending.approve', tier: item.tier, approval: 'approved',
    args: { id: item.id, queuedAction: item.action }, result: result.ok ? 'executed' : 'failed: ' + (result.error || result.reason || '') });
  return { item, result };
}

function rejectPending(id, opts) {
  opts = opts || {};
  const pending = loadPending(opts.home);
  const item = pending.find((p) => p.id === id && p.status === 'pending');
  if (!item) throw new Error('no pending action with id ' + id);
  item.status = 'rejected';
  item.resolvedAt = new Date().toISOString();
  savePending(pending, opts.home);
  (opts.audit || createAudit(opts.auditPath)).record({
    action: 'schedule.pending.reject', tier: item.tier, approval: 'denied',
    args: { id: item.id, queuedAction: item.action }, result: 'rejected by user',
  });
  return item;
}

/* ---------------- background approval policy ---------------- */

/**
 * The confirm() handed to the executor/loop in the background.
 * Returns true only for write actions inside the pre-approved
 * scope; everything else is queued and returns false, so the
 * executor blocks it and audits the denial. Critical NEVER
 * returns true here.
 */
function backgroundConfirm(job, ctx) {
  ctx = ctx || {};
  return async (action, preview, tier) => {
    const scope = job.scope || {};
    const inScope = tier === 'write' &&
      (scope.autoApproveWrite || (scope.allowedActions || []).includes(action));
    // Path scope: when allowedPaths is set, writes must land inside
    // the job dir or an allowed path. Preview carries the path line.
    let pathOk = true;
    if (inScope && (scope.allowedPaths || []).length) {
      const m = /\n\s+(?:path|to):\s+(\S.*)/.exec(preview || '');
      if (m) {
        const target = policy.realResolve(path.isAbsolute(m[1].trim()) ? m[1].trim() : path.join(job.dir, m[1].trim()));
        const roots = [job.dir].concat(scope.allowedPaths).map((r) => policy.realResolve(r));
        pathOk = roots.some((r) => policy.isInside(r, target));
      }
    }
    if (inScope && pathOk) return true;
    const item = queuePending({
      jobId: job.id, jobName: job.name, runId: ctx.runId,
      action, tier, dir: job.dir,
      args: ctx.lastArgs && ctx.lastArgs.action === action ? ctx.lastArgs.args : { preview },
      reason: tier === 'critical'
        ? 'critical action — never auto-approved in the background'
        : 'write action outside the job pre-approved scope',
    }, ctx.home);
    if (ctx.queued) ctx.queued.push(item);
    if (ctx.log) ctx.log('QUEUED for your confirmation [' + item.id + ']: ' + action + ' (' + tier + ') — approve: forge agent schedule approve ' + item.id);
    return false;
  };
}

/* ---------------- running a job ---------------- */

async function notify(summary, opts) {
  opts = opts || {};
  const cfg = readJson(notifyPath(opts.home), {});
  const webhook = process.env.REFLEX_AGENT_WEBHOOK_URL || cfg.webhookUrl || null;
  const tgToken = process.env.REFLEX_TELEGRAM_BOT_TOKEN || null; // env only, never on disk
  const tgChat = process.env.REFLEX_TELEGRAM_CHAT_ID || cfg.telegramChatId || null;
  const text = redactSecrets(summary).text;
  const sent = [];
  const fetchFn = opts.fetch || (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) return sent;
  const post = async (url, body) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const r = await fetchFn(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: ctrl.signal,
      });
      return r && (r.ok || (r.status >= 200 && r.status < 300));
    } finally { clearTimeout(timer); }
  };
  if (webhook) {
    try { if (await post(webhook, { source: 'reflex-agent-scheduler', text })) sent.push('webhook'); }
    catch (_) { /* notification failure never fails the job */ }
  }
  if (tgToken && tgChat) {
    try {
      if (await post('https://api.telegram.org/bot' + tgToken + '/sendMessage',
        { chat_id: tgChat, text: text.slice(0, 4000) })) sent.push('telegram');
    } catch (_) { /* same */ }
  }
  return sent;
}

/**
 * Execute one job now. opts: {home, audit, memory, api, runner,
 * now, trigger, dryOpen, fetch, executorFactory}
 * `runner(job, ctx)` is injectable for tests; the default runs
 * ops deterministically or the desktop loop for a task.
 */
async function runJob(job, opts) {
  opts = opts || {};
  const home = opts.home;
  const startedAt = (opts.now || new Date()).toISOString();
  const runId = newId('run');
  const lines = [];
  const log = (s) => lines.push('[' + new Date().toISOString() + '] ' + s);
  const audit = opts.audit || createAudit(opts.auditPath);
  const memory = opts.memory || new Memory({ audit });
  const queued = [];
  let status = 'ok';
  let message = '';

  log('job ' + job.id + ' "' + job.name + '" trigger=' + (opts.trigger || 'manual') + ' dir=' + job.dir);

  if (policy.isKilled()) {
    status = 'blocked-kill-switch';
    message = 'kill switch is ON — nothing ran';
    log(message);
  } else {
    const ctx = { runId, home, queued, log, lastArgs: null };
    const confirm = backgroundConfirm(job, ctx);
    try {
      if (opts.runner) {
        const r = await opts.runner(job, { confirm, log, memory, audit, queued, runId });
        status = r && r.ok === false ? 'failed' : 'ok';
        message = (r && r.message) || '';
      } else if (Array.isArray(job.ops) && job.ops.length) {
        const exec = new Executor({
          sandboxDir: job.dir, audit, confirm, dryOpen: !!opts.dryOpen,
        });
        let failures = 0;
        for (const raw of job.ops) {
          const action = String(raw.op || '');
          ctx.lastArgs = { action, args: raw };
          if (policy.isKilled()) { failures++; log('BLOCKED ' + action + ': kill switch'); break; }
          if (action === 'memory.remember' || action === 'memory.forget') {
            // Memory writes are write-tier: same background policy.
            const ok = await confirm(action, action + ' [write]', 'write');
            if (!ok) { failures++; log('BLOCKED ' + action + ': queued for confirmation'); continue; }
            const r = action === 'memory.remember'
              ? memory.remember(raw.text, { daily: !!raw.daily, source: 'scheduled-job:' + job.id })
              : memory.forget(raw.query);
            log('OK ' + action + ' -> ' + JSON.stringify(r).slice(0, 300));
            continue;
          }
          const r = await exec.execute(action, raw);
          if (r.ok) log('OK ' + action + ' -> ' + JSON.stringify(r.result).slice(0, 300));
          else { failures++; log((r.blocked ? 'BLOCKED ' : 'ERR ') + action + ' -> ' + (r.reason || r.error)); }
        }
        await exec.closeBrowser();
        status = failures ? (queued.length ? 'partial-queued' : 'failed') : 'ok';
        message = failures ? failures + ' op(s) did not run' : 'all ops done';
      } else if (job.task) {
        if (!opts.api) throw new Error('no Reflex API client available (pair first: forge pair)');
        const { runDesktopTask } = require('./loop');
        const r = await runDesktopTask({
          api: opts.api, dir: job.dir, task: job.task,
          maxIter: job.maxIter || 6, confirm, autoYes: false,
          memory, out: log,
        });
        status = r.ok ? 'ok' : (queued.length ? 'partial-queued' : 'failed');
        message = r.message || r.reason || '';
      } else {
        throw new Error('job has neither task nor ops');
      }
    } catch (e) {
      status = 'failed';
      message = e.message;
      log('ERROR ' + e.message);
    }
  }

  const finishedAt = new Date().toISOString();
  const summaryText = 'Reflex scheduled job "' + job.name + '" (' + job.id + '): ' + status +
    (message ? ' — ' + message : '') +
    (queued.length ? ' — ' + queued.length + ' action(s) queued for your confirmation' : '');
  log('result: ' + summaryText);

  // Report files: per-run log + json, rolling SUMMARY.md.
  const dir = runsDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logFile = path.join(dir, runId + '.log');
  const jsonFile = path.join(dir, runId + '.json');
  fs.writeFileSync(logFile, lines.join('\n') + '\n', { mode: 0o600 });
  const report = {
    runId, jobId: job.id, jobName: job.name, trigger: opts.trigger || 'manual',
    startedAt, finishedAt, status, message,
    queued: queued.map((q) => ({ id: q.id, action: q.action, tier: q.tier })),
    logFile, summary: summaryText,
  };
  writeJsonAtomic(jsonFile, report);
  fs.appendFileSync(path.join(dir, 'SUMMARY.md'),
    '- [' + finishedAt + '] ' + redactSecrets(summaryText).text + ' (log: ' + runId + '.log)\n', { mode: 0o600 });

  audit.record({
    action: 'schedule.run', tier: 'write',
    approval: status === 'blocked-kill-switch' ? 'blocked' : 'approved',
    args: { jobId: job.id, runId, trigger: report.trigger },
    result: summaryText.slice(0, 300),
  });

  if (job.rememberResult && status !== 'blocked-kill-switch') {
    try { memory.remember('Scheduled job "' + job.name + '" ran: ' + status + (message ? ' — ' + message : ''), { daily: true, source: 'scheduler' }); }
    catch (e) { log('memory note failed: ' + e.message); }
  }

  report.notified = await notify(summaryText, { home, fetch: opts.fetch });
  report.jsonFile = jsonFile;
  return report;
}

/** Advance a job after a fire/skip decision; returns the patch. */
function advance(job, now) {
  if (job.schedule.kind === 'once') {
    return { enabled: false, nextRunAt: null, lastStatus: job.lastStatus };
  }
  const next = nextRun(job.schedule, now);
  return { nextRunAt: next ? next.toISOString() : null, enabled: !!next };
}

/**
 * One scheduler pass: fire every due job (respecting missed
 * policy + kill switch + no-overlap). Returns run reports and
 * skip records. opts: {home, now, runner, api, audit, memory,
 * running:Set, log}
 */
async function tick(opts) {
  opts = opts || {};
  const now = opts.now || new Date();
  const log = opts.log || (() => {});
  const results = [];
  if (policy.isKilled()) {
    log('scheduler: kill switch ON — nothing fires');
    return { killed: true, results };
  }
  const running = opts.running || new Set();
  for (const job of loadJobs(opts.home)) {
    if (!job.enabled || !job.nextRunAt) continue;
    const dueAt = Date.parse(job.nextRunAt);
    if (dueAt > now.getTime()) continue;
    if (running.has(job.id)) { log('scheduler: ' + job.id + ' still running — skipping this pass'); continue; }
    const lateSec = Math.floor((now.getTime() - dueAt) / 1000);
    const missed = lateSec > (job.missedGraceSec != null ? job.missedGraceSec : DEFAULT_GRACE_SEC);
    if (missed && job.missedPolicy === 'skip') {
      const patch = Object.assign(advance(job, now), { lastStatus: 'skipped-missed', lastRunAt: now.toISOString() });
      updateJob(job.id, patch, opts.home);
      (opts.audit || createAudit(opts.auditPath)).record({
        action: 'schedule.skip-missed', tier: 'read', approval: 'auto',
        args: { jobId: job.id, lateSec }, result: 'missed by ' + lateSec + 's, policy=skip, next=' + patch.nextRunAt,
      });
      log('scheduler: skipped missed job "' + job.name + '" (late ' + lateSec + 's, policy skip)');
      results.push({ jobId: job.id, status: 'skipped-missed', lateSec });
      continue;
    }
    running.add(job.id);
    try {
      const report = await runJob(job, Object.assign({}, opts, {
        now, trigger: missed ? 'missed-run-once' : 'scheduled',
      }));
      const advanceFrom = new Date(Math.max(now.getTime(), Date.now()));
      const patch = Object.assign(advance(job, opts.now ? now : advanceFrom), {
        lastRunAt: now.toISOString(), lastStatus: report.status,
        runCount: (job.runCount || 0) + 1,
      });
      updateJob(job.id, patch, opts.home);
      results.push(report);
    } finally {
      running.delete(job.id);
    }
  }
  return { killed: false, results };
}

/**
 * Foreground daemon loop. Resolves when shouldStop() says so or
 * after maxTicks (tests). Kill switch is honoured every pass —
 * the loop stays alive but fires nothing while it is on.
 */
async function daemon(opts) {
  opts = opts || {};
  const intervalMs = Math.max(250, (opts.intervalSec || 15) * 1000);
  const log = opts.log || ((s) => console.log(s));
  const running = new Set();
  let ticks = 0;
  let stopped = false;
  const stop = () => { stopped = true; };
  if (opts.handleSignals !== false) {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
  log('Reflex scheduler daemon — checking every ' + (intervalMs / 1000) + 's. Ctrl+C to stop. Kill switch: forge agent off');
  while (!stopped) {
    try {
      const { killed, results } = await tick(Object.assign({}, opts, { running, log }));
      for (const r of results) {
        if (r.summary) log(r.summary);
      }
      if (killed) log('scheduler: kill switch ON — idle');
    } catch (e) {
      log('scheduler tick error: ' + e.message);
    }
    ticks++;
    if (opts.maxTicks && ticks >= opts.maxTicks) break;
    if (opts.shouldStop && opts.shouldStop()) break;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, intervalMs);
      if (opts.unrefTimer) t.unref();
    });
  }
  log('Reflex scheduler daemon stopped.');
  return { ticks };
}

function daemonStatus(home) {
  const pidFile = daemonPidPath(home);
  try {
    const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    if (!pid) return { running: false };
    process.kill(pid, 0);
    return { running: true, pid, pidFile, logFile: daemonLogPath(home) };
  } catch (_) {
    return { running: false, pidFile, logFile: daemonLogPath(home) };
  }
}

module.exports = {
  parseSchedule, nextRun, parseCron, cronField,
  addJob, removeJob, findJob, updateJob, loadJobs, saveJobs,
  loadPending, savePending, queuePending, approvePending, rejectPending,
  backgroundConfirm, runJob, tick, daemon, daemonStatus, notify,
  jobsPath, pendingPath, runsDir, notifyPath, daemonPidPath, daemonLogPath,
  writeJsonAtomic, readJson, DEFAULT_GRACE_SEC,
  // re-exported for CLI/tests
  redact,
};
