'use strict';

// src/plugins/tts/index.js
//
// Plugin: tts — text-to-speech for paid support (issue #59), queue-first.
//
// Round two of the ask: paid TTS should not interrupt the stream the
// moment it arrives. Qualifying events (Twitch bits, YouTube Super Chats /
// Super Stickers) now land in a server-side QUEUE, and the operator
// decides when that queue gets read aloud — from the TTS dashboard
// widget (Read next / Read all / per-item drop / Clear / Hold–Auto
// toggle) or the /tts queue slash command. HOLD (the default) buffers
// everything; AUTO restores the original speak-on-arrival behaviour.
//
// Flow: queue.onDonation (bits) / processMessage (superchat, which
// arrives as a chat message) → _enqueue() → [hold: server-side queue]
// → operator action (widget button or /tts queue) → _release() →
// overlay.updateSection('tts', {seq,…}) → SSE → /tts overlay page (see
// overlay.html) → speechSynthesis queue. The seq is stamped at RELEASE
// time, not at enqueue time — the overlay dedupes on it, and only
// released speech ever reaches the browser.
//
// Knobs (Plugin Map, live-editable): thresholds, volume, speed, message
// cap, voice, the kill switch, the queue mode and the queue cap. The
// dashboard widget is the cockpit: it lists the pending queue with
// per-item drop buttons, Read next / Read all release it, Hold/Auto
// flips the mode, and the Test button speaks right now through the same
// pipeline. The /tts command (Discord + the dashboard "/" panel) mirrors
// everything: say / status / stop / queue, see the command block below.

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
let _mode      = String(process.env.TTS_QUEUE_MODE ?? 'hold').toLowerCase() === 'auto' ? 'auto' : 'hold';
let _queueMax  = _num('TTS_QUEUE_MAX', 50, 1, 500);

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
config.register('tts', 'queueMode', {
  label: 'Queue mode', type: 'string', env: 'TTS_QUEUE_MODE', options: ['hold', 'auto'],
  get: () => _mode, set: v => { _mode = String(v).toLowerCase() === 'auto' ? 'auto' : 'hold'; _pushWidget(); },
  describe: () => _mode === 'hold'
    ? 'hold — paid TTS queues until you read it'
    : 'auto — paid TTS speaks immediately (legacy)',
});
config.register('tts', 'queueMax', {
  label: 'Queue cap', type: 'number', min: 1, max: 500, step: 1, env: 'TTS_QUEUE_MAX',
  get: () => _queueMax, set: v => { _queueMax = Math.min(500, Math.max(1, Math.round(v))); _pushWidget(); },
  describe: () => `past ${_queueMax} waiting, the oldest queued message is dropped`,
});

// ── State ─────────────────────────────────────────────────────────────────────

let _seqCounter = 0;        // monotonic — stamped at RELEASE, the overlay dedupes on it
let _idCounter  = 0;        // queue-item ids, for per-item drop buttons
const _queue    = [];        // FIFO of { id, user, via, text, at } — paid TTS waiting to be read
const _recent   = [];        // last few spoken lines, for the widget
const RECENT_MAX = 5;

// ── Enqueue / release ─────────────────────────────────────────────────────────

/** Clean + truncate a candidate line. Returns null when there is nothing to say. */
function _clean({ user, text }) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, _maxChars);
  const who   = String(user ?? 'someone').trim().slice(0, 60) || 'someone';
  if (!clean) return null; // nothing to say (e.g. an empty cheer message)
  return { who, clean };
}

/**
 * The paid-event entry point (bits, Super Chats, Super Stickers).
 * HOLD (default): append to the server-side queue and wait for the
 * operator. AUTO: speak immediately, like the original behaviour.
 */
function _enqueue({ user, text, via }) {
  if (!_enabled) return null;
  const c = _clean({ user, text });
  if (!c) return null;

  const item = {
    id:   ++_idCounter,
    user: c.who,
    via:  via ? String(via).slice(0, 60) : '',
    text: c.clean,
    at:   new Date().toISOString(),
  };

  if (_mode === 'auto') return _release(item);

  _queue.push(item);
  while (_queue.length > _queueMax) {
    const dropped = _queue.shift();
    log.warn(`[tts] queue full (${_queueMax}) — dropped oldest #${dropped.id} from ${dropped.user}`);
  }
  log.info(`[tts] queued #${item.id} (${_queue.length} waiting) — ${item.user}: ` +
    `"${item.text.slice(0, 80)}${item.text.length > 80 ? '…' : ''}"`);
  _pushWidget();
  return item;
}

/**
 * Hand one queued line to the overlay. The seq is stamped HERE (release
 * time) so only speech the operator actually released ever reaches the
 * browser — and reconnect replays never re-queue something that was
 * still waiting server-side.
 */
function _release(item) {
  if (!_enabled || !item) return null;

  _seqCounter++;
  const payload = {
    seq:       _seqCounter,
    user:      item.user,
    text:      item.text,
    via:       item.via,
    volume:    _volume,
    rate:      _rate,
    maxChars:  _maxChars,
    voiceName: _voiceName,
    queueMax:  _queueMax,
  };
  overlay.updateSection('tts', payload);
  log.info(`[tts] ${payload.via || 'speak'} — ${payload.user}: ` +
    `"${payload.text.slice(0, 80)}${payload.text.length > 80 ? '…' : ''}"`);

  _recent.unshift({ seq: payload.seq, user: payload.user, via: payload.via, text: payload.text, at: item.at });
  if (_recent.length > RECENT_MAX) _recent.length = RECENT_MAX;
  _pushWidget();
  return payload;
}

/** Speak right now, bypassing the pending queue — the Test button and /tts say. */
function _speakNow({ user, text, via }) {
  const c = _clean({ user, text });
  if (!c) return null;
  return _release({ id: 0, user: c.who, via: via ? String(via).slice(0, 60) : '', text: c.clean, at: new Date().toISOString() });
}

// ── Queue controls (dashboard actions + /tts queue) ───────────────────────────

/** Read the head of the queue (oldest first). Returns the spoken payload or null. */
function _playNext() {
  const item = _queue.shift();
  if (!item) return null;
  const payload = _release(item);
  if (!payload) _queue.unshift(item); // kill switch flipped mid-flight — keep the message
  return payload;
}

/** Drain the whole queue in order. Returns the spoken payloads. */
function _playAll() {
  const frames = [];
  while (_queue.length) {
    const payload = _playNext();
    if (!payload) break; // muted — head was restored, stop here
    frames.push(payload);
  }
  _pushWidget();
  return frames;
}

/** Drop everything waiting. Returns how many were dropped. */
function _clearQueue() {
  const dropped = _queue.length;
  _queue.length = 0;
  if (dropped) log.info(`[tts] queue cleared — dropped ${dropped}`);
  _pushWidget();
  return dropped;
}

/** Drop one queued line by id (per-item ✕ button). Returns the removed item or null. */
function _removeFromQueue(id) {
  const i = _queue.findIndex((it) => it.id === id);
  if (i === -1) return null;
  const [removed] = _queue.splice(i, 1);
  log.info(`[tts] dropped queued #${removed.id} from ${removed.user}`);
  _pushWidget();
  return removed;
}

/** hold → paid TTS waits; auto → paid TTS speaks immediately. */
function _setMode(mode) {
  _mode = String(mode).toLowerCase() === 'auto' ? 'auto' : 'hold';
  log.info(`[tts] queue mode → ${_mode}`);
  _pushWidget();
  return _mode;
}

// Debug kill: flush whatever the overlay still has queued. The stop frame
// rides the same seq-stamped channel as speech, so it reaches the browser
// source (and survives reconnects) like any other event. The SERVER-side
// pending queue is untouched — dropping queued lines is /tts queue clear.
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
  _enqueue({
    user,
    text: ev.message || `${user} cheered ${amount} bits — thank you!`,
    via: `${amount} bits`,
  });
}

// Super Chats / Super Stickers / Gifts arrive as chat messages (gacha listens
// to the same shape). Paid events are announcements — ALWAYS pass through.
async function processMessage(msg) {
  if (_enabled && (msg?.type === 'superchat' || msg?.type === 'supersticker' || msg?.type === 'gift')) {
    const value = Number(msg.amount);
    if (Number.isFinite(value) && value > _usd) {
      const via = formatYtAmount(msg.amount, msg.currency ?? 'USD');
      _enqueue({
        user: msg.username ?? 'someone',
        text: msg.message || `${msg.username ?? 'someone'} sent a ${msg.type === 'supersticker' ? 'Super Sticker' : msg.type === 'gift' ? 'Gift' : 'Super Chat'} — thank you!`,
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
  description: 'Qualifying support messages — Twitch bits (default 100+) and YouTube Super Chats over the threshold (default $1) — queue up server-side and are spoken on release from the dashboard widget (or /tts queue), using the browser speech engine. Load as an OBS browser source.',
  width:       1920,
  height:     1080,
  order:       56,
  sectionId:   'tts',
  source:      'tts',
});

// ── Dashboard widget: the queue cockpit ───────────────────────────────────────

function _pushWidget() {
  dashboard.updateWidget('tts', {
    enabled:        _enabled,
    mode:           _mode,
    queueMax:       _queueMax,
    queue:          _queue.map((it) => ({ id: it.id, user: it.user, via: it.via, text: it.text, at: it.at })),
    queueDepth:     _queue.length,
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

    var waiting = data.queueDepth || 0;
    var muted   = !data.enabled;

    badge.textContent = muted ? 'MUTED'
      : data.mode === 'auto' ? 'AUTO'
      : (waiting ? 'HOLD · ' + waiting + ' waiting' : 'HOLD');
    badge.style.color = muted ? '#e05b5b'
      : data.mode === 'auto' ? '#58b368'
      : (waiting ? 'var(--accent)' : '#e0a95b');

    function action(name, payload) {
      return fetch('/dashboard/action', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(Object.assign({ action: 'tts-' + name }, payload || {})),
      }).then(function (r) { return r.json(); });
    }

    var html =
      '<style>' +
        '.tq-list{display:flex;flex-direction:column;gap:2px;max-height:168px;overflow-y:auto;margin:0 0 8px}' +
        '.tq-row{display:flex;gap:6px;align-items:baseline;padding:3px 0;border-bottom:1px solid var(--border);font-size:12px}' +
        '.tq-idx{color:var(--muted);font-family:var(--mono);font-size:10px;flex-shrink:0}' +
        '.tq-who{color:var(--fg);font-weight:700;flex-shrink:0}' +
        '.tq-via{color:var(--muted);font-size:10px;flex-shrink:0}' +
        '.tq-text{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
        '.tq-x{border:none;background:none;cursor:pointer;color:var(--muted);font-size:12px;padding:0 2px;flex-shrink:0}' +
        '.tq-x:hover{color:#e05b5b}' +
        '.tq-btn{border:1px solid var(--border);background:var(--bg);color:var(--text);border-radius:4px;font-size:11px;font-weight:700;padding:4px 8px;cursor:pointer;font-family:inherit}' +
        '.tq-btn:hover{border-color:var(--accent);color:var(--accent)}' +
        '.tq-btn:disabled{opacity:.4;cursor:default;border-color:var(--border);color:var(--muted)}' +
        '.tq-primary{background:var(--accent);border-color:var(--accent);color:#fff}' +
        '.tq-primary:hover{color:#fff;opacity:.85}' +
      '</style>' +
      '<p style="font-size:12px;color:var(--muted);margin:0 0 8px">' +
        (muted
          ? 'Kill switch is ON — nothing is spoken and nothing queues.'
          : data.mode === 'auto'
            ? 'Auto — <b>' + esc(String(data.bitsThreshold)) + '+ bits</b> and <b>Super Chats over $' +
              esc(String(data.superchatThresholdUsd)) + '</b> speak immediately (the queue is bypassed).'
            : 'Queues <b>' + esc(String(data.bitsThreshold)) + '+ bits</b> and <b>Super Chats over $' +
              esc(String(data.superchatThresholdUsd)) + '</b> — nothing is read aloud until you release the queue.') +
        ' · volume ' + esc(String(data.volume)) + ' · rate ' + esc(String(data.rate)) +
        (data.voiceName ? ' · voice "' + esc(data.voiceName) + '"' : '') +
      '</p>';

    if (waiting && data.queue && data.queue.length) {
      html += '<div class="tq-list">';
      for (var i = 0; i < data.queue.length; i++) {
        var it = data.queue[i];
        html +=
          '<div class="tq-row">' +
            '<span class="tq-idx">' + (i + 1) + '</span>' +
            '<span class="tq-who">' + esc(it.user) + '</span>' +
            (it.via ? '<span class="tq-via">' + esc(it.via) + '</span>' : '') +
            '<span class="tq-text">' + esc(String(it.text).slice(0, 90)) + '</span>' +
            '<button class="tq-x" data-id="' + it.id + '" title="Drop this message">✕</button>' +
          '</div>';
      }
      html += '</div>';
    } else {
      html += '<p style="font-size:11px;color:var(--muted);font-family:var(--mono);margin:0 0 8px">' +
        'Queue empty — qualifying cheers and Super Chats land here until read.</p>';
    }

    html +=
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin:0 0 10px">' +
        '<button class="tq-btn tq-primary" data-next title="Read the oldest queued message aloud">▶ Read next</button>' +
        '<button class="tq-btn" data-all title="Read every queued message aloud, oldest first">▶▶ Read all</button>' +
        '<button class="tq-btn" data-mode title="Hold queues new paid TTS; Auto speaks it immediately">' +
          (data.mode === 'auto' ? '⏸ Hold mode' : '▶ Auto mode') + '</button>' +
        '<button class="tq-btn" data-clear title="Drop every queued message without reading">✕ Clear</button>' +
      '</div>';

    if (data.recent && data.recent.length) {
      html += '<p style="font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:0 0 4px">Recently read</p>' +
        '<div style="display:flex;flex-direction:column;gap:2px;margin:0 0 8px">';
      for (var r = 0; r < data.recent.length && r < 3; r++) {
        var q = data.recent[r];
        html +=
          '<div style="font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
            '<b style="color:var(--fg)">' + esc(q.user) + '</b>' + (q.via ? ' (' + esc(q.via) + ')' : '') +
            ': ' + esc(String(q.text).slice(0, 70)) +
          '</div>';
      }
      html += '</div>';
    }

    // Keep what the operator was typing across live re-renders.
    var saved = '';
    var prev  = el.querySelector('.tq-test-input');
    if (prev) saved = prev.value;

    html +=
      '<div style="display:flex;gap:6px">' +
        '<input class="tq-test-input cmd-input" style="flex:1;min-width:0" placeholder="Test message — speaks right away…" />' +
        '<button class="tq-test-btn tq-btn">Test</button>' +
      '</div>';

    el.innerHTML = html;

    var input = el.querySelector('.tq-test-input');
    var btn   = el.querySelector('.tq-test-btn');
    if (input) {
      input.value = saved;
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') fire(); });
    }
    function fire() {
      if (btn) { btn.disabled = true; }
      action('test', { text: input ? input.value : '' })
        .then(function () { if (btn) btn.disabled = false; })
        .catch(function () { if (btn) btn.disabled = false; });
      if (input) input.value = '';
    }
    if (btn) btn.addEventListener('click', fire);

    function wire(selector, name, payload, needsQueue) {
      var b = el.querySelector(selector);
      if (!b) return;
      if (needsQueue && !waiting) { b.disabled = true; return; }
      b.addEventListener('click', function () {
        b.disabled = true;
        action(name, payload)
          .then(function () { b.disabled = false; })
          .catch(function () { b.disabled = false; });
      });
    }
    wire('[data-next]', 'queue-next', null, true);
    wire('[data-all]',  'queue-all',  null, true);
    wire('[data-clear]','queue-clear', null, true);
    wire('[data-mode]', 'queue-mode', { mode: data.mode === 'auto' ? 'hold' : 'auto' }, false);

    var list = el.querySelector('.tq-list');
    if (list) list.addEventListener('click', function (e) {
      var t = e.target;
      var id = t && t.getAttribute ? t.getAttribute('data-id') : null;
      if (id) action('queue-remove', { id: Number(id) });
    });
  }).toString(),
});

// ── Dashboard actions (the widget buttons + test) ─────────────────────────────

dashboard.registerAction('tts-test', async (body) => {
  try {
    const spoken = _speakNow({
      user: 'Test',
      text: String(body?.text ?? 'This is a text to speech test. If you can hear this, the overlay is wired up.'),
      via:  'test',
    });
    if (!spoken) {
      return { ok: false, error: 'the kill switch is ON — nothing will be spoken' };
    }
    return { ok: true };
  } catch (err) {
    log.warn('[tts] test failed:', err.message);
    return { ok: false, error: err.message };
  }
}, 'tts');

dashboard.registerAction('tts-queue-next', async () => {
  const spoken = _playNext();
  if (!spoken) {
    return { ok: false, error: _queue.length ? 'the kill switch is ON' : 'queue empty' };
  }
  return { ok: true, remaining: _queue.length };
}, 'tts');

dashboard.registerAction('tts-queue-all', async () => {
  const frames = _playAll();
  if (!frames.length) {
    return { ok: false, error: _queue.length ? 'the kill switch is ON' : 'queue empty' };
  }
  return { ok: true, count: frames.length };
}, 'tts');

dashboard.registerAction('tts-queue-clear', async () => (
  { ok: true, dropped: _clearQueue() }
), 'tts');

dashboard.registerAction('tts-queue-remove', async (body) => {
  const removed = _removeFromQueue(Number(body?.id));
  if (!removed) return { ok: false, error: `no queued message #${body?.id}` };
  return { ok: true };
}, 'tts');

dashboard.registerAction('tts-queue-mode', async (body) => (
  { ok: true, mode: _setMode(body?.mode) }
), 'tts');

// ── /tts — debug slash command (Discord + the dashboard "/" panel) ────────────
//
// Same plane as /grantcolor (issue #60b): declaring it through the plugin
// pipeline's `commands` array makes it a real Discord slash command AND a
// "/"-panel entry, both dispatching into handleInteraction below. It exists
// so the overlay is debuggable without waiting for a paid event:
//   /tts say text:<words> — speak RIGHT NOW through the exact speech
//                           pipeline (kill switch, char cap and every knob
//                           applies); bypasses the pending queue on purpose;
//   /tts status           — dump every knob, the mode, the queue, the last
//                           seq, the recent lines;
//   /tts stop             — cut current speech, flush the overlay queue
//                           (the server-side pending queue is untouched);
//   /tts queue action:…   — the moderation mirror of the widget: next / all
//                           reads the queue, clear drops it, hold / auto
//                           flip the mode; without action it just peeks.
// It speaks on stream, so it is moderator-gated exactly like /grantcolor;
// the dashboard "/" panel itself stays password-gated.

const commandTts = new SlashCommandBuilder()
  .setName('tts')
  .setDescription('Debug the TTS overlay — test speech, work the queue, inspect knobs (mod)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addSubcommand((s) => s.setName('say')
    .setDescription('Speak text right now, bypassing the pending queue')
    .addStringOption((o) => o.setName('text').setDescription('What to say — capped like a real event').setRequired(true)))
  .addSubcommand((s) => s.setName('status')
    .setDescription('Show every TTS knob, the queue, the last seq, and the recent spoken lines'))
  .addSubcommand((s) => s.setName('stop')
    .setDescription('Stop current speech and flush the overlay queue (pending queue is kept)'))
  .addSubcommand((s) => s.setName('queue')
    .setDescription('Inspect or control the pending TTS queue')
    .addStringOption((o) => o.setName('action')
      .setDescription('What to do with the queue (omit to just peek at it)')
      .addChoices(
        { name: 'next',  value: 'next'  },
        { name: 'all',   value: 'all'   },
        { name: 'clear', value: 'clear' },
        { name: 'hold',  value: 'hold'  },
        { name: 'auto',  value: 'auto'  },
      )));

function _emptyQueueReply() {
  return _queue.length
    ? '🔇 The kill switch is ON — flip the "TTS enabled" knob before reading the queue.'
    : '📋 Nothing waiting — the queue is empty.';
}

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
    const spoken = _speakNow({ user: who, text, via: '/tts say' });
    if (!spoken) {
      return interaction.editReply('⚠️ Nothing survived the character cap — try longer text.');
    }
    const cut = spoken.text.length < String(text).trim().length
      ? ` (cut to the ${spoken.text.length}-char cap)` : '';
    return interaction.editReply(
      `🔊 Spoken as seq #${spoken.seq}${cut} at volume ${_volume}, rate ${_rate}, ` +
      (spoken.voiceName ? `voice ~"${spoken.voiceName}".` : 'browser default voice.') +
      `\nSpoke right away — the pending queue (${_queue.length} waiting) was bypassed on purpose.` +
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
      `• queue: ${_mode === 'hold' ? 'HOLD — paid TTS waits until read' : 'AUTO — paid TTS speaks immediately'} · ${_queue.length} waiting\n` +
      `• speech: volume ${_volume} · rate ${_rate} · cap ${_maxChars} chars · ` +
      (_voiceName ? `voice ~"${_voiceName}"` : 'browser default voice') + '\n' +
      `• last seq #${_seqCounter}\n` +
      `• recent:${recent}`);
  }

  // ── stop ───────────────────────────────────────────────────────────────────
  if (sub === 'stop') {
    const stopped = _stopAll();
    return interaction.editReply(
      `⏹ Stopped — seq #${stopped.seq} flushed the overlay queue (current speech cut, caption hidden). ` +
      (_queue.length
        ? `Your ${_queue.length} queued message${_queue.length === 1 ? '' : 's'} still wait${_queue.length === 1 ? 's' : ''} — read them from the widget or /tts queue next. `
        : 'Nothing was waiting in the pending queue. ') +
      `New events keep arriving per the mode; turn the "TTS enabled" knob off to silence for good.`);
  }

  // ── queue ──────────────────────────────────────────────────────────────────
  if (sub === 'queue') {
    const act = interaction.options.getString('action');

    if (!act) {
      const peek = _queue.length
        ? '\n' + _queue.slice(0, 5).map((it, i) =>
            `• ${i + 1}. ${it.user}${it.via ? ` (${it.via})` : ''}: ${it.text.slice(0, 60)}${it.text.length > 60 ? '…' : ''}`).join('\n') +
          (_queue.length > 5 ? `\n• …and ${_queue.length - 5} more` : '')
        : '\n• nothing waiting';
      return interaction.editReply(
        `📋 TTS queue — ${_mode === 'hold' ? 'HOLD (new paid TTS waits here)' : 'AUTO (new paid TTS speaks immediately)'} · ${_queue.length} waiting` +
        `${peek}\n• read it: /tts queue next (one) or all (drain) · clear (drop) · hold/auto (mode)`);
    }

    if (act === 'next') {
      const spoken = _playNext();
      if (!spoken) return interaction.editReply(_emptyQueueReply());
      return interaction.editReply(
        `🔊 Read seq #${spoken.seq} — ${spoken.user}${spoken.via ? ` (${spoken.via})` : ''}: ` +
        `"${spoken.text.slice(0, 80)}${spoken.text.length > 80 ? '…' : ''}". ${_queue.length} still waiting.`);
    }

    if (act === 'all') {
      const frames = _playAll();
      if (!frames.length) return interaction.editReply(_emptyQueueReply());
      return interaction.editReply(
        `🔊 Read ${frames.length} queued message${frames.length === 1 ? '' : 's'} ` +
        `(seq #${frames[0].seq}–#${frames[frames.length - 1].seq}). Queue empty.`);
    }

    if (act === 'clear') {
      const dropped = _clearQueue();
      return interaction.editReply(`🗑 Dropped ${dropped} queued message${dropped === 1 ? '' : 's'} without reading.`);
    }

    if (act === 'hold' || act === 'auto') {
      _setMode(act);
      return interaction.editReply(act === 'hold'
        ? `⏸ Hold mode — new paid TTS waits in the queue (${_queue.length} waiting). Read it from the widget or /tts queue next|all.`
        : `▶ Auto mode — new paid TTS speaks immediately. ${_queue.length} still waiting — drain them with /tts queue all, or keep them for later.`);
    }

    return interaction.editReply(`⚠️ Unknown action "${act}" — try next, all, clear, hold or auto.`);
  }

  return interaction.editReply(`⚠️ Unknown subcommand "${sub}" — try say, status, stop or queue.`);
}

// ── init / export ────────────────────────────────────────────────────────────

function init(context) {
  const q = context?.queue ?? (() => { try { return require('../../queue'); } catch { return null; } })();
  if (typeof q?.onDonation === 'function') {
    q.onDonation(_onDonation, 'tts');
    log.info(`[tts] Ready — ${_mode === 'hold' ? 'queueing' : 'speaking'} ${_bits}+ bit cheers and Super Chats over $${_usd} ` +
      `(${_mode} mode; read the queue from the dashboard widget or /tts queue).`);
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
    _idCounter  = 0;
    _queue.length = 0;
    _recent.length = 0;
    _enabled   = (process.env.TTS_ENABLED ?? '1') !== '0';
    _bits      = _num('TTS_BITS_THRESHOLD', 100, 1, 1_000_000);
    _usd       = _num('TTS_SUPERCHAT_THRESHOLD_USD', 1, 0.01, 10_000);
    _mode      = String(process.env.TTS_QUEUE_MODE ?? 'hold').toLowerCase() === 'auto' ? 'auto' : 'hold';
    _queueMax  = _num('TTS_QUEUE_MAX', 50, 1, 500);
  },
  _setKnobsForTest(k = {}) {
    if ('enabled' in k) _enabled = !!k.enabled;
    if ('bitsThreshold' in k) _bits = k.bitsThreshold;
    if ('superchatThresholdUsd' in k) _usd = k.superchatThresholdUsd;
    if ('maxChars' in k) _maxChars = k.maxChars;
    if ('mode' in k) _mode = k.mode === 'auto' ? 'auto' : 'hold';
    if ('queueMax' in k) _queueMax = Math.min(500, Math.max(1, Math.round(k.queueMax)));
  },
  _recentForTest() { return _recent.slice(); },
  _queueForTest()  { return _queue.map((it) => ({ ...it })); },
};
