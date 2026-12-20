'use strict';
/**
 * Twitch module
 * ─────────────
 * • Connects via tmi.js IRC WebSocket
 * • Mirrors chat messages → queue.pushMessage()
 * • Registers EventSub webhook for channel point redeems (works offline too)
 * • Registers ban/vip/unvip mod action handlers
 * • Logs bits (cheers) and subscription events
 */
const tmi = require('tmi.js');
const log = require('./logger');
const connections = require('./dashboard/connections');
const followGuard = require('./follow-guard');
const bannedUsers = require('./banned-users');
// ── Config ────────────────────────────────────────────────────────────────
const TOKEN       = process.env.TWITCH_TOKEN              ?? '';
const CLIENT_ID   = process.env.TWITCH_CLIENT_ID          ?? '';
const BOT_NICK    = process.env.TWITCH_BOT_NICK           ?? '';
const CHANNELS    = (process.env.TWITCH_CHANNELS ?? '').split(',').map(s => s.trim()).filter(Boolean);
const BROADCASTER = (process.env.TWITCH_BROADCASTER_LOGIN ?? CHANNELS[0] ?? '').trim();
// ── Third-party emotes (BTTV / FFZ / 7TV) ────────────────────────────────
//
// Fetched once at startup (global + channel-specific) and refreshed every hour.
// Stored as a flat { emoteName: imageUrl } map passed into every pushMessage().

/** @type {Record<string, string>} */
let _thirdPartyEmotes = {};

async function _fetchThirdPartyEmotes(channelLogin) {
  const { default: fetch } = await import('node-fetch');
  const map = {};

  // Strip any leading '#' that tmi.js channel names may have
  const login = channelLogin ? channelLogin.replace(/^#/, '').toLowerCase() : null;
  log.info(`[Twitch] Fetching third-party emotes. channelLogin=${JSON.stringify(channelLogin)} → login=${JSON.stringify(login)}`);
  if (!login) log.warn('[Twitch] No channel login — set TWITCH_BROADCASTER_LOGIN in env to load channel emotes');

  // ── BTTV global ──────────────────────────────────────────────────────────
  try {
    const r = await fetch('https://api.betterttv.net/3/cached/emotes/global');
    if (r.ok) {
      const d = await r.json();
      if (Array.isArray(d)) {
        for (const e of d) map[e.code] = `https://cdn.betterttv.net/emote/${e.id}/2x`;
      }
    }
  } catch (err) { log.warn('[Twitch] BTTV global fetch failed:', err.message); }

  // ── BTTV channel ─────────────────────────────────────────────────────────
  if (login) {
    try {
      const userId = await _resolveUserId(login);
      if (userId) {
        const r = await fetch(`https://api.betterttv.net/3/cached/users/twitch/${userId}`);
        if (r.ok) {
          const d = await r.json();
          const emotes = [...(d.channelEmotes ?? []), ...(d.sharedEmotes ?? [])];
          for (const e of emotes) map[e.code] = `https://cdn.betterttv.net/emote/${e.id}/2x`;
          log.info(`[Twitch] BTTV channel: loaded ${emotes.length} emotes for ${login}`);
        } else {
          log.warn(`[Twitch] BTTV channel fetch returned ${r.status} for ${login} (id: ${userId})`);
        }
      }
    } catch (err) { log.warn('[Twitch] BTTV channel fetch failed:', err.message); }
  }

  // ── FFZ global ───────────────────────────────────────────────────────────
  try {
    const r = await fetch('https://api.frankerfacez.com/v1/set/global');
    if (r.ok) {
      const d = await r.json();
      for (const set of Object.values(d.sets ?? {})) {
        for (const e of (set.emoticons ?? [])) {
          const url = e.urls?.['2'] ?? e.urls?.['1'];
          if (url) map[e.name] = url.startsWith('//') ? 'https:' + url : url;
        }
      }
    }
  } catch (err) { log.warn('[Twitch] FFZ global fetch failed:', err.message); }

  // ── FFZ channel ──────────────────────────────────────────────────────────
  if (login) {
    try {
      const r = await fetch(`https://api.frankerfacez.com/v1/room/${login}`);
      if (r.ok) {
        const d = await r.json();
        let count = 0;
        for (const set of Object.values(d.sets ?? {})) {
          for (const e of (set.emoticons ?? [])) {
            const url = e.urls?.['2'] ?? e.urls?.['1'];
            if (url) { map[e.name] = url.startsWith('//') ? 'https:' + url : url; count++; }
          }
        }
        log.info(`[Twitch] FFZ channel: loaded ${count} emotes for ${login}`);
      }
    } catch (err) { log.warn('[Twitch] FFZ channel fetch failed:', err.message); }
  }

  // ── 7TV global ───────────────────────────────────────────────────────────
  try {
    const r = await fetch('https://7tv.io/v3/emote-sets/global');
    if (r.ok) {
      const d = await r.json();
      for (const e of (d.emotes ?? [])) {
        const host = e.data?.host;
        if (!host) continue;
        const file = host.files?.find(f => f.name === '2x.webp') ?? host.files?.find(f => f.name === '2x.avif') ?? host.files?.[0];
        if (file) map[e.name] = `https:${host.url}/${file.name}`;
      }
    }
  } catch (err) { log.warn('[Twitch] 7TV global fetch failed:', err.message); }

  // ── 7TV channel ──────────────────────────────────────────────────────────
  // The v3 endpoint is GET /v3/users/twitch/:twitch_user_id
  // Response: { emote_set: { emotes: [{ name, data: { host: { url, files } } }] } }
  if (login) {
    try {
      const userId = await _resolveUserId(login);
      if (userId) {
        const r = await fetch(`https://7tv.io/v3/users/twitch/${userId}`);
        if (r.ok) {
          const d = await r.json();
          const emotes = d.emote_set?.emotes ?? [];
          let count = 0;
          for (const e of emotes) {
            const host = e.data?.host;
            if (!host) continue;
            const file = host.files?.find(f => f.name === '2x.webp') ?? host.files?.find(f => f.name === '2x.avif') ?? host.files?.[0];
            if (file) { map[e.name] = `https:${host.url}/${file.name}`; count++; }
          }
          log.info(`[Twitch] 7TV channel: loaded ${count} emotes for ${login}`);
        } else {
          log.warn(`[Twitch] 7TV channel fetch returned ${r.status} for ${login}`);
        }
      }
    } catch (err) { log.warn('[Twitch] 7TV channel fetch failed:', err.message); }
  }

  const count = Object.keys(map).length;
  log.info(`[Twitch] Third-party emotes loaded: ${count} total (BTTV + FFZ + 7TV)`);
  _thirdPartyEmotes = map;
}

/** Resolve Twitch login → numeric user ID.
 *  Tries Helix first; falls back to ivr.fi (no auth required) if Helix fails. */
let _broadcasterUserId = null;
async function _resolveUserId(login) {
  if (_broadcasterUserId) return _broadcasterUserId;
  const { default: fetch } = await import('node-fetch');

  // Primary: Helix API (needs CLIENT_ID + app token)
  try {
    const data = await helixRequest('GET', `/users?login=${login}`);
    _broadcasterUserId = data?.data?.[0]?.id ?? null;
  } catch (err) {
    log.warn(`[Twitch] _resolveUserId Helix failed for ${login}:`, err.message);
  }

  // Fallback: ivr.fi — public proxy, no auth needed
  if (!_broadcasterUserId) {
    try {
      const r = await fetch(`https://api.ivr.fi/v2/twitch/user?login=${encodeURIComponent(login)}`);
      if (r.ok) {
        const d = await r.json();
        _broadcasterUserId = d?.[0]?.id ?? null;
      }
    } catch (err) {
      log.warn(`[Twitch] _resolveUserId ivr.fi fallback failed for ${login}:`, err.message);
    }
  }

  if (_broadcasterUserId) log.info(`[Twitch] Resolved user ID for ${login}: ${_broadcasterUserId}`);
  else log.warn(`[Twitch] Could not resolve user ID for ${login} — channel emotes (BTTV/7TV) will be skipped`);
  return _broadcasterUserId;
}

// ── Helix API helper ──────────────────────────────────────────────────────
let _appToken       = null;
let _appTokenExpiry = 0;
async function getAppToken() {
  if (_appToken && Date.now() < _appTokenExpiry) return _appToken;
  const { default: fetch } = await import('node-fetch');
  const res  = await fetch(
    `https://id.twitch.tv/oauth2/token?client_id=${CLIENT_ID}&client_secret=${process.env.TWITCH_CLIENT_SECRET}&grant_type=client_credentials`,
    { method: 'POST' }
  );
  const data = await res.json();
  if (!data.access_token) throw new Error(`Failed to get app token: ${JSON.stringify(data)}`);
  _appToken       = data.access_token;
  _appTokenExpiry = Date.now() + (data.expires_in - 60) * 1000;
  log.info('[Twitch] App access token obtained');
  return _appToken;
}
async function helixRequest(method, path, body) {
  const { default: fetch } = await import('node-fetch');
  const appToken = await getAppToken();
  const res = await fetch(`https://api.twitch.tv/helix${path}`, {
    method,
    headers: {
      'Client-ID':     CLIENT_ID,
      'Authorization': `Bearer ${appToken}`,
      'Content-Type':  'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Twitch API ${res.status}: ${text}`);
  }
  return res.status === 204 ? null : res.json();
}
async function getBroadcasterId() {
  const data = await helixRequest('GET', `/users?login=${BROADCASTER}`);
  return data?.data?.[0]?.id ?? null;
}
// ── User token (broadcaster OAuth) ───────────────────────────────────────
// Required for EventSub subscriptions that need broadcaster-level scopes:
//   bits:read, channel:read:subscriptions, channel:manage:redemptions
// Loaded from .twitch-tokens.json written by twitch-auth.js.
// The token is refreshed automatically when it expires.

const fs        = require('fs');
const TOKEN_FILE = require('path').resolve('.twitch-tokens.json');

let _userTokenCache = null;

async function getUserToken() {
  // Load from disk if not in memory
  if (!_userTokenCache) {
    if (!fs.existsSync(TOKEN_FILE)) return null;
    try {
      _userTokenCache = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
    } catch {
      log.warn('[Twitch] Could not read .twitch-tokens.json');
      return null;
    }
  }

  // Refresh if expired (or within 60 s of expiry)
  if (Date.now() >= (_userTokenCache.expires_at ?? 0)) {
    log.info('[Twitch] User token expired — refreshing…');
    try {
      const { default: fetch } = await import('node-fetch');
      const res  = await fetch('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type:    'refresh_token',
          refresh_token: _userTokenCache.refresh_token,
          client_id:     CLIENT_ID,
          client_secret: process.env.TWITCH_CLIENT_SECRET,
        }),
      });
      const data = await res.json();
      if (!data.access_token) throw new Error(JSON.stringify(data));

      _userTokenCache = {
        access_token:  data.access_token,
        refresh_token: data.refresh_token ?? _userTokenCache.refresh_token,
        expires_at:    Date.now() + (data.expires_in - 60) * 1000,
        scopes:        data.scope ?? _userTokenCache.scopes,
      };
      fs.writeFileSync(TOKEN_FILE, JSON.stringify(_userTokenCache, null, 2));
      log.info('[Twitch] User token refreshed and saved.');
    } catch (err) {
      log.error('[Twitch] User token refresh failed:', err.message);
      // Surface in the connections widget (review W2: a dead user token
      // bricks reward management until a manual re-auth, and the operator
      // previously had no visible signal).
      connections.setStatus('eventsub', 'down', 'User token refresh failed — run twitch_auth.js');
      _userTokenCache = null;
      return null;
    }
  }

  return _userTokenCache.access_token;
}

/**
 * Like helixRequest but authenticates with the broadcaster's user OAuth token
 * instead of the app token. Required for endpoints that need user-level scopes
 * (e.g. channel:manage:redemptions for PATCH custom_rewards).
 */
async function helixUserRequest(method, path, body) {
  const { default: fetch } = await import('node-fetch');
  const userToken = await getUserToken();
  if (!userToken) throw new Error('Missing User OAUTH Token — run twitch-auth.js');
  const res = await fetch(`https://api.twitch.tv/helix${path}`, {
    method,
    headers: {
      'Client-ID':     CLIENT_ID,
      'Authorization': `Bearer ${userToken}`,
      'Content-Type':  'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Twitch API ${res.status}: ${text}`);
  }
  return res.status === 204 ? null : res.json();
}


// ── EventSub — channel point redeems + bits + subs ───────────────────────
//
// Webhook EventSub subscriptions ALWAYS use the app access token to create
// them — using a user token here is a 400 error. However, subscription types
// like channel.cheer and channel.subscribe require the broadcaster to have
// previously granted the relevant scopes (bits:read, channel:read:subscriptions)
// to your client ID via OAuth. Run twitch-auth.js once to perform that grant;
// after that the app token carries the necessary permissions automatically.

async function subscribeEventSub(broadcasterId, callbackUrl, secret, type, version, condition) {
  const existing = await helixRequest('GET', `/eventsub/subscriptions?type=${type}`);

  // Bug 2 fix: also check that the callback URL matches the current public URL.
  // A sub can be 'enabled' but pointing at a stale tunnel URL from a previous
  // run — in that case Twitch is sending events to a dead endpoint. We must
  // delete it and create a fresh one with the correct callback URL.
  //
  // Dedup matching: most subscription types key their condition on
  // `broadcaster_user_id`, but `channel.raid` uses `to_broadcaster_user_id`
  // (the channel being raided). We match either so the raid sub is correctly
  // recognised as already-active on subsequent restarts.
  const _matchesBroadcaster = (s) =>
    s.condition?.broadcaster_user_id === broadcasterId
    || s.condition?.to_broadcaster_user_id === broadcasterId;

  const activeMatch = existing?.data?.find(
    s => _matchesBroadcaster(s)
      && s.status === 'enabled'
      && s.transport?.callback === callbackUrl
  );
  if (activeMatch) {
    log.info(`[Twitch] EventSub subscription already active: ${type}`);
    return;
  }

  // Delete any enabled subs for this type that point at the wrong URL so
  // we don't accumulate orphaned subscriptions.
  const staleEnabled = existing?.data?.filter(
    s => _matchesBroadcaster(s)
      && s.status === 'enabled'
      && s.transport?.callback !== callbackUrl
  ) ?? [];
  for (const sub of staleEnabled) {
    try {
      await helixRequest('DELETE', `/eventsub/subscriptions?id=${sub.id}`);
      log.info(`[Twitch] Deleted stale enabled sub ${sub.id} (old callback: ${sub.transport?.callback})`);
    } catch (err) {
      log.warn(`[Twitch] Could not delete stale sub ${sub.id}:`, err.message);
    }
  }

  await helixRequest('POST', '/eventsub/subscriptions', {
    type,
    version,
    condition: condition ?? { broadcaster_user_id: broadcasterId },
    transport: { method: 'webhook', callback: callbackUrl, secret },
  });
  log.info(`[Twitch] EventSub subscription created: ${type}`);
}

async function setupEventSub(callbackUrl, secret) {
  if (!callbackUrl) {
    log.warn('[Twitch] No PUBLIC_URL set — EventSub disabled. Redeems only work while live via IRC tags.');
    connections.setStatus('eventsub', 'off', 'Not configured (no PUBLIC_URL)');
    return;
  }
  if (!CLIENT_ID || !process.env.TWITCH_CLIENT_SECRET) {
    log.warn('[Twitch] CLIENT_ID or CLIENT_SECRET missing — EventSub disabled.');
    return;
  }

  const hasUserToken = await getUserToken().then(t => !!t).catch(() => false);
  if (!hasUserToken) {
    log.warn('[Twitch] No broadcaster OAuth token found (.twitch-tokens.json missing or invalid).');
    log.warn('[Twitch] Run: node twitch-auth.js — this grants bits:read and channel:read:subscriptions');
    log.warn('[Twitch] to your client ID. Without it, cheer/sub EventSub subscriptions will 403.');
  }
  try {
    const broadcasterId = await getBroadcasterId();
    if (!broadcasterId) { log.warn('[Twitch] Could not resolve broadcaster ID'); return; }

    await subscribeEventSub(broadcasterId, callbackUrl, secret,
      'channel.channel_points_custom_reward_redemption.add', '1');

    // Automatic Reward Redemptions cover Twitch's built-in default rewards
    // (e.g. "Highlight My Message"). Kept for completeness.
    await subscribeEventSub(broadcasterId, callbackUrl, secret,
      'channel.channel_points_automatic_reward_redemption.add', '1');

    // channel.custom_power_up_redemption.add is the DEDICATED event for
    // custom Power-up redemptions (e.g. a "Gacha Pull" Power-up you define
    // yourself). Per the Twitch EventSub docs, the payload carries the
    // real power-up title + bits cost under event.custom_power_up.* —
    // richer and more reliable than the channel.bits.use firehose.
    // Requires bits:read scope.
    //
    // NOTE: channel.bits.use was previously subscribed here as well, but
    // has been REMOVED. It fired for ALL bits usage (cheers, built-in
    // Power-ups, AND custom Power-ups), which created a double-counting
    // risk with channel.cheer and channel.custom_power_up_redemption.add.
    // The current routing is:
    //   • Plain cheers    → channel.cheer → pushDonation({type:'bits'}) → gacha bits handler
    //   • Custom Power-ups → channel.custom_power_up_redemption.add → pushRedeem({source:'power_up'}) → gacha-powerup-pull
    //   • Built-in Power-ups (Celebration etc.) → NOT handled (no gacha trigger — they're not gacha-related)
    // Each bits event triggers the gacha system EXACTLY ONCE.
    await subscribeEventSub(broadcasterId, callbackUrl, secret,
      'channel.custom_power_up_redemption.add', '1');

    await subscribeEventSub(broadcasterId, callbackUrl, secret,
      'channel.cheer', '1');

    await subscribeEventSub(broadcasterId, callbackUrl, secret,
      'channel.subscribe', '1');

    await subscribeEventSub(broadcasterId, callbackUrl, secret,
      'channel.subscription.gift', '1');

    await subscribeEventSub(broadcasterId, callbackUrl, secret,
      'channel.subscription.message', '1');

    // channel.follow v2 requires moderator_user_id in addition to broadcaster_user_id.
    // Using the broadcaster as their own moderator is always valid.
    await subscribeEventSub(broadcasterId, callbackUrl, secret,
      'channel.follow', '2',
      { broadcaster_user_id: broadcasterId, moderator_user_id: broadcasterId });

    // channel.raid v1: fires when ANY channel raids or is raided. We only want
    // raids INTO this broadcaster's channel, so the condition keys on
    // `to_broadcaster_user_id`. The event payload carries the raider's display
    // name in `from_broadcaster_user_name` and the viewer count in `viewers`
    // (which may be null if the raiding channel had no viewers).
    //
    // No extra OAuth scope is required for channel.raid beyond the standard
    // moderator/broadcaster grant — the existing token setup is sufficient.
    await subscribeEventSub(broadcasterId, callbackUrl, secret,
      'channel.raid', '1',
      { to_broadcaster_user_id: broadcasterId });

  } catch (err) {
    log.warn('[Twitch] EventSub setup failed:', err.message);
    connections.setStatus('eventsub', 'down', 'Setup failed: ' + err.message);
    return;
  }
  connections.setStatus('eventsub', 'ok', 'Subscriptions registered');
}
// ── EventSub event handlers (called from your webhook router) ─────────────
function handleEventSubNotification(type, event, queue) {
  switch (type) {
    case 'channel.channel_points_custom_reward_redemption.add':
      queue.pushRedeem({
        username:  event.user_name,
        title:     event.reward.title,
        cost:      event.reward.cost,
        input:     event.user_input || null,
        timestamp: new Date(event.redeemed_at),
      });
      log.info(`[Twitch] Redeem: ${event.user_name} → "${event.reward.title}" (${event.reward.cost} pts)`);
      break;

    case 'channel.channel_points_automatic_reward_redemption.add': {
      // Covers Twitch default rewards AND bits-funded Power-ups (including
      // custom Power-ups like a streamer-defined "Gacha Pull"). The reward
      // doesn't always carry a human title the way custom rewards do, so we
      // fall back to `reward.type` (Twitch's enum, e.g. "gigantify_an_emote")
      // with underscores turned into spaces.
      const rewardTitle = event.reward?.title
        || (event.reward?.type ? String(event.reward.type).replace(/_/g, ' ') : 'Power-Up');
      queue.pushRedeem({
        username:   event.user_name,
        title:      rewardTitle,
        cost:       event.reward?.cost ?? 0,
        input:      event.message?.text || event.user_input || null,
        timestamp:  new Date(event.redeemed_at),
        source:     'power_up',
        rewardType: event.reward?.type ?? null,
      });
      log.info(`[Twitch] Power-up/automatic redeem: ${event.user_name} → "${rewardTitle}"`);
      break;
    }

    case 'channel.custom_power_up_redemption.add': {
      // Dedicated custom-Power-up event. Per the Twitch EventSub docs, the
      // payload shape is:
      //   event.user_name, event.user_input, event.redeemed_at,
      //   event.custom_power_up.id / .title / .bits / .prompt,
      //   event.status ('unfulfilled' | 'fulfilled' | 'canceled')
      //
      // NOTE: the power-up metadata lives under event.custom_power_up.*,
      // NOT event.reward.* (which is the shape for regular channel-point
      // rewards). The previous version of this handler read event.reward
      // and always fell back to the literal "Custom Power-Up" string —
      // that's why the log showed 'Custom Power-Up' instead of the real
      // title like 'Gacha Pull'.
      const cpu  = event.custom_power_up || {};
      const bits = Number(cpu.bits) || 0;
      const rewardTitle = cpu.title || 'Custom Power-Up';

      queue.pushRedeem({
        username:   event.user_name,
        title:      rewardTitle,
        cost:       bits,
        input:      event.user_input || null,
        timestamp:  new Date(event.redeemed_at ?? Date.now()),
        source:     'power_up',
        rewardType: 'custom_power_up',
        powerUpId:  cpu.id || null,
      });
      log.info(
        `[Twitch] Custom Power-up redeemed: ${event.user_name} → "${rewardTitle}" ` +
        `(${bits} bits, id=${cpu.id || '?'})`
      );
      break;
    }

    case 'channel.cheer':
      // Plain cheers only — Power-up redemptions do NOT fire this event
      // (custom Power-ups fire channel.custom_power_up_redemption.add
      // instead, and built-in Power-ups are not subscribed at all).
      // So this is the SOLE entry point for bits → gacha pulls, and
      // there's no double-counting risk here.
      queue.pushDonation({
        platform:  'twitch',
        type:      'bits',
        username:  event.user_name ?? 'anonymous',
        amount:    event.bits,
        message:   event.message || null,
        timestamp: new Date(event.broadcasted_at ?? Date.now()),
      });
      log.info(`[Twitch] Cheer: ${event.user_name} cheered ${event.bits} bits`);
      break;

    case 'channel.subscribe':
      queue.pushDonation({
        platform:  'twitch',
        type:      'sub',
        username:  event.user_name,
        tier:      event.tier,
        gifted:    event.is_gift,
        timestamp: new Date(),
      });
      log.info(`[Twitch] Sub: ${event.user_name} (Tier ${event.tier})`);
      break;

    case 'channel.subscription.gift':
      // EventSub fires ONE event per gift transaction, with `event.total`
      // being the number of subs in this gift (NOT cumulative). Send a
      // single donation event with `quantity: event.total` so downstream
      // consumers can render it as one "X gifted 5 subs!" embed / one
      // gacha grid reveal / one TNT award of (5 × TNT_PER_EVENT), etc.
      // (Previously this looped `event.total` times pushing quantity:1
      // each iteration, which spammed Discord with N embeds per gift and
      // prevented the gacha grid reveal from firing.)
      //
      // Recipients aren't known at this point — Twitch sends them later
      // as individual `channel.subscribe` events with `is_gift: true`.
      queue.pushDonation({
        platform:   'twitch',
        type:       'subgift',
        username:   event.user_name ?? 'anonymous',
        recipient:  null,
        tier:       event.tier,
        quantity:   Math.max(1, Number(event.total) || 1),
        cumulative: event.cumulative_total ?? null,
        timestamp:  new Date(),
      });
      log.info(`[Twitch] Sub gift: ${event.user_name} gifted ${event.total} subs`);
      break;

    case 'channel.subscription.message':
      queue.pushDonation({
        platform:  'twitch',
        type:      'resub',
        username:  event.user_name,
        tier:      event.tier,
        months:    event.cumulative_months,
        streak:    event.streak_months ?? null,
        message:   event.message?.text || null,
        timestamp: new Date(),
      });
      log.info(`[Twitch] Resub: ${event.user_name} (${event.cumulative_months} months)`);
      break;

    case 'channel.follow': {
      // Guard against unfollow → refollow farming: Twitch fires
      // channel.follow again for a refollow, which would otherwise
      // re-trigger the entire follow reward pipeline (TNT points,
      // gacha-at-home pulls, event feed, Discord announcement, sub-counter
      // bump, etc.) for free every time someone unfollows and refollows.
      if (!followGuard.shouldTriggerFollowPipeline(event.user_id, event.user_name)) {
        break;
      }
      queue.pushDonation({
        platform:  'twitch',
        type:      'follow',
        username:  event.user_name,
        timestamp: new Date(event.followed_at ?? Date.now()),
      });
      log.info(`[Twitch] Follow: ${event.user_name}`);
      break;
    }

    case 'channel.raid':
      // EventSub fires for raids in both directions; we subscribed with
      // `to_broadcaster_user_id` so we only receive raids INTO our channel.
      // Push as a synthetic message (type:'raid') — NOT a donation — so the
      // gacha plugin's onDonation handler never sees it and no pull fires.
      // index.js's onMessage builds the ⚔️ announcement from this message.
      queue.pushMessage({
        platform: 'twitch',
        username: event.from_broadcaster_user_name,
        message:  `${event.from_broadcaster_user_name} raided with ${event.viewers ?? 0} viewers!`,
        type:     'raid',
        viewers:  Number(event.viewers) || 0,
      });
      log.info(`[Twitch] Raid: ${event.from_broadcaster_user_name} raided with ${event.viewers ?? 0} viewers`);
      break;

    default:
      log.warn('[Twitch] Unhandled EventSub type:', type);
  }
}

// ── Mod actions ───────────────────────────────────────────────────────────

async function twitchBan(platform, username, reason, opts = {}) {
  const broadcasterId = await getBroadcasterId();
  // Resolve target user ID
  const userData = await helixRequest('GET', `/users?login=${username}`);
  const userId   = userData?.data?.[0]?.id;
  if (!userId) throw new Error(`User not found: ${username}`);
  // Ban endpoint requires broadcaster/moderator user OAuth token, not app token
  await helixUserRequest('POST', `/moderation/bans?broadcaster_id=${broadcasterId}&moderator_id=${broadcasterId}`, {
    data: { user_id: userId, reason: reason ?? '' },
  });
  log.info(`[Twitch] Banned: ${username}`);
  // Direct mark so a dashboard/Discord ban is never lost to an IRC hiccup —
  // the IRC 'ban' echo also reports it and markBanned dedupes the pair.
  bannedUsers.markBanned(username, { platform: 'twitch', reason: reason ?? '', bannedBy: opts.bannedBy ?? '' });
}

async function twitchTimeout(platform, username, duration, reason, opts = {}) {
  const broadcasterId = await getBroadcasterId();
  const userData = await helixRequest('GET', `/users?login=${username}`);
  const userId   = userData?.data?.[0]?.id;
  if (!userId) throw new Error(`User not found: ${username}`);
  // Timeout is the same ban endpoint but with duration set
  await helixUserRequest('POST', `/moderation/bans?broadcaster_id=${broadcasterId}&moderator_id=${broadcasterId}`, {
    data: { user_id: userId, duration: Number(duration), reason: reason ?? '' },
  });
  log.info(`[Twitch] Timed out: ${username} for ${duration}s`);
  // Direct mark (see twitchBan) — the IRC 'timeout' echo dedupes against it.
  bannedUsers.markBanned(username, { platform: 'twitch', durationSec: Number(duration), reason: reason ?? '', bannedBy: opts.bannedBy ?? '' });
}

async function twitchVip(platform, username) {
  const broadcasterId = await getBroadcasterId();
  const userData = await helixRequest('GET', `/users?login=${username}`);
  const userId   = userData?.data?.[0]?.id;
  if (!userId) throw new Error(`User not found: ${username}`);
  await helixRequest('POST', `/channels/vips?broadcaster_id=${broadcasterId}&user_id=${userId}`);
}

async function twitchUnvip(platform, username) {
  const broadcasterId = await getBroadcasterId();
  const userData = await helixRequest('GET', `/users?login=${username}`);
  const userId   = userData?.data?.[0]?.id;
  if (!userId) throw new Error(`User not found: ${username}`);
  await helixRequest('DELETE', `/channels/vips?broadcaster_id=${broadcasterId}&user_id=${userId}`);
}

// ── IRC client ────────────────────────────────────────────────────────────

let _tmiClient = null;

// Throttle for the "IRC not connected" warn — plugins fire this on every
// reply (timers, commands, streaks), so warn at most once a minute.
let _lastSayWarn = 0;

/**
 * Send a message to the primary Twitch channel.
 *
 * ALWAYS returns a Promise — every plugin replies via `send(text).catch(...)`,
 * so a bare `undefined` here becomes "Cannot read properties of undefined
 * (reading 'catch')" and (for timer-driven callers like discord-reminder) an
 * unhandled rejection. Returned promise never rejects: send errors are
 * logged here so callers don't need their own .catch to avoid noise.
 *
 * @param {string} text
 * @returns {Promise<void>}
 */
function say(text) {
  if (!_tmiClient || !CHANNELS.length) {
    if (Date.now() - _lastSayWarn > 60_000) {
      _lastSayWarn = Date.now();
      log.warn('[Twitch] say() — IRC client not connected, dropping message');
    }
    return Promise.resolve();
  }
  return _tmiClient.say(CHANNELS[0], text).catch(err => log.error('[Twitch] say() error:', err.message));
}

async function startTwitch(queue) {
  if (!TOKEN || !BOT_NICK || !CHANNELS.length) {
    log.warn('[Twitch] IRC credentials incomplete — chat mirroring disabled.');
    return null;
  }

  const client = new tmi.Client({
    options:    { debug: false },
    identity:   { username: BOT_NICK, password: TOKEN },
    channels:   CHANNELS,
    connection: { reconnect: true, secure: true },
  });

  // Fetch BTTV/FFZ/7TV emotes now, then refresh every hour
  _fetchThirdPartyEmotes(BROADCASTER).catch(err => log.warn('[Twitch] Third-party emote fetch error:', err.message));
  setInterval(() => {
    _fetchThirdPartyEmotes(BROADCASTER).catch(err => log.warn('[Twitch] Third-party emote refresh error:', err.message));
  }, 60 * 60 * 1000);

  client.on('message', (channel, tags, message, self) => {
    if (self) return;
    const username = tags['display-name'] ?? tags.username ?? 'unknown';

    // IRC tag fallback for redeems (only fires while live, cost not available)
    if (tags['custom-reward-id']) {
      log.debug('[Twitch] Redeem via IRC tag (no cost):', username);
      queue.pushRedeem({
        username,
        title:     tags['msg-id'] ?? 'Custom Reward',
        cost:      0,
        input:     message || null,
        timestamp: new Date(),
      });
      return;
    }
    log.debug(`[Twitch] Chat [${channel}] ${username}: ${message}`);
    queue.pushMessage({
      platform: 'twitch',
      username,
      message,
      color:           tags['color'] ?? '',
      emotes:          tags['emotes-raw'] ?? '',   // raw string e.g. "302856228:0-6,8-14/emotesv2_abc:16-22"
      thirdPartyEmotes: _thirdPartyEmotes,
      // Raw badges tag, e.g. "broadcaster/1,subscriber/3,vip/0" — consumed by
      // the member-tiers plugin (issue #26) for subscriber-tier XP/points
      // boosts and supporter badges on the dashboard / overlay (issue #30).
      twitchBadges:    tags['badges-raw'] ?? tags.badges ?? '',
      // Stable Twitch user id (IRC 'user-id' tag) — the viewer-registry
      // plugin (issues #51/#52) keys prior-name history on it, the same way
      // yt-identity keys YouTube renames on channelId.
      userId:          tags['user-id'] ?? '',
    });
  });

  // ── Twitch watch-streak share (USERNOTICE msg-id=viewermilestone) ────────
  // Fires when a viewer clicks "Share Watch Streak" in the Twitch UI.
  // Tags of interest:
  //   msg-id            = 'viewermilestone'
  //   msg-param-value   = streak length in consecutive streams (string)
  //   display-name      = viewer's display name
  client.on('raw_message', (messageData) => {
    if (messageData?.command !== 'USERNOTICE') return;
    const tags = messageData.tags ?? {};
    if (tags['msg-id'] !== 'viewermilestone') return;

    const username    = tags['display-name'] ?? tags.login ?? 'unknown';
    const streakCount = parseInt(tags['msg-param-value'] ?? '0', 10);
    if (!streakCount || streakCount < 1) return;

    log.info(`[Twitch] Watch streak share: ${username} — ${streakCount} stream(s)`);
    queue.pushMessage({
      platform: 'twitch',
      username,
      message:  tags['system-msg'] ?? `${username} has watched ${streakCount} streams in a row!`,
      type:     'watch-streak',
      streak:   streakCount,
    });
  });

  // Bits, sub, and raid events are handled exclusively via EventSub webhooks
  // (channel.cheer, channel.subscribe, channel.subscription.gift,
  //  channel.subscription.message, channel.raid). IRC fallbacks removed to
  //  prevent duplicate notifications.

  // ── Raids ─────────────────────────────────────────────────────────────
  // Raids are handled exclusively via the EventSub `channel.raid` webhook
  // (see setupEventSub + handleEventSubNotification above) — same pattern
  // as bits/subs. The IRC 'raided' event is kept only as a debug log so we
  // can see raids arriving at the IRC layer even if EventSub is delayed or
  // misconfigured; we deliberately do NOT push it to the queue, otherwise
  // every raid would announce twice.
  //
  // If you don't have a public HTTPS URL set (PUBLIC_URL env var), EventSub
  // can't be set up and raids will not announce at all — same limitation as
  // bits/subs. Run behind a tunnel (cloudflared, ngrok, etc.) to enable.
  client.on('raided', (channel, username, viewers) => {
    log.info(`[Twitch] Raid (IRC log only — EventSub handles the announcement): ${username} raided ${channel} with ${viewers} viewers`);
  });

  // ── Mod / channel actions ─────────────────────────────────────────────
  // IRC reports bans from EVERY moderator in the channel — dashboard modal,
  // Discord /ban, repeat-ban, or someone in Twitch's own UI — and echoes our
  // own Helix bans (markBanned dedupes that double report). A ban here feeds
  // the dashboard strikethrough + overlay purge via the banned-users
  // registry; see src/banned-users.js for the full wiring map.
  client.on('ban', (channel, username, reason, tags) => {
    log.info(`[Twitch] Ban: ${username} banned in ${channel}${reason ? ` (reason: ${reason})` : ''}`);
    // IRC CLEARCHAT does not name the issuing moderator — Twitch never sends
    // it — so external-mod bans can only be attributed anonymously.
    bannedUsers.markBanned(username, { platform: 'twitch', reason: reason || '', bannedBy: 'a Twitch moderator' });
  });

  client.on('timeout', (channel, username, reason, duration, tags) => {
    log.info(`[Twitch] Timeout: ${username} timed out for ${duration}s in ${channel}${reason ? ` (reason: ${reason})` : ''}`);
    // Timeouts are temporary bans — the registry's TTL lets the viewer chat
    // (and appear) normally again once the duration lapses.
    bannedUsers.markBanned(username, { platform: 'twitch', durationSec: duration, reason: reason || '', bannedBy: 'a Twitch moderator' });
  });

  client.on('messagedeleted', (channel, username, deletedMessage, tags) => {
    log.info(`[Twitch] Message deleted: [${channel}] ${username}: "${deletedMessage}"`);
  });

  client.on('clearchat', (channel) => {
    log.info(`[Twitch] Chat cleared in ${channel}`);
  });

  // ── Mod list changes ──────────────────────────────────────────────────
  client.on('mod', (channel, username) => {
    log.info(`[Twitch] Modded: ${username} in ${channel}`);
  });

  client.on('unmod', (channel, username) => {
    log.info(`[Twitch] Unmodded: ${username} in ${channel}`);
  });

  // ── Channel state changes ─────────────────────────────────────────────
  client.on('slowmode', (channel, enabled, length) => {
    log.info(`[Twitch] Slow mode ${enabled ? `enabled (${length}s)` : 'disabled'} in ${channel}`);
  });

  client.on('subscribers', (channel, enabled) => {
    log.info(`[Twitch] Subscribers-only mode ${enabled ? 'enabled' : 'disabled'} in ${channel}`);
  });

  client.on('emoteonly', (channel, enabled) => {
    log.info(`[Twitch] Emote-only mode ${enabled ? 'enabled' : 'disabled'} in ${channel}`);
  });

  client.on('followersonly', (channel, enabled, length) => {
    log.info(`[Twitch] Followers-only mode ${enabled ? `enabled (${length}m)` : 'disabled'} in ${channel}`);
  });

  client.on('r9kbeta', (channel, enabled) => {
    log.info(`[Twitch] Unique-chat (r9k) mode ${enabled ? 'enabled' : 'disabled'} in ${channel}`);
  });

  // ── Hosting (legacy, still fires on some accounts) ────────────────────
  client.on('hosting', (channel, target, viewers) => {
    log.info(`[Twitch] Hosting: ${channel} is hosting ${target} (${viewers} viewers)`);
  });

  client.on('unhost', (channel, viewers) => {
    log.info(`[Twitch] Unhost: ${channel} stopped hosting`);
  });

  // ── Connection lifecycle ──────────────────────────────────────────────
  client.on('join', (channel, username, self) => {
    if (self) log.info(`[Twitch] Joined channel: ${channel}`);
  });

  client.on('part', (channel, username, self) => {
    if (self) log.info(`[Twitch] Left channel: ${channel}`);
  });

  client.on('reconnect', () => {
    log.info('[Twitch] Reconnecting…');
    connections.setStatus('twitch-irc', 'degraded', 'Reconnecting…');
  });

  client.on('disconnected', (reason) => {
    log.warn('[Twitch] Disconnected:', reason);
    connections.setStatus('twitch-irc', 'down', 'Disconnected: ' + reason);
    setTimeout(() => client.connect().catch(log.error), 5000);
  });
  await client.connect();
  connections.setStatus('twitch-irc', 'ok', 'IRC connected');
  log.info('[Twitch] tmi.js client ready');
  _tmiClient = client;
  return client;
}
// ── Channel point reward management ──────────────────────────────────────

/**
 * Enable or disable a custom channel point reward by name.
 * Uses the broadcaster's user OAuth token (helixUserRequest) so it works on
 * manually-created rewards too, not just ones created by this app's client ID.
 *
 * @param {string}  rewardName  Exact display name of the reward
 * @param {boolean} enabled
 * @returns {Promise<boolean>}  true if the reward was found and updated
 */
async function setRewardEnabled(rewardName, enabled) {
  try {
    const broadcasterId = await getBroadcasterId();
    if (!broadcasterId) {
      log.warn('[Twitch] setRewardEnabled: could not resolve broadcaster ID');
      return false;
    }

    const data = await helixUserRequest(
      'GET',
      `/channel_points/custom_rewards?broadcaster_id=${broadcasterId}`
    );
    const rewards = data?.data ?? [];
    const reward  = rewards.find(r => r.title === rewardName);

    if (!reward) {
      log.warn(`[Twitch] setRewardEnabled: reward not found — "${rewardName}"`);
      return false;
    }

    await helixUserRequest(
      'PATCH',
      `/channel_points/custom_rewards?broadcaster_id=${broadcasterId}&id=${reward.id}`,
      { is_enabled: enabled }
    );
    log.info(`[Twitch] Reward "${rewardName}" ${enabled ? 'enabled' : 'disabled'}`);
    return true;
  } catch (err) {
    log.error(`[Twitch] setRewardEnabled("${rewardName}", ${enabled}) failed:`, err.message);
    return false;
  }
}

// ── Stream info update (title, category, tags) ────────────────────────────
 
/**
 * Update any combination of stream title, category (game), and tags
 * for the broadcaster's Twitch channel.
 *
 * All fields are optional — only the fields you supply will be changed.
 * Omitting a field leaves it unchanged on Twitch's side because PATCH
 * /channels ignores missing keys.
 *
 * Requires the broadcaster user OAuth token with channel:manage:broadcast.
 * The token must be in .twitch-tokens.json (written by twitch-auth.js).
 *
 * @param {{ title?: string, category?: string, tags?: string[] }} opts
 *   title    — Stream title (max 140 chars)
 *   category — Game/category name (e.g. "Just Chatting"). Resolved to a
 *              game_id via GET /helix/games before the PATCH.
 *   tags     — Array of free-form tag strings (max 10, each max 25 chars).
 *              Pass an empty array [] to clear all tags.
 */
async function updateStreamInfo({ title, category, tags } = {}) {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');

  const body = {};

  if (title !== undefined && title !== null) {
    body.title = String(title).slice(0, 140);
  }

  if (category !== undefined && category !== null && category !== '') {
    // Resolve category name → game_id
    const gamesData = await helixRequest('GET', `/games?name=${encodeURIComponent(category)}`);
    const game = gamesData?.data?.[0];
    if (!game) throw new Error(`Twitch category not found: "${category}"`);
    body.game_id = game.id;
    log.info(`[Twitch] Resolved category "${category}" → game_id ${game.id}`);
  }

  if (tags !== undefined && tags !== null) {
    // Sanitise: max 10 tags, each trimmed to 25 chars, no empty strings
    body.tags = tags
      .map(t => String(t).trim().slice(0, 25))
      .filter(Boolean)
      .slice(0, 10);
  }

  if (Object.keys(body).length === 0) {
    log.warn('[Twitch] updateStreamInfo called with no fields to update');
    return;
  }

  await helixUserRequest(
    'PATCH',
    `/channels?broadcaster_id=${broadcasterId}`,
    body
  );

  const parts = [
    body.title    !== undefined ? `title="${body.title}"`          : null,
    body.game_id  !== undefined ? `category="${category}"`         : null,
    body.tags     !== undefined ? `tags=[${body.tags.join(', ')}]` : null,
  ].filter(Boolean);
  log.info(`[Twitch] Stream info updated: ${parts.join(', ')}`);
}

// ── Channel point reward CRUD ──────────────────────────────────────────────
//
// Exposed so plugins (create-reward, 0yt-points, minecraft-link) stop
// reimplementing helixUserRequest calls inline. All reward operations use
// the broadcaster's user OAuth token (helixUserRequest) so they work on
// manually-created rewards too, not just ones created by this app's client ID.
//
// Reward shape (Twitch Helix):
//   { id, title, prompt, cost, is_enabled, is_paused, background_color,
//     ... }
//
// We cache the reward list for 60s to avoid hammering Helix on every lookup.

let _rewardsCache     = null;
let _rewardsCacheAt    = 0;
const REWARDS_CACHE_TTL = 60_000;

async function _invalidateRewardsCache() {
  _rewardsCache  = null;
  _rewardsCacheAt = 0;
}

/**
 * List all custom channel point rewards for the broadcaster.
 * Cached for 60s; pass { force: true } to bypass.
 * @returns {Promise<Array>} Array of reward objects from Helix
 */
async function listRewards({ force = false } = {}) {
  if (!force && _rewardsCache && Date.now() - _rewardsCacheAt < REWARDS_CACHE_TTL) {
    return _rewardsCache;
  }
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');
  const data = await helixUserRequest(
    'GET',
    `/channel_points/custom_rewards?broadcaster_id=${broadcasterId}&only_manageable_rewards=false`
  );
  _rewardsCache     = data?.data ?? [];
  _rewardsCacheAt    = Date.now();
  return _rewardsCache;
}

/**
 * Find a reward by exact title (case-sensitive).
 * @param {string} title
 * @returns {Promise<object|null>}
 */
async function getRewardByTitle(title) {
  const rewards = await listRewards();
  return rewards.find(r => r.title === title) ?? null;
}

/**
 * Create a new custom channel point reward.
 * @param {{ title: string, cost: number, prompt?: string, background_color?: string, is_enabled?: boolean, is_user_input_required?: boolean }} opts
 * @returns {Promise<object>} The created reward object (includes .id)
 */
async function createReward(opts) {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');
  if (!opts?.title)   throw new Error('createReward: opts.title is required');
  if (!opts?.cost)    throw new Error('createReward: opts.cost is required');

  const body = {
    title:             String(opts.title).slice(0, 45),
    cost:              Number(opts.cost),
    prompt:            opts.prompt ?? '',
    is_enabled:        opts.is_enabled ?? true,
    is_user_input_required: opts.is_user_input_required ?? false,
  };
  if (opts.background_color) body.background_color = opts.background_color;

  const data = await helixUserRequest(
    'POST',
    `/channel_points/custom_rewards?broadcaster_id=${broadcasterId}`,
    body
  );
  const reward = data?.data?.[0];
  if (reward) log.info(`[Twitch] Reward created: "${reward.title}" (id=${reward.id}, cost=${reward.cost})`);
  await _invalidateRewardsCache();
  return reward;
}

/**
 * Delete a custom channel point reward by id.
 * @param {string} rewardId
 */
async function deleteReward(rewardId) {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');
  await helixUserRequest(
    'DELETE',
    `/channel_points/custom_rewards?broadcaster_id=${broadcasterId}&id=${rewardId}`
  );
  log.info(`[Twitch] Reward deleted: id=${rewardId}`);
  await _invalidateRewardsCache();
}

/**
 * Patch a custom channel point reward by id.
 * @param {string} rewardId
 * @param {object} patch — partial reward fields (is_enabled, is_paused, title, cost, prompt, ...)
 * @returns {Promise<object>} The updated reward object
 */
async function updateReward(rewardId, patch) {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');
  const data = await helixUserRequest(
    'PATCH',
    `/channel_points/custom_rewards?broadcaster_id=${broadcasterId}&id=${rewardId}`,
    patch
  );
  const reward = data?.data?.[0];
  log.info(`[Twitch] Reward updated: id=${rewardId}`);
  await _invalidateRewardsCache();
  return reward;
}

// ── Follower / subscriber counts ────────────────────────────────────────────

/**
 * Get the broadcaster's follower count.
 * @returns {Promise<number>}
 */
async function getFollowerCount() {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');
  const data = await helixRequest(
    'GET',
    `/channels/followers?broadcaster_id=${broadcasterId}&first=1`
  );
  return data?.total ?? 0;
}

/**
 * Get the broadcaster's subscriber count (requires channel:read:subscriptions scope).
 * @returns {Promise<number>}
 */
async function getSubscriberCount() {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');
  const data = await helixUserRequest(
    'GET',
    `/subscriptions?broadcaster_id=${broadcasterId}&first=1`
  );
  return data?.total ?? 0;
}

// ── Polls / Predictions ─────────────────────────────────────────────────────
//
// Exposed so the poll plugin doesn't have to reimplement Helix plumbing.
// All operations use the broadcaster user OAuth token.

/**
 * Create a Twitch poll.
 * @param {{ title: string, choices: string[], duration: number }} opts
 *   title    — Poll question (max 60 chars)
 *   choices  — Array of 2-5 choice strings (each max 25 chars)
 *   duration — Duration in seconds (min 15, max 1800)
 * @returns {Promise<object>} The created poll object (includes .id)
 */
async function createPoll({ title, choices, duration }) {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');
  if (!title)         throw new Error('createPoll: title is required');
  if (!Array.isArray(choices) || choices.length < 2 || choices.length > 5) {
    throw new Error('createPoll: choices must be an array of 2-5 strings');
  }
  const body = {
    broadcaster_id: broadcasterId,
    title:          String(title).slice(0, 60),
    choices:        choices.map(c => ({ title: String(c).slice(0, 25) })),
    duration:       Math.min(1800, Math.max(15, Number(duration) || 15)),
  };
  const data = await helixUserRequest('POST', '/polls', body);
  return data?.data?.[0] ?? null;
}

/**
 * End a Twitch poll. If `display` is true, shows the result; if false, hides it.
 * @param {string} pollId
 * @param {boolean} display
 * @returns {Promise<object>}
 */
async function endPoll(pollId, display = true) {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');
  const data = await helixUserRequest('PATCH', '/polls', {
    broadcaster_id: broadcasterId,
    id:             pollId,
    status:         display ? 'TERMINATED' : 'ARCHIVED',
  });
  return data?.data?.[0] ?? null;
}

/**
 * Get the current status of a Twitch poll.
 * @param {string} pollId
 * @returns {Promise<object>}
 */
async function getPoll(pollId) {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');
  const data = await helixUserRequest(
    'GET',
    `/polls?broadcaster_id=${broadcasterId}&id=${pollId}`
  );
  return data?.data?.[0] ?? null;
}

/**
 * Create a Twitch prediction.
 * @param {{ title: string, outcomes: string[], duration: number }} opts
 *   title    — Prediction title (max 45 chars)
 *   outcomes — Array of 2 outcome titles (each max 25 chars)
 *   duration — Duration in seconds (min 15, max 1800)
 * @returns {Promise<object>}
 */
async function createPrediction({ title, outcomes, duration }) {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');
  if (!title) throw new Error('createPrediction: title is required');
  if (!Array.isArray(outcomes) || outcomes.length !== 2) {
    throw new Error('createPrediction: outcomes must be an array of 2 strings');
  }
  const body = {
    broadcaster_id: broadcasterId,
    title:          String(title).slice(0, 45),
    outcomes:       outcomes.map(o => ({ title: String(o).slice(0, 25) })),
    prediction_window: Math.min(1800, Math.max(15, Number(duration) || 15)),
  };
  const data = await helixUserRequest('POST', '/predictions', body);
  return data?.data?.[0] ?? null;
}

/**
 * End a prediction: lock it (no more votes) or resolve it (pick winner).
 * @param {string} predictionId
 * @param {'LOCK'|'RESOLVE'} status
 * @param {string} [outcomeId] — required when status is 'RESOLVE'
 * @returns {Promise<object>}
 */
async function endPrediction(predictionId, status, outcomeId) {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');
  const body = {
    broadcaster_id: broadcasterId,
    id:             predictionId,
    status,
  };
  if (status === 'RESOLVE') {
    if (!outcomeId) throw new Error('endPrediction: outcomeId required when status is RESOLVE');
    body.outcome_id = outcomeId;
  }
  const data = await helixUserRequest('PATCH', '/predictions', body);
  return data?.data?.[0] ?? null;
}

// ── Clips (issue #57) ─────────────────────────────────────────────────────────
//
// POST /helix/clips is the ONLY clip-creation endpoint and it is inherently
// Twitch-side: it captures a ~90 s window around "now" on the broadcaster's
// live stream (default-published segment ~30 s) and always targets the Twitch
// channel, whichever platform the !clip command was typed on (issue #57:
// "both YT and twitch, if someone does !clip it clips the moment on twitch").
// YouTube has no equivalent public "create clip" API — their clip tooling is
// the clipper backend + ClipCurator — so the clip plugin calls this and posts
// the resulting link back to the chat the command came from.
//
// Unlike the polls/predictions helpers, the request goes out with the QUERY
// parameters Helix expects for this endpoint (broadcaster_id, duration,
// title) rather than a JSON body, and returns 202 Accepted — clip encoding is
// asynchronous, so the presence of an id is a "capture started", not a
// "published" guarantee. The clip plugin polls GET /clips to confirm.

/**
 * Create a clip of the broadcaster's live stream (issue #57).
 *
 * Requires the broadcaster's user OAuth token with the `clips:edit` scope
 * (added to twitch_auth.js) — the app token is rejected by this endpoint.
 * Throws when the channel is offline: Helix answers 404 NOT_FOUND unless
 * the broadcaster is live, which surfaces as "stream is offline" to chat.
 *
 * @param {{ duration?: number, title?: string }} [opts]
 *   duration — published clip length in seconds (5–60, 0.1 steps, default 30)
 *   title    — optional custom title (AutoMod-checked by Twitch)
 * @returns {Promise<{ id: string, edit_url: string }|null>}
 */
async function createClip({ duration, title } = {}) {
  const broadcasterId = await getBroadcasterId();
  if (!broadcasterId) throw new Error('Could not resolve broadcaster ID');

  // POST with query params (Helix clips contract). Build via URLSearchParams
  // so the title is encoded safely.
  const params = new URLSearchParams({ broadcaster_id: broadcasterId });
  if (duration != null) {
    const d = Number(duration);
    if (!Number.isFinite(d) || d < 5 || d > 60) {
      throw new Error('createClip: duration must be a number between 5 and 60');
    }
    params.set('duration', d.toFixed(1));
  }
  if (title) params.set('title', String(title).slice(0, 100));

  // helixUserRequest stringifies a body — pass none; the params ARE the payload.
  const data = await helixUserRequest('POST', `/clips?${params.toString()}`);
  return data?.data?.[0] ?? null;
}

/**
 * Fetch a previously created clip by id (GET /clips). Clip creation is async:
 * the create call answers 202 with an id immediately, and the clip is only
 * guaranteed to exist once this lookup returns it ("If after 60 seconds Get
 * Clips hasn't returned the clip, assume it failed" — Helix docs). Exposed
 * so the clip plugin can confirm publishing before posting the link to chat.
 *
 * @param {string} clipId
 * @returns {Promise<object|null>} the clip object (contains .url, .embed_url,
 *   .thumbnail_url, .title, …) or null while still processing / on failure.
 */
async function getClip(clipId) {
  const broadcasterId = await getBroadcasterId();
  const qs = broadcasterId
    ? `?id=${encodeURIComponent(clipId)}&broadcaster_id=${broadcasterId}`
    : `?id=${encodeURIComponent(clipId)}`;
  const data = await helixRequest('GET', `/clips${qs}`);
  return data?.data?.[0] ?? null;
}

// ── Moderator-scoped helpers (top-level convenience wrappers) ────────────────
//
// These are also exposed via modHandlers, but exposing them at the top level
// gives plugins a cleaner call site: `twitch.ban(user, reason)` instead of
// `twitch.modHandlers.ban('twitch', user, reason)`. The modHandlers shape
// only exists for the dispatcher in discord.js / dashboard.js.

async function ban(username, reason, opts = {}) {
  return twitchBan('twitch', username, reason, opts);
}

async function timeout(username, duration, reason, opts = {}) {
  return twitchTimeout('twitch', username, duration, reason, opts);
}

async function vip(username) {
  return twitchVip('twitch', username);
}

async function unvip(username) {
  return twitchUnvip('twitch', username);
}

module.exports = {
  say,
  startTwitch,
  setupEventSub,
  getAppToken,
  getUserToken,
  helixRequest,
  handleEventSubNotification,
  getBroadcasterId,
  updateStreamInfo,

  // Reward CRUD
  setRewardEnabled,
  listRewards,
  getRewardByTitle,
  createReward,
  deleteReward,
  updateReward,

  // Follower / subscriber counts
  getFollowerCount,
  getSubscriberCount,

  // Polls / Predictions
  createPoll,
  endPoll,
  getPoll,
  createPrediction,
  endPrediction,

  // Clips (issue #57)
  createClip,
  getClip,

  // Helix passthrough (still exposed for plugins that need it, but the
  // CRUD helpers above should be preferred — they centralise the URL/payload
  // shape so changes only need to happen here)
  helixUserRequest,

  // Moderation (top-level convenience)
  ban,
  timeout,
  vip,
  unvip,

  modHandlers: {
    ban:     twitchBan,
    timeout: twitchTimeout,
    vip:     twitchVip,
    unvip:   twitchUnvip,
  },
};

// Register mod action handlers with the dashboard so that timeout/ban buttons
// dispatched from the UI are forwarded to the Twitch platform functions.
const dashboard = require('./dashboard');
dashboard.onModerate({
  // Attribute dashboard-modal bans (the dashboard is single-password, so
  // there is no per-operator identity to carry — see src/dashboard/auth.js).
  ban:     (plat, user, why) => twitchBan(plat, user, why, { bannedBy: 'dashboard' }),
  timeout: (plat, user, dur, why) => twitchTimeout(plat, user, dur, why, { bannedBy: 'dashboard' }),
});