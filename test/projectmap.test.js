'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildProjectMap, buildSnapshot, extractSymbols } = require('../lib/snapshot');

function tmpProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'forge-map-test-'));
}

test('extractSymbols: JavaScript functions, classes, consts and exports', () => {
  const symbols = extractSymbols('src/a.js', 'function alpha() {}\nclass Beta {}\nconst gamma = 1;\nmodule.exports = { alpha, delta: gamma };');
  assert.ok(symbols.includes('alpha'));
  assert.ok(symbols.includes('Beta'));
  assert.ok(symbols.includes('gamma'));
  assert.ok(symbols.includes('delta'));
});

test('extractSymbols: Python defs and classes', () => {
  const symbols = extractSymbols('calc.py', 'def add(a, b):\n    pass\n\nclass Calc:\n    pass\n');
  assert.deepStrictEqual(symbols.sort(), ['Calc', 'add']);
});

test('buildProjectMap: includes every file with size and symbols', () => {
  const root = tmpProject();
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/a.js'), 'function needleFn() { return 42; }\n');
  const map = buildProjectMap(root);
  assert.match(map, /PROJECT MAP:/);
  assert.match(map, /src\/a\.js \(\d+ bytes\) — symbols: needleFn/);
});

test('buildSnapshot: map-guided inclusion finds a task-named symbol beyond the plain cap', () => {
  const root = tmpProject();
  for (let i = 0; i < 30; i++) {
    const name = 'f' + String(i).padStart(2, '0') + '.js';
    fs.writeFileSync(path.join(root, name), '// filler ' + i + '\n' + 'x'.repeat(7000));
  }
  fs.writeFileSync(path.join(root, 'zzz.js'), 'function needleFn() { return "NEEDLE_MARKER"; }\n');
  const snap = buildSnapshot(root, { task: 'fix needleFn' });
  assert.match(snap, /NEEDLE_MARKER/);
  assert.match(snap, /OMITTED FROM CONTENTS/);
});
