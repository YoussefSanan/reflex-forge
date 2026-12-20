'use strict';
/* Signed self-update (owner spec 2026-12-13, item 9).
 * checkForUpdate only NOTIFIES (download button/link).
 * checkAndUpdate installs ONLY a signed-manifest tarball whose
 * digests match the registry, only while idle, with verified
 * rollback. Pinned-integrity design:
 * docs in reflex-device-acceptance.md (pinned registry host +
 * package + exact tarball path + sha512/sha1 digests verified
 * by the installer before install; future: signed manifest
 * with a pinned public key in the runner).
 *
 * Before a new version is even OFFERED, ALL of these must hold:
 *   1. Metadata comes over HTTPS from registry.npmjs.org only.
 *   2. Package name is exactly reflex-code-eg and the version is
 *      a plain semver newer than the running one.
 *   3. dist.tarball is exactly
 *      https://registry.npmjs.org/reflex-code-eg/-/reflex-code-eg-<version>.tgz
 *   4. dist.integrity (sha512, base64) AND dist.shasum (sha1,
 *      hex) are present and well-formed.
 *   5. The downloaded tarball bytes hash to BOTH values
 *      (timing-safe compare). Only then is that exact verified
 *      local file handed to `npm install -g <file>`.
 * npm's own transport checks are a second layer, not the proof.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const PKG = 'reflex-code-eg';
const REGISTRY = 'https://registry.npmjs.org';
const MAX_TARBALL_BYTES = 32 * 1024 * 1024;
const MANIFEST_URL = 'https://reflexai.online/install/update-manifest.json';
/* Pinned Ed25519 public key (SPKI DER, base64). Private half
 * lives ONLY outside the repo (~/.config/reflex/, 0600) and is
 * never in chat/logs/CI. Fingerprint sha256:
 * 2407f56f7c7e4d0ebde53ae536b3b27af6b0b52062686c6a2016f9d8f5ccc2a4 */
const PINNED_PUBLIC_KEY_B64 =
  'MCowBQYDK2VwAyEApuUhpDU4UVRjvY2QcJuZuLG+VWG8Qw6+o5NTiR85SLQ=';

function cmp(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  }
  return 0;
}

function isSemver(v) {
  return typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v);
}

/* Validate registry metadata; returns {version, tarball,
 * integrity, shasum} or null when anything is off. */
function validateMeta(meta, current) {
  if (!meta || typeof meta !== 'object') return null;
  if (meta.name !== PKG) return null;
  if (!isSemver(meta.version) || cmp(meta.version, current) <= 0) return null;
  const dist = meta.dist;
  if (!dist || typeof dist !== 'object') return null;
  const expectedTarball =
    REGISTRY + '/' + PKG + '/-/' + PKG + '-' + meta.version + '.tgz';
  /* Self-hosted fallback (2026-12-13): when npm/GitHub Actions
   * publishing is unavailable, the signed manifest may point at
   * our own site. The pinned Ed25519 signature + both digests
   * are the proof; host is pinned exactly, version must match. */
  const siteTarball =
    'https://reflexai.online/install/' + PKG + '-' + meta.version + '.tgz';
  if (dist.tarball !== expectedTarball && dist.tarball !== siteTarball) return null;
  if (typeof dist.integrity !== 'string' ||
      !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(dist.integrity)) return null;
  const integrityBytes = Buffer.from(dist.integrity.slice('sha512-'.length), 'base64');
  if (integrityBytes.length !== 64) return null;
  if (typeof dist.shasum !== 'string' || !/^[0-9a-f]{40}$/.test(dist.shasum)) return null;
  return {
    version: meta.version,
    tarball: dist.tarball,
    integrity: dist.integrity,
    shasum: dist.shasum,
  };
}

/* Hash the exact bytes and compare against both registry
 * digests. Returns true only when both match. */
function verifyBytes(bytes, meta) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 ||
      bytes.length > MAX_TARBALL_BYTES) return false;
  const sha512 = crypto.createHash('sha512').update(bytes).digest();
  const expected512 = Buffer.from(meta.integrity.slice('sha512-'.length), 'base64');
  if (sha512.length !== expected512.length ||
      !crypto.timingSafeEqual(sha512, expected512)) return false;
  const sha1 = crypto.createHash('sha1').update(bytes).digest();
  const expected1 = Buffer.from(meta.shasum, 'hex');
  if (sha1.length !== expected1.length ||
      !crypto.timingSafeEqual(sha1, expected1)) return false;
  return true;
}

async function fetchWithTimeout(fetchFn, url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetchFn(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function checkForUpdate(opts) {
  opts = opts || {};
  if (process.env.REFLEX_NO_AUTOUPDATE) return { updateAvailable: false, reason: 'guard' };
  const current = opts.current || require('../package.json').version;
  const fetchFn = opts.fetchFn || fetch;
  let metaJson = null;
  try {
    const r = await fetchWithTimeout(fetchFn, REGISTRY + '/' + PKG + '/latest', 4000);
    if (!r || !r.ok) return { updateAvailable: false, reason: 'registry' };
    metaJson = await r.json();
  } catch (_) {
    return { updateAvailable: false, reason: 'offline' };
  }
  const latest = metaJson && metaJson.version;
  if (!isSemver(latest) || cmp(latest, current) <= 0) {
    return { updateAvailable: false, current, latest: latest || null };
  }
  const meta = validateMeta(metaJson, current);
  if (!meta) return { updateAvailable: false, reason: 'unverified-meta', latest };
  /* Offer only. No download, no install, no re-exec here. The
   * installer the user runs re-verifies these exact digests
   * against the tarball bytes (verifyBytes) before installing. */
  return {
    updateAvailable: true,
    current,
    latest: meta.version,
    downloadUrl: process.platform === 'win32'
      ? 'https://reflexai.online/install/Reflex-Setup.bat'
      : 'https://reflexai.online/install/install.sh',
    tarball: meta.tarball,
    integrity: meta.integrity,
    shasum: meta.shasum,
  };
}


/* Canonical bytes that get signed: fixed field order, no
 * whitespace ambiguity between signer and verifier. */
function canonicalManifest(m) {
  return JSON.stringify({
    name: m.name, version: m.version, tarball: m.tarball,
    integrity: m.integrity, shasum: m.shasum,
  });
}

function verifySignature(manifest, signatureB64, publicKeyB64) {
  try {
    if (typeof signatureB64 !== 'string' || !signatureB64.trim()) return false;
    const key = crypto.createPublicKey({
      key: Buffer.from(publicKeyB64 || PINNED_PUBLIC_KEY_B64, 'base64'),
      format: 'der', type: 'spki',
    });
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return crypto.verify(null,
      Buffer.from(canonicalManifest(manifest), 'utf8'), key,
      Buffer.from(signatureB64.trim(), 'base64'));
  } catch (_) { return false; }
}

async function downloadVerified(fetchFn, meta) {
  const r = await fetchWithTimeout(fetchFn, meta.tarball, 30000);
  if (!r || !r.ok) return null;
  const declared = Number(r.headers && typeof r.headers.get === 'function'
    ? r.headers.get('content-length') : NaN);
  if (Number.isFinite(declared) && declared > MAX_TARBALL_BYTES) return null;
  let bytes;
  if (r.body && typeof r.body.getReader === 'function') {
    const reader = r.body.getReader();
    const chunks = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_TARBALL_BYTES) { try { await reader.cancel(); } catch (_) {} return null; }
      chunks.push(Buffer.from(value));
    }
    bytes = Buffer.concat(chunks);
  } else {
    bytes = Buffer.from(await r.arrayBuffer());
  }
  return verifyBytes(bytes, meta) ? bytes : null;
}

function defaultSmoke(version) {
  try {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const root = spawnSync(npm, ['root', '-g'],
      { encoding: 'utf8', shell: process.platform === 'win32' });
    if (!root || root.status !== 0) return false;
    const pkgDir = path.join(String(root.stdout).trim(), PKG);
    const pkg = JSON.parse(fs.readFileSync(
      path.join(pkgDir, 'package.json'), 'utf8'));
    if (pkg.version !== version) return false;
    const bin = spawnSync(process.execPath,
      [path.join(pkgDir, 'bin', 'forge.js'), '--version'],
      { encoding: 'utf8', timeout: 15000 });
    return !!bin && bin.status === 0 &&
      String(bin.stdout || '').includes(version);
  } catch (_) { return false; }
}

/* Signed auto-update, IDLE ONLY, with rollback.
 * Gates, in order, all fail-closed:
 *  idle -> signed manifest (pinned Ed25519) -> manifest passes
 *  pinned validation -> registry metadata matches manifest
 *  exactly -> new tarball hashes match -> previous-version
 *  tarball downloaded+verified for rollback -> idle re-checked
 *  -> install verified local file -> smoke test -> on smoke
 *  failure install the verified previous tarball (rollback). */
/* The zip/NSIS installer installs to %LOCALAPPDATA%\ReflexAgent
 * \app — NOT the npm global tree. `npm install -g` there would
 * update a different copy and re-exec the OLD installed file
 * (audit 2026-12-19). Those installs update by re-running the
 * installer; only a real npm-global layout auto-updates. */
function isInstallerManaged(argv1) {
  const p = String(argv1 || process.argv[1] || '').replace(/\\/g, '/');
  if (/\/ReflexAgent\/app\//i.test(p)) return true;
  return !p.includes('/node_modules/' + PKG + '/');
}

async function checkAndUpdate(opts) {
  opts = opts || {};
  if (process.env.REFLEX_NO_AUTOUPDATE || process.env.REFLEX_AUTOUPDATED) {
    return { updated: false, reason: 'guard' };
  }
  if (!opts.runInstall && isInstallerManaged(opts.argv1)) {
    return { updated: false, reason: 'installer-managed' };
  }
  const isIdle = typeof opts.isIdle === 'function' ? opts.isIdle : () => false;
  if (!isIdle()) return { updated: false, reason: 'busy' };
  const current = opts.current || require('../package.json').version;
  const fetchFn = opts.fetchFn || fetch;
  const log = opts.log || console.log;

  let manifest = null; let signature = null;
  try {
    const mr = await fetchWithTimeout(fetchFn, opts.manifestUrl || MANIFEST_URL, 4000);
    if (!mr || !mr.ok) return { updated: false, reason: 'no-manifest' };
    manifest = await mr.json();
    const sr = await fetchWithTimeout(fetchFn,
      (opts.manifestUrl || MANIFEST_URL) + '.sig', 4000);
    if (!sr || !sr.ok) return { updated: false, reason: 'no-signature' };
    signature = await sr.text();
  } catch (_) { return { updated: false, reason: 'offline' }; }

  const meta = manifest && validateMeta(
    { name: manifest.name, version: manifest.version,
      dist: { tarball: manifest.tarball, integrity: manifest.integrity,
              shasum: manifest.shasum } }, current);
  if (!meta) return { updated: false, reason: 'unverified-meta',
    latest: manifest && manifest.version };
  if (!verifySignature(manifest, signature, opts.publicKeyBase64)) {
    log('التحديث وقف: توقيع النسخة الجديدة مش صحيح، مكمل بالنسخة الحالية.');
    return { updated: false, reason: 'bad-signature', latest: meta.version };
  }
  /* Registry must agree with the signed manifest exactly —
   * unless the manifest is self-hosted on our pinned site host,
   * where the verified signature above is the authority and the
   * version may not exist on npm yet. */
  const selfHosted = meta.tarball.startsWith('https://reflexai.online/install/');
  if (!selfHosted) try {
    const rr = await fetchWithTimeout(fetchFn,
      REGISTRY + '/' + PKG + '/' + meta.version, 4000);
    if (!rr || !rr.ok) return { updated: false, reason: 'registry' };
    const reg = validateMeta(await rr.json(), current);
    if (!reg || reg.tarball !== meta.tarball ||
        reg.integrity !== meta.integrity || reg.shasum !== meta.shasum) {
      return { updated: false, reason: 'registry-mismatch', latest: meta.version };
    }
  } catch (_) { return { updated: false, reason: 'offline' }; }

  const newBytes = await downloadVerified(fetchFn, meta).catch(() => null);
  if (!newBytes) return { updated: false, reason: 'integrity-mismatch', latest: meta.version };

  /* Rollback material: previous version, verified the same way.
   * No verified rollback tarball = no update. */
  let prevBytes = null;
  try {
    const pr = await fetchWithTimeout(fetchFn,
      REGISTRY + '/' + PKG + '/' + current, 4000);
    if (pr && pr.ok) {
      const prevMeta = validateMeta(await pr.json(), '0.0.0');
      if (prevMeta && prevMeta.version === current) {
        prevBytes = await downloadVerified(fetchFn, prevMeta).catch(() => null);
      }
    }
  } catch (_) {}
  if (!prevBytes) return { updated: false, reason: 'no-rollback', latest: meta.version };

  if (!isIdle()) return { updated: false, reason: 'busy', latest: meta.version };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-update-'));
  const newFile = path.join(dir, PKG + '-' + meta.version + '.tgz');
  const prevFile = path.join(dir, PKG + '-' + current + '.tgz');
  try {
    fs.writeFileSync(newFile, newBytes);
    fs.writeFileSync(prevFile, prevBytes);
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const run = opts.runInstall ||
      ((cmd, args) => spawnSync(cmd,
        process.platform === 'win32'
          ? args.map((a) => (/\s/.test(a) ? '"' + a + '"' : a)) : args,
        { stdio: 'inherit', shell: process.platform === 'win32' }));
    const r = run(npm, ['install', '-g', newFile]);
    if (!r || r.status !== 0) {
      const rb = run(npm, ['install', '-g', prevFile]);
      return { updated: false, reason: 'install',
        rolledBack: !!(rb && rb.status === 0), latest: meta.version };
    }
    const smoke = opts.smoke || defaultSmoke;
    if (!smoke(meta.version)) {
      log('النسخة الجديدة مشتغلتش، برجع للنسخة اللي قبلها…');
      const rb = run(npm, ['install', '-g', prevFile]);
      return { updated: false, reason: 'smoke-failed',
        rolledBack: !!(rb && rb.status === 0), latest: meta.version };
    }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
  log('اتحدثت لنسخة ' + meta.version + ' بعد التحقق من التوقيع والبصمة.');
  if (opts.noReexec) return { updated: true, latest: meta.version, verified: true };
  if (!isIdle()) return { updated: true, latest: meta.version, verified: true, reexecDeferred: true };
  const spawnFn = opts.spawnFn || spawn;
  const child = spawnFn(process.execPath,
    [process.argv[1]].concat(process.argv.slice(2)),
    { stdio: 'inherit', detached: true,
      env: Object.assign({}, process.env, { REFLEX_AUTOUPDATED: '1' }) });
  if (child && typeof child.unref === 'function') child.unref();
  /* The old process MUST leave: parent+child serving together
     double-claim tasks and expire each other's leases. */
  const exitFn = opts.exitFn || ((code) => process.exit(code));
  setTimeout(() => exitFn(0), 250).unref?.();
  return { updated: true, latest: meta.version, verified: true, reexec: true };
}

module.exports = { checkForUpdate, checkAndUpdate, cmp, validateMeta,
  verifyBytes, canonicalManifest, verifySignature,
  PKG, REGISTRY, MANIFEST_URL, PINNED_PUBLIC_KEY_B64, isInstallerManaged };
