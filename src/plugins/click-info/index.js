'use strict';

/**
 * click-info plugin (issue #49) — "better click info"
 * ─────────────────────────────────────────────────────────────────────────────
 * The moderation modal used to show XP + the timeout/ban buttons and
 * nothing else: "what if i just want to get more info." This plugin adds a
 * full viewer dossier to the SAME modal — one fetch, every store the bot
 * already keeps:
 *
 *   • Prior names   (issues #51/#52 — viewer-registry; YouTube renames come
 *                    through yt-identity's aliases when the registry has
 *                    none)
 *   • XP + level     (leveling plugin)
 *   • Streak         (watch-streak plugin — best platform streak)
 *   • Name color     (user-colors — hex + source: chosen / native / random)
 *   • Badge          (leveling level badge color / member-tiers supporter
 *                    tier — the same badges the chat rows render)
 *   • First seen     (viewer-registry row.firstSeen)
 *   • Last seen      (viewer-registry row.lastSeen — "before the current
 *                    stream" is derivable: compare with the live session
 *                    start; the payload carries both timestamps)
 *   • Punishments    (issue #50 — punishment-tracker summary)
 *   • Discord message history — when the Discord bot client is up, the
 *     last messages the viewer sent in the mirrored chat channel. The
 *     dashboard mirror only keeps a short window; the bot's channel cache
 *     goes further back. Optional: absent client → the panel simply omits
 *     the section (no error).
 *
 * Wiring: dashboard.registerAction('click-info', …, 'click-info') exposes
 * POST /dashboard/action { action: 'click-info', username } → the dossier
 * JSON. The mod modal gains an "ℹ Info" button (injected by this patch's
 * dashboard-page.js edit) that opens the info panel inside the modal.
 *
 * The plugin itself has no overlay / chat-command surface — it is a pure
 * aggregation service over the other stores, so every consumer (modal,
 * future !whois command) gets the same dossier shape.
 */

const log = require('../../logger');

// ─── Helpers ────────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

function _daysBetween(a, b) {
  return Math.floor(Math.abs(b - a) / DAY_MS);
}

function _fmtDate(ms) {
  if (!ms) return 'never';
  const d = new Date(ms);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}Z`;
}

function _fmtDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

/** Human "x ago" label for a timestamp. */
function _ago(ms, now = Date.now()) {
  if (!ms) return 'never';
  const diff = now - ms;
  if (diff < 60_000)   return 'just now';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < DAY_MS)   return `${Math.floor(diff / 3600_000)} h ago`;
  const days = Math.floor(diff / DAY_MS);
  if (days < 30) return `${days} d ago`;
  return `${Math.floor(days / 30)} mo ago`;
}

/** Best-effort require: each store degrades to null when unavailable. */
function _tryRequire(spec) {
  try { return require(spec); } catch { return null; }
}

// ─── Dossier assembly ───────────────────────────────────────────────────────

/**
 * Build the full dossier for a viewer. Each section degrades independently
 * (a missing plugin = 'unknown' values, never an error), so the modal
 * always renders.
 *
 * @param {string} username any casing
 * @returns {Promise<object>} JSON-safe dossier
 */
async function buildDossier(username) {
  const name  = String(username ?? '').trim();
  const lower = name.toLowerCase();
  if (!lower) return { ok: false, error: 'No username provided' };

  const now = Date.now();

  // ── Identity / prior names / seen ────────────────────────────────────
  let priorNames = [];
  let firstSeen   = null;
  let lastSeen    = null;
  try {
    const registry = _tryRequire('../viewer-registry');
    const row = registry?.lookup?.(lower);
    if (row) {
      priorNames = row.names.filter(n => n.toLowerCase() !== lower);
      firstSeen  = row.firstSeen;
      lastSeen   = row.lastSeen;
    }
  } catch { /* registry unavailable */ }

  // YouTube fallback: yt-identity aliases (issues #35/#51) when the
  // registry never saw this viewer's channel.
  if (!priorNames.length) {
    try {
      const ytIdentity = _tryRequire('../yt-identity');
      const channelId  = ytIdentity?.idOf?.(lower);
      const aliases    = channelId ? ytIdentity.aliasesOf(channelId) : [];
      priorNames = aliases.filter(a => a !== lower);
    } catch { /* yt-identity unavailable */ }
  }

  // "Last seen before the current stream": the live session start, when
  // the stream is up — otherwise plain lastSeen.
  let sessionStartedAt = null;
  try {
    const si = _tryRequire('../../stream-info');
    sessionStartedAt = si?.getCurrentSession?.()?.startedAt ?? null;
  } catch { /* stream-info unavailable */ }

  // ── XP / level ──────────────────────────────────────────────────────
  let xp = null, level = null;
  try {
    const leveling = _tryRequire('../leveling');
    if (leveling) {
      xp    = leveling.getXp?.(lower) ?? 0;
      level = leveling.getLevel?.(lower) ?? 0;
    }
  } catch { /* leveling unavailable */ }

  // ── Streak ───────────────────────────────────────────────────────────
  let streak = null;
  try {
    const watchStreak = _tryRequire('../watch-streak');
    if (watchStreak?._data) {
      // Best-of-both-platforms, the same number !streak reports.
      const yt = watchStreak._data[`youtube:${lower}`]?.streak ?? 0;
      const tw = watchStreak._data[`twitch:${lower}`]?.streak  ?? 0;
      streak = Math.max(yt, tw);
    }
  } catch { /* watch-streak unavailable */ }

  // ── Color + badges ───────────────────────────────────────────────────
  let color = null;
  try {
    const colors = _tryRequire('../user-colors');
    color = colors?.getColor?.(lower) ?? null;
  } catch { /* user-colors unavailable */ }

  const badges = [];
  try {
    const leveling = _tryRequire('../leveling');
    if (leveling && level != null) {
      const c = leveling.levelBadgeColor?.(level);
      if (c) badges.push({ type: 'level', label: `L${level}`, color: c });
    }
  } catch { /* leveling unavailable */ }
  try {
    const tiers = _tryRequire('../member-tiers');
    const tier  = tiers?.getTier?.(lower) ?? 0;
    if (tier >= 2) badges.push({ type: 'tier', label: `T${tier}`, color: tier === 3 ? '#ff3f3f' : '#e53935' });
  } catch { /* member-tiers unavailable */ }

  // ── Punishments (issue #50) ──────────────────────────────────────────
  let punishments = null;
  try {
    const tracker = _tryRequire('../punishment-tracker');
    punishments = tracker?.summary?.(lower) ?? { count: 0, totalSec: 0, ongoing: false, ongoingSec: 0, records: [] };
  } catch { /* punishment-tracker unavailable */ }

  // ── Discord message history ──────────────────────────────────────────
  // The bot client (when the discord plugin + discord.js are up) can read
  // the mirrored chat channel's recent messages. Best-effort, capped:
  // absent client / channel → empty list, the panel omits the section.
  let discordHistory = [];
  try {
    discordHistory = await _fetchDiscordHistory(lower);
  } catch (err) {
    log.debug(`[click-info] Discord history unavailable: ${err.message}`);
  }

  return {
    ok: true,
    username: name,
    priorNames,
    firstSeen,
    firstSeenLabel:   _ago(firstSeen, now),
    lastSeen,
    lastSeenLabel:    _ago(lastSeen, now),
    lastSeenBeforeStream: sessionStartedAt && lastSeen && lastSeen < sessionStartedAt,
    sessionStartedAt,
    xp,
    level,
    streak,
    color,
    badges,
    punishments,
    discordHistory,
  };
}

// ─── Discord history fetch ───────────────────────────────────────────────────

/** Cached channel handle for the mirror channel (id from env or first text channel). */
let _mirrorChannel = undefined; // undefined = not looked up yet, null = none

async function _fetchDiscordHistory(lower) {
  const { extensionStatus } = require('../../discord');
  if (extensionStatus() !== 'active') return [];
  const discord = require('../../discord');
  const client = discord.api?.client;
  if (!client?.channels?.cache) return [];

  if (_mirrorChannel === undefined) {
    _mirrorChannel = null;
    for (const [, ch] of client.channels.cache) {
      if (ch?.isTextBased?.() && ch.messages?.fetch) { _mirrorChannel = ch; break; }
    }
  }
  const channel = _mirrorChannel;
  if (!channel) return [];

  // Two fetches of 100 → up to ~200 recent messages scanned; the mirror
  // posts EVERY chat message, so a viewer's last lines are usually within
  // the first page.
  const collected = [];
  let before = null;
  for (let page = 0; page < 2; page++) {
    const msgs = await channel.messages.fetch(before ? { limit: 100, before } : { limit: 100 });
    if (!msgs?.size) break;
    const sorted = [...msgs.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
    before = sorted[sorted.length - 1].id;
    for (const m of sorted) {
      // Mirror embeds carry the chat author in the embed author name:
      // "🟣 Twitch • <username>" / "🔴 YouTube • <username>".
      const authorField = m.embeds?.[0]?.author?.name ?? '';
      const match = /•\s*(.+)$/.exec(authorField);
      if (match && match[1].toLowerCase() === lower) {
        collected.push({
          text:      m.embeds?.[0]?.description ?? '',
          at:        m.createdTimestamp,
          atLabel:   _ago(m.createdTimestamp),
        });
      }
    }
    if (collected.length >= 10) break;
  }
  return collected.slice(0, 10);
}

// ─── Plugin lifecycle ────────────────────────────────────────────────────────

const dashboard = require('../../dashboard');

function init() {
  // The mod modal fetches the dossier through the generic action route:
  // POST /dashboard/action { action: 'click-info', username } → JSON below.
  dashboard.registerAction('click-info', async (body) => {
    try {
      const dossier = await buildDossier(body && body.username);
      return dossier.ok ? dossier : { ok: false, error: dossier.error };
    } catch (err) {
      log.error('[click-info] dossier failed:', err.message);
      return { ok: false, error: err.message };
    }
  }, 'click-info');
  log.info('[click-info] Viewer dossier service ready (mod modal "ℹ Info" button).');
}

async function processMessage(msg) {
  return { message: msg }; // aggregation surface only
}

module.exports = {
  id: 'click-info',
  init,
  processMessage,

  // Public API
  buildDossier,

  // Test-only hooks (not part of the plugin contract)
  _resetForTest() { _mirrorChannel = undefined; },
};
