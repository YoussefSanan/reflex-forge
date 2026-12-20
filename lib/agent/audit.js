'use strict';
/**
 * audit.js — append-only audit log for the desktop agent.
 * Every action (allowed, denied, failed) is one JSON line:
 * {ts, action, tier, approval, args(redacted), result}.
 * Secrets are redacted by key name and by value pattern; the
 * file is 0600 inside a 0700 directory. Nothing here ever
 * truncates or rewrites history.
 *
 * redactText is also the output scrubber for anything returning
 * to the model / server (shell output, file reads, page text):
 * token/key/password/card shapes never travel verbatim.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const SECRET_KEY = /(pass(word)?|secret|token|api[-_]?key|auth|credential|card|cvv|cvc|pin|otp|private[-_]?key)/i;
const SECRET_VALUE = [
  [/rfx_[A-Za-z0-9_-]+/g, 'plain'],                 // Reflex API keys
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'plain'],          // OpenAI-style keys
  [/\bghp_[A-Za-z0-9]{20,}\b/g, 'plain'],           // GitHub tokens
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, 'plain'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'plain'],               // AWS access keys
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, 'plain'],   // Slack tokens
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, 'plain'],         // Google API keys
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, 'plain'], // JWT
  [/Bearer\s+[A-Za-z0-9._-]+/gi, 'plain'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, 'plain'],
  // key=value / key: value secret assignments (EN + AR labels)
  [/\b(password|passwd|passcode|otp|pin|cvv|cvc|api[_-]?key|secret|token|access[_-]?token|refresh[_-]?token|كلمة\s*السر|رمز\s*التحقق|رقم\s*البطاقة)(\s*[:=]\s*)\S+/gi, 'kv'],
  // credentials embedded in URLs: scheme://user:pass@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:)[^\s/@]+(@)/gi, 'urlcred'],
  // secret query params
  [/([?&](?:token|api[_-]?key|secret|password|auth|access_token)=)[^&\s]+/gi, 'query'],
];
function luhnOk(digits) {
  let sum = 0; let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d; alt = !alt;
  }
  return digits.length >= 13 && digits.length <= 19 && sum % 10 === 0;
}
/** Scrub secret shapes from text. maxLen caps the result. */
function redactText(value, maxLen) {
  let out = String(value == null ? '' : value);
  for (const [re, mode] of SECRET_VALUE) {
    if (mode === 'kv') out = out.replace(re, (m, k, sep) => k + sep + '[redacted]');
    else if (mode === 'urlcred') out = out.replace(re, (m, pre) => pre + '[redacted]@');
    else if (mode === 'query') out = out.replace(re, (m, pre) => pre + '[redacted]');
    else out = out.replace(re, () => '[redacted]');
  }
  // Card numbers only when Luhn-valid (dates/ids survive).
  out = out.replace(/\b(?:\d[ -]?){12,18}\d\b/g,
    (m) => (luhnOk(m.replace(/\D/g, '')) ? '[redacted]' : m));
  const cap = maxLen === undefined ? 500 : maxLen;
  if (cap && out.length > cap) out = out.slice(0, cap) + '…[truncated]';
  return out;
}
function redact(value, keyHint) {
  if (keyHint && SECRET_KEY.test(keyHint)) return '[redacted]';
  if (typeof value === 'string') return redactText(value, 500);
  if (Array.isArray(value)) return value.map((v) => redact(v));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v, k);
    return out;
  }
  return value;
}
/** Deep-scrub a result object for the model/server, keeping
 * structure and generous string lengths (unlike audit redact). */
function redactDeep(value, maxLen) {
  const cap = maxLen || 20000;
  if (typeof value === 'string') return redactText(value, cap);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, cap));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY.test(k) ? '[redacted]' : redactDeep(v, cap);
    }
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

module.exports = { createAudit, redact, redactText, redactDeep, defaultAuditPath };
