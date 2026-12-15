'use strict';

// src/plugins/sendchat/index.js
//
// Slash command: /sendchat
//   message   — required string: the text to send ($replacement fields
//               supported: $game, $viewcount, … resolve live at send time)
//   platform  — optional choice: 'twitch' | 'youtube' | 'both' (default: both)
//
// Follow-up (issue #44 "…works, but it doesn't replace everything"):
// /sendchat was one of the free-text paths that ignored replacement fields
// entirely — "typing $game in sendchat doesn't get replaced with the game
// im actively playing". Two additions:
//   • the message option is declared setAutocomplete(true), and
//     handleAutocomplete() serves $field suggestions natively in Discord's
//     UI as the user types (Discord options can't host the dashboard's
//     HTML popup, so native autocomplete is the only way to get one);
//   • handleInteraction() runs the text through applyFields() before
//     sending, so $game etc. resolve to their live values on the way out.
//
// The raw text is what gets echoed back to the moderator (they typed the
// template; the resolved text is what the stream chat sees), matching how
// add-commands echoes its raw response templates.

const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const log = require('../../logger');
const replacementFields = require('../../replacement-fields');

let _chatReply = { twitch: null, youtube: null };

function onChatReady(chatReply) {
  _chatReply = chatReply;
  log.info('[sendchat] Chat reply handlers registered.');
}

const command = new SlashCommandBuilder()
  .setName('sendchat')
  .setDescription('Send a message to Twitch, YouTube, or both (default: both)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addStringOption(o =>
    o.setName('message')
      .setDescription('The message to send ($game, $viewcount, … resolve live)')
      .setRequired(true)
      .setAutocomplete(true)
  )
  .addStringOption(o =>
    o.setName('platform')
      .setDescription('Which platform to send to (default: both)')
      .setRequired(false)
      .addChoices(
        { name: 'Twitch',  value: 'twitch'  },
        { name: 'YouTube', value: 'youtube' },
        { name: 'Both',    value: 'both'    },
      )
  );

/**
 * Discord-native $field autocomplete for the message option.
 * Discord caps suggestions at 25 and expects { name, value } rows; the
 * value we complete to is the FULL suggested text with the $field kept
 * literal (it resolves at send time), i.e. typing "$ga" offers
 * "$game …". The user's typed prefix up to and including the "$" run is
 * preserved verbatim in front of the field name.
 */
async function handleAutocomplete(interaction) {
  const focused = interaction.options.getFocused(true); // { value, name }
  const typed   = String(focused.value ?? '');

  // The segment being typed: the trailing "$word" run at the caret (the
  // whole value is one Discord text option, so the tail is the live one).
  const m = /\$([A-Za-z0-9_]*)$/.exec(typed);
  if (!m) {
    await interaction.respond([]);
    return;
  }
  const q = m[1].toLowerCase();
  const prefix = typed.slice(0, m.index); // text before the "$" — kept as-is

  const suggestions = replacementFields.listFields()
    .map(f => ({ name: f.name, desc: f.description || '' }))
    .filter(f => f.name.slice(1).toLowerCase().startsWith(q))
    .slice(0, 25)
    .map(f => ({
      // "$game — game / category currently being played" (name)
      name: `${f.name} — ${f.desc}`.slice(0, 100),
      // completed text: keep what's before the "$", then the field name
      value: prefix + f.name + ' ',
    }));

  await interaction.respond(suggestions);
}

async function handleInteraction(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const raw      = interaction.options.getString('message');
  const platform = interaction.options.getString('platform') ?? 'both';
  const targets  = platform === 'both' ? ['twitch', 'youtube'] : [platform];
  const results  = [];

  // Resolve $fields live at send time — the same registry the dashboard
  // popup offers (applyFields fast-paths when no "$" is present).
  const text = replacementFields.applyFields(raw);

  for (const target of targets) {
    const send = _chatReply[target];

    if (!send) {
      log.warn(`[sendchat] ${target} send handler not available`);
      results.push(`⚠️ **${target}**: not connected`);
      continue;
    }

    try {
      await send(text);
      log.info(`[sendchat] Sent to ${target}: "${text}"`);
      results.push(`✅ **${target}**: sent`);
    } catch (err) {
      log.error(`[sendchat] Failed on ${target}:`, err.message);
      results.push(`❌ **${target}**: ${err.message}`);
    }
  }

  // Echo the RAW template (what the mod typed); when fields resolved, also
  // show the expanded text that the stream chats received.
  const lines = text !== raw
    ? [`📨 *${raw}*`, `→ *${text}*`]
    : [`📨 *${raw}*`];

  await interaction.editReply([...lines, ...results].join('\n'));
}

module.exports = {
  id: 'sendchat',
  onChatReady,
  command,
  handleInteraction,
  handleAutocomplete,

  async processMessage(msg) {
    return { message: msg };
  },
};
