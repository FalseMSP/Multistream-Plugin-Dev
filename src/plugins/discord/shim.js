'use strict';

/**
 * discord.js builder shim — issue #36
 * ─────────────────────────────────────────────────────────────────────────
 * When discord.js is NOT installed, this module satisfies
 * `require('discord.js')` for the builder classes plugins use at load time:
 * SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, WebhookClient.
 *
 * It exists so the plugin pipeline can load (and the dashboard can list
 * command metadata, and moderation can dispatch commands) on a core that
 * runs without the real package. It is injected ONLY when the real package
 * is absent — see the loader hook in src/plugins/discord/hook.js, which must
 * run before any plugin is required.
 *
 * Fidelity notes (shapes verified against discord.js 14.27):
 *   • SlashCommandBuilder.toJSON() mirrors the real field order/types:
 *     options carry {type, name, description, required, choices},
 *     subcommands are type:1, subcommand groups type:2, strings type:3,
 *     integers type:4, booleans type:5, users type:6, roles type:8,
 *     channels type:7, mentionables type:9, numbers type:10.
 *   • default_member_permissions serialises as a STRING (BigInt→string).
 *   • EmbedBuilder.toJSON() emits {title, description, color, fields,
 *     timestamp(ISO), author, footer, image, thumbnail, url}.
 *   • WebhookClient is a LOGGING STUB: constructing one warns and every
 *     send() resolves without network traffic. If the bot is deployed
 *     without discord.js, there is no Discord to post to anyway.
 *
 * If the real discord.js IS installed, the hook never activates this file.
 */

const log = require('../../logger');

// ── Slash command option types (discord.js ApplicationCommandOptionType) ───

const OPTION_TYPES = {
  subcommand:       1,
  subcommandGroup:  2,
  string:           3,
  integer:          4,
  boolean:          5,
  user:            6,
  channel:         7,
  role:            8,
  mentionable:     9,
  number:          10,
  attachment:      11,
};

/** Numeric type for a builder method name, e.g. addStringOption → 3. */
function _optTypeForMethod(suffix) {
  switch (suffix) {
    case 'Subcommand':       return OPTION_TYPES.subcommand;
    case 'SubcommandGroup':  return OPTION_TYPES.subcommandGroup;
    case 'StringOption':     return OPTION_TYPES.string;
    case 'IntegerOption':    return OPTION_TYPES.integer;
    case 'BooleanOption':    return OPTION_TYPES.boolean;
    case 'UserOption':       return OPTION_TYPES.user;
    case 'ChannelOption':    return OPTION_TYPES.channel;
    case 'RoleOption':       return OPTION_TYPES.role;
    case 'MentionableOption': return OPTION_TYPES.mentionable;
    case 'NumberOption':     return OPTION_TYPES.number;
    case 'AttachmentOption':  return OPTION_TYPES.attachment;
    default: throw new TypeError(`Unknown option method: add${suffix}`);
  }
}

/**
 * Option builder handed to the addXOption callbacks. Mirrors the chained
 * setters the real @discordjs/builders expose (a superset is fine — plugins
 * only chain what they need; everything returns this for chaining).
 */
class _OptionBuilder {
  constructor(type) {
    this._data = { type, name: '', description: '', required: false, choices: [], options: [] };
  }
  setName(v)         { this._data.name = String(v); return this; }
  setDescription(v)  { this._data.description = String(v); return this; }
  setRequired(v)     { this._data.required = !!v; return this; }
  addChoices(...cs)  { this._data.choices.push(...cs.flat()); return this; }
  setMinValue(v)     { this._data.min_value = Number(v); return this; }
  setMaxValue(v)     { this._data.max_value = Number(v); return this; }
  setMinLength(v)    { this._data.min_length = Number(v); return this; }
  setMaxLength(v)    { this._data.max_length = Number(v); return this; }
  setAutocomplete(v) { this._data.autocomplete = !!v; return this; }
  /** Nested options — only valid on subcommand/group, ignored elsewhere. */
  addStringOption(fn)     { return this._addNested(fn, 'StringOption'); }
  addIntegerOption(fn)    { return this._addNested(fn, 'IntegerOption'); }
  addBooleanOption(fn)    { return this._addNested(fn, 'BooleanOption'); }
  addUserOption(fn)       { return this._addNested(fn, 'UserOption'); }
  addChannelOption(fn)    { return this._addNested(fn, 'ChannelOption'); }
  addRoleOption(fn)       { return this._addNested(fn, 'RoleOption'); }
  addMentionableOption(fn){ return this._addNested(fn, 'MentionableOption'); }
  addNumberOption(fn)     { return this._addNested(fn, 'NumberOption'); }
  addSubcommand(fn)       { return this._addNested(fn, 'Subcommand'); }
  addSubcommandGroup(fn)  { return this._addNested(fn, 'SubcommandGroup'); }
  _addNested(fn, suffix) {
    const child = new _OptionBuilder(_optTypeForMethod(suffix));
    fn(child);
    this._data.options.push(child.toJSON());
    return this;
  }
  toJSON() {
    const o = { ...this._data };
    if (!o.choices?.length)    delete o.choices;
    if (!o.options?.length)    delete o.options;
    if (!o.required)           delete o.required;
    return o;
  }
}

/**
 * SlashCommandBuilder clone. Chained addXOption methods are synthesised
 * dynamically (like the real MixedClass) so subcommands can be declared
 * inside a single builder (addSubcommand → nested type:1 option).
 */
class SlashCommandBuilder {
  constructor() {
    this._data = {
      name: '', description: '', type: 1,
      options: [], default_member_permissions: null,
      dm_permission: undefined, contexts: undefined,
    };
  }
  setName(v)        { this._data.name = String(v); return this; }
  setDescription(v) { this._data.description = String(v); return this; }
  setDefaultMemberPermissions(v) {
    this._data.default_member_permissions = v == null ? null : String(v);
    return this;
  }
  setDMPermission(v) { this._data.dm_permission = !!v; return this; }
  setContexts(...v)  { this._data.contexts = v.flat(); return this; }
  toJSON() {
    const out = {
      options: this._data.options.map(o => o),
      name: this._data.name,
      description: this._data.description,
      type: this._data.type,
    };
    if (this._data.default_member_permissions !== null && this._data.default_member_permissions !== undefined) {
      out.default_member_permissions = this._data.default_member_permissions;
    }
    if (this._data.dm_permission !== undefined) out.dm_permission = this._data.dm_permission;
    return out;
  }
  addSubcommand(fn)       { return this._addOption(fn, 'Subcommand'); }
  addSubcommandGroup(fn)  { return this._addOption(fn, 'SubcommandGroup'); }
  addStringOption(fn)     { return this._addOption(fn, 'StringOption'); }
  addIntegerOption(fn)    { return this._addOption(fn, 'IntegerOption'); }
  addBooleanOption(fn)    { return this._addOption(fn, 'BooleanOption'); }
  addUserOption(fn)       { return this._addOption(fn, 'UserOption'); }
  addChannelOption(fn)   { return this._addOption(fn, 'ChannelOption'); }
  addRoleOption(fn)      { return this._addOption(fn, 'RoleOption'); }
  addMentionableOption(fn){ return this._addOption(fn, 'MentionableOption'); }
  addNumberOption(fn)     { return this._addOption(fn, 'NumberOption'); }
  addAttachmentOption(fn) { return this._addOption(fn, 'AttachmentOption'); }
  _addOption(fn, suffix) {
    const type = _optTypeForMethod(suffix);
    const builder = new _OptionBuilder(type);
    fn(builder);
    this._data.options.push(builder.toJSON());
    return this; // chainable — matches the real builders
  }
}

// ── PermissionFlagsBits (BigInt flags — values from discord.js 14) ─────────

const PermissionFlagsBits = Object.freeze({
  CreateInstantInvite:   1n << 0n,
  KickMembers:           1n << 1n,
  BanMembers:            1n << 2n,
  Administrator:          1n << 3n,
  ManageChannels:        1n << 4n,
  ManageGuild:           1n << 5n,
  AddReactions:          1n << 6n,
  ViewAuditLog:          1n << 7n,
  PrioritySpeaker:       1n << 8n,
  Stream:                1n << 9n,
  ViewChannel:           1n << 10n,
  SendMessages:          1n << 11n,
  SendTTSMessages:       1n << 12n,
  ManageMessages:        1n << 13n,
  EmbedLinks:            1n << 14n,
  AttachFiles:           1n << 15n,
  ReadMessageHistory:    1n << 16n,
  MentionEveryone:       1n << 17n,
  UseExternalEmojis:     1n << 18n,
  ViewGuildInsights:     1n << 19n,
  Connect:               1n << 20n,
  Speak:                 1n << 21n,
  MuteMembers:           1n << 22n,
  DeafenMembers:         1n << 23n,
  MoveMembers:           1n << 24n,
  UseVAD:                1n << 25n,
  ChangeNickname:        1n << 26n,
  ManageNicknames:       1n << 27n,
  ManageRoles:           1n << 28n,
  ManageWebhooks:        1n << 29n,
  ManageGuildExpressions: 1n << 30n,
  UseApplicationCommands: 1n << 31n,
  RequestToSpeak:        1n << 32n,
  ManageEvents:          1n << 33n,
  ManageThreads:         1n << 34n,
  CreatePublicThreads:   1n << 35n,
  CreatePrivateThreads:  1n << 36n,
  UseExternalStickers:  1n << 37n,
  SendMessagesInThreads: 1n << 38n,
  UseEmbeddedActivities: 1n << 39n,
  ModerateMembers:       1n << 40n,
});

// ── EmbedBuilder ─────────────────────────────────────────────────────────────

class EmbedBuilder {
  constructor(data = {}) { this._data = { ...data, fields: [...(data.fields ?? [])] }; }
  setTitle(v)       { this._data.title = String(v); return this; }
  setDescription(v) { this._data.description = String(v); return this; }
  setColor(v)       { this._data.color = Number(v); return this; }
  setURL(v)         { this._data.url = String(v); return this; }
  setTimestamp(v)   { this._data.timestamp = (v ?? new Date()).toISOString(); return this; }
  setAuthor(a)      { this._data.author = a; return this; }
  setFooter(f)      { this._data.footer = f; return this; }
  setImage(i)       { this._data.image = i; return this; }
  setThumbnail(t)   { this._data.thumbnail = t; return this; }
  addFields(...fs)  { this._data.fields.push(...fs.flat()); return this; }
  toJSON() { return { ...this._data }; }
}

// ── WebhookClient (logging stub — no Discord to post to without the lib) ───

let _webhookWarned = false;
class WebhookClient {
  constructor(opts) {
    this.url = String(opts?.url ?? '');
    if (!_webhookWarned) {
      _webhookWarned = true;
      log.warn('[discord-shim] WebhookClient created without discord.js — Discord posts are no-ops. '
             + 'Install discord.js to enable webhooks.');
    }
  }
  /** Resolves without network traffic; payload dropped. */
  async send() { return { ok: true, shim: true }; }
  async destroy() {}
}

// ── Exports (the surface plugins actually import) ───────────────────────────

module.exports = {
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  WebhookClient,

  // Constants a plugin might import defensively — all inert.
  Client:            class { constructor() { log.warn('[discord-shim] Client is a stub — discord.js not installed.'); } },
  GatewayIntentBits: Object.freeze({ Guilds: 1 << 0, GuildMembers: 1 << 1, GuildMessages: 1 << 9, MessageContent: 1 << 15 }),
  REST:              class {},
  Routes:            Object.freeze({ applicationGuildCommands: () => '' }),
  version:           '14.27.0-shim',
  _isShim:           true,
};
