'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectAll, detectTestCommand, detectLabel } = require('../lib/langs');

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-lang-'));
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

test('node: package.json with test script -> npm test', () => {
  const dir = fixture({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) });
  assert.strictEqual(detectTestCommand(dir), 'npm test');
  assert.strictEqual(detectLabel(dir), 'Node (npm)');
});

test('node: build-only package.json -> npm run build', () => {
  const dir = fixture({ 'package.json': JSON.stringify({ scripts: { build: 'tsc' } }) });
  assert.strictEqual(detectTestCommand(dir), 'npm run build');
});

test('python: pyproject + tests -> pytest', () => {
  const dir = fixture({ 'pyproject.toml': '[project]\nname="x"\n', 'tests/test_a.py': 'def test_a():\n    assert True\n' });
  assert.strictEqual(detectTestCommand(dir), 'python3 -m pytest -q');
  assert.strictEqual(detectAll(dir)[0].lang, 'python');
});

test('python: bare .py file, no test markers -> detected, no command', () => {
  const dir = fixture({ 'main.py': 'print(1)\n' });
  assert.strictEqual(detectAll(dir)[0].lang, 'python');
  assert.strictEqual(detectTestCommand(dir), null);
});

test('go: go.mod -> go test ./...', () => {
  const dir = fixture({ 'go.mod': 'module x\n\ngo 1.21\n' });
  assert.strictEqual(detectTestCommand(dir), 'go test ./...');
});

test('rust: Cargo.toml -> cargo test', () => {
  const dir = fixture({ 'Cargo.toml': '[package]\nname="x"\n' });
  assert.strictEqual(detectTestCommand(dir), 'cargo test');
});

test('php: composer test script wins; phpunit.xml fallback', () => {
  const a = fixture({ 'composer.json': JSON.stringify({ scripts: { test: 'phpunit' } }) });
  assert.strictEqual(detectTestCommand(a), 'composer test');
  const b = fixture({ 'composer.json': '{}', 'phpunit.xml': '<phpunit/>' });
  assert.strictEqual(detectTestCommand(b), 'vendor/bin/phpunit');
});

test('java: maven and gradle (wrapper preferred)', () => {
  const a = fixture({ 'pom.xml': '<project/>' });
  assert.strictEqual(detectTestCommand(a), 'mvn -q test');
  const b = fixture({ 'build.gradle': '', 'gradlew': '#!/bin/sh\n' });
  assert.strictEqual(detectTestCommand(b), './gradlew test');
  const c = fixture({ 'build.gradle.kts': '' });
  assert.strictEqual(detectTestCommand(c), 'gradle test');
});

test('ruby: rspec when spec/ exists, rake otherwise', () => {
  const a = fixture({ 'Gemfile': 'source "https://rubygems.org"\n', 'spec/x_spec.rb': '' });
  assert.strictEqual(detectTestCommand(a), 'bundle exec rspec');
  const b = fixture({ 'Gemfile': 'source "https://rubygems.org"\n' });
  assert.strictEqual(detectTestCommand(b), 'bundle exec rake test');
});

test('priority: override > remembered > detected', () => {
  const dir = fixture({ 'package.json': JSON.stringify({ scripts: { test: 'x' } }) });
  assert.strictEqual(detectTestCommand(dir, 'make check', 'pytest -q'), 'make check');
  assert.strictEqual(detectTestCommand(dir, null, 'pytest -q'), 'pytest -q');
  assert.strictEqual(detectTestCommand(dir, null, null), 'npm test');
});

test('empty dir -> no detection', () => {
  const dir = fixture({});
  assert.deepStrictEqual(detectAll(dir), []);
  assert.strictEqual(detectTestCommand(dir), null);
  assert.strictEqual(detectLabel(dir), null);
});

test('polyglot: node + python both reported, node primary', () => {
  const dir = fixture({
    'package.json': JSON.stringify({ scripts: { test: 'x' } }),
    'pyproject.toml': '[project]\nname="x"\n',
  });
  const langs = detectAll(dir).map((c) => c.lang);
  assert.deepStrictEqual(langs, ['node', 'python']);
});
