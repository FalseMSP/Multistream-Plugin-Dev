'use strict';
/**
 * yt-identity — stable identity for YouTube viewers across name changes
 * (issue #35)
 * ─────────────────────────────────────────────────────────────────────────
 * YouTube display names change at will, but the underlying channelId does
 * not. Every YouTube chat message flowing through the pipeline carries
 * `msg.channelId` (set in youtube.js since the beginning — see the
 * addChatItemAction handler), so the raw material for a stable identity
 * already existed; nothing resolved it to a persistent name before.
 *
 *   ytIdentity.observe(channelId, displayName)  — remember the LATEST name
 *     for a channel and, when it differs from the stored one, run every
 *     registered RENAME MIGRATOR (below) so keyed stores follow the person.
 *   ytIdentity.resolve(channelId, fallback)    — the display name this
 *     channel last used (lowercased). Returns the fallback (or the
 *     channelId itself) when unknown.
 *   ytIdentity.currentName(channelId)          — latest observed name (any
 *     casing) or null.
 *   ytIdentity.aliasesOf(channelId)            — every name this channel
 *     has ever been observed under, oldest first (lowercased, deduped).
 *   ytIdentity.idOf(username)                   — reverse lookup: the
 *     channelId a username was last seen under, or null.
 *   ytIdentity.onRename(fn)                     — register a rename
 *     migrator: fn(oldLower, newLower, channelId). Called on every observed
 *     rename; migrating stores re-key their row for the person. Errors are
 *     logged, never fatal — a failed store shouldn't break chat.
 *
 *   RENAME MIGRATION is the heart of "track people through name changes":
 *   every plugin that keys data by YouTube username (leveling XP totals,
 *   watch-streak day counters, yt-points balances, member tiers) registers
 *   a migrator at init. When "reginald" renames to "reginald III", each
 *   store re-keys its row reginald → reginald iii, so XP, streaks, points
 *   and tier follow the PERSON, not the label. Without this, a rename
 *   silently zeroed the viewer in every system that mattered.
 *
 *   processMessage: every YouTube message with `channelId` + `username`
 *   calls observe() (feeding the map + firing migrators on renames), then
 *   normalises the message's username to the channel's canonical current
 *   name so downstream plugins key on the stable identity from the first
 *   message after the rename. Non-YouTube messages pass through untouched.
 *
 *   Persistence: yt-identity.json next to this file. { names: { "<channelId>":
 *   "<current name>" }, aliases: { "<channelId>": ["old", "names"] } }.
 *   Debounced save (2 s), same pattern as leveling/yt-points. Renames are
 *   announced once per (old → new) transition in the log, so streamers can
 *   tell "Reginald III" is still their day-one regular "reginald".
 *
 *   Note: renames can only be detected while the bot is watching (message
 *   arrives with the new name). A rename that happens mid-downtime is
 *   caught on the viewer's first message after the bot comes back — the
 *   old-name row is migrated then, which is exactly the data that existed.
 */

const fs   = require('fs');
const path = require('path');
const log  = require('../../logger');

const IDENTITY_FILE = path.join(__dirname, 'yt-identity.json');

/** @type {Map<string, string>} channelId → latest display name (any casing) */
const _names = new Map();

/** @type {Map<string, string[]>} channelId → observed names, oldest first, deduped (lowercase) */
const _aliases = new Map();

/** @type {Array<(oldLower: string, newLower: string, channelId: string) => void>} */
const _renameListeners = [];

/**
 * Register a rename migrator. Called with (oldLower, newLower, channelId)
 * whenever a channel is observed under a new name; keyed stores re-key
 * their row for the person. A migrator error is logged and skipped — one
 * broken store must never break chat processing.
 * @param {(oldLower: string, newLower: string, channelId: string) => void} fn
 */
function onRename(fn) {
  if (typeof fn === 'function') _renameListeners.push(fn);
}

/** Run every registered migrator for oldLower → newLower (errors logged). */
function _fireRename(oldLower, newLower, channelId) {
  for (const fn of _renameListeners) {
    try { fn(oldLower, newLower, channelId); }
    catch (err) { log.error('[yt-identity] Rename migrator failed:', err.message); }
  }
}

// ─── Persistence (debounced, same pattern as leveling) ──────────────────────

let _saveTimer = null;

function _scheduleSave() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    try {
      fs.writeFileSync(IDENTITY_FILE, JSON.stringify({
        names:   Object.fromEntries(_names),
        aliases: Object.fromEntries(_aliases),
      }, null, 2));
    } catch (err) {
      log.error('[yt-identity] Failed to save identity map:', err.message);
    }
  }, 2000);
}

function _load() {
  if (!fs.existsSync(IDENTITY_FILE)) return;
  try {
    const data = JSON.parse(fs.readFileSync(IDENTITY_FILE, 'utf8'));
    for (const [id, name] of Object.entries(data.names ?? {})) {
      if (typeof name === 'string' && name) _names.set(id, name);
    }
    for (const [id, aliases] of Object.entries(data.aliases ?? {})) {
      if (Array.isArray(aliases)) {
        _aliases.set(id, [...new Set(aliases.filter(a => typeof a === 'string' && a))]);
      }
    }
    log.info(`[yt-identity] Loaded ${_names.size} known YouTube channel(s).`);
  } catch (err) {
    log.warn('[yt-identity] Could not read identity file:', err.message);
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Record the latest display name for a channel. A name change (different
 * lowercase name than the stored one) is logged and both names kept as
 * aliases. No-op when either field is missing.
 * @param {string} channelId
 * @param {string} displayName
 */
function observe(channelId, displayName) {
  if (!channelId || !displayName) return;
  const key = String(channelId);
  if (!_names.has(key)) {
    _names.set(key, displayName);
    _aliases.set(key, [displayName.toLowerCase()]);
    _scheduleSave();
    return;
  }
  const stored   = _names.get(key);
  const newLower = displayName.toLowerCase();
  if (stored.toLowerCase() === newLower) return;    // same name (casing aside)

  // Name change: remember the new name, keep the old one as an alias, and
  // migrate every keyed store to the person's new handle.
  const oldLower = stored.toLowerCase();
  const list = _aliases.get(key) ?? [];
  if (!list.includes(newLower)) list.push(newLower);
  _aliases.set(key, list);
  _names.set(key, displayName);
  _scheduleSave();
  _fireRename(oldLower, newLower, key);
  log.info(`[yt-identity] YouTube name change: "${stored}" → "${displayName}" (channel ${key})`);
}

/**
 * Canonical (latest known) name for a channel, lowercased for plugin keys.
 * Falls back to the provided name, then to the channelId itself, so callers
 * always get a usable string.
 * @param {string} channelId
 * @param {string} [fallback] current display name if the map has none
 * @returns {string} lowercased username
 */
function resolve(channelId, fallback) {
  if (!channelId) return String(fallback ?? '').toLowerCase();
  const name = _names.get(String(channelId));
  return (name ?? fallback ?? channelId).toLowerCase();
}

/** Latest observed display name (original casing) for a channel, or null. */
function currentName(channelId) {
  return _names.get(String(channelId)) ?? null;
}

/** All names this channel was observed under (lowercase, oldest first). */
function aliasesOf(channelId) {
  return (_aliases.get(String(channelId)) ?? []).slice();
}

/** Reverse lookup: channelId a username was last seen under, or null. */
function idOf(username) {
  if (!username) return null;
  const lower = String(username).toLowerCase();
  for (const [id, name] of _names) {
    if (name.toLowerCase() === lower) return id;
  }
  // fall back to the alias lists (historical names)
  for (const [id, list] of _aliases) {
    if (list.includes(lower)) return id;
  }
  return null;
}

/**
 * Fold youtube.js's per-session participant cache (displayName → channelId)
 * into the identity map — the session cache sees names the poller knew about
 * before this module existed, and every entry is a free observation.
 * @param {Map<string, string>} cache
 */
function resolveFromCache(cache) {
  if (!cache || typeof cache.forEach !== 'function') return 0;
  let n = 0;
  cache.forEach((channelId, displayName) => {
    observe(channelId, displayName);
    n++;
  });
  return n;
}

// ─── processMessage ────────────────────────────────────────────────────────
//
// Every YouTube message with both `channelId` and `username` feeds the
// identity map (firing rename migrators when the name changed), then the
// message's username is normalised to the channel's canonical current name
// so downstream plugins key on the stable identity from the first message
// after a rename. Non-YouTube messages and events without a channelId
// pass through untouched.

async function processMessage(msg) {
  if (!msg || msg.platform !== 'youtube' || !msg.channelId) {
    return { message: msg };
  }
  observe(msg.channelId, msg.username);
  const canonical = currentName(msg.channelId);
  if (canonical && canonical.toLowerCase() !== String(msg.username ?? '').toLowerCase()) {
    return { message: { ...msg, username: canonical } };
  }
  return { message: msg };
}

// ─── init / exports ─────────────────────────────────────────────────────────

function init() {
  _load();
}

// Tests only.
function _resetForTest() {
  _names.clear();
  _aliases.clear();
  if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
  try { fs.unlinkSync(IDENTITY_FILE); } catch {}
}

module.exports = {
  id: 'yt-identity',
  init,
  processMessage,

  observe,
  resolve,
  currentName,
  aliasesOf,
  idOf,
  resolveFromCache,
  onRename,

  _resetForTest,
};
