'use strict';
/* Sign an update manifest at publish time (never in CI logs).
 *
 * Usage:
 *   REFLEX_UPDATE_KEY=~/.config/reflex/update-signing-key.pem \
 *   node scripts/sign-update.js <manifest.json> [signature-out]
 *
 * Manifest: {"name":"reflex-code-eg","version":"x.y.z",
 *   "tarball":"https://registry.npmjs.org/...tgz",
 *   "integrity":"sha512-...","shasum":"<40 hex>"}
 * Signature: Ed25519 over the canonical manifest bytes (see
 * canonicalManifest in lib/updateverify.js), base64. Written to
 * signature-out or stdout. The private key is read from outside
 * the repo and never printed. Upload manifest + signature to
 * reflexai.online/install/update-manifest.json[.sig] only after
 * the npm publish of that exact version succeeds. */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { canonicalManifest, validateMeta } = require('../lib/updateverify');

function signManifest(manifest, privatePem) {
  const meta = validateMeta(
    { name: manifest.name, version: manifest.version,
      dist: { tarball: manifest.tarball, integrity: manifest.integrity,
              shasum: manifest.shasum } },
    '0.0.0');
  if (!meta) throw new Error('manifest fails pinned validation, refusing to sign');
  const key = crypto.createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('signing key is not Ed25519');
  }
  return crypto.sign(null, Buffer.from(canonicalManifest(manifest), 'utf8'), key)
    .toString('base64');
}

if (require.main === module) {
  try {
    const manifestPath = process.argv[2];
    if (!manifestPath) throw new Error('usage: sign-update.js <manifest.json> [signature-out]');
    const keyPath = path.resolve(
      (process.env.REFLEX_UPDATE_KEY ||
        path.join(os.homedir(), '.config', 'reflex', 'update-signing-key.pem'))
        .replace(/^~(?=\/)/, os.homedir()));
    const repoRoot = path.resolve(__dirname, '..');
    if (keyPath.startsWith(repoRoot + path.sep)) {
      throw new Error('refusing to read a private key from inside the repo');
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const signature = signManifest(manifest, fs.readFileSync(keyPath, 'utf8'));
    if (process.argv[3]) fs.writeFileSync(process.argv[3], signature + '\n');
    else console.log(signature);
  } catch (e) {
    console.error('sign failed: ' + e.message);
    process.exit(1);
  }
}

module.exports = { signManifest };
