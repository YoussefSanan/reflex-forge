'use strict';
/**
 * vision.js — screenshot -> vision model -> act -> verify.
 *
 * The server side is POST /api/v1/chat with image input
 * (src/apivision.js on reflex-standalone): same API key, same
 * 1-unit metering, plan-tier Gemini (vision-capable). This module
 * is the client half:
 *
 *   encodeScreenshot(path)   file -> {mime, base64, bytes, width, height}
 *   describe(api, img, q?)   what is on screen (text + elements)
 *   locate(api, img, target) element centre as 0-1000 relative
 *                            coords + viewport pixels for clickAt
 *   verify(api, img, task)   {done, evidence} — honest yes/no
 *
 * Coordinates: the model answers in a 0-1000 x 0-1000 grid over
 * the screenshot (the convention vision models are steadiest
 * with); we convert with the real PNG dimensions. A locate result
 * is only a SUGGESTION — acting on it (browser.clickAt) goes
 * through the executor's write-tier approval like every click.
 * Vision never types, and password/payment typing stays refused
 * in cdp.js regardless of what vision locates.
 */
const fs = require('fs');

const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // mirrors server cap

function sniffMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** PNG IHDR dimensions (screenshots are PNG); null otherwise. */
function pngSize(buf) {
  if (!buf || buf.length < 24 || sniffMime(buf) !== 'image/png') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function encodeScreenshot(file) {
  const buf = fs.readFileSync(file);
  if (!buf.length) throw new Error('screenshot file is empty: ' + file);
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new Error('screenshot is ' + buf.length + ' bytes, over the 4MB vision cap — shrink the window and retry');
  }
  const mime = sniffMime(buf);
  if (!mime) throw new Error('screenshot is not PNG/JPEG/WebP: ' + file);
  const size = pngSize(buf) || {};
  return { mime, base64: buf.toString('base64'), bytes: buf.length, width: size.width || null, height: size.height || null, path: file };
}

/** Tolerant JSON extraction (models sometimes fence or preface). */
function parseVisionJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); } catch (_) { return null; }
}

function clamp1000(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1000, n));
}

/** 0-1000 relative point -> viewport pixels (null without dims). */
function toPixels(point, img) {
  if (!point || !img || !img.width || !img.height) return null;
  return {
    x: Math.round(point.x / 1000 * img.width),
    y: Math.round(point.y / 1000 * img.height),
  };
}

const VISION_SYSTEM = [
  'You are the eyes of Reflex Code desktop agent. You receive ONE screenshot.',
  'Answer with ONE JSON object only, no markdown fences.',
  'Coordinates are integers on a 0-1000 x 0-1000 grid over the image (0,0 top-left).',
  'Report only what is actually visible. Never invent text, buttons or values.',
  'If you see a login-credential or payment field, say so in the description; never suggest typing into it.',
].join('\n');

async function askVision(api, img, prompt) {
  const reply = await api.chat({
    messages: [{ role: 'user', content: prompt }],
    images: [{ mime: img.mime, base64: img.base64 }],
    instructions: VISION_SYSTEM,
    assistantName: 'Reflex Code Vision',
  });
  return reply;
}

async function describe(api, img, question) {
  const prompt = 'Describe this screen for an agent that must act on it. ' +
    (question ? 'Focus on: ' + question + '. ' : '') +
    'Reply JSON: {"description":"what the screen shows, incl. visible text that matters",' +
    '"elements":[{"label":"visible label","kind":"button|input|link|text|other","x":0,"y":0}]} ' +
    'with x,y the element centre on the 0-1000 grid. Max 20 elements, most important first.';
  const reply = await askVision(api, img, prompt);
  const parsed = parseVisionJson(reply);
  if (!parsed || typeof parsed.description !== 'string') {
    // Honest degrade: the model's words are still useful evidence.
    return { description: String(reply || '').slice(0, 2000), elements: [], raw: true };
  }
  const elements = (Array.isArray(parsed.elements) ? parsed.elements : []).slice(0, 20).map((e) => {
    const pt = { x: clamp1000(e && e.x), y: clamp1000(e && e.y) };
    return {
      label: String((e && e.label) || '').slice(0, 120),
      kind: String((e && e.kind) || 'other').slice(0, 20),
      x: pt.x, y: pt.y,
      pixels: (pt.x !== null && pt.y !== null) ? toPixels(pt, img) : null,
    };
  }).filter((e) => e.label);
  return { description: parsed.description.slice(0, 2000), elements };
}

async function locate(api, img, target) {
  const prompt = 'Find this element on the screen: ' + JSON.stringify(String(target || '')) + '. ' +
    'Reply JSON: {"found":true,"label":"the visible label you matched","x":0,"y":0,"confidence":"high|medium|low"} ' +
    'with x,y its centre on the 0-1000 grid, or {"found":false,"label":"","confidence":"low"} if it is not visible.';
  const reply = await askVision(api, img, prompt);
  const parsed = parseVisionJson(reply);
  if (!parsed || parsed.found !== true) {
    return { found: false, target: String(target || ''), raw: String(reply || '').slice(0, 500) };
  }
  const pt = { x: clamp1000(parsed.x), y: clamp1000(parsed.y) };
  if (pt.x === null || pt.y === null) {
    return { found: false, target: String(target || ''), raw: String(reply || '').slice(0, 500) };
  }
  return {
    found: true,
    target: String(target || ''),
    label: String(parsed.label || '').slice(0, 120),
    x: pt.x, y: pt.y,
    pixels: toPixels(pt, img),
    confidence: ['high', 'medium', 'low'].includes(parsed.confidence) ? parsed.confidence : 'low',
  };
}

async function verify(api, img, task) {
  const prompt = 'The agent was asked to do: ' + JSON.stringify(String(task || '')) + '. ' +
    'Looking ONLY at this screenshot, is the SCREEN-VISIBLE part of that task complete? ' +
    'Parts that cannot appear on screen (files written, downloads saved, messages drafted) ' +
    'are verified elsewhere — do NOT count them as missing. Judge only what the screen ' +
    'itself should show: if it shows the expected final state/page, done is true; ' +
    'if the visible state contradicts completion, done is false. ' +
    'Reply JSON: {"done":true|false,"evidence":"the visible text/state that proves it, quoted exactly","missing":"what is still not done, or empty"}';
  const reply = await askVision(api, img, prompt);
  const parsed = parseVisionJson(reply);
  if (!parsed || typeof parsed.done !== 'boolean') {
    return { done: false, evidence: '', missing: 'vision reply was not parseable JSON', raw: String(reply || '').slice(0, 500) };
  }
  return {
    done: parsed.done,
    evidence: String(parsed.evidence || '').slice(0, 500),
    missing: String(parsed.missing || '').slice(0, 500),
  };
}

module.exports = {
  encodeScreenshot, parseVisionJson, toPixels, sniffMime, pngSize,
  describe, locate, verify, VISION_SYSTEM, MAX_IMAGE_BYTES,
};
