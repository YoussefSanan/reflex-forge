'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadReflexMd, scaffoldReflexMd, rememberTestCommand } = require('../lib/reflexmd');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'forge-md-')); }

test('loadReflexMd: missing file -> null', () => {
  assert.strictEqual(loadReflexMd(tmp()), null);
});

test('scaffold: creates once, never overwrites', () => {
  const dir = tmp();
  const a = scaffoldReflexMd(dir);
  assert.strictEqual(a.created, true);
  fs.writeFileSync(path.join(dir, 'REFLEX.md'), '# mine\n', 'utf8');
  const b = scaffoldReflexMd(dir);
  assert.strictEqual(b.created, false);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'REFLEX.md'), 'utf8'), '# mine\n');
});

test('loadReflexMd: parses Test-Command line (plain and bulleted)', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'REFLEX.md'), '# X\n\nTest-Command: python3 -m pytest -q\n', 'utf8');
  assert.strictEqual(loadReflexMd(dir).testCommand, 'python3 -m pytest -q');
  fs.writeFileSync(path.join(dir, 'REFLEX.md'), '# X\n\n- Test-Command: make check\n', 'utf8');
  assert.strictEqual(loadReflexMd(dir).testCommand, 'make check');
});

test('rememberTestCommand: writes into scaffold and updates in place', () => {
  const dir = tmp();
  rememberTestCommand(dir, 'go test ./...');
  assert.strictEqual(loadReflexMd(dir).testCommand, 'go test ./...');
  rememberTestCommand(dir, 'cargo test');
  const content = fs.readFileSync(path.join(dir, 'REFLEX.md'), 'utf8');
  assert.strictEqual(loadReflexMd(dir).testCommand, 'cargo test');
  assert.strictEqual((content.match(/Test-Command:/g) || []).length, 1);
});

test('loadReflexMd: caps oversized files', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'REFLEX.md'), 'x'.repeat(20000), 'utf8');
  const md = loadReflexMd(dir);
  assert.strictEqual(md.truncated, true);
  assert.strictEqual(md.content.length, 8000);
});
