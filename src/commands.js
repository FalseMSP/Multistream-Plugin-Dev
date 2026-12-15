'use strict';

/**
 * commands.js — core slash-command registry + dispatcher (issue #47)
 * ─────────────────────────────────────────────────────────────────────────────
 * "move command handling outside of the discord plugin": command OWNERSHIP,
 * metadata and dispatch are core concerns; only the Discord TRANSPORT (the
 * bot client that receives interactions and the REST call that registers
 * commands with the guild) is a plugin concern.
 *
 * Before this split, src/plugins/discord owned both: it built the merged
 * command list for registration and its interactionCreate handler decided
 * plugin-vs-core routing. Disabling that plugin therefore disabled
 * /command handling everywhere — the dashboard's command panel went dead
 * too, even though the dashboard dispatches commands over HTTP and never
 * touches Discord.
 *
 * Now the flow is:
 *   • METADATA  buildCommandList()  → core /ban /vip /unvip + every loaded
 *     plugin's declared commands (the dashboard's "/ Commands" panel and
 *     registration both consume it). The old discord.coreCommandsMeta /
 *     discord.getPluginCommandsMeta façade methods forward here.
 *   • DISPATCH  dispatchInteraction() → routes a chat-input or autocomplete
 *     interaction to the owning plugin (handlePluginInteraction) and falls
 *     back to the core mod commands (ban/vip/unvip) exactly like the
 *     dashboard path does. The discord plugin's interactionCreate handler
 *     and discord.dispatchCommand both call THIS function, so command
 *     handling is identical whichever transport delivered the interaction.
 *   • TRANSPORT stays in the plugin: the bot client, webhook sends, REST
 *     registration. registerCommands() on the façade still forwards to the
 *     plugin's api when present — but with no command knowledge left in it.
 *
 * Disabling the discord plugin now leaves every OTHER path working: chat
 * !commands, the dashboard command panel, moderation modals, XP admin —
 * because nothing in those paths goes through the plugin anymore.
 */

const log = require('./logger');

// ── Core mod commands metadata (static — no discord.js needed) ───────────────

const PLATFORM_CHOICE = [
  { name: 'Both',    value: 'both'    },
  { name: 'Twitch',  value: 'twitch'  },
  { name: 'YouTube', value: 'youtube' },
];

/**
 * Same shape the real builder produced, consumed by the dashboard's
 * "/ Commands" panel builder AND shipped verbatim to Discord's REST API by
 * the discord plugin's registerCommands().
 *
 * `type` is REQUIRED on every option: Discord validates the bulk-overwrite
 * body strictly and rejects options without it ("50035 TAG_FIELD_MISSING:
 * Field \"type\" is required to determine the model type") — which used to
 * crash the whole bot at startup (see registerCommands, kept non-fatal now).
 * All three options are strings: dispatch reads getString('user') /
 * getString('platform') / getString('reason') on both transports.
 */
const coreCommandsMeta = [
  {
    name:        'ban',
    description: 'Ban a user from Twitch and/or YouTube',
    type:        1, // CHAT_INPUT
    options: [
      { name: 'user',     description: 'Username to ban', required: true,  type: 3, choices: null },
      { name: 'reason',   description: 'Ban reason',      required: false, type: 3, choices: null },
      { name: 'platform', description: 'Platform',        required: false, type: 3,
        choices: PLATFORM_CHOICE },
    ],
  },
  {
    name:        'vip',
    description: 'Grant VIP to a user on Twitch and/or YouTube',
    type:        1, // CHAT_INPUT
    options: [
      { name: 'user',     description: 'Username', required: true,  type: 3, choices: null },
      { name: 'platform', description: 'Platform', required: false, type: 3,
        choices: PLATFORM_CHOICE },
    ],
  },
  {
    name:        'unvip',
    description: 'Remove VIP from a user on Twitch and/or YouTube',
    type:        1, // CHAT_INPUT
    options: [
      { name: 'user',     description: 'Username', required: true,  type: 3, choices: null },
      { name: 'platform', description: 'Platform', required: false, type: 3,
        choices: PLATFORM_CHOICE },
    ],
  },
];

// ── Mod-action handlers (registered by index.js, core-owned) ────────────────

const _modHandlers = { ban: null, vip: null, unvip: null };

function onModAction(action, fn) {
  _modHandlers[action] = fn;
}

// ── Command list ─────────────────────────────────────────────────────────────

/** Names of the core-owned commands (ban/vip/unvip). */
const CORE_COMMAND_NAMES = new Set(coreCommandsMeta.map(c => c.name));

/**
 * The merged command metadata: core mod commands + every loaded plugin's
 * declared commands. The plugin pipeline is required lazily so this module
 * can load before it (the loader requires overlay-server first; plugins
 * require this module never — order-independent either way).
 * @returns {Array<{name, description, pluginId?, options?}>}
 */
function buildCommandList() {
  const pluginMeta = require('./plugins/index').getPluginCommandsMeta();
  return [...coreCommandsMeta, ...pluginMeta];
}

// ── Dispatch ──────────────────────────────────────────────────────────────────

/**
 * Run a resolved chat-input interaction for one of the CORE mod commands
 * (ban/vip/unvip). Handlers are registered by index.js and act on
 * Twitch/YouTube directly — moderation must not depend on Discord.
 */
async function _dispatchCoreModCommand(name, interaction) {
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
 * Dispatch a chat-input or autocomplete interaction, whichever transport
 * delivered it (Discord bot client or the dashboard's synthetic object).
 *
 * Plugin commands are routed by the plugin pipeline first; unknown ones fall
 * back to the core mod commands. Returns true when the interaction was
 * handled (the caller must not fall through).
 *
 * @param {object} interaction discord.js ChatInputCommand/Autocomplete
 *   interaction OR the dashboard's synthetic stand-in.
 * @returns {Promise<boolean>}
 */
async function dispatchInteraction(interaction) {
  const { handlePluginInteraction } = require('./plugins/index');
  const handled = await handlePluginInteraction(interaction);
  if (handled) return true;

  // Autocomplete for a non-plugin option → answer empty so Discord's UI
  // doesn't show "This command failed to load".
  const isAutocomplete = typeof interaction.isAutocomplete === 'function'
    && interaction.isAutocomplete();
  if (isAutocomplete) {
    try { await interaction.respond([]); } catch { /* already responded */ }
    return true;
  }

  const name = interaction.commandName;
  if (CORE_COMMAND_NAMES.has(name)) {
    await _dispatchCoreModCommand(name, interaction);
    return true;
  }
  return false;
}

module.exports = {
  coreCommandsMeta,
  buildCommandList,
  dispatchInteraction,
  onModAction,
};
