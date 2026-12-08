'use strict';
/**
 * history.js — per-project Forge run history.
 *
 * Stored in the project itself at .reflex-forge/history.json so
 * a later session can see what was attempted, what changed, and
 * which checkpoint can be restored with /undo.
 */
const fs = require('fs');
const path = require('path');

const HISTORY_LIMIT = 50;

function historyPath(dir) {
  return path.join(dir, '.reflex-forge', 'history.json');
}

function loadHistory(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(historyPath(dir), 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((e) => e && typeof e === 'object') : [];
  } catch (_) {
    return [];
  }
}

function recordRun(dir, entry) {
  const full = {
    timestamp: new Date().toISOString(),
    task: String(entry.task || ''),
    ok: entry.ok === true,
    reason: entry.reason || null,
    iterations: entry.iterations || 0,
    apiCalls: entry.apiCalls || 0,
    changed: Array.isArray(entry.changed) ? entry.changed : [],
    checkpoint: entry.checkpoint || null,
    reviewed: entry.reviewed === true,
    test: entry.test || null,
  };
  try {
    const entries = loadHistory(dir);
    entries.push(full);
    const trimmed = entries.slice(-HISTORY_LIMIT);
    fs.mkdirSync(path.dirname(historyPath(dir)), { recursive: true });
    fs.writeFileSync(historyPath(dir), JSON.stringify(trimmed, null, 2) + '\n', 'utf8');
  } catch (_) {
    // History is helpful, never a reason to fail a run.
  }
  return full;
}

function lastRun(dir) {
  const entries = loadHistory(dir);
  return entries.length ? entries[entries.length - 1] : null;
}

function formatRun(entry) {
  if (!entry) return 'No previous Forge runs recorded for this project.';
  const when = entry.timestamp || 'unknown time';
  const state = entry.ok ? 'COMPLETE' : 'NOT COMPLETE' + (entry.reason ? ' (' + entry.reason + ')' : '');
  const changed = entry.changed && entry.changed.length ? entry.changed.join(', ') : '(nothing)';
  return 'Last run: ' + when + ' — ' + state + '\n' +
    '  task: ' + entry.task + '\n' +
    '  changed: ' + changed +
    (entry.checkpoint ? '\n  checkpoint: ' + entry.checkpoint : '');
}

module.exports = { historyPath, loadHistory, recordRun, lastRun, formatRun };
