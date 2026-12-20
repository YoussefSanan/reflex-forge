'use strict';
/**
 * config.js — local Reflex Code configuration.
 *
 * The Reflex API key lives ONLY here (and in requests to the
 * Reflex API). It is never printed, never logged, and the file
 * is written with 0600 permissions inside a 0700 directory.
 * On Windows the key is DPAPI-sealed at rest (field
 * `apiKeyProtected`, same protection as the device token —
 * audit 2026-12-19: it previously sat in plaintext while the
 * device token was sealed). Legacy plaintext records still
 * load and are re-sealed on the next save; a DPAPI blob this
 * user/machine cannot open reads as "not paired".
 *
 * Location: $FORGE_CONFIG (explicit override) or
 * $XDG_CONFIG_HOME/reflex-forge/config.json or
 * ~/.config/reflex-forge/config.json
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const credentials = require('./credentials');

function configPath() {
  if (process.env.FORGE_CONFIG) return process.env.FORGE_CONFIG;
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'reflex-forge', 'config.json');
}

function load(opts) {
  const p = configPath();
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const cfg = JSON.parse(raw);
    if (!cfg || typeof cfg !== 'object') return null;
    if (typeof cfg.apiKey !== 'string' || !cfg.apiKey) {
      if (typeof cfg.apiKeyProtected !== 'string' || !cfg.apiKeyProtected) return null;
      try { cfg.apiKey = credentials.unprotectSecret(cfg.apiKeyProtected, opts); }
      catch (_) { return null; }
      if (!cfg.apiKey) return null;
    }
    return cfg;
  } catch (_) {
    return null;
  }
}

function save(cfg, opts) {
  const p = configPath();
  cfg = Object.assign({}, cfg);
  delete cfg.apiKeyProtected;
  save.lastStorage = 'file';
  if (cfg.apiKey && credentials.useDpapi(opts)) {
    try {
      cfg.apiKeyProtected = credentials.protectSecret(cfg.apiKey, opts);
      delete cfg.apiKey;
      cfg.credentialStore = 'dpapi-currentuser';
      save.lastStorage = 'dpapi';
    } catch (_) {
      cfg.credentialStore = 'file-fallback';
      save.lastStorage = 'file-fallback';
    }
  }
  const dir = path.dirname(p);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (_) { /* best effort */ }
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
  try { fs.chmodSync(p, 0o600); } catch (_) { /* best effort */ }
  return p;
}

function clear() {
  const p = configPath();
  try { fs.unlinkSync(p); } catch (_) { /* already gone */ }
}

module.exports = { configPath, load, save, clear };
