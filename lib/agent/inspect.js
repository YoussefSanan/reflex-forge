'use strict';
/**
 * inspect.js — universal understanding ops (2026-12-12).
 * Whatever the user points Reflex at — file, folder, archive,
 * database, spreadsheet, API/URL — inspect its STRUCTURE first
 * (type by magic bytes, schema/columns/tables/entries, counts,
 * preview) so the planner acts on facts, never guesses.
 * Read-only, capped, secrets redacted (env/credential files
 * report key NAMES only, never values).
 */
const fs = require('fs');
const path = require('path');

const HEAD_BYTES = 2 * 1024 * 1024;
const PREVIEW = 3000;
const SECRET_FILE = /(^|\/)(\.env|.*credentials.*|.*secret.*|id_rsa.*|.*\.pem|.*\.key)$/i;

function magic(buf) {
  const h = buf.subarray(0, 16);
  const s = h.toString('latin1');
  if (s.startsWith('SQLite format 3')) return 'sqlite';
  if (h[0] === 0x50 && h[1] === 0x4b) return 'zip';
  if (s.startsWith('%PDF')) return 'pdf';
  if (h[0] === 0x89 && s.slice(1, 4) === 'PNG') return 'png';
  if (h[0] === 0xff && h[1] === 0xd8) return 'jpeg';
  if (s.startsWith('GIF8')) return 'gif';
  if (s.slice(4, 8) === 'ftyp') return 'mp4';
  if (h[0] === 0x1f && h[1] === 0x8b) return 'gzip';
  if (s.startsWith('MZ')) return 'pe-executable';
  if (h[0] === 0x7f && s.slice(1, 4) === 'ELF') return 'elf-executable';
  return null;
}

function zipEntries(buf) {
  // Central directory scan (names + sizes only, no extraction).
  const entries = [];
  let i = buf.length - 22;
  while (i >= 0 && buf.readUInt32LE(i) !== 0x06054b50) i--;
  if (i < 0) return entries;
  let off = buf.readUInt32LE(i + 16);
  const count = buf.readUInt16LE(i + 10);
  for (let n = 0; n < count && off + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const size = buf.readUInt32LE(off + 24);
    entries.push({ name: buf.subarray(off + 46, off + 46 + nameLen).toString('utf8'), size });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function shapeOf(value, depth) {
  if (depth > 2) return typeof value;
  if (Array.isArray(value)) return { array: value.length, item: value.length ? shapeOf(value[0], depth + 1) : null };
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).slice(0, 30)) out[k] = shapeOf(value[k], depth + 1);
    return out;
  }
  return typeof value;
}

function inspectText(text, ext) {
  const lines = text.split(/\r?\n/);
  const out = { lines: lines.length, preview: text.slice(0, PREVIEW) };
  const trimmed = text.trim();
  if (ext === '.json' || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { out.jsonShape = shapeOf(JSON.parse(trimmed), 0); out.kind = 'json'; return out; } catch (_) {}
  }
  if (ext === '.jsonl' || ext === '.ndjson') {
    out.kind = 'jsonl';
    try { out.jsonShape = shapeOf(JSON.parse(lines.find((l) => l.trim()) || '{}'), 0); } catch (_) {}
    return out;
  }
  const delim = ext === '.tsv' ? '\t' : (lines[0] && lines[0].includes('\t') ? '\t' : ',');
  if (['.csv', '.tsv'].includes(ext) || (lines.length > 2 && lines[0].split(delim).length > 1 &&
      lines.slice(0, 5).every((l) => l.split(delim).length === lines[0].split(delim).length))) {
    out.kind = 'table';
    out.columns = lines[0].split(delim).map((c) => c.trim().replace(/^"|"$/g, '')).slice(0, 50);
    out.rows = lines.filter((l) => l.trim()).length - 1;
    out.sampleRows = lines.slice(1, 4);
    return out;
  }
  if (ext === '.sql') {
    out.kind = 'sql';
    out.tables = [...text.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+["'`]?([\w.]+)/gi)].map((m) => m[1]).slice(0, 50);
    out.inserts = (text.match(/INSERT INTO/gi) || []).length;
    return out;
  }
  if (['.xml', '.html', '.htm'].includes(ext) || trimmed.startsWith('<')) {
    out.kind = ext === '.xml' ? 'xml' : 'html';
    const title = text.match(/<title[^>]*>([^<]+)</i);
    if (title) out.title = title[1].trim();
    out.tags = [...new Set([...text.matchAll(/<([a-z][\w-]*)/gi)].map((m) => m[1].toLowerCase()))].slice(0, 40);
    return out;
  }
  if (['.yml', '.yaml'].includes(ext)) {
    out.kind = 'yaml';
    out.topKeys = lines.filter((l) => /^[\w-]+:/.test(l)).map((l) => l.split(':')[0]).slice(0, 50);
    return out;
  }
  out.kind = 'text';
  return out;
}

function inspectSqlite(file) {
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    const out = tables.slice(0, 50).map((t) => {
      let rows = null;
      try { rows = db.prepare('SELECT COUNT(*) AS c FROM "' + t.name.replace(/"/g, '""') + '"').get().c; } catch (_) {}
      const cols = db.prepare('PRAGMA table_info("' + t.name.replace(/"/g, '""') + '")').all()
        .map((c) => c.name + ':' + (c.type || ''));
      return { table: t.name, rows, columns: cols };
    });
    db.close();
    return { kind: 'sqlite', tables: out };
  } catch (e) {
    return { kind: 'sqlite', note: 'schema read unavailable: ' + e.message };
  }
}

function inspectFile(file) {
  const st = fs.statSync(file);
  if (st.isDirectory()) return inspectDir(file);
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(Math.min(st.size, HEAD_BYTES));
  fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  const ext = path.extname(file).toLowerCase();
  const base = { path: file, bytes: st.size, modified: st.mtime.toISOString(), ext };
  if (SECRET_FILE.test(file.replace(/\\/g, '/'))) {
    const keys = buf.toString('utf8').split(/\r?\n/)
      .map((l) => (l.match(/^\s*(?:export\s+)?([A-Za-z_][\w]*)\s*=/) || [])[1]).filter(Boolean);
    return { ...base, kind: 'secrets-file', keys, note: 'values never read or shown' };
  }
  const kind = magic(buf);
  if (kind === 'sqlite') return { ...base, ...inspectSqlite(file) };
  if (kind === 'zip') {
    const full = st.size <= 64 * 1024 * 1024 ? fs.readFileSync(file) : buf;
    const entries = zipEntries(full);
    const names = entries.map((e) => e.name);
    const office = names.some((n) => n.startsWith('xl/')) ? 'xlsx'
      : names.some((n) => n.startsWith('word/')) ? 'docx'
      : names.some((n) => n.startsWith('ppt/')) ? 'pptx' : null;
    return { ...base, kind: office || 'zip', entries: entries.slice(0, 100), entryCount: entries.length };
  }
  if (kind === 'pdf') {
    const text = buf.toString('latin1');
    return { ...base, kind: 'pdf', pagesApprox: (text.match(/\/Type\s*\/Page[^s]/g) || []).length || null };
  }
  if (kind) return { ...base, kind };
  if (buf.includes(0)) return { ...base, kind: 'binary' };
  return { ...base, ...inspectText(buf.toString('utf8'), ext) };
}

function inspectDir(dir, maxDepth) {
  const depth = maxDepth == null ? 2 : maxDepth;
  const byExt = {}; let files = 0; let bytes = 0; const tree = [];
  (function walk(d, level, prefix) {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries.slice(0, 200)) {
      if (e.name === 'node_modules' || e.name === '.git') { tree.push(prefix + e.name + '/ (skipped)'); continue; }
      const p = path.join(d, e.name);
      if (e.isDirectory()) { tree.push(prefix + e.name + '/'); if (level < depth) walk(p, level + 1, prefix + '  '); }
      else {
        files++;
        try { bytes += fs.statSync(p).size; } catch (_) {}
        const ext = path.extname(e.name).toLowerCase() || '(none)';
        byExt[ext] = (byExt[ext] || 0) + 1;
        if (level === 0) tree.push(prefix + e.name);
      }
    }
  })(dir, 0, '');
  const markers = ['package.json', 'requirements.txt', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'composer.json', 'index.html', 'README.md']
    .filter((m) => fs.existsSync(path.join(dir, m)));
  return { path: dir, kind: 'directory', files, bytes, byExt, markers, tree: tree.slice(0, 200) };
}

function searchFiles(dir, query, opts) {
  const max = (opts && opts.max) || 50;
  const hits = [];
  const needle = String(query || '').toLowerCase();
  if (!needle) throw new Error('fs.search needs a query');
  (function walk(d, level) {
    if (hits.length >= max || level > 6) return;
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (hits.length >= max) return;
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p, level + 1); continue; }
      if (SECRET_FILE.test(p.replace(/\\/g, '/'))) continue;
      let st; try { st = fs.statSync(p); } catch (_) { continue; }
      if (st.size > 2 * 1024 * 1024) continue;
      let text; try { text = fs.readFileSync(p, 'utf8'); } catch (_) { continue; }
      if (text.includes('\0')) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          hits.push({ file: p, line: i + 1, text: lines[i].trim().slice(0, 200) });
          if (hits.length >= max) return;
        }
      }
    }
  })(dir, 0);
  return { query, hits, truncated: hits.length >= max };
}

async function fetchInspect(url) {
  const u = new URL(String(url || ''));
  if (!/^https?:$/.test(u.protocol)) throw new Error('net.fetch: http(s) only');
  if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1)/.test(u.hostname)) {
    throw new Error('net.fetch: local/private addresses are refused');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(u, { signal: ctrl.signal, redirect: 'follow',
      headers: { 'user-agent': 'Reflex/1.0 (+https://reflexai.online)' } });
    const text = (await res.text()).slice(0, 512 * 1024);
    const out = { url: res.url, status: res.status,
      contentType: res.headers.get('content-type'), bytes: text.length };
    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { out.kind = 'json-api'; out.jsonShape = shapeOf(JSON.parse(trimmed), 0); out.preview = trimmed.slice(0, PREVIEW); return out; } catch (_) {}
    }
    return { ...out, ...inspectText(text, '.html') };
  } finally { clearTimeout(timer); }
}

module.exports = { inspectFile, inspectDir, searchFiles, fetchInspect, magic, zipEntries, shapeOf };
