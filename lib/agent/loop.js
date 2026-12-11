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
const { Memory } = require('./memory');

const DESKTOP_INSTRUCTIONS = [
  'You are Reflex Code desktop agent — بيسلّمك الشغل جاهز, controlling the user\'s own computer through a local runner with approval gates.',
  'Reply with ONE JSON object only: {"plan":"...","ops":[...],"done":false,"message":"..."}',
  'Desktop ops (paths may be absolute; outside the project sandbox the user must approve):',
  '- {"op":"fs.list","path":"/abs/or/relative"} {"op":"fs.read","path":"..."} {"op":"fs.stat","path":"..."}',
  '- {"op":"fs.write","path":"...","content":"..."} {"op":"fs.mkdir","path":"..."} {"op":"fs.copy","from":"...","to":"..."}',
  '- {"op":"fs.move","from":"...","to":"..."} {"op":"fs.delete","path":"..."} (delete goes to trash, always needs approval)',
  '- {"op":"shell.run","command":"...","cwd":"optional"}',
  '- {"op":"open.url","url":"https://..."} {"op":"open.app","app":"Calculator"}',
  '- {"op":"browser.navigate","url":"https://..."} {"op":"browser.click","selector":"#id"} or {"op":"browser.click","text":"Visible label"}',
  '- {"op":"browser.type","selector":"#q","value":"text"} — NEVER type login credentials or card data; the runner refuses those fields.',
  '- {"op":"browser.submit","text":"Send"} (always needs approval) {"op":"browser.text"} {"op":"browser.screenshot","path":"optional.png"}',
  '- {"op":"screen.screenshot","path":"optional.png"} {"op":"verify.text","contains":"expected page text"}',
  'Real desktop input ops (mouse/keyboard/windows OUTSIDE the browser — EVERY one is critical tier: the user approves each single action, --yes never covers them):',
  '- {"op":"desktop.status"} {"op":"desktop.screen.info"} {"op":"desktop.mouse.position"} {"op":"desktop.window.list"} (read-only observation)',
  '- {"op":"desktop.mouse.move","x":100,"y":200} {"op":"desktop.mouse.click","x":100,"y":200,"button":"left|middle|right","clicks":1} (clicks:2 = double-click; omit x/y to click in place)',
  '- {"op":"desktop.mouse.drag","fromX":0,"fromY":0,"toX":300,"toY":200} {"op":"desktop.mouse.scroll","x":100,"y":200,"dy":5} (positive dy scrolls down, dx horizontal)',
  '- {"op":"desktop.key.type","text":"hello"} {"op":"desktop.key.press","keys":"ctrl+shift+t"} — NEVER type login credentials or card data; the runner refuses sign-in/payment windows outright.',
  '- {"op":"desktop.window.focus","title":"substring"} or {"id":"from window.list"}; same targeting for desktop.window.move {"x","y"}, desktop.window.resize {"width","height"}, desktop.window.close',
  '- {"op":"desktop.app.launch","app":"gedit","args":["optional"]} {"op":"desktop.app.focus","app":"Calculator"}',
  '- Before desktop input: desktop.window.list + screen.screenshot/vision.locate to get real coordinates, focus the target window, act, then screenshot to verify. Coordinates are absolute screen pixels.',
  '- {"op":"memory.remember","text":"durable fact/preference about the user"} {"op":"memory.forget","query":"..."} — long-term memory, loaded at task start. NEVER store login credentials, keys, or payment data; the runner redacts sensitive values.',
  'Vision ops (you SEE the screenshot; use them when page text is not enough):',
  '- {"op":"vision.describe","question":"optional focus"} — what is on screen + element coordinates',
  '- {"op":"vision.locate","target":"the blue Save button"} — returns pixels {x,y}; then {"op":"browser.clickAt","x":123,"y":456} clicks there (needs approval)',
  '- {"op":"vision.verify","task":"what should be true now"} — vision checks the screen and answers done/evidence',
  'A screenshot you take is attached as an image to your next turn, so you can look before acting.',
  'After your ops run you get RESULTS with each outcome. VERIFY before done: read the file back, check page text, or screenshot/vision.verify. If a result is BLOCKED, the user denied it — do not retry the same action; adapt or finish with done:true and explain in message.',
  'Set done:true only when the task is verified complete.',
].join('\n');

const BROWSER_MUTATIONS = new Set([
  'browser.navigate', 'browser.click', 'browser.clickAt',
  'browser.type', 'browser.submit',
]);

async function runDesktopTask({ api, dir, task, maxIter = 6, confirm = null, autoYes = false,
  out = console.log, executor = null, browserOpts = {}, visionEnabled = true,
  memory = null, useMemory = true, onApiCall = null }) {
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
  let visionVerified = false; // vision confirmed the final state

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
      out('--- iteration ' + iter + '/' + maxIter + ' ---');
      let reply;
      try {
        apiCalls++;
        const call = { messages, instructions: DESKTOP_INSTRUCTIONS, assistantName: 'Reflex Code' };
        if (visionEnabled && pendingImages) call.images = pendingImages;
        pendingImages = null;
        reply = await api.chat(call);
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
      if (plan.plan) out('plan: ' + plan.plan);
      const results = [];
      let anyBlocked = false;
      for (const raw of plan.ops) {
        const action = String(raw.op || '');
        out('  op: ' + action);
        let r;
        if ((action === 'memory.remember' || action === 'memory.forget') && mem) {
          // Memory writes are write-tier: in the background the
          // confirm() queues them unless the job scope allows it;
          // interactively autoYes covers them like other writes.
          const allowed = autoYes || !confirm || await confirm(action, action + ' [write]', 'write');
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
        if (r.blocked) { anyBlocked = true; blockedPending = true; }
        else if (r.ok) blockedPending = false;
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
    await exec.closeBrowser();
  }
}

module.exports = { runDesktopTask, DESKTOP_INSTRUCTIONS };
