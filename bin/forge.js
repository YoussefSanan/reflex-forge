#!/usr/bin/env node
'use strict';
/**
 * forge — Reflex Code CLI.
 *
 *   forge                   interactive session (REPL) in this project
 *   forge login             sign in via your browser (device code) — recommended
 *   forge pair [key]        store + verify your Reflex API key manually (rfx_...)
 *   forge whoami            show the paired plan / balance / Reflex Code gate
 *   forge unpair            remove the stored key from this machine
 *   forge init              scaffold a REFLEX.md project-memory file
 *   forge run "<task>"      autonomous plan -> write -> test -> fix loop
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

function usage() {
  console.log([
    'Reflex Code — بيسلّمك الشغل جاهز',
    'The autonomous coding agent for Reflex AI',
    '',
    '  forge                   interactive session (REPL) in this project',
    '  forge login             sign in via your browser (device code)',
    '      --no-open           print the approval URL instead of opening it',
    '  forge pair [key]        store + verify your Reflex API key (rfx_...)',
    '  forge whoami            show the paired plan / balance',
    '  forge unpair            remove the stored key from this machine',
    '  forge init              create a REFLEX.md project-memory file',
    '  forge run "<task>"      plan -> write -> test -> fix, in this project',
    '      --dir <path>        project folder (default: current directory)',
    '      --cmd "<command>"   test/build command (default: auto-detect, any language)',
    '      --max <n>           max loop iterations (default: 5)',
    '      --mode <m>          permissions: ask | auto | read-only',
    '                          (default: ask on a terminal, auto when piped)',
    '      --dry               print ops without applying them',
    '      --no-git            skip the pre-run git checkpoint',
    '',
    'Reflex Code is included with the monthly Reflex Prime / Reflex Apex plans;',
    'the free Reflex plan includes a monthly trial of Reflex Code actions.',
    'Sign in: `forge login` opens your browser — approve the code while',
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
    else if (a === '--mode') flags.mode = args[++i];
    else if (a === '--base') flags.base = args[++i];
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
    console.error('Fallback: create a key in Reflex → API keys, then run: forge pair');
    process.exit(1);
  }
  console.log('Approved ✓ — key received (' + result.keyPrefix + '…). Verifying…');
  await finishPairing(result.apiKey, apiBase);
}

async function cmdWhoami() {
  const cfg = config.load();
  if (!cfg) { console.error('Not paired. Run: forge pair'); process.exit(2); }
  const api = createClient(cfg);
  try {
    const me = await api.me();
    console.log('plan   : ' + me.plan + ' (' + me.planKey + ')');
    console.log('balance: ' + me.tokenBalance + ' tokens, daily allowance left: ' + me.allowanceLeft);
    console.log('api    : ' + api.base);
    const gate = entitlement.evaluate(me, cfg);
    console.log('forge  : ' + (gate.kind === 'subscription'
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
  if (!task) { console.error('Usage: forge run "<task>"'); process.exit(2); }
  const cfg = config.load();
  if (!cfg) { console.error('Not paired. Run: forge pair'); process.exit(2); }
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
    maxIter: Number.isFinite(flags.max) && flags.max > 0 ? flags.max : 5,
    dry: !!flags.dry,
    useGit: !flags.noGit,
    mode,
    confirm,
    onApiCall: gate.kind === 'trial' ? (n) => entitlement.recordActions(cfg, n) : null,
  });
  console.log('');
  console.log('=== summary ===');
  console.log('result    : ' + (result.ok ? 'COMPLETE' : 'NOT COMPLETE (' + (result.reason || 'see log') + ')'));
  console.log('iterations: ' + result.iterations + ', api calls: ' + result.apiCalls);
  console.log('changed   : ' + (result.changed.length ? result.changed.join(', ') : '(nothing)'));
  if (result.lastTest) console.log('tests     : `' + result.lastTest.cmd + '` exit ' + result.lastTest.code);
  process.exit(result.ok ? 0 : 1);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'login': return cmdLogin(rest);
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
    case '--help':
    case '-h':
    case 'help':
      usage();
      return;
    case undefined: {
      if (!process.stdin.isTTY) { usage(); return; }
      const cfg = config.load();
      if (!cfg) { console.error('Not paired. Run: forge pair'); process.exit(2); }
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
