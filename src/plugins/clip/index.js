'use strict';

/**
 * Plugin: clip (!clip command — issue #57)
 *
 * !clip on Twitch OR YouTube creates a Twitch clip of the live moment (Helix
 * POST /clips — YouTube has no public clip API) and posts the link back to
 * the chat the command came from. One shared global cooldown (Nightbot-style,
 * default 30 s; broadcaster/mod/VIP bypass). Requires the broadcaster token
 * scope `clips:edit` (see twitch_auth.js).
 *
 * The link is delivered IMMEDIATELY: Helix returns the clip id the moment
 * capture starts, and the id IS the URL slug (https://clips.twitch.tv/<id>).
 * No publish polling — waiting for GET /clips to confirm was the reason the
 * link "never arrived" (a broken app-token path stalled every poll even
 * though the clip existed). Failure replies name the actual cause (missing
 * login, missing clips:edit scope, offline) instead of one generic line.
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

// Map a Helix/clip failure to a chat line that names the ACTUAL cause, so a
// broken setup is diagnosable from chat instead of one generic shrug. (The
// full error still goes to the log; chat gets the short, actionable version.)
function _clipErrorLine(err) {
  const msg = String(err?.message ?? err);
  if (/Missing User OAUTH Token/i.test(msg))
    return '🎬 Clips are not set up yet — the broadcaster needs to log in once (node twitch_auth.js, clips:edit).';
  if (/Twitch API 40[13]/.test(msg))
    return '🎬 The broadcaster login is missing/expired — re-run node twitch_auth.js to enable clips.';
  if (/403|clips:edit/i.test(msg))
    return '🎬 The broadcaster token lacks the clips:edit scope — re-run node twitch_auth.js.';
  if (/Twitch API 404/.test(msg) || /is not live|offline/i.test(msg))
    return '🎬 The stream is not live — nothing to clip.';
  if (/Could not resolve broadcaster ID/.test(msg))
    return '🎬 Clips are not configured — check TWITCH_CHANNELS / TWITCH_BROADCASTER_LOGIN.';
  return '🎬 Could not create the clip right now — the stream may be offline or clips are restricted.';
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

    // The clip id IS the URL slug — the link works the moment capture
    // starts. Deliver it immediately (Nightbot-style): no publish polling,
    // no dependence on GET /clips confirming, so the link can never go
    // missing behind a broken confirmation path again.
    const link = `https://clips.twitch.tv/${created.id}`;
    const atName = msg.platform === 'twitch' ? `@${name}` : name; // no @-mentions on YouTube
    log.info(`${tag} — clip created: ${link}${created.edit_url ? ` (editor: ${created.edit_url})` : ''}`);
    sendSafe(send, log, `🎬 Clip saved for ${atName} → ${link}`);
  } catch (err) {
    log.error(`${tag} — clip failed: ${err.message}`);
    sendSafe(send, log, _clipErrorLine(err));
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
    log.info(`[clip] /clip by ${interaction.user.tag} — https://clips.twitch.tv/${created.id}`);
    return interaction.editReply(
      `✅ Clip: https://clips.twitch.tv/${created.id}\n` +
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
    { id: 'twitch',     label: 'createClip (Helix POST /clips)' },
    { id: 'streamInfo', label: 'live gate', optional: true },
  ],

  // Test hooks
  _resetForTest()            { _cooldowns.clear(); _lastClipBy = ''; },
  _setTwitchForTest(mod)     { _twitch = mod; },
  _setStreamInfoForTest(si)  { _streamInfo = si; },
  _setChatReplyForTest(cr)   { _chatReply = cr; },
  _stateForTest()            { return { lastClipBy: _lastClipBy, cooldownS: _cooldownS }; },
  _setCooldownForTest(sec)   { _cooldownS = sec; },
};
