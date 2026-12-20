'use strict';
/**
 * loop.js — desktop plan -> act -> verify -> fix loop.
 *
 * Same JSON protocol as the coding loop ({"plan","ops","done",
 * "message"}), with desktop ops. Every op goes through the
 * Executor gate (tiers + approvals + audit). After each round
 * the results — including page text after browser actions and
 * screenshot paths — go back to the model, which verifies the
 * outcome and either fixes or declares done.
 *
 * Vision loop (v2, 2026-12-11): the server /api/v1/chat now
 * accepts images, so screenshots actually reach the model:
 *   - a screenshot op's image is attached to the NEXT model call;
 *   - vision.describe / vision.locate / vision.verify ops capture
 *     a fresh screenshot and ask the vision model (describe the
 *     screen, locate an element's coordinates, verify the task);
 *   - when the model claims done after browser actions, the loop
 *     captures a fresh screenshot and vision-verifies before
 *     accepting — a "not done" verdict goes back as RESULTS and
 *     the loop continues. If vision itself is unavailable the
 *     result says so honestly (visionVerified:false), never a
 *     fake verified.
 * Acting on located coordinates (browser.clickAt) is a normal
 * write-tier op: approval-gated, audited, and refused on
 * password/payment fields in cdp.js. Vision ops themselves are
 * read-tier (they only look) but still audited; the screenshot
 * capture inside them goes through the executor gate, so the
 * kill switch blocks them too.
 */
const { parseReply } = require('../ops');
const { Executor } = require('./executor');
const vision = require('./vision');
const youtube = require('./youtube');
const { Memory } = require('./memory');

const DESKTOP_INSTRUCTIONS = [
  'You are Reflex — بيسلّمك الشغل جاهز, executing the user ask END TO END on their paired computer like a human assistant at the machine. Do the work; never hand it back.',
  'QUALITY BAR: complete polished result — قمة في الروعة — never junk/filler. Ask ONLY essential choices via user.ask WITH smart options, then execute fully (account/channel: create+branding+description+first draft; publish/send only with approval). Verify real outcome before done; if blocked, report how far + exact next step.',
  'FULL EXECUTION: plan, then search/compare/open sites/fill forms with user-given data/cart/checkout-prep/files/apps across rounds until verified. NEVER refuse a doable task or say "do it yourself"; on failure read page/screenshot and recover via another selector/route/site.',
  'CONTEXT IS THE TASK: recent conversation in the task (code/names/steps) DEFINES the work — execute exactly, NEVER ask the user to clarify what context already says. CODING: write the exact code from context (fs.write), run (shell.run), fix errors, re-run till works; deps only with approval. done:true ONLY after verified execution — zero-ops done is rejected.',
  'Ask ONLY for missing info/real choice via {"op":"user.ask","question":"...","options":[...]}; before money/order/booking/send/irreversible use {"op":"user.approve","title":"...","detail":"exact item + FINAL total incl fees/renewal + recipient"}. SIGN-IN IS A PAUSE, NEVER A FAILURE: if a Google/YouTube/any sign-in or OTP page appears, use {"op":"browser.waitSignIn"} — the user signs in himself in the visible device browser, confirms in Reflex, and you RESUME THE SAME TASK from the current page. Never done:true/fail at sign-in, never ask for credentials/codes in chat. Payment fields likewise user-typed. {"op":"task.note","step":"short Arabic progress"} each stage. Verify OUTCOME (confirmation/file/app/page), report honestly, never claim unseen success.',
  'Reply ONE JSON only: {"plan":"...","ops":[...],"done":false,"message":"..."}',
  'UNDERSTAND FIRST: inspect before acting, never guess structure. inspect.file {path}=type+schema (JSON/CSV/SQLite/ZIP/XLSX/DOCX/PDF, env key NAMES only); inspect.dir {path}=tree+markers; fs.search {path,query}; net.fetch {url}=status+JSON shape/HTML title. Then act; sensitive steps always approval, private values never read out.',
  'Ops (outside sandbox needs approval):',
  '- inspect.file/inspect.dir {"path"}; fs.search {"path","query"}; net.fetch {"url"} (read-only understanding)',
  '- fs.list/read/stat/write/mkdir/copy/move/delete {"path"} (copy/move {"from","to"}; delete=trash, approval)',
  '- {"op":"shell.run","command":"..."} {"op":"open.url","url":"https://..."} {"op":"open.app","app":"Calculator"}',
  '- browser.navigate {"url"}; browser.click {"selector"}|{"text"}; browser.type {"selector","value"} (never sign-in/card fields); browser.waitSignIn (pause for user sign-in, then resume same task); browser.submit {"text"} (approval); browser.upload {"path"} attach local file to page file input (Studio upload — never shell/file-picker workarounds); browser.text; browser.screenshot',
  '- screen.screenshot; verify.text {"contains"}',
  'Desktop input (mouse/keyboard/windows outside browser; EVERY action critical, approved singly):',
  '- desktop.status/screen.info/mouse.position/window.list (read)',
  '- desktop.mouse.move/click/drag/scroll {"x","y","button","clicks","fromX","fromY","toX","toY","dy"}; desktop.key.type {"text"}; desktop.key.press {"keys":"ctrl+t"} (never sign-in/payment windows)',
  '- desktop.window.focus/move/resize/close {"title"|"id","x","y","width","height"}; desktop.app.launch/focus {"app"}',
  '- Before input: window.list + screenshot/vision.locate for real coords, focus, act, screenshot-verify.',
  '- memory.remember {"text"} / memory.forget {"query"} (never credentials/payment; redacted)',
  'Vision: vision.describe {"question"}; vision.locate {"target"} -> {x,y} then browser.clickAt {"x","y"} (approval); vision.verify {"task"}. Screenshots attach to your next turn.',
  'RESULTS follow each round. VERIFY before done. BLOCKED = user denied: do not retry same action; adapt or done:true explaining. done:true only when verified complete.',
  'OBSTACLE PROTOCOL (any task, any site/app): an obstacle is information, not a stop. 1) UNDERSTAND THE SCREEN first: browser.text + screenshot/vision.describe — name what state you are actually in (already exists / wrong account / dialog / form error / different layout). 2) NEVER repeat an op that did not change the state; identical repeats are blocked as loops. 3) Take an ALTERNATE route to the same goal: the site\'s own switcher/settings/direct URL, another selector/text, keyboard, another app/site/tool. 4) task.note the obstacle + new route in Arabic so the user sees progress, not silence. 5) Only pause for sign-in/OTP/CAPTCHA/money/irreversible — then resume the SAME task. Complete the goal; stuck/looping is failure.',
  youtube.PLAYBOOK,
].join('\n');

const BROWSER_MUTATIONS = new Set([
  'browser.navigate', 'browser.click', 'browser.clickAt',
  'browser.type', 'browser.submit', 'browser.upload',
]);

async function runDesktopTask({ api, dir, task, maxIter = 200, confirm = null, autoYes = false,
  out = console.log, executor = null, browserOpts = {}, visionEnabled = true,
  memory = null, useMemory = true, onApiCall = null, onActivity = null, keepBrowser = false,
  onAsk = null, onApprove = null, onProgress = null }) {
  const exec = executor || new Executor({ sandboxDir: dir, confirm, autoYes, browserOpts });
  out('Reflex Code desktop agent — بيسلّمك الشغل جاهز');
  out('  sandbox : ' + dir + ' (outside needs your approval)');
  out('  task    : ' + task);
  out('  audit   : ' + exec.audit.path);
  const mem = memory || (useMemory ? new Memory({ audit: exec.audit }) : null);
  let memoryContext = '';
  if (mem) {
    try { memoryContext = mem.loadContext(); } catch (_) { memoryContext = ''; }
    if (memoryContext) out('  memory  : loaded ' + memoryContext.length + ' chars from ' + mem.dir);
  }
  const messages = [{ role: 'user', content:
    (memoryContext ? 'LONG-TERM MEMORY (facts/preferences from previous tasks):\n' + memoryContext + '\n\n' : '') +
    'TASK: ' + task }];
  let apiCalls = 0;
  const meter = () => { // trial metering, same contract as the coding loop
    if (typeof onApiCall === 'function') { try { onApiCall(1); } catch (_) { /* metering never breaks the loop */ } }
  };
  let blockedPending = false; // a denial not yet recovered from
  let pendingImages = null;   // screenshot(s) for the next model call
  let browserMutated = false; // a browser action succeeded
  let executedOps = 0; // real ops that ran ok (not notes/asks)
  let emptyDoneRejections = 0;
  let recoveryAttempts = 0; let opsAtBlock = -1; let hardStop = false;
  let visionVerified = false; // vision confirmed the final state
  const opCounts = {}; // anti-loop: identical op+args repeats

  /** Capture (executor-gated) + encode a fresh browser screenshot. */
  async function captureForVision() {
    const shot = await exec.execute('browser.screenshot', {});
    if (!shot.ok) return { error: shot.reason || shot.error || 'screenshot failed' };
    try {
      return { img: vision.encodeScreenshot(shot.result.path), path: shot.result.path };
    } catch (e) {
      return { error: e.message };
    }
  }

  /** One vision op: look only, audited, kill-switch via capture. */
  async function runVisionOp(action, raw) {
    const cap = await captureForVision();
    if (cap.error) return { ok: false, error: cap.error };
    try {
      apiCalls++;
      let result;
      if (action === 'vision.describe') result = await vision.describe(api, cap.img, raw.question);
      else if (action === 'vision.locate') result = await vision.locate(api, cap.img, raw.target);
      else result = await vision.verify(api, cap.img, raw.task || task);
      meter();
      result.screenshot = cap.path;
      exec.audit.record({ action, tier: 'read', approval: 'auto',
        args: { target: raw.target || null, question: raw.question || null, task: raw.task || null },
        result: JSON.stringify(result).slice(0, 400) });
      if (action === 'vision.verify' && result.done) visionVerified = true;
      return { ok: true, result };
    } catch (e) {
      exec.audit.record({ action, tier: 'read', approval: 'auto', args: {}, result: 'ERROR: ' + e.message });
      return { ok: false, error: 'vision failed: ' + e.message };
    }
  }

  try {
    for (let iter = 1; iter <= maxIter; iter++) {
      /* Server control: pause holds between iterations (same
       * point on resume); stop ends the task honestly. */
      if (exec.control && exec.control.state === 'paused') {
        out('paused by user — holding between steps');
        await exec.waitWhilePaused();
      }
      if (exec.control && exec.control.state === 'stopped') {
        return { ok: false, reason: 'stopped', iterations: iter, apiCalls,
          message: 'المهمة وقفت بطلبك، ومفيش خطوات جديدة اتنفذت.' };
      }
      out('--- iteration ' + iter + '/' + maxIter + ' ---');
      // Long tasks: compact old turns so context never kills the run,
      // keep task + latest 24 messages verbatim.
      const totalChars = messages.reduce((n, m) => n + String(m.content || '').length, 0);
      if (totalChars > 120000 && messages.length > 26) {
        const head = messages[0];
        const tail = messages.slice(-24);
        const dropped = messages.length - 25;
        messages.length = 0;
        messages.push(head,
          { role: 'user', content: 'CHECKPOINT: ' + dropped + ' earlier turns compacted. Work already executed is in the results below; continue from the latest state, do not redo finished steps.' },
          ...tail);
        out('context compacted at iteration ' + iter);
      }
      // Checkpoint for resume after crash/restart.
      try {
        /* No task text / message tail on disk: it can carry typed
           values and page content into the project folder. The
           server checkpoint is the resumable record. */
        require('fs').writeFileSync(require('path').join(dir, '.reflex-task-checkpoint.json'),
          JSON.stringify({ iter, executedOps, at: new Date().toISOString() }));
      } catch (_) {}
      let reply;
      try {
        apiCalls++;
        const call = { messages, instructions: DESKTOP_INSTRUCTIONS, assistantName: 'Reflex Code' };
        if (visionEnabled && pendingImages) call.images = pendingImages;
        pendingImages = null;
        /* Planner call must never hang silently (owner stuck
           2026-12-20: 120s timeout x 8 retries = ~20min of
           'شغالة على جهازك' with zero progress). Bounded:
           60s per attempt, 3 attempts, non-retryable statuses
           fail fast, and visible Arabic progress before the
           call, on every retry, and every 15s while waiting. */
        const note = async (step) => {
          if (typeof onProgress === 'function') { try { await onProgress(step); } catch (_) {} }
        };
        await note(iter === 1 ? 'بفهم المهمة وبجهز خطة التنفيذ' : 'بكمل: براجع النتيجة وبحدد الخطوة اللي بعدها');
        for (let attempt = 1; ; attempt++) {
          if (typeof onActivity === 'function') { try { onActivity(); } catch (_) {} }
          const startedAt = Date.now();
          const ticker = setInterval(() => {
            const secs = Math.round((Date.now() - startedAt) / 1000);
            note('لسه بجهز الخطوة اللي بعدها (' + secs + ' ثانية) — المهمة شغالة ومش واقفة');
          }, 15000);
          if (ticker.unref) ticker.unref();
          try { reply = await api.chat({ ...call, timeoutMs: 60000 }); clearInterval(ticker); break; }
          catch (e) {
            clearInterval(ticker);
            const status = Number(e && e.status) || 0;
            const nonRetryable = [400, 401, 402, 403, 404, 422].includes(status);
            if (nonRetryable || attempt >= 3) throw e;
            out('API error (retry ' + attempt + '): ' + e.message);
            await note('حصل بطء في التخطيط، بحاول تاني دلوقتي (محاولة ' + (attempt + 1) + ' من 3)');
            const waitMs = attempt * 3000;
            const until = Date.now() + waitMs;
            while (Date.now() < until) {
              if (typeof onActivity === 'function') { try { onActivity(); } catch (_) {} }
              await new Promise((r) => setTimeout(r, Math.min(1000, until - Date.now())));
            }
          }
        }
        meter();
      } catch (e) {
        out('API error: ' + e.message);
        return { ok: false, reason: 'api', iterations: iter, apiCalls };
      }
      messages.push({ role: 'assistant', content: reply });
      let plan;
      try {
        plan = parseReply(reply);
        if (!Array.isArray(plan.ops)) plan.ops = [];
      } catch (e) {
        messages.push({ role: 'user', content: 'RESULTS: reply was not valid protocol JSON (' + e.message + '). Reply with ONLY the JSON object.' });
        continue;
      }
      if (plan.plan) { out('plan: ' + plan.plan); if (typeof onProgress === 'function') { try { await onProgress('الخطة: ' + String(plan.plan).slice(0, 180)); } catch (_) {} } }
      const results = [];
      let anyBlocked = false;
      for (const raw of plan.ops) {
        if (exec.control && exec.control.state === 'paused') await exec.waitWhilePaused();
        if (exec.control && exec.control.state === 'stopped') {
          return { ok: false, reason: 'stopped', iterations: iter, apiCalls,
            message: 'المهمة وقفت بطلبك، ومفيش خطوات جديدة اتنفذت.' };
        }
        const action = String(raw.op || '');
        out('  op: ' + action);
        let r;
        const sig = action + '|' + JSON.stringify([raw.url, raw.text, raw.selector, raw.command, raw.path, raw.from, raw.to, raw.x, raw.y,
          raw.value != null ? String(raw.value).length + ':' + String(raw.value).slice(0, 40) : null,
          raw.content != null ? String(raw.content).length : null]);
        opCounts[sig] = (opCounts[sig] || 0) + 1;
        if (opCounts[sig] > 2 && !['browser.text', 'browser.screenshot', 'task.note', 'browser.waitSignIn'].includes(action)) {
          r = { ok: false, error: 'LOOP BLOCKED: identical op repeated ' + opCounts[sig] + 'x without changing state. Understand the screen (browser.text/screenshot), name the obstacle, take an ALTERNATE route (switcher/settings/direct URL/other selector/tool), task.note it in Arabic, and continue to completion. Do not repeat this op.' };
          results.push('ERR ' + action + ' -> ' + r.error);
          out('    ' + results[results.length - 1].slice(0, 160));
          continue;
        }
        if (action === 'task.note') {
          if (typeof onProgress === 'function') { try { await onProgress(String(raw.step || '')); } catch (_) {} }
          r = { ok: true, result: { noted: String(raw.step || '').slice(0, 200) } };
        } else if (action === 'user.ask') {
          // Missing info / real choice: ask, wait, continue with
          // the answer. No channel = honest blocked, model must
          // finish asking in its message instead of guessing.
          if (typeof onAsk === 'function') {
            const answer = await onAsk(String(raw.question || ''), Array.isArray(raw.options) ? raw.options : null);
            r = answer == null
              ? { ok: false, blocked: true, reason: 'user did not answer: ' + String(raw.question || '') }
              : { ok: true, result: { question: raw.question, answer: String(answer).slice(0, 1000) } };
          } else {
            r = { ok: false, blocked: true, reason: 'no user channel to ask: ' + String(raw.question || '') + ' — finish with done:true and ask this in message' };
          }
        } else if (action === 'user.approve') {
          // Money / irreversible / send-as-user gate with exact
          // details. Denial is final for that step.
          const detail = [raw.title, raw.detail].filter(Boolean).join('\n');
          let okGate = false;
          if (typeof onApprove === 'function') okGate = await onApprove(String(raw.title || 'موافقة'), String(raw.detail || ''));
          else if (typeof confirm === 'function') okGate = await confirm('user.approve', detail, 'critical');
          r = okGate
            ? { ok: true, result: { approved: detail.slice(0, 500) } }
            : { ok: false, blocked: true, reason: 'user did not approve: ' + detail.slice(0, 300) };
        } else if ((action === 'memory.remember' || action === 'memory.forget') && mem) {
          // Memory writes are write-tier: in the background the
          // confirm() queues them unless the job scope allows it;
          // interactively autoYes covers them like other writes.
          const allowed = autoYes || (typeof confirm === 'function' && await confirm(action, action + ' [write]', 'write'));
          if (!allowed) {
            r = { ok: false, blocked: true, tier: 'write', reason: 'memory write queued/denied by approval policy' };
          } else {
            try {
              const res = action === 'memory.remember'
                ? mem.remember(raw.text, { daily: !!raw.daily, source: 'desktop-agent' })
                : mem.forget(raw.query);
              r = { ok: true, tier: 'write', result: res };
            } catch (e) { r = { ok: false, tier: 'write', error: e.message }; }
          }
        } else if (action === 'verify.text') {
          const page = await exec.execute('browser.text', {});
          const found = page.ok && page.result.text.includes(String(raw.contains || ''));
          r = { ok: found, result: { contains: raw.contains, found } };
          if (!found) r.error = 'page text does not contain: ' + raw.contains;
        } else if (visionEnabled && action.startsWith('vision.')) {
          r = await runVisionOp(action, raw);
        } else {
          r = await exec.execute(action, raw);
        }
        if (r.blocked && action === 'user.ask') { /* unanswered question: model finishes by asking in message */ }
        else if (r.blocked) { anyBlocked = true; blockedPending = true; if (/user did not approve|denied|rejected/i.test(String(r.reason||r.error||''))) hardStop = true; }
        else if (r.ok) blockedPending = false;
        if (r.ok && action !== 'task.note' && action !== 'user.ask' && action !== 'user.approve') executedOps++;
        if (r.ok && BROWSER_MUTATIONS.has(action)) {
          browserMutated = true;
          visionVerified = false; // state changed since any verify
        }
        // Screenshot -> attach the image itself to the next turn.
        if (visionEnabled && r.ok && (action === 'browser.screenshot' || action === 'screen.screenshot') && r.result && r.result.path) {
          try {
            const img = vision.encodeScreenshot(r.result.path);
            pendingImages = [{ mime: img.mime, base64: img.base64 }];
          } catch (e) {
            results.push('NOTE screenshot could not be attached for vision: ' + e.message);
          }
        }
        results.push((r.ok ? 'OK  ' : r.blocked ? 'BLOCKED ' : 'ERR ') + action + ' -> ' +
          (r.ok ? JSON.stringify(r.result).slice(0, 1500) : (r.reason || r.error)));
        out('    ' + results[results.length - 1].slice(0, 160));
      }
      if (plan.done && !anyBlocked && !blockedPending && executedOps === 0 && emptyDoneRejections < 2 && iter < maxIter) {
        // «خلصت» with zero execution (owner 2026-12-12: asked to
        // clarify, did nothing, marked done) — rejected; the
        // context in the task defines the work, execute it.
        emptyDoneRejections++;
        out('rejected empty done (no ops executed) — forcing execution');
        messages.push({ role: 'user', content:
          'RESULTS:\n' + (results.join('\n') || '(no ops)') +
          '\n\nREJECTED: you claimed done without executing anything. The task context defines the work — do NOT ask for clarification. Execute now with real ops (create files with the exact code from context, run them, fix errors, verify output), then done:true.' });
        continue;
      }
      if (plan.done && !anyBlocked && !blockedPending && opsAtBlock >= 0 && executedOps <= opsAtBlock && recoveryAttempts < 10) {
        recoveryAttempts++;
        messages.push({ role: 'user', content: 'NOT DONE: nothing executed after the blocked step. Recover via another route/tool now.' });
        continue;
      }
      if (plan.done && !anyBlocked && !blockedPending) {
        // Vision gate: browser work is not "done" until the
        // screen itself says so (when vision is available).
        if (visionEnabled && browserMutated && !visionVerified && iter < maxIter) {
          const v = await runVisionOp('vision.verify', { task });
          if (v.ok && v.result.done) {
            out('vision verified complete: ' + (v.result.evidence || ''));
            return { ok: true, iterations: iter, apiCalls, message: plan.message || '',
              visionVerified: true, visionEvidence: v.result.evidence || '' };
          }
          if (v.ok && !v.result.done) {
            out('vision says NOT done yet: ' + (v.result.missing || v.result.evidence || ''));
            messages.push({ role: 'user', content:
              'RESULTS:\n' + (results.join('\n') || '(no ops)') +
              '\n\nVISION VERIFY: the screen does NOT show the task complete yet. ' +
              'Evidence seen: ' + (v.result.evidence || '(none)') +
              ' Still missing: ' + (v.result.missing || '(unspecified)') +
              '\nFix it with the next ops, then verify again before done:true.' });
            continue;
          }
          // Vision unavailable (endpoint off / API error): accept
          // the model's done but say plainly it was NOT verified.
          out('vision verify unavailable (' + (v.error || 'unknown') + ') — accepting done UNVERIFIED');
          return { ok: true, iterations: iter, apiCalls, message: plan.message || '',
            visionVerified: false, visionError: v.error || 'unknown' };
        }
        out('model reports the task complete (verified in results above).');
        return { ok: true, iterations: iter, apiCalls, message: plan.message || '', visionVerified };
      }
      if (plan.done && (anyBlocked || blockedPending)) {
        // Never stop at a blocked step (owner order): recover via
        // another selector/route/site/tool. Only a user denial of
        // money/irreversible approval, password/CAPTCHA, or cancel
        // may end the task — and then honestly, resumable.
        const userDenied = hardStop;
        if (!userDenied && iter < maxIter && recoveryAttempts < 10) {
          recoveryAttempts++; opsAtBlock = executedOps;
          blockedPending = false;
          messages.push({ role: 'user', content:
            'RESULTS:\n' + (results.join('\n') || '(no ops)') +
            '\n\nNOT DONE: a step was blocked but the task must continue to the end. Recover: read the page/screenshot, try another selector, route, site, app or tool that achieves the same goal. Do not repeat the exact failing op. Only stop for user approval/money/password/CAPTCHA.' });
          continue;
        }
        return { ok: false, reason: 'blocked', iterations: iter, apiCalls, message: plan.message || '' };
      }
      messages.push({
        role: 'user',
        content: 'RESULTS:\n' + (results.join('\n') || '(no ops)') +
          (pendingImages ? '\n(The screenshot is attached as an image to this turn — look at it.)' : '') +
          '\n\nVerify the outcome (read back / page text / screenshot / vision.verify). If fully complete and verified, reply {"done":true,"ops":[],"message":"..."}. Otherwise reply with the next ops.',
      });
    }
    return { ok: false, reason: 'max-iterations', iterations: maxIter, apiCalls };
  } finally {
    /* Remote tasks keep the SAME tab alive across the recovery
       run and the next task (sign-in session + YouTube page);
       local runs close as before. */
    if (!keepBrowser) await exec.closeBrowser();
  }
}

module.exports = { runDesktopTask, DESKTOP_INSTRUCTIONS };
