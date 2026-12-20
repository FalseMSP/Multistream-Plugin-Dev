'use strict';

/**
 * Plugin: clip (!clip command — issue #57)
 *
 * !clip on Twitch OR YouTube creates a Twitch clip of the live moment (Helix
 * POST /clips — YouTube has no public clip API) and posts the link back to
 * the chat the command came from. One shared global cooldown (Nightbot-style,
 * default 30 s; broadcaster/mod/VIP bypass). Requires the broadcaster token
 * scope `clips:edit` (see twitch_auth.js).
 */

const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const log           = require('../../logger');
const commandsList  = require('../commands-list');
const config        = require('../plugin-config');
const { replyFor, sendSafe, checkCooldown } = require('../shared/chat-reply');

// ── Live knobs ────────────────────────────────────────────────────────────────

const _num = (name, def, min, max) => {
  const v = parseFloat(process.env[name] ?? '');
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;
};

let _cooldownS = _num('CLIP_COOLDOWN_S', 30, 0, 3600);
let _durationS = _num('CLIP_DURATION_S', 30, 5, 60);
let _timeoutS  = _num('CLIP_PUBLISH_TIMEOUT_S', 45, 5, 120);
let _pollMs    = _num('CLIP_POLL_MS', 2000, 100, 30_000);

config.register('clip', 'cooldownS', {
  label: 'Clip cooldown (seconds)', type: 'number', min: 0, max: 3600, step: 5, env: 'CLIP_COOLDOWN_S',
  get: () => _cooldownS, set: v => { _cooldownS = v; },
  describe: () => `one clip per ${_cooldownS}s across both platforms`,
});
config.register('clip', 'durationS', {
  label: 'Clip length (seconds)', type: 'number', min: 5, max: 60, step: 1, env: 'CLIP_DURATION_S',
  get: () => _durationS, set: v => { _durationS = v; },
  describe: () => `each clip is ${_durationS}s long`,
});
config.register('clip', 'publishTimeoutS', {
  label: 'Publish wait (seconds)', type: 'number', min: 5, max: 120, step: 5, env: 'CLIP_PUBLISH_TIMEOUT_S',
  get: () => _timeoutS, set: v => { _timeoutS = v; },
  describe: () => `waits up to ${_timeoutS}s for Twitch to finish the clip`,
});
config.register('clip', 'pollMs', {
  label: 'Publish poll (ms)', type: 'number', min: 100, max: 30000, step: 100, env: 'CLIP_POLL_MS',
  get: () => _pollMs, set: v => { _pollMs = v; },
});

// ── State ─────────────────────────────────────────────────────────────────────

const TRIGGER_RE = /^!clip\b/i;
const _cooldowns = new Map();   // shared cooldown store (single 'clip' bucket)
let _lastClipBy  = '';

let _chatReply  = null;
let _twitch     = null;
let _streamInfo = null;

// ── Helpers ───────────────────────────────────────────────────────────────────

const _reply = (msg) => replyFor(_chatReply, msg);
const _secs  = (ms)  => Math.max(1, Math.round(ms / 1000));

// broadcaster/mod/VIP badges on the Twitch message; YouTube carries no role metadata
function _isMod(msg) {
  return msg.platform === 'twitch' && /(^|,)(broadcaster|moderator|vip)\//.test(String(msg.twitchBadges ?? ''));
}

async function _runClip(msg) {
  const name = msg.username ?? 'someone';
  const send = _reply(msg);
  const tag  = `[clip] !clip by ${name} (${msg.platform})`;

  if (!_twitch?.createClip) {
    log.error(`${tag} — twitch module not in init context`);
    sendSafe(send, log, '⚠️ Clip command is not configured (twitch module missing).');
    return;
  }
  // Local live check first — Helix 404s on offline channels anyway.
  if (_streamInfo?.isLive && !_streamInfo.isLive()) {
    log.info(`${tag} — refused: stream is offline`);
    sendSafe(send, log, '🎬 The stream is not live — nothing to clip.');
    return;
  }

  try {
    log.info(`${tag} — creating clip…`);
    const created = await _twitch.createClip({ duration: _durationS });
    if (!created?.id) throw new Error('Helix returned no clip id');

    // Clip creation is async (202): poll GET /clips until published.
    const deadline = Date.now() + _timeoutS * 1000;
    let clip = null;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, _pollMs));
      try { clip = await _twitch.getClip(created.id); } catch (e) {
        log.debug(`[clip] publish poll for ${created.id} failed: ${e.message}`);
      }
      if (clip?.url) break;
    }

    const atName = msg.platform === 'twitch' ? `@${name}` : name; // no @-mentions on YouTube
    if (clip?.url) {
      log.info(`${tag} — published: ${clip.url}`);
      sendSafe(send, log, `🎬 Clip saved for ${atName} → ${clip.url}`);
    } else {
      // Capture started but never confirmed — don't post a dead link.
      log.warn(`${tag} — clip ${created.id} not confirmed within ${_timeoutS}s`);
      sendSafe(send, log, '🎬 Clip is still processing — check the channel page in a minute.');
    }
  } catch (err) {
    log.error(`${tag} — clip failed: ${err.message}`);
    sendSafe(send, log, '🎬 Could not create the clip right now — the stream may be offline or clips are restricted.');
  }
}

// ── processMessage ─────────────────────────────────────────────────────────────

async function processMessage(msg) {
  const text = String(msg?.message ?? '').trim();
  if (!TRIGGER_RE.test(text)) return { message: msg };

  const send = _reply(msg);
  const { ok, remainingMs, sinceMs } = checkCooldown(_cooldowns, 'clip', _cooldownS * 1000, {
    bypass: _isMod(msg),
  });

  if (!ok) {
    const who = _lastClipBy ? `@${_lastClipBy} already clipped ${_secs(sinceMs)}s ago` : 'A clip was just made';
    log.debug(`[clip] ${msg.username} hit the cooldown (${_secs(remainingMs)}s left)`);
    sendSafe(send, log, `🎬 ${who} — try again in ${_secs(remainingMs)}s.`);
    return { message: null };
  }

  _lastClipBy = msg.username ?? 'someone';
  _runClip(msg).catch(err => log.error('[clip] unexpected pipeline error:', err?.message ?? err));
  sendSafe(send, log, '🎬 Clipping this moment…'); // encode takes tens of seconds — ack now, link follows
  return { message: null }; // command invocation — keep out of the Discord mirror
}

// ── init / onChatReady ────────────────────────────────────────────────────────

function init(context) {
  _twitch     = context.twitch     ?? null;
  _streamInfo = context.streamInfo ?? null;
  if (!_twitch)     log.warn('[clip] twitch module not in init context — !clip will reply with an error');
  if (!_streamInfo) log.warn('[clip] streamInfo not in init context — offline gate relies on Helix 404 only');
}

function onChatReady(chatReply) {
  _chatReply = chatReply;
  commandsList.registerCommand('!clip', 'Clip the live moment on Twitch (cooldown applies)', { dynamic: true });
  log.info('[clip] Ready. !clip registered on Twitch + YouTube.');
}

// ── Discord slash command (mods only) ─────────────────────────────────────────

const command = new SlashCommandBuilder()
  .setName('clip')
  .setDescription('Create a Twitch clip of the live moment (!clip for chat)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers);

async function handleInteraction(interaction) {
  await interaction.deferReply({ ephemeral: true });
  if (!_twitch?.createClip) {
    return interaction.editReply('⚠️ Twitch module not available — clips disabled.');
  }
  try {
    const created = await _twitch.createClip({ duration: _durationS });
    if (!created?.id) throw new Error('Helix returned no clip id');
    log.info(`[clip] /clip by ${interaction.user.tag} — ${created.id}`);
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

// ── Export ────────────────────────────────────────────────────────────────────

module.exports = {
  id: 'clip',
  command,
  handleInteraction,
  init,
  onChatReady,
  processMessage,

  contextDeps: [
    { id: 'twitch',     label: 'createClip / getClip (Helix)' },
    { id: 'streamInfo', label: 'live gate', optional: true },
  ],

  // Test hooks
  _resetForTest()            { _cooldowns.clear(); _lastClipBy = ''; },
  _setTwitchForTest(mod)     { _twitch = mod; },
  _setStreamInfoForTest(si)  { _streamInfo = si; },
  _setChatReplyForTest(cr)   { _chatReply = cr; },
  _stateForTest()            { return { lastClipBy: _lastClipBy, cooldownS: _cooldownS }; },
  _setCooldownForTest(sec)   { _cooldownS = sec; },
  _setPollMsForTest(ms)      { _pollMs = ms; },
};
