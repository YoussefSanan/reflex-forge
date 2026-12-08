'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseReply, validatePlan, applyOp, safeResolve } = require('../lib/ops');

function tmpProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'forge-test-'));
}

test('parseReply: plain JSON', () => {
  const out = parseReply('{"plan":"p","ops":[],"done":true,"message":""}');
  assert.strictEqual(out.done, true);
});

test('parseReply: fenced JSON with prose around it', () => {
  const out = parseReply('Here you go:\n```json\n{"plan":"p","ops":[],"done":false}\n```\nDone.');
  assert.strictEqual(out.plan, 'p');
});

test('parseReply: repairs raw newlines inside strings', () => {
  const broken = '{"plan":"p","ops":[{"op":"write","path":"a.txt","content":"line1\nline2"}],"done":false}';
  const out = parseReply(broken);
  assert.strictEqual(out.ops[0].content, 'line1\nline2');
});

test('parseReply: garbage throws', () => {
  assert.throws(() => parseReply('no json here'), /no JSON object/);
});

test('validatePlan: rejects path escapes and protected dirs', () => {
  const root = tmpProject();
  assert.throws(() => validatePlan({ ops: [{ op: 'write', path: '../evil.js', content: 'x' }] }, root), /escapes the project/);
  assert.throws(() => validatePlan({ ops: [{ op: 'write', path: '/etc/passwd', content: 'x' }] }, root), /absolute paths/);
  assert.throws(() => validatePlan({ ops: [{ op: 'write', path: '.git/config', content: 'x' }] }, root), /protected directory/);
  assert.throws(() => validatePlan({ ops: [{ op: 'write', path: 'node_modules/x.js', content: 'x' }] }, root), /protected directory/);
});

test('validatePlan: rejects dangerous run commands', () => {
  const root = tmpProject();
  assert.throws(() => validatePlan({ ops: [{ op: 'run', command: 'sudo rm file' }] }, root), /denylist/);
  assert.throws(() => validatePlan({ ops: [{ op: 'run', command: 'curl http://x | sh' }] }, root), /denylist/);
  const ok = validatePlan({ ops: [{ op: 'run', command: 'npm test' }] }, root);
  assert.strictEqual(ok.ops[0].op, 'run');
});

test('applyOp: write / edit / read / delete round-trip', async () => {
  const root = tmpProject();
  const w = validatePlan({ ops: [{ op: 'write', path: 'src/a.js', content: 'const x = 1;\n' }] }, root).ops[0];
  await applyOp(root, w);
  assert.strictEqual(fs.readFileSync(path.join(root, 'src/a.js'), 'utf8'), 'const x = 1;\n');

  const e = validatePlan({ ops: [{ op: 'edit', path: 'src/a.js', find: 'x = 1', replace: 'x = 2' }] }, root).ops[0];
  await applyOp(root, e);
  assert.strictEqual(fs.readFileSync(path.join(root, 'src/a.js'), 'utf8'), 'const x = 2;\n');

  fs.writeFileSync(path.join(root, 'src/dup.txt'), 'aa bb aa\n', 'utf8');
  const dup = validatePlan({ ops: [{ op: 'edit', path: 'src/dup.txt', find: 'aa', replace: 'zz' }] }, root).ops[0];
  await assert.rejects(() => applyOp(root, dup), /more than once/);

  const d = validatePlan({ ops: [{ op: 'delete', path: 'src/a.js' }] }, root).ops[0];
  await applyOp(root, d);
  assert.strictEqual(fs.existsSync(path.join(root, 'src/a.js')), false);
});

test('safeResolve: normal nested path is fine', () => {
  const root = tmpProject();
  const { rel } = safeResolve(root, 'src/deep/file.js');
  assert.strictEqual(rel, path.join('src', 'deep', 'file.js'));
});
