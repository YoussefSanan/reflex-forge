'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Point config storage at a throwaway file BEFORE requiring modules.
process.env.FORGE_CONFIG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ent-')), 'config.json');
const entitlement = require('../lib/entitlement');
const config = require('../lib/config');

const NOW = new Date('2026-12-08T00:00:00Z');

test('evaluate: pro and ultra are subscription-entitled', () => {
  for (const planKey of ['pro', 'ultra']) {
    const g = entitlement.evaluate({ planKey, plan: 'X' }, {}, NOW);
    assert.strictEqual(g.entitled, true);
    assert.strictEqual(g.kind, 'subscription');
  }
});

test('evaluate: free gets a trial, then exhausts', () => {
  const cfg = {};
  let g = entitlement.evaluate({ planKey: 'free', plan: 'Reflex' }, cfg, NOW);
  assert.strictEqual(g.entitled, true);
  assert.strictEqual(g.trialLeft, entitlement.TRIAL_LIMIT);
  cfg.forgeTrial = { month: '2026-12', used: entitlement.TRIAL_LIMIT };
  g = entitlement.evaluate({ planKey: 'free', plan: 'Reflex' }, cfg, NOW);
  assert.strictEqual(g.entitled, false);
  assert.strictEqual(g.trialLeft, 0);
  assert.match(g.message, /Prime/);
});

test('evaluate: unknown planKey reads as free', () => {
  const g = entitlement.evaluate({ planKey: 'weird' }, {}, NOW);
  assert.strictEqual(g.planKey, 'free');
  assert.strictEqual(g.kind, 'trial');
});

test('trialUsed: last month does not count', () => {
  const cfg = { forgeTrial: { month: '2026-11', used: 99 } };
  assert.strictEqual(entitlement.trialUsed(cfg, NOW), 0);
});

test('recordActions: accumulates and persists via config', () => {
  const cfg = { apiKey: 'rfx_test' };
  entitlement.recordActions(cfg, 3, NOW);
  entitlement.recordActions(cfg, 2, NOW);
  assert.strictEqual(cfg.forgeTrial.used, 5);
  const reloaded = config.load();
  assert.strictEqual(reloaded.forgeTrial.used, 5);
  assert.strictEqual(reloaded.apiKey, 'rfx_test');
});
