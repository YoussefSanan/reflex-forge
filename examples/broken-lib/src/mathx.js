'use strict';

/** mathx — tiny math helpers. */

function add(a, b) {
  return a + b;
}

function subtract(a, b) {
  return a - b;
}

function multiply(a, b) {
  // BUG: this adds instead of multiplying.
  return a + b;
}

function divide(a, b) {
  if (b === 0) throw new Error('division by zero');
  return a / b;
}

// NOTE: the clamp(value, min, max) helper described in the
// README is missing entirely — the tests expect it.

module.exports = { add, subtract, multiply, divide };
