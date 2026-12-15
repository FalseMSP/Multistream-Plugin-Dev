'use strict';

/**
 * sub-counter plugin
 *
 * Keeps Discord voice channel names in sync with live counts:
 *   • YouTube subscriber count  → voice channel VOICE_CHANNEL_ID
 *   • Twitch follower count     → voice channel FOLLOWER_CHANNEL_ID
 *
 * Counts are updated:
 *   • At startup — fetched from the respective APIs.
 *   • On every event — incremented locally and debounced before rename.
 *
 * Issue #31 — fake estimation of the YT sub count: the Data API reports a
 * significant figure ("1.2K"), so the real number sits still for ages. Until
 * a poll CONFIRMS a jump of more than 10, the displayed count drifts
 * randomly up/down (±9, at least 2 per step, every 30 s) around the last
 * confirmed value. A confirmed jump snaps the display to the real count and
 * re-anchors the wobble. Drift state persists in drift.json across restarts.
 * Twitch followers are real Helix totals — no estimation.
 *
 * Dashboard-controlled (no chat command): the /subdrift slash command —
 * runnable from the dashboard's "/ Commands" panel or Discord — flips the
 * drift on/off (option on|off, bare = toggle) and is persisted in drift.json.
 * The OBS overlay animates every change as a SocialBlade-style ticker: the
 * number rolls smoothly up/down through the intermediate counts.
 *
 * Discord rate-limits channel renames to ~2 per 10 minutes per channel.
 * Issue #45 — renames now happen LESS often: the hard floor between API
 * calls is a full 10 minutes (one rename per Discord rate window, never
 * two, so the bot can no longer eat both slots of a window and 429 on the
 * next one), and a rename is only issued when the displayed number has
 * actually CHANGED by ≥1 since the last rename. Drift wobbles of ±9 keep
 * refreshing the overlay/widget but no longer rename the channel each
 * time — only every MIN_INTERVAL_MS, with the latest value.
 *
 * Uses the twitch and youtube modules' public APIs (getFollowerCount /
 * getSubscriberCount) via init(context) — no Helix or YouTube Data API
 * plumbing reimplemented locally.
 *
 * Voice channel IDs:
 *   YouTube subs:    1503249335884841060  →  "📊 Subs: 1,234"
 *   Twitch followers: 1503266381989281813  →  "👥 Followers: 5,678"
 */

const log       = require('../../logger');
const dashboard = require('../../dashboard');
const overlay   = require('../../overlay-server');
const fs        = require('fs');
const path      = require('path');
const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');

const OVERLAY_HTML = path.resolve(__dirname, 'overlay.html');
const DRIFT_STATE  = path.resolve(__dirname, 'drift.json');

// ── Config ────────────────────────────────────────────────────────────────────

const VOICE_CHANNEL_ID    = '1503249335884841060';
const FOLLOWER_CHANNEL_ID = '1503266381989281813';

const YT_LABEL_PREFIX     = '📊 Subs: ';
const TW_LABEL_PREFIX     = '👥 Followers: ';

// Issue #45: Discord allows ~2 renames per 10 min per channel, but hitting
// exactly 2 every window left zero headroom — a drift wobble at the wrong
// moment then a real sub/reconfirm fired the 3rd rename and Discord 429'd.
// One rename per 10-minute window (half the allowance) keeps the channel
// name fresh at a glance while making rate-limiting mathematically
// impossible for a single counter. The debounce still coalesces bursts.
const DEBOUNCE_MS     = 5_000;          // coalesce rapid events, then rename
const MIN_INTERVAL_MS = 10 * 60 * 1000; // issue #45: one rename per Discord window

// ── Fake-estimation drift (issue #31) ──────────────────────────────────────
// The true YT sub count from the Data API is rounded to a significant figure
// (channels above ~1k subs report like "1.2K"), so the counter sits still for
// ages. Until the API CONFIRMS a real jump of more than 10, the displayed
// count drifts randomly up/down around the last confirmed value so it keeps
// moving — "fake estimation of sub count to help ADHD people tweak harder".
//
//   confirmed:   the last count the API actually reported (significant figure)
//   displayed:   what the overlay/voice channel shows right now
//   enabled:     dashboard toggle (/subdrift) — ON by default; persisted so
//                a restart keeps the operator's choice
//
// A confirmed poll with (count - confirmed) > 10 snaps to the REAL number and
// re-anchors the wobble range. Repeats and lower/equal polls keep wobbling.
const DRIFT_MAX_JUMP   = 10;  // "more than 10" — significant-figure granularity
const DRIFT_WOBBLE_MS  = 30_000;
const DRIFT_MIN_STEP   = 2;   // never wobble by just 1 — always visibly moving

function _clampDisplayed(confirmed, displayed) {
  const lo = confirmed - 9, hi = confirmed + 9;
  if (displayed >= lo && displayed <= hi) return displayed;
  return Math.max(lo, Math.min(hi, displayed));
}

function _randInt(lo, hi) { return lo + Math.floor(Math.random() * (hi - lo + 1)); }

// Returns a new displayed value guaranteed to move at least DRIFT_MIN_STEP
// and stay within ±9 of the confirmed count. Prefers flipping direction so
// the motion looks organic (up, down, up…), but any sign is allowed.
function _nextWobble(confirmed, displayed) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const candidate = displayed + _randInt(DRIFT_MIN_STEP, 9) * (Math.random() < 0.5 ? -1 : 1);
    if (candidate !== displayed && Math.abs(candidate - confirmed) <= 9) return candidate;
  }
  // Fallback: mirror to the other side of the confirmed count.
  const mirrored = confirmed + (confirmed - displayed);
  return _clampDisplayed(confirmed, mirrored);
}

// ── State ─────────────────────────────────────────────────────────────────────

let _client = null; // discord.js Client, captured from init context
let _discordContext = null; // context.discord façade — late client pickup (renames only)

// Per-counter state — keyed by channel ID for symmetry
const _state = {
  [VOICE_CHANNEL_ID]: {
    count:        null,
    lastRenameAt: 0,
    lastRenamedValue: null,   // issue #45: last count actually written to Discord
    debounceTimer: null,
    pendingCount:  null,
    formatName:   n => YT_LABEL_PREFIX + Number(n).toLocaleString('en-US'),
  },
  [FOLLOWER_CHANNEL_ID]: {
    count:        null,
    lastRenameAt: 0,
    lastRenamedValue: null,   // issue #45
    debounceTimer: null,
    pendingCount:  null,
    formatName:   n => TW_LABEL_PREFIX + Number(n).toLocaleString('en-US'),
  },
};

// ── Fake-estimation drift (issue #31) — persisted to drift.json ─────────────
// { enabled: boolean, confirmed: number|null, displayed: number|null }
let _drift = { enabled: true, confirmed: null, displayed: null };

function _loadDrift() {
  try {
    const raw = JSON.parse(fs.readFileSync(DRIFT_STATE, 'utf8'));
    if (typeof raw?.enabled === 'boolean') _drift.enabled = raw.enabled;
    if (Number.isFinite(raw?.confirmed) && Number.isFinite(raw?.displayed)) {
      _drift.confirmed = raw.confirmed;
      _drift.displayed = raw.displayed;
    }
    log.info(`[sub-counter] Drift state resumed: enabled=${_drift.enabled} confirmed=${_drift.confirmed?.toLocaleString() ?? '—'} displayed=${_drift.displayed?.toLocaleString() ?? '—'}`);
  } catch { /* absent or corrupt — start fresh (enabled defaults to true) */ }
}

function _saveDrift() {
  try {
    fs.writeFileSync(DRIFT_STATE, JSON.stringify(_drift, null, 2));
  } catch (err) {
    log.warn('[sub-counter] Could not save drift state:', err.message);
  }
}

// Apply a confirmed API poll. Returns the number that should be DISPLAYED
// after this poll (the real count if it jumped by more than DRIFT_MAX_JUMP,
// else a fresh wobble of the drifting estimate). When drift is disabled the
// real count is always shown verbatim — no estimation at all.
function _applyConfirmedYtCount(count) {
  const first = _drift.confirmed == null;
  const jump  = first ? Infinity : count - _drift.confirmed;
  if (!_drift.enabled || first || jump > DRIFT_MAX_JUMP) {
    if (first) {
      log.info(`[sub-counter] YT sub count baseline: ${count.toLocaleString()}`);
    } else if (!_drift.enabled) {
      log.info(`[sub-counter] Drift OFF — showing real count ${count.toLocaleString()}`);
    } else {
      log.info(`[sub-counter] Confirmed YT jump +${jump} > ${DRIFT_MAX_JUMP} — snapping display to real count ${count.toLocaleString()}`);
    }
    _drift.confirmed = count;
    _drift.displayed = count;
    _saveDrift();
    return count;
  }
  // Not a significant jump: keep the confirmed anchor, wobble the display.
  const next = _nextWobble(_drift.confirmed, _drift.displayed);
  _drift.displayed = next;
  _saveDrift();
  return next;
}

let _driftTimer = null;

function _startDriftLoop() {
  if (_driftTimer) return;
  _driftTimer = setInterval(() => {
    if (!_drift.enabled) return;             // dashboard toggle — no wobble
    if (_drift.confirmed == null) return;     // nothing anchored yet — API hasn't reported
    const s = _state[VOICE_CHANNEL_ID];
    if (s.count === null) return;
    const next = _nextWobble(_drift.confirmed, _drift.displayed);
    if (next === _drift.displayed) return;
    _drift.displayed = next;
    _saveDrift();
    s.count = next;
    _notifyDashboard();
    _scheduleRename(VOICE_CHANNEL_ID, next);
  }, DRIFT_WOBBLE_MS);
  log.info(`[sub-counter] Fake-estimate drift loop started (±9 every ${DRIFT_WOBBLE_MS / 1000}s until a confirmed jump > ${DRIFT_MAX_JUMP}; /subdrift to toggle)`);
}

// ── Dashboard widget ──────────────────────────────────────────────────────────

dashboard.registerWidget('sub-counter', {
  title: 'Sub Counter',
  order: 50,
  icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"
           stroke="currentColor" stroke-width="2.2"
           stroke-linecap="round" stroke-linejoin="round">
           <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
           <circle cx="9" cy="7" r="4"/>
           <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
           <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
         </svg>`,
  render: (function render(data, el, esc, { badge }) {
    if (!data) {
      el.innerHTML = '<p style="color:var(--muted);font-size:12px">Waiting for data…</p>';
      badge.textContent = '';
      return;
    }
    var yt = data.yt  != null ? Number(data.yt).toLocaleString('en-US')  : '—';
    var tw = data.tw  != null ? Number(data.tw).toLocaleString('en-US')  : '—';
    badge.textContent = yt + ' / ' + tw;
    var driftOn = data.drift !== false; // absent = legacy payload → default ON
    el.innerHTML =
      '<div style="display:flex;flex-direction:column;gap:8px;padding:4px 0">' +
        '<div style="display:flex;justify-content:space-between;align-items:baseline;' +
            'padding:6px 0;border-bottom:1px solid var(--border)">' +
          '<span style="color:var(--muted);font-size:12px">📊 YouTube Subs</span>' +
          '<span style="font-family:var(--mono);font-size:22px;font-weight:900;color:var(--accent)">' +
            esc(yt) +
          '</span>' +
        '</div>' +
        '<div style="display:flex;justify-content:space-between;align-items:baseline;padding:6px 0">' +
          '<span style="color:var(--muted);font-size:12px">👥 Twitch Followers</span>' +
          '<span style="font-family:var(--mono);font-size:22px;font-weight:900;color:var(--accent)">' +
            esc(tw) +
          '</span>' +
        '</div>' +
        '<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-top:1px solid var(--border)">' +
          '<span style="color:var(--muted);font-size:11px">± Drift estimate ' +
            '(<span style="font-family:var(--mono)">/subdrift</span>)</span>' +
          '<span style="font-family:var(--mono);font-size:11px;font-weight:700;color:' +
            (driftOn ? '#4ade80' : 'var(--muted)') + '">' + (driftOn ? 'ON' : 'OFF') + '</span>' +
        '</div>' +
      '</div>';
  }).toString(),
});

function _notifyDashboard() {
  const data = {
    yt: _state[VOICE_CHANNEL_ID].count,
    tw: _state[FOLLOWER_CHANNEL_ID].count,
    drift: _drift.enabled, // issue #31: surface the toggle state to the widget
  };
  dashboard.updateWidget('sub-counter', data);
  overlay.updateSection('sub-counter', data);
}

// ── OBS overlay ───────────────────────────────────────────────────────────────
// Minimalist standalone browser-source page — separate from the dashboard
// widget above so it can be sized/positioned independently in OBS.

overlay.registerSection('sub-counter', {
  title: 'Sub Counter',
  order: 50,
  render: (function render() {}).toString(), // unused — standalone page has its own renderer
});

overlay.addRoute('/sub-counter', (req, res) => {
  try {
    const html = fs.readFileSync(OVERLAY_HTML, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch (e) {
    log.error('[sub-counter] Could not read overlay.html:', e.message);
    res.writeHead(500); res.end('Sub counter overlay not found');
  }
});

// Issue #42 — declare the page for the dashboard's Overlays tab.
overlay.registerOverlayPage('/sub-counter', {
  title:       'Sub Counter',
  description: 'SocialBlade-style rolling tickers: YouTube subs (± drift estimate) and Twitch followers.',
  width:       1200,
  height:      200,
  order:       50,
  sectionId:   'sub-counter',
  source:      'sub-counter',
});



/**
 * Rename a voice channel immediately, unless inside the rate-limit window —
 * in which case schedule a retry for when the cooldown expires.
 * Issue #45 addition: skip entirely when the formatted name would not
 * change (drift wobbles land here constantly; only a real delta renames).
 */
async function _applyRename(channelId, count) {
  const s    = _state[channelId];
  const now  = Date.now();
  const wait = MIN_INTERVAL_MS - (now - s.lastRenameAt);

  if (wait > 0) {
    if (!s.debounceTimer) {
      log.info(`[sub-counter] Rate-limit cooldown on ${channelId} — will rename in ${Math.ceil(wait / 1000)}s`);
      s.pendingCount  = count;
      s.debounceTimer = setTimeout(() => {
        s.debounceTimer = null;
        const n = s.pendingCount;
        s.pendingCount = null;
        _applyRename(channelId, n).catch(err =>
          log.error(`[sub-counter] Deferred rename error (${channelId}):`, err.message));
      }, wait);
    } else {
      s.pendingCount = count;
    }
    return;
  }

  if (!_client) {
    log.warn('[sub-counter] Discord client not available — skipping rename');
    return;
  }

  try {
    const channel = await _client.channels.fetch(channelId);
    if (!channel) {
      log.warn(`[sub-counter] Channel ${channelId} not found`);
      return;
    }

    const newName = s.formatName(count);
    if (channel.name === newName) {
      log.info(`[sub-counter] Channel ${channelId} name already correct — skipping rename`);
      return;
    }

    await channel.setName(newName);
    s.lastRenameAt = Date.now();
    s.lastRenamedValue = count;   // issue #45: remember what we wrote
    log.info(`[sub-counter] Channel ${channelId} renamed → "${newName}"`);
  } catch (err) {
    if (err.code === 50013) {
      log.error(`[sub-counter] Missing Permissions — grant the bot "Manage Channel" on channel ${channelId}`);
    } else {
      log.error(`[sub-counter] Failed to rename channel ${channelId}: code=${err.code} message=${err.message}`);
    }
  }
}

/**
 * Debounce wrapper — gift sub / follow bursts fire many events quickly.
 * Waits DEBOUNCE_MS of quiet before issuing the rename.
 * Issue #45: when the debounce fires but the value hasn't changed since the
 * last ACTUAL rename, the API call is skipped — the wobble loop calls this
 * every DRIFT_WOBBLE_MS, and only meaningful deltas reach Discord.
 */
function _scheduleRename(channelId, count) {
  const s = _state[channelId];
  s.pendingCount = count;

  if (s.debounceTimer) return; // already pending; pendingCount updated above

  s.debounceTimer = setTimeout(() => {
    s.debounceTimer = null;
    const n = s.pendingCount;
    s.pendingCount = null;
    if (n === s.lastRenamedValue) return;   // issue #45: no visible change
    _applyRename(channelId, n).catch(err =>
      log.error(`[sub-counter] Rename error (${channelId}):`, err.message));
  }, DEBOUNCE_MS);
}

// ── YouTube ───────────────────────────────────────────────────────────────────

async function _fetchYtSubCount() {
  if (!_youtube) {
    log.warn('[sub-counter] youtube module not in init context — cannot fetch YT sub count');
    return null;
  }
  try {
    return await _youtube.getSubscriberCount();
  } catch (err) {
    log.error('[sub-counter] Failed to fetch YouTube subscriber count:', err.message);
    return null;
  }
}

// ── Twitch ────────────────────────────────────────────────────────────────────

async function _fetchTwitchFollowerCount() {
  if (!_twitch) {
    log.warn('[sub-counter] twitch module not in init context — cannot fetch follower count');
    return null;
  }
  try {
    return await _twitch.getFollowerCount();
  } catch (err) {
    log.error('[sub-counter] Failed to fetch Twitch follower count:', err.message);
    return null;
  }
}

// ── Plugin lifecycle ──────────────────────────────────────────────────────────

// Captured from init(context). _twitch + _youtube are the main-module refs
// exposed via the documented init contract; _client is the discord.js Client
// (attached to context.discord.client after the bot logs in).
let _twitch  = null;
let _youtube = null;

function init(context) {
  _twitch  = context.twitch  ?? null;
  _youtube = context.youtube ?? null;
  _client  = context?.discord?.client ?? context?.client ?? null;
  _discordContext = context?.discord ?? null;

  // Issue #31: resume the drift state (and the dashboard toggle choice)
  // saved by the previous run before any poll or wobble touches it.
  _loadDrift();

  // RENAME-only client pickup. Data fetches (YT subs / Twitch followers)
  // go through the youtube/twitch context modules and need NO Discord
  // client — the old code nested the entire fetch/reconfirm/drift lifecycle
  // inside _whenReady(), which polls forever for context.discord.client.
  // With the discord plugin disabled that client never attaches, so the
  // counts were never fetched at all: the overlay/widget showed nothing
  // even though every data source was alive. Only channel renames need the
  // client; they degrade to a one-line warn when it's absent.
  function _whenClient(cb) {
    if (_client?.isReady?.()) { cb(); return; }
    if (_client) { _client.once('ready', cb); return; }
    // Poll for the discord client to be attached after login. The discord
    // module sets api.client = client inside startDiscordBot after login
    // completes, so we read it back via the same context reference. The
    // poll is deliberately leaky on the no-discord path (it keeps ticking
    // so a LATER runtime re-enable of the discord plugin still lights
    // renames up); it costs one cheap property read per 500 ms.
    const poll = setInterval(() => {
      const client = _discordContext?.client ?? context?.client;
      if (!client) return;
      _client = client;
      clearInterval(poll);
      if (_client.isReady()) cb();
      else _client.once('ready', cb);
    }, 500);
  }

  const queue = context.queue;

  if (!queue?.onMessage) {
    log.warn('[sub-counter] queue not in init context — no events will be received.');
  } else {
    queue.onMessage(msg => {
      // YouTube subscriber (issue #31: the count is a drifting estimate —
      // a live sub event nudges the CONFIRMED anchor up by 1; the displayed
      // value re-derives from it, so the wobble stays honest to events).
      if (msg?.platform === 'youtube' && msg?.type === 'subscribe') {
        const s = _state[VOICE_CHANNEL_ID];
        if (_drift.confirmed != null) {
          _drift.confirmed += 1;
          _saveDrift();
        }
        if (s.count !== null) {
          s.count = (_drift.confirmed != null)
            ? _clampDisplayed(_drift.confirmed, s.count)
            : s.count + 1;
          log.info(
            `[sub-counter] New YouTube subscriber: ${msg.username ?? '<anonymous>'} ` +
            `— count now ${s.count.toLocaleString()}`
          );
          _scheduleRename(VOICE_CHANNEL_ID, s.count);
          _notifyDashboard();
        }
        return;
      }

      // Twitch follow
      if (msg?.platform === 'twitch' && msg?.type === 'follow') {
        const s = _state[FOLLOWER_CHANNEL_ID];
        if (s.count !== null) {
          s.count += 1;
          log.info(
            `[sub-counter] New Twitch follower: ${msg.username ?? '<anonymous>'} ` +
            `— count now ${s.count.toLocaleString()}`
          );
          _scheduleRename(FOLLOWER_CHANNEL_ID, s.count);
          _notifyDashboard();
        }
        return;
      }
    }, 'sub-counter');
  }

  // ── Data lifecycle: runs IMMEDIATELY — no Discord involved. ──
  // The counts come from the youtube/twitch context modules; the old code
  // gated all of this behind _whenReady(discord client) which never fired
  // when the discord plugin was disabled (see comment in _whenClient).
  // YouTube subs — the initial poll anchors the drift estimate (issue #31).
  _fetchYtSubCount().then(count => {
    if (count == null) return;
    const shown = _applyConfirmedYtCount(count);
    _state[VOICE_CHANNEL_ID].count = shown;
    log.info(`[sub-counter] Initial YouTube subscriber count: ${shown.toLocaleString()} (API: ${count.toLocaleString()})`);
    _notifyDashboard();
    _whenClient(() =>
      _applyRename(VOICE_CHANNEL_ID, shown).catch(err =>
        log.error('[sub-counter] Initial YT rename error:', err.message)));
  });

  // Twitch followers
  _fetchTwitchFollowerCount().then(count => {
    if (count == null) return;
    _state[FOLLOWER_CHANNEL_ID].count = count;
    log.info(`[sub-counter] Initial Twitch follower count: ${count.toLocaleString()}`);
    _notifyDashboard();
    _whenClient(() =>
      _applyRename(FOLLOWER_CHANNEL_ID, count).catch(err =>
        log.error('[sub-counter] Initial Twitch rename error:', err.message)));
  });

  // Re-poll the YT sub count every 60 s (the API reports a significant
  // figure, so each poll either confirms a real jump > 10 → snap to the
  // actual number, or re-anchors a wobble) — and run the wobble loop that
  // keeps the displayed estimate moving between polls (issue #31).
  _startDriftLoop();
  _subReconfirmTimer = setInterval(() => {
    _fetchYtSubCount().then(count => {
      if (count == null) return;
      const s = _state[VOICE_CHANNEL_ID];
      if (s.count === null) {
        const shown = _applyConfirmedYtCount(count);
        s.count = shown;
        _notifyDashboard();
        return;
      }
      const shown = _applyConfirmedYtCount(count);
      if (shown !== s.count) {
        s.count = shown;
        _notifyDashboard();
        _scheduleRename(VOICE_CHANNEL_ID, shown);
      }
    }).catch(err => log.warn('[sub-counter] YT sub reconfirm poll failed:', err.message));
  }, SUB_RECONFIRM_MS);
}

// Re-poll cadence for confirming the real YT sub count. Deliberately slower
// than the youtube.js sub poller (60 s) — this loop only re-anchors drift.
const SUB_RECONFIRM_MS = 60_000;
let _subReconfirmTimer = null;

// ── Dashboard / Discord slash command (issue #31) ────────────────────────────
// "make it so instead of a chat command, its dashboard controlled" — the
// toggle is a REAL slash command, so it shows up in the dashboard's
// "/ Commands" panel (autocomplete + on/off dropdown) and in Discord.
// dispatchCommand → handlePluginInteraction → here; no chat parsing at all.

const commandSubDrift = new SlashCommandBuilder()
  .setName('subdrift')
  .setDescription('Toggle the fake sub-count drift estimate (issue #31)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addStringOption(o => o
    .setName('state')
    .setDescription('On or off (omit to toggle)')
    .addChoices(
      { name: 'on',  value: 'on' },
      { name: 'off', value: 'off' },
    ));

async function handleInteraction(interaction) {
  if (interaction.commandName !== 'subdrift') return false;

  await interaction.deferReply({ ephemeral: true });

  const picked = interaction.options.getString('state'); // 'on' | 'off' | null
  const next   = picked ? picked === 'on' : !_drift.enabled; // bare = toggle

  if (next === _drift.enabled) {
    await interaction.editReply(`ℹ️ Drift estimate is already **${next ? 'ON' : 'OFF'}**.`);
    return true;
  }

  _drift.enabled = next;
  _saveDrift();
  log.info(`[sub-counter] /subdrift ${next ? 'ON' : 'OFF'} by ${interaction.user?.tag ?? 'dashboard'}`);

  // When flipping OFF, immediately re-anchor the display to the last
  // confirmed real count so the overlay doesn't freeze on a wobbled value.
  // When flipping ON from a frozen real count, wobble straight away so the
  // effect is visible without waiting up to DRIFT_WOBBLE_MS.
  const s = _state[VOICE_CHANNEL_ID];
  if (!next && _drift.confirmed != null && s.count != null && s.count !== _drift.confirmed) {
    _drift.displayed = _drift.confirmed;
    s.count = _drift.confirmed;
    _saveDrift();
    _scheduleRename(VOICE_CHANNEL_ID, _drift.confirmed);
  } else if (next && _drift.confirmed != null && s.count != null && _drift.displayed === _drift.confirmed) {
    _drift.displayed = _nextWobble(_drift.confirmed, _drift.displayed);
    s.count = _drift.displayed;
    _saveDrift();
    _scheduleRename(VOICE_CHANNEL_ID, s.count);
  }
  _notifyDashboard();

  const state = next
    ? 'ON — the sub estimate wobbles (±9 every 30 s) until a confirmed jump > 10'
    : 'OFF — showing the real API count verbatim';
  await interaction.editReply(`✅ Drift estimate **${next ? 'ON' : 'OFF'}**.\n${state}`);
  return true;
}

// ── Exports ───────────────────────────────────────────────────────────────────

module.exports = {
  id: 'sub-counter',
  init,
  async processMessage(msg) { return { message: msg }; },

  // Plugin Map dependency declaration (connection-mapping follow-up):
  // which runtime context modules this plugin actually consumes. The map
  // turns these into 'data' edges so the dashboard shows the real data
  // wiring — e.g. that sub-counter pulls counts from twitch + youtube, and
  // only its channel RENAMES need discord (see _whenClient: data fetches
  // no longer wait on the discord client at all).
  contextDeps: [
    { id: 'queue',    label: 'sub / follow events' },
    { id: 'twitch',   label: 'follower count (Helix)' },
    { id: 'youtube',  label: 'subscriber count (Data API)' },
    { id: 'discord',  label: 'channel renames only', optional: true },
  ],

  // Dashboard + Discord slash command (issue #31 dashboard-controlled toggle)
  commands: [commandSubDrift],
  handleInteraction,

  // Test-only hooks (not part of the plugin contract) — drive the issue #31
  // drift behaviour without a Discord client or network.
  _applyConfirmedYtCount,
  _nextWobble,
  _clampDisplayed,
  _loadDrift,
  _getDriftEnabledForTest() { return _drift.enabled; },
  _resetDriftForTest() {
    _drift = { enabled: true, confirmed: null, displayed: null };
    try { fs.unlinkSync(DRIFT_STATE); } catch {}
    if (_driftTimer) { clearInterval(_driftTimer); _driftTimer = null; }
    if (_subReconfirmTimer) { clearInterval(_subReconfirmTimer); _subReconfirmTimer = null; }
    for (const s of Object.values(_state)) { s.count = null; }
  },
  _getDriftForTest() { return { ..._drift }; },
  _getDisplayedForTest() { return _state[VOICE_CHANNEL_ID].count; },
  _getFollowersForTest() { return _state[FOLLOWER_CHANNEL_ID].count; },
  _setDisplayedForTest(n) { _state[VOICE_CHANNEL_ID].count = n; },
};