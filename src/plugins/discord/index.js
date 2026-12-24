'use strict';

/**
 * Plugin: discord (issues #36 + #47)
 * ─────────────────────────────────────────────────────────────────────────────
 * The Discord TRANSPORT lives here — the bot client, webhook senders, embed
 * builders, rate limiter and the REST call that registers slash commands
 * with the guild — exactly like every other plugin under src/plugins/. The
 * core (src/discord.js) is a dependency-free façade; this plugin attaches
 * its api to that façade during init() (plugins receive it as
 * context.discord).
 *
 * Issue #47 ("move command handling outside of the discord plugin"):
 * command HANDLING is core now (src/commands.js). This plugin no longer
 * builds the merged command list nor routes interactions itself — its
 * interactionCreate handler forwards every chat-input/autocomplete
 * interaction to commands.dispatchInteraction(), and registration consumes
 * commands.buildCommandList(). Disabling this plugin therefore only drops
 * the Discord transport: chat !commands, the dashboard command panel and
 * moderation keep working through the core dispatcher.
 *
 * discord.js itself is an OPTIONAL dependency: plugins declare slash
 * commands with `require('discord.js')` builders at module load, so
 * hook.js + shim.js (same directory) redirect that require to a
 * builder-accurate stand-in when the real package is missing — the whole
 * bot (including this plugin's no-op path) boots without discord.js.
 * Install it and this plugin comes fully alive: embeds to the webhook
 * channels, /ban /vip /unvip + plugin slash commands registered with the
 * guild, interactions routed back through the core dispatcher.
 *
 * If discord.js is absent, init() logs ONE line and returns — chat
 * mirroring, overlays, dashboard, and dashboard-dispatched moderation all
 * keep working (mod actions never depended on Discord).
 *
 * Env (unchanged):
 *   DISCORD_BOT_TOKEN, DISCORD_CLIENT_ID, DISCORD_GUILD_ID,
 *   DISCORD_CHAT_WEBHOOK_URL, DISCORD_REDEEM_WEBHOOK_URL, DISCORD_RATE_LIMIT
 */

const log         = require('../../logger');
const connections = require('../../dashboard/connections');

// Optional dependency — the plugin must load even when it's missing.
// Note the shim guard: hook.js redirects require('discord.js') to the
// builder shim when the real package is absent, so a plain try/require
// would SUCCEED with the shim. That's correct for plugins declaring
// commands, but this plugin must treat it as "not installed" — the shim
// has no Client/REST that can actually talk to Discord.
function _requireRealDiscordJs() {
  const pkg = (() => {
    try {
      // eslint-disable-next-line node/no-missing-require
      return require('discord.js');
    } catch {
      return null;
    }
  })();
  return pkg?._isShim ? null : pkg;
}

// ── Config ────────────────────────────────────────────────────────────────

const CHAT_WEBHOOK_URL   = process.env.DISCORD_CHAT_WEBHOOK_URL   ?? '';
const REDEEM_WEBHOOK_URL = process.env.DISCORD_REDEEM_WEBHOOK_URL ?? '';
const BOT_TOKEN          = process.env.DISCORD_BOT_TOKEN          ?? '';
const CLIENT_ID          = process.env.DISCORD_CLIENT_ID          ?? '';
const GUILD_ID           = process.env.DISCORD_GUILD_ID           ?? '';
const RATE_LIMIT         = parseFloat(process.env.DISCORD_RATE_LIMIT ?? '2');

// Platform colours
const COLOURS = {
  twitch:  0x9146FF,
  youtube: 0xFF0000,
  redeem:  0xFFD700,
};

// ── Webhook sender ────────────────────────────────────────────────────────

let chatWebhook   = null;
let redeemWebhook = null;

function getWebhooks(WebhookClient) {
  if (!chatWebhook && CHAT_WEBHOOK_URL) {
    try { chatWebhook = new WebhookClient({ url: CHAT_WEBHOOK_URL }); }
    catch (e) { log.error('[discord] Invalid CHAT_WEBHOOK_URL:', CHAT_WEBHOOK_URL); }
  }
  if (!redeemWebhook && REDEEM_WEBHOOK_URL) {
    try { redeemWebhook = new WebhookClient({ url: REDEEM_WEBHOOK_URL }); }
    catch (e) { log.error('[discord] Invalid REDEEM_WEBHOOK_URL:', JSON.stringify(REDEEM_WEBHOOK_URL)); }
  }
}

// Token-bucket rate limiter
class RateLimiter {
  constructor(ratePerSec) {
    this._interval = 1000 / ratePerSec;
    this._queue    = [];
    this._running  = false;
  }
  schedule(fn) {
    return new Promise((resolve, reject) => {
      this._queue.push({ fn, resolve, reject });
      if (!this._running) this._run();
    });
  }
  async _run() {
    this._running = true;
    while (this._queue.length) {
      const { fn, resolve, reject } = this._queue.shift();
      try { resolve(await fn()); } catch (e) { reject(e); }
      if (this._queue.length) await new Promise(r => setTimeout(r, this._interval));
    }
    this._running = false;
  }
}

const limiter = new RateLimiter(RATE_LIMIT);

async function sendEmbed(webhookClient, embed) {
  const send = () => webhookClient.send({ embeds: [embed] });
  try {
    await limiter.schedule(send);
  } catch (err) {
    if (err?.status === 429) {
      const retry = (err.rawError?.retry_after ?? 1) * 1000;
      log.warn(`Discord rate-limited — retrying in ${retry}ms`);
      await new Promise(r => setTimeout(r, retry));
      await limiter.schedule(send);
    } else {
      log.error('Discord send error:', err?.message ?? err);
    }
  }
}

// ── Embed builders ────────────────────────────────────────────────────────

function buildChatEmbed(EmbedBuilder, platform, username, message) {
  const label = platform === 'twitch' ? '🟣 Twitch' : '🔴 YouTube';
  return new EmbedBuilder()
    .setColor(COLOURS[platform])
    .setAuthor({ name: `${label} • ${username}` })
    .setDescription(message)
    .setTimestamp();
}

function buildRedeemEmbed(EmbedBuilder, username, title, cost, input, timestamp) {
  const embed = new EmbedBuilder()
    .setColor(COLOURS.redeem)
    .setAuthor({ name: `🎁 Channel Point Redeem` })
    .setTitle(title)
    .addFields(
      { name: 'Redeemed by', value: username,         inline: true },
      { name: 'Cost',        value: `${cost} points`, inline: true },
    )
    .setTimestamp(timestamp ?? new Date());

  if (input) embed.addFields({ name: 'Message', value: input });
  return embed;
}

function _tierLabel(tier) {
  if (!tier) return '1';
  if (tier === 'prime') return 'Prime';
  // Twitch tiers: '1000' → '1', '2000' → '2', '3000' → '3'
  if (String(tier).length === 4) return String(Number(tier) / 1000);
  return String(tier);
}

function buildDonationEmbed(EmbedBuilder, donation) {
  const { platform, type, username, amount, message, tier, months, streak, quantity, recipient } = donation;

  let title, description = null;

  switch (type) {
    case 'like':
      title = `❤️ Someone liked the stream!`;
      break;
    case 'subscribe':
      title = username
        ? `🔔 ${username} subscribed to the channel!`
        : `🔔 Someone subscribed to the channel!`;
      break;
    case 'bits':
      title       = `💎 ${username} cheered ${amount} bits!`;
      description = message || null;
      break;
    case 'sub':
      title       = `⭐ ${username} subscribed! (Tier ${_tierLabel(tier)})`;
      description = null;
      break;
    case 'resub':
      title       = `🔄 ${username} resubscribed! (${months} months, Tier ${_tierLabel(tier)})`;
      description = message || (streak ? `${streak} month streak` : null);
      break;
    case 'subgift':
      if (recipient) {
        title = `🎁 ${username} gifted a Tier ${_tierLabel(tier)} sub to ${recipient}!`;
      } else {
        title = `🎁 ${username} gifted ${quantity ?? 1}x Tier ${_tierLabel(tier)} sub${(quantity ?? 1) !== 1 ? 's' : ''}!`;
      }
      description = null;
      break;
    case 'gift':
      // YouTube Gift paid in Jewels (issue #63); `amount` is the USD value
      // converted upstream (2 Jewels = 1 Ruby = $0.01).
      title       = `🎁 ${username} sent a Gift${donation.giftName ? ` "${donation.giftName}"` : ''}${donation.jewelCount ? ` (${donation.jewelCount} Jewels)` : ''}!`;
      description = message || null;
      break;
    default:
      title       = `💰 ${username} (${type})`;
      description = null;
  }

  const embed = new EmbedBuilder()
    .setColor(COLOURS[platform] ?? COLOURS.twitch)
    .setAuthor({ name: platform === 'twitch' ? '🟣 Twitch' : '🔴 YouTube' })
    .setTitle(title)
    .setTimestamp();

  if (description) embed.setDescription(description);
  return embed;
}

// ── Public api (attached to the core façade via init) ──────────────────────

function makeApi(discordJs) {
  const { EmbedBuilder, WebhookClient } = discordJs;

  const api = {
    async sendChat({ platform, username, message }) {
      getWebhooks(WebhookClient);
      if (!chatWebhook) { log.warn('No chat webhook configured'); return; }
      const embed = buildChatEmbed(EmbedBuilder, platform, username, message);
      await sendEmbed(chatWebhook, embed);
    },

    async sendRedeem({ username, title, cost, input, timestamp }) {
      getWebhooks(WebhookClient);
      const embed = buildRedeemEmbed(EmbedBuilder, username, title, cost, input, timestamp);
      if (redeemWebhook) await sendEmbed(redeemWebhook, embed);
      else log.warn('No redeem webhook configured');
      if (chatWebhook)   await sendEmbed(chatWebhook, embed);
    },

    async sendDonation(donation) {
      getWebhooks(WebhookClient);
      const embed = buildDonationEmbed(EmbedBuilder, donation);
      if (chatWebhook) await sendEmbed(chatWebhook, embed);
      else log.warn('No chat webhook configured — donation not sent');
    },

    async registerCommands() {
      const { REST, Routes } = discordJs;
      if (!BOT_TOKEN || !CLIENT_ID || !GUILD_ID) {
        log.warn('Discord bot credentials incomplete — slash commands disabled.');
        return;
      }

      // Issue #47: the merged list (core /ban /vip /unvip + plugin
      // commands) is core-owned — commands.buildCommandList() — so this
      // transport only ships it. Builder JSON works with the shim too.
      const allCommands = require('../../commands').buildCommandList();

      const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);
      try {
        await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: allCommands });
        log.info(`Slash commands registered (${allCommands.map(c => `/${c.name}`).join(', ')}).`);
      } catch (err) {
        // Registration must NEVER take the whole bot down: main() awaits this
        // and used to exit(1) on any DiscordAPIError (e.g. 50035 Invalid Form
        // Body when an option lacks `type`), which put the service in a
        // systemd restart loop and left the dashboard permanently
        // disconnected. Everything else (webhooks, chat mirroring) works
        // without guild commands — log and keep booting.
        log.error('[discord] Slash-command registration failed — continuing without it. ' +
          'Dashboard /command panel and chat !commands are unaffected.', err.message);
      }
    },

    // Mod-action handler registration stays on the core façade (index.js
    // wires it) — nothing to do here; `onModAction` is core-owned.
    client: null,
  };

  return api;
}

// ── Bot client + interaction router ────────────────────────────────────────

async function _startBot(discordJs, api) {
  const { Client, GatewayIntentBits } = discordJs;

  if (!BOT_TOKEN) {
    log.warn('DISCORD_BOT_TOKEN not set — slash commands disabled. Webhooks still active.');
    return;
  }

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.on('ready', () => {
    log.info(`Discord bot ready as ${client.user.tag}`);
    connections.setStatus('discord', 'ok', 'Bot ready as ' + client.user.tag);
  });

  client.on('interactionCreate', async (interaction) => {
    // Autocomplete interactions must reach the plugins too (options marked
    // setAutocomplete(true) — e.g. /sendchat's message with $field
    // suggestions). They are NOT chat-input commands, so the old gate here
    // dropped them before any plugin could respond.
    const isAutocomplete = typeof interaction.isAutocomplete === 'function'
      && interaction.isAutocomplete();
    if (!isAutocomplete && !interaction.isChatInputCommand()) return;

    // Issue #47: command handling is core-owned — one dispatcher serves
    // every transport. Discord arrives here; the dashboard arrives via
    // discord.dispatchCommand(); both funnel into commands.dispatchInteraction().
    const { dispatchInteraction } = require('../../commands');
    await dispatchInteraction(interaction);
  });

  await client.login(BOT_TOKEN);

  // Expose the raw Client on the api so plugins can use it
  // (e.g. sub-counter channel renames). Set after login so the client is
  // authenticated before plugins try to use it.
  api.client = client;
}

// ─── Plugin entry points ─────────────────────────────────────────────────────

/**
 * Plugin init: attach to the discord façade + start the bot. context is
 * the shared runtime context plugins receive from initPlugins() — the
 * façade arrives as context.discord (index.js awaits startDiscordBot()).
 * Degrades gracefully when discord.js isn't installed: one log line, no
 * throw — the rest of the bot carries on (issue #36 core requirement).
 */
function init(context) {
  const discordJs    = _requireRealDiscordJs();
  const discordCore  = require('../../discord');

  if (!discordJs) {
    log.info('[discord] discord.js not installed — Discord plugin inactive. '
           + 'Run `npm install discord.js` and restart to enable it.');
    return;
  }

  const api = makeApi(discordJs);

  // Attach BEFORE the bot logs in so early queue listeners (chat mirror
  // wired by index.js right after init) already flow to Discord.
  discordCore.registerDiscordExtension({ api });

  // Fire-and-forget: login is async but init() must stay synchronous
  // (initPlugins is) — a failed login is logged + status-stamped, and the
  // webhook senders still work without the bot client.
  _startBot(discordJs, api).catch(err => {
    log.error('[discord] Bot login failed:', err.message);
    connections.setStatus('discord', 'error', err.message);
  });
}

module.exports = {
  id: 'discord',
  init,
};
