'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { diffLines, previewOp, authorize, isMutating } = require('../lib/permissions');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'forge-perm-')); }

test('isMutating: read is safe, write/edit/delete/run mutate', () => {
  assert.strictEqual(isMutating({ op: 'read' }), false);
  for (const op of ['write', 'edit', 'delete', 'run']) assert.strictEqual(isMutating({ op }), true);
});

test('diffLines: marks removals and additions', () => {
  const d = diffLines('a\nb\nc', 'a\nx\nc');
  assert.ok(d.includes('- b'));
  assert.ok(d.includes('+ x'));
  assert.ok(d.includes('  a'));
  assert.ok(d.includes('  c'));
});

test('authorize: read-only blocks mutations, allows reads', async () => {
  const dir = tmp();
  assert.strictEqual((await authorize(dir, { op: 'write', path: 'a.txt', content: 'x' }, 'read-only')).allowed, false);
  assert.strictEqual((await authorize(dir, { op: 'run', command: 'ls' }, 'read-only')).allowed, false);
  assert.strictEqual((await authorize(dir, { op: 'read', path: 'a.txt' }, 'read-only')).allowed, true);
});

/* Updated 2026-12-15 (intentional new behaviour): delete/run are
 * never-auto — auto mode covers routine write/edit only, and
 * delete/shell need an explicit confirm in EVERY mode. The old
 * expectation (auto allows delete) described the removed bypass. */
test('authorize: auto allows routine writes; delete/run are never-auto', async () => {
  const dir = tmp();
  assert.strictEqual((await authorize(dir, { op: 'write', path: 'a.txt', content: 'x' }, 'auto')).allowed, true);
  assert.strictEqual((await authorize(dir, { op: 'delete', path: 'a.txt' }, 'auto')).allowed, false,
    'delete without a confirmer is refused even in auto');
  assert.strictEqual((await authorize(dir, { op: 'run', command: 'ls' }, 'auto')).allowed, false,
    'shell without a confirmer is refused even in auto');
  // With an explicit confirmer, the exact op can still be approved.
  let asked = null;
  const yes = await authorize(dir, { op: 'delete', path: 'a.txt' }, 'auto',
    async (op) => { asked = op; return true; });
  assert.strictEqual(yes.allowed, true);
  assert.strictEqual(asked.op, 'delete');
  const no = await authorize(dir, { op: 'run', command: 'ls' }, 'auto', async () => false);
  assert.strictEqual(no.allowed, false);
});

test('authorize: ask consults the confirmer with a diff preview', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'old\nline\n', 'utf8');
  let seen = '';
  const yes = await authorize(dir, { op: 'write', path: 'a.txt', content: 'new\nline\n' }, 'ask',
    async (op, preview) => { seen = preview; return true; });
  assert.strictEqual(yes.allowed, true);
  assert.ok(seen.includes('- old'));
  assert.ok(seen.includes('+ new'));
  const no = await authorize(dir, { op: 'write', path: 'a.txt', content: 'z\n' }, 'ask', async () => false);
  assert.strictEqual(no.allowed, false);
  assert.strictEqual(no.reason, 'denied by user');
});

test('previewOp: edit shows -/+ pair, run shows the command', () => {
  const dir = tmp();
  const e = previewOp(dir, { op: 'edit', path: 'a.js', find: 'x = 1', replace: 'x = 2' });
  assert.ok(e.includes('- x = 1') && e.includes('+ x = 2'));
  const r = previewOp(dir, { op: 'run', command: 'npm test' });
  assert.ok(r.includes('npm test'));
  const n = previewOp(dir, { op: 'write', path: 'new.txt', content: 'hello\n' });
  assert.ok(n.startsWith('create new.txt'));
  assert.ok(n.includes('+ hello'));
});
