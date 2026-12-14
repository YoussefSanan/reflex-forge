'use strict';
/* verify-wan-job — fake generator (no GPU/weights): proves
 * idempotency, disconnect/reattach, no duplicate generation,
 * cancel, retry, ineligible-device refusal, MP4 validation. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { WanJobManager, parseNvidiaSmi, checkEligibility, buildWanArgs, parseProgress } =
  require('../lib/wan-job');
const { executeWanTask } = require('../lib/agent/wan-task');

let pass = 0;
const ok = (name, cond) => { assert(cond, name); pass++; console.log('ok -', name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wan-test-'));
const repo = path.join(root, 'Wan2.2'); fs.mkdirSync(repo, { recursive: true });
// Fake generate.py: logs progress, writes a valid-ftyp mp4 into WAN_WORK_DIR.
fs.writeFileSync(path.join(repo, 'generate.py'), `
import os, time, sys
print("step 1/4", flush=True)
time.sleep(float(os.environ.get("FAKE_WAN_SLEEP", "0.6")))
print(" 50%|#####     |", flush=True)
time.sleep(float(os.environ.get("FAKE_WAN_SLEEP", "0.6")))
out = os.path.join(os.environ["WAN_WORK_DIR"], "wan_out.mp4")
with open(out, "wb") as f:
    f.write(b"\\x00\\x00\\x00\\x18ftypmp42" + b"\\x00" * 4096)
print("step 4/4 done", flush=True)
`);
const GPU_OK = { found: true, gpus: [{ name: 'RTX 4090', vramMiB: 24564 }],
  best: { name: 'RTX 4090', vramMiB: 24564 } };
const mk = () => new WanJobManager({ rootDir: root, wanRepoDir: repo,
  ckptDir: path.join(root, 'models'), python: 'python3', gpuInfo: GPU_OK, freeBytes: 1e12 });

(async () => {
  // unit: parsing / eligibility / official args
  ok('nvidia-smi parse', parseNvidiaSmi('NVIDIA GeForce RTX 4090, 24564')[0].vramMiB === 24564);
  ok('16GB ineligible', !checkEligibility({ gpu: { found: true, best: { name: 'RTX 4060 Ti', vramMiB: 16380 } }, freeBytes: 1e12 }).eligible);
  ok('24GB eligible', checkEligibility({ gpu: GPU_OK, freeBytes: 1e12 }).eligible);
  ok('no GPU ineligible', !checkEligibility({ gpu: { found: false }, freeBytes: 1e12 }).eligible);
  const args = buildWanArgs({ prompt: 'cat', imagePath: 'a.jpg', ckptDir: '/m' });
  ok('official ti2v args', args.includes('ti2v-5B') && args.includes('--t5_cpu') &&
     args.includes('--image') && args.includes('1280*704'));
  ok('progress parse', parseProgress('step 3/4') === 75 && parseProgress(' 50%|##') === 50);

  // ineligible device: typed refusal, nothing spawned/downloaded
  const weak = new WanJobManager({ rootDir: root, wanRepoDir: repo, python: 'python3',
    gpuInfo: { found: true, best: { name: 'GTX 1660', vramMiB: 6144 } } });
  let code = null;
  try { weak.submit({ prompt: 'x' }); } catch (e) { code = e.code; }
  ok('ineligible submit refused', code === 'WAN_INELIGIBLE');

  // submit + duplicate submit while running = same job, one generation
  const mgr = mk();
  const a = mgr.submit({ prompt: 'قطة على مركب' });
  const b = mgr.submit({ prompt: 'قطة على مركب' });
  ok('idempotent same job', a.job.id === b.job.id && a.created && !b.created);
  ok('attempts not duplicated', mgr.load(a.job.id).attempts === 1);

  // disconnect: brand-new manager (runner restart) reattaches, finishes
  const mgr2 = mk();
  let job = mgr2.refresh(a.job.id);
  ok('reattach running/done', ['running', 'done'].includes(job.state));
  for (let i = 0; i < 40 && job.state === 'running'; i++) { await sleep(250); job = mgr2.refresh(a.job.id); }
  ok('job done after reconnect', job.state === 'done' && job.progress === 100);
  ok('valid mp4 output', fs.existsSync(job.output) && fs.statSync(job.output).size > 1024);
  const c = mgr2.submit({ prompt: 'قطة على مركب' });
  ok('done job never regenerates', !c.created && c.job.state === 'done' && c.job.attempts === 1);

  // interrupted: kill generator mid-run, refresh -> interrupted, retry same id
  process.env.FAKE_WAN_SLEEP = '30';
  const d = mgr.submit({ prompt: 'slow job' });
  await sleep(400);
  try { process.kill(-d.job.pid, 'SIGKILL'); } catch (_) { process.kill(d.job.pid, 'SIGKILL'); }
  await sleep(300);
  let dj = mgr.refresh(d.job.id);
  ok('killed generator -> interrupted', dj.state === 'interrupted' && !!dj.error);
  process.env.FAKE_WAN_SLEEP = '0.3';
  dj = mgr.retry(d.job.id);
  ok('retry same jobId attempts+1', dj.id === d.job.id && dj.attempts === 2 && dj.state === 'running');
  for (let i = 0; i < 40 && dj.state === 'running'; i++) { await sleep(250); dj = mgr.refresh(d.job.id); }
  ok('retry completes', dj.state === 'done');

  // cancel
  process.env.FAKE_WAN_SLEEP = '30';
  const e1 = mgr.submit({ prompt: 'cancel me' });
  await sleep(300);
  const cancelled = mgr.cancel(e1.job.id);
  ok('cancel state', cancelled.state === 'cancelled');
  delete process.env.FAKE_WAN_SLEEP;

  // adapter: onActivity heartbeat fires while polling (idle-killer fix)
  let beats = 0;
  const res = await executeWanTask({ prompt: 'adapter job' },
    { manager: mk(), pollMs: 200, onActivity: () => beats++ });
  ok('adapter done + heartbeat', res.status === 'done' && beats >= 2 && !!res.output);

  console.log(`\nverify-wan-job: ${pass}/${pass} PASS`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
