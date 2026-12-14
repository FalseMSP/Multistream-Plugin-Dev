'use strict';

/**
 * chatters module (issue #43)
 * ────────────────────────────
 * Who is currently in chat — the presence signal for autocomplete.
 *
 * Issue #43: "Make commands have autofill for relevant things — for
 * instance, for 'user' make it autocomplete to people that are currently
 * in chat."
 *
 * Neither Twitch IRC nor the YouTube poller exposes lurker presence (the
 * leveling plugin's watch-XP faced the same limitation and solved it the
 * same way: recent chat activity IS the signal). So "in chat" here means
 * "sent a message in the last WINDOW_MS" — 10 minutes, long enough that a
 * viewer who typed once still counts as present, short enough that people
 * who left drop out of the suggestions.
 *
 * API:
 *   chatters.noteChatter(msg)      — record one chat message's author
 *   chatters.listChatters()        — [{ username, platform, at }] newest-first
 *   chatters.count()               — number of currently-present chatters
 *   chatters.forAutocomplete(prefix) — usernames matching a prefix, ≤25
 *
 * index.js wires ONE queue.onMessage → noteChatter (owner-tagged 'core'),
 * so the plugin map's edge model stays intact and there is exactly one
 * presence choke point. The dashboard exposes GET /dashboard/chatters for
 * the command panel's datalist (see src/dashboard/routes.js).
 *
 * Self-pruning: entries expire lazily on read (no timers). The map is
 * keyed by lowercase username; the canonical casing from the latest
 * message wins so autocomplete suggests what the viewer actually types.
 */

const WINDOW_MS = 10 * 60 * 1000; // "currently in chat" = chatted in the last 10 min
const MAX_CHATTERS = 500;         // hard cap; a flood can't grow the map forever

/** @type {Map<string, { username: string, platform: string, at: number }>} lower → latest */
const _chatters = new Map();

/**
 * Record one chat message's author. Accepts the queue message shape
 * ({ platform, username, message, ... }); non-message events (redeems,
 * donation announcements pushed as pseudo-messages) count too — the
 * person is demonstrably present.
 */
function noteChatter(msg) {
  if (!msg || typeof msg !== 'object') return;
  const raw = msg.username ?? msg.author;
  if (typeof raw !== 'string' || !raw.trim()) return;
  const username = raw.trim();
  const key = username.toLowerCase();
  // Re-set() moves the key to the END of the Map's iteration order, so the
  // map is always in recency order (most recent LAST) — the prune loop and
  // the cap eviction below depend on that. Delete first so the re-set
  // really moves, not just updates the value in place.
  _chatters.delete(key);
  _chatters.set(key, {
    username,                                    // canonical casing wins
    platform: typeof msg.platform === 'string' ? msg.platform : '',
    at: Date.now(),
  });
  // Keep the map bounded: drop the OLDEST entries beyond the cap. The map
  // iterates in recency order (see above), so the first entries are the
  // least recently seen.
  if (_chatters.size > MAX_CHATTERS) {
    const excess = _chatters.size - MAX_CHATTERS;
    let i = 0;
    for (const k of _chatters.keys()) {
      _chatters.delete(k);
      if (++i >= excess) break;
    }
  }
}

/** Drop everything older than WINDOW_MS (cheap; called on every read). */
function _prune(nowMs = Date.now()) {
  for (const [key, e] of _chatters) {
    if (nowMs - e.at > WINDOW_MS) _chatters.delete(key);
    else break;                                   // Map is in recency order
  }
}

/**
 * Everyone currently in chat, newest-first.
 * The Map is in recency order (most recent LAST — see noteChatter); the
 * timestamp sort handles the general case, and for entries inside the same
 * millisecond the tie is broken by that recency order (later insertion =
 * newer), which `indexOf`-based comparison encodes below.
 * @returns {{ username: string, platform: string, at: number }[]}
 */
function listChatters() {
  _prune();
  const order = [..._chatters.keys()];           // least → most recent
  const rank = new Map(order.map((k, i) => [k, i]));
  return [..._chatters.values()].sort((a, b) => {
    if (b.at !== a.at) return b.at - a.at;       // newest timestamp first
    return (rank.get(b.username.toLowerCase()) ?? 0) - (rank.get(a.username.toLowerCase()) ?? 0);
  });
}

/** Number of currently-present chatters. */
function count() {
  _prune();
  return _chatters.size;
}

/**
 * Usernames matching a prefix — the autocomplete query.
 * Empty prefix returns everyone (≤25, newest-first, the people most
 * likely to be relevant). Case-insensitive prefix match.
 * @param {string} [prefix]
 * @returns {string[]}
 */
function forAutocomplete(prefix = '') {
  const p = String(prefix ?? '').trim().toLowerCase();
  const all = listChatters();
  const matches = p ? all.filter(e => e.username.toLowerCase().startsWith(p)) : all;
  return matches.slice(0, 25).map(e => e.username);
}

module.exports = {
  noteChatter,
  listChatters,
  count,
  forAutocomplete,
  WINDOW_MS,
};
