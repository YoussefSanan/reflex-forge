'use strict';
/**
 * git.js — the pre-run safety checkpoint.
 *
 * Before Forge applies anything, the project's current state
 * is committed so a bad run can always be rolled back with
 * plain git. If the folder is not a repo yet, one is created
 * (with node_modules + .forge ignored). If the tree is already
 * clean, HEAD itself is the checkpoint and nothing is committed.
 * Failures are reported to the caller, which warns and asks the
 * loop to continue only in non-strict mode.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function isRepo(dir) {
  try {
    return git(dir, ['rev-parse', '--is-inside-work-tree']) === 'true';
  } catch (_) {
    return false;
  }
}

function checkpoint(dir, label) {
  if (!isRepo(dir)) {
    git(dir, ['init', '-q']);
    const gi = path.join(dir, '.gitignore');
    if (!fs.existsSync(gi)) {
      fs.writeFileSync(gi, 'node_modules/\n.forge/\n__pycache__/\ntarget/\n', 'utf8');
    }
  }
  const status = git(dir, ['status', '--porcelain']);
  if (!status) {
    try { return git(dir, ['rev-parse', '--short', 'HEAD']); } catch (_) { return null; }
  }
  git(dir, ['add', '-A']);
  git(dir, [
    '-c', 'user.name=Reflex Forge', '-c', 'user.email=forge@localhost',
    'commit', '-q', '-m', 'forge: checkpoint — ' + label,
  ]);
  return git(dir, ['rev-parse', '--short', 'HEAD']);
}

module.exports = { checkpoint, isRepo };
