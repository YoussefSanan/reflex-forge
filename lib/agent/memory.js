'use strict';
/**
 * memory.js — long-term per-user memory for the Reflex agent.
 *
 * Plain markdown the user owns and can edit by hand:
 *   <agent-home>/memory/MEMORY.md          durable facts/preferences
 *   <agent-home>/memory/YYYY-MM-DD.md      daily notes
 * (<agent-home> = $REFLEX_AGENT_HOME or ~/.config/reflex-forge,
 *  override the memory dir itself with $REFLEX_MEMORY_HOME.)
 *
 * The agent loads memory at task start (loadContext) and writes
 * learnings through remember()/forget(). Hard rules, enforced
 * here and never trusted to the model:
 *   - secrets are redacted BEFORE anything touches disk
 *     (API keys, bearer tokens, passwords, card numbers, IBANs,
 *     national-id-like digit runs, key=value secret assignments);
 *   - size caps: one entry, MEMORY.md, and each daily note;
 *   - every write/forget is audit-logged (redacted).
 */
const fs = require('fs');
const path = require('path');
const policy = require('./policy');
const { createAudit } = require('./audit');

const CAPS = {
  entryChars: 2000,        // one remember() call
  memoryBytes: 64 * 1024,  // MEMORY.md
  dailyBytes: 64 * 1024,   // one daily note
  contextChars: 8000,      // what loadContext hands the model
};

const MEMORY_HEADER = '# ذاكرة Reflex — MEMORY\n' +
  '<!-- يقرأها الوكيل قبل كل مهمة. عدّلها بإيدك. الأسرار تُنقَّح قبل الكتابة. -->\n\n';

/** Redact secrets from free text. Returns {text, redactions}. */
function redactSecrets(input) {
  let text = String(input == null ? '' : input);
  let redactions = 0;
  const sub = (re, replacement) => {
    text = text.replace(re, (...m) => { redactions++; return typeof replacement === 'function' ? replacement(...m) : replacement; });
  };
  // key = value / key: value secret assignments (keep the key name)
  sub(/\b(pass(word|wd)?|secret|token|api[-_ ]?key|auth|credential|private[-_ ]?key|cvv|cvc|pin|otp)\b(\s*[:=]\s*)(\S+)/gi,
    (m, key, _g, sep) => key + sep + '[redacted]');
  sub(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, '[redacted]');
  sub(/\brfx_[A-Za-z0-9_-]+/g, '[redacted]');                       // Reflex keys
  sub(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]');                   // OpenAI-style
  sub(/\bgh[pousr]_[A-Za-z0-9]{8,}\b/g, '[redacted]');              // GitHub tokens
  sub(/\bAKIA[A-Z0-9]{16}\b/g, '[redacted]');                       // AWS access keys
  sub(/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[redacted]'); // JWT-like
  sub(/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g, '[redacted]'); // IBAN-like
  // Card numbers: 13-19 digits, optionally grouped by space/dash.
  sub(/\b(?:\d[ -]?){12,18}\d\b/g, (m) => {
    const digits = m.replace(/\D/g, '');
    return digits.length >= 13 && digits.length <= 19 ? '[redacted]' : m;
  });
  // Long bare digit runs (national ids, account numbers): 14+ digits.
  sub(/\b\d{14,}\b/g, '[redacted]');
  return { text, redactions };
}

function memoryDir() {
  if (process.env.REFLEX_MEMORY_HOME) return process.env.REFLEX_MEMORY_HOME;
  return path.join(policy.agentConfigDir(), 'memory');
}

function dayStamp(date) {
  const d = date || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (_) { /* best effort */ }
}

function writeAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (_) { /* best effort */ }
}

class Memory {
  /** opts: {dir, audit, caps} — caps override is for tests. */
  constructor(opts) {
    opts = opts || {};
    this.dir = opts.dir || memoryDir();
    this.audit = opts.audit || createAudit(opts.auditPath);
    this.caps = Object.assign({}, CAPS, opts.caps || {});
  }

  memoryPath() { return path.join(this.dir, 'MEMORY.md'); }
  dailyPath(date) { return path.join(this.dir, dayStamp(date) + '.md'); }

  readFile(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch (_) { return ''; }
  }

  /** Raw MEMORY.md ('' if none yet). */
  readMemory() { return this.readFile(this.memoryPath()); }
  readDaily(date) { return this.readFile(this.dailyPath(date)); }

  /**
   * What the agent sees at task start: MEMORY.md + today's and
   * yesterday's daily notes, capped. Returns '' when empty so
   * callers can skip injecting anything.
   */
  loadContext(now) {
    const at = now || new Date();
    const yesterday = new Date(at.getTime() - 24 * 3600 * 1000);
    const parts = [];
    const mem = this.readMemory().trim();
    if (mem) parts.push('--- MEMORY.md ---\n' + mem);
    for (const d of [yesterday, at]) {
      const daily = this.readDaily(d).trim();
      if (daily) parts.push('--- daily ' + dayStamp(d) + ' ---\n' + daily);
    }
    if (!parts.length) return '';
    let out = parts.join('\n\n');
    if (out.length > this.caps.contextChars) {
      out = out.slice(0, this.caps.contextChars) + '\n…[memory truncated at ' + this.caps.contextChars + ' chars]';
    }
    return out;
  }

  /**
   * Store one learning/preference. opts: {daily:boolean, date,
   * source}. Throws on empty/oversized entry or a full file —
   * the caller must surface that, never silently drop.
   * Returns {file, entry, redactions}.
   */
  remember(text, opts) {
    opts = opts || {};
    const clean = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    if (!clean) throw new Error('nothing to remember (empty text)');
    if (clean.length > this.caps.entryChars) {
      throw new Error('memory entry too long: ' + clean.length + ' chars (cap ' + this.caps.entryChars + ') — split it');
    }
    const { text: safe, redactions } = redactSecrets(clean);
    const at = opts.date || new Date();
    const file = opts.daily ? this.dailyPath(at) : this.memoryPath();
    const cap = opts.daily ? this.caps.dailyBytes : this.caps.memoryBytes;
    let existing = this.readFile(file);
    if (!existing) existing = opts.daily ? '# ' + dayStamp(at) + '\n\n' : MEMORY_HEADER;
    const entry = '- [' + dayStamp(at) + '] ' + safe;
    const next = existing.replace(/\n*$/, '\n') + entry + '\n';
    if (Buffer.byteLength(next, 'utf8') > cap) {
      throw new Error(path.basename(file) + ' is full (' + cap + ' byte cap) — edit/compact it by hand, or forget old entries');
    }
    writeAtomic(file, next);
    this.audit.record({
      action: opts.daily ? 'memory.remember.daily' : 'memory.remember',
      tier: 'write', approval: 'approved',
      args: { file: path.basename(file), source: opts.source || 'user', redactions },
      result: safe.slice(0, 200),
    });
    return { file, entry, redactions };
  }

  /**
   * Remove every line containing `query` (case-insensitive) from
   * MEMORY.md and all daily notes. Returns {removed, files}.
   * forgetAll() is the explicit nuclear option.
   */
  forget(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) throw new Error('forget needs a query (or use forget --all)');
    let removed = 0;
    const files = [];
    for (const file of this.listFiles()) {
      const content = this.readFile(file);
      if (!content) continue;
      const lines = content.split('\n');
      const kept = lines.filter((l) => {
        if (l.trim().startsWith('-') && l.toLowerCase().includes(q)) { removed++; return false; }
        return true;
      });
      if (kept.length !== lines.length) {
        writeAtomic(file, kept.join('\n'));
        files.push(path.basename(file));
      }
    }
    this.audit.record({
      action: 'memory.forget', tier: 'critical', approval: 'approved',
      args: { query: String(query).slice(0, 200) },
      result: 'removed ' + removed + ' entr' + (removed === 1 ? 'y' : 'ies') + ' from ' + (files.join(', ') || 'nothing'),
    });
    return { removed, files };
  }

  forgetAll() {
    let removed = 0;
    for (const file of this.listFiles()) {
      try { fs.unlinkSync(file); removed++; } catch (_) { /* already gone */ }
    }
    this.audit.record({
      action: 'memory.forget-all', tier: 'critical', approval: 'approved',
      args: {}, result: 'deleted ' + removed + ' memory file(s)',
    });
    return { removed };
  }

  listFiles() {
    try {
      return fs.readdirSync(this.dir)
        .filter((n) => n === 'MEMORY.md' || /^\d{4}-\d{2}-\d{2}\.md$/.test(n))
        .sort()
        .map((n) => path.join(this.dir, n));
    } catch (_) { return []; }
  }

  /** Lines matching query across all memory files. */
  search(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const hits = [];
    for (const file of this.listFiles()) {
      for (const line of this.readFile(file).split('\n')) {
        if (line.trim().startsWith('-') && line.toLowerCase().includes(q)) hits.push({ file: path.basename(file), line: line.trim() });
      }
    }
    return hits;
  }

  stats() {
    return this.listFiles().map((f) => ({ file: path.basename(f), bytes: fs.statSync(f).size }));
  }
}

module.exports = { Memory, redactSecrets, memoryDir, dayStamp, CAPS };
