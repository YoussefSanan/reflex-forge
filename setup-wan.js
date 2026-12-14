'use strict';
/**
 * setup-wan.js — one-time install on the LINKED COMPUTER only.
 * Eligibility (GPU >=24GB VRAM + free disk) is checked FIRST;
 * nothing is downloaded on an ineligible device. Weights go to a
 * local models dir, never into the Reflex repo or browser bundle.
 * Usage: node setup-wan.js [rootDir]
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { detectGpu, checkEligibility } = require('./lib/wan-job');

const root = process.argv[2] || path.join(process.cwd(), 'reflex-wan-jobs');
fs.mkdirSync(root, { recursive: true });
const gpu = detectGpu();
let free = null;
try { const st = fs.statfsSync(root); free = Number(st.bavail) * Number(st.bsize); } catch (_) {}
const elig = checkEligibility({ gpu, freeBytes: free });
console.log('GPU:', gpu.found ? `${gpu.best.name} ${(gpu.best.vramMiB / 1024).toFixed(1)}GB` : 'غير موجود');
if (!elig.eligible) {
  console.error('الجهاز غير مؤهل — لم يتم تنزيل أي شيء.');
  elig.problems.forEach((p) => console.error('-', p));
  console.error('المتطلبات:', elig.requirements);
  process.exit(2);
}
const run = (cmd, args, cwd) => {
  console.log('>', cmd, args.join(' '));
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: cwd || root });
  if (r.status !== 0) { console.error('فشل:', cmd); process.exit(r.status || 1); }
};
const repo = path.join(root, 'Wan2.2');
if (!fs.existsSync(path.join(repo, 'generate.py'))) {
  run('git', ['clone', 'https://github.com/Wan-Video/Wan2.2.git', repo]);
}
run('python', ['-m', 'pip', 'install', '-r', 'requirements.txt'], repo); // torch>=2.4, flash_attn last if it fails
run('python', ['-m', 'pip', 'install', 'huggingface_hub[cli]']);
const ckpt = path.join(root, 'models', 'Wan2.2-TI2V-5B');
if (!fs.existsSync(path.join(ckpt, 'config.json'))) {
  run('huggingface-cli', ['download', 'Wan-AI/Wan2.2-TI2V-5B', '--local-dir', ckpt]);
}
console.log('جاهز. الأوزان محليًا في:', ckpt);
