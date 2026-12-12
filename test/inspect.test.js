'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const inspect = require('../lib/agent/inspect');
const policy = require('../lib/agent/policy');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-inspect-')); }

test('csv structure', () => {
  const d = tmp(); const f = path.join(d, 'a.csv');
  fs.writeFileSync(f, 'x,y\n1,2\n3,4\n');
  const r = inspect.inspectFile(f);
  assert.equal(r.kind, 'table'); assert.deepEqual(r.columns, ['x', 'y']); assert.equal(r.rows, 2);
});
test('json shape', () => {
  const d = tmp(); const f = path.join(d, 'a.json');
  fs.writeFileSync(f, '{"items":[{"id":1}],"ok":true}');
  const r = inspect.inspectFile(f);
  assert.equal(r.kind, 'json'); assert.equal(r.jsonShape.items.array, 1);
});
test('secrets file: key names only', () => {
  const d = tmp(); const f = path.join(d, '.env');
  fs.writeFileSync(f, 'API_KEY=should-not-appear\n');
  const r = inspect.inspectFile(f);
  assert.deepEqual(r.keys, ['API_KEY']);
  assert.ok(!JSON.stringify(r).includes('should-not-appear'));
});
test('sqlite schema + row counts', () => {
  const d = tmp(); const f = path.join(d, 'a.db');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(f);
  db.exec('CREATE TABLE t(id INTEGER,name TEXT)'); db.exec("INSERT INTO t VALUES(1,'a')");
  db.close();
  const r = inspect.inspectFile(f);
  assert.equal(r.kind, 'sqlite'); assert.equal(r.tables[0].rows, 1);
});
test('dir + search', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'package.json'), '{}');
  fs.writeFileSync(path.join(d, 'm.js'), '// findme');
  assert.ok(inspect.inspectDir(d).markers.includes('package.json'));
  assert.equal(inspect.searchFiles(d, 'findme').hits.length, 1);
});
test('net.fetch refuses private addresses', async () => {
  await assert.rejects(() => inspect.fetchInspect('http://192.168.1.1/'), /refused/);
});
test('tiers: inspect read, fetch write', () => {
  assert.equal(policy.ACTION_TIERS['inspect.file'], 'read');
  assert.equal(policy.ACTION_TIERS['net.fetch'], 'write');
});
