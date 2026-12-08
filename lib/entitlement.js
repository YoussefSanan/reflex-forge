'use strict';
/**
 * entitlement.js — the Reflex Code monthly-subscription gate.
 *
 * Reflex Code is a PAID Reflex product, sold as part of the monthly
 * Reflex plans (payments run on Reflex Pay / Paymob — dark
 * until the owner activates them; nothing here talks to any
 * payment provider):
 *
 *   Reflex        (free)   -> trial: TRIAL_LIMIT Reflex Code actions
 *                             per month, counted locally.
 *   Reflex Prime  (pro)    -> included with the subscription.
 *   Reflex Apex   (ultra)  -> included with the subscription.
 *
 * For subscribed plans the usage itself is metered by the
 * EXISTING server-side unit economy: every Reflex Code model call is
 * one /api/v1/chat call, charged by the server exactly like
 * any API call (and refused with 402 when the balance and the
 * daily allowance are exhausted). Reflex Code only reads the plan
 * from GET /api/v1/me and surfaces the balance.
 *
 * Honest limit: the FREE-trial counter is client-side (it lives
 * in the local config file), so a determined user could reset
 * it by editing that file. The economic backstop is real,
 * though: trial or not, every call is still charged server-side
 * against the account's units/allowance. A server-enforced
 * Reflex Code entitlement counter is the documented follow-up.
 */
const config = require('./config');

const PLANS = {
  free: { key: 'free', name: 'Reflex', priceEgp: 0 },
  pro: { key: 'pro', name: 'Reflex Prime', priceEgp: 49 },
  ultra: { key: 'ultra', name: 'Reflex Apex', priceEgp: 149 },
};
const RANK = { free: 0, pro: 1, ultra: 2 };

const TRIAL_LIMIT = (() => {
  const n = parseInt(process.env.FORGE_TRIAL_ACTIONS || '', 10);
  return Number.isFinite(n) && n > 0 ? n : 20;
})();

function monthKey(d = new Date()) {
  return d.toISOString().slice(0, 7); // YYYY-MM
}

/** Trial usage for the current month, from a config object. */
function trialUsed(cfg, now = new Date()) {
  const t = cfg && cfg.forgeTrial;
  if (!t || t.month !== monthKey(now)) return 0;
  return Number.isFinite(t.used) ? t.used : 0;
}

/**
 * Check entitlement. `me` is the GET /api/v1/me payload.
 * -> { entitled, kind: 'subscription'|'trial', planKey, planName,
 *     trialLeft (free only), message }
 */
function evaluate(me, cfg, now = new Date()) {
  const planKey = me && PLANS[me.planKey] ? me.planKey : 'free';
  const planName = (me && me.plan) || PLANS[planKey].name;
  if (planKey === 'pro' || planKey === 'ultra') {
    return { entitled: true, kind: 'subscription', planKey, planName, trialLeft: null };
  }
  const used = trialUsed(cfg, now);
  const left = Math.max(0, TRIAL_LIMIT - used);
  return {
    entitled: left > 0,
    kind: 'trial',
    planKey,
    planName,
    trialLeft: left,
    message: left > 0
      ? 'Free-plan trial: ' + left + ' Reflex Code action' + (left === 1 ? '' : 's') + ' left this month.'
      : 'Free-plan Reflex Code trial exhausted for this month. Reflex Code is included with Reflex Prime (٤٩ ج/شهر) and Reflex Apex (١٤٩ ج/شهر) — upgrade in Reflex to keep going.',
  };
}

/** Record n consumed actions against the free-trial counter. */
function recordActions(cfg, n, now = new Date()) {
  if (!cfg || !n || n <= 0) return cfg;
  const mk = monthKey(now);
  const cur = cfg.forgeTrial && cfg.forgeTrial.month === mk ? cfg.forgeTrial.used || 0 : 0;
  cfg.forgeTrial = { month: mk, used: cur + n };
  config.save(cfg);
  return cfg;
}

module.exports = { PLANS, RANK, TRIAL_LIMIT, monthKey, trialUsed, evaluate, recordActions };
