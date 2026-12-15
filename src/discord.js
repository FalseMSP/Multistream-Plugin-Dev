'use strict';

/**
 * Discord façade (core) — issues #36 + #47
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
 * Issue #47 ("move command handling outside of the discord plugin"):
 * command METADATA, the merged command list and dispatch are now owned by
 * the core commands module (src/commands.js) — not by this façade and not
 * by the plugin. This module keeps its public shape (sendChat/sendRedeem/
 * sendDonation/registerCommands/onModAction/dispatchCommand/coreCommandsMeta/
 * getPluginCommandsMeta) but forwards every command concern there, so
 * DISABLING the discord plugin leaves all command paths intact: chat
 * !commands, the dashboard command panel and moderation modals never
 * routed through the plugin in the first place.
 *
 * ── How the façade works ──────────────────────────────────────────────────
 *   • Plugin attachment: src/plugins/discord calls
 *       registerDiscordExtension({ api })
 *     from its init(context). `api` supplies sendChat/sendRedeem/sendDonation/
 *     registerCommands/client.
 *   • Without the plugin every method is a logged no-op (or resolves
 *     with a warning), so callers never need to know.
 *
 * ── Public API (unchanged from the pre-split module) ─────────────────────
 *   startDiscordBot()   → Promise<api>  (the façade itself — compat shim:
 *                                          index.js awaits this)
 *   dispatchCommand(name, interaction) → Promise  (core commands dispatch)
 *   coreCommandsMeta                       (static metadata for /ban /vip /unvip)
 *   getPluginCommandsMeta()                (from the plugin pipeline, as before)
 *
 *   New, extension-facing:
 *   registerDiscordExtension({ api, commandsMeta })
 *   extensionStatus() → 'none' | 'active'
 */

const log = require('./logger');
const commands = require('./commands');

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

// Owned by src/commands.js since issue #47; re-exported here so existing
// importers (dashboard page builder, tests) keep working unchanged.
const coreCommandsMeta = commands.coreCommandsMeta;

// ── Mod-action handlers (registered by index.js, core-owned) ────────────────

function onModAction(action, fn) {
  commands.onModAction(action, fn);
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
 * dashboard). Command handling is core-owned since issue #47: the core
 * dispatcher routes plugin commands through the plugin pipeline and the
 * core mod commands (ban/vip/unvip) through the handlers registered by
 * index.js — moderation works WITHOUT the extension.
 *
 * @param {string} name        'ban' | 'vip' | 'unvip' | <plugin command>
 * @param {object} interaction synthetic interaction (dashboard-built) or real
 */
async function dispatchCommand(name, interaction) {
  const handled = await commands.dispatchInteraction(
    // dispatchInteraction reads commandName — the dashboard's synthetic
    // interactions carry it; normalise defensively for older callers.
    { ...interaction, commandName: interaction?.commandName ?? name },
  );
  return handled;
}

/**
 * Metadata for all plugin slash commands (dashboard "/ Commands" panel).
 * Lazily read so it reflects plugins loaded after this module.
 */
function getPluginCommandsMeta() {
  return require('./plugins/index').getPluginCommandsMeta();
}

/**
 * The merged command list (core + plugins) since issue #47 — the dashboard
 * command panel and the Discord registration both consume this one source.
 */
function getCommandList() {
  return commands.buildCommandList();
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
  getCommandList,

  // Extension-facing (issue #36)
  registerDiscordExtension,
  extensionStatus,
};
