'use strict';
/**
 * Plugin: leveling
 * ────────────────
 * Cross-platform viewer levels (Twitch + YouTube), driven by chat activity.
 *
 * ── How viewers earn XP ───────────────────────────────────────────────────────
 *   • +1 XP per chat message, rate-limited to one award per XP_COOLDOWN_MS
 *     (anti-spam: paste floods don't out-level lurkers).
 *   • Messages that start with "!" never earn XP — command spam shouldn't level.
 *
 * ── Level curve ──────────────────────────────────────────────────────────────
 *   Cumulative XP required to reach level L:  XP_REQ(L) = LEVEL_BASE * (L-1)^2
 *   Inverted:                                 level = floor(sqrt(xp / BASE)) + 1
 *   With LEVEL_BASE = 25:  L2 = 25 XP, L3 = 100, L4 = 225, L5 = 400 …
 *   i.e. ~25 chatty messages to hit level 2, then it ramps quadratically.
 *
 * ── Display (issue #21) ──────────────────────────────────────────────────────
 *   Every message that passes through the pipeline is enriched with `level`,
 *   which the OBS chat overlay (zchat-overlay) and the dashboard Live Chat
 *   column render as a small badge next to the username. Nothing else needs
 *   to change for a new display surface: it just reads msg.level.
 *
 * ── Chat commands ────────────────────────────────────────────────────────────
 *   !level       — your current level + XP, and XP needed for the next level
 *   !level top   — top 5 viewers by level/XP
 *
 * ── Public API (for other plugins) ───────────────────────────────────────────
 *   const leveling = require('../leveling');
 *   leveling.getXp(username)        → number
 *   leveling.getLevel(username)     → number  (levelForXp(getXp(username)))
 *   leveling.addXp(username, n)     → number  (new XP total)
 *   leveling.levelForXp(xp)         → number
 *   leveling.xpForLevel(level)      → number  (cumulative XP needed)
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
const commandsList = require('../commands-list');

// ─── Constants ────────────────────────────────────────────────────────────────

/** XP awarded per eligible chat message. */
const XP_PER_MESSAGE = 1;

/** Minimum interval between two XP awards for the same viewer (anti-spam). */
const XP_COOLDOWN_MS = 30 * 1000;

/** Quadratic level-curve base: XP_REQ(L) = LEVEL_BASE * (L-1)^2. */
const LEVEL_BASE = 25;

const CMD_LEVEL     = /^!level(?:\s+(top))?\s*$/i;

// Resolve against THIS file's directory, not the process cwd (same review-W3
// fix as yt-points): launching the bot elsewhere must not fork a second
// empty levels.json.
const LEVELS_FILE = path.join(__dirname, 'levels.json');

// ─── State ────────────────────────────────────────────────────────────────────

/** @type {Map<string, number>} lowercase username → XP total */
const _xp = new Map();

/** @type {Map<string, number>} lowercase username → last XP-award timestamp */
const _xpCooldowns = new Map();

/** @type {Array<(username: string, newLevel: number) => void>} */
const _levelUpListeners = [];

// ─── Level math ───────────────────────────────────────────────────────────────

/** Cumulative XP required to reach `level`. Level 1 needs 0. */
function xpForLevel(level) {
  const l = Math.max(1, Math.floor(level));
  return LEVEL_BASE * (l - 1) * (l - 1);
}

/** Level a viewer with `xp` total XP currently sits at (min 1). */
function levelForXp(xp) {
  return Math.floor(Math.sqrt(Math.max(0, xp) / LEVEL_BASE)) + 1;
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
function _awardXp(key, amount) {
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

/** "#1 alice (L7)" leaderboard text for !level top. */
function _leaderboardText(limit = 5) {
  const sorted = [..._xp.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit);
  if (!sorted.length) return 'No levels yet!';
  return sorted.map(([name, xp], i) => `#${i + 1} ${name} (L${levelForXp(xp)})`).join(' | ');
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

  // dynamic — this plugin implements !level itself; the generic responder in
  // add-commands leaves it alone. No platform restriction: both platforms.
  commandsList.registerCommand('!level', 'Check your chat level (or !level top for leaderboard)', { dynamic: true });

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
  if (!msg || typeof msg.message !== 'string' || !msg.message) return { message: msg };

  const username = (msg.username ?? msg.author ?? 'unknown').toLowerCase();
  const text     = msg.message.trim();
  const level    = levelForXp(_xp.get(username) ?? 0);

  // ── Commands: answered below (or by another plugin); never earn XP ────────
  if (text.startsWith('!')) {
    const match = CMD_LEVEL.exec(text);
    if (match) {
      const send = _replyFnFor(msg, _chatReply);
      if (match[1]?.toLowerCase() === 'top') {
        _sendLine(send, '🏆 Top levels: ' + _leaderboardText(5));
      } else {
        const xp        = _xp.get(username) ?? 0;
        const cur       = levelForXp(xp);
        const nextLevel = cur + 1;
        const needed    = xpForLevel(nextLevel) - xp;
        _sendLine(send,
          `⭐ ${msg.username ?? username} is level ${cur} ` +
          `(${_fmtNum(xp)} XP · ${_fmtNum(needed)} to L${nextLevel})`);
      }
      return { message: null }; // suppress the command from the main feed
    }
    // Some other command — no XP, but keep any level badge consistent.
    return level > 0 ? { message: { ...msg, level } } : { message: msg };
  }

  // ── Passive XP (cooldown-gated) ───────────────────────────────────────────
  const now         = Date.now();
  const lastAward   = _xpCooldowns.get(username) ?? 0;
  if (now - lastAward >= XP_COOLDOWN_MS) {
    _xpCooldowns.set(username, now);
    _awardXp(username, XP_PER_MESSAGE);
  }

  return { message: { ...msg, level } };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Get a viewer's XP total (0 if unseen). Accepts any casing. */
function getXp(username) {
  return _xp.get(String(username ?? '').toLowerCase()) ?? 0;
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

/** Subscribe to live level-ups: fn(username, newLevel). */
function onLevelUp(fn) {
  if (typeof fn === 'function') _levelUpListeners.push(fn);
}

/** Unsubscribe from level-ups. */
function offLevelUp(fn) {
  const idx = _levelUpListeners.indexOf(fn);
  if (idx !== -1) _levelUpListeners.splice(idx, 1);
}

function init() {
  _loadLevels();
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
  levelForXp,
  xpForLevel,
  onLevelUp,
  offLevelUp,
};
