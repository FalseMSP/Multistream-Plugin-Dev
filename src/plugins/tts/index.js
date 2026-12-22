'use strict';

// src/plugins/tts/index.js
//
// Plugin: tts — text-to-speech for paid support (issue #59).
//
// The ask: "TTS (100 bits twitch) … also YT superchat over $1". Bits and
// super chats are the classic "read my message aloud on stream" trigger:
// a Twitch cheer of at least the bits threshold, or a YouTube Super Chat /
// Super Sticker above the dollar threshold, makes the overlay SPEAK the
// message through the browser's built-in speechSynthesis — zero external
// TTS services, zero API keys, works inside an OBS browser source.
//
// Flow: queue.onDonation (bits) / processMessage (superchat, which arrives
// as a chat message) → _speak() → overlay.updateSection('tts', {seq,…}) →
// SSE → /tts overlay page (see overlay.html) → speechSynthesis queue.
//
// Knobs (Plugin Map, live-editable): thresholds, volume, speed, message
// cap, and a kill switch. The dashboard widget has a Test TTS button that
// fires a real _speak() through the same pipeline, and the /tts slash
// command (Discord + the dashboard "/" panel) does the same from the
// moderation side — /tts say / status / stop, see the command block below.

const fs              = require('fs');
const path            = require('path');
const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const log             = require('../../logger');
const config          = require('../plugin-config');
const overlay         = require('../../overlay-server');
const dashboard       = require('../../dashboard');
const { formatYtAmount } = require('../../queue');

// ── Live knobs ────────────────────────────────────────────────────────────────

const _num = (name, def, min, max) => {
  const v = parseFloat(process.env[name] ?? '');
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;
};

let _enabled   = (process.env.TTS_ENABLED ?? '1') !== '0';
let _bits      = _num('TTS_BITS_THRESHOLD', 100, 1, 1_000_000);
let _usd       = _num('TTS_SUPERCHAT_THRESHOLD_USD', 1, 0.01, 10_000);
let _volume    = _num('TTS_VOLUME', 1, 0, 1);
let _rate      = _num('TTS_RATE', 1, 0.5, 2);
let _maxChars  = _num('TTS_MAX_CHARS', 300, 20, 2000);
let _voiceName = (process.env.TTS_VOICE ?? '').trim();

config.register('tts', 'enabled', {
  label: 'TTS enabled', type: 'boolean', env: 'TTS_ENABLED',
  get: () => _enabled, set: v => { _enabled = !!v; _pushWidget(); },
  describe: () => (_enabled ? 'on' : 'muted (kill switch)'),
});
config.register('tts', 'bitsThreshold', {
  label: 'Bits threshold', type: 'number', min: 1, max: 1000000, step: 10, env: 'TTS_BITS_THRESHOLD',
  get: () => _bits, set: v => { _bits = v; _pushWidget(); },
  describe: () => `${_bits}+ bits triggers TTS`,
});
config.register('tts', 'superchatThresholdUsd', {
  label: 'Super Chat threshold ($)', type: 'number', min: 0.01, max: 10000, step: 0.25, env: 'TTS_SUPERCHAT_THRESHOLD_USD',
  get: () => _usd, set: v => { _usd = v; _pushWidget(); },
  describe: () => `Super Chats over $${_usd} trigger TTS`,
});
config.register('tts', 'volume', {
  label: 'Volume', type: 'number', min: 0, max: 1, step: 0.05, env: 'TTS_VOLUME',
  get: () => _volume, set: v => { _volume = v; },
});
config.register('tts', 'rate', {
  label: 'Speech rate', type: 'number', min: 0.5, max: 2, step: 0.05, env: 'TTS_RATE',
  get: () => _rate, set: v => { _rate = v; },
});
config.register('tts', 'maxChars', {
  label: 'Max characters', type: 'number', min: 20, max: 2000, step: 20, env: 'TTS_MAX_CHARS',
  get: () => _maxChars, set: v => { _maxChars = v; },
  describe: () => `longer messages are cut to ${_maxChars} chars`,
});
config.register('tts', 'voiceName', {
  label: 'Voice (substring match)', type: 'string', env: 'TTS_VOICE',
  get: () => _voiceName, set: v => { _voiceName = String(v ?? '').trim(); },
  describe: () => _voiceName ? `voice ~"${_voiceName}"` : 'browser default voice',
});

// ── State ─────────────────────────────────────────────────────────────────────

let _seqCounter = 0;        // monotonic — the overlay dedupes on it
const _recent   = [];        // last few spoken lines, for the widget
const RECENT_MAX = 5;

// ── Speaking ──────────────────────────────────────────────────────────────────

function _speak({ user, text, via }) {
  if (!_enabled) return null;
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, _maxChars);
  const who   = String(user ?? 'someone').trim().slice(0, 60) || 'someone';
  if (!clean) return null; // nothing to say (e.g. an empty cheer message)

  _seqCounter++;
  const payload = {
    seq:       _seqCounter,
    user:      who,
    text:      clean,
    via:       via ? String(via).slice(0, 60) : '',
    volume:    _volume,
    rate:      _rate,
    maxChars:  _maxChars,
    voiceName: _voiceName,
  };
  overlay.updateSection('tts', payload);
  log.info(`[tts] ${via || 'speak'} — ${who}: "${clean.slice(0, 80)}${clean.length > 80 ? '…' : ''}"`);

  _recent.unshift({ seq: payload.seq, user: who, via: payload.via, text: clean, at: new Date().toISOString() });
  if (_recent.length > RECENT_MAX) _recent.length = RECENT_MAX;
  _pushWidget();
  return payload;
}

// Debug kill: flush whatever the overlay still has queued. The stop frame
// rides the same seq-stamped channel as speech, so it reaches the browser
// source (and survives reconnects) like any other event.
function _stopAll() {
  _seqCounter++;
  const payload = { seq: _seqCounter, stop: true };
  overlay.updateSection('tts', payload);
  log.info('[tts] stop — overlay queue flushed');
  return payload;
}

// Bits arrive on the donation bus (EventSub channel.cheer).
function _onDonation(ev) {
  if (!_enabled || ev?.type !== 'bits') return;
  const amount = Number(ev.amount) || 0;
  if (amount < _bits) return;
  const user = ev.username ?? 'anonymous';
  _speak({
    user,
    text: ev.message || `${user} cheered ${amount} bits — thank you!`,
    via: `${amount} bits`,
  });
}

// Super Chats / Super Stickers arrive as chat messages (gacha listens to
// the same shape). Paid events are announcements — ALWAYS pass through.
async function processMessage(msg) {
  if (_enabled && (msg?.type === 'superchat' || msg?.type === 'supersticker')) {
    const value = Number(msg.amount);
    if (Number.isFinite(value) && value > _usd) {
      const via = formatYtAmount(msg.amount, msg.currency ?? 'USD');
      _speak({
        user: msg.username ?? 'someone',
        text: msg.message || `${msg.username ?? 'someone'} sent a ${msg.type === 'supersticker' ? 'Super Sticker' : 'Super Chat'} — thank you!`,
        via,
      });
    }
  }
  return { message: msg };
}

// ── Overlay page (issue #42 pattern: section + route + Overlays-tab entry) ────

overlay.registerSection('tts', {
  title: 'TTS',
  order: 56,
  // Standalone page owns its rendering — the mosaic section stays empty.
  render: (function render() {}).toString(),
});

const OVERLAY_HTML = path.join(__dirname, 'overlay.html');
overlay.addRoute('/tts', (req, res) => {
  try {
    const html = fs.readFileSync(OVERLAY_HTML, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch (e) {
    log.error('[tts] Could not read overlay.html:', e.message);
    res.writeHead(500);
    res.end('TTS overlay not found');
  }
});

overlay.registerOverlayPage('/tts', {
  title:       'TTS',
  description: 'Speaks qualifying support messages — Twitch bits (default 100+) and YouTube Super Chats over the threshold (default $1) — using the browser speech engine. Load as an OBS browser source.',
  width:       1920,
  height:     1080,
  order:      56,
  sectionId:  'tts',
  source:     'tts',
});

// ── Dashboard widget + test button ────────────────────────────────────────────

function _pushWidget() {
  dashboard.updateWidget('tts', {
    enabled:        _enabled,
    bitsThreshold:  _bits,
    superchatThresholdUsd: _usd,
    volume:         _volume,
    rate:           _rate,
    voiceName:      _voiceName,
    recent:         _recent.slice(),
  });
}

dashboard.registerWidget('tts', {
  title: 'TTS',
  order: 56,
  render: (function render(data, el, esc, { badge }) {
    if (!data) {
      el.innerHTML = '<p style="color:var(--muted);font-size:12px">Loading…</p>';
      badge.textContent = '';
      return;
    }
    badge.textContent = data.enabled ? 'ON' : 'MUTED';
    badge.style.color = data.enabled ? 'var(--accent)' : '#e05b5b';

    function action(name, payload) {
      return fetch('/dashboard/action', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(Object.assign({ action: 'tts-' + name }, payload || {})),
      }).then(function (r) { return r.json(); });
    }

    var html =
      '<p style="font-size:12px;color:var(--muted);margin:0 0 8px">' +
        (data.enabled
          ? 'Speaking <b>' + esc(String(data.bitsThreshold)) + '+ bits</b> and <b>Super Chats over $' +
            esc(String(data.superchatThresholdUsd)) + '</b>'
          : 'Kill switch is ON — nothing will be spoken.') +
        ' · volume ' + esc(String(data.volume)) + ' · rate ' + esc(String(data.rate)) +
        (data.voiceName ? ' · voice "' + esc(data.voiceName) + '"' : '') +
      '</p>';

    if (data.recent && data.recent.length) {
      html += '<div style="display:flex;flex-direction:column;gap:4px;margin:0 0 8px">';
      for (var i = 0; i < data.recent.length; i++) {
        var r = data.recent[i];
        html +=
          '<div style="font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
            '<b style="color:var(--fg)">' + esc(r.user) + '</b>' + (r.via ? ' (' + esc(r.via) + ')' : '') +
            ': ' + esc(r.text.slice(0, 80)) +
          '</div>';
      }
      html += '</div>';
    }

    html +=
      '<div style="display:flex;gap:6px">' +
        '<input id="tts-test-input" class="cmd-input" style="flex:1;min-width:0" placeholder="Test message…" />' +
        '<button id="tts-test-btn" class="cmd-run">Test</button>' +
      '</div>';

    el.innerHTML = html;

    var input = document.getElementById('tts-test-input');
    var btn   = document.getElementById('tts-test-btn');
    function fire() {
      btn.disabled = true; btn.style.opacity = '0.5';
      action('test', { text: input.value })
        .then(function () { btn.disabled = false; btn.style.opacity = '1'; })
        .catch(function () { btn.disabled = false; btn.style.opacity = '1'; });
      input.value = '';
    }
    if (btn) btn.addEventListener('click', fire);
    if (input) input.addEventListener('keydown', function (e) { if (e.key === 'Enter') fire(); });
  }).toString(),
});

dashboard.registerAction('tts-test', async (body) => {
  try {
    _speak({
      user: 'Test',
      text: String(body?.text ?? 'This is a text to speech test. If you can hear this, the overlay is wired up.'),
      via:  'test',
    });
    return { ok: true };
  } catch (err) {
    log.warn('[tts] test failed:', err.message);
    return { ok: false, error: err.message };
  }
}, 'tts');

// ── /tts — debug slash command (Discord + the dashboard "/" panel) ────────────
//
// Same plane as /grantcolor (issue #60b): declaring it through the plugin
// pipeline's `commands` array makes it a real Discord slash command AND a
// "/"-panel entry, both dispatching into handleInteraction below. It exists
// so the overlay is debuggable without waiting for a paid event:
//   /tts say text:<words> — speak through the exact paid-support pipeline
//                           (kill switch, char cap and every knob applies);
//   /tts status           — dump every knob, the last seq, recent lines;
//   /tts stop             — cut current speech, flush the overlay queue.
// It speaks on stream, so it is moderator-gated exactly like /grantcolor;
// the dashboard "/" panel itself stays password-gated.

const commandTts = new SlashCommandBuilder()
  .setName('tts')
  .setDescription('Debug the TTS overlay — test speech, inspect knobs, stop the queue (mod)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addSubcommand((s) => s.setName('say')
    .setDescription('Speak text through the exact same pipeline as a paid event')
    .addStringOption((o) => o.setName('text').setDescription('What to say — capped like a real event').setRequired(true)))
  .addSubcommand((s) => s.setName('status')
    .setDescription('Show every TTS knob, the last seq, and the recent spoken lines'))
  .addSubcommand((s) => s.setName('stop')
    .setDescription('Stop current speech and flush the overlay queue'));

async function handleInteraction(interaction) {
  if (interaction.commandName !== 'tts') return false;

  await interaction.deferReply({ ephemeral: true });

  const sub = interaction.options.getSubcommand();
  const who = interaction.user?.username ?? 'dashboard';

  // ── say ─────────────────────────────────────────────────────────────────────
  if (sub === 'say') {
    const text = interaction.options.getString('text');
    if (!text || !String(text).trim()) {
      return interaction.editReply('⚠️ Nothing to say — /tts say text:<words>');
    }
    if (!_enabled) {
      return interaction.editReply('🔇 The kill switch is ON — nothing will be spoken. Flip the "TTS enabled" knob in the Plugin Map (or /tts status to see it).');
    }
    const spoken = _speak({ user: who, text, via: '/tts say' });
    if (!spoken) {
      return interaction.editReply('⚠️ Nothing survived the character cap — try longer text.');
    }
    const cut = spoken.text.length < String(text).trim().length
      ? ` (cut to the ${spoken.text.length}-char cap)` : '';
    return interaction.editReply(
      `🔊 Spoken as seq #${spoken.seq}${cut} at volume ${_volume}, rate ${_rate}, ` +
      (spoken.voiceName ? `voice ~"${spoken.voiceName}".` : 'browser default voice.') +
      '\nHeard nothing? Check the OBS browser source is on /tts (dashboard → Overlays → TTS).');
  }

  // ── status ──────────────────────────────────────────────────────────────────
  if (sub === 'status') {
    const recent = _recent.length
      ? '\n' + _recent.map((r) =>
          `• #${r.seq} · ${r.via || 'speak'} · ${r.user}: ${r.text.slice(0, 60)}${r.text.length > 60 ? '…' : ''}`).join('\n')
      : '\n• nothing spoken yet this session';
    return interaction.editReply(
      `🔊 TTS — ${_enabled ? 'ON' : 'MUTED (kill switch)'}\n` +
      `• triggers: ${_bits}+ bits · Super Chats over $${_usd}\n` +
      `• speech: volume ${_volume} · rate ${_rate} · cap ${_maxChars} chars · ` +
      (_voiceName ? `voice ~"${_voiceName}"` : 'browser default voice') + '\n' +
      `• last seq #${_seqCounter}\n` +
      `• recent:${recent}`);
  }

  // ── stop ────────────────────────────────────────────────────────────────────
  if (sub === 'stop') {
    const stopped = _stopAll();
    return interaction.editReply(
      `⏹ Stopped — seq #${stopped.seq} flushed the overlay queue (current speech cut, caption hidden). ` +
      `New events still speak; turn the "TTS enabled" knob off to silence for good.`);
  }

  return interaction.editReply(`⚠️ Unknown subcommand "${sub}" — try say, status or stop.`);
}

// ── init / export ────────────────────────────────────────────────────────────

function init(context) {
  const q = context?.queue ?? (() => { try { return require('../../queue'); } catch { return null; } })();
  if (typeof q?.onDonation === 'function') {
    q.onDonation(_onDonation, 'tts');
    log.info(`[tts] Ready — speaking ${_bits}+ bit cheers and Super Chats over $${_usd}.`);
  } else {
    log.warn('[tts] queue.onDonation not available — bits triggers disabled');
  }
  _pushWidget();
}

module.exports = {
  id: 'tts',
  init,
  processMessage,

  // /tts — Discord + dashboard "/" command panel (debug, mod-gated)
  commands: [commandTts],
  handleInteraction,

  contextDeps: [
    { id: 'queue', label: 'onDonation (bits events)' },
    { id: 'overlay-server', label: 'TTS section + /tts page', optional: true },
  ],

  // Test hooks
  _resetForTest() {
    _seqCounter = 0;
    _recent.length = 0;
    _enabled   = (process.env.TTS_ENABLED ?? '1') !== '0';
    _bits      = _num('TTS_BITS_THRESHOLD', 100, 1, 1_000_000);
    _usd       = _num('TTS_SUPERCHAT_THRESHOLD_USD', 1, 0.01, 10_000);
  },
  _setKnobsForTest(k = {}) {
    if ('enabled' in k) _enabled = !!k.enabled;
    if ('bitsThreshold' in k) _bits = k.bitsThreshold;
    if ('superchatThresholdUsd' in k) _usd = k.superchatThresholdUsd;
    if ('maxChars' in k) _maxChars = k.maxChars;
  },
  _recentForTest() { return _recent.slice(); },
};
