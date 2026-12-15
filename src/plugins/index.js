'use strict';

/**
 * Plugin pipeline
 * ───────────────
 * Plugins live in src/plugins/<name>/index.js and export:
 *
 *   {
 *     id:       'unique-id',          // string, kebab-case
 *     command:  SlashCommandBuilder,  // optional — registers a slash command
 *     init(discord):  void,           // optional — called on startup with discord module
 *     processMessage(msg):
 *       Promise<ProcessResult | null> // null = suppress message entirely
 *   }
 *
 * ProcessResult:
 *   {
 *     message:    msg | null,   // modified (or original) message for the main feed;
 *                               //   null = don't send to main feed
 *     sideEffect: async fn,     // optional — called regardless of message routing,
 *                               //   used to send to alternate channels
 *   }
 *
 * Plugins are applied in order. The first plugin to return null (suppress)
 * wins — later plugins do not run on a suppressed message.
 */

const path = require('path');
const log  = require('../logger');
// Import overlay-server before any plugin loads so registerSection() is ready
// when plugin modules execute their top-level require-time registration calls.
require('../overlay-server');

const _plugins = [];

// Runtime enable/disable state (issue #39) — see setPluginEnabled(). Populated
// by loadPlugins() from plugins.json and mutated live by the dashboard.
/** @type {Set<string>} */
const _disabled = new Set();

/**
 * Auto-discover and load all subdirectory plugins.
 * Safe to call multiple times — skips already-loaded plugin IDs.
 */
function loadPlugins() {
  const fs   = require('fs');
  const dir  = __dirname;
  const dirs = fs.readdirSync(dir, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name);

  // plugins.json (review W3, minimal version): an OPTIONAL enable/disable
  // list so plugins can be toggled without editing code and restarting blind.
  // Shape: { "disabled": ["plugin-id", ...] }. Unknown ids are warned about
  // so the file can't silently rot. Without the file, all plugins load —
  // exactly the legacy behaviour.
  let disabled = new Set();
  const cfgPath = path.join(dir, 'plugins.json');
  try {
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (Array.isArray(cfg.disabled)) {
        disabled = new Set(cfg.disabled.map(String));
        log.info(`[Plugins] plugins.json: ${disabled.size} plugin(s) disabled.`);
      }
    }
  } catch (e) {
    log.warn('[Plugins] Could not read plugins.json — loading everything:', e.message);
  }

  for (const name of dirs) {
    const file = path.join(dir, name, 'index.js');
    if (!require('fs').existsSync(file)) continue;
    try {
      const plugin = require(file);
      if (!plugin.id) { log.warn(`[Plugins] Plugin in ${name}/ has no id — skipping`); continue; }
      if (_plugins.find(p => p.id === plugin.id)) continue; // already loaded
      if (disabled.has(plugin.id)) {
        // Load but keep disabled — the SAME semantics as a runtime
        // toggle-off (issue #39): the module registers its surfaces and every
        // dispatch/init point bypasses it via _disabled. Skipping the require
        // entirely (the old behaviour) made the plugin vanish from
        // listPlugins() after a restart, so the plugin map rendered it as a
        // synthetic "core" node ("Core node — click a plugin for details.")
        // with no Enable button — a plugin disabled in the UI could never be
        // re-enabled from the UI, and setPluginEnabled() returned
        // "Unknown plugin id" for it. Now it re-enables like any other.
        _plugins.push(plugin);
        _disabled.add(plugin.id); // issue #39: reflect in the live registry
        log.info(`[Plugins] Loaded plugin: ${plugin.id} (disabled via plugins.json)`);
        continue;
      }
      _plugins.push(plugin);
      log.info(`[Plugins] Loaded plugin: ${plugin.id}`);
    } catch (err) {
      log.error(`[Plugins] Failed to load plugin ${name}:`, err.message);
    }
  }

}

// ─── Runtime enable/disable (issue #39) ───────────────────────────────────────
// The dashboard's fullscreen Plugin Map toggles plugins with one click. Disabled
// plugins stay LOADED (their overlay sections / dashboard widgets / routes
// persist) but are bypassed at every dispatch point: runPipeline,
// handlePluginInteraction, and the plugin init/chat-ready passes. The state
// persists to plugins.json so a restart keeps the operator's choice, and
// re-enabling re-runs init() + onChatReady() with the last runtime context so
// queue listeners come straight back.

/** @type {object|null} the context handed to the last initPlugins() call */
let _lastContext = null;

/** @type {object|null} the chatReply handed to the last setChatReply() call */
let _lastChatReply = null;

/** True when the plugin id is currently disabled. */
function isPluginDisabled(id) {
  return _disabled.has(String(id));
}

/**
 * Enable or disable a plugin at runtime. Returns the new state.
 * Disabling stops processMessage/interactions/init passes immediately.
 * Enabling replays init(context) + onChatReady(chatReply) with the most
 * recent runtime context so the plugin resumes cleanly (listeners it
 * registered directly stay registered — see README note).
 */
function setPluginEnabled(id, enabled) {
  id = String(id);
  const plugin = _plugins.find(p => p.id === id);
  if (!plugin) return null; // unknown id — caller reports 404-ish

  enabled = !!enabled;
  const wasDisabled = _disabled.has(id);
  if (enabled && wasDisabled) {
    _disabled.delete(id);
    _writePluginsJson();
    log.info(`[Plugins] Plugin enabled: ${id}`);
    // Replay the init passes so a re-enabled plugin gets its queue
    // listeners / route handlers behaviour back (they were being bypassed,
    // not unregistered — but re-init is idempotent-safe for our plugins and
    // refreshes anything that polls state at init time).
    if (typeof plugin.init === 'function' && _lastContext) {
      try { plugin.init(_lastContext); }
      catch (err) { log.error(`[Plugins] Re-init error in ${plugin.id}:`, err.message); }
    }
    if (typeof plugin.onChatReady === 'function' && _lastChatReply) {
      try { plugin.onChatReady(_lastChatReply); }
      catch (err) { log.error(`[Plugins] Re-onChatReady error in ${plugin.id}:`, err.message); }
    }
  } else if (!enabled && !wasDisabled) {
    _disabled.add(id);
    _writePluginsJson();
    log.info(`[Plugins] Plugin disabled: ${id}`);
  }
  return { id, enabled: !_disabled.has(id) };
}

/** Persist the disabled set to src/plugins/plugins.json (creates when needed). */
function _writePluginsJson() {
  const cfgPath = path.join(__dirname, 'plugins.json');
  try {
    const fs = require('fs');
    fs.writeFileSync(cfgPath, JSON.stringify({ disabled: [..._disabled] }, null, 2));
  } catch (err) {
    log.error('[Plugins] Could not persist plugins.json:', err.message);
  }
}

/**
 * Every loaded plugin with its runtime state, for the dashboard plugin map
 * (issue #39). Command counts come from getPluginCommandsMeta()'s data.
 * `core` plugins (id 'discord' etc.) are flagged so the graph can anchor
 * them visually.
 */
function listPlugins() {
  const meta = {};
  for (const m of getPluginCommandsMeta()) {
    meta[m.pluginId] = (meta[m.pluginId] ?? 0) + 1;
  }
  return _plugins.map(p => ({
    id:       p.id,
    enabled:  !_disabled.has(p.id),
    commands: meta[p.id] ?? 0,
    hasProcessMessage: typeof p.processMessage === 'function',
    hasInteraction:   typeof p.handleInteraction === 'function',
    hasInit:          typeof p.init === 'function',
    // Declared runtime deps (connection-mapping follow-up): array of
    // { id, label?, optional? } the plugin map renders as 'data' edges.
    contextDeps: Array.isArray(p.contextDeps) ? p.contextDeps : [],
  })).sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Call init(context) on every plugin that declares one.
 * @param {object} context
 *   discord:    { sendChat, sendRedeem, onModAction }
 *   chatReply:  { twitch: async fn(text), youtube: async fn(text) }
 */
function initPlugins(context) {
  _lastContext = context; // issue #39: replayed on re-enable
  for (const plugin of _plugins) {
    if (_disabled.has(plugin.id)) continue; // disabled at load-time
    if (typeof plugin.init === 'function') {
      try { plugin.init(context); }
      catch (err) { log.error(`[Plugins] Init error in ${plugin.id}:`, err.message); }
    }
  }

  // Wire up points bridge — give any plugin with onPointsReady a reference to yt-points
  const pointsPlugin = _plugins.find(p => p.id === 'yt-points');
  if (pointsPlugin) {
    for (const plugin of _plugins) {
      if (typeof plugin.onPointsReady === 'function') {
        try { plugin.onPointsReady(pointsPlugin); }
        catch (err) { log.error(`[Plugins] onPointsReady error in ${plugin.id}:`, err.message); }
      }
    }
  } else {
    log.warn('[Plugins] yt-points plugin not found — streak points will not be awarded.');
  }
}

/**
 * Return all SlashCommandBuilder instances from plugins.
 * Plugins may export a single `command` or an array `commands`.
 */
function getPluginCommands() {
  const out = [];
  for (const plugin of _plugins) {
    if (_disabled.has(plugin.id)) continue; // issue #39
    const list = plugin.commands
      ? (Array.isArray(plugin.commands) ? plugin.commands : [plugin.commands])
      : plugin.command
        ? [plugin.command]
        : [];
    for (const cmd of list) {
      out.push(cmd.toJSON ? cmd.toJSON() : cmd);
    }
  }
  return out;
}

/**
 * Route a slash command interaction to the owning plugin.
 * Returns true if a plugin handled it, false otherwise.
 *
 * Autocomplete interactions (interaction.isAutocomplete()) route to the
 * plugin's handleAutocomplete() BEFORE the command handler — Discord sends
 * these as the user types in an option marked setAutocomplete(true), and
 * they must be answered with respond() within 3 seconds or the user sees
 * "This command failed to load". Previously the dispatcher returned early
 * on non-chat-input interactions, so plugin autocompletes never fired.
 */
async function handlePluginInteraction(interaction) {
  for (const plugin of _plugins) {
    if (_disabled.has(plugin.id)) continue; // issue #39
    // Collect all command names this plugin owns
    const list = plugin.commands
      ? (Array.isArray(plugin.commands) ? plugin.commands : [plugin.commands])
      : plugin.command
        ? [plugin.command]
        : [];

    const names = list.map(c => (typeof c.toJSON === 'function' ? c.toJSON().name : c.name));
    if (!names.includes(interaction.commandName)) continue;

    if (typeof interaction.isAutocomplete === 'function' && interaction.isAutocomplete()) {
      if (typeof plugin.handleAutocomplete === 'function') {
        try {
          await plugin.handleAutocomplete(interaction);
        } catch (err) {
          log.error(`[Plugins] Autocomplete error in ${plugin.id}:`, err.message);
          try { await interaction.respond([]); } catch { /* already responded */ }
        }
      } else {
        // An option was declared autocomplete but the plugin has no
        // handler — answer with an empty list so Discord doesn't hang.
        try { await interaction.respond([]); } catch { /* already responded */ }
      }
      return true;
    }

    if (typeof plugin.handleInteraction !== 'function') {
      await interaction.reply({ content: `⚠️ Plugin \`${plugin.id}\` has no interaction handler.`, ephemeral: true });
      return true;
    }
    try {
      await plugin.handleInteraction(interaction);
    } catch (err) {
      log.error(`[Plugins] Interaction error in ${plugin.id}:`, err.message);
      const reply = { content: `❌ Error in plugin \`${plugin.id}\`: ${err.message}`, ephemeral: true };
      if (interaction.deferred || interaction.replied) await interaction.editReply(reply);
      else await interaction.reply(reply);
    }
    return true;
  }
  return false;
}

/**
 * Run a chat message through the full plugin pipeline.
 *
 * @param {object} msg  - { platform, username, message }
 * @returns {Promise<{ finalMsg: object|null, sideEffects: Function[] }>}
 *   finalMsg:    the (possibly modified) message to send to main feed, or null to suppress
 *   sideEffects: array of async fns to call (alternate-channel sends, etc.)
 */
async function runPipeline(msg) {
  let current      = { ...msg };
  const sideEffects = [];

  for (const plugin of _plugins) {
    if (_disabled.has(plugin.id)) continue; // issue #39
    if (typeof plugin.processMessage !== 'function') continue;

    let result;
    try {
      result = await plugin.processMessage(current);
    } catch (err) {
      log.error(`[Plugins] processMessage error in ${plugin.id}:`, err.message);
      continue;
    }

    if (result === null || result === undefined) {
      // Plugin suppressed the message
      return { finalMsg: null, sideEffects };
    }

    if (typeof result.sideEffect === 'function') {
      sideEffects.push(result.sideEffect);
    }

    if (result.message === null) {
      // Suppress from main feed but still collect any further side effects
      // by passing null sentinel; no further plugins process this message
      return { finalMsg: null, sideEffects };
    }

    if (result.message) {
      current = { ...current, ...result.message };
    }
  }

  return { finalMsg: current, sideEffects };
}

// chatReply is set after platforms start; plugins access it via their init() context
let _chatReply = { twitch: null, youtube: null };

/**
 * Called from index.js after Twitch + YouTube clients are ready.
 * Re-inits any plugins that declared an init() so they get the chatReply object.
 */
function setChatReply(chatReply) {
  _chatReply = chatReply;
  _lastChatReply = chatReply; // issue #39: replayed on re-enable
  for (const plugin of _plugins) {
    if (_disabled.has(plugin.id)) continue; // issue #39
    if (typeof plugin.onChatReady === 'function') {
      try { plugin.onChatReady(chatReply); }
      catch (err) { log.error(`[Plugins] onChatReady error in ${plugin.id}:`, err.message); }
    }
  }
}

function getChatReply() { return _chatReply; }

/** The chat-overlay plugin instance (null before plugins load) — used by index.js for self-delete row removal. */
function getMessageOverlay() {
  return _plugins.find(p => p.id === 'chat-overlay') ?? null;
}

// Discord option type constants
const OPT_SUB_COMMAND       = 1;
const OPT_SUB_COMMAND_GROUP = 2;

/** Recursively map a discord.js option JSON blob into a plain meta object */
function _mapOption(o) {
  const base = {
    name:        o.name,
    description: o.description ?? '',
    required:    o.required    ?? false,
    choices:     o.choices     ?? null,
    type:        o.type        ?? null,
  };
  if (o.type === OPT_SUB_COMMAND || o.type === OPT_SUB_COMMAND_GROUP) {
    base.options = (o.options ?? []).map(_mapOption);
  }
  return base;
}

/**
 * Return metadata for all plugin slash commands in the same shape as
 * discord.coreCommandsMeta, suitable for building dashboard UI.
 * Subcommands appear as options with type=1 and their own nested options array.
 */
function getPluginCommandsMeta() {
  const out = [];
  for (const plugin of _plugins) {
    if (_disabled.has(plugin.id)) continue; // issue #39
    const list = plugin.commands
      ? (Array.isArray(plugin.commands) ? plugin.commands : [plugin.commands])
      : plugin.command
        ? [plugin.command]
        : [];
    for (const cmd of list) {
      const json = cmd.toJSON ? cmd.toJSON() : cmd;
      out.push({
        name:        json.name,
        description: json.description ?? '',
        pluginId:    plugin.id,
        options:     (json.options ?? []).map(_mapOption),
      });
    }
  }
  return out;
}

/**
 * Dispatch a plugin slash command from a non-Discord caller (e.g. the dashboard).
 * Builds a minimal synthetic interaction object and routes it through handlePluginInteraction.
 *
 * @param {string} name     Command name owned by a plugin
 * @param {Record<string, string>} optionValues  Map of option name → value string
 * @returns {Promise<string[]>}  Result lines (same contract as discord.dispatchCommand)
 */
async function dispatchPluginCommand(name, optionValues = {}) {
  const results = [];

  // _subcommand and _subcommandGroup are injected by the dashboard
  // alongside regular option values so plugins can read them normally
  const subcommand      = optionValues._subcommand      ?? null;
  const subcommandGroup = optionValues._subcommandGroup ?? null;

  // The "leaf" options are those on the subcommand itself, not the top-level keys
  const leafValues = { ...optionValues };
  delete leafValues._subcommand;
  delete leafValues._subcommandGroup;

  const interaction = {
    commandName: name,
    isChatInputCommand: () => true,
    deferred: false,
    replied:  false,
    options: {
      getSubcommand:      () => subcommand,
      getSubcommandGroup: () => subcommandGroup,
      getString:  (key) => leafValues[key] ?? null,
      getInteger: (key) => {
        const v = leafValues[key];
        return v !== undefined && v !== null ? parseInt(v, 10) : null;
      },
      getNumber:  (key) => {
        const v = leafValues[key];
        return v !== undefined && v !== null ? parseFloat(v) : null;
      },
      getBoolean: (key) => {
        const v = leafValues[key];
        if (v === null || v === undefined) return null;
        return v === 'true' || v === true;
      },
      getUser: (key) => leafValues[key] ? { username: leafValues[key], id: null } : null,
    },
    async deferReply()  { interaction.deferred = true; },
    async reply(payload) {
      interaction.replied = true;
      const text = typeof payload === 'string' ? payload : (payload.content ?? '');
      if (text) results.push(text);
    },
    async editReply(payload) {
      const text = typeof payload === 'string' ? payload : (payload.content ?? '');
      if (text) results.push(text);
    },
    async followUp(payload) {
      const text = typeof payload === 'string' ? payload : (payload.content ?? '');
      if (text) results.push(text);
    },
  };

  const handled = await handlePluginInteraction(interaction);
  if (!handled) results.push(`⚠️ No plugin owns command /${name}`);
  return results;
}

module.exports = {
  loadPlugins, initPlugins, getPluginCommands, getPluginCommandsMeta,
  handlePluginInteraction, dispatchPluginCommand,
  runPipeline, setChatReply, getChatReply, getMessageOverlay,
  // Runtime enable/disable (issue #39)
  isPluginDisabled, setPluginEnabled, listPlugins,
  applyPersistedConfig: () => require('./plugin-config').applyPersisted(),
};