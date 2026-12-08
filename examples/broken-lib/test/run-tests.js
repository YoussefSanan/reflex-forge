'use strict';
/** Zero-dependency test runner for the mathx sample. */
const assert = require('node:assert');
const mathx = require('../src/mathx');

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log('PASS ' + name);
  } catch (e) {
    failed++;
    console.log('FAIL ' + name + ' -> ' + e.message);
  }
}

check('add(2, 3) === 5', () => assert.strictEqual(mathx.add(2, 3), 5));
check('subtract(7, 4) === 3', () => assert.strictEqual(mathx.subtract(7, 4), 3));
check('multiply(3, 4) === 12', () => assert.strictEqual(mathx.multiply(3, 4), 12));
check('multiply(-2, 5) === -10', () => assert.strictEqual(mathx.multiply(-2, 5), -10));
check('divide(10, 2) === 5', () => assert.strictEqual(mathx.divide(10, 2), 5));
check('divide by zero throws', () => assert.throws(() => mathx.divide(1, 0), /zero/));

check('clamp is exported as a function', () => assert.strictEqual(typeof mathx.clamp, 'function'));
check('clamp(5, 0, 10) === 5 (inside range)', () => assert.strictEqual(mathx.clamp(5, 0, 10), 5));
check('clamp(-3, 0, 10) === 0 (below min)', () => assert.strictEqual(mathx.clamp(-3, 0, 10), 0));
check('clamp(42, 0, 10) === 10 (above max)', () => assert.strictEqual(mathx.clamp(42, 0, 10), 10));

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
