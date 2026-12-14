'use strict';
/* Legacy entry point kept for compatibility ONLY. The old
 * implementation installed `reflex-code-eg@latest` from the
 * registry with no signature/digest check — an unsigned update
 * path must not ship. Everything delegates to the signed,
 * pinned-manifest updater in updateverify.js (idle-only,
 * verified rollback). */
const uv = require('./updateverify');
module.exports = { checkAndUpdate: uv.checkAndUpdate, checkForUpdate: uv.checkForUpdate, cmp: uv.cmp };
