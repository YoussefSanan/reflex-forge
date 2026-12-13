'use strict';
/* Item 9 acceptance: update is NOTIFY-ONLY. The runner never
 * downloads/installs/re-executes; it offers a download button
 * only when registry metadata passes pinned validation
 * (sha512 + sha1 present, exact host/path/name/version). */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const uv = require('../lib/updateverify');

const TARBALL_BYTES = Buffer.from('fake-but-hashed tarball bytes for reflex-code-eg');
function metaFor(bytes, overrides) {
  const m = {
    name: 'reflex-code-eg',
    version: '9.9.9',
    dist: {
      tarball: 'https://registry.npmjs.org/reflex-code-eg/-/reflex-code-eg-9.9.9.tgz',
      integrity: 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64'),
      shasum: crypto.createHash('sha1').update(bytes).digest('hex'),
    },
  };
  return Object.assign(m, overrides || {});
}
function stubFetch(meta, bytes) {
  return async (url) => {
    if (String(url).endsWith('/latest')) {
      return { ok: true, json: async () => meta };
    }
    return { ok: true, arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  };
}
async function run(meta, bytes) {
  let downloads = 0;
  const fetchFn = async (url) => {
    if (!String(url).endsWith('/latest')) downloads++;
    return stubFetch(meta, bytes)(url);
  };
  const r = await uv.checkForUpdate({ current: '0.7.16', fetchFn });
  return { r, installs: downloads };
}

test('newer verified meta: offered with download button, nothing downloaded', async () => {
  const { r, installs } = await run(metaFor(TARBALL_BYTES), TARBALL_BYTES);
  assert.equal(r.updateAvailable, true);
  assert.equal(r.latest, '9.9.9');
  assert.match(r.downloadUrl, /^https:\/\/reflexai\.online\/install\//);
  assert.equal(installs, 0, 'notify-only: tarball never downloaded by runner');
});

test('tampered bytes still verifyBytes-false (installer gate)', async () => {
  const evil = Buffer.from('evil tarball');
  const meta = uv.validateMeta(metaFor(TARBALL_BYTES), '0.7.16');
  assert.equal(uv.verifyBytes(evil, meta), false);
});

test('missing integrity: fail closed, zero installs', async () => {
  const m = metaFor(TARBALL_BYTES);
  delete m.dist.integrity;
  const { r, installs } = await run(m, TARBALL_BYTES);
  assert.equal(r.updateAvailable, false);
  assert.equal(r.reason, 'unverified-meta');
  assert.equal(installs, 0);
});

test('missing shasum: fail closed, zero installs', async () => {
  const m = metaFor(TARBALL_BYTES);
  delete m.dist.shasum;
  const { r, installs } = await run(m, TARBALL_BYTES);
  assert.equal(r.updateAvailable, false);
  assert.equal(installs, 0);
});

test('tarball on another host: fail closed, zero installs', async () => {
  const m = metaFor(TARBALL_BYTES);
  m.dist.tarball = 'https://evil.example/reflex-code-eg-9.9.9.tgz';
  const { r, installs } = await run(m, TARBALL_BYTES);
  assert.equal(r.updateAvailable, false);
  assert.equal(r.reason, 'unverified-meta');
  assert.equal(installs, 0);
});

test('http (not https) tarball: fail closed', async () => {
  const m = metaFor(TARBALL_BYTES);
  m.dist.tarball = m.dist.tarball.replace('https://', 'http://');
  const { r, installs } = await run(m, TARBALL_BYTES);
  assert.equal(r.updateAvailable, false);
  assert.equal(installs, 0);
});

test('wrong package name: fail closed', async () => {
  const { r, installs } = await run(
    metaFor(TARBALL_BYTES, { name: 'reflex-code-evil' }), TARBALL_BYTES);
  assert.equal(r.updateAvailable, false);
  assert.equal(installs, 0);
});

test('not newer: no download, no install', async () => {
  const m = metaFor(TARBALL_BYTES, { version: '0.7.16' });
  m.dist.tarball = 'https://registry.npmjs.org/reflex-code-eg/-/reflex-code-eg-0.7.16.tgz';
  const { r, installs } = await run(m, TARBALL_BYTES);
  assert.equal(r.updateAvailable, false);
  assert.equal(installs, 0);
});

test('verifyBytes: both digests must match', () => {
  const meta = uv.validateMeta(metaFor(TARBALL_BYTES), '0.7.16');
  assert.ok(meta);
  assert.equal(uv.verifyBytes(TARBALL_BYTES, meta), true);
  assert.equal(uv.verifyBytes(Buffer.from('x'), meta), false);
  assert.equal(uv.verifyBytes(Buffer.alloc(0), meta), false);
});

/* ---- signed auto-update: idle only + rollback ---- */
const { signManifest } = require('../scripts/sign-update');
const { generate } = require('../scripts/keygen-update-key');
const fs = require('fs');
const os = require('os');
const path = require('path');

function signedSetup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflex-key-'));
  const key = generate(path.join(dir, 'key.pem'));
  const priv = fs.readFileSync(key.privatePath, 'utf8');
  const newBytes = Buffer.from('new signed tarball');
  const prevBytes = Buffer.from('previous tarball');
  const manifest = {
    name: 'reflex-code-eg', version: '9.9.9',
    tarball: 'https://registry.npmjs.org/reflex-code-eg/-/reflex-code-eg-9.9.9.tgz',
    integrity: 'sha512-' + crypto.createHash('sha512').update(newBytes).digest('base64'),
    shasum: crypto.createHash('sha1').update(newBytes).digest('hex'),
  };
  const prevMeta = {
    name: 'reflex-code-eg', version: '0.7.16',
    dist: {
      tarball: 'https://registry.npmjs.org/reflex-code-eg/-/reflex-code-eg-0.7.16.tgz',
      integrity: 'sha512-' + crypto.createHash('sha512').update(prevBytes).digest('base64'),
      shasum: crypto.createHash('sha1').update(prevBytes).digest('hex'),
    },
  };
  const regMeta = { name: manifest.name, version: manifest.version,
    dist: { tarball: manifest.tarball, integrity: manifest.integrity,
            shasum: manifest.shasum } };
  const fetchFn = async (url) => {
    const u = String(url);
    if (u.endsWith('update-manifest.json')) return { ok: true, json: async () => manifest };
    if (u.endsWith('update-manifest.json.sig')) return { ok: true, text: async () => signManifest(manifest, priv) };
    if (u.endsWith('/9.9.9')) return { ok: true, json: async () => regMeta };
    if (u.endsWith('/0.7.16')) return { ok: true, json: async () => prevMeta };
    if (u.endsWith('9.9.9.tgz')) return { ok: true, arrayBuffer: async () =>
      newBytes.buffer.slice(newBytes.byteOffset, newBytes.byteOffset + newBytes.byteLength) };
    if (u.endsWith('0.7.16.tgz')) return { ok: true, arrayBuffer: async () =>
      prevBytes.buffer.slice(prevBytes.byteOffset, prevBytes.byteOffset + prevBytes.byteLength) };
    return { ok: false };
  };
  return { key, manifest, priv, fetchFn };
}

test('signed + idle: installs verified tarball once', async () => {
  const { key, fetchFn } = signedSetup();
  const installs = [];
  const r = await uv.checkAndUpdate({
    current: '0.7.16', log: () => {}, noReexec: true, fetchFn,
    publicKeyBase64: key.publicKeyBase64, isIdle: () => true,
    runInstall: (cmd, args) => { installs.push(args[2]); return { status: 0 }; },
    smoke: () => true,
  });
  assert.equal(r.updated, true);
  assert.equal(installs.length, 1);
  assert.match(installs[0], /9\.9\.9\.tgz$/);
});

test('busy: signed update deferred, zero installs', async () => {
  const { key, fetchFn } = signedSetup();
  let installs = 0;
  const r = await uv.checkAndUpdate({
    current: '0.7.16', log: () => {}, noReexec: true, fetchFn,
    publicKeyBase64: key.publicKeyBase64, isIdle: () => false,
    runInstall: () => { installs++; return { status: 0 }; },
    smoke: () => true,
  });
  assert.equal(r.updated, false);
  assert.equal(r.reason, 'busy');
  assert.equal(installs, 0);
});

test('bad signature: zero installs', async () => {
  const { key, fetchFn, manifest } = signedSetup();
  const tampered = async (url) => {
    if (String(url).endsWith('.sig')) {
      return { ok: true, text: async () =>
        Buffer.alloc(64, 7).toString('base64') };
    }
    return fetchFn(url);
  };
  let installs = 0;
  const r = await uv.checkAndUpdate({
    current: '0.7.16', log: () => {}, noReexec: true, fetchFn: tampered,
    publicKeyBase64: key.publicKeyBase64, isIdle: () => true,
    runInstall: () => { installs++; return { status: 0 }; },
    smoke: () => true,
  });
  assert.equal(r.updated, false);
  assert.equal(r.reason, 'bad-signature');
  assert.equal(installs, 0);
  assert.ok(manifest);
});

test('smoke failure: rolls back to verified previous tarball', async () => {
  const { key, fetchFn } = signedSetup();
  const installs = [];
  const r = await uv.checkAndUpdate({
    current: '0.7.16', log: () => {}, noReexec: true, fetchFn,
    publicKeyBase64: key.publicKeyBase64, isIdle: () => true,
    runInstall: (cmd, args) => { installs.push(args[2]); return { status: 0 }; },
    smoke: () => false,
  });
  assert.equal(r.updated, false);
  assert.equal(r.reason, 'smoke-failed');
  assert.equal(r.rolledBack, true);
  assert.equal(installs.length, 2);
  assert.match(installs[1], /0\.7\.16\.tgz$/);
});

test('keygen refuses a private key inside the repo', () => {
  assert.throws(
    () => generate(path.join(__dirname, '..', 'evil-key.pem')),
    /inside the repo/);
});
