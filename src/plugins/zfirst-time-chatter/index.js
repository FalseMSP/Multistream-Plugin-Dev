'use strict';

/**
 * first-time-chatter plugin
 *
 * Detects first-time chatters on Twitch or YouTube.
 * For first-timers:
 *   - Suppresses the normal message from the main pipeline
 *   - Sends an identical-looking embed via the chat webhook itself,
 *     but with a distinct mint colour + "First time chatting!" footer
 *   - Tags the message firstTimer: true → purple highlight in the dashboard
 *
 * For first-time-this-STREAM chatters (issue #22):
 *   - Tags the message firstThisStream: true → ORANGE banner in the dashboard
 *     ONLY (no Discord embed, no chat change). Resets each new stream
 *     (stream-info 'live' event / session.json resume). Purple wins when a
 *     chatter is both.
 *
 * For returning chatters:
 *   - Passes the message through untouched
 *
 * Requires: DISCORD_CHAT_WEBHOOK_URL (same env var used by discord.js)
 *
 * Persistence:
 *   src/plugins/first-time-chatter/seen.json
 *   { "twitch": ["alice", ...], "youtube": ["carol", ...] }
 *   src/plugins/first-time-chatter/session.json  (per-stream, issue #22)
 *   { "startedAt": 1699..., "twitch": [...], "youtube": [...] }
 */

const fs   = require('fs');
const path = require('path');
const { EmbedBuilder, WebhookClient } = require('discord.js');
const log  = require('../../logger');
const streamInfo = require('../../stream-info');

// ── Config ────────────────────────────────────────────────────────────────

const CHAT_WEBHOOK_URL = process.env.DISCORD_CHAT_WEBHOOK_URL ?? '';

const COLOURS = {
  twitch:     0x9146FF,
  youtube:    0xFF0000,
  firstTimer: 0x00FFB2, // mint — stands out in the chat feed
};

// ── Webhook ───────────────────────────────────────────────────────────────

let _webhook = null;

function _getWebhook() {
  if (!_webhook && CHAT_WEBHOOK_URL) {
    _webhook = new WebhookClient({ url: CHAT_WEBHOOK_URL });
  }
  return _webhook;
}

// ── Persistence ───────────────────────────────────────────────────────────

const DATA_PATH = path.join(__dirname, 'seen.json');

/** @type {{ twitch: Set<string>, youtube: Set<string> }} */
const _seen = { twitch: new Set(), youtube: new Set() };

function _load() {
  try {
    if (fs.existsSync(DATA_PATH)) {
      const raw = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
      if (Array.isArray(raw.twitch))  raw.twitch.forEach(u  => _seen.twitch.add(u));
      if (Array.isArray(raw.youtube)) raw.youtube.forEach(u => _seen.youtube.add(u));
      log.info(
        `[first-time-chatter] Loaded ${_seen.twitch.size} Twitch + ` +
        `${_seen.youtube.size} YouTube known chatters.`
      );
    }
  } catch (e) {
    log.error('[first-time-chatter] Failed to load seen.json:', e.message);
  }
}

function _save() {
  try {
    fs.writeFileSync(DATA_PATH, JSON.stringify({
      twitch:  [..._seen.twitch],
      youtube: [..._seen.youtube],
    }, null, 2), 'utf8');
  } catch (e) {
    log.error('[first-time-chatter] Failed to save seen.json:', e.message);
  }
}

// ── Core ──────────────────────────────────────────────────────────────────

/** Returns true the first time this username is seen on this platform. */
function _checkAndMark(platform, username) {
  const store = _seen[platform];
  if (!store || store.has(username)) return false;
  store.add(username);
  _save();
  return true;
}

// ── Session tracking ("first chat THIS stream" — issue #22) ───────────────
//
// The dashboard wants an ORANGE banner for a viewer's first chat of the
// CURRENT stream, distinct from the purple first-time-EVER highlight. This
// is dashboard-only: no Discord embed, no chat changes — the flag just rides
// on the message and the dashboard renders it.
//
// The per-stream seen set resets when a NEW stream starts. stream-info emits
// exactly one 'live' event per distinct Twitch started_at (a mid-stream bot
// restart resumes the open session WITHOUT emitting), so:
//   • 'live' with a different started_at → new stream → wipe the set;
//   • bot restart mid-stream → no 'live' event, but the session set is
//     persisted (session.json, keyed by started_at) and resumed on boot.
// Purple still takes precedence: a first-time-EVER chatter is marked
// seen-this-session too, but only ever flagged firstTimer.

const SESSION_PATH = path.join(__dirname, 'session.json');

/** @type {{ startedAt: number|null, twitch: Set<string>, youtube: Set<string> }} */
const _session = { startedAt: null, twitch: new Set(), youtube: new Set() };

function _loadSession() {
  try {
    if (fs.existsSync(SESSION_PATH)) {
      const raw = JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8'));
      _session.startedAt = Number(raw.startedAt) || null;
      if (Array.isArray(raw.twitch))  raw.twitch.forEach(u  => _session.twitch.add(u));
      if (Array.isArray(raw.youtube)) raw.youtube.forEach(u => _session.youtube.add(u));
      log.info(
        `[first-time-chatter] Loaded session for stream @ ${_session.startedAt ?? '?'} — ` +
        `${_session.twitch.size} Twitch + ${_session.youtube.size} YouTube chatters so far.`
      );
    }
  } catch (e) {
    log.error('[first-time-chatter] Failed to load session.json:', e.message);
  }
}

function _saveSession() {
  try {
    fs.writeFileSync(SESSION_PATH, JSON.stringify({
      startedAt: _session.startedAt,
      twitch:  [..._session.twitch],
      youtube: [..._session.youtube],
    }, null, 2), 'utf8');
  } catch (e) {
    log.error('[first-time-chatter] Failed to save session.json:', e.message);
  }
}

/** Returns true the first time this username chats during the current stream. */
function _checkAndMarkSession(platform, username) {
  const store = _session[platform];
  if (!store || store.has(username)) return false;
  store.add(username);
  _saveSession();
  return true;
}

/**
 * Point the tracker at the current stream. No-op when we're already
 * tracking THIS stream (same started_at — covers mid-stream bot restarts
 * where stream-info resumed the session and never emitted 'live').
 * @param {number|null} liveStartedAt — ms epoch of the live stream, null if offline
 */
function _syncSession(liveStartedAt) {
  if (liveStartedAt == null) return;
  if (_session.startedAt === liveStartedAt) return;
  log.info(
    `[first-time-chatter] New stream session (started ` +
    `${new Date(liveStartedAt).toISOString()}) — resetting "first this stream" tracker.`
  );
  _session.startedAt = liveStartedAt;
  _session.twitch.clear();
  _session.youtube.clear();
  _saveSession();
}

// ── Embed builders ────────────────────────────────────────────────────────

/** Same layout as discord.js buildChatEmbed, but mint + first-timer footer. */
function _buildFirstTimerEmbed(platform, username, message) {
  const label = platform === 'twitch' ? '🟣 Twitch' : '🔴 YouTube';
  return new EmbedBuilder()
    .setColor(COLOURS.firstTimer)
    .setAuthor({ name: `👋 First-time chatter  •  ${label}  •  ${username}` })
    .setDescription(message)
    .setFooter({ text: '✨ First time chatting!' })
    .setTimestamp();
}

// ── Plugin API ────────────────────────────────────────────────────────────

function init() {
  _load();
  _loadSession();
  // Sync with whatever stream is live RIGHT NOW (bot booted mid-stream):
  // stream-info resumes its open session without emitting 'live', so compare
  // started_at directly. Then track future stream starts via the event hook.
  const snap = streamInfo.getSnapshot?.();
  if (snap?.isLive && snap.startedAt) _syncSession(snap.startedAt);
  streamInfo.onStreamEvent((event) => {
    if (event.type === 'live') _syncSession(event.snapshot?.startedAt);
  });
}

async function processMessage(msg) {
  // Skip synthetic event notifications (subscribe, like, watch-streak, raid).
  // These carry a `type` field and are NOT actual chat messages — a raider
  // sharing a raid or a viewer sharing their watch streak hasn't "chatted",
  // so they shouldn't be marked as seen or trigger a first-time-chatter embed.
  // We pass them through untouched so other plugins/consumers still see them.
  if (msg.type) return { message: msg };

  const isFirstEver      = _checkAndMark(msg.platform, msg.username);
  // Marked seen-this-session even when it's also their first-ever chat — the
  // per-stream record stays complete; purple simply takes precedence over
  // the orange banner (issue #22), so no firstThisStream flag goes out here.
  const isFirstThisStream = _checkAndMarkSession(msg.platform, msg.username);

  if (isFirstEver) {
    log.info(`[first-time-chatter] First message from ${msg.username} on ${msg.platform}.`);

    // Tag the message so consumers (e.g. the dashboard) can highlight it.
    //
    // suppressDiscord tells index.js's queue.onMessage handler to skip its own
    // discord.sendChat(msg) call, since we're sending our own styled embed via
    // sideEffect below. (The old `suppress: true` return value here did
    // nothing — runPipeline only ever checked `result.message === null` to
    // suppress, so the plain embed was ALWAYS also sent by index.js, causing
    // every first-time chatter to get double-posted to Discord.)
    const taggedMsg = { ...msg, firstTimer: true, suppressDiscord: true };

    const webhook = _getWebhook();

    if (!webhook) {
      log.warn('[first-time-chatter] No DISCORD_CHAT_WEBHOOK_URL — cannot send first-timer embed.');
      // No webhook to send our own embed with, so let the normal send happen.
      return { message: { ...msg, firstTimer: true } };
    }

    // Send our styled embed as a side effect instead of awaiting it inline.
    // Awaiting it here used to block the entire pipeline (and therefore the
    // dashboard/overlay dispatch) on a Discord API round-trip for every
    // first-time chatter. Returning it as a sideEffect lets the message reach
    // the dashboard/overlay immediately while the webhook call happens in the
    // background (queue.pushMessage runs sideEffects without waiting on them).
    const embed = _buildFirstTimerEmbed(msg.platform, msg.username, msg.message);
    const sideEffect = async () => {
      try {
        await webhook.send({ embeds: [embed] });
      } catch (e) {
        log.error('[first-time-chatter] Failed to send first-timer embed:', e.message);
      }
    };

    return { message: taggedMsg, sideEffect };
  }

  if (isFirstThisStream) {
    log.info(`[first-time-chatter] First message THIS STREAM from ${msg.username} on ${msg.platform}.`);
    // Dashboard-only orange banner (issue #22): the message flows through the
    // normal pipeline (normal Discord embed, normal overlay handling) and the
    // dashboard picks the flag up from the chat-message payload.
    return { message: { ...msg, firstThisStream: true } };
  }

  return { message: msg }; // already seen this stream — pass through untouched
}

// ── Export ────────────────────────────────────────────────────────────────

module.exports = {
  id: 'first-time-chatter',
  init,
  processMessage,
};