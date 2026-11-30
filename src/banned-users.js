'use strict';

/**
 * banned-users.js — cross-platform ban registry.
 * ────────────────────────────────────────────────────────────────────────────
 * Single source of truth for "who is banned right now". Two choke points
 * feed it, and together they cover every way a ban can happen:
 *
 *   1. Twitch IRC events (`ban` / `timeout` on the tmi client, wired in
 *      twitch.js). tmi emits these for bans issued by ANY moderator in the
 *      channel — via the dashboard modal, Discord /ban, the repeat-ban
 *      plugin, or someone using Twitch's own UI — and it also echoes the
 *      broadcaster's own Helix bans. twitchBan()/twitchTimeout() additionally
 *      mark directly so a dashboard ban is never lost to an IRC hiccup
 *      (markBanned dedupes, so the double report is harmless).
 *   2. youtube.js ytBan()/ytTimeout() mark directly after a successful
 *      liveChatBans.insert. Bans issued by OTHER moderators through
 *      YouTube's own UI are detected by src/yt-ban-watch.js: the
 *      get_live_chat stream carries the same moderation actions the web UI
 *      acts on, and an author-wide message wipe (plus repeated single-
 *      message deletions) is treated as a ban guess. Heuristic limits: a
 *      timeout without message removal stays invisible, and the viewer
 *      must have spoken so we can attribute a name. Twitch has no such
 *      gap (IRC catches everyone). A self-deleted message (issue #24) is
 *      not moderation and never reaches this registry — yt-ban-watch routes
 *      it through queue.pushMessageDelete instead.
 *   Every entry also carries bannedBy — who issued the ban: 'dashboard',
 *   'repeat-ban plugin', the moderator display name YouTube reports as the
 *   executor of a single-message deletion, or the anonymous 'a Twitch
 *   moderator' / 'a YouTube moderator' label where the platform sends no
 *   actor (IRC CLEARCHAT and YouTube author-wipe events don't). The
 *   dashboard renders it next to the struck-out name.
 *
 * Consumers subscribe with onBan():
 *   • dashboard/widget-registry.js — stamps stored chat entries `banned`
 *     and broadcasts { type: 'ban', ... } so the Live Chat column renders
 *     the viewer crossed out + grayed out (history kept, per the operator's
 *     spec).
 *   • plugins/zchat-overlay — purges the viewer from every overlay feed and
 *     drops their future messages: the OBS overlay shows NO trace of a
 *     banned viewer.
 *
 * The registry also self-heals (noteChat): queue.pushMessage reports every
 * chat, and a message from a still-marked viewer that arrives well after
 * the ban lifts the mark — a banned viewer cannot chat, so continuing chat
 * is proof the platform-side ban is gone (a Twitch UI unban) or the mark
 * was a bad guess (the YouTube watcher's deletion heuristics). Messages
 * still in flight when the ban lands are protected by a grace window and
 * never undo a fresh ban; BAN_AUTO_UNBAN_ON_CHAT=0 turns the behaviour off.
 *
 * Matching is by lowercase username (person-level, not per-platform): the
 * dashboard modal bans one platform, but a banned troublemaker disappears
 * under that name everywhere. Timeouts carry a TTL so `isBanned` flips back
 * to false when the timeout lapses — an expired timeout must not keep
 * suppressing a viewer who can chat again.
 *
 * State persists to src/bans.json (gitignored, same convention as the
 * leveling plugin's levels.json) so bans survive restarts; entries whose
 * TTL has lapsed are dropped on load.
 */

const fs  = require('fs');
const path = require('path');
const log = require('./logger');

// Direct-call + IRC-echo duplicate window (see markBanned). Env-tunable so
// tests can shrink it instead of sleeping five seconds.
const PAIR_WINDOW_MS = parseInt(process.env.BAN_PAIR_WINDOW_MS ?? '5000', 10);

// Chat-activity auto-unban (see noteChat). Env-tunable: the toggle lets an
// operator turn the behaviour off entirely; the grace window (default 2 min)
// must outlast the platform delivery lag (YouTube lanes poll ~30 s) so
// messages the viewer sent BEFORE the ban never lift the ban they caused.
const AUTO_UNBAN_ON_CHAT  = (process.env.BAN_AUTO_UNBAN_ON_CHAT ?? '1') !== '0';
const AUTO_UNBAN_GRACE_MS = parseInt(process.env.BAN_AUTO_UNBAN_GRACE_MS ?? '120000', 10);

const BANS_FILE = path.join(__dirname, 'bans.json');

/** lowercase username → { username, platform, reason, until (ms | null), at } */
const _bans = new Map();

/** @type {Set<Function>} fired on every NEW ban (deduped — see markBanned) */
const _banListeners = new Set();
/** @type {Set<Function>} fired on markUnbanned */
const _unbanListeners = new Set();

// ─── Persistence ──────────────────────────────────────────────────────────────

function _load() {
  try {
    const raw = JSON.parse(fs.readFileSync(BANS_FILE, 'utf8'));
    const now = Date.now();
    for (const b of raw.bans ?? []) {
      if (!b?.username) continue;
      // TTL'd bans that already lapsed while we were down are simply gone.
      if (b.until != null && b.until <= now) continue;
      _bans.set(b.username.toLowerCase(), b);
    }
    if (_bans.size) log.info(`[bans] loaded ${_bans.size} active ban(s)`);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      log.error('[bans] could not read bans.json — starting empty:', err.message);
    }
  }
}

function _save() {
  try {
    fs.writeFileSync(BANS_FILE, JSON.stringify({ bans: [..._bans.values()] }, null, 2));
  } catch (err) {
    log.error('[bans] could not write bans.json:', err.message);
  }
}

// ─── Core API ─────────────────────────────────────────────────────────────────

/**
 * Record a ban and fire onBan listeners — unless this exact ban is already
 * on the books (same platform + same expiry, or a direct-call + echo pair
 * arriving within 5 s of each other), which happens when a Helix ban is
 * reported both by the direct call site and by the IRC echo.
 * @param {string} username
 * @param {{ platform?: string, durationSec?: number, reason?: string,
 *           bannedBy?: string }} [opts]
 *   durationSec present → temporary ban (timeout), until = now + duration.
 *   bannedBy = who issued it: 'dashboard', 'repeat-ban plugin', the
 *   moderator's display name (YouTube single-delete executor), or an
 *   anonymous label like 'a Twitch moderator' / 'a YouTube moderator'
 *   (IRC CLEARCHAT and YouTube author-wipe events carry no actor name).
 * @returns {object} the stored entry
 */
function markBanned(username, opts = {}) {
  const name = String(username ?? '').toLowerCase();
  if (!name) return null;
  const until = opts.durationSec ? Date.now() + opts.durationSec * 1000 : null;
  const prev = _bans.get(name);
  // Duplicate-report filter. The strict-until match covers permanent bans
  // (until null on both reports); the 5 s window covers timeouts, whose
  // IRC echo recomputes `until` milliseconds later and would otherwise
  // overwrite the dashboard's attribution with the anonymous IRC label.
  const sameBan = prev
    && prev.platform === (opts.platform ?? null)
    && (prev.until === until
      || ((prev.until != null) === (until != null) && Date.now() - (prev.lastSeen ?? prev.at ?? 0) < PAIR_WINDOW_MS));
  if (sameBan) return prev;
  const entry = {
    username: name,
    platform: opts.platform ?? null,
    reason: opts.reason ?? '',
    bannedBy: opts.bannedBy ?? '',
    until,
    at: prev?.at ?? Date.now(), // first ban time sticks across re-bans
    lastSeen: Date.now(),       // every accepted report refreshes the pair window
  };
  _bans.set(name, entry);
  _save();
  log.info(
    `[bans] ${name} banned` +
    `${opts.platform ? ` on ${opts.platform}` : ''}` +
    `${opts.durationSec ? ` for ${opts.durationSec}s` : ' (permanent)'}` +
    `${entry.bannedBy ? ` by ${entry.bannedBy}` : ''}`,
  );
  for (const fn of _banListeners) {
    try { fn({ ...entry }); } catch (err) { log.error('[bans] onBan listener error:', err.message); }
  }
  return entry;
}

/** Lift a ban (fires onUnban). Returns true if there was one. */
function markUnbanned(username) {
  const name = String(username ?? '').toLowerCase();
  const prev = _bans.get(name);
  if (!prev) return false;
  _bans.delete(name);
  _save();
  log.info(`[bans] ${name} unbanned`);
  for (const fn of _unbanListeners) {
    try { fn({ ...prev }); } catch (err) { log.error('[bans] onUnban listener error:', err.message); }
  }
  return true;
}

/** Is this username currently banned? Timeouts expire lazily here. */
function isBanned(username) {
  const entry = _bans.get(String(username ?? '').toLowerCase());
  if (!entry) return false;
  if (entry.until != null && entry.until <= Date.now()) {
    _bans.delete(entry.username); // timeout lapsed — stop suppressing them
    _save();
    return false;
  }
  return true;
}

/** The stored ban entry for a username (TTL-expired ones read as absent). */
function getBan(username) {
  return isBanned(username) ? _bans.get(String(username ?? '').toLowerCase()) : null;
}

/** All active bans (snapshot — expired entries pruned first). */
function listBanned() {
  for (const [name, entry] of [..._bans]) {
    if (entry.until != null && entry.until <= Date.now()) _bans.delete(name);
  }
  return [..._bans.values()];
}

// ─── Chat-activity auto-unban (self-heal) ─────────────────────────────────────

/**
 * Observe that `username` just chatted on `platform`. A ban's whole job is
 * to stop the viewer chatting — if their messages keep arriving anyway, the
 * mark no longer reflects reality: the platform-side ban was lifted (a
 * Twitch UI unban, an unlisted mod action) or it was a bad guess (the
 * YouTube watcher's deletion heuristics). Lift the stale ban so suppression
 * stops and the viewer is treated normally again.
 *
 * Guards, in order:
 *   • disabled entirely by BAN_AUTO_UNBAN_ON_CHAT=0;
 *   • unknown name or not currently banned → nothing to lift;
 *   • grace window (BAN_AUTO_UNBAN_GRACE_MS, default 120 000 ms): messages
 *     the viewer sent BEFORE the ban are still in flight when it lands —
 *     on YouTube up to a poll interval later — and must never lift the ban
 *     they caused. Only chat arriving after the window counts as evidence;
 *   • platform guard: keys are person-level names shared across platforms,
 *     so only chat on the platform that banned proves THAT ban lifted.
 *     Entries stored without a platform lift on chat from any platform.
 *
 * Called from queue.pushMessage for every chat message, BEFORE the plugin
 * pipeline and consumer dispatch — the message that lifts the ban then
 * flows normally everywhere (overlay door check passes, dashboard renders
 * it unstamped).
 *
 * @param {string} username  display-cased or lowercased — normalised here
 * @param {string} [platform] 'twitch' | 'youtube'
 * @returns {boolean} true ONLY if a ban was actually lifted (fires onUnban)
 */
function noteChat(username, platform) {
  if (!AUTO_UNBAN_ON_CHAT) return false;
  const name = String(username ?? '').toLowerCase();
  if (!name || !isBanned(name)) return false; // isBanned prunes lapsed timeouts
  const entry = _bans.get(name);
  if (Date.now() - entry.at < AUTO_UNBAN_GRACE_MS) return false; // still in flight
  if (entry.platform && platform && entry.platform !== platform) return false;
  log.info(
    `[bans] ${name} chatted ${Math.round((Date.now() - entry.at) / 1000)}s after ` +
    `being banned${entry.bannedBy ? ` (by ${entry.bannedBy})` : ''} — lifting stale ban`,
  );
  return markUnbanned(name);
}

// ─── Listener registration (leveling.onLevelUp pattern) ──────────────────────

function onBan(fn)   { _banListeners.add(fn); }
function offBan(fn)  { _banListeners.delete(fn); }
function onUnban(fn) { _unbanListeners.add(fn); }
function offUnban(fn){ _unbanListeners.delete(fn); }

_load();

module.exports = {
  markBanned,
  markUnbanned,
  isBanned,
  getBan,
  listBanned,
  noteChat,
  onBan,
  offBan,
  onUnban,
  offUnban,
};
