'use strict';
/**
 * Plugin: member-tiers
 * ────────────────────
 * Cross-platform membership tier tracking (issues #26–#30).
 *
 * Twitch subscriptions and YouTube channel memberships are both "paying
 * supporter" states with tiered pricing. This plugin is the SINGLE source
 * of truth for who is currently a supporter and at which tier:
 *
 *   tier 1  — Twitch Tier 1 sub ($4.99) / YouTube basic membership
 *   tier 2  — Twitch Tier 2 sub ($9.99) / YouTube higher tier (if levels)
 *   tier 3  — Twitch Tier 3 sub ($24.99) / YouTube highest tier
 *
 * ── Where tier data comes from ───────────────────────────────────────────────
 *   • Twitch IRC chat messages: tmi.js exposes per-message tags. The
 *     `badges` tag carries "subscriber/1" | "subscriber/2" | "subscriber/3"
 *     for currently-subscribed viewers; founders show "founder/0" instead
 *     (no subscriber badge while founder status is active) and are mapped
 *     to tier 3 — founders are long-tenure paying supporters and get the
 *     full T3 treatment. The channel creator ("broadcaster/1") is tier 3
 *     by definition: every T3 perk is theirs by right.
 *   • Twitch EventSub channel.subscribe / channel.subscription.message:
 *     event.tier is "1000" | "2000" | "3000".
 *   • YouTube chat actions: masterchat parses authorBadges for us; a
 *     member's chat carries Badges.membership = { status, since, thumbnail }.
 *     `status` is the tier NAME YouTube shows ("Member", "Member (6 months)",
 *     or for multi-level channels the level names like "Tier 2"). Only
 *     multi-level channels expose `level` on membership actions. The
 *     channel owner (Badges.isOwner) is tier 3 by definition.
 *
 * ── Persistence ──────────────────────────────────────────────────────────────
 *   src/plugins/member-tiers/member-tiers.json
 *     { "<lowercase username>": { "tier": 1|2|3, "platform": "twitch"|"youtube",
 *                                 "since": <ms epoch>, "source": "chat"|"event" } }
 *   Debounced save. A viewer keeps their tier until a message arrives WITHOUT
 *   the subscriber/member badge (lapse detection) — Twitch subs can silently
 *   expire, and neither platform pushes a "membership ended" event we can
 *   reliably consume (Twitch drops the badge; YouTube shows no member badge).
 *
 * ── Consumers (why this exists) ──────────────────────────────────────────────
 *   • leveling (#26): XP award × {2,3,5} for tier {1,2,3}
 *   • yt-points (#26): passive + watch-time-bonus awards × {2,3,5}
 *   • user-colors (#27): "!color rainbow" gated to tier 3
 *   • dashboard chat (#28): red highlight for tier ≥ 2 messages
 *   • dashboard chat (#29): supers highlighted rainbow
 *   • dashboard + overlay (#30): supporter badge icon next to username
 */

const fs   = require('fs');
const path = require('path');
const log  = require('../../logger');

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * XP / points multiplier per tier (issue #26: "2x for t1, 3x for t2, 5x for
 * t3"). Index 0 = not a member. Exported for tests and for plugins that
 * want to show the boost in help text.
 */
const TIER_MULTIPLIERS = [1, 2, 3, 5];

/** Save debounce — same pattern as leveling / yt-points. */
const SAVE_DEBOUNCE_MS = 2000;

// Resolve against THIS file's directory (same review-W3 fix as leveling):
// launching the bot elsewhere must not fork a second state file.
const TIERS_FILE = path.join(__dirname, 'member-tiers.json');

/**
 * YouTube membership status strings we treat as tier ≥ 2.
 * Masterchat's `membership.status` is the badge tooltip text; most channels
 * have a single level ("Verified" / "Member" / "Member (6 months)"), but
 * channels with multiple membership LEVELS get level-named badges. We match
 * the common shapes conservatively — anything unmatched defaults to tier 1.
 */
const YT_TIER2_STATUS = [
  'tier 2', 'tier ii', 'level 2', 'level ii',
];
const YT_TIER3_STATUS = [
  'tier 3', 'tier iii', 'level 3', 'level iii',
];

// ─── State ────────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} TierEntry
 * @property {1|2|3} tier
 * @property {'twitch'|'youtube'} platform
 * @property {number} since   ms epoch of first observation
 * @property {string} source  'chat' | 'event'
 */
/** @type {Map<string, TierEntry>} lowercase username → tier info */
const _tiers = new Map();

let _saveTimer = null;

// ─── Change notification (issue #37) ─────────────────────────────────────────
// Display surfaces (the sub-wheel overlay) want to refresh the moment the
// tier table changes. recordTier/clearTier fire these listeners; the
// sub-wheel also polls listMembers() as a self-healing safety net.

/** @type {Array<() => void>} */
const _membersChangedListeners = [];

/** Subscribe to tier-table changes: fn() (no args — pull listMembers()). */
function onMembersChanged(fn) {
  if (typeof fn === 'function') _membersChangedListeners.push(fn);
}

/** Run every listener; listener errors are logged, never fatal. */
function _fireMembersChanged() {
  for (const fn of _membersChangedListeners) {
    try { fn(); }
    catch (err) { log.error('[member-tiers] members-changed listener failed:', err.message); }
  }
}

// ─── Persistence ──────────────────────────────────────────────────────────────

/** Persist tier table to disk (debounced — batches rapid changes). */
function _scheduleSave() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    try {
      fs.writeFileSync(TIERS_FILE, JSON.stringify(Object.fromEntries(_tiers), null, 2));
    } catch (err) {
      log.error('[member-tiers] Failed to save tiers:', err.message);
    }
  }, SAVE_DEBOUNCE_MS);
}

/** Load tier table from disk on startup. */
function _loadTiers() {
  if (!fs.existsSync(TIERS_FILE)) return;
  try {
    const data = JSON.parse(fs.readFileSync(TIERS_FILE, 'utf8'));
    let count = 0;
    for (const [username, entry] of Object.entries(data)) {
      const tier = Number(entry?.tier);
      if (tier >= 1 && tier <= 3) {
        _tiers.set(username.toLowerCase(), {
          tier,
          platform: entry.platform === 'youtube' ? 'youtube' : 'twitch',
          since:   Number(entry.since) || Date.now(),
          source:  entry.source === 'event' ? 'event' : 'chat',
        });
        count++;
      }
    }
    log.info(`[member-tiers] Loaded ${count} member tier(s) from ${TIERS_FILE}`);
  } catch (err) {
    log.warn('[member-tiers] Could not read tiers file:', err.message);
  }
}

// ─── Tier extraction ──────────────────────────────────────────────────────────

/**
 * Subscriber tier from a Twitch IRC `badges` tag value like
 * "broadcaster/1,subscriber/3,vip/0" (tmi.js also exposes an object form
 * { subscriber: '3' } — both accepted). Founders show "founder/0" INSTEAD of
 * a subscriber badge while their founder status is active, so founder maps
 * to tier 3: founders are long-tenure paying supporters and get the full
 * T3 treatment (5× XP/points boost, rainbow unlock, gold badge). Returns 0
 * when not subscribed.
 * @param {string|Object} badgesTag raw badges tag ("" / {} if none)
 * @returns {0|1|2|3}
 */
function tierFromTwitchBadges(badgesTag) {
  if (!badgesTag) return 0;
  // Normalise: object form ({subscriber: '3', founder: '0'}) → "key/ver" pairs.
  let parts;
  if (typeof badgesTag === 'object') {
    parts = Object.entries(badgesTag).map(([name, ver]) => `${name}/${ver}`);
  } else {
    parts = String(badgesTag).split(',');
  }
  let subscriberTier = 0;
  for (const part of parts) {
    const [name, ver] = part.split('/');
    if (name === 'founder') return 3; // founder outranks whatever sub badge rides along
    if (name === 'subscriber') {
      const v = parseInt(ver, 10);
      subscriberTier = (v === 2 || v === 3) ? v : 1;
    }
  }
  return subscriberTier;
}

/**
 * Subscriber tier from an EventSub tier field ("1000"|"2000"|"3000").
 * @returns {0|1|2|3}
 */
function tierFromEventsubTier(tier) {
  const n = parseInt(String(tier ?? ''), 10);
  if (n === 2000) return 2;
  if (n === 3000) return 3;
  if (n === 1000) return 1;
  return 0;
}

/**
 * Membership tier from masterchat's parsed membership status text.
 * Single-level channels ("Member", "Verified") → tier 1; explicit level
 * names → matched tier; anything else → 0 (no badge = not a member).
 * @param {string|undefined} status membership.status from Badges
 * @returns {0|1|2|3}
 */
function tierFromYtStatus(status) {
  if (!status) return 0;
  const s = String(status).toLowerCase().trim();
  if (!s) return 0;
  if (YT_TIER3_STATUS.some(t => s.includes(t))) return 3;
  if (YT_TIER2_STATUS.some(t => s.includes(t))) return 2;
  return 1; // "Member", "Member (6 months)", "Verified", custom level names
}

// ─── Tier table API ───────────────────────────────────────────────────────────

/**
 * Record / refresh a viewer's tier. Called from processMessage (chat badge)
 * and from EventSub subscribe events. Recording never DOWNGRADES within a
 * message stream — wait, it must: an expired sub drops the badge entirely
 * (0), which we handle at the call site. This function only records
 * positive observations.
 */
function recordTier(username, tier, platform, source = 'chat') {
  const key = String(username ?? '').toLowerCase().trim();
  const t   = Number(tier);
  if (!key || !(t >= 1 && t <= 3)) return false;
  const prev = _tiers.get(key);
  _tiers.set(key, {
    tier:     t,
    platform: platform === 'youtube' ? 'youtube' : 'twitch',
    since:    prev?.since ?? Date.now(),
    source,
  });
  if (!prev || prev.tier !== t || prev.platform !== platform) {
    log.info(`[member-tiers] ${key} → tier ${t} (${platform}, ${source})`);
    _fireMembersChanged();
  }
  _scheduleSave();
  return true;
}

/**
 * Remove a viewer's tier (subscription lapsed — badge gone from their
 * messages, or an explicit admin clear). Also the path for YouTube lapse
 * detection.
 */
function clearTier(username) {
  const key = String(username ?? '').toLowerCase().trim();
  if (!_tiers.has(key)) return false;
  _tiers.delete(key);
  _scheduleSave();
  log.info(`[member-tiers] ${key} — membership no longer observed, cleared`);
  _fireMembersChanged();
  return true;
}

/**
 * A viewer's tier (0 = not a member / unknown). The username is the only
 * key — tiers are shared across platforms (same person on Twitch + YT).
 * @param {string} username
 * @returns {0|1|2|3}
 */
function getTier(username) {
  return _tiers.get(String(username ?? '').toLowerCase().trim())?.tier ?? 0;
}

/**
 * Every current member/sub, for listing surfaces (issue #37 sub wheel).
 * Records keep their stored casing (keys are lowercased usernames) and are
 * sorted by tier (desc), then by name for a stable render order.
 * @returns {Array<{ username: string, tier: 1|2|3, platform: 'twitch'|'youtube', since: number, source: string }>}
 */
function listMembers() {
  return [..._tiers.entries()]
    .map(([username, entry]) => ({
      username,
      tier:     entry.tier,
      platform: entry.platform,
      since:    entry.since,
      source:   entry.source,
    }))
    .sort((a, b) => b.tier - a.tier || a.username.localeCompare(b.username));
}

/**
 * Points/XP multiplier for a viewer (issue #26). 1 for non-members,
 * TIER_MULTIPLIERS[tier] otherwise.
 */
function multiplierFor(username) {
  return TIER_MULTIPLIERS[getTier(username)] ?? 1;
}

// ─── Message stamping ─────────────────────────────────────────────────────────

/**
 * Stamp `memberTier` (and badges for #30) onto every chat message.
 * Chat messages carrying the platform's author badges are the LIVE truth:
 *   • subscriber badge present  → record the tier
 *   • badge absent on a platform we've seen them on before with a badge →
 *     their sub lapsed → clear (Twitch subs silently expire; YouTube member
 *     badges likewise disappear when membership ends).
 *
 * Non-chat pushes (subscribe/raid/like events have no message text) pass
 * through untouched.
 */
async function processMessage(msg) {
  // YouTube paid events (issue #29): super chat / super sticker arrive via
  // the queue as type-stamped messages. Mark them `paid: true` so the
  // dashboard chat column + OBS overlay render the rainbow treatment, and
  // fall through — leveling grants donation XP downstream of us.
  // Gifts (issue #63) get the same treatment — money moved for them too.
  if (msg?.type === 'superchat' || msg?.type === 'supersticker' || msg?.type === 'gift') {
    return { message: { ...msg, paid: true } };
  }

  if (msg?.type && msg.type !== 'chat') return { message: msg };
  if (!msg || typeof msg.message !== 'string' || !msg.message) return { message: msg };

  const username = (msg.username ?? msg.author ?? 'unknown').toLowerCase();
  const platform = msg.platform === 'youtube' ? 'youtube' : 'twitch';

  // Twitch: badges arrive as a raw string tag. YouTube: masterchat exposes
  // the parsed Badges fields (isModerator / isVerified / isOwner / membership).
  let tier     = 0;
  let isMod    = false;
  let isVerified = false;
  let isFounder  = false;
  let isBroadcaster = false;

  if (platform === 'twitch') {
    const badgesRaw = typeof msg.twitchBadges === 'object' && msg.twitchBadges !== null
      ? Object.entries(msg.twitchBadges).map(([n, v]) => `${n}/${v}`).join(',')
      : String(msg.twitchBadges ?? '');
    tier = tierFromTwitchBadges(msg.twitchBadges);
    // founder/subscriber both live in the badges tag; moderator too
    isBroadcaster = /(?:^|,)broadcaster\/\d/.test(badgesRaw);
    isFounder = /(?:^|,)founder\/\d/.test(badgesRaw);
    isMod = /(?:^|,)(?:moderator|broadcaster)\/\d/.test(badgesRaw);
    isVerified = /(?:^|,)partner\/\d/.test(badgesRaw);
  } else {
    tier = tierFromYtStatus(msg.ytMembershipStatus);
    isBroadcaster = !!msg.ytIsOwner;
    isMod = !!msg.ytIsModerator || !!msg.ytIsOwner;
    isVerified = !!msg.ytIsVerified;
  }
  // The creator IS the channel: tier 3 (the max) regardless of badges —
  // they don't subscribe to themselves, but every T3 perk (5× boost,
  // rainbow unlock, gold tier styling) is theirs by right. The render
  // surfaces swap the supporter icon for the broadcaster icon via the
  // memberIsBroadcaster flag.
  if (isBroadcaster) tier = 3;

  if (tier > 0) {
    recordTier(username, tier, platform);
  } else if (_tiers.has(username) && _tiers.get(username)?.platform === platform) {
    // They used to be a member on THIS platform and today's message carries
    // no member badge → lapse. (Cross-platform confusion is avoided: a
    // Twitch sub chatting on YouTube doesn't clear their Twitch tier.)
    clearTier(username);
  }

  return {
    message: {
      ...msg,
      memberTier: tier || undefined,
      // Badge flags (issue #30) — flattened scalars survive the queue's JSON
      // round-trip to the dashboard / overlay render surfaces. memberIsFounder
      // swaps the sub star for the founder crown; memberIsBroadcaster swaps
      // it for the broadcaster icon.
      memberIsMod:      isMod || undefined,
      memberIsVerified: isVerified || undefined,
      memberIsFounder:  isFounder || undefined,
      memberIsBroadcaster: isBroadcaster || undefined,
    },
  };
}

// ─── Donation / subscribe event hook (EventSub) ───────────────────────────────

/**
 * Consume donation events for tier recording: Twitch channel.subscribe /
 * channel.subscription.message carry the tier directly. YouTube membership
 * actions (new member / milestone) arrive as type:'subscribe' pushes from
 * youtube.js — single-level channels, so tier 1 unless the action carried
 * a level name (mapped in youtube.js before it reaches the queue).
 */
function onDonation(donation) {
  if (!donation) return;
  if (donation.platform === 'twitch' && (donation.type === 'sub' || donation.type === 'resub' || donation.type === 'subgift')) {
    const tier = tierFromEventsubTier(donation.tier);
    if (tier > 0 && donation.username) {
      // subgift: the GIFTER bought the sub — record their tier (they paid).
      recordTier(donation.username, tier, 'twitch', 'event');
    }
    // Recipients of gifts: tier 1 (they aren't paying, but they ARE
    // subscribed — XP boost applies as they hold an active sub).
    if (donation.type === 'subgift' && donation.recipient) {
      recordTier(donation.recipient, tier, 'twitch', 'event');
    }
  }
  if (donation.platform === 'youtube' && donation.type === 'subscribe' && donation.username) {
    // YouTube membership actions — the level NAME (multi-level channels)
    // arrives as `memberTier`; map it to a numeric tier via the status→tier
    // matcher, defaulting to 1 (single-level channel).
    const levelName = donation.memberTier ?? donation.level ?? null;
    const tier = levelName ? tierFromYtStatus(levelName) : 1;
    recordTier(donation.username, tier || 1, 'youtube', 'event');
  }
}

// ─── Plugin lifecycle ─────────────────────────────────────────────────────────

function init(context) {
  _loadTiers();

  // ── YouTube rename migration (issue #35) ──────────────────────────────────
  // Re-key a member's tier row when they rename their channel so the tier
  // follows the person. Both rows → the higher tier wins (same person, same
  // channel; the lower row is stale history).
  try {
    const ytIdentity = require('../yt-identity');
    ytIdentity.onRename((oldLower, newLower) => {
      const oldRow = _tiers.get(oldLower);
      const newRow = _tiers.get(newLower);
      if (!oldRow) return;
      if (newRow) {
        _tiers.set(newLower, (oldRow.tier ?? 0) >= (newRow.tier ?? 0) ? oldRow : newRow);
      } else {
        _tiers.set(newLower, oldRow);
      }
      _tiers.delete(oldLower);
      _scheduleSave();
      _fireMembersChanged();
      log.info(`[member-tiers] Tier row migrated on rename: ${oldLower} → ${newLower}`);
    });
  } catch { /* yt-identity unavailable — renames start fresh rows */ }

  // Twitch EventSub subscribe/resub/subgift events carry the exact tier —
  // subscribe to the donation stream like gacha/leveling do (queue.onDonation
  // is a plain pub-sub, every handler sees every donation).
  const q = context?.queue ?? require('../../queue');
  if (q?.onDonation) {
    q.onDonation(onDonation, 'member-tiers');
  }
}

module.exports = {
  id: 'member-tiers',

  init,
  processMessage,
  onDonation,

  // Public API for other plugins / surfaces
  getTier,
  listMembers,
  onMembersChanged,
  recordTier,
  clearTier,
  multiplierFor,
  tierFromTwitchBadges,
  tierFromEventsubTier,
  tierFromYtStatus,
  TIER_MULTIPLIERS,
};
