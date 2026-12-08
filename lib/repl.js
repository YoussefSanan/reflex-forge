'use strict';
/**
 * repl.js — the interactive Forge session (Claude Code-style).
 *
 * Bare `forge` opens this: a prompt where plain text is a task
 * for the agent loop, and slash commands steer the session:
 *
 *   /help            this list
 *   /clear           forget the conversation, clear the screen
 *   /model           show the Reflex version answering you
 *   /model <v>       remember a version preference (<= your plan)
 *   /mode            show the permission mode
 *   /mode <m>        ask | auto | read-only
 *   /diff            show the working-tree diff
 *   /undo            restore the last run's pre-run checkpoint
 *   /test            run the detected test command now
 *   /cost            API calls / actions used in this session
 *   /login           sign in via browser (device code); /login <key> pairs manually
 *   /exit            leave (also: /quit, Ctrl-D)
 *
 * The session is multi-turn: the conversation is carried across
 * tasks, and the agent's work streams to the terminal as it
 * happens (plan -> ops -> test output, live).
 */
const readline = require('readline');
const config = require('./config');
const { createClient } = require('./api');
const { runTask } = require('./loop');
const { promptHidden } = require('./prompt');
const entitlement = require('./entitlement');
const { MODES } = require('./permissions');
const { loadReflexMd, rememberTestCommand } = require('./reflexmd');
const { deviceLogin } = require('./device');
const langs = require('./langs');
const { promptLine } = require('./prompt');
const git = require('./git');
const { detectTestCommand } = require('./loop');
const { runCommand } = require('./ops');
const { lastRun, formatRun } = require('./history');

const HISTORY_CAP = 24;

/** Parse one input line -> { type:'task'|'command'|'empty', name?, args?, text? } */
function parseReplInput(line) {
  const text = String(line || '').trim();
  if (!text) return { type: 'empty' };
  if (text.startsWith('/')) {
    const sp = text.indexOf(' ');
    const name = (sp < 0 ? text.slice(1) : text.slice(1, sp)).toLowerCase();
    const args = sp < 0 ? '' : text.slice(sp + 1).trim();
    return { type: 'command', name, args };
  }
  return { type: 'task', text };
}

const HELP = [
  'Commands:',
  '  /help            this list',
  '  /clear           forget the conversation, clear the screen',
  '  /model           the Reflex version answering you (follows your plan)',
  '  /model <v>       prefer a version: free | pro | ultra (never above your plan)',
  '  /mode            show the permission mode',
  '  /mode <m>        ask | auto | read-only',
  '  /diff            show the working-tree diff',
  '  /undo            restore the last run checkpoint',
  '  /test            run the detected test command',
  '  /cost            session API calls / trial actions used',
  '  /login           sign in via browser (device code); /login <key> = manual pair',
  '  /exit            leave',
  'Anything else you type is a task for the agent.',
].join('\n');

async function startRepl({ dir, cfg }) {
  let api = createClient(cfg);
  let mode = 'ask';
  let history = [];
  let sessionApiCalls = 0;
  let sessionTrialActions = 0;
  let lastCheckpoint = null;
  let me = null;
  try { me = await api.me(); } catch (_) { /* the gate below reports it */ }

  const gate = entitlement.evaluate(me, cfg);
  console.log('Reflex Code — بيسلّمك الشغل جاهز');
  console.log('  project : ' + dir);
  const previous = lastRun(dir);
  if (previous) {
    console.log(formatRun(previous).replace(/\n/g, '\n  '));
    lastCheckpoint = previous.checkpoint || null;
  }
  if (me) {
    console.log('  plan    : ' + me.plan + ' (' + me.planKey + '), balance: ' + me.tokenBalance +
      ', daily allowance left: ' + me.allowanceLeft);
  }
  if (gate.kind === 'trial' && gate.message) console.log('  trial   : ' + gate.message);
  console.log('  mode    : ' + mode + ' (change with /mode)');
  console.log('Type a task, or /help.');

  // If no test command can be detected, ask once and remember it.
  const md = loadReflexMd(dir);
  if (!langs.detectTestCommand(dir, null, md ? md.testCommand : null) && process.stdin.isTTY) {
    const ans = await promptLine('No test command detected for this project. Enter one to remember it in REFLEX.md (or press Enter to skip): ');
    if (ans) {
      rememberTestCommand(dir, ans);
      console.log('Remembered in REFLEX.md: ' + ans);
    }
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'forge> ' });
  let closed = false;
  rl.on('close', () => { closed = true; });
  const prompt = () => { if (!closed) rl.prompt(); };

  const confirm = (op, preview) => new Promise((resolve) => {
    console.log('\n' + preview);
    rl.question('Apply this change? [y/N] ', (a) => resolve(/^y(es)?$/i.test(a.trim())));
  });

  const recordUse = (n) => {
    sessionApiCalls += n;
    if (gate.kind === 'trial') {
      sessionTrialActions += n;
      entitlement.recordActions(cfg, n);
    }
  };

  prompt();
  for await (const line of rl) {
    const parsed = parseReplInput(line);
    if (parsed.type === 'empty') { prompt(); continue; }

    if (parsed.type === 'command') {
      switch (parsed.name) {
        case 'help': console.log(HELP); break;
        case 'clear':
          history = [];
          process.stdout.write('\x1b[2J\x1b[H');
          console.log('Conversation cleared.');
          break;
        case 'exit':
        case 'quit':
          rl.close();
          console.log('Bye.');
          return;
        case 'login': {
          let key = parsed.args;
          if (!key) {
            // Front door: browser device-code login.
            try {
              const r = await deviceLogin({ apiBase: cfg.apiBase, log: (s) => console.log(s) });
              key = r.apiKey;
              console.log('Approved ✓ — key received (' + r.keyPrefix + '…).');
            } catch (e) {
              console.log('Browser login: ' + e.message);
              key = await promptHidden('Fallback — paste your Reflex API key (rfx_...): ');
            }
          }
          if (!key || !key.startsWith('rfx_')) { console.log('That does not look like an rfx_ key.'); break; }
          const fresh = createClient({ apiKey: key, apiBase: cfg.apiBase });
          try {
            const m2 = await fresh.me();
            Object.assign(cfg, { apiKey: key, plan: m2.plan, planKey: m2.planKey, pairedAt: new Date().toISOString() });
            config.save(cfg);
            api = fresh; me = m2;
            console.log('Paired ✓ plan: ' + m2.plan + ' (' + m2.planKey + '), balance: ' + m2.tokenBalance);
          } catch (e) { console.log('Pairing failed: ' + e.message); }
          break;
        }
        case 'model': {
          if (!parsed.args) {
            const pref = cfg.forgeModelMode || 'auto';
            console.log('version: your plan answers API calls — plan: ' + (me ? me.plan + ' (' + me.planKey + ')' : 'unknown') +
              ', preference: ' + pref + '.');
            console.log('Tip: the version can also be changed for every surface in Reflex → settings → model power.');
            break;
          }
          const want = parsed.args.toLowerCase();
          if (!entitlement.PLANS[want]) { console.log('Unknown version: ' + want + ' (use free | pro | ultra)'); break; }
          const myRank = entitlement.RANK[me ? me.planKey : 'free'];
          if (entitlement.RANK[want] > myRank) {
            console.log('That version is above your plan (' + (me ? me.planKey : 'free') + ') — pick your plan version or lower.');
            break;
          }
          cfg.forgeModelMode = want;
          config.save(cfg);
          if (typeof api.setModelMode === 'function') api.setModelMode(want);
          console.log('Preference saved: ' + want + '. It is sent per call as modelMode and enforced by the server at or below your plan.');
          break;
        }
        case 'mode': {
          if (!parsed.args) { console.log('mode: ' + mode + ' (ask | auto | read-only)'); break; }
          const m = parsed.args.toLowerCase();
          if (!MODES.includes(m)) { console.log('Unknown mode: ' + m); break; }
          mode = m;
          console.log('mode: ' + mode);
          break;
        }
        case 'diff': {
          const diff = git.workingTreeDiff(dir);
          console.log(diff || '(working tree clean)');
          break;
        }
        case 'undo': {
          const target = lastCheckpoint || (lastRun(dir) || {}).checkpoint;
          if (!target) { console.log('No checkpoint recorded for this project yet.'); break; }
          try {
            const now = git.restoreCheckpoint(dir, target);
            console.log('Restored checkpoint ' + target + ' (HEAD ' + now + ').');
            lastCheckpoint = target;
          } catch (e) { console.log('Undo failed: ' + e.message); }
          break;
        }
        case 'test': {
          const md2 = loadReflexMd(dir);
          const testCmd = detectTestCommand(dir, null, md2 ? md2.testCommand : null);
          if (!testCmd) { console.log('No test command detected for this project.'); break; }
          const r = await runCommand(dir, testCmd);
          console.log('tests: `' + testCmd + '` -> exit ' + r.code);
          if (r.out) console.log(r.out);
          break;
        }
        case 'cost': {
          console.log('session API calls: ' + sessionApiCalls + ' (each call is metered server-side as one API chat unit)');
          if (gate.kind === 'trial') console.log('trial actions used this session: ' + sessionTrialActions);
          break;
        }
        default:
          console.log('Unknown command: /' + parsed.name + ' — /help lists the commands.');
      }
      prompt();
      continue;
    }

    // A task.
    const g2 = entitlement.evaluate(me, cfg);
    if (!g2.entitled) {
      console.log(g2.message || 'Not entitled.');
      prompt();
      continue;
    }
    try {
      const result = await runTask({
        api, dir, task: parsed.text, history, mode,
        confirm: mode === 'ask' ? confirm : null,
        useGit: true,
        onApiCall: recordUse,
        out: (s) => console.log(s),
      });
      history = (result.messages || history).slice(-HISTORY_CAP);
      if (result.checkpoint) lastCheckpoint = result.checkpoint;
      console.log(result.ok ? '✓ done.' : '— stopped (' + (result.reason || 'see log') + ').');
    } catch (e) {
      console.log('forge: ' + (e && e.message ? e.message : e));
    }
    prompt();
  }
}

module.exports = { startRepl, parseReplInput, HELP };
