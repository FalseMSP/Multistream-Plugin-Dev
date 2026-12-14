'use strict';

/**
 * Discord façade (core) — issue #36
 * ─────────────────────────────────────────────────────────────────────────
 * The core no longer contains Discord handling: this module is a thin,
 * dependency-free façade that the src/plugins/discord plugin attaches to
 * during the normal initPlugins() boot pass. The core, the dashboard and
 * every plugin keep importing THIS module; whether anything actually posts
 * to Discord depends on that plugin (and discord.js) being present.
 *
 * The point of the split (issue #36: "moving discord stuff out of the main
 * part of this"): the bot must run with discord.js absent from node_modules —
 * overlays, dashboard, chat mirroring into it, and the YouTube/Twitch
 * pipelines all work without it. Installing discord.js and setting
 * DISCORD_BOT_TOKEN brings the slash commands and embeds back.
 *
 * ── How the façade works ──────────────────────────────────────────────────
 *   • Plugin attachment: src/plugins/discord calls
 *       registerDiscordExtension({ api })
 *     from its init(context). `api` supplies sendChat/sendRedeem/sendDonation/
 *     registerCommands/client.
 *   • Without the plugin every method is a logged no-op (or resolves
 *     with a warning), so callers never need to know.
 *   • Mod-action handlers (/ban /vip /unvip plumbing) still register here:
 *     the DASHBOARD dispatches those commands even without the plugin
 *     (the handlers act on Twitch/YouTube directly — moderation must not
 *     depend on Discord being up).
 *
 * ── Public API (unchanged from the pre-split module) ─────────────────────
 *   startDiscordBot()   → Promise<api>  (the façade itself — compat shim:
 *                                          index.js awaits this)
 *   dispatchCommand(name, interaction) → Promise
 *   coreCommandsMeta                       (static metadata for /ban /vip /unvip)
 *   getPluginCommandsMeta()                (from the plugin pipeline, as before)
 *
 *   New, extension-facing:
 *   registerDiscordExtension({ api, commandsMeta })
 *   extensionStatus() → 'none' | 'active'
 */

const log = require('./logger');

// ── Extension hook ──────────────────────────────────────────────────────────

/** @type {null | { api: object, commandsMeta: Array<object> }} */
let _extension = null;

/**
 * Called by the src/plugins/discord plugin's init(). After this call every
 * façade method forwards to the extension's api.
 * @param {{ api: object, commandsMeta?: Array<object> }} ext
 */
function registerDiscordExtension(ext) {
  if (!ext || typeof ext !== 'object' || typeof ext.api !== 'object') {
    log.error('[discord] registerDiscordExtension: invalid extension payload — ignored');
    return;
  }
  _extension = ext;
  log.info('[discord] Discord extension attached — embeds + slash commands active.');
}

/** 'active' when the extension registered, 'none' otherwise. */
function extensionStatus() {
  return _extension ? 'active' : 'none';
}

// ── Core mod commands metadata (static — no discord.js needed) ───────────────

const PLATFORM_CHOICE = [
  { name: 'Both',    value: 'both'    },
  { name: 'Twitch',  value: 'twitch'  },
  { name: 'YouTube', value: 'youtube' },
];

/**
 * Same shape the real builder produced (options: name/description/required/
 * choices), consumed by the dashboard's "/ Commands" panel builder.
 */
const coreCommandsMeta = [
  {
    name:        'ban',
    description: 'Ban a user from Twitch and/or YouTube',
    options: [
      { name: 'user',     description: 'Username to ban', required: true,  choices: null },
      { name: 'reason',   description: 'Ban reason',      required: false, choices: null },
      { name: 'platform', description: 'Platform',         required: false,
        choices: PLATFORM_CHOICE },
    ],
  },
  {
    name:        'vip',
    description: 'Grant VIP to a user on Twitch and/or YouTube',
    options: [
      { name: 'user',     description: 'Username',         required: true,  choices: null },
      { name: 'platform', description: 'Platform',         required: false,
        choices: PLATFORM_CHOICE },
    ],
  },
  {
    name:        'unvip',
    description: 'Remove VIP from a user on Twitch and/or YouTube',
    options: [
      { name: 'user',     description: 'Username',         required: true,  choices: null },
      { name: 'platform', description: 'Platform',         required: false,
        choices: PLATFORM_CHOICE },
    ],
  },
];

// ── Mod-action handlers (registered by index.js, core-owned) ────────────────

const _modHandlers = { ban: null, vip: null, unvip: null };

function onModAction(action, fn) {
  _modHandlers[action] = fn;
}

// ── Public façade methods ───────────────────────────────────────────────────

/**
 * Fire-and-forget chat/redeem/donation sends. Forward to the extension
 * when attached; otherwise log once-per-call-category debug lines so a
 * misconfigured deploy is visible in the journal without spamming.
 */
let _warnedNoExt = new Set();
function _warnNoExt(kind) {
  if (_warnedNoExt.has(kind)) return;
  _warnedNoExt.add(kind);
  log.info(`[discord] Discord plugin inactive — ${kind} mirroring disabled (npm install discord.js to enable).`);
}

function sendChat(payload) {
  if (_extension?.api?.sendChat) return _extension.api.sendChat(payload);
  _warnNoExt('chat');
}

function sendRedeem(payload) {
  if (_extension?.api?.sendRedeem) return _extension.api.sendRedeem(payload);
  _warnNoExt('redeem');
}

function sendDonation(payload) {
  if (_extension?.api?.sendDonation) return _extension.api.sendDonation(payload);
  _warnNoExt('donation');
}

/**
 * Register slash commands with Discord. No-op without the extension
 * (there is no REST client to register with).
 */
function registerCommands() {
  if (_extension?.api?.registerCommands) return _extension.api.registerCommands();
  log.info('[discord] Slash command registration skipped — no Discord extension.');
}

// ── Command dispatch (dashboard POST /dashboard/command + real interactions)

/**
 * Dispatch a slash command by name from a non-Discord caller (e.g. the
 * dashboard). Core mod commands (ban/vip/unvip) run through the handlers
 * registered by index.js — moderation works WITHOUT the extension.
 * Plugin commands forward to the plugin pipeline as before.
 *
 * @param {string} name        'ban' | 'vip' | 'unvip' | <plugin command>
 * @param {object} interaction synthetic interaction (dashboard-built) or real
 */
async function dispatchCommand(name, interaction) {
  // ── Plugin commands — straight through to the plugin pipeline ───────────
  if (name !== 'ban' && name !== 'vip' && name !== 'unvip') {
    const { handlePluginInteraction } = require('./plugins/index');
    await handlePluginInteraction(interaction);
    return;
  }

  // ── Core mod commands ──────────────────────────────────────────────────
  const user     = interaction.options.getString('user')     ?? '';
  const platform = interaction.options.getString('platform') ?? 'both';
  const reason   = interaction.options.getString('reason')   ?? 'No reason provided';

  if (!user) {
    await interaction.editReply('⚠️ No username provided');
    return;
  }

  await interaction.deferReply({ ephemeral: true });

  async function run(platformKey, action) {
    const handler = _modHandlers[action];
    if (!handler) { await interaction.followUp(`⚠️ No ${platformKey} handler for /${action}`); return; }
    try {
      await handler(platformKey, user, reason);
      await interaction.followUp(`✅ /${action} applied to **${user}** on ${platformKey}`);
    } catch (err) {
      await interaction.followUp(`❌ ${platformKey} error: ${err.message}`);
      log.error(`/${name} ${platformKey} error:`, err);
    }
  }

  const platforms = platform === 'both' ? ['twitch', 'youtube'] : [platform];

  if      (name === 'ban')   for (const p of platforms) await run(p, 'ban');
  else if (name === 'vip')   for (const p of platforms) await run(p, 'vip');
  else if (name === 'unvip') for (const p of platforms) await run(p, 'unvip');
}

/**
 * Metadata for all plugin slash commands (dashboard "/ Commands" panel).
 * Lazily read so it reflects plugins loaded after this module.
 */
function getPluginCommandsMeta() {
  return require('./plugins/index').getPluginCommandsMeta();
}

// ── Compat: startDiscordBot() ───────────────────────────────────────────────
//
// index.js awaits startDiscordBot() and passes the result into the plugin
// init context as `discord`. Keep the shape: return the façade itself. The
// raw discord.js Client (post-login) is available as api.client when the
// extension attached one — sub-counter reads it for channel-name pushes.

async function startDiscordBot() {
  return api;
}

/** The façade object handed to plugins via init({ discord }). */
const api = { sendChat, sendRedeem, sendDonation, registerCommands, onModAction };
// Populated by the extension after client.login() resolves.
Object.defineProperty(api, 'client', {
  get() { return _extension?.api?.client ?? null; },
  enumerable: true,
  configurable: true,
});

module.exports = {
  startDiscordBot,
  dispatchCommand,
  coreCommandsMeta,
  getPluginCommandsMeta,

  // Extension-facing (issue #36)
  registerDiscordExtension,
  extensionStatus,
};
