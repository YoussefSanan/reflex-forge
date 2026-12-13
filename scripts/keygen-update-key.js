'use strict';
/* Generate the Reflex update-signing Ed25519 keypair ONCE.
 *
 * Usage: node scripts/keygen-update-key.js [private-key-path]
 * Default private path: ~/.config/reflex/update-signing-key.pem
 *
 * The private key is written OUTSIDE any repo (this script
 * refuses a path inside the package directory), mode 0600, and
 * is NEVER printed. Only the public key (safe to pin in
 * lib/updateverify.js) and its fingerprint go to stdout.
 * Refuses to overwrite an existing key. */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function defaultKeyPath() {
  return path.join(os.homedir(), '.config', 'reflex', 'update-signing-key.pem');
}

function generate(privatePath) {
  const target = path.resolve(privatePath || defaultKeyPath());
  const repoRoot = path.resolve(__dirname, '..');
  if (target === repoRoot || target.startsWith(repoRoot + path.sep)) {
    throw new Error('refusing to write the private key inside the repo');
  }
  if (fs.existsSync(target)) {
    throw new Error('key already exists, refusing to overwrite: ' + target);
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target,
    privateKey.export({ type: 'pkcs8', format: 'pem' }),
    { mode: 0o600, flag: 'wx' });
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });
  return {
    privatePath: target,
    publicKeyBase64: pubDer.toString('base64'),
    fingerprint: crypto.createHash('sha256').update(pubDer).digest('hex'),
  };
}

if (require.main === module) {
  try {
    const r = generate(process.argv[2]);
    console.log('private key written (0600, not shown): ' + r.privatePath);
    console.log('pin this public key in lib/updateverify.js:');
    console.log(r.publicKeyBase64);
    console.log('sha256 fingerprint: ' + r.fingerprint);
  } catch (e) {
    console.error('keygen failed: ' + e.message);
    process.exit(1);
  }
}

module.exports = { generate, defaultKeyPath };
