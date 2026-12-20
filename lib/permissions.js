'use strict';
/**
 * permissions.js — Reflex Code permission modes.
 *
 *   ask        (default) every mutating op shows a preview —
 *              a unified diff for file writes/edits — and waits
 *              for the user's yes/no before it is applied.
 *   auto       routine write/edit ops apply immediately;
 *              delete and run (shell) are NEVER auto-approved —
 *              they need an explicit confirm() in every mode,
 *              bound to that exact op.
 *   read-only  mutating ops (write/edit/delete/run) are blocked
 *              and reported back to the model; the loop can
 *              still read files and the harness still runs the
 *              project's own test command.
 *
 * The destructive-command denylist in ops.js is enforced at
 * validation time in EVERY mode — no mode can switch it off.
 */
const fs = require('fs');
const path = require('path');

const MODES = ['ask', 'auto', 'read-only'];
const DIFF_MAX_LINES = 220;

function isMutating(op) {
  return op.op === 'write' || op.op === 'create' || op.op === 'edit' || op.op === 'delete' || op.op === 'run';
}

/** Line-based LCS diff -> array of display lines (' ', '-', '+'). */
function diffLines(oldText, newText, maxLines = DIFF_MAX_LINES) {
  const a = String(oldText == null ? '' : oldText).split('\n');
  const b = String(newText == null ? '' : newText).split('\n');
  // LCS table (capped: fall back to a head/tail view for huge files).
  if (a.length * b.length > 400 * 400) {
    const out = a.slice(0, 40).map((l) => '- ' + l);
    out.push('  … (file too large for a full diff preview)');
    for (const l of b.slice(0, 40)) out.push('+ ' + l);
    return out;
  }
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0; let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push('  ' + a[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push('- ' + a[i]); i++; }
    else { out.push('+ ' + b[j]); j++; }
  }
  while (i < a.length) { out.push('- ' + a[i]); i++; }
  while (j < b.length) { out.push('+ ' + b[j]); j++; }
  if (out.length > maxLines) {
    return out.slice(0, maxLines).concat(['  … diff truncated (' + out.length + ' lines total)']);
  }
  return out;
}

/** Human preview of one op, for ask-mode confirmation. */
function previewOp(root, op) {
  switch (op.op) {
    case 'write':
    case 'create': {
      const full = path.join(root, op.path);
      let old = null;
      try { old = fs.readFileSync(full, 'utf8'); } catch (_) { /* new file */ }
      const head = old === null ? 'create ' + op.path : 'overwrite ' + op.path;
      return head + '\n' + diffLines(old, op.content).join('\n');
    }
    case 'edit': {
      return 'edit ' + op.path + '\n' +
        op.find.split('\n').map((l) => '- ' + l).join('\n') + '\n' +
        op.replace.split('\n').map((l) => '+ ' + l).join('\n');
    }
    case 'delete': {
      const full = path.join(root, op.path);
      let size = '?';
      try { size = fs.statSync(full).size; } catch (_) { /* missing */ }
      return 'delete ' + op.path + ' (' + size + ' bytes)';
    }
    case 'run':
      return 'run command: ' + op.command;
    default:
      return String(op.op) + ' ' + (op.path || '');
  }
}

/**
 * Decide one op. Returns { allowed, reason? }.
 * In ask mode, `confirm(op, preview)` must resolve true.
 */
const NEVER_AUTO_OPS = new Set(['delete', 'run']);
function isNeverAutoOp(op) { return !!op && NEVER_AUTO_OPS.has(op.op); }

async function authorize(root, op, mode, confirm) {
  if (!isMutating(op)) return { allowed: true };
  if (mode === 'read-only') return { allowed: false, reason: 'read-only mode' };
  if (mode === 'auto' && !isNeverAutoOp(op)) return { allowed: true };
  // ask — and never-auto ops in ANY mode (incl. auto)
  if (typeof confirm !== 'function') {
    return { allowed: false,
      reason: isNeverAutoOp(op)
        ? op.op + ' needs explicit approval and no approver is attached'
        : 'ask mode without a confirmer' };
  }
  const ok = await confirm(op, previewOp(root, op));
  return ok ? { allowed: true } : { allowed: false, reason: 'denied by user' };
}

module.exports = { MODES, isMutating, diffLines, previewOp, authorize, NEVER_AUTO_OPS, isNeverAutoOp };
