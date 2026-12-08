'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseReplInput } = require('../lib/repl');

test('parseReplInput: plain text is a task', () => {
  assert.deepStrictEqual(parseReplInput('fix the login bug'), { type: 'task', text: 'fix the login bug' });
  assert.deepStrictEqual(parseReplInput('  أصلح الاختبارات  '), { type: 'task', text: 'أصلح الاختبارات' });
});

test('parseReplInput: slash commands with and without args', () => {
  assert.deepStrictEqual(parseReplInput('/help'), { type: 'command', name: 'help', args: '' });
  assert.deepStrictEqual(parseReplInput('/mode read-only'), { type: 'command', name: 'mode', args: 'read-only' });
  assert.deepStrictEqual(parseReplInput('/MODEL Pro'), { type: 'command', name: 'model', args: 'Pro' });
});

test('parseReplInput: new session commands parse as commands', () => {
  for (const name of ['diff', 'undo', 'test', 'cost']) {
    assert.deepStrictEqual(parseReplInput('/' + name), { type: 'command', name, args: '' });
  }
});

test('parseReplInput: empty input', () => {
  assert.deepStrictEqual(parseReplInput(''), { type: 'empty' });
  assert.deepStrictEqual(parseReplInput('   '), { type: 'empty' });
});
