/**
 * chat-mirror  (Node.js rewrite)
 * ================================
 * Mirrors Twitch + YouTube Live chat → Discord with rich embeds.
 *
 * Features
 *  • Twitch chat  → #chat-feed  (purple embed)
 *  • YouTube chat → #chat-feed  (red embed)
 *  • Twitch redeems → #redeem-feed AND #chat-feed  (gold embed)
 *  • Discord slash commands: /ban /vip  (works on Twitch + YouTube)
 *  • YouTube: WebSub primary, masterchat polling fallback
 *  • Plugin pipeline (src/plugins/) for extensible message processing
 */

'use strict';
require('dotenv').config();

// ── Issue #36: Discord is now a plugin ─────────────────────────────────────
// This must run BEFORE any plugin file is required: plugins do a top-level
// require('discord.js') for command builders. When discord.js is not
// installed, the hook redirects those requires to a builder shim so the
// plugin pipeline (and the whole bot) still boots.
require('./src/plugins/discord/hook').ensureDiscordShim();

const discordModule      = require('./src/discord'); // dependency-free façade
const twitchModule        = require('./src/twitch');
const ytModule            = require('./src/youtube');
const { startWebSub }     = require('./src/websub');
const queue               = require('./src/queue');
const log                 = require('./src/logger');
const plugins             = require('./src/plugins/index');
const streamInfo          = require('./src/stream-info');
const replacementFields   = require('./src/replacement-fields'); // issue #44: $fields
const chatters            = require('./src/chatters');             // issue #43: chat presence

const { startOverlayServer } = require('./src/overlay-server');
const {
  pushExternalChatMessage,
  pushExternalRedeem,
} = require('./src/overlay-server');
const dashboard = require('./src/dashboard');
const chatEmotes = require('./src/chat-emotes');

// unhandledRejection stays log-only: a single bad plugin promise should not
// restart the whole bot (restart storms). uncaughtException is different —
// the process state is undefined after one, and chat-mirror.service relies on
// Restart=on-failure, which never fires if we swallow it (review W1).
process.on('unhandledRejection', (err) => log.error('Unhandled rejection:', err));
process.on('uncaughtException',  (err) => {
  log.error('Uncaught exception — exiting for systemd restart:', err);
  process.exit(1);
});

async function main() {
  log.info('chat-mirror starting…');

  // 1. Discover plugins (idempotent — safe to call before discord is up).
  //    We load plugin FILES early so their top-level registerSection() /
  //    registerWidget() / addRoute() calls execute before the overlay server
  //    starts listening. init() is NOT called yet — that happens in step 1c
  //    once we have the full runtime context to hand them.
  plugins.loadPlugins();

  // 2. Discord façade (issue #36): the core module is dependency-free; the
  //    real Discord handling lives in the src/plugins/discord plugin and
  //    attaches to this façade during initPlugins() below when discord.js
  //    is installed. startDiscordBot() returns the façade immediately.
  const discord = await discordModule.startDiscordBot();

  // 1b. Re-apply persisted config knobs (fullscreen Plugin Map follow-up).
  //     Plugins register their editable knobs at module load (top-level
  //     config.register(...) calls), so by now every knob exists — apply the
  //     operator's saved values from plugin-config.json BEFORE init so
  //     anything init() derives (timers, cooldowns, caches) sees them.
  plugins.applyPersistedConfig();

  // 2b. Initialise plugins ONCE with the full runtime context. This is the
  //     only init pass — no duplicate "first init without queue" anymore,
  //     which previously caused the spurious "context.queue not available"
  //     warnings in gacha / sfx / event-feed / stream-events / pull-fragment.
  //     context.streamInfo exposes the active game + live viewer state from
  //     Twitch (see src/stream-info.js) to every plugin that wants it.
  //     The discord plugin (issue #36) attaches its api — webhooks, bot
  //     client, slash-command registration — to the façade here, exactly
  //     like every other plugin; it no-ops when discord.js isn't installed.
  plugins.initPlugins({
    discord,
    queue,
    twitch: twitchModule,
    youtube: ytModule,
    streamInfo,
  });

  // 2b-2. Start the shared stream-state poller (Twitch Helix GET /streams).
  //       It feeds context.streamInfo — active game, live/offline state, and
  //       the per-session viewer time-series that the stream-stats dashboard
  //       widget renders. Starting it here means plugins receive 'live' /
  //       'offline' / 'game-change' events from the very beginning of the
  //       process lifetime. Uses the app token only — works regardless of
  //       whether IRC chat or EventSub came up.
  //       The youtube module is handed over too (issue #25): every poll then
  //       also fetches the YouTube live video's concurrent viewers and stores
  //       the COMBINED count in snapshot.viewers.
  streamInfo.start(twitchModule, ytModule);

  // 2c. Mount dashboard routes on the overlay server, then start the HTTP
  //     server. OBS Browser Source URL: http://127.0.0.1:2999/overlay
  dashboard.mountOnOverlayServer(require('./src/overlay-server'));

  // 2d. Mount ClipCurator reverse-proxy on the overlay server (optional).
  //     If the clipcurator-proxy module isn't available (e.g. partial deploy),
  //     the bot still starts — ClipCurator just won't be accessible at /clipcurator.
  //     ClipCurator (Next.js) runs on an internal port (3001) and is
  //     reverse-proxied to /clipcurator on the same port 2999 as the
  //     dashboard. Access at: http://127.0.0.1:2999/clipcurator/
  try {
    const clipcuratorProxy = require('./src/clipcurator-proxy');
    clipcuratorProxy.mountOnOverlayServer(require('./src/overlay-server'));
  } catch (err) {
    log.warn('[clipcurator] Could not mount ClipCurator proxy:', err.message);
    log.warn('[clipcurator] ClipCurator will not be available at /clipcurator.');
    log.warn('[clipcurator] To fix, ensure src/clipcurator-proxy.js exists and run: ./dev-both.sh clips');
  }

  startOverlayServer(2999);

  // 3. Wire queue → Discord embeds + dashboard chat feed.
  //    By the time onMessage fires, queue.pushMessage has already run the
  //    plugin pipeline — msg is the filtered finalMsg, suppressed messages
  //    never arrive.
  queue.onMessage(async (msg) => {
    // Feed the external pull API (GET /api/chat) so out-of-process
    // consumers (e.g. the ViewersHateMe Minecraft mod) can poll for new
    // chat messages with a monotonic id cursor. We push BEFORE routing
    // to Discord/dashboard so the API never lags behind the embeds.
    try { pushExternalChatMessage(msg); } catch (e) { log.error('[external-api] pushExternalChatMessage:', e.message); }

    // YouTube paid events (issue #29): super chat / super sticker. They flow
    // through the pipeline already (leveling grants XP, member-tiers stamps
    // paid:true) — here we make sure they RENDER in the chat column with a
    // readable line even when there's no text (stickers), and keep the
    // amount visible: "US$5.00 — <message>".
    // Gifts (issue #63) render the same way with the jewel count appended,
    // e.g. "🎁 Gift $0.10 (20 Jewels)".
    if (msg.type === 'superchat' || msg.type === 'supersticker' || msg.type === 'gift') {
      const name    = msg.username ?? 'Someone';
      const fmt     = require('./src/queue').formatYtAmount;
      const amount  = fmt(msg.amount, msg.currency) ?? (msg.amount != null ? String(msg.amount) : '');
      const sticker = msg.type === 'supersticker' ? '🧧 Super Sticker' : '💰 Super Chat';
      const header  = msg.type === 'gift'
        ? `🎁 Gift${msg.giftName ? ` "${msg.giftName}"` : ''}${amount ? ` ${amount}` : ''}${msg.jewelCount ? ` (${msg.jewelCount} Jewels)` : ''}`
        : `${sticker} ${amount}`;
      const line    = msg.message
        ? `${header} — ${msg.message}`
        : header;
      discord.sendChat({ platform: msg.platform, username: name, message: line });
      dashboard.pushChatMessage({
        platform: msg.platform,
        username: name,
        message:  line,
        // paid:true drives the rainbow username + row edge (#29).
        paid:     true,
        amount:   msg.amount ?? null,
        currency: msg.currency ?? null,
        sourceId: msg.sourceId ?? null,
      });
      return;
    }

    // Subscribe/membership events have no chat text — build a simple announcement.
    if (msg.type === 'subscribe') {
      const name = msg.username ?? 'Someone';
      discord.sendChat({
        platform: msg.platform,
        username: name,
        message:  `⭐ ${name} just subscribed!`,
      });
      return;
    }

    // Twitch watch-streak share (USERNOTICE msg-id=viewermilestone).
    // A viewer clicked "Share Watch Streak" in the Twitch UI — announce it
    // to the chat feed, mirroring the subscribe announcement above.
    // The watch-streak plugin has already updated streaks.json + awarded
    // points by the time the message reaches here (it runs earlier in the
    // pipeline). We deliberately do NOT route this through sendDonation,
    // so the gacha plugin's onDonation handler never sees it — no pull.
    if (msg.type === 'watch-streak') {
      const name   = msg.username ?? 'Someone';
      const streak = msg.streak ?? '?';
      const announcement = `🔥 ${name} is on a ${streak}-stream watch streak!`;
      discord.sendChat({
        platform: msg.platform,
        username: name,
        message:  announcement,
      });
      // Also push to the dashboard's live chat column so it's visible there.
      // The subscribe/like events above miss this (early return before
      // pushChatMessage) — that's a pre-existing gap we're not fixing here.
      // Raids + watch-streaks should be visible in the live chat feed.
      dashboard.pushChatMessage({
        platform: msg.platform,
        username: name,
        message:  announcement,
        type:     'watch-streak',
      });
      return;
    }

    // Twitch raid (tmi.js 'raided' event → queue.pushMessage with type:'raid').
    // Announce the raid in the chat feed, mirroring the subscribe pattern.
    // Same as watch-streak: routed via sendChat, NOT sendDonation, so the
    // gacha plugin's onDonation handler never fires — no pull.
    if (msg.type === 'raid') {
      const name    = msg.username ?? 'Someone';
      const viewers = msg.viewers ?? '?';
      const announcement = `⚔️ ${name} is raiding with ${viewers} viewers!`;
      discord.sendChat({
        platform: msg.platform,
        username: name,
        message:  announcement,
      });
      // Also push to the dashboard's live chat column so it's visible there.
      dashboard.pushChatMessage({
        platform: msg.platform,
        username: name,
        message:  announcement,
        type:     'raid',
      });
      return;
    }

    // Like events have no chat text — route to sendDonation for a proper embed.
    if (msg.type === 'like') {
      discord.sendDonation(msg);
      return;
    }

    // Pipeline has already run in queue.pushMessage — msg is the filtered finalMsg.
    // suppressDiscord: a plugin (e.g. first-time-chatter) already sent its own
    // Discord embed for this message as a sideEffect — sending it again here
    // would double-post it.
    if (!msg.suppressDiscord) discord.sendChat(msg);

    // Build emote segments ONCE here, using the same builder the OBS overlay
    // uses (src/chat-emotes.js), so the dashboard chat column renders emotes
    // identically to the overlay instead of falling back to plain text.
    //
    // We also deliberately do NOT forward `thirdPartyEmotes` (the full
    // BTTV/FFZ/7TV word→url map — hundreds of KB, shared across ALL Twitch
    // messages) into the dashboard entry. Once segments are built we only
    // need the small resulting segments array; keeping the raw map around
    // was bloating every dashboard chat entry and, since pushChatMessage
    // rebroadcasts the whole 200-message buffer on every new message, that
    // bloat was multiplied 200x per update.
    const { thirdPartyEmotes, ytEmotes, emotes, suppressDiscord, ...rest } = msg;
    const segments = chatEmotes.buildSegments(
      msg.message,
      msg.platform === 'twitch' ? emotes : undefined,
      msg.platform === 'youtube' ? (ytEmotes ?? emotes) : undefined,
      thirdPartyEmotes,
    );
    dashboard.pushChatMessage({ ...rest, segments });
  }, 'core');

  // Author self-deletes (issue #24): strike the one message on the dashboard,
  // drop it from the overlay — no ban mark.
  require('./src/yt-ban-watch').setMessageDeleteEmitter((del) => queue.pushMessageDelete(del));
  queue.onMessageDelete((del) => {
    try { dashboard.markChatMessageDeleted(del); } catch (e) { log.error('[dashboard] markChatMessageDeleted:', e.message); }
    try { plugins.getMessageOverlay()?.removeMessage(del.messageId); } catch (e) { log.error('[overlay] removeMessage:', e.message); }
  });
  queue.onRedeem((redeem)    => {
    // Mirror redeems into the external pull API (GET /api/redeems).
    try { pushExternalRedeem(redeem); } catch (e) { log.error('[external-api] pushExternalRedeem:', e.message); }
    discord.sendRedeem(redeem);
  }, 'core');
  queue.onDonation((donation) => discord.sendDonation(donation), 'core');
  // Issue #44 — the same donation stream feeds the $recentDono / $recentSub
  // replacement fields (one extra core-owned listener; the plugin map's
  // edge model stays intact). noteDonation classifies sub-type events into
  // the $recentSub slot itself.
  queue.onDonation((donation) => replacementFields.noteDonation(donation), 'core');
  // Issue #43 — chat presence feed: every chat message notes its author so
  // the dashboard's command panel can autocomplete usernames to people who
  // are actually in chat right now.
  queue.onMessage((msg) => chatters.noteChatter(msg), 'core');

  // 4. Wire mod action handlers: Discord /ban /vip → Twitch & YouTube
  discord.onModAction('ban', async (platform, username, reason) => {
    if (platform === 'twitch')  return twitchModule.modHandlers.ban('twitch', username, reason);
    if (platform === 'youtube') return ytModule.modHandlers.ban('youtube', username, reason);
  });
  discord.onModAction('vip', async (platform, username) => {
    if (platform === 'twitch')  return twitchModule.modHandlers.vip('twitch', username);
    if (platform === 'youtube') return ytModule.modHandlers.vip('youtube', username);
  });
  discord.onModAction('unvip', async (platform, username) => {
    if (platform === 'twitch')  return twitchModule.modHandlers.unvip('twitch', username);
    if (platform === 'youtube') return ytModule.modHandlers.unvip('youtube', username);
  });

  // 5. YouTube WebSub + EventSub HTTP server
  const websubRunning = await startWebSub(queue);

  // 6. Purge any stale Twitch EventSub subs from previous runs, then
  //    register a fresh one — both must happen AFTER the server is listening
  //    so Twitch can reach /eventsub for the challenge handshake.
  const { getEventSubCallbackUrl, getTwitchSecret, purgeStaleTwitchSubs } = require('./src/websub');
  if (getEventSubCallbackUrl()) {
    try {
      const appToken = await twitchModule.getAppToken();
      await purgeStaleTwitchSubs(appToken);
    } catch (err) {
      log.warn('Could not purge stale Twitch subs:', err.message);
    }
    await twitchModule.setupEventSub(getEventSubCallbackUrl(), getTwitchSecret());
  }

  // 7. Twitch IRC (chat mirroring)
  await twitchModule.startTwitch(queue);

  // 8. YouTube chat + watchdog
  await ytModule.startYouTube(queue, websubRunning);

  // 9. Now that both platform clients are up, give plugins access to chat reply.
  //    chatReply is the documented way for plugins to send messages back to
  //    Twitch or YouTube chat. Two flavours:
  //      chatReply.twitch(text)                — broadcast to primary Twitch channel
  //      chatReply.youtube(text)               — broadcast to all live YT sessions
  //      chatReply.youtubeSession(videoId, text) — target one specific YT live stream
  // Promise-safe wrappers: even if a platform module throws synchronously,
  // callers always get a rejected Promise (handled by their .catch) instead
  // of a sync TypeError / unhandled rejection.
  plugins.setChatReply({
    twitch:         (text) => Promise.resolve().then(() => twitchModule.say(text)),
    youtube:        (text) => Promise.resolve().then(() => ytModule.say(text)),
    youtubeSession: (videoId, text) => Promise.resolve().then(() => ytModule.sayTo(videoId, text)),
  });

  // 10. Register Discord slash commands (idempotent guild deploy).
  //     Failure-tolerant: a DiscordAPIError here must not kill startup —
  //     a bad command body used to exit(1) the whole bot into a systemd
  //     restart loop (dashboard stuck on "Lost connection — reconnecting…").
  //     registerCommands() already catches + logs its own errors; this guard
  //     is the last-resort net for anything else thrown out of the façade.
  try {
    await discord.registerCommands();
  } catch (err) {
    log.error('[discord] registerCommands threw — continuing without guild commands:', err.message);
  }

  log.info('chat-mirror running. Ctrl+C to stop.');
}

main().catch((err) => {
  log.error('Fatal startup error:', err);
  process.exit(1);
});
