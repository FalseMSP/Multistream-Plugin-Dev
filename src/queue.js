'use strict';

/**
 * queue.js
 * ────────
 * In-memory event bus that decouples platform modules (Twitch, YouTube)
 * from consumers (Discord, overlay, plugins).
 *
 * Three event types:
 *  • message  — a chat message from any platform
 *  • redeem   — a Twitch channel point redemption
 *  • donation — bits, subs, resubscriptions, gifted subs
 *
 * Usage (producer):
 *   queue.pushMessage({ platform, username, message });
 *   queue.pushRedeem({ username, title, cost, input, timestamp });
 *   queue.pushDonation({ platform, type, username, ... });
 *
 * Usage (consumer — called once at startup):
 *   queue.onMessage(msg     => discord.sendChat(msg));
 *   queue.onRedeem(redeem   => discord.sendRedeem(redeem));
 *   queue.onDonation(don    => discord.sendDonation(don));
 */

const log = require('./logger');
// Dependency-free (fs/path/logger only — no cycle back into the queue).
const bannedUsers = require('./banned-users');
// Lazy-required to avoid circular dependency (plugins → queue → plugins).
// Safe because pushMessage is only called after all modules have loaded.
let _runPipeline = null;
function _getPipeline() {
  if (!_runPipeline) _runPipeline = require('./plugins').runPipeline;
  return _runPipeline;
}

// ── Internal handler registries ───────────────────────────────────────────

/** @type {Array<(msg: object) => void>} */
const _messageHandlers  = [];

/** @type {Array<(del: { platform: string, username: string, messageId: string }) => void>} */
const _messageDeleteHandlers = [];

/** @type {Array<(redeem: object) => void>} */
const _redeemHandlers   = [];

/** @type {Array<(donation: object) => void>} */
const _donationHandlers = [];

// ── Registration (consumer API) ───────────────────────────────────────────

/**
 * Register a handler for author self-deletes (issue #24).
 * @param {(del: { platform: string, username: string, messageId: string }) => void} fn
 */
function onMessageDelete(fn) {
  if (typeof fn !== 'function') throw new TypeError('queue.onMessageDelete: handler must be a function');
  _messageDeleteHandlers.push(fn);
}

/**
 * Register a handler to be called for every chat message.
 * @param {(msg: { platform: string, username: string, message: string }) => void} fn
 */
function onMessage(fn, owner) {
  if (typeof fn !== 'function') throw new TypeError('queue.onMessage: handler must be a function');
  _messageHandlers.push({ fn, owner: owner ?? null }); // issue #39: owner tag for the plugin map
}

/**
 * Register a handler to be called for every channel point redemption.
 * @param {(redeem: { username: string, title: string, cost: number, input: string|null, timestamp: Date }) => void} fn
 */
function onRedeem(fn, owner) {
  if (typeof fn !== 'function') throw new TypeError('queue.onRedeem: handler must be a function');
  _redeemHandlers.push({ fn, owner: owner ?? null }); // issue #39: owner tag for the plugin map
}

/**
 * Register a handler to be called for every donation/sub/cheer event.
 * @param {(donation: object) => void} fn
 */
function onDonation(fn, owner) {
  if (typeof fn !== 'function') throw new TypeError('queue.onDonation: handler must be a function');
  _donationHandlers.push({ fn, owner: owner ?? null }); // issue #39: owner tag for the plugin map
}

// ── Dispatch helpers ──────────────────────────────────────────────────────

function _dispatch(handlers, payload, label) {
  for (const entry of handlers) {
    const fn = typeof entry === 'function' ? entry : entry.fn; // issue #39: {fn, owner} records
    try {
      const result = fn(payload);
      if (result && typeof result.catch === 'function') {
        result.catch(err => {
          log.error(`[queue] ${label} handler error:`, err?.message ?? err);
          log.error(`[queue] ${label} handler stack:`, err?.stack ?? 'no stack');
        });
      }
    } catch (err) {
      log.error(`[queue] ${label} handler threw:`, err?.message ?? err);
      log.error(`[queue] ${label} handler stack:`, err?.stack ?? 'no stack');
    }
  }
}

// ── Push (producer API) ───────────────────────────────────────────────────

/**
 * Push a chat message from a platform into the queue.
 * Runs the message through the plugin pipeline first — suppressed messages
 * are dropped here and never reach any consumer (Discord, overlay, etc.).
 * YouTube paid events ride this same lane as type-stamped messages
 * (type 'superchat' | 'supersticker' | 'gift' — see youtube.js _ytPaidEvent)
 * alongside ordinary chat (type 'chat').
 * @param {{ platform: 'twitch'|'youtube', username: string, message: string }} msg
 */
async function pushMessage(msg) {
  log.debug(`[queue] message | ${msg.platform} | ${msg.username}: ${msg.message}`);

  // Chat-activity auto-unban (banned-users registry): a message from a
  // still-marked viewer that arrives well after the ban is proof the
  // platform-side ban is gone (or the mark was a bad guess) — lift it
  // BEFORE the pipeline and dispatch so this very message flows normally
  // everywhere. noteChat is a no-op unless the name is marked; guarded so
  // a registry failure can never break message flow.
  try {
    bannedUsers.noteChat(msg.username, msg.platform);
  } catch (err) {
    log.error('[queue] auto-unban check failed:', err?.message ?? err);
  }

  const { finalMsg, sideEffects } = await _getPipeline()(msg);

  if (finalMsg === null) {
    log.debug(`[queue] message suppressed | ${msg.platform} | ${msg.username}`);
    // Suppressed messages can still have side effects (e.g. first-time-chatter's
    // own Discord embed) — run them, but there's nothing to wait on afterwards.
    for (const fn of sideEffects) {
      Promise.resolve().then(fn).catch(err => log.error('[queue] sideEffect error:', err?.message ?? err));
    }
    return;
  }

  // Dispatch to consumers (Discord, overlay, dashboard) immediately.
  // Side effects (Discord webhook sends, rate-limited to 2/sec, etc.) used to
  // be awaited here BEFORE dispatch, which meant every chat message's arrival
  // on the dashboard/overlay was delayed by however long those side effects
  // took. They no longer block delivery — they run concurrently in the
  // background instead.
  _dispatch(_messageHandlers, finalMsg, 'message');

  for (const fn of sideEffects) {
    Promise.resolve().then(fn).catch(err => log.error('[queue] sideEffect error:', err?.message ?? err));
  }
}

/**
 * Push an author self-delete event into the queue (issue #24): the one
 * message is struck downstream; messageId is the platform chat item id.
 * @param {{ platform: string, username: string, messageId: string }} del
 */
function pushMessageDelete(del) {
  if (!del?.messageId) return;
  log.debug(`[queue] delete | ${del.platform} | ${del.username}: ${del.messageId}`);
  _dispatch(_messageDeleteHandlers, del, 'delete');
}

/**
 * Push a channel point redemption into the queue.
 * @param {{ username: string, title: string, cost: number, input: string|null, timestamp: Date }} redeem
 */
function pushRedeem(redeem) {
  log.debug(`[queue] redeem  | ${redeem.username} → "${redeem.title}" (${redeem.cost} pts)`);
  _dispatch(_redeemHandlers, redeem, 'redeem');
}

/**
 * Push a donation/sub/cheer event into the queue.
 *
 * Common shape:
 *   { platform, type, username, amount?, message?, tier?, months?, streak?,
 *     quantity?, recipient?, cumulative?, timestamp }
 *
 * type values: 'bits' | 'sub' | 'resub' | 'subgift'
 */
function pushDonation(donation) {
  log.debug(`[queue] donation| ${donation.platform} | ${donation.type} | ${donation.username}`);
  _dispatch(_donationHandlers, donation, 'donation');
}

// ── Reward title normalisation ─────────────────────────────────────────────
//
// Several plugins (gacha, gacha-at-home, sfx, event-feed, 0yt-points) each
// reimplemented this same regex to strip the "[YT]" suffix that 0yt-points
// appends when mirroring YouTube redeems into the redeem pipeline.
// Centralising it here means a future change to the suffix format only
// needs to happen in one place.
//
// Usage:
//   const canonical = queue.normaliseRedeemTitle(rawTitle);
//   // → 'gacha pull' for 'Gacha Pull [YT]', 'GACHA PULL', '  gacha pull  ', etc.

/**
 * Normalise a redeem title for case-insensitive matching.
 * Strips trailing "[YT]" suffix, trims whitespace, and lowercases.
 * @param {string} raw
 * @returns {string}
 */
function normaliseRedeemTitle(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/\s*\[YT\]\s*$/i, '')
    .trim()
    .toLowerCase();
}

// ── YouTube paid-event amount formatting ────────────────────────────────────
// masterchat parses Super Chat / Super Sticker purchaseAmountText into
// { amount: 5.0, currency: 'USD' } (its SYMBOL_TO_TLS_MAP turns '$'/'US$' into
// ISO codes). Consumed by stream-events and event-feed to render "$5.00"-style
// labels. JPY/KRW have no minor unit — render them without decimals.
const YT_CURRENCY_SYMBOLS = { USD: '$', EUR: '€', GBP: '£', JPY: '¥', KRW: '₩', ILS: '₪', PHP: '₱' };

/**
 * Format a YouTube paid-event amount for display.
 * @param {number|string|null} amount   Parsed amount (5 or 2.5)
 * @param {string|null}        currency ISO code from masterchat ('USD')
 * @returns {string|null} '$5.00' / '€2.50' / 'JPY 1000' — null when unknown
 */
function formatYtAmount(amount, currency) {
  if (amount == null || amount === '') return null;
  const n   = Number(amount);
  const sym = YT_CURRENCY_SYMBOLS[currency] ?? (currency ? `${currency} ` : '');
  const body = Number.isFinite(n)
    ? (currency === 'JPY' || currency === 'KRW' ? Math.round(n).toString() : n.toFixed(2))
    : String(amount);
  return sym + body;
}

// ── Module exports ────────────────────────────────────────────────────────

module.exports = {
  // Consumer registration
  onMessage,
  onMessageDelete,
  onRedeem,
  onDonation,

  // Producer push
  pushMessage,
  pushMessageDelete,
  pushRedeem,
  pushDonation,

  // Helpers
  normaliseRedeemTitle,
  formatYtAmount,

  // Introspection (issue #39 plugin map): every registered consumer with
  // its owner tag, so the graph can show real wiring. Returns copies.
  listHandlers() {
    return {
      message:   _messageHandlers.map(h => ({ owner: h.owner ?? null })),
      redeem:    _redeemHandlers.map(h => ({ owner: h.owner ?? null })),
      donation:  _donationHandlers.map(h => ({ owner: h.owner ?? null })),
    };
  },
};