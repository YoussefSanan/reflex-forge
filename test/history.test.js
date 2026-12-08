'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { historyPath, loadHistory, recordRun, lastRun, formatRun } = require('../lib/history');

function tmpProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'forge-history-test-'));
}

test('history: recordRun writes .reflex-forge/history.json and lastRun reads it', () => {
  const root = tmpProject();
  recordRun(root, { task: 'fix tests', ok: true, iterations: 2, apiCalls: 2, changed: ['src/a.js'], checkpoint: 'abc1234', reviewed: true });
  assert.strictEqual(fs.existsSync(historyPath(root)), true);
  const entries = loadHistory(root);
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(lastRun(root).task, 'fix tests');
  assert.match(formatRun(lastRun(root)), /COMPLETE/);
  assert.match(formatRun(lastRun(root)), /src\/a\.js/);
});

test('history: missing or corrupt history is an empty list, never a crash', () => {
  const root = tmpProject();
  assert.deepStrictEqual(loadHistory(root), []);
  fs.mkdirSync(path.dirname(historyPath(root)), { recursive: true });
  fs.writeFileSync(historyPath(root), '{oops', 'utf8');
  assert.deepStrictEqual(loadHistory(root), []);
  assert.strictEqual(lastRun(root), null);
});
