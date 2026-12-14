'use strict';

// src/plugins/sfx/index.js
//
// Plays sound effects in the stream overlay (OBS browser source) when
// viewers redeem Channel Points.
//
// SETUP
// -----
// 1. Drop your audio files somewhere the overlay HTTP server can serve them.
//    By convention, put them in:  src/overlay/public/sfx/
//
// 2. Map each Channel Point reward title → file path in SFX_MAP below.
//    Paths are relative to the overlay origin (e.g. "/sfx/airhorn.mp3").
//
// 3. The overlay section must be loaded as a browser source in OBS.
//
// 4. Optional env vars:
//    SFX_VOLUME=0.8          master volume 0.0–1.0 (default 1.0)
//    SFX_COOLDOWN_MS=3000    minimum ms between plays for NON-gacha redeems
//                            (default 2000). Gacha-sourced redeems
//                            (_fromGacha=true) are exempt from cooldown
//                            so a grid pull revealing 5 SFX items plays
//                            all 5 — they queue on the client side.

const { registerSection, updateSection } = require('../../overlay-server');
const log = require('../../logger');
const { normaliseRedeemTitle } = require('../../queue'); // shared [YT]-strip helper (review W3)

// ─── Configuration ────────────────────────────────────────────────────────────

const SFX_MAP = {
  'Vine Boom':       '/sfx/vine-boom.mp3',
  'Metal Pipe':      '/sfx/metal-pipe.mp3',
  'Chicken Scream':   '/sfx/chicken-scream.mp3',
  'Fah':              '/sfx/fah.mp3',
  'Quack':           '/sfx/quack.mp3',
  'Alex':             '/sfx/alex.mp3',
  "Air Horn":          '/sfx/airhorn.mp3',
  "Mosquito":           '/sfx/mosquitos.mp3',
  "Sisyphus":           '/sfx/sisyphus.mp3',
  "MI BOMBO":             '/sfx/mi-bombo.mp3',
  "Ash Baby":            '/sfx/ash-baby.mp3',
  "This is actually crazy": '/sfx/this-is-actually-crazy.mp3',
  "meow":                   '/sfx/meow.mp3',
  "untitledscream":         '/sfx/untitledscream.mp3',
  "yaoi":                  '/sfx/yaoi.mp3',
};

// Live-editable knobs (fullscreen Plugin Map follow-up): master volume and
// the global cooldown used to be one-shot env consts — a change needed a
// restart. They're now mutable + registered in plugin-config, with the env
// var as the boot-time default.
const config = require('../plugin-config');
let _masterVolume = parseFloat(process.env.SFX_VOLUME       ?? '1.0');
let _cooldownMs   = parseInt(process.env.SFX_COOLDOWN_MS     ?? '2000', 10);
config.register('sfx', 'masterVolume', {
  label: 'Master volume', type: 'number', min: 0, max: 2, step: 0.05, env: 'SFX_VOLUME',
  get: () => _masterVolume, set: v => { _masterVolume = v; },
  describe: () => `volume ${_masterVolume} · cooldown ${_cooldownMs}ms`,
});
config.register('sfx', 'cooldownMs', {
  label: 'Global cooldown (ms)', type: 'number', min: 0, max: 600000, step: 500, env: 'SFX_COOLDOWN_MS',
  get: () => _cooldownMs, set: v => { _cooldownMs = v; },
});

// ─── State ────────────────────────────────────────────────────────────────────

let _lastPlayedAt = 0;  // epoch ms — simple global cooldown (non-gacha only)
let _seqCounter   = 0;  // monotonic counter for unique seq values

// ─── Overlay section ──────────────────────────────────────────────────────────
//
// The render function is serialized via .toString() and eval'd in the
// browser via `new Function(...)`. It CANNOT see module-level variables
// or functions — everything must be self-contained inside the function body.
//
// QUEUE LOGIC: When multiple SFX arrive in rapid succession (e.g. a gacha
// grid pull reveals Vine Boom + Metal Pipe + Fah at the same time), they
// are QUEUED and played one after another instead of simultaneously.
// This prevents:
//   • Audio overlap making everything inaudible
//   • Browser throttling dropping playback of some files
//
// The queue lives on the element itself (el.__sfxQueue) so it survives
// across render() calls. Each call pushes a new item; if nothing is
// currently playing, playback starts immediately.

registerSection('sfx', {
  title: 'Sound Effects',
  order: 99,
  icon: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"
           stroke="currentColor" stroke-width="2" stroke-linecap="round"
           stroke-linejoin="round">
           <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
           <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>
           <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
         </svg>`,

  render: (function render(data, el, esc) {
    if (!data || !data.url) return;

    // Dedup: skip if we've already seen this exact seq (same broadcast
    // received twice, e.g. on SSE reconnect).
    if (!el.__sfxSeenSeqs) el.__sfxSeenSeqs = {};
    if (el.__sfxSeenSeqs[data.seq]) return;
    el.__sfxSeenSeqs[data.seq] = true;

    // Initialize the queue if needed.
    if (!el.__sfxQueue) el.__sfxQueue = [];
    if (el.__sfxPlaying === undefined) el.__sfxPlaying = false;

    // Push this SFX onto the queue.
    el.__sfxQueue.push({ url: data.url, volume: data.volume ?? 1 });

    // If nothing is currently playing, start the queue pump.
    // _playNext is defined below — but since this render fn is serialized,
    // we define it INSIDE the render fn's scope.
    if (!el.__sfxPlaying) {
      (function _playNext() {
        if (el.__sfxQueue.length === 0) {
          el.__sfxPlaying = false;
          return;
        }
        el.__sfxPlaying = true;
        var item = el.__sfxQueue.shift();

        // Optional ?media=http://host:port on the /overlay URL: load sounds (and
        // send logs) via another host so they don't queue behind the permanent
        // SSE streams that exhaust the browser's ~6 connections per host.
        var _mb = '';
        try {
          var _m = new URLSearchParams(location.search).get('media') || '';
          if (/^https?:\/\/[^\/\s]+$/.test(_m)) _mb = _m;
        } catch (e) {}

        var audio = document.createElement('audio');
        audio.style.display = 'none';
        audio.src = (_mb && item.url && item.url.charAt(0) === '/') ? _mb + item.url : item.url;
        audio.volume = Math.min(1, Math.max(0, item.volume ?? 1));
        el.appendChild(audio);

        function _onDone() {
          // Clean up this audio element.
          if (audio.parentNode) audio.parentNode.removeChild(audio);
          // Play the next item in the queue.
          _playNext();
        }

        // Report to the bot log: OBS browser sources have no devtools.
        function _report(msg) {
          try { fetch(_mb + '/__client-log', { method: 'POST', body: msg, keepalive: true }).catch(function(){}); } catch (e) {}
        }

        audio.addEventListener('ended', _onDone);
        audio.addEventListener('error', function() {
          var e = audio.error;
          _report('sfx MEDIA ERROR code=' + (e && e.code) + ' msg=' + (e && e.message) + ' src=' + audio.currentSrc);
          _onDone();
        });

        audio.play().catch(function(err) {
          console.warn('[sfx] audio play failed:', err.message);
          _report('sfx play() rejected: ' + err.name + ': ' + err.message + ' src=' + audio.currentSrc);
          _onDone(); // skip to next even on error
        });
      })();
    }
  }).toString(),
});

// ─── Public helpers (for other plugins) ──────────────────────────────────────

/**
 * True if the given reward title maps to a sound effect.
 * Normalises the same way handleRedeem does (strips the "[YT]" suffix that
 * yt-points appends, case-insensitive) so any plugin can ask "is this
 * reward an SFX?" without duplicating the map.
 *
 * @param {string} rewardTitle
 * @returns {boolean}
 */
function isSfxTitle(rewardTitle) {
  if (!rewardTitle || typeof rewardTitle !== 'string') return false;
  var normalised = normaliseRedeemTitle(rewardTitle); // shared helper (review W3)
  return Object.keys(SFX_MAP).some(
    function(k) { return k.toLowerCase() === normalised.toLowerCase(); }
  );
}

/** Titles of every mapped SFX reward, in map order. */
function getSfxTitles() {
  return Object.keys(SFX_MAP);
}

// ─── Redeem handler ───────────────────────────────────────────────────────────

/**
 * Looks up the reward title in SFX_MAP and, if found, pushes a play event
 * to the overlay.
 *
 * @param {string} rewardTitle  The exact Channel Point reward title from Twitch.
 * @param {object} [opts]       Optional flags.
 * @param {boolean} [opts.fromGacha]  If true, exempt from cooldown (gacha
 *        grid reveals fire multiple SFX simultaneously — they should all
 *        play, queueing on the client side).
 * @returns {boolean}           true if a sound was dispatched.
 */
function handleRedeem(rewardTitle, opts) {
  opts = opts || {};
  // Strip the "[YT]" suffix that yt-points appends when mirroring YouTube
  // redeems into the pipeline, so the SFX_MAP lookup still matches.
  var normalised = normaliseRedeemTitle(rewardTitle); // shared helper (review W3)
  var key = Object.keys(SFX_MAP).find(
    function(k) { return k.toLowerCase() === normalised.toLowerCase(); }
  );

  if (!key) {
    // warn, not debug (review W2): a renamed Twitch reward silently stops
    // playing its sound — the streamer needs this in the visible log.
    log.warn('[sfx] No sound mapped for reward: "' + normalised + '"' +
      (normalised !== rewardTitle ? ' (original: "' + rewardTitle + '")' : '') +
      ' — rename it back or add it to SFX_MAP.');
    return false;
  }

  // Cooldown check — ONLY for non-gacha redeems. Gacha-sourced redeems
  // (from a grid pull revealing multiple SFX items) are exempt so they
  // all get dispatched and queue on the client side.
  if (!opts.fromGacha) {
    var now = Date.now();
    if (now - _lastPlayedAt < _cooldownMs) {
      log.info('[sfx] Cooldown active — skipping "' + rewardTitle + '"');
      return false;
    }
    _lastPlayedAt = now;
  }

  var url = SFX_MAP[key];
  _seqCounter++;
  log.info('[sfx] Playing "' + url + '" for reward "' + rewardTitle + '"' +
    (opts.fromGacha ? ' (from gacha)' : ''));

  updateSection('sfx', {
    url: url,
    volume: _masterVolume,
    seq: _seqCounter,
  });

  return true;
}

// ─── Plugin export ────────────────────────────────────────────────────────────

module.exports = {
  id: 'sfx',

  // Shared with other plugins (e.g. yt-points groups SFX redeems in chat)
  SFX_MAP,
  isSfxTitle,
  getSfxTitles,

  init(context) {
    var q = context.queue;
    if (typeof q?.onRedeem !== 'function') {
      log.warn('[sfx] context.queue not available — plugin will not fire');
      return;
    }
    q.onRedeem(function(redeem) {
      var title = redeem.title ?? redeem.reward?.title;
      if (!title) {
        log.warn('[sfx] Redeem event missing title — skipping. Keys:', Object.keys(redeem).join(', '));
        return;
      }
      // Pass _fromGacha flag so gacha-sourced redeems bypass the cooldown.
      // This is the fix for "when pulling multiple sfx, some don't play" —
      // a grid pull fires all SFX redeems at the 8000ms mark simultaneously,
      // and the 2000ms cooldown was blocking all but the first.
      handleRedeem(title, { fromGacha: !!redeem._fromGacha });
    });

    log.info('[sfx] Plugin loaded. Mapped rewards:', Object.keys(SFX_MAP).join(', '));
  },

  async processMessage(msg) {
    return { message: msg };
  },
};