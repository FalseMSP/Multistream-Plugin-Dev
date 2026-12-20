'use strict';

/**
 * chat-overlay plugin
 *
 * Serves three transparent OBS browser-source overlays:
 * http://localhost:<OVERLAY_PORT>/yt_chat      — YouTube chat
 * http://localhost:<OVERLAY_PORT>/twitch_chat  — Twitch chat
 * http://localhost:<OVERLAY_PORT>/combined     — Both platforms interleaved
 *
 * Messages scroll upward, newest at the bottom.
 * Each platform has its own accent colour; combined shows both with per-platform colouring.
 *
 * Env vars (all optional):
 * CHAT_OVERLAY_MAX_MESSAGES   — max messages kept on screen (default: 30)
 * CHAT_OVERLAY_FONT_SIZE      — base font size in px (default: 16)
 * CHAT_OVERLAY_WIDTH          — widget width in px   (default: 420)
 * CHAT_OVERLAY_SHOW_LEVEL     — '0' hides the Lv badges (boot default only;
 *                               the runtime toggle persists to settings.json)
 */

const fs   = require('fs');
const path = require('path');
const { addRoute, registerSection, updateSection, broadcastEvent, registerOverlayPage } = require('../../overlay-server');
const dashboard = require('../../dashboard');
const bannedUsers = require('../../banned-users');
const log   = require('../../logger');
const userColors = require('../user-colors');
const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { buildSegments } = require('../../chat-emotes');

// Granted-gradient support for the serialized section renderers:
// browser-side code can't require user-colors, so the 'grad:<name>' → stops
// map travels INSIDE the render source. RENDER_GRADS is the exact statement
// to paste into each renderer (function-scoped `var`, no interpolation in
// the fn body needed — the paste happens on the .toString() output). A
// frozen snapshot at require time is correct: the gradient table is code,
// not runtime state.
const GRADS_JSON = JSON.stringify(
  Object.fromEntries(userColors.getGradients().map(g => [g.name, g.stops]))
);
const RENDER_GRADS = `var GRADS = ${GRADS_JSON};`;

/** The gradCss helper source pasted into serialized renderers.
 *  Unknown sentinels fall back to neutral #aaa — a 'grad:<name>' string must
 *  never leak into a CSS color (invalid → browser drops it → no color). */
const RENDER_GRADCSS = `function gradCss(c) {
  if (typeof c !== 'string' || c.slice(0, 5) !== 'grad:') return null;
  var stops = GRADS[c.slice(5).toLowerCase()];
  if (!stops) return 'color:#aaa';
  return 'background:linear-gradient(90deg,' + stops.join(',') + ');' +
    'background-size:300% 100%;-webkit-background-clip:text;background-clip:text;' +
    '-webkit-text-fill-color:transparent;animation:grad-color-slide 6s linear infinite';
}`;

// queue is injected via init(context) — see init() below.

// ─── Config ───────────────────────────────────────────────────────────────────

const MAX_MESSAGES = parseInt(process.env.CHAT_OVERLAY_MAX_MESSAGES ?? '30', 10);
const FONT_SIZE    = parseInt(process.env.CHAT_OVERLAY_FONT_SIZE    ?? '16', 10);
const WIDTH        = parseInt(process.env.CHAT_OVERLAY_WIDTH        ?? '420', 10);

const ACCENT = { youtube: '#FF0000', twitch: '#9146FF' };

// ─── State ────────────────────────────────────────────────────────────────────

const state = {
  youtube:  /** @type {ChatMessage[]} */ ([]),
  twitch:   /** @type {ChatMessage[]} */ ([]),
  combined: /** @type {ChatMessage[]} */ ([]),
};

/**
 * @typedef {{ id: number, platform: string, username: string, message: string, color: string, emotes: EmoteSegment[] }} ChatMessage
 *
 * @typedef {{ type: 'text',  text: string }}                          TextSegment
 * @typedef {{ type: 'emote', url: string,  alt: string }}             EmoteSegment
 * @typedef {TextSegment | EmoteSegment}                               Segment
 */

// Date.now() base (review W2): the overlay client's processedIds seen-set
// survives a bot restart via SSE replay; restarting the id counter at 0 made
// post-restart ids collide with pre-restart ones and drop messages.
let msgId = Date.now();

// ─── Level-badge toggle ───────────────────────────────────────────────────────
//
// The Lv badges come from the leveling plugin (msg.level). Operators can hide
// them on the OBS overlays:
//   • /overlay-levels mode:<show|hide> — Discord + dashboard command panel
//   • CHAT_OVERLAY_SHOW_LEVEL=0        — boot default
// The choice persists to settings.json (runtime state, gitignored) and rides
// on every section payload (showLevels), so connected OBS pages flip live
// without a browser-source refresh. The dashboard's own Live Chat column is
// NOT affected by this toggle — it always shows badges.

const SETTINGS_PATH = path.join(__dirname, 'settings.json');

let _showLevels = (process.env.CHAT_OVERLAY_SHOW_LEVEL ?? '1') !== '0';

function _loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
      if (typeof raw.showLevels === 'boolean') _showLevels = raw.showLevels;
      log.info(`[chat-overlay] Level badges ${_showLevels ? 'shown' : 'hidden'} (loaded from settings.json).`);
    }
  } catch (e) {
    log.error('[chat-overlay] Failed to load settings.json:', e.message);
  }
}

function _saveSettings() {
  try {
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify({ showLevels: _showLevels }, null, 2), 'utf8');
  } catch (e) {
    log.error('[chat-overlay] Failed to save settings.json:', e.message);
  }
}

function getShowLevels() { return _showLevels; }

/** Flip the badge toggle, persist it, and push it to every connected overlay page. */
function setShowLevels(show) {
  _showLevels = !!show;
  _saveSettings();
  _broadcastSections();
  log.info(`[chat-overlay] Level badges ${_showLevels ? 'SHOWN' : 'HIDDEN'} on OBS overlays.`);
}

/** Re-send the current section data (messages + showLevels flag) to all clients. */
function _broadcastSections() {
  updateSection('chat-overlay-youtube',  { messages: state.youtube,  showLevels: _showLevels });
  updateSection('chat-overlay-twitch',   { messages: state.twitch,   showLevels: _showLevels });
  updateSection('chat-overlay-combined', { messages: state.combined, showLevels: _showLevels });
}

// ── Ban purge (banned-users registry) ────────────────────────────────────────
// A banned viewer leaves NO trace in the OBS overlay (unlike the dashboard
// chat, which keeps their history crossed out). When a ban lands — Twitch IRC
// event, ytBan, dashboard modal, Discord /ban, repeat-ban — their messages
// are removed from every feed's state and a { type: 'purge' } event tells the
// live pages to drop the rows already rendered; future messages are dropped
// at the door in init()'s queue.onMessage. See src/banned-users.js.
function purgeBanned(username) {
  const lower = String(username ?? '').toLowerCase();
  if (!lower) return;
  let removed = 0;
  for (const key of ['youtube', 'twitch', 'combined']) {
    const before = state[key].length;
    state[key] = state[key].filter((m) => String(m.username ?? '').toLowerCase() !== lower);
    removed += before - state[key].length;
  }
  if (removed > 0) _broadcastSections();
  log.info(`[chat-overlay] Purged ${removed} message(s) from banned viewer "${lower}".`);
  // Tell the connected pages even when nothing was in state — rows already
  // on screen must go regardless.
  broadcastEvent({ type: 'purge', username: lower });
}

// settings.json wins over the env boot default when it exists.
_loadSettings();

// buildSegments/parseTwitchEmotesTag now live in ../../chat-emotes so the
// dashboard chat column can produce identical emote segments — see that
// module for the implementation.

function pushMessage(platform, username, message, color, emotesTag, ytEmotes, thirdPartyEmotes, level, levelColor, sourceId, memberTier, isMod, isVerified, paid, isFounder, isBroadcaster) {
  const segments = buildSegments(message, emotesTag, ytEmotes, thirdPartyEmotes);
  const entry = {
    id: ++msgId, platform, username, message, color: color ?? '', segments,
    level: level ?? null, levelColor: levelColor ?? null, sourceId: sourceId ?? null,
    // Member tier + badges (issues #28/#30) + paid highlight (issue #29).
    memberTier: memberTier ?? null, isMod: !!isMod, isVerified: !!isVerified, paid: !!paid,
    isFounder: !!isFounder, isBroadcaster: !!isBroadcaster,
  };

  const list = state[platform];
  list.push(entry);
  if (list.length > MAX_MESSAGES) list.splice(0, list.length - MAX_MESSAGES);
  updateSection(`chat-overlay-${platform}`, { messages: list, showLevels: _showLevels });

  state.combined.push(entry);
  if (state.combined.length > MAX_MESSAGES) state.combined.splice(0, state.combined.length - MAX_MESSAGES);
  updateSection('chat-overlay-combined', { messages: state.combined, showLevels: _showLevels });
}

// Self-delete (issue #24): drop the one message matching sourceId from every
// feed; rendered rows go via the 'msg-delete' event. Unlike a ban purge,
// only this message leaves the overlay.
function removeMessage(messageId) {
  if (messageId == null) return 0;
  let removed = 0;
  for (const key of ['youtube', 'twitch', 'combined']) {
    const before = state[key].length;
    state[key] = state[key].filter((m) => m.sourceId !== messageId);
    removed += before - state[key].length;
  }
  if (removed > 0) {
    _broadcastSections();
    broadcastEvent({ type: 'msg-delete', messageId });
    log.info(`[chat-overlay] Removed ${removed} row(s) for self-deleted message ${messageId}.`);
  }
  return removed;
}

// ─── Overlay sections ────────────────────────────────────────────────────────

for (const platform of ['youtube', 'twitch']) {
  const isYT = platform === 'youtube';
  const widgetOpts = {
    title: isYT ? 'YouTube Chat' : 'Twitch Chat',
    order: isYT ? 10 : 11,
    icon: isYT
      ? `<svg viewBox="0 0 22 22" xmlns="http://www.w3.org/2000/svg"><rect width="22" height="22" rx="5" fill="#FF0000"/><polygon points="9,7 16,11 9,15" fill="#fff"/></svg>`
      : `<svg viewBox="0 0 22 22" xmlns="http://www.w3.org/2000/svg"><rect width="22" height="22" rx="5" fill="#9146FF"/><rect x="6" y="5" width="10" height="8" rx="1" fill="#fff"/><rect x="8" y="15" width="3" height="2" fill="#fff"/><rect x="11" y="15" width="3" height="2" fill="#fff"/></svg>`,
    render: (function render(data, el, esc, { badge }) {
      const count = data?.messages?.length ?? 0;
      badge.textContent = count + ' msgs';
      el.style.cssText = 'padding:8px 12px;font-family:monospace;font-size:12px;';
      // Tier-coloured badge (leveling stamps m.levelColor; legacy gold fallback)
      function lvBadge(m) {
        var c = m.levelColor || '#ffd166';
        var h = String(c).replace('#', '');
        if (h.length === 3) h = h.replace(/./g, '$&$&');
        var n = parseInt(h, 16);
        var rgb = isNaN(n) ? '255,209,102' : (n >> 16) + ',' + ((n >> 8) & 255) + ',' + (n & 255);
        return '<span style="font-size:10px;color:' + c + ';background:rgba(' + rgb + ',0.12);border:1px solid rgba(' + rgb + ',0.35);border-radius:3px;padding:0 3px;margin-left:2px">Lv ' + esc(String(m.level)) + '</span>';
      }
      // Supporter / mod / verified badges (issue #30, Twitch iconography) —
      // inline SVGs, tier-coloured, LEFT of the username. Founder swaps the
      // star for the crown (founders read as T3); the creator gets the gold
      // broadcaster camera instead (and no mod sword — the camera says it).
      var SUB_STAR = '<path d="M8 0l1.2 2.6L11.5 1.3 11 4.3l3-.6-1.4 2.4 3 1.4-2.7 1.4 1.6 2.3-3-.4.2 3-2.4-1.6L8 15l-1.3-2.8-2.4 1.6.2-3-3 .4 1.6-2.3L.4 7.5l3-1.4L2 3.7l3 .6L4.5 1.3 6.8 2.6z"/>';
      var CROWN = '<path d="M1.5 4l2.8 2L8 1.5 11.7 6l2.8-2-1 7.2a1.5 1.5 0 0 1-1.5 1.3H4a1.5 1.5 0 0 1-1.5-1.3zM4 13.6h8v1a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/>';
      var CAM = '<path d="M10.5 5.5l3.2-1.8a.8.8 0 0 1 1.3.7v7.2a.8.8 0 0 1-1.3.7l-3.2-1.8V12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h7.5a1 1 0 0 1 1 1zM3 5v6h5.5V5z"/>';
      var SWORD = '<path d="M13.7 1.5l.8.8-6.2 6.2.9.9-1.5 1.5-.9-.9-2 2a1 1 0 0 1-1.4 0l-.5-.5-1.4 3 3-1.4-.5-.5a1 1 0 0 1 0-1.4l2-2-.9-.9L6.6 6l.9.9z"/>';
      var CHECK = '<path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0zm3.3 5.3a1 1 0 0 0-1.4 0L6.8 8.4 5.4 7a1 1 0 1 0-1.4 1.4l2.1 2.1a1 1 0 0 0 1.4 0l4.5-4.5a1 1 0 0 0 0-1.4z" fill-rule="evenodd"/>';
      var SHIELD = '<path d="M8 0l6 2.2v4.2c0 3.9-2.6 7.4-6 9.6-3.4-2.2-6-5.7-6-9.6V2.2zM8 2.4L3.8 3.9v2.6c0 2.8 1.7 5.4 4.2 7.1 2.5-1.7 4.2-4.3 4.2-7.1V3.9z" fill-rule="evenodd"/>';
      function icon(path, color, title) {
        return '<svg viewBox="0 0 16 16" width="12" height="12" fill="' + color + '" style="vertical-align:-2px;margin-right:2px" aria-hidden="true"><title>' + esc(title) + '</title>' + path + '</svg>';
      }
      function badges(m) {
        var out = '';
        if (m.isBroadcaster) {
          out += icon(CAM, '#ffd166', 'Broadcaster — Tier 3');
        } else if (m.memberTier) {
          var col = m.memberTier >= 3 ? '#ffd166' : (m.memberTier === 2 ? '#c0c0c0' : '#b9bbbe');
          out += icon(m.isFounder ? CROWN : (m.platform === 'youtube' ? SHIELD : SUB_STAR), col,
            (m.isFounder ? 'Founder' : (m.platform === 'youtube' ? 'Channel member' : 'Subscriber')) + ' — Tier ' + m.memberTier);
        }
        if (m.isMod && !m.isBroadcaster) out += icon(SWORD, '#00ff7f', 'Moderator');
        if (m.isVerified) out += icon(CHECK, '#7ec8ff', 'Verified');
        return out;
      }
      // Username: rainbow for paid supers (#29) and T3 "!color rainbow"
      // (#27) — same gradient as the overlay pages; plain colour otherwise.
      // Granted gradient colors ('grad:<name>', gifted via the plugin map)
      // render through the same clip+slide treatment; gradCss + its GRADS
      // table are pasted into this serialized source at registration time
      // (browser-side code can't require user-colors).
      function nameStyle(m) {
        if (m.paid || m.color === 'rainbow') {
          return 'background:linear-gradient(90deg,#ff5f6d,#ffc371,#7ee8a2,#7ec8ff,#b084ff,#ff5f6d);' +
            'background-size:300% 100%;-webkit-background-clip:text;background-clip:text;' +
            '-webkit-text-fill-color:transparent;animation:paid-rainbow-slide 3s linear infinite';
        }
        var gcss = gradCss(m.color);
        if (gcss) return gcss;
        return 'color:' + (m.color || '#aaa');
      }
      const last = data?.messages?.slice(-3) ?? [];
      if (!last.length) { el.textContent = 'No messages yet.'; return; }
      el.innerHTML = last.map(m =>
        '<div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' +
        badges(m) +
        '<b style="' + nameStyle(m) + '">' + esc(m.username) + '</b>' +
        ((data.showLevels !== false && m.level) ? lvBadge(m) : '') +
        ': ' + esc(m.message) + '</div>'
      ).join('') + '<div style="margin-top:6px;font-size:10px;color:#5a5a6a">Full feed → chat column →</div>';
    }).toString(),
  };
  // Paste the granted-gradient helpers into the serialized source, right
  // after the opening brace so they're in scope for the name style helper.
  widgetOpts.render = widgetOpts.render.replace(
    'function render(data, el, esc, { badge }) {',
    'function render(data, el, esc, { badge }) {\n' + RENDER_GRADS + '\n' + RENDER_GRADCSS
  );
  registerSection(`chat-overlay-${platform}`, { ...widgetOpts, source: 'zchat-overlay' });
  dashboard.registerWidget(`chat-overlay-${platform}`, widgetOpts);
  updateSection(`chat-overlay-${platform}`, { messages: [], showLevels: _showLevels });
}

const combinedOpts = {
  title: 'Combined Chat',
  order: 12,
  icon: `<svg viewBox="0 0 22 22" xmlns="http://www.w3.org/2000/svg"><rect width="22" height="22" rx="5" fill="#333"/><rect x="3" y="3" width="7" height="7" rx="1" fill="#FF0000"/><rect x="12" y="3" width="7" height="7" rx="1" fill="#9146FF"/><rect x="3" y="12" width="16" height="2" rx="1" fill="#fff" opacity="0.5"/><rect x="3" y="16" width="10" height="2" rx="1" fill="#fff" opacity="0.3"/></svg>`,
    render: (function render(data, el, esc, { badge }) {
      const count = data?.messages?.length ?? 0;
      badge.textContent = count + ' msgs';
      el.style.cssText = 'padding:8px 12px;font-family:monospace;font-size:12px;';
      // Tier-coloured badge (leveling stamps m.levelColor; legacy gold fallback)
      function lvBadge(m) {
        var c = m.levelColor || '#ffd166';
        var h = String(c).replace('#', '');
        if (h.length === 3) h = h.replace(/./g, '$&$&');
        var n = parseInt(h, 16);
        var rgb = isNaN(n) ? '255,209,102' : (n >> 16) + ',' + ((n >> 8) & 255) + ',' + (n & 255);
        return '<span style="font-size:10px;color:' + c + ';background:rgba(' + rgb + ',0.12);border:1px solid rgba(' + rgb + ',0.35);border-radius:3px;padding:0 3px;margin-left:2px">Lv ' + esc(String(m.level)) + '</span>';
      }
      // Supporter / mod / verified badges (issue #30, Twitch iconography) —
      // same icon set as the per-platform widget, LEFT of the username;
      // creator gets the gold broadcaster camera (no mod sword).
      var SUB_STAR = '<path d="M8 0l1.2 2.6L11.5 1.3 11 4.3l3-.6-1.4 2.4 3 1.4-2.7 1.4 1.6 2.3-3-.4.2 3-2.4-1.6L8 15l-1.3-2.8-2.4 1.6.2-3-3 .4 1.6-2.3L.4 7.5l3-1.4L2 3.7l3 .6L4.5 1.3 6.8 2.6z"/>';
      var CROWN = '<path d="M1.5 4l2.8 2L8 1.5 11.7 6l2.8-2-1 7.2a1.5 1.5 0 0 1-1.5 1.3H4a1.5 1.5 0 0 1-1.5-1.3zM4 13.6h8v1a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/>';
      var CAM = '<path d="M10.5 5.5l3.2-1.8a.8.8 0 0 1 1.3.7v7.2a.8.8 0 0 1-1.3.7l-3.2-1.8V12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h7.5a1 1 0 0 1 1 1zM3 5v6h5.5V5z"/>';
      var SWORD = '<path d="M13.7 1.5l.8.8-6.2 6.2.9.9-1.5 1.5-.9-.9-2 2a1 1 0 0 1-1.4 0l-.5-.5-1.4 3 3-1.4-.5-.5a1 1 0 0 1 0-1.4l2-2-.9-.9L6.6 6l.9.9z"/>';
      var CHECK = '<path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0zm3.3 5.3a1 1 0 0 0-1.4 0L6.8 8.4 5.4 7a1 1 0 1 0-1.4 1.4l2.1 2.1a1 1 0 0 0 1.4 0l4.5-4.5a1 1 0 0 0 0-1.4z" fill-rule="evenodd"/>';
      var SHIELD = '<path d="M8 0l6 2.2v4.2c0 3.9-2.6 7.4-6 9.6-3.4-2.2-6-5.7-6-9.6V2.2zM8 2.4L3.8 3.9v2.6c0 2.8 1.7 5.4 4.2 7.1 2.5-1.7 4.2-4.3 4.2-7.1V3.9z" fill-rule="evenodd"/>';
      function icon(path, color, title) {
        return '<svg viewBox="0 0 16 16" width="12" height="12" fill="' + color + '" style="vertical-align:-2px;margin-right:2px" aria-hidden="true"><title>' + esc(title) + '</title>' + path + '</svg>';
      }
      function badges(m) {
        var out = '';
        if (m.isBroadcaster) {
          out += icon(CAM, '#ffd166', 'Broadcaster — Tier 3');
        } else if (m.memberTier) {
          var col = m.memberTier >= 3 ? '#ffd166' : (m.memberTier === 2 ? '#c0c0c0' : '#b9bbbe');
          out += icon(m.isFounder ? CROWN : (m.platform === 'youtube' ? SHIELD : SUB_STAR), col,
            (m.isFounder ? 'Founder' : (m.platform === 'youtube' ? 'Channel member' : 'Subscriber')) + ' — Tier ' + m.memberTier);
        }
        if (m.isMod && !m.isBroadcaster) out += icon(SWORD, '#00ff7f', 'Moderator');
        if (m.isVerified) out += icon(CHECK, '#7ec8ff', 'Verified');
        return out;
      }
      // Username: rainbow for paid supers (#29) and T3 "!color rainbow"
      // (#27) — same gradient as the overlay pages; plain colour otherwise.
      // Granted gradients ('grad:<name>') render through gradCss() too —
      // helpers pasted into the serialized source below (browser-side).
      function nameStyle(m) {
        if (m.paid || m.color === 'rainbow') {
          return 'background:linear-gradient(90deg,#ff5f6d,#ffc371,#7ee8a2,#7ec8ff,#b084ff,#ff5f6d);' +
            'background-size:300% 100%;-webkit-background-clip:text;background-clip:text;' +
            '-webkit-text-fill-color:transparent;animation:paid-rainbow-slide 3s linear infinite';
        }
        var gcss = gradCss(m.color);
        if (gcss) return gcss;
        return 'color:' + (m.color || '#aaa');
      }
      const last = data?.messages?.slice(-3) ?? [];
      if (!last.length) { el.textContent = 'No messages yet.'; return; }
      el.innerHTML = last.map(m =>
        '<div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' +
        badges(m) +
        '<b style="' + nameStyle(m) + '">' + esc(m.username) + '</b>' +
        ((data.showLevels !== false && m.level) ? lvBadge(m) : '') +
        ' [' + esc(m.platform) + ']: ' + esc(m.message) + '</div>'
      ).join('') + '<div style="margin-top:6px;font-size:10px;color:#5a5a6a">Full feed → chat column →</div>';
    }).toString(),
};
// Paste granted-gradient helpers into the serialized combined renderer too.
combinedOpts.render = combinedOpts.render.replace(
  'function render(data, el, esc, { badge }) {',
  'function render(data, el, esc, { badge }) {\n' + RENDER_GRADS + '\n' + RENDER_GRADCSS
);
registerSection('chat-overlay-combined', { ...combinedOpts, source: 'zchat-overlay' });
dashboard.registerWidget('chat-overlay-combined', combinedOpts);
updateSection('chat-overlay-combined', { messages: [], showLevels: _showLevels });

// ─── HTML builder ─────────────────────────────────────────────────────────────

function buildPage(mode) {
  const isCombined = mode === 'combined';
  const title      = isCombined ? 'Combined Chat Overlay' : (mode === 'youtube' ? 'YouTube' : 'Twitch') + ' Chat Overlay';
  const accentHex  = isCombined ? '#ffffff' : ACCENT[mode];
  const sseId      = isCombined ? 'chat-overlay-combined' : `chat-overlay-${mode}`;

  return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${title}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap">
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  html, body {
    background: transparent;
    width: ${WIDTH}px;
    height: 100%;
    overflow: hidden;
    font-family: 'Inter', sans-serif;
    font-size: ${FONT_SIZE}px;
  }

  #feed {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    gap: 5px;
    padding: 8px;
    width: 100%;
    
    /* FIX: Force absolute positioning to lock the feed container to the absolute bottom of the OBS window */
    position: absolute;
    bottom: 0;
    left: 0;
  }

  .msg {
    display: flex;
    align-items: flex-start;
    gap: 5px;
    animation: fadeSlideIn 0.25s ease;
    max-width: 100%;
    overflow: hidden;
    transition:
      opacity 0.8s ease,
      transform 0.8s ease;
  }

  .msg.fade-out {
    opacity: 0;
    transform: translateY(-10px);
  }

  @keyframes fadeSlideIn {
    from { opacity: 0; transform: translateY(6px); }
    to   { opacity: 1; transform: translateY(0);   }
  }

  .username {
    flex-shrink: 0;
    font-weight: 700;
    font-size: 1em;
    color: ${accentHex};
    text-shadow: 0 0 8px ${accentHex}88, 0 1px 3px rgba(0,0,0,0.9);
  }

  /* Chat level badge — base shape + legacy gold fallback; the tier colour
     (leveling stamps msg.levelColor) overrides these inline per message */
  .level-badge {
    flex-shrink: 0;
    font-size: 0.68em;
    font-weight: 700;
    line-height: 1.4;
    color: #ffd166;
    background: rgba(255, 209, 102, 0.12);
    border: 1px solid rgba(255, 209, 102, 0.35);
    border-radius: 4px;
    padding: 0 5px;
    margin-top: 1px;
    text-shadow: 0 1px 3px rgba(0,0,0,0.9);
  }

  /* ── Membership / paid styling (issues #28 / #29 / #30) ────────────────── */

  /* Supporter badges (issue #30, Twitch iconography): inline-SVG Twitch sub
     star / founder crown / moderator sword / verified check, tier-coloured
     (gray T1, silver T2, gold T3); YouTube members keep their shield glyph.
     Rendered LEFT of the username — the slot Twitch chat itself uses. */
  .member-badge, .mod-badge, .verified-badge {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    line-height: 1;
    width: 1.05em;
    height: 1.05em;
    margin-right: 3px;
    margin-top: 1px;
  }
  .member-badge svg, .mod-badge svg, .verified-badge svg {
    width: 1.05em; height: 1.05em; display: block;
    filter: drop-shadow(0 1px 2px rgba(0,0,0,0.9));
  }
  .member-badge            { color: #b9bbbe; }
  .member-badge.tier-2     { color: #c0c0c0; }
  .member-badge.tier-3     { color: #ffd166; }
  .mod-badge               { color: #00ff7f; }
  .verified-badge          { color: #7ec8ff; }

  /* Paid messages (issue #29): supers get a moving rainbow gradient on the
     username — "money in chat" should be impossible to miss. */
  .username.paid-rainbow {
    background: linear-gradient(90deg, #ff5f6d, #ffc371, #7ee8a2, #7ec8ff, #b084ff, #ff5f6d);
    background-size: 300% 100%;
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    -webkit-text-fill-color: transparent;
    /* The base .username rule shadows every name; on transparent
       gradient-clipped glyphs that shadow renders THROUGH the rainbow and
       muddies it (dark halo). The dashboard's rainbow looks crisp because
       its usernames carry no shadow — match that here. */
    text-shadow: none;
    animation: rainbow-slide 3s linear infinite;
  }
  @keyframes rainbow-slide {
    from { background-position: 0% 0%; }
    to   { background-position: 300% 0%; }
  }

  /* Granted gradient name colors ('grad:<name>' sentinels from user-colors,
     streamer-gifted via the plugin map): the per-gradient background + clip
     arrive inline from gradCss(); this class supplies the shared pace and
     keyframes (the .username base shadow would render through the
     gradient-clipped glyphs, so it's cleared inline — same reason as
     paid-rainbow's text-shadow: none). */
  .username.grad-name {
    color: transparent;
    animation: grad-color-slide 6s linear infinite;
  }
  @keyframes grad-color-slide {
    from { background-position: 0% 0%; }
    to   { background-position: 300% 0%; }
  }

  /* Tier-2+ members (issue #28): no row tint on the overlay — the red
     highlight washed out the animated rainbow usernames (paid supers +
     T3 !color rainbow) in the combined feed. The dashboard chat column
     keeps the tint; here the tier-coloured supporter badge left of the
     username is the highlight. */

  .separator {
    flex-shrink: 0;
    color: rgba(255,255,255,0.4);
    font-size: 1em;
  }

  .text {
    color: #f0f0f0;
    font-size: 1em;
    text-shadow: 0 1px 3px rgba(0,0,0,0.9);
    display: inline-flex;
    align-items: center;
    gap: 2px;
    flex-wrap: wrap;
    word-break: break-word;
    min-width: 0;
  }

  .emote {
    display: inline-block;
    height: 1.6em;
    width: auto;
    vertical-align: middle;
    flex-shrink: 0;
  }
</style>
</head>
<body>
<div id="feed"></div>

<script>
(function () {
  var feed      = document.getElementById('feed');
  var MAX       = ${MAX_MESSAGES};
  var SSE_ID    = '${sseId}';
  var COMBINED  = ${isCombined};
  var ACCENTS   = { youtube: '#FF0000', twitch: '#9146FF' };
  var TIMEOUT_MS = 20000; // 20 seconds per message
  // Level-badge toggle (/overlay-levels). Boot default baked in; every
  // section payload carries the current value so this flips live.
  var SHOW_LEVELS = ${_showLevels};
  // Granted gradient colors ('grad:<name>', streamer-gifted): the gradient
  // table is baked into the page source at build time — the browser has no
  // access to user-colors' module.
  var GRADS = ${GRADS_JSON};
  function gradCss(c) {
    if (typeof c !== 'string' || c.slice(0, 5) !== 'grad:') return null;
    var stops = GRADS[c.slice(5).toLowerCase()];
    if (!stops) return 'color:#aaa'; // unknown sentinel → neutral, never leak
    return 'background:linear-gradient(90deg,' + stops.join(',') + ');' +
      'background-size:300% 100%;-webkit-background-clip:text;background-clip:text;' +
      '-webkit-text-fill-color:transparent;text-shadow:none;' +
      'animation:grad-color-slide 6s linear infinite';
  }

  // Track message IDs we have already processed in this session
  var processedIds = {};

  // '#7ec8ff' → '126,200,255' — lets the level badge derive its translucent
  // background/border from the tier colour the leveling plugin stamps.
  function lvRgb(hex) {
    var h = String(hex || '').replace('#', '');
    if (h.length === 3) h = h.replace(/./g, '$&$&');
    var n = parseInt(h, 16);
    if (isNaN(n)) return '255,209,102'; // legacy gold
    return (n >> 16) + ',' + ((n >> 8) & 255) + ',' + (n & 255);
  }

  function handleIncomingMessage(msg) {
    // If we've already seen and rendered this exact message ID, ignore it completely
    if (processedIds[msg.id]) {
      return;
    }
    processedIds[msg.id] = true;

    var row = document.createElement('div');
    row.className = 'msg';
    row.dataset.id = msg.id;
    // Lowercased so the purge event (banned-users registry) can find rows.
    row.dataset.username = String(msg.username || '').toLowerCase();
    if (msg.sourceId != null) row.dataset.sid = String(msg.sourceId);

    // Once the entrance animation completes, remove it so the transition
    // can properly animate opacity/transform on fade-out
    row.addEventListener('animationend', function () {
      row.style.animation = 'none';
    }, { once: true });

    // Supporter badges (issue #30, Twitch iconography) — inline SVGs in
    // Twitch's badge style, tier-coloured via the CSS class (currentColor):
    // sub star (Twitch) / founder crown / broadcaster camera / moderator
    // sword / verified check; YouTube members keep their shield glyph.
    // Rendered LEFT of the username, the slot Twitch chat itself uses.
    var SUB_STAR       = '<path d="M8 0l1.2 2.6L11.5 1.3 11 4.3l3-.6-1.4 2.4 3 1.4-2.7 1.4 1.6 2.3-3-.4.2 3-2.4-1.6L8 15l-1.3-2.8-2.4 1.6.2-3-3 .4 1.6-2.3L.4 7.5l3-1.4L2 3.7l3 .6L4.5 1.3 6.8 2.6z"/>';
    var FOUNDER_CROWN  = '<path d="M1.5 4l2.8 2L8 1.5 11.7 6l2.8-2-1 7.2a1.5 1.5 0 0 1-1.5 1.3H4a1.5 1.5 0 0 1-1.5-1.3zM4 13.6h8v1a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/>';
    var BROADCAST_CAM  = '<path d="M10.5 5.5l3.2-1.8a.8.8 0 0 1 1.3.7v7.2a.8.8 0 0 1-1.3.7l-3.2-1.8V12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h7.5a1 1 0 0 1 1 1zM3 5v6h5.5V5z"/>';
    var MOD_SWORD      = '<path d="M13.7 1.5l.8.8-6.2 6.2.9.9-1.5 1.5-.9-.9-2 2a1 1 0 0 1-1.4 0l-.5-.5-1.4 3 3-1.4-.5-.5a1 1 0 0 1 0-1.4l2-2-.9-.9L6.6 6l.9.9zM4.5 12.9l-.7.7a1.6 1.6 0 0 1-2.3-2.3l.7-.7z"/>';
    var VERIFIED_CHECK = '<path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0zm3.3 5.3a1 1 0 0 0-1.4 0L6.8 8.4 5.4 7a1 1 0 1 0-1.4 1.4l2.1 2.1a1 1 0 0 0 1.4 0l4.5-4.5a1 1 0 0 0 0-1.4z" fill-rule="evenodd"/>';
    var YT_SHIELD      = '<path d="M8 0l6 2.2v4.2c0 3.9-2.6 7.4-6 9.6-3.4-2.2-6-5.7-6-9.6V2.2zM8 2.4L3.8 3.9v2.6c0 2.8 1.7 5.4 4.2 7.1 2.5-1.7 4.2-4.3 4.2-7.1V3.9z" fill-rule="evenodd"/>';
    function badgeEl(cls, title, path) {
      var el = document.createElement('span');
      el.className = cls;
      el.title = title;
      el.innerHTML = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' + path + '</svg>';
      return el;
    }
    // The creator gets the broadcaster camera (tier-3 gold) INSTEAD of the
    // sub star — and the mod sword is suppressed for them (Twitch itself
    // never shows a broadcaster a mod badge; the camera already says it).
    if (msg.isBroadcaster) {
      row.appendChild(badgeEl('member-badge tier-3', 'Broadcaster — Tier 3', BROADCAST_CAM));
    } else if (msg.memberTier) {
      row.appendChild(badgeEl(
        'member-badge' + (msg.memberTier >= 2 ? ' tier-' + msg.memberTier : ''),
        (msg.isFounder ? 'Founder' : (msg.platform === 'youtube' ? 'Channel member' : 'Subscriber')) + ' — Tier ' + msg.memberTier,
        msg.isFounder ? FOUNDER_CROWN : (msg.platform === 'youtube' ? YT_SHIELD : SUB_STAR)
      ));
    }
    if (msg.isMod && !msg.isBroadcaster) row.appendChild(badgeEl('mod-badge', 'Moderator', MOD_SWORD));
    if (msg.isVerified)  row.appendChild(badgeEl('verified-badge', 'Verified', VERIFIED_CHECK));

    var nameEl = document.createElement('span');
    nameEl.className = 'username';
    // Paid messages (issue #29) and "!color rainbow" T3 supporters (#27):
    // animated rainbow gradient on the username. Granted gradient colors
    // ('grad:<name>', streamer-gifted via the plugin map) get the same
    // clip+slide treatment; the stops live in window.GRADS (injected into
    // the page source at build time).
    var rainbow = msg.paid || msg.color === 'rainbow';
    if (rainbow) nameEl.classList.add('paid-rainbow');
    var gcss = (!rainbow && typeof msg.color === 'string' && msg.color.slice(0, 5) === 'grad:')
      ? gradCss(msg.color) : null;
    if (gcss) { nameEl.className = 'username grad-name'; nameEl.style.cssText = gcss; }
    var nameColor = msg.color || (COMBINED ? (ACCENTS[msg.platform] || '#ffffff') : null);
    if (nameColor && nameColor !== 'rainbow' && !rainbow && !gcss) {
      nameEl.style.color = nameColor;
      nameEl.style.textShadow = '0 0 8px ' + nameColor + '88, 0 1px 3px rgba(0,0,0,0.9)';
    }
    nameEl.textContent = msg.username;

    // Tier-2+ members (issue #28): on the overlay the supporter badge on
    // the left (silver star / gold crown / gold camera) is the highlight —
    // no row tint here, it washed out the animated rainbow usernames
    // (paid supers + T3 !color rainbow). The dashboard keeps the tint.

    // Level badge (leveling plugin stamps msg.level + msg.levelColor) — sits
    // between the username and the message separator. Toggleable via
    // /overlay-levels. The colour climbs the leveling tier ladder (gray →
    // light blue → green → blue → orange → red at L100+); the CSS class keeps
    // the legacy gold as a fallback for messages without a stamped colour.
    if (SHOW_LEVELS && msg.level != null) {
      var levelEl = document.createElement('span');
      levelEl.className = 'level-badge';
      levelEl.textContent = 'Lv ' + msg.level;
      if (msg.levelColor) {
        var rgb = lvRgb(msg.levelColor);
        levelEl.style.cssText = 'color:' + msg.levelColor +
          ';background:rgba(' + rgb + ',0.12)' +
          ';border:1px solid rgba(' + rgb + ',0.35)';
      }
      row.appendChild(levelEl);
    }

    var sep = document.createElement('span');
    sep.className = 'separator';
    sep.textContent = ':';

    var textEl = document.createElement('span');
    textEl.className = 'text';

    var segments = msg.segments;
    if (Array.isArray(segments) && segments.length) {
      for (var i = 0; i < segments.length; i++) {
        var seg = segments[i];
        if (seg.type === 'emote') {
          var img = document.createElement('img');
          img.src = seg.url;
          img.alt = seg.alt || '';
          img.title = seg.alt || '';
          img.className = 'emote';
          textEl.appendChild(img);
        } else {
          textEl.appendChild(document.createTextNode(seg.text));
        }
      }
    } else {
      textEl.textContent = msg.message;
    }

    row.appendChild(nameEl);
    row.appendChild(sep);
    row.appendChild(textEl);
    feed.appendChild(row);

    // Strictly individual timer tied only to this exact DOM node instance
    setTimeout(function() {
      row.classList.add('fade-out');
      setTimeout(function() {
        if (row.parentNode === feed) {
          feed.removeChild(row);
        }
      }, 500);
    }, TIMEOUT_MS);

    // Safety fallback layout cap
    while (feed.children.length > MAX) {
      const first = feed.firstChild;

      if (!first.classList.contains('fade-out')) {
        first.classList.add('fade-out');

        setTimeout(() => {
          if (first.parentNode === feed) {
            feed.removeChild(first);
          }
        }, 500);
      } else {
        break;
      }
    }
  }

  function connect() {
    var es = new EventSource('/sse');
    es.onmessage = function (e) {
      try {
        var msg = JSON.parse(e.data);
        if (msg.type === 'section' && msg.id === SSE_ID && msg.data && Array.isArray(msg.data.messages)) {
          // Pick up live toggle changes (/overlay-levels) before rendering.
          if (typeof msg.data.showLevels === 'boolean') SHOW_LEVELS = msg.data.showLevels;
          // Process the messages array sequentially
          msg.data.messages.forEach(handleIncomingMessage);
        } else if (msg.type === 'purge' && msg.username) {
          // Banned-users registry: a banned viewer must leave NO trace —
          // drop every row they already have on screen (the feed is
          // append-only, and processedIds would skip a re-sent snapshot).
          purgeUsername(msg.username);
        } else if (msg.type === 'msg-delete' && msg.messageId != null) {
          removeMessageRow(String(msg.messageId));
        }
      } catch (_) {}
    };
    es.onerror = function () { es.close(); setTimeout(connect, 2000); };
  }

  // Remove all rendered rows belonging to a (lowercased) username.
  function purgeUsername(username) {
    var lower = String(username || '').toLowerCase();
    var rows = feed.querySelectorAll('.msg');
    for (var i = rows.length - 1; i >= 0; i--) {
      if ((rows[i].dataset.username || '').toLowerCase() === lower) rows[i].remove();
    }
  }

  // Drop the one row matching a self-deleted message (issue #24).
  function removeMessageRow(messageId) {
    var rows = feed.querySelectorAll('.msg');
    for (var i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i].dataset.sid || '') === messageId) rows[i].remove();
    }
  }

  connect();
})();
</script>
</body>
</html>`;
}

// ─── Routes ───────────────────────────────────────────────────────────────────

addRoute('/yt_chat', (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(buildPage('youtube'));
});

addRoute('/twitch_chat', (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(buildPage('twitch'));
});

addRoute('/combined', (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(buildPage('combined'));
});

// Issue #42 — declare all three chat-mirror pages for the Overlays tab.
// Same registration shape as every other overlay page; the three pages are
// separate OBS sources so each can be sized/placed independently.
registerOverlayPage('/yt_chat', {
  title:       'Chat — YouTube',
  description: 'YouTube live chat messages only, with emotes — one OBS source per platform.',
  width:       400,
  height:      860,
  order:       60,
  sectionId:   'chat-overlay-youtube',
  source:      'zchat-overlay',
});
registerOverlayPage('/twitch_chat', {
  title:       'Chat — Twitch',
  description: 'Twitch chat messages only, with emotes and third-party emote parsing.',
  width:       400,
  height:      860,
  order:       61,
  sectionId:   'chat-overlay-twitch',
  source:      'zchat-overlay',
});
registerOverlayPage('/combined', {
  title:       'Chat — Combined',
  description: 'Twitch + YouTube chat interleaved into one feed, with emotes.',
  width:       400,
  height:      860,
  order:       62,
  sectionId:   'chat-overlay-combined',
  source:      'zchat-overlay',
});

// ─── Slash command: /overlay-levels ───────────────────────────────────────────
//
// Admin toggle for the OBS level badges. Works on Discord and from the
// dashboard command panel (both route through handleInteraction). Applies
// live to every connected overlay page via the section payloads.

const commandOverlayLevels = new SlashCommandBuilder()
  .setName('overlay-levels')
  .setDescription('Show or hide the Lv badges on the OBS chat overlays')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addStringOption(o =>
    o.setName('mode')
      .setDescription('Show or hide level badges')
      .setRequired(true)
      .addChoices(
        { name: 'show', value: 'show' },
        { name: 'hide', value: 'hide' },
      ));

async function handleInteraction(interaction) {
  if (interaction.commandName !== 'overlay-levels') return false;

  await interaction.deferReply({ ephemeral: true });

  const mode = (interaction.options.getString('mode') ?? '').toLowerCase();
  if (mode !== 'show' && mode !== 'hide') {
    await interaction.editReply('⚠️ mode must be "show" or "hide".');
    return true;
  }

  setShowLevels(mode === 'show');
  await interaction.editReply(
    mode === 'show'
      ? '✅ Level badges are now SHOWN on the OBS chat overlays — applies live, no refresh needed.'
      : '✅ Level badges are now HIDDEN on the OBS chat overlays — applies live, no refresh needed.'
  );
  return true;
}

// ─── Plugin entry point ───────────────────────────────────────────────────────

function init(context) {
  const queue = context.queue;
  if (!queue?.onMessage) {
    log.warn('[chat-overlay] queue not in init context — chat messages will not appear.');
    return;
  }

  // Banned viewers leave no trace: purge history on ban, drop future
  // messages here (see purgeBanned + src/banned-users.js).
  bannedUsers.onBan((entry) => purgeBanned(entry.username));

  queue.onMessage(msg => {
    if (!msg) return;

    const { platform, username, message, color, emotes, ytEmotes, thirdPartyEmotes, level, levelColor, sourceId } = msg;
    // Member tier + badges (issues #28/#30) and paid messages (issue #29).
    // member-tiers stamps memberTier / memberIsMod / memberIsVerified /
    // memberIsFounder / memberIsBroadcaster; youtube.js stamps paid=true on
    // superchat pushes.
    const { memberTier, memberIsMod, memberIsVerified, memberIsFounder, memberIsBroadcaster, paid } = msg;
    if (!message || !username) return;
    if (bannedUsers.isBanned(username)) return;

    if (platform === 'youtube') {
      pushMessage('youtube', username, message, color, undefined, ytEmotes ?? emotes, thirdPartyEmotes, level, levelColor, sourceId, memberTier, memberIsMod, memberIsVerified, paid, memberIsFounder, memberIsBroadcaster);
      return;
    }

    if (platform === 'twitch') {
      pushMessage('twitch', username, message, color, emotes || undefined, undefined, thirdPartyEmotes, level, levelColor, sourceId, memberTier, memberIsMod, memberIsVerified, paid, memberIsFounder, memberIsBroadcaster);
    }
  }, 'zchat-overlay');
}

module.exports = {
  id: 'chat-overlay',
  init,
  async processMessage(msg) { return { message: msg }; },

  // Pure page builder, exported for regression tests (test/leveling-colors
  // vm-compiles the generated client script to catch template breakage).
  buildPage,

  // Self-delete row removal (issue #24)
  removeMessage,

  // Level-badge toggle (also used by /overlay-levels)
  setShowLevels,
  getShowLevels,

  // Admin slash command (Discord + dashboard command panel)
  commands: [commandOverlayLevels],
  handleInteraction,
};