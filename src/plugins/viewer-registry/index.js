'use strict';

/**
 * viewer-registry plugin — prior names + first/last seen for BOTH platforms
 * (issues #51 + #52)
 * ─────────────────────────────────────────────────────────────────────────────
 * Issue #51: "extend prior name checking to Twitch as well". yt-identity
 * already tracks YouTube viewers through channel renames by keying on the
 * stable channelId; Twitch usernames are equally mutable (name changes are
 * free once a month) but had no tracker. Twitch IRC stamps every message
 * with the stable 'user-id' tag — twitch.js forwards it as msg.userId
 * since this issue — so the same identity model applies: key on the id,
 * remember every display name ever seen, detect renames.
 *
 * Issue #52: "add first seen — track when someone was first seen". Every
 * registry row records firstSeen (never overwritten) and lastSeen (every
 * message) timestamps, per stable id.
 *
 * Model:
 *   • KEY:        `twitch:<user-id>` (IRC 'user-id' tag) or
 *                 `youtube:<channelId>` (msg.channelId, same field
 *                 yt-identity keys on). Viewers with no id (older events,
 *                 synthetic test messages) degrade to `name:<lowercase>`
 *                 so they still get first/last-seen rows.
 *   • NAMES:      per-id list of every observed display name, oldest first,
 *                 deduped case-insensitively. A rename appends the new name.
 *   • RENAME MIGRATION: like yt-identity, firing every registered migrator
 *                 so keyed stores (leveling XP, streaks, points, tiers) can
 *                 re-key their rows. For YouTube this duplicates yt-identity
 *                 (the canonical source — we skip migration there to avoid
 *                 double-firing; yt-identity already did it for the same
 *                 message); for Twitch this is the NEW signal.
 *   • SEEN:       firstSeen sticks from the first message ever observed;
 *                 lastSeen refreshes on every message.
 *
 * Public API (for click-info #49 and any other consumer):
 *   registry.lookup(username)        → row | null   (matches current names
 *                                      AND prior names, case-insensitive)
 *   registry.get(key)                → row | null   (by registry key)
 *   registry.observe(msg)            → row|null (internal, exported for tests)
 *   registry.priorNames(username)    → string[] (all names, oldest first)
 *   registry.keyFor(msg)             → string (the stable key for a message)
 *
 * Persistence: viewer-registry.json next to this file —
 *   { "<key>": { names: [...], firstSeen, lastSeen, platform } }
 * Debounced save (2 s), same pattern as leveling / yt-identity.
 *
 * processMessage: observe + return the message unchanged (display surface
 * is other plugins; this registry only records).
 */

const fs   = require('fs');
const path = require('path');
const log  = require('../../logger');

const REGISTRY_FILE = path.join(__dirname, 'viewer-registry.json');

/** @type {Map<string, { names: string[], firstSeen: number, lastSeen: number, platform: string }>} key → row */
const _rows = new Map();

/** @type {Array<(oldLower: string, newLower: string, key: string, platform: string) => void>} */
const _renameListeners = [];

function onRename(fn) {
  if (typeof fn === 'function') _renameListeners.push(fn);
}

function _fireRename(oldLower, newLower, key, platform) {
  for (const fn of _renameListeners) {
    try { fn(oldLower, newLower, key, platform); }
    catch (err) { log.error('[viewer-registry] Rename migrator failed:', err.message); }
  }
}

// ─── Persistence (debounced — same pattern as leveling) ─────────────────────

let _saveTimer = null;

function _scheduleSave() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    try {
      fs.writeFileSync(REGISTRY_FILE, JSON.stringify(Object.fromEntries(_rows), null, 2));
    } catch (err) {
      log.error('[viewer-registry] Failed to save registry:', err.message);
    }
  }, 2000);
}

function _load() {
  if (!fs.existsSync(REGISTRY_FILE)) return;
  try {
    const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    for (const [key, row] of Object.entries(data)) {
      if (!row || !Array.isArray(row.names) || !row.names.length) continue;
      _rows.set(key, {
        names:     row.names.filter(n => typeof n === 'string' && n),
        firstSeen: Number(row.firstSeen) || Date.now(),
        lastSeen:  Number(row.lastSeen)  || Date.now(),
        platform:  typeof row.platform === 'string' ? row.platform : '',
      });
    }
    log.info(`[viewer-registry] Loaded ${_rows.size} viewer row(s).`);
  } catch (err) {
    log.warn('[viewer-registry] Could not read registry file:', err.message);
  }
}

// ─── Key + observation ───────────────────────────────────────────────────────

/**
 * The stable key for a chat message: platform + platform id when known,
 * else a name-keyed fallback (still useful for first/last-seen).
 * @returns {string|null} null when there is no username at all
 */
function keyFor(msg) {
  const platform = msg?.platform === 'youtube' ? 'youtube' : 'twitch';
  if (platform === 'youtube' && msg.channelId) return `youtube:${msg.channelId}`;
  if (platform === 'twitch' && msg.userId)      return `twitch:${msg.userId}`;
  const name = String(msg?.username ?? '').trim().toLowerCase();
  return name ? `name:${name}` : null;
}

/**
 * Record one message's author: first-seen stamps, last-seen refreshes,
 * prior-name lists grow on renames. YouTube renames are yt-identity's
 * business (it migrates keyed stores) — this registry still RECORDS the
 * names but does not fire its own migrators for them, avoiding a double
 * migration of the same rename.
 *
 * @param {object} msg  pipeline message ({ platform, username, userId?, channelId? })
 * @returns {object|null} the (new or updated) row, or null when unkeyable
 */
function observe(msg) {
  const key = keyFor(msg);
  if (!key) return null;
  const name = String(msg?.username ?? '').trim();
  if (!name) return null;

  const now = Date.now();
  let row = _rows.get(key);
  if (!row) {
    row = { names: [name], firstSeen: now, lastSeen: now, platform: msg.platform };
    _rows.set(key, row);
    _scheduleSave();
    return row;
  }

  row.lastSeen = now;
  row.platform = row.platform || msg.platform;

  const lower = name.toLowerCase();
  if (!row.names.some(n => n.toLowerCase() === lower)) {
    const oldLower = row.names[row.names.length - 1].toLowerCase();
    row.names.push(name);
    _scheduleSave();
    log.info(
      `[viewer-registry] ${msg.platform} name change: "${oldLower}" → "${name}" ` +
      `(key ${key}; ${row.names.length} names on file, first seen ${new Date(row.firstSeen).toISOString().slice(0, 10)})`
    );
    if (msg.platform !== 'youtube') _fireRename(oldLower, lower, key, msg.platform);
  } else {
    _scheduleSave();   // lastSeen refresh (debounced batch)
  }
  return row;
}

// ─── Lookup ───────────────────────────────────────────────────────────────────

/** Row by exact registry key. */
function get(key) {
  return _rows.get(String(key ?? '')) ?? null;
}

/**
 * Row for a username — matches CURRENT names and PRIOR names,
 * case-insensitive. When several rows match (a name reused by different
 * ids), the most recently seen wins.
 * @returns {object|null} { key, names, firstSeen, lastSeen, platform }
 */
function lookup(username) {
  const lower = String(username ?? '').trim().toLowerCase();
  if (!lower) return null;
  let best = null;
  for (const [key, row] of _rows) {
    if (!row.names.some(n => n.toLowerCase() === lower)) continue;
    if (!best || row.lastSeen > best.lastSeen) best = row;
  }
  return best ? { key: _keyOfRow(best), ...best } : null;
}

/** Every name a username has ever been seen under, oldest first. */
function priorNames(username) {
  return lookup(username)?.names.slice() ?? [];
}

// lookup() needs the key alongside the row — rows don't store their own key
// (it's the Map key), so re-find it (cheap: the row object is the value).
function _keyOfRow(row) {
  for (const [key, r] of _rows) if (r === row) return key;
  return null;
}

// ─── Plugin lifecycle ────────────────────────────────────────────────────────

function init() {
  _load();
}

async function processMessage(msg) {
  if (msg && typeof msg.message === 'string' && msg.message) observe(msg);
  return { message: msg };
}

module.exports = {
  id: 'viewer-registry',
  init,
  processMessage,

  // Public API
  lookup,
  get,
  observe,
  onRename,
  priorNames,
  keyFor,

  // Test-only hooks (not part of the plugin contract)
  _resetForTest() {
    _rows.clear();
    if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
    try { fs.unlinkSync(REGISTRY_FILE); } catch {}
  },
  _rowsForTest() { return _rows; },
};
