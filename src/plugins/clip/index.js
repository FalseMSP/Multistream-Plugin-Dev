'use strict';

/**
 * Plugin: clip (!clip command — issue #57)
 * ─────────────────────────────────────────────────────────────────────────────
 * "both YT and twitch, if someone does !clip it clips the moment on twitch" +
 * "make it have a cooldown or something idk look into how nightbot or whatever
 * other streams use do it." + "send the link of the clip to the chat of who
 * did !clip".
 *
 * WHAT IT DOES
 *   Any viewer typing `!clip` on EITHER platform creates a Twitch clip of the
 *   live moment (Helix POST /clips — there is no public YouTube clip API, so
 *   the capture is always Twitch-side, exactly like the current ClipCurator
 *   tooling and the issue's observation). The finished clip's link is then
 *   posted back to the chat the command was typed in, mentioning the caller:
 *     Twitch:  "🎬 Clip saved for @FalseMSP → https://clips.twitch.tv/Slug"
 *     YouTube: "🎬 Clip saved for FalseMSP → https://clips.twitch.tv/Slug"
 *
 * COOLDOWN (the "nightbot" part — how Nightbot-style tools do it)
 *   A single global cooldown gate: the first `!clip` starts a capture and
 *   resets the timer; everyone else typing it inside the window gets a gentle
 *   "clip already requested Xs ago, try again in Ys" nudge instead of
 *   stacking captures (Twitch encodes clips server-side — several at once
 *   are slow to publish and spam the channel's clips list). The window is
 *   a live dashboard knob (CLIP_COOLDOWN_S, default 30 s) so the streamer
 *   can tune it without a restart, exactly like sfx's cooldownMs knob.
 *
 * HOW THE LINK GETS BACK (per-platform reply routing)
 *   The plugin never broadcasts blindly: it replies into the chat the
 *   command came from — twitch → _chatReply.twitch(text), youtube →
 *   _chatReply.youtubeSession(msg.videoId, text) when the viewer's stream
 *   session is known (mirrors add-commands' _replySender). If a YouTube
 *   !clip arrives without a videoId (WebSub shape) it falls back to the
 *   all-sessions broadcast so the link still lands.
 *
 * WHY processMessage RETURNS null (suppress)
 *   `!clip` is a command invocation, not conversation — add-commands already
 *   suppresses its own prefix commands from the Discord mirror the same
 *   way. The reply with the clip link is a sideEffect-shaped send, so it
 *   never re-enters the pipeline as a mirrored message.
 *
 * ERROR PATHS (all answered in chat, never silent)
 *   offline            → "stream isn't live — nothing to clip"
 *   Helix 401/403      → clip creation disabled/restricted on the channel
 *   404 while live     → treated as offline by Helix contract
 *   publish never lands → the capture started but Get Clips didn't confirm
 *                        it within the window ("assume it failed") — chat
 *                        gets "clip is still processing — check the channel
 *                        page in a minute" rather than a dead link.
 *
 * Discord slash command (mods only): /clip — creates a clip from Discord,
 * handy for testing the OAuth scope without waiting for a live viewer.
 */

const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const log                    = require('../../logger');
const commandsList           = require('../commands-list');
const config                 = require('../plugin-config');

// ── Live knobs (issue #39 fullscreen follow-up) ───────────────────────────────

// Global cooldown. Nightbot-style: ONE shared gate (not per-user) — the goal
// is protecting the stream's clip pipeline, not rationing individual viewers.
// Mods+ override: a VIP spamming !clip during a big moment can't be locked
// out by the timer (see _isMod — badges come from the pipeline message).
let _cooldownS = (() => {
  const v = parseFloat(process.env.CLIP_COOLDOWN_S ?? '');
  if (!Number.isFinite(v)) return 30;
  return Math.min(3600, Math.max(0, v));
})();
config.register('clip', 'cooldownS', {
  label: 'Clip cooldown (seconds)', type: 'number', min: 0, max: 3600, step: 5, env: 'CLIP_COOLDOWN_S',
  get: () => _cooldownS, set: v => { _cooldownS = v; },
  describe: () => `one clip per ${_cooldownS}s across both platforms`,
});

// How long to poll GET /clips before giving up. Helix docs: "If after 60
// seconds Get Clips hasn't returned the clip, assume it failed" — 45 s keeps
// chat waiting a reasonable time without a full minute of dead air.
let _publishTimeoutS = (() => {
  const v = parseInt(process.env.CLIP_PUBLISH_TIMEOUT_S ?? '', 10);
  if (!Number.isFinite(v)) return 45;
  return Math.min(120, Math.max(5, v));
})();
config.register('clip', 'publishTimeoutS', {
  label: 'Publish wait (seconds)', type: 'number', min: 5, max: 120, step: 5, env: 'CLIP_PUBLISH_TIMEOUT_S',
  get: () => _publishTimeoutS, set: v => { _publishTimeoutS = v; },
  describe: () => `waits up to ${_publishTimeoutS}s for Twitch to finish the clip`,
});

// Clip length in seconds (5–60, Helix contract). Default 30 matches the
// Nightbot-ish "short highlight" feel and the API default.
let _durationS = (() => {
  const v = parseFloat(process.env.CLIP_DURATION_S ?? '');
  if (!Number.isFinite(v)) return 30;
  return Math.min(60, Math.max(5, v));
})();
config.register('clip', 'durationS', {
  label: 'Clip length (seconds)', type: 'number', min: 5, max: 60, step: 1, env: 'CLIP_DURATION_S',
  get: () => _durationS, set: v => { _durationS = v; },
  describe: () => `each clip is ${_durationS}s long`,
});

// Publish-poll cadence in ms. 2 s in production = a handful of GET /clips per
// accepted !clip, well under any Helix budget; exposed as a knob so the test
// suite (and impatient operators) can tighten it without a restart.
let _pollMs = (() => {
  const v = parseInt(process.env.CLIP_POLL_MS ?? '', 10);
  if (!Number.isFinite(v)) return 2000;
  return Math.min(30_000, Math.max(100, v));
})();
config.register('clip', 'pollMs', {
  label: 'Publish poll (ms)', type: 'number', min: 100, max: 30000, step: 100, env: 'CLIP_POLL_MS',
  get: () => _pollMs, set: v => { _pollMs = v; },
  describe: () => `checks every ${Math.round(_pollMs / 100) / 10}s whether the clip is up`,
});

// ── State ─────────────────────────────────────────────────────────────────────

const TRIGGER_RE = /^!clip\b/i;

/** Epoch ms of the last accepted (cooldown-passing) !clip — 0 = never. */
let _lastAcceptedAt = 0;
/** The username whose !clip is currently "in flight", for the nudge message. */
let _lastClipBy     = '';

let _chatReply = { twitch: null, youtube: null, youtubeSession: null };
let _twitch    = null;   // core twitch module (init context) — createClip etc.
let _streamInfo = null;  // live/offline state without a Helix round-trip

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Platform-appropriate reply sender for a pipeline message. Same contract as
 * add-commands' _replySender: YouTube replies target the stream the message
 * came from when we know it (videoId), else broadcast to every live session.
 * @returns {((text: string) => Promise<void>) | null}
 */
function _replySender(msg) {
  if (msg.platform === 'youtube' && msg.videoId && _chatReply.youtubeSession) {
    const videoId = msg.videoId;
    return (text) => _chatReply.youtubeSession(videoId, text);
  }
  return _chatReply[msg.platform] ?? null;
}

/**
 * True when the message author may bypass the cooldown (broadcaster / mod /
 * VIP on Twitch; the bot's own operator on YouTube has no badge tag, so the
 * mod bypass stays Twitch-only — YouTube chat carries no role metadata).
 * Twitch badges arrive on the pipeline message as `twitchBadges`
 * ("broadcaster/1,moderator/1,vip/0" — viewer-registry parses the same tag).
 */
function _isMod(msg) {
  if (msg.platform !== 'twitch') return false;
  const badges = String(msg.twitchBadges ?? '');
  return /(^|,)(broadcaster|moderator|vip)\//.test(badges);
}

/** Human "Xs ago" for the nudge message. */
function _secsAgo(ms) { return Math.max(1, Math.round(ms / 1000)); }

/**
 * Fire a chat reply without ever letting a throw or rejection escape — the
 * real chatReply senders are promise-wrapped in index.js, but plugins must
 * not assume it (a plain function returning undefined would turn
 * `send(...).catch(...)` into a TypeError inside the pipeline).
 */
function _safeSend(send, text) {
  if (!send) return;
  try {
    Promise.resolve(send(text)).catch(e => log.error('[clip] reply send failed:', e?.message ?? e));
  } catch (err) {
    log.error('[clip] reply send threw:', err?.message ?? err);
  }
}

/**
 * Run the clip pipeline for one accepted !clip invocation.
 *  1. createClip()  → Helix POST /clips (202, async) — get { id, edit_url }
 *  2. poll getClip(id) until the clip object appears (publish confirmed) or
 *     the timeout lapses (chat gets a "still processing" line, not silence)
 *  3. reply in the ORIGIN chat with the clip link (embed_url for clicky-
 *     clicky; url and embed_url are the same page for Twitch clips).
 *
 * All failures resolve to a chat line — the viewer never gets ghosted.
 *
 * @param {object} msg   the pipeline message (platform, username, videoId)
 * @returns {Promise<void>}
 */
async function _runClip(msg) {
  const name   = msg.username ?? 'someone';
  const send   = _replySender(msg);
  const label  = `[clip] !clip by ${name} (${msg.platform})`;

  if (!_twitch || typeof _twitch.createClip !== 'function') {
    log.error(`${label} — twitch module not in init context`);
    _safeSend(send, '⚠️ Clip command is not configured (twitch module missing).');
    return;
  }

  // Gate 1: live check. Avoids burning a Helix call + a confusing 404 when
  // the answer is already known locally. stream-info polls GET /streams —
  // no user token needed — so this works even before twitch-auth has run.
  if (_streamInfo && typeof _streamInfo.isLive === 'function' && !_streamInfo.isLive()) {
    log.info(`${label} — refused: stream is offline`);
    _safeSend(send, '🎬 The stream is not live — nothing to clip.');
    return;
  }

  try {
    log.info(`${label} — creating clip…`);
    const created = await _twitch.createClip({ duration: _durationS });
    if (!created?.id) throw new Error('Helix returned no clip id');

    // Poll for publish confirmation. 2 s cadence = a handful of GETs, well
    // under any Helix budget; stops the moment the clip shows up.
    const deadline = Date.now() + _publishTimeoutS * 1000;
    let clip = null;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, _pollMs));
      try {
        clip = await _twitch.getClip(created.id);
      } catch (err) {
        log.debug(`[clip] publish poll for ${created.id} failed: ${err.message}`);
      }
      if (clip?.url) break;
    }

    // Twitch chat: @name pings; YouTube chat has no mention syntax, so the
    // name is plain text there (and YouTube strips raw @s in many clients).
    const atName = msg.platform === 'twitch' ? `@${name}` : name;
    if (clip?.url) {
      log.info(`${label} — published: ${clip.url}`);
      _safeSend(send, `🎬 Clip saved for ${atName} → ${clip.url}`);
    } else {
      // Capture started but didn't confirm in time — don't post a dead link.
      log.warn(`${label} — clip ${created.id} not confirmed within ${_publishTimeoutS}s`);
      _safeSend(send, '🎬 Clip is still processing — check the channel page in a minute.');
    }
  } catch (err) {
    log.error(`${label} — clip failed: ${err.message}`);
    _safeSend(send, '🎬 Could not create the clip right now — the stream may be offline or clips are restricted.');
  }
}

// ── processMessage (chat pipeline) ─────────────────────────────────────────────

async function processMessage(msg) {
  if (!msg?.message) return { message: msg };
  const text = msg.message.trim();
  if (!text) return { message: msg };

  if (!TRIGGER_RE.test(text)) return { message: msg };

  // ── Cooldown gate (Nightbot-style, one shared window) ───────────────────
  const now = Date.now();
  const elapsed  = now - _lastAcceptedAt;
  const cooldownMs = _cooldownS * 1000;
  const send = _replySender(msg);

  if (_lastAcceptedAt !== 0 && elapsed < cooldownMs) {
    const remaining = _secsAgo(cooldownMs - elapsed);
    // Mods pass through: the streamer mid-hype must not be locked out by a
    // viewer's clip from 5 s ago. Everyone else gets the nudge — the same
    // shape as Nightbot's "command is on cooldown for X more seconds".
    if (!_isMod(msg)) {
      log.debug(`[clip] ${msg.username} hit the cooldown (${remaining}s left)`);
      if (send) {
        _safeSend(send,
          `🎬 ${_lastClipBy ? `@${_lastClipBy} already clipped ${_secsAgo(elapsed)}s ago` : 'A clip was just made'} — try again in ${remaining}s.`);
      }
      return { message: null }; // still a command — suppress from the mirror
    }
  }

  // ── Accept: reset the window, remember who clipped, run the pipeline ────
  _lastAcceptedAt = now;
  _lastClipBy     = msg.username ?? 'someone';

  // Fire-and-forget with its own catch: processMessage must resolve fast so
  // the chat pipeline never blocks on Helix (queue.pushMessage awaits it).
  // The reply sends happen inside _runClip via the sideEffect-style send(),
  // so the link lands in chat without ever re-entering the pipeline.
  _runClip(msg).catch(err => log.error('[clip] unexpected pipeline error:', err?.message ?? err));

  // Acknowledge immediately — clip encoding takes tens of seconds, and the
  // viewer should know their command registered (the link follows later).
  _safeSend(send, '🎬 Clipping this moment…');

  return { message: null }; // command invocation — suppress from the Discord mirror
}

// ── init / onChatReady ────────────────────────────────────────────────────────

function init(context) {
  _twitch     = context.twitch     ?? null;
  _streamInfo = context.streamInfo ?? null;
  if (!_twitch) {
    log.warn('[clip] twitch module not in init context — !clip will reply with an error');
  }
  if (!_streamInfo) {
    log.warn('[clip] streamInfo not in init context — offline gate relies on Helix 404 only');
  }
}

function onChatReady(chatReply) {
  _chatReply = chatReply;

  // Register !clip in the shared !commands listing (dynamic: this plugin
  // implements it; add-commands leaves the trigger alone) with no platform
  // restriction — it exists on BOTH platforms, per the issue.
  commandsList.registerCommand('!clip', 'Clip the live moment on Twitch (cooldown applies)', { dynamic: true });
  log.info('[clip] Ready. !clip registered on Twitch + YouTube.');
}

// ── Discord slash command (mods only — test the OAuth scope from Discord) ─────

const command = new SlashCommandBuilder()
  .setName('clip')
  .setDescription('Create a Twitch clip of the live moment (!clip for chat)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers);

async function handleInteraction(interaction) {
  await interaction.deferReply({ ephemeral: true });

  if (!_twitch || typeof _twitch.createClip !== 'function') {
    return interaction.editReply('⚠️ Twitch module not available — clips disabled.');
  }

  try {
    const created = await _twitch.createClip({ duration: _durationS });
    if (!created?.id) throw new Error('Helix returned no clip id');
    log.info(`[clip] /clip by ${interaction.user.tag} — ${created.id}`);

    // edit_url is the 24-hour editor link; the public page appears once
    // published. Show both so the mod can edit before it goes live.
    return interaction.editReply(
      `✅ Capture started — clip id \`${created.id}\`\n` +
      `Public page (once published): https://clips.twitch.tv/${created.id}\n` +
      (created.edit_url ? `Editor (24 h): <${created.edit_url}>` : '')
    );
  } catch (err) {
    log.error(`[clip] /clip by ${interaction.user.tag} failed:`, err.message);
    return interaction.editReply(`❌ Clip failed: ${err.message}\n` +
      'Is the stream live, and does the broadcaster token have `clips:edit`? (Re-run twitch_auth.js.)');
  }
}

// ── Export ─────────────────────────────────────────────────────────────────────

module.exports = {
  id: 'clip',
  command,
  handleInteraction,
  init,
  onChatReady,
  processMessage,

  // Plugin Map dependency edges (connection-mapping follow-up): the clip
  // path runs through twitch (createClip/getClip) and consults live state;
  // the reply path is the shared chatReply hub, like every chat responder.
  contextDeps: [
    { id: 'twitch',   label: 'createClip / getClip (Helix)' },
    { id: 'streamInfo', label: 'live gate', optional: true },
  ],

  // Test-only hooks (not part of the plugin contract) — let the test suite
  // drive cooldown + reply routing without a Twitch client or the network.
  _resetForTest() {
    _lastAcceptedAt = 0;
    _lastClipBy      = '';
  },
  _setTwitchForTest(mod)    { _twitch = mod; },
  _setStreamInfoForTest(si) { _streamInfo = si; },
  _setChatReplyForTest(cr)  { _chatReply = cr; },
  _stateForTest() { return { lastAcceptedAt: _lastAcceptedAt, lastClipBy: _lastClipBy, cooldownS: _cooldownS }; },
  _setCooldownForTest(sec)  { _cooldownS = sec; },
  _setPollMsForTest(ms)     { _pollMs = ms; },
};
