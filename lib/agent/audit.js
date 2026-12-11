'use strict';
/**
 * audit.js — append-only audit log for the desktop agent.
 * Every action (allowed, denied, failed) is one JSON line:
 * {ts, action, tier, approval, args(redacted), result}.
 * Secrets are redacted by key name and by value pattern; the
 * file is 0600 inside a 0700 directory. Nothing here ever
 * truncates or rewrites history.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const SECRET_KEY = /(pass(word)?|secret|token|api[-_]?key|auth|credential|card|cvv|pin|otp)/i;
const SECRET_VALUE = [
  /rfx_[A-Za-z0-9_-]+/g,                 // Reflex API keys
  /\b(?:\d[ -]?){13,19}\b/g,             // card-like digit runs
  /Bearer\s+[A-Za-z0-9._-]+/gi,
];

function redact(value, keyHint) {
  if (keyHint && SECRET_KEY.test(keyHint)) return '[redacted]';
  if (typeof value === 'string') {
    let out = value;
    for (const re of SECRET_VALUE) out = out.replace(re, '[redacted]');
    if (out.length > 500) out = out.slice(0, 500) + '…[truncated]';
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v, k);
    return out;
  }
  return value;
}

function defaultAuditPath() {
  if (process.env.REFLEX_AGENT_AUDIT) return process.env.REFLEX_AGENT_AUDIT;
  const xdg = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(xdg, 'reflex-forge', 'agent-audit.jsonl');
}

function createAudit(file) {
  const target = file || defaultAuditPath();
  return {
    path: target,
    record(entry) {
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        action: entry.action,
        tier: entry.tier,
        approval: entry.approval, // auto | approved | denied | blocked
        args: redact(entry.args || {}),
        result: redact(String(entry.result == null ? '' : entry.result)),
      }) + '\n';
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.appendFileSync(target, line, { mode: 0o600 });
      return line;
    },
    tail(n) {
      try {
        const lines = fs.readFileSync(target, 'utf8').trim().split('\n').filter(Boolean);
        return lines.slice(-(n || 20)).map((l) => JSON.parse(l));
      } catch (_) { return []; }
    },
  };
}

module.exports = { createAudit, redact, defaultAuditPath };
