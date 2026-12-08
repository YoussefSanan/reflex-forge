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

function extractSymbols(rel, text) {
  const symbols = new Set();
  const ext = path.extname(rel).toLowerCase();
  if (!text) return [];
  if (ext === '.py') {
    for (const m of text.matchAll(/^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/gm)) symbols.add(m[1]);
    for (const m of text.matchAll(/^\s*class\s+([A-Za-z_][\w]*)/gm)) symbols.add(m[1]);
  } else if (['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx'].includes(ext)) {
    for (const m of text.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/g)) symbols.add(m[1]);
    for (const m of text.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)/g)) symbols.add(m[1]);
    for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) symbols.add(m[1]);
    for (const m of text.matchAll(/\bexports\.([A-Za-z_$][\w$]*)\s*=/g)) symbols.add(m[1]);
    const exported = text.match(/module\.exports\s*=\s*\{([\s\S]*?)\}/);
    if (exported) {
      for (const part of exported[1].split(',')) {
        const name = part.split(':')[0].trim().replace(/['"]/g, '');
        if (/^[A-Za-z_$][\w$]*$/.test(name)) symbols.add(name);
      }
    }
  }
  return [...symbols].slice(0, 24);
}

function fileText(root, rel) {
  try {
    const r = readForModel(root, rel);
    return r.binary ? '' : r.text;
  } catch (_) {
    return '';
  }
}

/** Compact project map: every file, its size, and its key symbols. */
function buildProjectMap(root, files = walk(root)) {
  const lines = ['PROJECT MAP:'];
  for (const f of files) {
    const text = fileText(root, f.rel);
    const symbols = extractSymbols(f.rel, text);
    lines.push('- ' + f.rel + ' (' + f.size + ' bytes)' +
      (symbols.length ? ' — symbols: ' + symbols.join(', ') : ''));
  }
  return lines.join('\n');
}

function taskTokens(task) {
  return new Set(String(task || '').toLowerCase().split(/[^a-z0-9_$\u0600-\u06ff]+/)
    .filter((t) => t.length >= 3));
}

function relevanceScore(root, f, tokens) {
  let score = 0;
  const rel = f.rel.toLowerCase();
  if (/(^|\/)(readme\.md|reflex\.md|package\.json|pyproject\.toml|requirements\.txt)$/.test(rel)) score += 30;
  if (/(^|\/)(test|tests|__tests__)(\/|$)/.test(rel) || /(test|spec)\.[^.]+$/.test(rel)) score += 24;
  if (/^(src|lib|app)\//.test(rel)) score += 8;
  for (const token of tokens) {
    if (rel.includes(token)) score += 18;
  }
  const text = fileText(root, f.rel);
  const symbols = extractSymbols(f.rel, text).map((s) => s.toLowerCase());
  for (const token of tokens) {
    if (symbols.includes(token)) score += 30;
    else if (text.toLowerCase().includes(token)) score += 6;
  }
  return score;
}

function buildSnapshot(root, options = {}) {
  const files = walk(root);
  const tokens = taskTokens(options.task);
  const lines = [buildProjectMap(root, files), '', 'FILE CONTENTS (map-guided; omitted files can be fetched with read/search):'];
  const ranked = files.map((f, index) => ({ f, index, score: relevanceScore(root, f, tokens) }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index));
  const includedRels = new Set();
  let total = 0;
  let included = 0;
  const contentLines = [];
  for (const { f } of ranked) {
    if (included >= MAX_FILES || total >= MAX_TOTAL_CHARS) continue;
    let r;
    try { r = readForModel(root, f.rel); } catch (_) { continue; }
    if (r.binary) continue;
    contentLines.push('===== ' + f.rel + ' =====');
    contentLines.push(r.text + (r.truncated ? '\n[truncated at ' + MAX_FILE_CHARS + ' chars — use a read op]' : ''));
    total += r.text.length;
    included++;
    includedRels.add(f.rel);
  }
  lines.push(...contentLines);
  const omitted = files.filter((f) => !includedRels.has(f.rel));
  if (omitted.length) {
    lines.push('', 'OMITTED FROM CONTENTS (still in the project map; use read/search):');
    for (const f of omitted) lines.push('- ' + f.rel);
  }
  return lines.join('\n');
}

module.exports = { buildSnapshot, buildProjectMap, extractSymbols, readForModel, walk, MAX_FILE_CHARS };
