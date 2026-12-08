'use strict';
/**
 * snapshot.js — a compact, size-capped picture of the project
 * that is sent to the model at the start of a run: the file
 * tree plus the contents of the text files that fit the caps.
 * Anything left out can be pulled in later with a `read` op.
 */
const fs = require('fs');
const path = require('path');

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.forge', 'dist', 'build', 'coverage', '.next', 'vendor',
  // other languages' build / cache dirs
  'target', '__pycache__', '.venv', 'venv', '.gradle', 'bin', 'obj', 'Pods', '.pytest_cache',
]);
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.gz', '.tar',
  '.mp3', '.mp4', '.mov', '.woff', '.woff2', '.ttf', '.otf', '.exe', '.dll',
  '.so', '.dylib', '.class', '.jar', '.bin', '.lock',
  '.pyc', '.pyo', '.o', '.a', '.whl', '.gem', '.beam',
]);
const MAX_FILES = 80;
const MAX_FILE_CHARS = 12000;
const MAX_TOTAL_CHARS = 140000;

function isProbablyText(filePath, buf) {
  const ext = path.extname(filePath).toLowerCase();
  if (BINARY_EXTS.has(ext)) return false;
  const head = buf.subarray(0, Math.min(buf.length, 1024));
  return !head.includes(0);
}

/** Walk the project; returns [{ rel, size }] sorted by path. */
function walk(root) {
  const out = [];
  (function rec(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) rec(full);
      } else if (ent.isFile()) {
        let size = 0;
        try { size = fs.statSync(full).size; } catch (_) { continue; }
        out.push({ rel: path.relative(root, full), size });
      }
    }
  })(root);
  return out;
}

/** One file's content for the model (also used by the read op). */
function readForModel(root, rel) {
  const full = path.join(root, rel);
  const buf = fs.readFileSync(full);
  if (!isProbablyText(full, buf)) return { binary: true, size: buf.length };
  let text = buf.toString('utf8');
  let truncated = false;
  if (text.length > MAX_FILE_CHARS) {
    text = text.slice(0, MAX_FILE_CHARS);
    truncated = true;
  }
  return { binary: false, text, truncated, size: buf.length };
}

function buildSnapshot(root) {
  const files = walk(root);
  const lines = ['PROJECT TREE:'];
  for (const f of files) lines.push('- ' + f.rel + ' (' + f.size + ' bytes)');
  lines.push('', 'FILE CONTENTS:');
  let total = 0;
  let included = 0;
  for (const f of files) {
    if (included >= MAX_FILES || total >= MAX_TOTAL_CHARS) {
      lines.push('===== ' + f.rel + ' ===== [omitted: snapshot cap — use a read op]');
      continue;
    }
    let r;
    try { r = readForModel(root, f.rel); } catch (_) { continue; }
    if (r.binary) {
      lines.push('===== ' + f.rel + ' ===== [binary file, ' + r.size + ' bytes]');
      continue;
    }
    lines.push('===== ' + f.rel + ' =====');
    lines.push(r.text + (r.truncated ? '\n[truncated at ' + MAX_FILE_CHARS + ' chars — use a read op]' : ''));
    total += r.text.length;
    included++;
  }
  return lines.join('\n');
}

module.exports = { buildSnapshot, readForModel, walk, MAX_FILE_CHARS };
