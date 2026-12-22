'use strict';
/**
 * Plugin: user-colors
 * ───────────────────
 * Per-viewer chat name colors (issue #20), covering BOTH platforms:
 *   • Twitch users keep their native Twitch color when they have one.
 *   • Everyone else (all of YouTube, Twitch users whose IRC color tag is
 *     empty) gets a RANDOM color by default, drawn from Twitch's own default
 *     chat palette. The pick is persisted per viewer so it stays stable
 *     across messages, sessions and restarts — same behaviour as Twitch,
 *     which assigns each viewer a deterministic default color.
 *   • "!color <name>" lets any viewer pick a color explicitly. A chosen
 *     color overrides the platform-native one.
 *
 * ── Chat commands ────────────────────────────────────────────────────────────
 *   !color / !colors  — list the available colors (+ your current one, and
 *                       any color the streamer granted you — issue #60)
 *   !color <name>     — set your color, e.g. "!color hot pink" / "!color coral"
 *   !color <grant>    — wear a color the streamer GRANTED you: a gradient
 *                       ("!color sunset") or your custom hex ("!color #50C878").
 *                       Grants appear in the recipient's own !color listing
 *                       (issue #60); the public palette is the same for all.
 *
 * ── Color resolution (per message, in pipeline order) ────────────────────────
 *   1. viewer's persisted CHOSEN color      (set via !color)
 *   2. viewer's persisted RANDOM default    (assigned on first sight)
 *   3. platform-native color                (Twitch IRC color tag)
 *   4. brand-new viewer                     → persist a random palette pick
 *   The resolved hex is written onto msg.color so every consumer (OBS chat
 *   overlay, dashboard chat column, Discord mirror) sees one consistent color.
 *
 * ── Palette ──────────────────────────────────────────────────────────────────
 *   The 15 default Twitch chat colors (the ones Twitch offers users without
 *   Turbo), keyed by lowercase-hyphenated names:
 *   blue, blue-violet, cadet-blue, chocolate, coral, dodger-blue, firebrick,
 *   goldenrod, green, hot-pink, orange-red, red, sea-green, spring-green,
 *   yellow-green.
 *
 * ── Public API (for other plugins) ───────────────────────────────────────────
 *   const colors = require('../user-colors');
 *   colors.getColor(username)        → hex string | null  (persisted color)
 *   colors.setColor(username, name)  → boolean            (false = unknown name)
 *   colors.resolveColor(username, nativeColor) → hex      (assigns a default if needed)
 *   colors.getPalette()              → [{ name, title, hex }]
 *   colors.getGrant(username)        → 'grad:sunset' | '#50C878' | null  (issue #60)
 *
 * ── Persistence ──────────────────────────────────────────────────────────────
 *   src/plugins/user-colors/colors.json
 *     { "<lowercase username>": { "color": "#FF4500", "source": "chosen" | "random",
 *                                 "grant": "grad:sunset" | "#50C878" } }
 *   "grant" (issue #60) is the color the streamer granted this viewer — it
 *   rides on the entry so it can show up in their own !color listing.
 *   Debounced save (same pattern as yt-points); gitignored as runtime state.
 */

const fs   = require('fs');
const path = require('path');
const log  = require('../../logger');
const commandsList = require('../commands-list');

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * The 15 default Twitch chat colors, in Twitch settings order. Keys are the
 * lowercased, hyphenated names accepted by !color; `title` is how they are
 * shown back to the user.
 */
const PALETTE = [
  { name: 'blue',          title: 'Blue',          hex: '#0000FF' },
  { name: 'blue-violet',   title: 'Blue Violet',   hex: '#8A2BE2' },
  { name: 'cadet-blue',    title: 'Cadet Blue',    hex: '#5F9EA0' },
  { name: 'chocolate',     title: 'Chocolate',     hex: '#D2691E' },
  { name: 'coral',         title: 'Coral',         hex: '#FF7F50' },
  { name: 'dodger-blue',   title: 'Dodger Blue',   hex: '#1E90FF' },
  { name: 'firebrick',     title: 'Firebrick',     hex: '#B22222' },
  { name: 'goldenrod',     title: 'Golden Rod',    hex: '#DAA520' },
  { name: 'green',         title: 'Green',         hex: '#008000' },
  { name: 'hot-pink',      title: 'Hot Pink',      hex: '#FF69B4' },
  { name: 'orange-red',    title: 'Orange Red',    hex: '#FF4500' },
  { name: 'red',           title: 'Red',           hex: '#FF0000' },
  { name: 'sea-green',     title: 'Sea Green',     hex: '#2E8B57' },
  { name: 'spring-green',  title: 'Spring Green',  hex: '#00FF7F' },
  { name: 'yellow-green',  title: 'Yellow Green',  hex: '#ADFF2F' },
  // Issue #27 — animated rainbow, exclusive to actively-subscribed T3 Twitch
  // subs / T3 YouTube channel members. Sentinel value: render surfaces check
  // for the exact string 'rainbow' and swap in a moving CSS gradient instead
  // of a solid colour. Gated in _handleColorCommand via member-tiers.
  { name: 'rainbow',       title: 'Rainbow (T3 supporters only)', hex: 'rainbow' },
];

// ─── Gradients (broadcaster-granted colors) ──────────────────────────────────
//
// Animated gradient name colors, built on the same sentinel model as
// 'rainbow': a stored color of the exact form 'grad:<name>' means "render
// this username with the <name> gradient". NEVER listed in the public
// palette — the only assignment paths are the plugin map's user-colors
// panel (a password-gated dashboard surface) and the public API below, so
// these stay gifts the streamer hands out. Since #60 a grant ALSO lands in
// the recipient's own !color listing, so the viewer can wear / re-wear it
// from there; everyone without the grant still gets the friendly denial.
//
// Design rules (issue #46's lesson about muted gradients): fully saturated
// stops, every stop in the 45–70% lightness band so glyphs stay legible on
// any stream background, first stop repeated last so the 300% slide loops
// seamlessly, one shared animation pace (6s) across all gradients.

const GRADIENTS = [
  { name: 'sunset',    title: 'Sunset',     stops: ['#ff5f6d', '#ffc371', '#ff5f6d'] },
  { name: 'aurora',    title: 'Aurora',     stops: ['#7ee8a2', '#7ec8ff', '#b084ff', '#7ee8a2'] },
  { name: 'candy',     title: 'Candy',      stops: ['#ff5f9e', '#7ec8ff', '#a2f0ff', '#ff5f9e'] },
  { name: 'lagoon',    title: 'Lagoon',      stops: ['#22d3ee', '#2dd4bf', '#4ade80', '#22d3ee'] },
  { name: 'ember',     title: 'Ember',       stops: ['#ffb74d', '#ff7043', '#ef5350', '#ffb74d'] },
  { name: 'galaxy',    title: 'Galaxy',     stops: ['#7e57ff', '#5b8cff', '#38c7ff', '#7e57ff'] },
  { name: 'neon',      title: 'Neon',       stops: ['#ff2bd1', '#7ee8a2', '#38c7ff', '#ff2bd1'] },
  { name: 'royal',     title: 'Royal',      stops: ['#ffd166', '#f4a5ff', '#7e57ff', '#ffd166'] },
  { name: 'toxic',     title: 'Toxic',      stops: ['#adff2f', '#00e676', '#00e5ff', '#adff2f'] },
  { name: 'frost',     title: 'Frost',      stops: ['#ffffff', '#a2f0ff', '#7ec8ff', '#ffffff'] },
];

/** Gradient name (lowercase) → entry. 'grad:<name>' sentinels resolve here. */
const _gradientsByKey = new Map(GRADIENTS.map(g => [g.name, g]));

const GRAD_PREFIX = 'grad:';

/** Does a stored color string denote a gradient? ('rainbow' is its own thing.) */
function isGradientColor(color) {
  return typeof color === 'string' && color.startsWith(GRAD_PREFIX);
}

/** The gradient entry behind a 'grad:<name>' sentinel, or null. */
function getGradient(color) {
  if (!isGradientColor(color)) return null;
  return _gradientsByKey.get(color.slice(GRAD_PREFIX.length).toLowerCase()) ?? null;
}

/**
 * CSS pieces every render surface needs for a gradient username, so each
 * consumer builds identical markup: `background` is the linear-gradient
 * shorthand (use verbatim in inline styles / class CSS) and `clip` is the
 * size+clip+animation suffix that makes the glyphs render THROUGH the
 * moving gradient. Shared keyframe name: grad-color-slide.
 */
function gradientCss(color) {
  const g = getGradient(color);
  if (!g) return null;
  const bg = `linear-gradient(90deg, ${g.stops.join(', ')})`;
  const clip = 'background-size:300% 100%;-webkit-background-clip:text;background-clip:text;' +
    '-webkit-text-fill-color:transparent;text-shadow:none;' +
    'animation:grad-color-slide 6s linear infinite';
  return { background: bg, clip };
}

/** Palette name → palette entry, for O(1) lookup. */
const _paletteByKey = new Map(PALETTE.map(c => [c.name, c]));

const CMD_COLOR          = /^!colors?\s*$/i;     // "!color" / "!colors" (issue #60 alias)
const CMD_COLOR_SET      = /^!colors?\s+(.+)$/i;
const HEX_RE             = /^#[0-9a-f]{6}$/i;

// Resolve against THIS file's directory, not the process cwd (same review-W3
// fix as yt-points): launching the bot elsewhere must not fork a second
// empty colors.json.
const COLORS_FILE = path.join(__dirname, 'colors.json');

const YT_MSG_MAX = 200; // hard YouTube liveChatMessages.insert cap

// ─── Granted colors (issue #60 — solid hex + gradient grants) ────────────────
//
// A grant is a streamer-gifted color that ALSO lands in the recipient's own
// !color listing, so the viewer can wear it — and re-wear it after switching
// to a palette color — without the streamer re-gifting: the ten gradients by
// name, plus (new in #60) any custom solid hex. One grant slot per viewer; a
// new grant replaces the old one. The grant rides on the colors.json entry
// as `grant`; the public 15-color palette stays selectable by everyone.

/** "50c878" / "#50C878" → "#50C878", or null when it is not a 6-digit hex. */
function _normalizeHex(raw) {
  const hex = String(raw ?? '').trim().replace(/^#/, '');
  return HEX_RE.test('#' + hex) ? '#' + hex.toUpperCase() : null;
}

/**
 * Normalise a raw grant value into its stored form — a gradient name or
 * sentinel ("Sunset", "grad:AURORA" → "grad:aurora") or a solid hex
 * ("#50c878", "50C878" → "#50C878") — or null when it is neither.
 */
function _normalizeGrantValue(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (s.startsWith('#') || /^[0-9a-fA-F]{6}$/.test(s)) return _normalizeHex(s);
  const g = _gradientsByKey.get(_normalizeName(s.replace(/^grad:/, '')));
  return g ? GRAD_PREFIX + g.name : null;
}

/** The (validated) grant on a stored entry, or null. */
function _grantOf(entry) {
  return _normalizeGrantValue(entry?.grant);
}

// ─── State ────────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} ColorEntry
 * @property {string} color   hex color
 * @property {'chosen'|'native'|'random'} source  how the color was decided
 */
/** @type {Map<string, ColorEntry>} lowercase username → persisted color */
const _colors = new Map();

// ─── Persistence ──────────────────────────────────────────────────────────────

let _saveTimer = null;

/** Persist color assignments to disk (debounced — batches rapid changes). */
function _scheduleSave() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    try {
      fs.writeFileSync(COLORS_FILE, JSON.stringify(Object.fromEntries(_colors), null, 2));
    } catch (err) {
      log.error('[user-colors] Failed to save colors:', err.message);
    }
  }, 2000); // write at most once every 2 s
}

/** Load color assignments from disk on startup. */
function _loadColors() {
  if (!fs.existsSync(COLORS_FILE)) return;
  try {
    const data = JSON.parse(fs.readFileSync(COLORS_FILE, 'utf8'));
    for (const [username, entry] of Object.entries(data)) {
      if (entry && typeof entry.color === 'string') {
        // Accept hex colors AND the sentinels (issues #27 / gradients): a
        // strict HEX_RE-only check here silently dropped every saved rainbow
        // on restart — the viewer lost their T3 perk and resolveColor() then
        // overwrote it with a random default on the next save. Gradient
        // sentinels ('grad:<name>') are normalized lowercase and only kept
        // when the gradient actually exists, so a renamed/removed gradient
        // degrades to a fresh default instead of rendering literal text.
        // Issue #48 adds the 'native' source (a Twitch-adopted default);
        // gradients add 'granted' (broadcaster-gifted via the plugin map).
        const raw   = entry.color.trim();
        const lower = raw.toLowerCase();
        let color = null;
        if (lower === 'rainbow') color = 'rainbow';
        else if (isGradientColor(lower) && getGradient(lower)) color = lower;
        else if (HEX_RE.test(raw)) color = raw.toUpperCase();
        if (color) {
          const loaded = {
            color,
            source: entry.source === 'chosen' ? 'chosen'
              : entry.source === 'native' ? 'native'
              : entry.source === 'granted' ? 'granted' : 'random',
          };
          // Issue #60: the grant slot rides along. Same policy as the color
          // above — a stale value (renamed gradient, malformed hex) is
          // dropped here instead of leaking into the viewer's !color menu.
          // Pre-#60 files have no `grant` field but DO have 'granted' source
          // entries (the active color WAS the gift) — synthesize the slot so
          // existing gradient holders keep their !color menu entry.
          const grant = _grantOf(entry)
            ?? (entry.source === 'granted' ? _normalizeGrantValue(color) : null);
          if (grant) loaded.grant = grant;
          _colors.set(username.toLowerCase(), loaded);
        }
      }
    }
    log.info(`[user-colors] Loaded ${_colors.size} color assignment(s) from ${COLORS_FILE}`);
  } catch (err) {
    log.warn('[user-colors] Could not read colors file:', err.message);
  }
}

// ─── Chat formatting helpers ─────────────────────────────────────────────────

/** Slice without splitting surrogate pairs (emoji) at the boundary. */
function _safeSlice(str, max) {
  return String(str).slice(0, max).replace(/[\uD800-\uDFFF]$/, '');
}

/**
 * The single choke point for every chat reply: collapse whitespace, trim,
 * hard-cap at YouTube's 200-char limit. Errors are logged here so call sites
 * never need .catch() noise. (Same contract as yt-points._sendLine.)
 */
function _sendLine(send, text) {
  if (typeof send !== 'function') return;
  const line = _safeSlice(String(text).replace(/\s+/g, ' ').trim(), YT_MSG_MAX);
  if (!line) return;
  Promise.resolve()
    .then(() => send(line))
    .catch(e => log.error('[user-colors] send error:', e.message));
}

/** Build a per-message reply fn from the documented chatReply contract. */
function _replyFnFor(msg, chatReply) {
  if (msg.platform === 'youtube') {
    if (msg.videoId && typeof chatReply?.youtubeSession === 'function') {
      return (text) => chatReply.youtubeSession(msg.videoId, text);
    }
    return () => log.warn(`[user-colors] No videoId on message — skipping reply. username=${msg.username}`);
  }
  return chatReply?.twitch ?? null;
}

// ─── Color resolution ─────────────────────────────────────────────────────────

/**
 * Resolve the display color for a viewer and persist defaults so they stick.
 * Order: chosen > native > random-default. Call sites may pass the message's
 * platform-native color (Twitch IRC color tag; empty/absent for YouTube).
 *
 * Issue #48 ("user colors don't default to their color on twitch"):
 * Twitch's own color tag used to pass through only when we had NOTHING
 * stored for the viewer — but a previously assigned RANDOM default (from a
 * YouTube sighting, or from before Twitch sent a color) masked the viewer's
 * real Twitch color forever. People who picked a color on Twitch expected
 * it to show here automatically, and it didn't. Now:
 *   1. a stored CHOSEN color (via !color) always wins — !color stays the
 *      override, and existing picks (rainbow included) keep working;
 *   2. a Twitch-native color is PERSISTED as the viewer's sticky default
 *      the first time one arrives (and refreshed if Twitch's value
 *      changes), so it survives the random-default case and restarts;
 *   3. the random palette fallback still covers YouTube and Twitch users
 *      with no native color at all.
 *
 * @param {string} username  any casing
 * @param {string} [nativeColor]  platform-provided color (may be '' / null)
 * @param {string} [platform]  'twitch' | 'youtube' (gates rule 2 to Twitch)
 * @returns {string} resolved hex color (always — falls back to a random pick)
 */
function resolveColor(username, nativeColor, platform) {
  const key = String(username ?? '').toLowerCase();
  if (!key) return PALETTE[0].hex;

  // 1. A deliberate !color choice always wins — the documented override.
  //    Gradient grants ('granted' source) sit at the same precedence: a
  //    gifted color is the streamer's explicit decision, so it also
  //    overrides the platform-native color exactly like a chosen one.
  const stored = _colors.get(key);
  if (stored?.source === 'chosen' || stored?.source === 'granted') return stored.color;

  // 2. Twitch-native color becomes the viewer's sticky default (issue #48).
  //    Twitch messages only: YouTube never sends a color, and an empty tag
  //    (unverified / default-color users) must not clobber an earlier value.
  const nativeHex
    = typeof nativeColor === 'string' ? nativeColor.trim().toUpperCase() : '';
  if (platform === 'twitch' && HEX_RE.test(nativeHex)) {
    if (!stored || stored.color !== nativeHex) {
      _colors.set(key, { color: nativeHex, source: 'native' });
      _scheduleSave();
      if (!stored) log.debug(`[user-colors] Adopted Twitch-native color for ${key}: ${nativeHex}`);
    }
    return nativeHex;
  }

  // 3. Anything else persisted (a previously assigned default) still wins
  //    over a fresh random pick so colors stay stable across messages.
  if (stored) return stored.color;

  // 4. Brand-new viewer with no color at all: assign a random default from
  //    the Twitch palette and persist it so it's stable across messages,
  //    sessions and restarts. The rainbow sentinel is EXCLUDED — it's a
  //    T3-gated perk (issue #27), never a free random pick.
  const pool = PALETTE.filter(c => c.hex !== 'rainbow');
  const pick = pool[Math.floor(Math.random() * pool.length)];
  _colors.set(key, { color: pick.hex, source: 'random' });
  _scheduleSave();
  log.debug(`[user-colors] Assigned random default color to ${key}: ${pick.title} ${pick.hex}`);
  return pick.hex;
}

// ─── !color command ───────────────────────────────────────────────────────────

/** "blue violet" → "blue-violet" (users type what feels natural). */
function _normalizeName(raw) {
  return String(raw ?? '').toLowerCase().trim().replace(/[\s_]+/g, '-');
}

/** Single-line palette listing (fits YouTube's 200-char cap — verified below). */
function _paletteListText(currentColor) {
  const names = PALETTE.map(c => c.name).join(', ');
  // Match by identity, not hex-vs-hex only — the rainbow sentinel ('rainbow')
  // is not a hex and would never match, leaving rainbow holders shown the
  // generic "set: !color" tail instead of their current color.
  const cur   = PALETTE.find(c => c.hex === currentColor
    || (typeof currentColor === 'string' && c.hex === currentColor.toUpperCase()));
  // Compact "yours" tail — the rainbow entry's long title would overflow
  // YouTube's 200-char message cap, so the tier note is dropped here (the
  // !color denial already explains the T3 gate).
  const tail  = cur ? ` · yours: ${cur.name === 'rainbow' ? 'Rainbow' : cur.title}` : ' · set: !color <name>';
  return `🎨 Colors: ${names}${tail}`;
}

/**
 * The second !color listing line for grant holders (issue #60): names the
 * granted color and the exact !color spelling to wear it. Null when the
 * viewer holds no grant — everyone else sees just the palette line.
 */
function _grantLineText(username) {
  const grant = _grantOf(_colors.get(username));
  if (!grant) return null;
  const named = _gradientsByKey.get(grant.slice(GRAD_PREFIX.length));
  const label = named ? named.title : grant;                      // gradients by title, hex as-is
  const arg   = named ? grant.slice(GRAD_PREFIX.length) : grant;  // "!color sunset" / "!color #50C878"
  return `🎁 Your granted color: ${label} — !color ${arg} to wear it`;
}

/** Does this viewer hold this exact grant value? */
function _hasGrant(username, value) {
  return _grantOf(_colors.get(username)) === value;
}

/**
 * Wear a granted color from the viewer's own !color listing (issue #60).
 * source 'granted' keeps the streamer-gift precedence over native colors
 * and keeps the viewer on the plugin map's granted list.
 */
function _applyGrant(username, value) {
  _colors.set(username, { color: value, source: 'granted', grant: value });
  _scheduleSave();
  log.info(`[user-colors] ${username} is wearing their granted color ${value}`);
}

/**
 * Entry point for "!color [name]" (the !colors spelling is an alias).
 * @param {Function|null} send  per-message reply fn
 * @param {string} arg  everything after "!color" (may be '')
 * @param {string} username  requester (lowercase)
 */
function _handleColorCommand(send, arg, username) {
  // Bare "!color" → list the palette, plus the viewer's granted color (#60).
  if (!arg) {
    _sendLine(send, _paletteListText(_colors.get(username)?.color));
    const granted = _grantLineText(username);
    if (granted) _sendLine(send, granted);
    return;
  }

  const key = _normalizeName(arg);
  const match = _paletteByKey.get(key);
  if (!match) {
    // Gradient colors ('grad:<name>') are broadcaster-granted: a viewer who
    // HOLDS the grant wears it straight from their own !color listing
    // (issue #60); everyone else learns it exists but cannot pick it —
    // only the streamer can gift it via the plugin map.
    if (_gradientsByKey.has(key)) {
      if (_hasGrant(username, GRAD_PREFIX + key)) {
        _applyGrant(username, GRAD_PREFIX + key);
        _sendLine(send, `✅ Your chat color is now ${_gradientsByKey.get(key).title}`);
        return;
      }
      log.info(`[user-colors] ${username} asked for gradient "${key}" — granted colors are streamer-gifted`);
      _sendLine(send, `✨ "${_safeSlice(key, 30)}" is a special gradient — only the streamer can gift it!`);
      return;
    }
    // Custom hex colors are granted too (issue #60): "!color 50C878" /
    // "!color #50c878" works only for the viewer that hex was gifted to.
    const hex = _normalizeHex(arg); // '#RRGGBB' or null
    if (hex) {
      if (_hasGrant(username, hex)) {
        _applyGrant(username, hex);
        _sendLine(send, `✅ Your chat color is now ${hex}`);
        return;
      }
      log.info(`[user-colors] ${username} asked for hex ${hex} — custom hex colors are streamer-granted`);
      _sendLine(send, '❌ Custom hex colors are streamer-granted — !color to see the list');
      return;
    }
    _sendLine(send, `❌ Unknown color "${_safeSlice(arg.trim(), 30)}" — !color to see the list`);
    return;
  }

  // Rainbow is T3-only (issue #27): an actively-subscribed Twitch Tier 3 sub
  // or T3 YouTube channel member. Everyone else gets a friendly denial that
  // still tells them it exists.
  if (match.hex === 'rainbow') {
    let tier = 0;
    try { tier = require('../member-tiers').getTier(username) || 0; } catch { /* unavailable */ }
    if (tier < 3) {
      log.info(`[user-colors] ${username} asked for rainbow but is tier ${tier} — denied`);
      _sendLine(send, '🌈 Rainbow is exclusive to Tier 3 supporters — keep supporting to unlock it!');
      return;
    }
  }

  // A palette pick replaces the ACTIVE color but keeps the grant slot —
  // the gift stays in the viewer's !color listing so they can switch back
  // with "!color <grant>" (issue #60).
  const prev = _colors.get(username);
  _colors.set(username, { ...prev, color: match.hex, source: 'chosen' });
  _scheduleSave();
  log.info(`[user-colors] ${username} chose ${match.title} ${match.hex}`);
  _sendLine(send, `✅ Your chat color is now ${match.title}`);
}

// ─── Plugin lifecycle ─────────────────────────────────────────────────────────

let _chatReply = { twitch: null, youtube: null, youtubeSession: null };

function onChatReady(chatReply) {
  _chatReply = chatReply ?? _chatReply;

  // dynamic — this plugin implements !color itself; the generic responder in
  // add-commands leaves it alone. No platform restriction: both platforms.
  // "!colors" is an accepted alias (the spelling the community uses).
  commandsList.registerCommand('!color', 'List chat colors — !color <name> to set yours (!colors works too)', { dynamic: true });

  log.info('[user-colors] Ready. Chat commands registered.');
}

// ─── processMessage ───────────────────────────────────────────────────────────

/**
 * Resolve + stamp `color` onto every chat message, and answer !color.
 * Non-chat pushes (subscribe/raid/like events have no `message` text) pass
 * through untouched so event embeds keep their own formatting.
 */
async function processMessage(msg) {
  if (!msg || typeof msg.message !== 'string' || !msg.message) return { message: msg };

  const username = (msg.username ?? msg.author ?? 'unknown').toLowerCase();
  const text     = msg.message.trim();

  // ── Commands ──────────────────────────────────────────────────────────────
  if (text.startsWith('!')) {
    const bare = CMD_COLOR.exec(text);
    const set  = bare ? null : CMD_COLOR_SET.exec(text);
    if (bare || set) {
      const send = _replyFnFor(msg, _chatReply);
      _handleColorCommand(send, set ? set[1] : '', username);
      return { message: null }; // suppress the command from the main feed
    }
    // Some other command — still gets a resolved color for consistent badges.
    return { message: { ...msg, color: resolveColor(username, msg.color, msg.platform) } };
  }

  // ── Regular chat: stamp the resolved color ────────────────────────────────
  return { message: { ...msg, color: resolveColor(username, msg.color, msg.platform) } };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * A viewer's persisted color (chosen or random default), or null if we never
 * assigned one and they have no native color. Accepts any casing.
 * @returns {string|null}
 */
function getColor(username) {
  return _colors.get(String(username ?? '').toLowerCase())?.color ?? null;
}

/**
 * Set a viewer's color by palette name. Accepts any casing / spaces /
 * underscores ("Hot Pink", "hot_pink", "hot-pink" all work).
 * @returns {boolean} false if the name is not in the palette
 */
function setColor(username, colorName) {
  const key = String(username ?? '').toLowerCase().trim();
  const match = _paletteByKey.get(_normalizeName(colorName));
  if (!key || !match) return false;
  const prev = _colors.get(key);
  _colors.set(key, { ...prev, color: match.hex, source: 'chosen' }); // grant slot survives
  _scheduleSave();
  return true;
}

/**
 * Grant a viewer a color (broadcaster-gift path — the plugin map's
 * user-colors panel calls this; no chat command reaches it). Accepts a
 * gradient name or sentinel ("sunset" / "grad:sunset") AND, since #60, a
 * custom solid hex ("#50C878" / "50c878"). The gift lands immediately
 * (source 'granted', outranking native colors) and is stored on the entry
 * as `grant`, so from then on it shows up in the viewer's own !color
 * listing and can be re-worn there. One grant slot per viewer — a new
 * grant replaces the previous one.
 * @returns {boolean} false if the value is neither a gradient nor a hex
 */
function setGrantedColor(username, value) {
  const key   = String(username ?? '').toLowerCase().trim();
  const grant = _normalizeGrantValue(value);
  if (!key || !grant) return false;
  _colors.set(key, { color: grant, source: 'granted', grant });
  _scheduleSave();
  log.info(`[user-colors] Granted color ${grant} to ${key}`);
  return true;
}

/**
 * Clear a viewer's granted color (the map panel's remove button). Takes the
 * gift slot back; the ACTIVE color goes with it only when the granted color
 * is what they are currently wearing — a palette pick they made from their
 * own menu stays (issue #60).
 * @returns {boolean} false if the viewer held no grant
 */
function clearGrantedColor(username) {
  const key = String(username ?? '').toLowerCase().trim();
  const cur = _colors.get(key);
  if (!key || !_grantOf(cur)) return false;
  if (cur.source === 'granted') {
    _colors.delete(key); // next resolveColor() assigns a fresh default
  } else {
    const { grant, ...kept } = cur;
    _colors.set(key, kept);
  }
  _scheduleSave();
  return true;
}

/**
 * A viewer's granted color — 'grad:<name>' for gradients, '#RRGGBB' for
 * custom hex — or null when the streamer has not granted them one (#60).
 * @returns {string|null}
 */
function getGrant(username) {
  return _grantOf(_colors.get(String(username ?? '').toLowerCase().trim()));
}

/** All grantable gradients: [{ name, title, stops }] in table order. */
function getGradients() {
  return GRADIENTS.map(g => ({ ...g, stops: [...g.stops] }));
}

/**
 * Every viewer currently holding a granted color (the map panel's list):
 * [{ username, gradient, title, stops, hex }] sorted by username — gradient
 * rows carry the catalog title + stops (and hex: null), custom hex rows
 * carry the hex as both `hex` and `title` (stops: null, issue #60).
 */
function listGrantedColors() {
  const out = [];
  for (const [username, entry] of _colors) {
    const grant = _grantOf(entry);
    if (!grant) continue;
    if (isGradientColor(grant)) {
      const g = getGradient(grant);
      if (!g) continue; // renamed gradient — resolveColor drops it on next save
      out.push({ username, gradient: g.name, title: g.title, stops: [...g.stops], hex: null });
    } else {
      out.push({ username, gradient: null, title: grant, stops: null, hex: grant });
    }
  }
  return out.sort((a, b) => a.username.localeCompare(b.username));
}

/** The full palette: [{ name, title, hex }] in Twitch settings order. */
function getPalette() {
  return PALETTE.map(c => ({ ...c }));
}

function init() {
  _loadColors();
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  id: 'user-colors',

  init,
  onChatReady,
  processMessage,

  // Public API for other plugins
  getColor,
  setColor,
  resolveColor,
  getPalette,

  // Gradient colors (broadcaster-granted via the plugin map)
  setGrantedColor,
  clearGrantedColor,
  getGrant,
  getGradients,
  listGrantedColors,
  isGradientColor,
  gradientCss,
  _resetForTest,
};

/** Test hook: wipe the in-memory table (tests re-init to reload from disk). */
function _resetForTest() {
  if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
  _colors.clear();
}
