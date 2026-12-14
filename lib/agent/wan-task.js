'use strict';
/**
 * wan-task.js — adapter from a Reflex device task to a Wan job.
 *
 * ROOT CAUSE of "task stops mid-execution" for long generations:
 * remote.js serve() races executeTask against an idle timer
 * (taskIdleTimeoutMs, default 240s). A Wan generation runs ~9
 * minutes silently, so at 4 minutes the race declares timeout,
 * posts result=failed, and frees the queue — while the orphaned
 * executeTask keeps running detached (duplicate/confused state).
 *
 * Fix: poll the persisted job and call onActivity() on every
 * poll (progress or not), so the idle timer only fires when the
 * job itself is truly stuck/dead. The hard 6h cap still applies.
 * Reconnect: submit() is idempotent, so a resumed device task
 * reattaches to the same jobId instead of regenerating.
 */
const { WanJobManager } = require('../wan-job');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function executeWanTask(task, opts = {}) {
  const mgr = opts.manager || new WanJobManager(opts.managerOpts);
  const pollMs = opts.pollMs || 5000;
  const sleepFn = opts.sleepFn || sleep;
  const onActivity = opts.onActivity || (() => {});
  const report = opts.report || (() => {});
  let submitted;
  try {
    submitted = mgr.submit({
      prompt: task.prompt || task.text,
      imagePath: task.imagePath || null,
      size: task.size, seed: task.seed,
    });
  } catch (e) {
    if (e.code === 'WAN_INELIGIBLE') {
      return { status: 'failed', summary: 'الجهاز غير مؤهل لتوليد Wan محليًا: ' +
        e.problems.join(' ') + ' المتطلبات: ' + e.requirements +
        ' لم يتم استخدام أي خدمة مدفوعة.' };
    }
    throw e;
  }
  let job = submitted.job;
  report({ jobId: job.id, state: job.state, progress: job.progress,
    label: submitted.created ? 'بدأ توليد الفيديو على جهازك' : 'أكمل متابعة نفس مهمة الفيديو' });
  while (true) {
    onActivity(); // heartbeat for remote.js idle timer
    job = mgr.refresh(job.id);
    report({ jobId: job.id, state: job.state, progress: job.progress,
      label: job.state === 'running' ? `جارٍ توليد الفيديو ${job.progress || 0}%` : job.state });
    if (job.state === 'done') {
      return { status: 'done', jobId: job.id, output: job.output,
        summary: 'تم توليد الفيديو على جهازك: ' + job.output };
    }
    if (job.state === 'interrupted' || job.state === 'failed' || job.state === 'cancelled') {
      return { status: 'failed', jobId: job.id, retryable: job.state !== 'cancelled',
        summary: job.error || ('توقفت مهمة الفيديو: ' + job.state) +
          ' — أعد الطلب وسيكمل من نفس المهمة دون توليد مكرر.' };
    }
    if (opts.signal && opts.signal.aborted) { mgr.cancel(job.id); }
    await sleepFn(pollMs);
  }
}

module.exports = { executeWanTask };
