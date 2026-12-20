'use strict';
/**
 * api.js — minimal client for the Reflex public API v1.
 *
 *   GET  /api/v1/me    -> { plan, planKey, tokenBalance, allowanceLeft }
 *   POST /api/v1/chat  -> { reply }
 *        body: { messages: [{role, content}], assistantName?, instructions?,
 *                images?: [{mime, base64}] }  (vision input, 2026-12-11:
 *                png/jpeg/webp, max 4 / 4MB each, same 1-unit metering)
 *        The per-call `instructions` field is the API's own
 *        developer-shaping mechanism (API v1.1) — Reflex Code's agent
 *        protocol rides in it, capped by the server at 4000 chars.
 *
 * Auth: `Authorization: Bearer rfx_...`. The key is attached to
 * requests and nowhere else — errors never include it.
 */

/* Canonical domain (2026-12-11): the old vercel.app origin still
 * answers, but pairing/login against it while the panel lives on
 * reflexai.online split the account session and read as
 * "device offline". One origin everywhere. */
const DEFAULT_BASE = 'https://reflexai.online';
const CHAT_TIMEOUT_MS = 120000;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function createClient({ apiKey, apiBase, forgeModelMode }) {
  let base = String(apiBase || DEFAULT_BASE).replace(/\/+$/, '');
  /* The API key rides in Authorization: refuse plaintext http
   * to anything but a local dev server, and normalize the dead
   * www/*.vercel.app hosts to the canonical origin. */
  try {
    const u = new URL(base);
    if (u.hostname === 'www.reflexai.online' || u.hostname.endsWith('.vercel.app')) {
      base = DEFAULT_BASE;
    } else if (u.protocol === 'http:' &&
        !/^(localhost|127\.\d+\.\d+\.\d+|::1)$/.test(u.hostname)) {
      u.protocol = 'https:';
      base = u.toString().replace(/\/+$/, '');
    } else if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      base = DEFAULT_BASE;
    }
  } catch (_) { base = DEFAULT_BASE; }
  let modelMode = forgeModelMode || 'auto';

  async function request(method, route, body, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || CHAT_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(base + route, {
        method,
        signal: ctrl.signal,
        headers: {
          'Authorization': 'Bearer ' + apiKey,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      if (e && e.name === 'AbortError') {
        throw new ApiError(0, 'TIMEOUT', 'The Reflex API did not answer in time — please retry');
      }
      throw new ApiError(0, 'NETWORK', 'Could not reach the Reflex API: ' + (e && e.message ? e.message : e));
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* non-JSON (e.g. platform 504 page) */ }
    if (!res.ok) {
      if (json && json.error && typeof json.error === 'object') {
        throw new ApiError(res.status, json.error.code || 'ERROR', json.error.message_en || json.error.message || res.statusText);
      }
      throw new ApiError(res.status, 'HTTP_' + res.status, 'Reflex API returned HTTP ' + res.status + ' — please retry');
    }
    if (!json) throw new ApiError(res.status, 'BAD_RESPONSE', 'Reflex API returned a non-JSON response');
    return json;
  }

  return {
    base,
    get modelMode() { return modelMode; },
    setModelMode(next) { modelMode = next || 'auto'; },
    me() {
      return request('GET', '/api/v1/me', undefined, 30000);
    },
    async chat({ messages, instructions, assistantName, modelMode: callModelMode, images, timeoutMs }) {
      const body = { messages };
      const effectiveMode = callModelMode || modelMode;
      if (effectiveMode && effectiveMode !== 'auto') body.modelMode = effectiveMode;
      if (assistantName) body.assistantName = assistantName;
      if (instructions) body.instructions = instructions;
      if (Array.isArray(images) && images.length) body.images = images;
      const out = await request('POST', '/api/v1/chat', body, timeoutMs);
      if (typeof out.reply !== 'string') {
        throw new ApiError(200, 'BAD_RESPONSE', 'Reflex API reply was missing its text');
      }
      return out.reply;
    },
  };
}

module.exports = { createClient, ApiError, DEFAULT_BASE };
