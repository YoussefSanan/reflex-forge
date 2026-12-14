'use strict';
/**
 * wan-job.js — resilient Wan 2.2 TI2V-5B generation jobs on the
 * user's own linked computer. Zero API cost: weights live in a
 * local models dir on that computer, never in the repo/browser.
 *
 * Resilience contract (the mid-task stop fix):
 *  - Every job has a stable jobId + idempotency key (hash of
 *    prompt/image/params). Re-submitting the same request returns
 *    the SAME job — generation is never duplicated.
 *  - Job state is persisted atomically on disk before spawn, so a
 *    runner restart / connection drop reattaches to the same job:
 *    pid alive -> keep following; output MP4 present -> done;
 *    pid dead & no output -> 'interrupted' (explicit retry, same
 *    jobId, attempts+1) instead of a silent duplicate.
 *  - The generator runs as a detached child writing a log file;
 *    progress is parsed from the log and reported, which also
 *    feeds the device task's activity heartbeat (see
 *    integration/wan-task.js) so the 4-minute idle killer in
 *    remote.js can no longer murder a 9-minute generation.
 *  - Cancel kills the process tree. Retry is only allowed from
 *    failed/interrupted/cancelled and never when a valid MP4
 *    already exists.
 *  - GPU eligibility is checked BEFORE any download/spawn:
 *    TI2V-5B 720p needs >=24GB VRAM (official README). Ineligible
 *    devices get a typed error with requirements — never a paid
 *    fallback.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const MIN_VRAM_MIB = 23000; // 24GB cards report ~24564MiB
const MIN_FREE_DISK_BYTES = 40 * 1024 ** 3; // weights + outputs headroom
const SIZES = ['1280*704', '704*1280'];
const STATES = ['queued', 'running', 'done', 'failed', 'interrupted', 'cancelled', 'ineligible'];

function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

function idempotencyKey({ prompt, imagePath, size, seed }) {
  let imgHash = '';
  if (imagePath && fs.existsSync(imagePath)) imgHash = sha(fs.readFileSync(imagePath));
  return sha([prompt || '', imgHash, size || SIZES[0], seed == null ? '' : seed].join('|')).slice(0, 32);
}

/** Parse `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits` */
function parseNvidiaSmi(out) {
  const gpus = String(out || '').trim().split(/\r?\n/).filter(Boolean).map((line) => {
    const i = line.lastIndexOf(',');
    return { name: line.slice(0, i).trim(), vramMiB: parseInt(line.slice(i + 1), 10) || 0 };
  });
  return gpus;
}

function detectGpu(execFn) {
  const run = execFn || ((cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 15000 }));
  try {
    const out = run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']);
    const gpus = parseNvidiaSmi(out);
    if (!gpus.length) return { found: false, gpus: [], reason: 'no_gpu' };
    const best = gpus.reduce((a, b) => (b.vramMiB > a.vramMiB ? b : a));
    return { found: true, gpus, best };
  } catch (_) {
    return { found: false, gpus: [], reason: 'nvidia_smi_missing' };
  }
}

function freeDiskBytes(dir) {
  try {
    const st = fs.statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch (_) { return null; }
}

function checkEligibility({ gpu, freeBytes } = {}) {
  const problems = [];
  if (!gpu || !gpu.found) problems.push('لا يوجد GPU NVIDIA على هذا الجهاز (nvidia-smi غير متاح).');
  else if (gpu.best.vramMiB < MIN_VRAM_MIB) {
    problems.push(`ذاكرة GPU الحالية ${(gpu.best.vramMiB / 1024).toFixed(1)}GB (${gpu.best.name}) أقل من المطلوب 24GB لتشغيل Wan 2.2 TI2V-5B بدقة 720p.`);
  }
  if (freeBytes != null && freeBytes < MIN_FREE_DISK_BYTES) {
    problems.push(`المساحة الحرة ${(freeBytes / 1024 ** 3).toFixed(1)}GB أقل من المطلوب ~40GB للأوزان والمخرجات.`);
  }
  return { eligible: problems.length === 0, problems,
    requirements: 'NVIDIA GPU بذاكرة 24GB على الأقل (مثل RTX 4090)، ~40GB مساحة حرة، Python + PyTorch >= 2.4.' };
}

/** Official generate.py args (Wan-Video/Wan2.2 README, TI2V-5B). */
function buildWanArgs({ prompt, imagePath, size, ckptDir, seed }) {
  const args = ['generate.py', '--task', 'ti2v-5B', '--size', size || SIZES[0],
    '--ckpt_dir', ckptDir, '--offload_model', 'True', '--convert_model_dtype', '--t5_cpu',
    '--prompt', String(prompt || '')];
  if (imagePath) args.push('--image', imagePath);
  if (seed != null) args.push('--base_seed', String(seed));
  return args;
}

/** Progress from generator log: tqdm "45%|" or "step 12/50". */
function parseProgress(logText) {
  const t = String(logText || '');
  let pct = null;
  const pcts = [...t.matchAll(/(\d{1,3})%\|/g)];
  if (pcts.length) pct = Math.min(100, parseInt(pcts[pcts.length - 1][1], 10));
  const steps = [...t.matchAll(/step\s+(\d+)\s*\/\s*(\d+)/gi)];
  if (steps.length) {
    const [, a, b] = steps[steps.length - 1];
    if (Number(b) > 0) pct = Math.min(100, Math.round((Number(a) / Number(b)) * 100));
  }
  return pct;
}

function isValidMp4(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(12);
    const n = fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    return n >= 8 && buf.toString('ascii', 4, 8) === 'ftyp' && fs.statSync(file).size > 1024;
  } catch (_) { return false; }
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

class WanJobManager {
  /**
   * opts: { rootDir (jobs+outputs), wanRepoDir, ckptDir, python,
   *         gpuInfo (inject for tests), spawnFn, now }
   */
  constructor(opts = {}) {
    this.rootDir = opts.rootDir || path.join(process.cwd(), 'reflex-wan-jobs');
    this.wanRepoDir = opts.wanRepoDir || path.join(this.rootDir, 'Wan2.2');
    this.ckptDir = opts.ckptDir || path.join(this.rootDir, 'models', 'Wan2.2-TI2V-5B');
    this.python = opts.python || 'python';
    this.gpuInfo = opts.gpuInfo || null; // null -> detect at submit
    this.freeBytes = opts.freeBytes != null ? opts.freeBytes : null;
    this.spawnFn = opts.spawnFn || spawn;
    this.jobsDir = path.join(this.rootDir, 'jobs');
    this.outDir = path.join(this.rootDir, 'outputs');
    fs.mkdirSync(this.jobsDir, { recursive: true });
    fs.mkdirSync(this.outDir, { recursive: true });
  }

  jobFile(id) { return path.join(this.jobsDir, id + '.json'); }
  outputFile(id) { return path.join(this.outDir, id + '.mp4'); }
  logFile(id) { return path.join(this.jobsDir, id + '.log'); }

  save(job) {
    job.updatedAt = Date.now();
    const tmp = this.jobFile(job.id) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(job, null, 2));
    fs.renameSync(tmp, this.jobFile(job.id)); // atomic
    return job;
  }
  load(id) {
    try { return JSON.parse(fs.readFileSync(this.jobFile(id), 'utf8')); } catch (_) { return null; }
  }
  list() {
    return fs.readdirSync(this.jobsDir).filter((f) => f.endsWith('.json'))
      .map((f) => this.load(f.slice(0, -5))).filter(Boolean);
  }
  findByKey(key) { return this.list().find((j) => j.idempotencyKey === key) || null; }

  /**
   * Submit (idempotent). Returns { job, created }.
   * Throws typed {code:'WAN_INELIGIBLE', problems, requirements}
   * before any download/spawn when the device cannot run it.
   */
  submit({ prompt, imagePath, size, seed } = {}) {
    if (!prompt || !String(prompt).trim()) {
      const e = new Error('اكتب وصف الفيديو أولاً.'); e.code = 'WAN_NO_PROMPT'; throw e;
    }
    if (size && !SIZES.includes(size)) {
      const e = new Error('الدقة المدعومة: 1280*704 أو 704*1280 (720p).'); e.code = 'WAN_BAD_SIZE'; throw e;
    }
    const key = idempotencyKey({ prompt, imagePath, size, seed });
    const existing = this.findByKey(key);
    if (existing) {
      const refreshed = this.refresh(existing.id);
      if (['queued', 'running', 'done'].includes(refreshed.state)) {
        return { job: refreshed, created: false }; // never duplicate
      }
      // failed/interrupted/cancelled: same job, explicit retry path
      return { job: this.retry(refreshed.id), created: false };
    }
    const gpu = this.gpuInfo || detectGpu();
    const elig = checkEligibility({ gpu,
      freeBytes: this.freeBytes != null ? this.freeBytes : freeDiskBytes(this.rootDir) });
    if (!elig.eligible) {
      const e = new Error(elig.problems.join(' '));
      e.code = 'WAN_INELIGIBLE'; e.problems = elig.problems; e.requirements = elig.requirements;
      throw e;
    }
    const job = {
      id: 'wan_' + key.slice(0, 16), idempotencyKey: key,
      prompt: String(prompt), imagePath: imagePath || null,
      size: size || SIZES[0], seed: seed == null ? null : seed,
      state: 'queued', progress: 0, pid: null, attempts: 0,
      output: null, error: null, createdAt: Date.now(), updatedAt: Date.now(),
    };
    this.save(job);
    this.start(job);
    return { job: this.load(job.id), created: true };
  }

  start(job) {
    job.attempts += 1;
    job.state = 'running'; job.progress = 0; job.error = null;
    job.startedAt = Date.now();
    const args = buildWanArgs({ prompt: job.prompt, imagePath: job.imagePath,
      size: job.size, ckptDir: this.ckptDir, seed: job.seed });
    // generate.py writes its own mp4 name in cwd; we run in a
    // per-job workdir and adopt the produced mp4 as output.
    const workDir = path.join(this.jobsDir, job.id + '.work');
    fs.mkdirSync(workDir, { recursive: true });
    job.workDir = workDir;
    const logFd = fs.openSync(this.logFile(job.id), 'a');
    const child = this.spawnFn(this.python, args, {
      cwd: this.wanRepoDir, detached: true, stdio: ['ignore', logFd, logFd],
      env: { ...process.env, WAN_JOB_ID: job.id, WAN_WORK_DIR: workDir },
    });
    job.pid = child.pid || null;
    this.save(job); // persisted BEFORE we rely on the child
    if (child.unref) child.unref();
    return job;
  }

  /** Reconcile persisted state with reality after reconnect/restart. */
  refresh(id) {
    const job = this.load(id);
    if (!job) return null;
    if (job.state === 'done' || job.state === 'cancelled') return job;
    // Adopt a finished mp4 from the workdir (generator done while
    // we were disconnected) — no regeneration.
    const candidates = [this.outputFile(id)];
    if (job.workDir && fs.existsSync(job.workDir)) {
      for (const f of fs.readdirSync(job.workDir)) {
        if (f.endsWith('.mp4')) candidates.push(path.join(job.workDir, f));
      }
    }
    const found = candidates.find((f) => isValidMp4(f));
    if (found) {
      if (found !== this.outputFile(id)) fs.copyFileSync(found, this.outputFile(id));
      job.state = 'done'; job.progress = 100; job.output = this.outputFile(id);
      job.pid = null; job.finishedAt = Date.now();
      return this.save(job);
    }
    if (job.state === 'running') {
      let logText = '';
      try { logText = fs.readFileSync(this.logFile(id), 'utf8').slice(-20000); } catch (_) {}
      const pct = parseProgress(logText);
      if (pct != null) job.progress = Math.max(job.progress || 0, pct);
      if (!pidAlive(job.pid)) {
        // Generator died (disconnect/crash/OOM) with no output.
        // Mark interrupted with the log tail — retry is explicit.
        job.state = 'interrupted'; job.pid = null;
        job.error = 'توقف التوليد قبل اكتماله (انقطاع أو خطأ). آخر سطور السجل: ' +
          logText.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 400);
      }
      return this.save(job);
    }
    return job;
  }

  cancel(id) {
    const job = this.load(id);
    if (!job) return null;
    if (job.state === 'running' && job.pid) {
      try { process.kill(-job.pid, 'SIGTERM'); } catch (_) {
        try { process.kill(job.pid, 'SIGTERM'); } catch (_) {}
      }
    }
    if (job.state !== 'done') { job.state = 'cancelled'; job.pid = null; }
    return this.save(job);
  }

  retry(id) {
    const job = this.refresh(id);
    if (!job) return null;
    if (job.state === 'done' || job.state === 'running' || job.state === 'queued') return job;
    return this.start(job); // same jobId, attempts+1
  }
}

module.exports = { WanJobManager, detectGpu, parseNvidiaSmi, checkEligibility,
  buildWanArgs, parseProgress, isValidMp4, idempotencyKey, MIN_VRAM_MIB, SIZES, STATES };
