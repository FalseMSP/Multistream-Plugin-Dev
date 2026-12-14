'use strict';

/**
 * Observed Twitch "Gacha Pull" Power-up price (issue #40 follow-up).
 * ─────────────────────────────────────────────────────────────────────────────
 * The super-chat gacha threshold is not hardcoded anymore: it mirrors what
 * the "Gacha Pull" Power-up actually costs on Twitch. Every real redemption
 * arrives through channel.custom_power_up_redemption.add with
 * event.custom_power_up.bits (twitch.js pushes it as redeem.cost with
 * source 'power_up'), and gacha-powerup-pull records it here — divided by
 * the pull count for counted variants ("Gacha Pull (x16)" at 1600 bits is
 * 100 bits per pull).
 *
 * Bits pay the streamer $0.01 each, so:
 *   thresholdUsd() = observed per-pull bits × $0.01
 *
 * Until Twitch reports a price (fresh install, Power-up never redeemed),
 * the documented 160-bit price applies → $1.60, exactly the value issue
 * #40 asked for. The most recent observation wins: if the streamer
 * reprices the Power-up, the next redemption updates the threshold.
 *
 * The last observation persists to powerup-price.json (next to this file)
 * so a restart keeps the learned price instead of falling back.
 */

const fs   = require('fs');
const path = require('path');
const log  = require('../../logger');

/** Documented "Gacha Pull" Power-up price (bits) — used before Twitch reports one. */
const DEFAULT_BITS = 160;

/** Streamer payout per bit (USD). */
const BIT_PAYOUT_USD = 0.01;

const PRICE_FILE = path.join(__dirname, 'powerup-price.json');

/** @type {number|null} last observed per-pull bits price */
let _observed = null;

// Load the persisted observation at module load. Corrupt/absent file →
// stay unobserved (default applies); never throw over a price file.
try {
  if (fs.existsSync(PRICE_FILE)) {
    const j = JSON.parse(fs.readFileSync(PRICE_FILE, 'utf8'));
    if (Number.isFinite(j?.bits) && j.bits > 0) _observed = j.bits;
  }
} catch (err) {
  log.warn('[powerup-price] Could not read powerup-price.json:', err.message);
}

/**
 * Record a "Gacha Pull" Power-up redemption's price.
 *
 * @param {number} bitsTotal  bits charged for the redemption (redeem.cost)
 * @param {number} count      pulls the redemption grants (1, or the xN value)
 * @returns {number|null}     the per-pull bits price now in effect
 */
function recordPullPrice(bitsTotal, count = 1) {
  const n = Number(bitsTotal);
  const c = Math.max(1, Number(count) || 1);
  const per = Number.isFinite(n) && n > 0 ? n / c : 0;
  if (per <= 0) return _observed;

  // Only touch the file when the price actually changed — redeems are
  // frequent, writes shouldn't be.
  if (_observed !== per) {
    _observed = per;
    try {
      fs.writeFileSync(PRICE_FILE, JSON.stringify({ bits: per, updatedAt: Date.now() }, null, 2));
    } catch (err) {
      log.warn('[powerup-price] Could not persist powerup-price.json:', err.message);
    }
    log.info(`[powerup-price] "Gacha Pull" Power-up price: ${per} bits/pull → $${thresholdUsd()} super-chat threshold`);
  }
  return _observed;
}

/** Per-pull bits price in effect (observed, else the 160-bit default). */
function getGachaPullBits() {
  return _observed ?? DEFAULT_BITS;
}

/** True once Twitch has reported a real redemption price. */
function isObserved() {
  return _observed !== null;
}

/** Super-chat threshold in USD: per-pull bits × $0.01, rounded to cents. */
function thresholdUsd() {
  return Math.round(getGachaPullBits() * BIT_PAYOUT_USD * 100) / 100;
}

/** Test hook: forget the observation + delete the persisted file. */
function _resetForTests() {
  _observed = null;
  try { fs.rmSync(PRICE_FILE, { force: true }); } catch {}
}

module.exports = {
  DEFAULT_BITS,
  BIT_PAYOUT_USD,
  recordPullPrice,
  getGachaPullBits,
  isObserved,
  thresholdUsd,
  _resetForTests,
};
