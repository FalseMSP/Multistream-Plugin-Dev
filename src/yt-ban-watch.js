'use strict';

/**
 * yt-ban-watch.js — detect YouTube bans/timeouts issued by OTHER moderators.
 * ────────────────────────────────────────────────────────────────────────────
 * YouTube's Data API has no push events for moderation and no endpoint to
 * list who is banned (liveChatBans only has insert/delete). But the primary
 * chat reader (masterchat's get_live_chat stream, see youtube.js) delivers
 * the SAME moderation actions the web UI acts on:
 *
 *   • markChatItemsByAuthorAsDeletedAction / removeChatItemByAuthorAction
 *       — every message by one author is removed. That is exactly what a
 *         permanent ban does (and what a mod's "remove all messages" click
 *         does). Treated as a ban guess → markBanned() immediately, which
 *         feeds the dashboard strikethrough + overlay purge (src/banned-users.js).
 *   • markChatItemAsDeletedAction (retracted: false) / removeChatItemAction
 *       — a single message moderated away. One is just tidy-up, so these
 *         accumulate per author: ≥ YT_BAN_DELETED_THRESHOLD inside
 *         YT_BAN_DELETED_WINDOW_MS → ban guess. A self-delete (retracted:true,
 *         or the named executor IS the author, issue #24) is announced as a
 *         delete instead — never counted, never "banned by moderator".
 *         Our own ytBan/ytTimeout also trigger these events server-side; the
 *         registry dedupes the double report (see banned-users.markBanned).
 *
 * Honest limitations (it IS a guess):
 *   • A timeout by another mod is invisible unless the mod ALSO removes
 *     messages (YouTube does not wipe them for temporary bans).
 *   • If we never saw the author speak (no display name for their channel
 *     id in the participant cache) we cannot report who was banned — the
 *     event is logged and skipped.
 *   • Actions arriving while the masterchat lanes are down are lost.
 *   • The channel-level "Hidden users" list has no official API endpoint,
 *     so it cannot be queried directly — this heuristic is the best signal
 *     the platform exposes.
 *
 * Env:
 *   YT_BAN_WATCH                 — set 0 to disable (default on)
 *   YT_BAN_DELETED_THRESHOLD     — single-message deletes before a ban guess
 *                                  (default 3; 0 disables that path)
 *   YT_BAN_DELETED_WINDOW_MS     — window for the delete counter (default 5 min)
 */

const log = require('./logger');
const bannedUsers = require('./banned-users');

// Self-delete announcement (issue #24), wired by index.js after the queue is
// up (lazy wiring avoids a cycle yt-ban-watch → queue → plugins).
let _emitDelete = null;
function setMessageDeleteEmitter(fn) { _emitDelete = typeof fn === 'function' ? fn : null; }

const WATCH_ENABLED         = (process.env.YT_BAN_WATCH ?? '1') !== '0';
const SINGLE_DELETE_THRESHOLD = parseInt(process.env.YT_BAN_DELETED_THRESHOLD ?? '3', 10);
const SINGLE_DELETE_WINDOW_MS = parseInt(process.env.YT_BAN_DELETED_WINDOW_MS ?? String(5 * 60_000), 10);

const IDS_MAP_MAX   = 500; // recent message-id → author bindings kept for delete lookups
const COUNTERS_MAX  = 200; // per-author delete counters kept (bounded for safety)

/** Lazily-created per-session watcher state (works for real and synthetic sessions). */
function _state(session) {
  if (!session._banWatch) {
    session._banWatch = {
      idToName: new Map(),     // message id → { username, channelId }
      idRing: [],              // insertion order for the idToName cap
      deleteCounts: new Map(), // channelId → { username, times: number[] }
      countRing: [],           // insertion order for the counters cap
      selfDeletedIds: new Set(), // ids already announced as self-deletes
    };
  }
  return session._banWatch;
}

/**
 * Resolve a channel id to a display name using everything we know:
 * first the watcher's own message bindings, then a reverse scan of the
 * session's participant cache (displayName → channelId, see _cacheParticipant).
 */
function _resolveUsername(session, channelId) {
  if (!channelId) return null;
  const st = _state(session);
  for (const entry of st.idToName.values()) {
    if (entry.channelId === channelId && entry.username) return entry.username;
  }
  for (const [name, id] of session.participantCache ?? []) {
    if (id === channelId) return name; // keys are already lowercase display names
  }
  return null;
}

/** Every chat message we dispatch gets bound here for delete-action lookups. */
function recordMessage(session, { id, username, channelId }) {
  if (!WATCH_ENABLED || !id) return;
  const st = _state(session);
  if (!st.idToName.has(id)) {
    st.idRing.push(id);
    if (st.idRing.length > IDS_MAP_MAX) st.idToName.delete(st.idRing.shift());
  }
  st.idToName.set(id, { username: username ?? null, channelId: channelId ?? null });
}

/** Process one masterchat action; returns true if it produced a ban mark. */
function handleAction(session, action, videoId) {
  if (!WATCH_ENABLED || !action?.type) return false;
  switch (action.type) {
    case 'markChatItemsByAuthorAsDeletedAction':
    case 'removeChatItemByAuthorAction':
      return _authorWipe(session, action.channelId, videoId);
    case 'markChatItemAsDeletedAction':
      // YouTube names the deleting moderator in the deletedStateMessage runs
      // ("Message deleted by <mod>") — masterchat extracts it as
      // action.executor; it becomes the dashboard's "banned by" label.
      return _singleDelete(session, action.targetId, videoId, {
        retracted: !!action.retracted,
        executor:  action.executor ?? null,
      });
    case 'removeChatItemAction':
      return _singleDelete(session, action.targetId, videoId, { retracted: false, executor: null });
    default:
      return false;
  }
}

/** Author-wide message removal = a permanent ban (or mass delete) by a moderator. */
function _authorWipe(session, channelId, videoId) {
  const username = _resolveUsername(session, channelId);
  if (!username) {
    log.warn(
      `[YouTube] Ban watcher: all messages from channel ${channelId} were removed` +
      `${videoId ? ` (video ${videoId})` : ''} — author unknown (never spoke), not marking.`,
    );
    return false;
  }
  log.info(`[YouTube] Ban watcher: every message from "${username}" was removed by a moderator — marking banned.`);
  bannedUsers.markBanned(username, {
    platform: 'youtube',
    reason: 'Moderator removed all their messages (ban detected via chat moderation events)',
    // The author-wipe event carries no actor name (unlike single-message
    // deletions, which name the executor) — attribute anonymously.
    bannedBy: 'a YouTube moderator',
  });
  return true;
}

/**
 * Single-message moderation or self-delete (issue #24). A self-delete
 * (retracted:true, or executor === author) is announced through the delete
 * emitter and never counted; remaining deletes accumulate toward the ban
 * threshold.
 */
function _singleDelete(session, targetId, videoId, { retracted, executor }) {
  if (!SINGLE_DELETE_THRESHOLD || SINGLE_DELETE_THRESHOLD < 1) return false;
  const bound = targetId && _state(session).idToName.get(targetId);
  if (!bound || !bound.username) return false; // unknown/aged-out message — cannot attribute
  if (bannedUsers.isBanned(bound.username)) return false; // already on the books

  const selfDelete = retracted
    || (executor && bound.username && String(executor).toLowerCase() === String(bound.username).toLowerCase());
  if (selfDelete) {
    const st = _state(session);
    if (st.selfDeletedIds.has(targetId)) return false; // paired delete actions — announce once
    st.selfDeletedIds.add(targetId);
    if (st.selfDeletedIds.size > IDS_MAP_MAX) {
      const drop = [...st.selfDeletedIds].slice(0, Math.floor(IDS_MAP_MAX / 2));
      for (const id of drop) st.selfDeletedIds.delete(id);
    }
    log.info(
      `[YouTube] Ban watcher: "${bound.username}" deleted their own message (${targetId}) — reporting delete, not a ban.`,
    );
    if (_emitDelete) {
      try {
        _emitDelete({ platform: 'youtube', username: bound.username, messageId: targetId });
      } catch (err) {
        log.error('[YouTube] Ban watcher: delete emitter failed:', err?.message ?? err);
      }
    }
    return false;
  }

  const st = _state(session);
  let counter = st.deleteCounts.get(bound.channelId || bound.username);
  const now = Date.now();
  if (!counter) {
    counter = { username: bound.username, times: [], executors: [] };
    st.deleteCounts.set(bound.channelId || bound.username, counter);
    st.countRing.push(bound.channelId || bound.username);
    if (st.countRing.length > COUNTERS_MAX) st.deleteCounts.delete(st.countRing.shift());
  }
  counter.times = counter.times.filter((t) => now - t < SINGLE_DELETE_WINDOW_MS);
  counter.times.push(now);
  // Keep the deleting moderator of each counted delete (last N kept) so the
  // ban mark can say WHO acted. Executors may be absent on restored counters.
  if (!Array.isArray(counter.executors)) counter.executors = [];
  counter.executors = counter.executors.slice(-(counter.times.length - 1)).concat(executor || ['unknown']);

  if (counter.times.length >= SINGLE_DELETE_THRESHOLD) {
    log.info(
      `[YouTube] Ban watcher: ${counter.times.length} messages from "${bound.username}" ` +
      `removed by moderators within ${Math.round(SINGLE_DELETE_WINDOW_MS / 1000)}s — marking banned.`,
    );
    st.deleteCounts.delete(bound.channelId || bound.username);
    const lastExecutor = counter.executors[counter.executors.length - 1];
    bannedUsers.markBanned(bound.username, {
      platform: 'youtube',
      reason: `Moderators removed ${counter.times.length} messages within ` +
              `${Math.round(SINGLE_DELETE_WINDOW_MS / 1000)}s (ban suspected)`,
      // The named deleting moderator if the stream reported one; else anonymous.
      bannedBy: lastExecutor && lastExecutor !== 'unknown' ? lastExecutor : 'a YouTube moderator',
    });
    return true;
  }
  return false;
}

module.exports = { handleAction, recordMessage, setMessageDeleteEmitter };
