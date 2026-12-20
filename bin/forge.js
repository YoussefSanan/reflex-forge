#!/usr/bin/env node
'use strict';
/**
 * forge — Reflex Code CLI.
 *
 *   forge                   interactive session (REPL) in this project
 *   reflex login             sign in via your browser (device code) — recommended
 *   reflex pair [key]        store + verify your Reflex API key manually (rfx_...)
 *   reflex whoami            show the paired plan / balance / Reflex Code gate
 *   reflex unpair            remove the stored key from this machine
 *   reflex init              scaffold a REFLEX.md project-memory file
 *   reflex run "<task>"      autonomous plan -> write -> test -> fix loop
 *       --dir <path>        project folder (default: current directory)
 *       --cmd "<command>"   test/build command (default: auto-detect, any language)
 *       --max <n>           max loop iterations (default: 5)
 *       --mode <m>          permissions: ask | auto | read-only
 *       --dry               print the model's ops without applying them
 *       --no-git            skip the pre-run git checkpoint
 *
 * The key is read from the argument, $FORGE_API_KEY, or a hidden
 * prompt — in that order — and is never printed or logged.
 */
const path = require('path');
const config = require('../lib/config');
const { createClient, DEFAULT_BASE } = require('../lib/api');
const { runTask } = require('../lib/loop');
const { promptHidden, promptLine } = require('../lib/prompt');
const { scaffoldReflexMd, loadReflexMd, rememberTestCommand } = require('../lib/reflexmd');
const langs = require('../lib/langs');
const entitlement = require('../lib/entitlement');
const { MODES } = require('../lib/permissions');
const { startRepl } = require('../lib/repl');
const { deviceLogin } = require('../lib/device');
const agentPolicy = require('../lib/agent/policy');
const { createAudit } = require('../lib/agent/audit');
const { runDesktopTask } = require('../lib/agent/loop');
const scheduler = require('../lib/agent/scheduler');
const { Memory } = require('../lib/agent/memory');
const { DesktopController } = require('../lib/agent/desktop');
const remote = require('../lib/agent/remote');
// Windows cmd defaults to a legacy codepage: Arabic prints as ?????.
// Switch the console to UTF-8 before anything is printed.
if (process.platform === 'win32') {
  try { require('child_process').execSync('chcp 65001 >nul', { stdio: 'inherit' }); } catch (e) { /* keep going */ }
  try { process.stdout.setDefaultEncoding('utf8'); process.stderr.setDefaultEncoding('utf8'); } catch (e) { /* keep going */ }
}
const fs = require('fs');
const { spawn } = require('child_process');

function usage() {
  console.log([
    'Reflex Code - your work, delivered ready',
    'The autonomous coding agent for Reflex AI',
    '',
    '  reflex                  interactive session (REPL) in this project',
    '  reflex login             sign in via your browser (device code)',
    '      --no-open           print the approval URL instead of opening it',
    '  reflex pair [key]        store + verify your Reflex API key (rfx_...)',
    '  reflex whoami            show the paired plan / balance',
    '  reflex unpair            remove the stored key from this machine',
    '  reflex init              create a REFLEX.md project-memory file',
    '  reflex run "<task>"      plan -> write -> test -> fix, in this project',
    '      --dir <path>        project folder (default: current directory)',
    '      --cmd "<command>"   test/build command (default: auto-detect, any language)',
    '      --max <n>           max loop iterations (default: 5)',
    '      --mode <m>          permissions: ask | auto | read-only',
    '                          (default: ask on a terminal, auto when piped)',
    '      --dry               print ops without applying them',
    '      --no-git            skip the pre-run git checkpoint',
    '      --desktop           desktop agent: files/apps/browser on this',
    '                          machine, approval-gated + audit-logged',
    '      --yes               pre-approve write-tier desktop actions',
    '                          (critical actions still ask every time)',
    '  reflex agent status      desktop agent: kill switch, grants, audit',
    '  reflex agent grant <dir> [--read]   allow a folder outside the sandbox',
    '  reflex agent revoke <dir>           remove that grant',
    '  reflex agent audit [n]   last n audit-log entries',
    '  reflex agent off|on      kill switch for all desktop actions',
    '  reflex agent desktop     mouse/keyboard/window backend status',
    '                          (input actions are critical: approve each)',
    '  reflex agent schedule list',
    '  reflex agent schedule add "<when>" "<task>" [--name x] [--dir path]',
    '      when: "in 30m" | "at 09:30" | "daily 09:30" | "every 2h" |',
    '            "weekly mon 09:30" | "cron 30 9 * * 1"',
    '      --allow-write       pre-approve write actions in the sandbox',
    '      --allow-action a,b  pre-approve only these write actions',
    '      --allow-path <dir>  writes must stay in job dir / this dir',
    '      --missed run-once|skip   missed-job policy (default run-once)',
    '      --ops \'<json>\'      fixed ops instead of a model task',
    '      (critical actions are NEVER auto-approved in background;',
    '       they queue — see: reflex agent schedule pending)',
    '  reflex agent schedule remove|run-now <job-id>',
    '  reflex agent schedule daemon [--interval 15] [--detach|--once]',
    '  reflex agent schedule daemon-stop|daemon-status',
    '  reflex agent schedule pending|approve <id>|reject <id>',
    '  reflex agent schedule notify --webhook <url>|--telegram-chat <id>|--show',
    '  reflex agent memory show|path|stats',
    '  reflex agent memory remember "<text>" [--daily]',
    '  reflex agent memory forget "<query>" | forget --all',
    '  reflex agent memory search "<query>"',
    '  reflex connect           zero-friction: auto-link (one browser approval) + stay connected, auto-reconnect',
    '  reflex agent remote auto-link [--no-open]  link automatically; valid link reconnects as same device',
    '  reflex agent remote run  auto-link + serve with automatic reconnection (Windows Startup entry)',
    '  reflex agent remote pair [--name x] [--force]  link this machine as a Reflex device',
    '  reflex agent remote serve [--dir path]  receive tasks from Reflex (approval-gated)',
    '  reflex agent remote status|unlink     device link state / remove the token',
    '  reflex agent remote doctor            honest link diagnosis + next step (no secrets)',
    '  reflex doctor                         same as: reflex agent remote doctor',
    '',
    'Reflex Code is included with the monthly Reflex Prime / Reflex Apex plans;',
    'the free Reflex plan includes a monthly trial of Reflex Code actions.',
    'Sign in: `reflex login` opens your browser — approve the code while',
    'signed in to Reflex (or in the Android app), and you are paired.',
  ].join('\n'));
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry') flags.dry = true;
    else if (a === '--no-git') flags.noGit = true;
    else if (a === '--dir') flags.dir = args[++i];
    else if (a === '--cmd') flags.cmd = args[++i];
    else if (a === '--max') flags.max = parseInt(args[++i], 10);
    else if (a === '--resume') flags.resume = true;
    else if (a === '--timeout') flags.timeoutSec = parseInt(args[++i], 10);
    else if (a === '--mode') flags.mode = args[++i];
    else if (a === '--base') flags.base = args[++i];
    else if (a === '--desktop') flags.desktop = true;
    else if (a === '--yes') flags.yes = true;
    else if (a === '--read') flags.read = true;
    else if (a === '--name') flags.name = args[++i];
    else if (a === '--missed') flags.missed = args[++i];
    else if (a === '--ops') flags.ops = args[++i];
    else if (a === '--allow-write') flags.allowWrite = true;
    else if (a === '--allow-action') flags.allowAction = args[++i];
    else if (a === '--allow-path') (flags.allowPaths = flags.allowPaths || []).push(args[++i]);
    else if (a === '--remember-result') flags.rememberResult = true;
    else if (a === '--interval') flags.interval = parseInt(args[++i], 10);
    else if (a === '--detach') flags.detach = true;
    else if (a === '--once') flags.once = true;
    else if (a === '--daily') flags.daily = true;
    else if (a === '--all') flags.all = true;
    else if (a === '--webhook') flags.webhook = args[++i];
    else if (a === '--telegram-chat') flags.telegramChat = args[++i];
    else if (a === '--show') flags.show = true;
    else if (a === '--force') flags.force = true;
    else positional.push(a);
  }
  return { flags, positional };
}

/** Verify a key against the API and store it (shared by pair
 * and login). Exits the process on failure. */
async function finishPairing(key, apiBase) {
  const api = createClient({ apiKey: key, apiBase });
  let me;
  try {
    me = await api.me();
  } catch (e) {
    console.error('Pairing failed: ' + e.message);
    process.exit(1);
  }
  const p = config.save({
    apiKey: key,
    apiBase,
    plan: me.plan,
    planKey: me.planKey,
    pairedAt: new Date().toISOString(),
  });
  console.log('Paired ✓');
  console.log('  plan   : ' + me.plan + ' (' + me.planKey + ')');
  console.log('  balance: ' + me.tokenBalance + ' tokens, daily allowance left: ' + me.allowanceLeft);
  console.log('  stored : ' + p + ' (permissions 600 — the key is never printed or logged)');
}

async function cmdPair(args) {
  const { flags, positional } = parseFlags(args);
  let key = positional[0] || process.env.FORGE_API_KEY || '';
  if (!key) key = await promptHidden('Paste your Reflex API key (rfx_...): ');
  if (!key || !key.startsWith('rfx_')) {
    console.error('That does not look like a Reflex API key (it should start with rfx_).');
    process.exit(2);
  }
  await finishPairing(key, flags.base || DEFAULT_BASE);
}

async function cmdLogin(args) {
  const { flags } = parseFlags(args);
  const apiBase = flags.base || DEFAULT_BASE;
  let result;
  try {
    result = await deviceLogin({
      apiBase,
      open: !args.includes('--no-open'),
      log: (s) => console.log(s),
    });
  } catch (e) {
    console.error('Login failed: ' + e.message);
    console.error('Fallback: create a key in Reflex → API keys, then run: reflex pair');
    process.exit(1);
  }
  console.log('Approved ✓ — key received (' + result.keyPrefix + '…). Verifying…');
  await finishPairing(result.apiKey, apiBase);
}

async function cmdWhoami() {
  const cfg = config.load();
  if (!cfg) { console.error('Not paired. Run: reflex pair'); process.exit(2); }
  const api = createClient(cfg);
  try {
    const me = await api.me();
    console.log('plan   : ' + me.plan + ' (' + me.planKey + ')');
    console.log('balance: ' + me.tokenBalance + ' tokens, daily allowance left: ' + me.allowanceLeft);
    console.log('api    : ' + api.base);
    const gate = entitlement.evaluate(me, cfg);
    console.log('code   : ' + (gate.kind === 'subscription'
      ? 'included with your monthly plan'
      : 'free-plan trial — ' + gate.trialLeft + ' action(s) left this month'));
  } catch (e) {
    console.error('Could not verify the stored key: ' + e.message);
    process.exit(1);
  }
}

async function cmdRun(args) {
  const { flags, positional } = parseFlags(args);
  const task = positional.join(' ').trim();
  if (!task) { console.error('Usage: reflex run "<task>"'); process.exit(2); }
  const cfg = config.load();
  if (!cfg) { console.error('Not paired. Run: reflex pair'); process.exit(2); }
  const api = createClient(cfg);
  const dir = path.resolve(flags.dir || process.cwd());

  // Subscription gate (free plan = monthly trial of Forge actions).
  let gate = null;
  try {
    const me = await api.me();
    gate = entitlement.evaluate(me, cfg);
  } catch (e) {
    console.error('Could not verify your plan: ' + e.message);
    process.exit(1);
  }
  if (!flags.dry && !gate.entitled) {
    console.error(gate.message || 'Reflex Code is not included in your current plan.');
    process.exit(3);
  }
  if (gate.kind === 'trial' && gate.message) console.log(gate.message);

  // Permission mode: explicit flag wins; else ask on a TTY, auto when piped.
  let mode = flags.mode && MODES.includes(flags.mode) ? flags.mode : null;
  if (!mode) mode = process.stdin.isTTY ? 'ask' : 'auto';
  const confirm = mode === 'ask'
    ? async (op, preview) => {
        console.log('\n' + preview);
        const a = await promptLine('Apply this change? [y/N] ');
        return /^y(es)?$/i.test(a);
      }
    : null;

  if (flags.desktop) {
    if (agentPolicy.isKilled()) {
      console.error('Desktop agent kill switch is ON. Re-enable with: reflex agent on');
      process.exit(3);
    }
    const confirmDesktop = async (action, preview, tier) => {
      console.log('\n' + preview);
      const q = tier === 'critical'
        ? 'CRITICAL action — type yes to approve: '
        : 'Approve this action? [y/N] ';
      const a = await promptLine(q);
      return tier === 'critical' ? /^yes$/i.test(a) : /^y(es)?$/i.test(a);
    };
    const result = await runDesktopTask({
      api, dir, task,
      maxIter: Number.isFinite(flags.max) && flags.max > 0 ? flags.max : 6,
      confirm: process.stdin.isTTY ? confirmDesktop : null,
      autoYes: !!flags.yes,
      onApiCall: gate.kind === 'trial' ? (n) => entitlement.recordActions(cfg, n) : null,
    });
    console.log('');
    console.log('=== summary ===');
    console.log('result    : ' + (result.ok ? 'COMPLETE' : 'NOT COMPLETE (' + (result.reason || 'see log') + ')'));
    if (result.message) console.log('message   : ' + result.message);
    process.exit(result.ok ? 0 : 1);
  }

  // No detectable test command? Ask once and remember it in REFLEX.md.
  if (!flags.cmd && process.stdin.isTTY && !flags.dry) {
    const md = loadReflexMd(dir);
    if (!langs.detectTestCommand(dir, null, md ? md.testCommand : null)) {
      const ans = await promptLine('No test command detected for this project. Enter one to remember it in REFLEX.md (or press Enter to skip): ');
      if (ans) rememberTestCommand(dir, ans);
    }
  }

  const result = await runTask({
    api,
    dir,
    task,
    cmd: flags.cmd,
    maxIter: Number.isFinite(flags.max) && flags.max > 0 ? flags.max : 8,
    dry: !!flags.dry,
    useGit: !flags.noGit,
    mode,
    confirm,
    resume: !!flags.resume,
    testTimeoutMs: Number.isFinite(flags.timeoutSec) && flags.timeoutSec > 0
      ? Math.min(flags.timeoutSec, 1800) * 1000 : null,
    onApiCall: gate.kind === 'trial' ? (n) => entitlement.recordActions(cfg, n) : null,
  });
  console.log('');
  console.log('=== summary ===');
  console.log('result    : ' + (result.ok ? 'COMPLETE' : 'NOT COMPLETE (' + (result.reason || 'see log') + ')'));
  console.log('iterations: ' + result.iterations + ', api calls: ' + result.apiCalls);
  console.log('changed   : ' + (result.changed.length ? result.changed.join(', ') : '(nothing)'));
  if (result.lastTest) console.log('tests     : `' + result.lastTest.cmd + '` ' +
    (result.lastTest.timedOut ? 'TIMED OUT (not a test verdict)' : 'exit ' + result.lastTest.code));
  console.log(result.ok
    ? 'خلصت واتأكدت: ' + (result.changed.length ? 'غيّرت ' + result.changed.join(', ') : 'مافيش ملفات اتغيرت') +
      (result.lastTest ? '، والاختبارات ' + (result.lastTest.code === 0 && !result.lastTest.timedOut ? 'نجحت' : 'مش مؤكدة') : '، ومافيش أمر اختبار أتحقق بيه') + '.'
    : 'مكملتش المرة دي — شغّل نفس الأمر مع --resume وأنا أكمل من حيث وقفت من غير ما أعيد الشغل.');
  process.exit(result.ok ? 0 : 1);
}

function schedulerApi() {
  const cfg = config.load();
  return cfg ? createClient(cfg) : null;
}

async function cmdSchedule(args) {
  const [sub, ...rest] = args;
  const { flags, positional } = parseFlags(rest);
  switch (sub) {
    case 'list': {
      const jobs = scheduler.loadJobs();
      if (!jobs.length) { console.log('(no scheduled jobs) add one: reflex agent schedule add "daily 09:30" "<task>"'); return; }
      for (const j of jobs) {
        console.log(j.id + '  ' + (j.enabled ? 'enabled ' : 'disabled') + '  ' + j.expr +
          '  next: ' + (j.nextRunAt || '-') + '  last: ' + (j.lastStatus || '-') +
          '  missed: ' + j.missedPolicy + '  "' + j.name + '"');
      }
      const st = scheduler.daemonStatus();
      console.log('daemon: ' + (st.running ? 'running (pid ' + st.pid + ')' : 'not running — start: reflex agent schedule daemon --detach'));
      const pend = scheduler.loadPending().filter((x) => x.status === 'pending');
      if (pend.length) console.log('pending confirmations: ' + pend.length + ' — reflex agent schedule pending');
      return;
    }
    case 'add': {
      const [expr, ...taskParts] = positional;
      if (!expr || (!taskParts.length && !flags.ops)) {
        console.error('Usage: reflex agent schedule add "<when>" "<task>" [--allow-write] [--missed run-once|skip]');
        process.exit(2);
      }
      let ops = null;
      if (flags.ops) {
        try { ops = JSON.parse(flags.ops); } catch (e) { console.error('--ops is not valid JSON: ' + e.message); process.exit(2); }
        if (!Array.isArray(ops)) { console.error('--ops must be a JSON array'); process.exit(2); }
      }
      const job = scheduler.addJob({
        name: flags.name, expr, task: taskParts.join(' ') || null, ops,
        dir: flags.dir || process.cwd(),
        missedPolicy: flags.missed, rememberResult: flags.rememberResult,
        scope: {
          autoApproveWrite: !!flags.allowWrite,
          allowedActions: flags.allowAction ? flags.allowAction.split(',').map((x) => x.trim()).filter(Boolean) : [],
          allowedPaths: flags.allowPaths || [],
        },
      });
      console.log('Scheduled ' + job.id + ' "' + job.name + '"');
      console.log('  when : ' + job.expr + ' — next run ' + job.nextRunAt);
      console.log('  dir  : ' + job.dir);
      console.log('  scope: write ' + (job.scope.autoApproveWrite ? 'pre-approved in sandbox'
        : job.scope.allowedActions.length ? 'pre-approved for ' + job.scope.allowedActions.join(',')
        : 'NOT pre-approved (writes will queue for you)') + '; critical always queues');
      console.log('  jobs : ' + scheduler.jobsPath());
      return;
    }
    case 'remove': {
      if (!positional[0]) { console.error('Usage: reflex agent schedule remove <job-id>'); process.exit(2); }
      const removed = scheduler.removeJob(positional[0]);
      console.log(removed ? 'Removed ' + removed.id + ' "' + removed.name + '"' : 'No such job: ' + positional[0]);
      if (!removed) process.exit(1);
      return;
    }
    case 'run-now': {
      if (!positional[0]) { console.error('Usage: reflex agent schedule run-now <job-id>'); process.exit(2); }
      const job = scheduler.findJob(positional[0]);
      if (!job) { console.error('No such job: ' + positional[0]); process.exit(1); }
      const report = await scheduler.runJob(job, { trigger: 'manual', api: schedulerApi() });
      console.log(report.summary);
      console.log('log: ' + report.logFile);
      if (report.queued.length) console.log('queued for confirmation: reflex agent schedule pending');
      process.exit(report.status === 'ok' ? 0 : 1);
      return;
    }
    case 'daemon': {
      if (flags.detach) {
        const st = scheduler.daemonStatus();
        if (st.running) { console.log('Daemon already running (pid ' + st.pid + ')'); return; }
        fs.mkdirSync(require('path').dirname(scheduler.daemonLogPath()), { recursive: true, mode: 0o700 });
        const out = fs.openSync(scheduler.daemonLogPath(), 'a', 0o600);
        const child = spawn(process.execPath,
          [__filename, 'agent', 'schedule', 'daemon', '--interval', String(flags.interval || 15)],
          { detached: true, stdio: ['ignore', out, out], env: process.env });
        fs.writeFileSync(scheduler.daemonPidPath(), String(child.pid) + '\n', { mode: 0o600 });
        child.unref();
        console.log('Scheduler daemon started (pid ' + child.pid + ', log ' + scheduler.daemonLogPath() + ')');
        console.log('Stop: reflex agent schedule daemon-stop   Kill switch (pauses firing): reflex agent off');
        return;
      }
      fs.mkdirSync(require('path').dirname(scheduler.daemonPidPath()), { recursive: true, mode: 0o700 });
      fs.writeFileSync(scheduler.daemonPidPath(), String(process.pid) + '\n', { mode: 0o600 });
      try {
        await scheduler.daemon({
          intervalSec: flags.interval || 15, maxTicks: flags.once ? 1 : 0,
          api: schedulerApi(),
        });
      } finally {
        try { fs.unlinkSync(scheduler.daemonPidPath()); } catch (_) { /* gone */ }
      }
      return;
    }
    case 'daemon-status': {
      const st = scheduler.daemonStatus();
      console.log(st.running ? 'daemon running (pid ' + st.pid + ', log ' + st.logFile + ')' : 'daemon not running');
      return;
    }
    case 'daemon-stop': {
      const st = scheduler.daemonStatus();
      if (!st.running) { console.log('daemon not running'); return; }
      process.kill(st.pid, 'SIGTERM');
      console.log('Sent SIGTERM to scheduler daemon (pid ' + st.pid + ')');
      return;
    }
    case 'pending': {
      const pend = scheduler.loadPending().filter((x) => x.status === 'pending');
      if (!pend.length) { console.log('(nothing waiting for confirmation)'); return; }
      for (const x of pend) {
        console.log(x.id + '  ' + x.action + ' [' + x.tier + ']  job "' + (x.jobName || '-') + '"  ' + x.queuedAt);
        console.log('    ' + x.reason);
        console.log('    args: ' + JSON.stringify(x.args).slice(0, 300));
        console.log('    approve: reflex agent schedule approve ' + x.id + '   reject: reflex agent schedule reject ' + x.id);
      }
      return;
    }
    case 'approve': {
      if (!positional[0]) { console.error('Usage: reflex agent schedule approve <pending-id>'); process.exit(2); }
      const { item, result } = await scheduler.approvePending(positional[0]);
      console.log((result.ok ? 'Executed ' : 'Failed ') + item.action + ' [' + item.id + ']' +
        (result.ok ? '' : ': ' + (result.error || result.reason || '')));
      process.exit(result.ok ? 0 : 1);
      return;
    }
    case 'reject': {
      if (!positional[0]) { console.error('Usage: reflex agent schedule reject <pending-id>'); process.exit(2); }
      const item = scheduler.rejectPending(positional[0]);
      console.log('Rejected ' + item.action + ' [' + item.id + '] — it will not run.');
      return;
    }
    case 'notify': {
      const cfg = scheduler.readJson(scheduler.notifyPath(), {});
      if (flags.webhook) cfg.webhookUrl = flags.webhook;
      if (flags.telegramChat) cfg.telegramChatId = flags.telegramChat;
      if (flags.webhook || flags.telegramChat) scheduler.writeJsonAtomic(scheduler.notifyPath(), cfg);
      console.log('notify config: ' + scheduler.notifyPath() + ' (0600)');
      console.log('  webhook : ' + (process.env.REFLEX_AGENT_WEBHOOK_URL ? 'set via env' : cfg.webhookUrl ? 'set (hidden)' : 'not set'));
      console.log('  telegram: chat ' + (process.env.REFLEX_TELEGRAM_CHAT_ID || cfg.telegramChatId || 'not set') +
        ', bot token ' + (process.env.REFLEX_TELEGRAM_BOT_TOKEN ? 'set via env' : 'NOT set (env REFLEX_TELEGRAM_BOT_TOKEN only — never stored)'));
      return;
    }
    default:
      console.error('Usage: reflex agent schedule list|add|remove|run-now|daemon|daemon-stop|daemon-status|pending|approve|reject|notify');
      process.exit(2);
  }
}

function cmdMemory(args) {
  const [sub, ...rest] = args;
  const { flags, positional } = parseFlags(rest);
  const memory = new Memory({});
  switch (sub) {
    case 'show': {
      const ctx = memory.loadContext();
      console.log(ctx || '(memory is empty) remember something: reflex agent memory remember "<text>"');
      console.log('\nfiles: ' + memory.dir);
      return;
    }
    case 'path': console.log(memory.dir); return;
    case 'stats': {
      const stats = memory.stats();
      if (!stats.length) console.log('(no memory files yet) ' + memory.dir);
      for (const f of stats) console.log(f.file + '\t' + f.bytes + ' bytes');
      return;
    }
    case 'remember': {
      const text = positional.join(' ').trim();
      if (!text) { console.error('Usage: reflex agent memory remember "<text>" [--daily]'); process.exit(2); }
      const r = memory.remember(text, { daily: !!flags.daily, source: 'cli' });
      console.log('Remembered in ' + r.file + (r.redactions ? ' (' + r.redactions + ' secret(s) redacted before saving)' : ''));
      console.log(r.entry);
      return;
    }
    case 'forget': {
      if (flags.all) {
        const r = memory.forgetAll();
        console.log('Forgot everything: deleted ' + r.removed + ' memory file(s).');
        return;
      }
      const q = positional.join(' ').trim();
      if (!q) { console.error('Usage: reflex agent memory forget "<query>" | forget --all'); process.exit(2); }
      const r = memory.forget(q);
      console.log('Removed ' + r.removed + ' entr' + (r.removed === 1 ? 'y' : 'ies') +
        (r.files.length ? ' from ' + r.files.join(', ') : ' (nothing matched)'));
      return;
    }
    case 'search': {
      const q = positional.join(' ').trim();
      if (!q) { console.error('Usage: reflex agent memory search "<query>"'); process.exit(2); }
      const hits = memory.search(q);
      if (!hits.length) console.log('(no matches)');
      for (const h of hits) console.log(h.file + ': ' + h.line);
      return;
    }
    default:
      console.error('Usage: reflex agent memory show|path|stats|remember|forget|search');
      process.exit(2);
  }
}


/** Interactive re-link choice when the stored token belongs to
 * another account/server. Non-interactive (installer) returns
 * undefined so pair() applies its stated safe default. */
function confirmRelinkPrompt(info) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question('تربط الجهاز من جديد هنا؟ اكتب y للربط من جديد، أو أي حاجة تانية للإبقاء على الربط الموجود: ',
      (answer) => { rl.close(); resolve(/^y(es)?$/i.test(String(answer).trim())); });
  });
}

async function cmdRemote(args) {
  const [sub, ...rest] = args;
  const { flags } = parseFlags(rest);
  /* Installer settings (no secrets) supply defaults; explicit
   * flags and $REFLEX_SERVER still win via serverBase order:
   * flag > settings here, env inside serverBase when unset. */
  const settings = require('../lib/settings').loadSettings();
  const server = flags.base ||
    (process.env.REFLEX_SERVER ? undefined : settings.server) || undefined;
  if (!flags.name && settings.deviceName) flags.name = settings.deviceName;
  switch (sub) {
    case 'auto-link': {
      const { autoLink } = require('../lib/autolink');
      const ctrl = new AbortController();
      const stop = () => ctrl.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        const r = await autoLink({ server, name: flags.name, force: !!flags.force,
          open: !rest.includes('--no-open'), signal: ctrl.signal });
        process.exitCode = r.connected ? 0 : (r.state === 'cancelled' ? 5 : 4);
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
      return;
    }
    case 'run':
    case 'connect': {
      const { runAgent } = require('../lib/agent/supervisor');
      const ctrl = new AbortController();
      const stop = () => { console.log('\nStopping Reflex agent... (بيوقف الاتصال)'); ctrl.abort(); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        await runAgent({ server, name: flags.name, signal: ctrl.signal,
          open: !rest.includes('--no-open'),
          dir: flags.dir ? path.resolve(flags.dir) : process.cwd() });
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
      return;
    }
    case 'pair':
      await remote.pair({ server, name: flags.name, force: !!flags.force,
        confirmRelink: confirmRelinkPrompt });
      return;
    case 'doctor': {
      const report = await remote.doctor({ server });
      for (const line of report.lines) console.log(line);
      process.exitCode = report.code;
      return;
    }
    case 'serve': {
      const ctrl = new AbortController();
      const stop = () => { console.log('\nStopping task receiver... (بيوقف استقبال المهام)');; ctrl.abort(); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        await remote.serve({
          server, name: flags.name, signal: ctrl.signal,
          dir: flags.dir ? path.resolve(flags.dir) : process.cwd(),
        });
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
      return;
    }
    case 'status': {
      const dev = remote.loadDevice();
      console.log(dev
        ? 'Device linked to Reflex: "' + (dev.name || '-') + '" since ' + (dev.pairedAt || '-') +
          '\nServer: ' + (dev.server || remote.DEFAULT_SERVER) +
          '\nToken stored in ' + remote.deviceTokenPath() + ' (600)'
        : 'Device not linked yet - run: reflex agent remote pair');
      console.log('Agent: ' + (agentPolicy.isKilled() ? 'OFF (kill switch)' : 'on'));
      return;
    }
    case 'unlink':
      console.log(remote.unlink()
        ? 'Device token deleted here - this device is unlinked. To link again: reflex agent remote pair'
        : 'No token stored - this device is not linked.');
      return;
    default:
      console.error('Usage: reflex agent remote auto-link|run|pair|serve|status|unlink|doctor');
      process.exit(2);
  }
}

async function cmdAgent(args) {
  const [sub, ...rest] = args;
  const { flags, positional } = parseFlags(rest);
  switch (sub) {
    case 'status': {
      console.log('desktop agent : ' + (agentPolicy.isKilled() ? 'OFF (kill switch)' : 'on'));
      const jobs = scheduler.loadJobs();
      const dst = scheduler.daemonStatus();
      console.log('scheduler     : ' + jobs.filter((j) => j.enabled).length + ' enabled job(s), daemon ' +
        (dst.running ? 'running (pid ' + dst.pid + ')' : 'not running') +
        ', ' + scheduler.loadPending().filter((x) => x.status === 'pending').length + ' pending confirmation(s)');
      console.log('memory        : ' + new Memory({}).dir);
      console.log('audit log     : ' + createAudit().path);
      const grants = agentPolicy.loadGrants();
      console.log('grants        : ' + (grants.length
        ? grants.map((g) => g.path + ' (' + g.access + ')').join(', ')
        : '(none — sandbox is the project folder; anything outside asks first)'));
      return;
    }
    case 'grants':
      for (const g of agentPolicy.loadGrants()) console.log(g.access + '\t' + g.path);
      return;
    case 'grant': {
      if (!positional[0]) { console.error('Usage: reflex agent grant <dir> [--read]'); process.exit(2); }
      agentPolicy.addGrant(positional[0], flags.read ? 'read' : 'write');
      console.log('Granted ' + (flags.read ? 'read' : 'write') + ' access: ' + positional[0]);
      return;
    }
    case 'revoke': {
      if (!positional[0]) { console.error('Usage: reflex agent revoke <dir>'); process.exit(2); }
      agentPolicy.removeGrant(positional[0]);
      console.log('Revoked: ' + positional[0]);
      return;
    }
    case 'audit': {
      const n = parseInt(positional[0], 10) || 20;
      for (const e of createAudit().tail(n)) {
        console.log(e.ts + '  ' + e.action + ' [' + e.tier + '/' + e.approval + '] ' + e.result);
      }
      return;
    }
    case 'desktop': {
      const d = new DesktopController({}).detect();
      console.log('platform      : ' + d.platform);
      console.log('input backend : ' + (d.backend || '(none)') + (d.ok ? '' : ' — NOT READY'));
      if (d.display) console.log('display       : ' + d.display);
      if (d.note) console.log('note          : ' + d.note);
      if (d.hint) console.log('fix           : ' + d.hint);
      console.log('safety        : every mouse/keyboard/window action is critical tier —');
      console.log('                approval every time (--yes never covers it), audit-logged,');
      console.log('                kill switch: reflex agent off. Password/payment typing refused.');
      return;
    }
    case 'schedule': return cmdSchedule(rest);
    case 'memory': return cmdMemory(rest);
    case 'remote': return cmdRemote(rest);
    case 'off':
      agentPolicy.setKillSwitch(true);
      console.log('Desktop agent OFF — every desktop action is now blocked. Re-enable: reflex agent on');
      return;
    case 'on':
      agentPolicy.setKillSwitch(false);
      console.log('Desktop agent on (approval gates still apply).');
      return;
    default:
      console.error('Usage: reflex agent status|grants|grant <dir> [--read]|revoke <dir>|audit [n]|off|on|schedule ...|memory ...|remote pair|serve|status|unlink');
      process.exit(2);
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'login': return cmdLogin(rest);
    case 'connect': return cmdRemote(['run', ...rest]);
    case 'doctor': return cmdRemote(['doctor', ...rest]);
    case 'pair': return cmdPair(rest);
    case 'whoami': return cmdWhoami();
    case 'unpair':
      config.clear();
      console.log('Stored key removed from this machine.');
      return;
    case 'init': {
      const dir = process.cwd();
      const r = scaffoldReflexMd(dir);
      console.log(r.created ? 'Created ' + r.path + ' — edit it to brief Reflex Code about this project.'
        : 'REFLEX.md already exists at ' + r.path + ' — leaving it untouched.');
      return;
    }
    case 'run': return cmdRun(rest);
    case 'agent': return cmdAgent(rest);
    case '--help':
    case '-h':
    case 'help':
      usage();
      return;
    case '--version':
    case '-v':
    case 'version':
      console.log('reflex-code-eg ' + require('../package.json').version);
      return;
    case undefined: {
      if (!process.stdin.isTTY) { usage(); return; }
      const cfg = config.load();
      if (!cfg) { console.error('Not paired. Run: reflex pair'); process.exit(2); }
      return startRepl({ dir: process.cwd(), cfg });
    }
    default:
      console.error('Unknown command: ' + cmd + '\n');
      usage();
      process.exit(2);
  }
}

main().catch((e) => {
  console.error('forge: ' + (e && e.message ? e.message : e));
  process.exit(1);
});
