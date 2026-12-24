'use strict';
/**
 * Plugin: leveling
 * ────────────────
 * Cross-platform viewer levels (Twitch + YouTube), driven by watching,
 * chatting and donating.
 *
 * ── How viewers earn XP ───────────────────────────────────────────────────────
 *   • +1 XP per WATCH minute while the stream is live. "Watching" is
 *     chat-presence based: every 60 s tick, each viewer who sent a message
 *     within the last ACTIVITY_WINDOW_MS (10 min) earns the minute's XP.
 *     Neither Twitch IRC nor the YouTube poller expose true lurker presence,
 *     so recent activity is the signal. ≈60 XP/hour for an active viewer.
 *   • +1 XP per chat message, rate-limited to one award per XP_COOLDOWN_MS
 *     (anti-spam: paste floods don't out-level lurkers). Up to 120 XP/hour.
 *   • Messages that start with "!" never earn XP — command spam shouldn't level.
 *   • DONATIONS, deliberately substantial:
 *       – Twitch bits:        +1 XP per bit   (100 bits ≈ $1 → 100 XP)
 *       – YouTube super chat / super sticker:
 *             +100 XP per currency unit ($5 → 500 XP)
 *     ≈ $13 in donations ≈ one full linear level at any level.
 *
 * ── Level curve ──────────────────────────────────────────────────────────────
 *   Piecewise, tuned so a viewer who watches + actively chats daily reaches
 *   ~level 100 in about a YEAR and progress stays LINEAR after that
 *   (another year ≈ another ~100 levels; donations shave weeks off):
 *     L ≤ 10:   XP_REQ(L) = LEVEL_BASE * (L-1)^2   — fast early ramp, kept
 *               identical to the original quadratic so existing viewers'
 *               early progress is preserved exactly.
 *     L > 10:   XP_REQ(L) = XP_REQ(10) + LINEAR_STEP * (L - 10)
 *   With LEVEL_BASE = 25, RAMP_LEVELS = 10, LINEAR_STEP = 1300:
 *     L10 = 2,025 · L11 = 3,325 · L100 = 119,025.
 *   A reference day (5 h stream watched + ~1 message / 5 min) ≈ 360 XP, so
 *   L100 lands around 330 reference days; every level past 10 forever costs
 *   1300 XP ≈ 3.6 reference days.
 *
 * ── Display (issue #21) ──────────────────────────────────────────────────────
 *   Every message that passes through the pipeline is enriched with `level`
 *   and `levelColor`, which the OBS chat overlay (zchat-overlay) and the
 *   dashboard Live Chat column render as a small badge next to the username.
 *   The badge colour climbs the LEVEL_BADGE_TIERS ladder as the viewer
 *   levels up: gray → light blue (L10) → green (L25) → blue (L50) →
 *   orange (L75) → red at L100+. The OBS overlay's badge can be hidden —
 *   see "Overlay toggle" below; the dashboard column always shows it.
 *
 * ── Member boost (issue #26) ─────────────────────────────────────────────────
 *   Twitch subs and YouTube channel members earn XP faster: the member-tiers
 *   plugin tracks each viewer's tier (1/2/3) and every XP AWARD here —
 *   message XP, watch XP, bits XP, super-chat XP — is multiplied by
 *   {2, 3, 5} for tier {1, 2, 3}. Donation XP is boosted too: a member's
 *   support counts for more on the same level curve, so members pull ahead
 *   without breaking the curve for everyone else.
 *
 * ── Chat commands ────────────────────────────────────────────────────────────
 *   !level       — your current level + XP, XP needed for the next level and
 *                  your leaderboard spot (issue #34)
 *   !level top   — top 5 viewers by level/XP (raw standings)
 *   !lb          — public top-5 XP leaderboard (issue #34). The streamer's
 *                  own rows are excluded (RedLifemc / @RedLifeLive), so the
 *                  board is a viewer competition, not a coronation.
 *
 * ── YouTube renames (issue #35) ──────────────────────────────────────────────
 *   yt-identity calls the registered migrator when a viewer renames their
 *   channel; the XP row re-keys to the new handle so the level follows the
 *   person. If both rows exist, the higher total wins (same person).
 *
 * ── Admin slash commands (Discord + dashboard command panel) ─────────────────
 *   /xp-add    user:<name> amount:<int>  — add XP to a viewer
 *   /xp-set    user:<name> amount:<int>  — set their absolute XP total (≥ 0)
 *   /xp-remove user:<name> amount:<int>  — subtract XP (floors at 0)
 *   /xp-show   user:<name>               — level + XP breakdown
 *   Gated to ModerateMembers like /ban. The dashboard's moderation modal
 *   embeds the same actions per user by dispatching these commands through
 *   POST /dashboard/command.
 *
 * ── Overlay toggle ───────────────────────────────────────────────────────────
 *   Level badges on the OBS chat overlays can be shown/hidden with the
 *   /overlay-levels slash command (owned by the zchat-overlay plugin) or the
 *   CHAT_OVERLAY_SHOW_LEVEL env boot default. The dashboard's own Live Chat
 *   column is unaffected.
 *
 * ── Public API (for other plugins) ───────────────────────────────────────────
 *   const leveling = require('../leveling');
 *   leveling.getXp(username)        → number
 *   leveling.getLevel(username)     → number  (levelForXp(getXp(username)))
 *   leveling.addXp(username, n)     → number  (new XP total)
 *   leveling.setXp(username, total) → number  (absolute set, ≥ 0)
 *   leveling.removeXp(username, n)  → number  (subtract, floors at 0)
 *   leveling.levelForXp(xp)         → number
 *   leveling.xpForLevel(level)      → number  (cumulative XP needed)
 *   leveling.tickWatchXp(nowMs)     → number  (# viewers awarded this tick;
 *                                             exported for tests/manual runs)
 *   leveling.onLevelUp(fn)          — fn(username, newLevel); see note below
 *
 *   onLevelUp fires only for level-ups detected live during this process
 *   (a jump past several levels in one award announces the final level).
 *   Levels restored from disk on startup do NOT re-announce.
 *
 * ── Persistence ──────────────────────────────────────────────────────────────
 *   src/plugins/leveling/levels.json  — { "<lowercase username>": <xp> }
 *   Debounced save (same pattern as yt-points); gitignored as runtime state.
 */

const fs   = require('fs');
const path = require('path');
const log  = require('../../logger');
const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const commandsList = require('../commands-list');
const queue        = require('../../queue');
const streamInfo   = require('../../stream-info');
// Member tier multipliers (issue #26) — lazy require inside functions to
// avoid a load-order dependency on the plugin loader (member-tiers is a
// sibling plugin that may load after leveling).
// YouTube identity (issue #35) — same lazy pattern: yt-identity re-keys a
// viewer's XP row when they rename their channel, so a rename never zeroes
// their level. Lazy because the loader order is alphabetical and this
// module may load first.
let memberTiers = null;
let ytIdentity  = null;
function _tierMultiplier(username) {
  try {
    memberTiers ??= require('../member-tiers');
    return memberTiers.multiplierFor(username) || 1;
  } catch { return 1; } // member-tiers unavailable — no boost, chat goes on
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** XP awarded per eligible chat message. */
const XP_PER_MESSAGE = 1;

/** Minimum interval between two XP awards for the same viewer (anti-spam). */
const XP_COOLDOWN_MS = 30 * 1000;

/** XP awarded per watch tick (one minute of watched stream) per active viewer. */
const WATCH_XP_PER_MINUTE = 1;

/** How often watch XP ticks. */
const WATCH_TICK_MS = 60 * 1000;

/** A viewer keeps earning watch XP for this long after their last chat message. */
const ACTIVITY_WINDOW_MS = 10 * 60 * 1000;

/** XP per Twitch bit (100 bits ≈ $1 → 100 XP). */
const XP_PER_BIT = 1;

/**
 * XP per YouTube super-chat currency unit. Parity with bits: $1 ≈ 100 XP.
 * `amount` is assumed to be in MAJOR currency units (5 = $5), whether the
 * emitter passes a number or a string like "US$5.00" — digits are parsed out.
 */
const XP_PER_CURRENCY_UNIT = 100;

/** Level curve: quadratic ramp up to RAMP_LEVELS, then linear forever. */
const LEVEL_BASE = 25;
const RAMP_LEVELS = 10;
const LINEAR_STEP = 1300;

const CMD_LEVEL     = /^!level(?:\s+(top))?\s*$/i;
const CMD_LB        = /^!lb\s*$/i;

// Resolve against THIS file's directory, not the process cwd (same review-W3
// fix as yt-points): launching the bot elsewhere must not fork a second
// empty levels.json.
const LEVELS_FILE = path.join(__dirname, 'levels.json');

// ─── State ────────────────────────────────────────────────────────────────────

/** @type {Map<string, number>} lowercase username → XP total */
const _xp = new Map();

/** @type {Map<string, number>} lowercase username → last XP-award timestamp */
const _xpCooldowns = new Map();

/** @type {Map<string, number>} lowercase username → last chat-message timestamp (watch-presence signal) */
const _lastSeen = new Map();

/** @type {Array<(username: string, newLevel: number) => void>} */
const _levelUpListeners = [];

// ─── Level math ───────────────────────────────────────────────────────────────

/**
 * Cumulative XP required to reach `level`. Level 1 needs 0.
 * Quadratic ramp for the first RAMP_LEVELS levels (fast early progress,
 * identical to the original curve), then linear forever — see the header
 * for the tuning math behind the 1-year ≈ L100 target.
 */
function xpForLevel(level) {
  const l = Math.max(1, Math.floor(level));
  if (l <= RAMP_LEVELS) return LEVEL_BASE * (l - 1) * (l - 1);
  return xpForLevel(RAMP_LEVELS) + LINEAR_STEP * (l - RAMP_LEVELS);
}

/** Level a viewer with `xp` total XP currently sits at (min 1). */
function levelForXp(xp) {
  const x = Math.max(0, Math.floor(xp));
  const rampXp = xpForLevel(RAMP_LEVELS); // 2025 with the default constants
  if (x <= rampXp) {
    return Math.min(Math.floor(Math.sqrt(x / LEVEL_BASE)) + 1, RAMP_LEVELS);
  }
  return RAMP_LEVELS + Math.floor((x - rampXp) / LINEAR_STEP);
}

// ─── Level badge tiers ────────────────────────────────────────────────────────
// The "Lv" badge (dashboard chat + zchat-overlay) upgrades its colour as a
// viewer's level grows: gray for newcomers, warming up through blue/green
// into orange, and red for the L100+ veterans of the 1-year target curve.
// Single source of truth — leveling stamps `msg.levelColor` alongside
// `msg.level` and every render surface consumes that field. The previous
// flat gold (#ffd166) stays as the render-side fallback for messages that
// somehow skip this plugin.
const LEVEL_BADGE_TIERS = [
  { min: 1,   name: 'gray',       color: '#9e9e9e' }, // newcomers
  { min: 10,  name: 'light blue', color: '#7ec8ff' },
  { min: 25,  name: 'green',      color: '#58d68d' },
  { min: 50,  name: 'blue',       color: '#4d8dff' },
  { min: 75,  name: 'orange',     color: '#ff9f43' },
  { min: 100, name: 'red',        color: '#ff5555' }, // L100+ veterans
];

/**
 * Badge colour for a level — the last tier whose `min` the level has reached.
 * Exported so tests can walk the boundaries and future surfaces (leaderboards,
 * channel-point icons) can share the palette.
 * @param {number} level
 * @returns {string} hex colour
 */
function levelBadgeColor(level) {
  const l = Math.max(1, Math.floor(Number(level) || 1));
  let color = LEVEL_BADGE_TIERS[0].color;
  for (const tier of LEVEL_BADGE_TIERS) {
    if (l >= tier.min) color = tier.color;
  }
  return color;
}

// ─── Persistence ──────────────────────────────────────────────────────────────

let _saveTimer = null;

/** Persist XP totals to disk (debounced — batches rapid changes). */
function _scheduleSave() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    try {
      fs.writeFileSync(LEVELS_FILE, JSON.stringify(Object.fromEntries(_xp), null, 2));
    } catch (err) {
      log.error('[leveling] Failed to save levels:', err.message);
    }
  }, 2000); // write at most once every 2 s
}

/** Load XP totals from disk on startup. */
function _loadLevels() {
  if (!fs.existsSync(LEVELS_FILE)) return;
  try {
    const data = JSON.parse(fs.readFileSync(LEVELS_FILE, 'utf8'));
    for (const [username, xp] of Object.entries(data)) {
      if (typeof xp === 'number' && xp >= 0) _xp.set(username.toLowerCase(), Math.floor(xp));
    }
    log.info(`[leveling] Loaded ${_xp.size} viewer level(s) from ${LEVELS_FILE}`);
  } catch (err) {
    log.warn('[leveling] Could not read levels file:', err.message);
  }
}

// ─── XP awarding ──────────────────────────────────────────────────────────────

/**
 * Award XP to a viewer, fire onLevelUp listeners if they crossed a level.
 * The level-up check compares the pre-award level against the post-award
 * level inside THIS process, so it is live by construction: levels restored
 * from disk at startup never re-announce, but any award that crosses a
 * boundary does.
 * @param {string} key lowercase username
 * @param {number} amount
 * @returns {number} new XP total
 */
// ─── Linked-account canonicalisation (issue #62) ─────────────────────────────
//
// The account-link plugin registers a resolver here: chat identities that
// belong to the same person (their Twitch name and their YouTube name)
// resolve to ONE canonical username, so XP earned on any platform lands in
// a single pool and every read (getLevel, !level, leaderboard, xp-*) sees
// the same total from any linked name. No resolver registered → identity,
// i.e. exactly the pre-#62 behaviour.
let _canonicalResolver = null;

/** account-link calls this with fn(lowercaseName) → canonical lowercase name. */
function setCanonicalNameResolver(fn) {
  _canonicalResolver = typeof fn === 'function' ? fn : null;
}

function _canon(username) {
  const key = String(username ?? '').toLowerCase();
  if (!key || !_canonicalResolver) return key;
  try {
    return String(_canonicalResolver(key) ?? key).toLowerCase() || key;
  } catch {
    return key; // resolver must never break XP
  }
}

function _awardXp(key, amount) {
  key = _canon(key);
  const current = _xp.get(key) ?? 0;
  const next    = current + amount;
  _xp.set(key, next);
  _scheduleSave();

  const prevLevel = levelForXp(current);
  const newLevel  = levelForXp(next);
  if (newLevel > prevLevel) {
    for (const fn of _levelUpListeners) {
      try { fn(key, newLevel); } catch { /* listener errors must not crash */ }
    }
  }
  return next;
}

// ─── Watch XP (presence tick) ─────────────────────────────────────────────────

/**
 * One watch tick: award WATCH_XP_PER_MINUTE to every viewer whose last chat
 * message is inside the activity window — but only while the stream is
 * actually live. Twitch IRC and the YouTube poller give no lurker presence,
 * so recent chat activity is the "still watching" signal; the 10-minute
 * window lets a viewer accrue watch XP between messages without rewarding
 * someone who popped in once yesterday.
 *
 * Exported so tests (and manual runs) can drive ticks deterministically.
 * @param {number} [nowMs] Override "now" (ms epoch) — used by tests.
 * @returns {number} how many viewers were awarded this tick
 */
function tickWatchXp(nowMs = Date.now()) {
  const snap = streamInfo.getSnapshot?.();
  if (!snap?.isLive) return 0;

  let awarded = 0;
  for (const [key, last] of _lastSeen) {
    if (nowMs - last > ACTIVITY_WINDOW_MS) {
      // Long past the window — they've stopped "watching". Prune so the map
      // doesn't grow forever and re-entry starts fresh on their next message.
      _lastSeen.delete(key);
      continue;
    }
    // Member boost (issue #26): watch XP × {2,3,5} for tier {1,2,3}.
    _awardXp(key, WATCH_XP_PER_MINUTE * _tierMultiplier(key));
    awarded++;
  }
  return awarded;
}

// ─── Donation XP ──────────────────────────────────────────────────────────────

/**
 * XP for a Twitch bits cheer. `amount` is the bit count straight from the
 * EventSub channel.cheer payload (see twitch.js — the sole bits entry point,
 * which also feeds gacha).
 */
function _bitsToXp(amount) {
  const bits = Math.floor(Number(amount) || 0);
  return bits > 0 ? bits * XP_PER_BIT : 0;
}

/**
 * XP for a YouTube super chat / super sticker (same rate — a sticker is
 * Google's "type of Super Chat message that displays an image"). `amount`
 * may arrive as a number (5) or a formatted string ("US$5.00") depending on
 * the emitter — parse the digits and treat them as major currency units
 * (see XP_PER_CURRENCY_UNIT).
 */
function _superchatToXp(amount) {
  if (amount == null) return 0;
  const value = parseFloat(String(amount).replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * XP_PER_CURRENCY_UNIT);
}

/** Grant donation XP and log it. Returns the XP granted (0 if none). */
function _grantDonationXp(platform, type, username, xp) {
  if (xp <= 0 || !username) return 0;
  const key = String(username).toLowerCase();
  // Member boost (issue #26): donation XP × {2,3,5} for tier {1,2,3}.
  const boosted = xp * _tierMultiplier(key);
  _awardXp(key, boosted);
  log.info(`[leveling] ${type} donation XP: ${username} (${platform}) +${boosted} XP → ${_xp.get(key)}`);
  return boosted;
}

// ─── Chat formatting helpers ─────────────────────────────────────────────────

/** 1234 → "1,234" (same style as yt-points). */
function _fmtNum(n) { return Number(n ?? 0).toLocaleString('en-US'); }

const YT_MSG_MAX = 200; // hard YouTube liveChatMessages.insert cap

/** Slice without splitting surrogate pairs (emoji) at the boundary. */
function _safeSlice(str, max) {
  return String(str).slice(0, max).replace(/[\uD800-\uDFFF]$/, '');
}

/**
 * The single choke point for every chat reply: collapse whitespace, trim,
 * hard-cap at YouTube's 200-char limit. Errors are logged here so call sites
 * never need .catch() noise. (Same contract as yt-points._sendLine.)
 */
function _sendLine(send, text) {
  if (typeof send !== 'function') return;
  const line = _safeSlice(String(text).replace(/\s+/g, ' ').trim(), YT_MSG_MAX);
  if (!line) return;
  Promise.resolve()
    .then(() => send(line))
    .catch(e => log.error('[leveling] send error:', e.message));
}

/** "#1 alice (L7)" leaderboard text for !level top / !lb. */
function _leaderboardText(limit = 5) {
  const sorted = _sortedXp()
    .slice(0, limit);
  if (!sorted.length) return 'No levels yet!';
  return sorted.map(([name, xp], i) => `#${i + 1} ${name} (L${levelForXp(xp)})`).join(' | ');
}

/**
 * XP rows, highest first — the single sort every leaderboard/rank uses.
 * @returns {Array<[string, number]>}
 */
function _sortedXp() {
  return [..._xp.entries()].sort((a, b) => b[1] - a[1]);
}

/**
 * Leaderboard rank (1-based) of a viewer by XP, or null when unranked
 * (no XP yet, or every row excluded — see LB_EXCLUDE).
 */
function _rankOf(username) {
  const key   = String(username ?? '').toLowerCase();
  const rows  = _lbRows();
  for (let i = 0; i < rows.length; i++) {
    if (rows[i][0] === key) return i + 1;
  }
  return null;
}

/**
 * Issue #34: the streamer's own accounts never appear in the public
 * leaderboard ("NOT INCLUDING RedLifemc @RedLifeLive"). Matched on the
 * lowercase username; @ in the handle is normalised away.
 */
const LB_EXCLUDE = new Set(['redlifemc', 'redlifelive']);

/** Is this row hidden from the public !lb leaderboard? */
function _lbExcluded(name) {
  return LB_EXCLUDE.has(String(name).replace(/^@/, '').toLowerCase());
}

/** XP rows visible to the public leaderboard (streamer's rows dropped). */
function _lbRows() {
  return _sortedXp().filter(([name]) => !_lbExcluded(name));
}

/** Build a per-message reply fn from the documented chatReply contract. */
function _replyFnFor(msg, chatReply) {
  if (msg.platform === 'youtube') {
    if (msg.videoId && typeof chatReply?.youtubeSession === 'function') {
      return (text) => chatReply.youtubeSession(msg.videoId, text);
    }
    return () => log.warn(`[leveling] No videoId on message — skipping reply. username=${msg.username}`);
  }
  return chatReply?.twitch ?? null;
}

// ─── Plugin lifecycle ─────────────────────────────────────────────────────────

let _chatReply = { twitch: null, youtube: null, youtubeSession: null };

function onChatReady(chatReply) {
  _chatReply = chatReply ?? _chatReply;

  // dynamic — this plugin implements !level/!lb itself; the generic responder in
  // add-commands leaves them alone. No platform restriction: both platforms.
  commandsList.registerCommand('!level', 'Check your chat level + lb spot (or !level top for standings)', { dynamic: true });
  commandsList.registerCommand('!lb', 'Top 5 XP leaderboard (streamer excluded)', { dynamic: true });

  log.info('[leveling] Ready. Chat commands registered.');
}

// ─── processMessage ───────────────────────────────────────────────────────────

/**
 * Enrich every chat message with `level` (rendered next to the username by
 * the overlay + dashboard) and award XP to the sender.
 * Non-chat pushes (subscribe/raid/like events have no `message` text) pass
 * through untouched.
 */
async function processMessage(msg) {
  // ── YouTube paid events: super chat / super sticker / gift (onMessage) ────
  // Emitted by youtube.js (_ytPaidEvent) with a parsed `amount`; the string
  // parse in _superchatToXp stays as a defensive fallback for other emitters.
  // Gifts (issue #63) arrive with the Jewels count already converted to USD
  // (2 Jewels = 1 Ruby = $0.01), so the same XP_PER_CURRENCY_UNIT rate applies.
  // The event feeds render these; we grant the donation XP and pass the
  // message through untouched (no level stamp — this is not chat).
  if (msg?.type === 'superchat' || msg?.type === 'supersticker' || msg?.type === 'gift') {
    _grantDonationXp(msg.platform, msg.type, msg.username, _superchatToXp(msg.amount));
    return { message: msg };
  }

  if (!msg || typeof msg.message !== 'string' || !msg.message) return { message: msg };

  const username = (msg.username ?? msg.author ?? 'unknown').toLowerCase();
  const text     = msg.message.trim();
  const level    = levelForXp(_xp.get(username) ?? 0);

  // Mark presence for the watch-XP tick (only real chat counts — command
  // spam keeps them "present" but never earns message XP directly).
  _lastSeen.set(username, Date.now());

  // ── Commands: answered below (or by another plugin); never earn XP ────────
  if (text.startsWith('!')) {
    const send = _replyFnFor(msg, _chatReply);
    const match = CMD_LEVEL.exec(text);
    const lbMatch = !match && CMD_LB.exec(text);
    if (match || lbMatch) {
      if (match?.[1]?.toLowerCase() === 'top') {
        // !level top keeps the raw standings; !lb (issue #34) is the public
        // leaderboard view — streamer's own rows excluded.
        _sendLine(send, '🏆 Top levels: ' + _leaderboardText(5));
      } else if (lbMatch) {
        const rows = _lbRows().slice(0, 5);
        _sendLine(send, rows.length
          ? '🏆 XP leaderboard: ' + rows.map(([name, xp], i) =>
              `#${i + 1} ${name} (L${levelForXp(xp)})`).join(' | ')
          : 'No levels yet!');
      } else {
        const xp        = _xp.get(username) ?? 0;
        const cur       = levelForXp(xp);
        const nextLevel = cur + 1;
        const needed    = xpForLevel(nextLevel) - xp;
        const rank      = _rankOf(username);          // issue #34: lb spot
        _sendLine(send,
          `⭐ ${msg.username ?? username} is level ${cur} ` +
          `(${_fmtNum(xp)} XP · ${_fmtNum(needed)} to L${nextLevel}` +
          (rank ? ` · #${rank} on lb` : '') + ')');
      }
      return { message: null }; // suppress the command from the main feed
    }
    // Some other command — no XP, but keep any level badge consistent.
    return level > 0
      ? { message: { ...msg, level, levelColor: levelBadgeColor(level) } }
      : { message: msg };
  }

  // ── Passive XP (cooldown-gated) ───────────────────────────────────────────
  // Member boost (issue #26): message XP × {2,3,5} for tier {1,2,3}.
  const now         = Date.now();
  const lastAward   = _xpCooldowns.get(username) ?? 0;
  if (now - lastAward >= XP_COOLDOWN_MS) {
    _xpCooldowns.set(username, now);
    _awardXp(username, XP_PER_MESSAGE * _tierMultiplier(username));
  }

  return { message: { ...msg, level, levelColor: levelBadgeColor(level) } };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Get a viewer's XP total (0 if unseen). Accepts any casing. */
function getXp(username) {
  return _xp.get(_canon(username)) ?? 0;
}

/** Get a viewer's level (min 1, 1 if unseen). Accepts any casing. */
function getLevel(username) {
  return levelForXp(getXp(username));
}

/**
 * Award XP directly (mod action / other plugins). Fires onLevelUp if a level
 * was crossed live. Accepts any casing.
 * @returns {number} new XP total
 */
function addXp(username, amount) {
  const key = String(username ?? '').toLowerCase();
  const n   = Math.max(0, Math.floor(amount));
  if (!key || !n) return getXp(key);
  return _awardXp(key, n);
}

/**
 * Set a viewer's absolute XP total (admin action). Lowering XP silently
 * down-levels (no announcement — only live level-UPS announce).
 * @returns {number} new XP total
 */
function setXp(username, total) {
  const key = String(username ?? '').toLowerCase();
  if (!key) return 0;
  const target = Math.max(0, Math.floor(Number(total) || 0));
  const delta  = target - (_xp.get(key) ?? 0);
  if (delta === 0) return getXp(key);
  return _awardXp(key, delta);
}

/**
 * Subtract XP from a viewer (admin action). Floors at 0.
 * @returns {number} new XP total
 */
function removeXp(username, amount) {
  const key = String(username ?? '').toLowerCase();
  const n   = Math.max(0, Math.floor(Number(amount) || 0));
  if (!key || !n) return getXp(key);
  const current = _xp.get(key) ?? 0;
  return _awardXp(key, -Math.min(n, current));
}

/** Subscribe to live level-ups: fn(username, newLevel). */
function onLevelUp(fn) {
  if (typeof fn === 'function') _levelUpListeners.push(fn);
}

/** Unsubscribe from level-ups. */
function offLevelUp(fn) {
  const idx = _levelUpListeners.indexOf(fn);
  if (idx !== -1) _levelUpListeners.splice(idx, 1);
}

function init(context) {
  _loadLevels();

  // ── YouTube rename migration (issue #35) ──────────────────────────────────
  // A viewer renaming their channel re-keys their XP row so the level and
  // total follow the PERSON. New name wins when both rows exist (they are
  // the same channel; the older row is stale history).
  try {
    ytIdentity ??= require('../yt-identity');
    ytIdentity.onRename((oldLower, newLower) => {
      if (_xp.has(oldLower) && _xp.has(newLower)) {
        const merged = Math.max(_xp.get(oldLower), _xp.get(newLower));
        _xp.set(newLower, merged);
        _xp.delete(oldLower);
      } else if (_xp.has(oldLower)) {
        _xp.set(newLower, _xp.get(oldLower));
        _xp.delete(oldLower);
      }
      _xpCooldowns.delete(oldLower);
      _lastSeen.delete(oldLower);
      _scheduleSave();
      log.info(`[leveling] XP row migrated on rename: ${oldLower} → ${newLower}`);
    });
  } catch { /* yt-identity unavailable — renames just start fresh rows */ }

  // ── Twitch bits → donation XP ──────────────────────────────────────────────
  // Bits arrive via queue.pushDonation (EventSub channel.cheer, see twitch.js).
  // Subs/resubs/subgifts deliberately grant nothing — "donating" means bits
  // and super chats; add subscription XP here if that changes.
  const q = context?.queue ?? queue;
  if (q?.onDonation) {
    q.onDonation(donation => {
      if (!donation || donation.type !== 'bits') return;
      _grantDonationXp(
        donation.platform, 'bits', donation.username, _bitsToXp(donation.amount)
      );
    }, 'leveling');
  }

  // ── Watch XP tick ──────────────────────────────────────────────────────────
  // One minute of watched stream = WATCH_XP_PER_MINUTE for every viewer who
  // chatted within the activity window. unref'd so test processes can exit.
  const timer = setInterval(() => {
    try { tickWatchXp(); } catch (e) { log.error('[leveling] watch tick error:', e.message); }
  }, WATCH_TICK_MS);
  timer.unref?.();
}

// ─── Admin slash commands ─────────────────────────────────────────────────────
//
// Usable from Discord (ModerateMembers-gated, same as /ban) AND from the
// dashboard: the command panel builds forms from the exported command meta,
// and the moderation modal dispatches these same commands per user via
// POST /dashboard/command → discord.dispatchCommand → handleInteraction.

const XP_PLATFORM_HINT = 'XP totals are shared across Twitch and YouTube (one level per person).';

function _xpAdminReply(commandName, username, amount) {
  const key    = String(username ?? '').toLowerCase();
  const curXp  = getXp(key);
  const curLvl = levelForXp(curXp);

  switch (commandName) {
    case 'xp-add':
      addXp(key, amount);
      return `⭐ Added ${_fmtNum(amount)} XP to **${username}** — now ${_fmtNum(getXp(key))} XP (level ${levelForXp(getXp(key))}).`;
    case 'xp-remove': {
      const removed = curXp - removeXp(key, amount);
      return `⭐ Removed ${_fmtNum(removed)} XP from **${username}** — now ${_fmtNum(getXp(key))} XP (level ${levelForXp(getXp(key))}).`;
    }
    case 'xp-set':
      setXp(key, amount);
      return `⭐ Set **${username}**: ${_fmtNum(curXp)} → ${_fmtNum(getXp(key))} XP (level ${levelForXp(getXp(key))}).`;
    case 'xp-show': {
      const nextLevel = curLvl + 1;
      const needed    = xpForLevel(nextLevel) - curXp;
      return `⭐ **${username}**: level ${curLvl} · ${_fmtNum(curXp)} XP · ${_fmtNum(needed)} XP to L${nextLevel}`;
    }
    default:
      return `⚠️ Unknown XP command: /${commandName}`;
  }
}

function _xpAmountOption(description, required = true) {
  return o => o.setName('amount')
    .setDescription(description)
    .setMinValue(0)
    .setRequired(required);
}

const commandXpAdd = new SlashCommandBuilder()
  .setName('xp-add')
  .setDescription('Add XP to a viewer (admin)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addStringOption(o => o.setName('user').setDescription('Username').setRequired(true))
  .addIntegerOption(_xpAmountOption('XP to add'));

const commandXpSet = new SlashCommandBuilder()
  .setName('xp-set')
  .setDescription('Set a viewer\u2019s absolute XP total (admin)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addStringOption(o => o.setName('user').setDescription('Username').setRequired(true))
  .addIntegerOption(_xpAmountOption('Absolute XP total (0 allowed)'));

const commandXpRemove = new SlashCommandBuilder()
  .setName('xp-remove')
  .setDescription('Remove XP from a viewer (admin)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addStringOption(o => o.setName('user').setDescription('Username').setRequired(true))
  .addIntegerOption(_xpAmountOption('XP to remove'));

const commandXpShow = new SlashCommandBuilder()
  .setName('xp-show')
  .setDescription("Look up a viewer's level and XP (admin)")
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addStringOption(o => o.setName('user').setDescription('Username').setRequired(true));

async function handleInteraction(interaction) {
  const name = interaction.commandName;
  if (!['xp-add', 'xp-set', 'xp-remove', 'xp-show'].includes(name)) return false;

  await interaction.deferReply({ ephemeral: true });

  const user   = interaction.options.getString('user');
  const amount = interaction.options.getInteger('amount');

  if (!user) {
    await interaction.editReply('⚠️ No username provided.');
    return true;
  }
  if (name !== 'xp-show') {
    if (amount == null || Number.isNaN(amount) || amount < 0 || (name !== 'xp-set' && amount === 0)) {
      await interaction.editReply('⚠️ Invalid amount — provide a positive whole number (0 is only valid for /xp-set).');
      return true;
    }
  }

  const reply = _xpAdminReply(name, user, amount);
  if (name !== 'xp-show') log.info(`[leveling] /${name} user=${user} amount=${amount} by ${interaction.user?.tag ?? 'dashboard'}`);
  // The dashboard mod modal shows the xp-show reply verbatim — keep the
  // platform hint for the mutating commands only.
  await interaction.editReply(
    name === 'xp-show' ? reply : `${reply}\n(${XP_PLATFORM_HINT})`
  );
  return true;
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  id: 'leveling',

  init,
  onChatReady,
  processMessage,

  // Public API for other plugins
  getXp,
  getLevel,
  addXp,
  setXp,
  removeXp,
  levelForXp,
  xpForLevel,
  levelBadgeColor,
  LEVEL_BADGE_TIERS,
  tickWatchXp,
  onLevelUp,
  offLevelUp,
  setCanonicalNameResolver, // issue #62: account-link unifies linked names' XP

  // Admin slash commands (Discord + dashboard command panel)
  commands: [commandXpAdd, commandXpSet, commandXpRemove, commandXpShow],
  handleInteraction,
};
