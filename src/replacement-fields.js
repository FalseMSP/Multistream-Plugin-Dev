'use strict';

/**
 * replacement-fields module (issue #44)
 * ──────────────────────────────────────
 * Shared ${'$'}-placeholder registry — "$viewcount", "$subs", "$game",
 * "$recentDono", "$recentSub", … — that plugins can both register and use.
 *
 * The issue asks for three things:
 *   1. Built-in fields covering the common stream stats ($viewcount, $subs,
 *      $game, $recentDono, $recentSub).
 *   2. A public API so plugins can REGISTER THEIR OWN fields.
 *   3. Most plugins that print text automatically replace fields, and the
 *      relevant entry surfaces (onscreen text, /commands) suggest them.
 *
 * Data sources for the built-ins (all existing modules — nothing new polls):
 *   $viewcount   → stream-info combined live viewers (Twitch + YouTube)
 *   $game        → stream-info active Twitch category
 *   $subs        → sub-counter's live YT-sub / Twitch-follower numbers
 *                  (require-time optional; "—" before first poll)
 *   $recentDono  → the last donation event pushed through the queue
 *                  (username + formatted amount — super chats, bits, subs)
 *   $recentSub   → the last sub / resub / member event (username + tier)
 *
 * Second wave (field-coverage pass over the plugin stack):
 *   $title       → stream-info's current stream title ("no title" offline)
 *   $twitchViewers / $ytViewers → the per-platform viewer split (issue #41)
 *   $peakViewers → peak combined viewers of the current (or last) session
 *   $uptime      → "2h 14m" since the stream went live ("offline" otherwise)
 *   $ytSubs / $twitchFollowers → sub-counter's two counts, one per field
 *   $timer       → countdown timer's remaining "mm:ss" (— when unset)
 *   $stopwatch   → first stopwatch's elapsed "h:mm:ss" (— when none)
 *   $queue       → gd-queue "3 waiting" summary ("queue closed" / "empty")
 *   $queueOpen   → "open" | "closed" — gd-queue's state, for conditions
 *   $poll        → active poll's question ("no poll" otherwise)
 *
 * Field syntax: "$name", case-insensitive, longest-name-wins when one field
 * name is a prefix of another. Unknown fields are left untouched (so a
 * literal "$5" in a message survives unless someone registers "$5").
 *
 * Plugin API:
 *   const rf = require('../replacement-fields');   // plugins: ../../replacement-fields
 *   rf.registerField('$mything', () => 'value', { description: '…' });
 *   rf.unregisterField('$mything');
 *   const text = rf.applyFields('viewers: $viewcount');
 *   rf.listFields();   // [{ name, description }] — for autocomplete UIs
 *
 * registerField may be called at module load; re-registering the same name
 * overwrites (hot-reload safe). Built-ins can be overridden — last
 * registration wins — but names with a '/' anywhere are rejected.
 */

const log = require('./logger');

// ── Registry ────────────────────────────────────────────────────────────────

/** @type {Map<string, { fn: () => string, description: string, builtin: boolean }>} */
const _fields = new Map();

const NAME_RE = /^\$[A-Za-z0-9_]+$/;

/** Normalise a field name: ensure the leading $, lowercase the rest. */
function _norm(name) {
  let n = String(name ?? '').trim();
  if (!n) return '';
  if (!n.startsWith('$')) n = '$' + n;
  return n.toLowerCase();
}

/**
 * Register (or overwrite) a replacement field.
 * @param {string}   name     Field name WITH the $, e.g. '$viewcount'
 * @param {() => string|number|null} fn Zero-arg resolver — called lazily on
 *        every applyFields(); a null/undefined/throwing resolver replaces
 *        with '—' (never crashes the caller's text).
 * @param {{ description?: string }} [opts]
 * @returns {object|null} the stored entry, or null when the name is invalid
 */
function registerField(name, fn, opts) {
  const n = _norm(name);
  if (!NAME_RE.test(n)) {
    log.warn(`[replacement-fields] registerField: invalid name "${name}" — use $word`);
    return null;
  }
  if (typeof fn !== 'function') {
    log.warn(`[replacement-fields] registerField("${n}"): resolver must be a function`);
    return null;
  }
  _fields.set(n, {
    fn,
    description: typeof opts?.description === 'string' ? opts.description : '',
    builtin: !!opts?.builtin,
  });
  return { name: n, description: opts?.description ?? '' };
}

/** Remove a field. Accepts '$name' or 'name'. Returns true when removed. */
function unregisterField(name) {
  return _fields.delete(_norm(name));
}

// ── Application ───────────────────────────────────────────────────────────────

/**
 * Replace every known $field in `text` with its current value.
 * Unknown fields are left as-is; resolver failures become '—'.
 *
 * Sorting by descending name length means "$recentDono" wins over a
 * hypothetical "$recent" prefix field during the scan.
 *
 * @param {string} text
 * @returns {string}
 */
/**
 * Replace every known $field in `text` with its current value.
 * Unknown fields are left as-is; resolver failures become '—'.
 *
 * ONE case-insensitive pass over the original text (alternation of all
 * names, longest-first) — so a "$5.00" INSIDE a resolver's own output (e.g.
 * a donation amount in $recentDono) is never mistaken for another field
 * and re-replaced. Values are substituted only where a field name
 * literally occurred in the caller's text.
 *
 * @param {string} text
 * @returns {string}
 */
function applyFields(text) {
  if (typeof text !== 'string' || !text.includes('$')) return text ?? '';
  if (_fields.size === 0) return text;
  const names = [..._fields.keys()].sort((a, b) => b.length - a.length);
  const values = new Map();
  for (const name of names) {
    const entry = _fields.get(name);
    let v = '';
    try {
      v = entry.fn() ?? '';
    } catch (err) {
      log.warn(`[replacement-fields] resolver for ${name} threw: ${err.message}`);
      v = '';
    }
    values.set(name, v === '' ? '—' : String(v));
  }
  // NAME_RE restricts names to $[A-Za-z0-9_]+ → the only RegExp escape needed
  // is the leading \$. The alternation matches WITH the $ so the whole
  // field — dollar sign included — is substituted by the replacer.
  const re = new RegExp(names.map(n => '\\$' + n.slice(1)).join('|'), 'gi');
  return text.replace(re, m => values.get(m.toLowerCase()) ?? m);
}

/** All registered fields, sorted A–Z — autocomplete UIs consume this. */
function listFields() {
  return [..._fields.entries()]
    .map(([name, e]) => ({ name, description: e.description ?? '' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ── Built-in resolvers ────────────────────────────────────────────────────────
//
// Every source module is required lazily (inside the resolver) so this
// module can load FIRST in the dependency graph — plugins register their
// own fields at module load, and add-commands / onscreen-text apply fields
// in their reply paths. Requiring e.g. stream-info at the top would work,
// but the lazy pattern keeps a missing/renamed module from crashing unrelated
// boot paths: a broken resolver degrades to '—', the rest keeps working.

/** Combined live viewer count (Twitch + YouTube) from the shared poller. */
function _builtinViewcount() {
  const si = require('./stream-info');
  return si.getViewerCount() || 0;
}

/** Active Twitch category, or the offline fallback. */
function _builtinGame() {
  const si = require('./stream-info');
  const g = si.getActiveGame();
  if (g) return g.name;
  if (si.isLive()) return 'No game set';
  const last = si.getLastSession();
  const smp = last?.samples?.[last.samples.length - 1];
  const lastGame = smp ? (last.games?.[smp[2]] ?? null) : null;
  return lastGame ? `last played ${lastGame}` : 'offline';
}

/**
 * Sub / follower counts from sub-counter. Two flavours in ONE field (issue
 * example shows "$subs"): "1.2K subs · 3.4K followers" — the two numbers the
 * dashboard widget itself shows. Falls back to the platform APIs directly
 * when sub-counter isn't loaded.
 */
function _builtinSubs() {
  // Live numbers straight from sub-counter's in-memory state (the same
  // values its dashboard widget shows) — read via its public plugin module,
  // degrade to '—' when it hasn't polled yet. Test hooks double as the
  // read-only accessor here; if sub-counter later grows a proper
  // getCounts() accessor this is the one line to swap.
  let yt = null, tw = null;
  try {
    const subCounter = require('./plugins/sub-counter');
    yt = subCounter._getDisplayedForTest?.()  ?? null;
    tw = subCounter._getFollowersForTest?.()  ?? null;
  } catch { /* sub-counter not loaded — '—' placeholders */ }
  const fmt = n => (n == null ? '—' : Number(n).toLocaleString('en-US'));
  return `${fmt(yt)} subs · ${fmt(tw)} followers`;
}

// ── Second-wave built-ins (field-coverage pass over the plugin stack) ────────
//
// Same pattern as the first wave: every resolver reads an EXISTING module's
// in-memory state lazily (require inside the function, optional-chained
// accessors, try/catch degrade to a placeholder string). Nothing new polls
// anything; a missing plugin means the field resolves to its placeholder,
// never crashes the host text.

/** Current stream title from the live snapshot ("no title" while offline). */
function _builtinTitle() {
  const si = require('./stream-info');
  const t = si.getSnapshot()?.title;
  return (typeof t === 'string' && t.trim()) ? t : 'no title';
}

/** "1,234" — Twitch-only live viewers from the snapshot's split. */
function _builtinTwitchViewers() {
  const si = require('./stream-info');
  return si.getSnapshot()?.twitchViewers ?? 0;
}

/** "567" — YouTube-only live viewers from the snapshot's split. */
function _builtinYtViewers() {
  const si = require('./stream-info');
  return si.getSnapshot()?.ytViewers ?? 0;
}

/** Peak combined viewers of the current session, else the last frozen one. */
function _builtinPeakViewers() {
  const si = require('./stream-info');
  const cur = si.getCurrentSession() ?? si.getLastSession();
  return cur?.peak?.v ?? 0;
}

/** "2h 14m" since the stream started ("offline" while not live). */
function _builtinUptime() {
  const si = require('./stream-info');
  const startedAt = si.getSnapshot()?.startedAt;
  if (!startedAt || !si.isLive()) return 'offline';
  const ms = Date.now() - startedAt;
  if (ms < 0) return 'just started';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** "12,345" — sub-counter's displayed YT sub count alone ("—" pre-poll). */
function _builtinYtSubs() {
  try {
    const n = require('./plugins/sub-counter')._getDisplayedForTest?.();
    return n == null ? '—' : Number(n).toLocaleString('en-US');
  } catch { return '—'; }
}

/** "34,567" — sub-counter's Twitch follower count alone ("—" pre-poll). */
function _builtinTwitchFollowers() {
  try {
    const n = require('./plugins/sub-counter')._getFollowersForTest?.();
    return n == null ? '—' : Number(n).toLocaleString('en-US');
  } catch { return '—'; }
}

/** "mm:ss" remaining on the countdown timer (— while unset / finished). */
function _builtinTimer() {
  let snap = null;
  try { snap = require('./plugins/timer')._getSnapshotForTest?.(); } catch { /* plugin absent */ }
  if (!snap) return '—';
  const ms = snap.running && snap.baseTimestamp != null
    ? snap.baseRemainingMs - (Date.now() - snap.baseTimestamp)
    : snap.baseRemainingMs;
  if (ms <= 0) return '00:00';
  const s = Math.ceil(ms / 1000);
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  return `${mm}:${String(s % 60).padStart(2, '0')}`;
}

/** "h:mm:ss" elapsed on the FIRST stopwatch (— when none exists). */
function _builtinStopwatch() {
  let list = null;
  try { list = require('./plugins/stopwatch')._getSnapshotsForTest?.(); } catch { /* plugin absent */ }
  const sw = Array.isArray(list) ? list[0] : null;
  if (!sw) return '—';
  const ms = sw.running && sw.baseTimestamp != null
    ? sw.baseElapsedMs + (Date.now() - sw.baseTimestamp)
    : sw.baseElapsedMs;
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const mm = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  return `${h}:${mm}:${String(total % 60).padStart(2, '0')}`;
}

/** "3 waiting" — gd-queue summary ("queue closed" / "queue empty"). */
function _builtinQueue() {
  let q = null;
  try { q = require('./plugins/gd-queue')._getQueueForTest?.(); } catch { /* plugin absent */ }
  if (!q) return '—';
  if (!q.enabled) return 'queue closed';
  const n = q.entries.length;
  return n === 0 ? 'queue empty' : `${n} waiting`;
}

/** "open" | "closed" — gd-queue's gate state, for conditions like $queueOpen = open. */
function _builtinQueueOpen() {
  let q = null;
  try { q = require('./plugins/gd-queue')._getQueueForTest?.(); } catch { /* plugin absent */ }
  if (!q) return '—';
  return q.enabled ? 'open' : 'closed';
}

/** Active poll's question ("no poll" when none is running). */
function _builtinPoll() {
  let p = null;
  try { p = require('./plugins/poll')._getActiveForTest?.(); } catch { /* plugin absent */ }
  return p?.title ?? 'no poll';
}

// ── Recent donation / sub tracking ─────────────────────────────────────────────
//
// The queue is the single choke point every donation (Twitch bits/subs AND
// YouTube super chats/members) already flows through — index.js dispatches
// queue.onDonation handlers for all of them. Rather than adding a new
// listener per consumer, this module exposes noteDonation()/noteSub() and
// index.js wires ONE queue.onDonation call (owner-tagged 'core'), keeping
// the plugin map's edge model intact. Donation-type mapping follows the
// Donation-type mapping follows the queue's documented shape: 'bits' |
// 'sub' | 'resub' | 'subgift' for Twitch and 'subscribe' | 'superchat' |
// 'supersticker' | 'gift' | 'like' for YouTube — subs are everything that
// means "someone joined/renewed membership", donations are everything that
// means "money or bits moved".

/** @type {{ username, platform, text } | null} last donation snapshot */
let _recentDono = null;
/** @type {{ username, platform, text } | null} last sub snapshot */
let _recentSub  = null;

const _DONO_TYPES = new Set(['bits', 'superchat', 'supersticker', 'gift']);
const _SUB_TYPES  = new Set(['sub', 'resub', 'subgift', 'subscribe']);

function _moneyLabel(d) {
  switch (d.type) {
    case 'bits':            return `${d.amount ?? '?'} bits`;
    case 'superchat':
    case 'supersticker':
    case 'gift':            return `$${Number(d.amount ?? 0).toFixed(2)}`;
    default:                return '';
  }
}

/**
 * Record one donation event (called from index.js's queue.onDonation).
 * Sub-type events are routed to the $recentSub slot by noteSub() — the
 * caller passes EVERY donation and this function classifies it.
 * The text value stores the DOLLAR SIGN in the value itself, so it must be
 * escaped before interpolation — applyFields() calls _escapeValue() on the
 * resolver output to keep a $5 in a donation amount from being re-scanned
 * as a (nonexistent) "$5" field.
 */
function noteDonation(d) {
  if (!d || typeof d !== 'object') return;
  const type = String(d.type ?? '');
  if (_SUB_TYPES.has(type)) { noteSub(d); return; }
  if (!_DONO_TYPES.has(type)) return;

  const name  = d.username ?? 'Someone';
  const money = _moneyLabel(d);
  const msg   = typeof d.message === 'string' && d.message.trim() ? `: "${d.message.trim().slice(0, 40)}"` : '';
  _recentDono = {
    username: String(name),
    platform: String(d.platform ?? ''),
    text: `${name}${money ? ` (${money})` : ''}${msg}`,
  };
}

/**
 * Record one subscription / membership event. Called from noteDonation for
 * sub-type events (and safe to call directly from tests).
 */
function noteSub(d) {
  if (!d || typeof d !== 'object') return;
  const type = String(d.type ?? '');
  if (type && !_SUB_TYPES.has(type)) return;

  const name = d.username ?? 'Someone';
  const bits = [];
  if (type === 'resub'  && d.months)    bits.push(`${d.months} mo`);
  if (type === 'subgift')               bits.push('gifted');
  if (d.tier) {
    // '1000'/'2000'/'3000' → 1/2/3; 'prime' stays; other values pass through
    const t = String(d.tier);
    bits.push(t === 'prime' ? 'Prime' : (t.length === 4 ? String(Number(t) / 1000) : t));
  }
  _recentSub = {
    username: String(name),
    platform: String(d.platform ?? ''),
    text: `${name}${bits.length ? ` (${bits.join(', ')})` : ''}`,
  };
}

function _builtinRecentDono() { return _recentDono?.text ?? 'no donations yet'; }
function _builtinRecentSub()  { return _recentSub?.text   ?? 'no subs yet'; }

// ── Built-in registration ─────────────────────────────────────────────────────

registerField('$viewcount',  _builtinViewcount,  { description: 'combined live viewers (Twitch + YouTube)', builtin: true });
registerField('$game',       _builtinGame,       { description: 'game / category currently being played', builtin: true });
registerField('$subs',       _builtinSubs,        { description: 'YouTube subs + Twitch followers (live counters)', builtin: true });
registerField('$recentDono', _builtinRecentDono, { description: 'most recent donation (super chat / bits)', builtin: true });
registerField('$recentSub',  _builtinRecentSub,  { description: 'most recent sub / member event', builtin: true });
// Second wave — same contract, one line per field (see the resolvers above).
registerField('$title',         _builtinTitle,         { description: 'current stream title', builtin: true });
registerField('$twitchViewers', _builtinTwitchViewers, { description: 'Twitch-only live viewers', builtin: true });
registerField('$ytViewers',     _builtinYtViewers,     { description: 'YouTube-only live viewers', builtin: true });
registerField('$peakViewers',   _builtinPeakViewers,   { description: 'peak combined viewers this stream (or last)', builtin: true });
registerField('$uptime',        _builtinUptime,        { description: 'time since the stream went live, e.g. "2h 14m"', builtin: true });
registerField('$ytSubs',        _builtinYtSubs,        { description: 'YouTube subscriber count alone', builtin: true });
registerField('$twitchFollowers', _builtinTwitchFollowers, { description: 'Twitch follower count alone', builtin: true });
registerField('$timer',         _builtinTimer,         { description: 'countdown timer remaining, mm:ss', builtin: true });
registerField('$stopwatch',     _builtinStopwatch,     { description: 'first stopwatch elapsed, h:mm:ss', builtin: true });
registerField('$queue',         _builtinQueue,         { description: 'level queue summary, e.g. "3 waiting"', builtin: true });
registerField('$queueOpen',     _builtinQueueOpen,     { description: '"open" or "closed" — level queue state', builtin: true });
registerField('$poll',          _builtinPoll,          { description: 'active poll question', builtin: true });

// ── Test hooks ────────────────────────────────────────────────────────────────

function _resetForTest() {
  _fields.clear();
  // Re-register the built-ins so each test starts from the shipped set.
  registerField('$viewcount',  _builtinViewcount,  { description: 'combined live viewers (Twitch + YouTube)', builtin: true });
  registerField('$game',       _builtinGame,       { description: 'game / category currently being played', builtin: true });
  registerField('$subs',       _builtinSubs,        { description: 'YouTube subs + Twitch followers (live counters)', builtin: true });
  registerField('$recentDono', _builtinRecentDono, { description: 'most recent donation (super chat / bits)', builtin: true });
  registerField('$recentSub',  _builtinRecentSub,  { description: 'most recent sub / member event', builtin: true });
  registerField('$title',         _builtinTitle,         { description: 'current stream title', builtin: true });
  registerField('$twitchViewers', _builtinTwitchViewers, { description: 'Twitch-only live viewers', builtin: true });
  registerField('$ytViewers',     _builtinYtViewers,     { description: 'YouTube-only live viewers', builtin: true });
  registerField('$peakViewers',   _builtinPeakViewers,   { description: 'peak combined viewers this stream (or last)', builtin: true });
  registerField('$uptime',        _builtinUptime,        { description: 'time since the stream went live, e.g. "2h 14m"', builtin: true });
  registerField('$ytSubs',        _builtinYtSubs,        { description: 'YouTube subscriber count alone', builtin: true });
  registerField('$twitchFollowers', _builtinTwitchFollowers, { description: 'Twitch follower count alone', builtin: true });
  registerField('$timer',         _builtinTimer,         { description: 'countdown timer remaining, mm:ss', builtin: true });
  registerField('$stopwatch',     _builtinStopwatch,     { description: 'first stopwatch elapsed, h:mm:ss', builtin: true });
  registerField('$queue',         _builtinQueue,         { description: 'level queue summary, e.g. "3 waiting"', builtin: true });
  registerField('$queueOpen',     _builtinQueueOpen,     { description: '"open" or "closed" — level queue state', builtin: true });
  registerField('$poll',          _builtinPoll,          { description: 'active poll question', builtin: true });
  _recentDono = null;
  _recentSub  = null;
}

module.exports = {
  registerField,
  unregisterField,
  applyFields,
  listFields,
  noteDonation,
  noteSub,
  _resetForTest,
};
