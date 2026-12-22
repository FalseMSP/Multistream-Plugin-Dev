'use strict';

// src/plugins/account-link/index.js
//
// Plugin: account-link — cross-platform identity linking (issue #62).
//
// "some method to link twitch / yt / discord … then make it so people get
// roles based on their level in discord."
//
// Flow (private issue → chat claim, the Discord-account-proof handshake):
//   1. A member runs /link start in the Discord server → the reply is
//      EPHEMERAL (only they see it) and carries a one-time code (10 min
//      expiry) bound to their Discord account.
//   2. They type !link <code> on Twitch or YouTube chat → that chat
//      identity is linked to the issuing Discord account. Multiple chat
//      identities (a Twitch AND a YouTube name) can be attached to one
//      Discord account, and /link status, /link unlink and !unlink manage
//      the link.
//
// Why this direction: the code proves the DISCORD account without ever
// being posted publicly (the ephemeral reply is invisible to everyone
// else), and the !link message proves the chat identity because only the
// chat account can send from it. Claiming with someone else's code simply
// attaches YOUR chat identity to THEIR Discord account — one-time codes
// and the 10-minute window keep that harmless.
//
// What linking DOES:
//   • XP unification — linked chat identities resolve to one canonical
//     username inside leveling (see leveling's setCanonicalNameResolver),
//     so the same person levels ONE pool whether they chat on Twitch or
//     YouTube. On claim, existing XP is merged (max, the rename-migrator
//     precedent) onto the canonical name.
//   • Level roles — the Discord member gains the role for their tier
//     (1 / 10 / 25 / 50 / 75 / 100, the LEVEL_BADGE_TIERS ladder) whenever
//     the link is claimed, on every level-up, and via the mod-only
//     /link sync. Role IDs are configured as Plugin Map knobs (empty =
//     that tier has no role). The bot needs Manage Roles for assignment.

const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const fs        = require('fs');
const path      = require('path');
const log       = require('../../logger');
const config    = require('../plugin-config');
const commandsList = require('../commands-list');
const { replyFor, sendSafe } = require('../shared/chat-reply');

// ── Level-role knobs (Plugin Map, live-editable; empty = tier disabled) ───────

const ROLE_TIERS = [1, 10, 25, 50, 75, 100];

const _roles = {}; // tier (number) → role id string
for (const t of ROLE_TIERS) _roles[t] = (process.env[`DISCORD_LEVEL_ROLE_${t}`] ?? '').trim();
for (const t of ROLE_TIERS) {
  config.register('account-link', `roleLevel${t}`, {
    label: `Level ${t} role ID`, type: 'string', env: `DISCORD_LEVEL_ROLE_${t}`,
    get: () => _roles[t], set: v => { _roles[t] = String(v ?? '').trim(); },
    describe: () => _roles[t] ? `role ${_roles[t]}` : 'not set (tier disabled)',
  });
}

// ── Persistence ───────────────────────────────────────────────────────────────

// Shape: { byDiscord: { "<discordId>": {
//   platforms: { twitch: "Name", youtube: "Name" },   // display names
//   names:      ["lowercased", "chat", "names"],       // canonicalised XP keys
//   canonical:  "highest-xp name at claim time",
//   since:      "ISO date"
// } } }
const LINKS_FILE = path.join(__dirname, 'account-link.json');
let _byDiscord = {};              // discordId → link record
let _byName    = new Map();        // lowercase chat name → discordId (derived)
let _saveTimer = null;

function _rebuildIndex() {
  _byName = new Map();
  for (const [discordId, link] of Object.entries(_byDiscord)) {
    for (const name of link.names ?? []) _byName.set(name, discordId);
  }
}

function _scheduleSave() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    try {
      fs.writeFileSync(LINKS_FILE, JSON.stringify({ byDiscord: _byDiscord }, null, 2));
    } catch (e) {
      log.error('[account-link] Could not save account-link.json:', e.message);
    }
  }, 2000);
}

try {
  const raw = JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8'));
  _byDiscord = raw?.byDiscord && typeof raw.byDiscord === 'object' ? raw.byDiscord : {};
  _rebuildIndex();
} catch { /* missing or corrupt — start fresh */ }

// ── Link-code registry (in-memory, one-time, 10 min) ───────────────────────────
//
// The code is issued to a DISCORD account by /link start (ephemeral reply)
// and claimed from CHAT with !link <code>. Code → issuing Discord account.

const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I/L/O/0/1 confusables
const _codes = new Map(); // code → { discordId, discordTag, expires }

function _newCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < 6; i++) code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    if (!_codes.has(code)) return code;
  }
}

function _pruneCodes(now = Date.now()) {
  for (const [code, entry] of _codes) {
    if (entry.expires <= now) _codes.delete(code);
  }
}

/** /link start: mint a one-time code bound to this Discord account. */
function _issue(discordId, discordTag) {
  _pruneCodes();
  // One live code per Discord account — re-running /link start invalidates
  // the previous code so there is never doubt about which one to type.
  for (const [c, entry] of _codes) {
    if (entry.discordId === discordId) _codes.delete(c);
  }
  const code = _newCode();
  _codes.set(code, { discordId, discordTag, expires: Date.now() + CODE_TTL_MS });
  log.info(`[account-link] issued code ${code} to ${discordTag} (${discordId})`);
  return code;
}

// ── Leveling unification ──────────────────────────────────────────────────────

let _leveling = null;
function _lvl() {
  if (_leveling) return _leveling;
  try { _leveling = require('../leveling'); } catch { _leveling = null; }
  return _leveling;
}

// Registered into leveling in init(): any linked chat name → the link's
// canonical name. Unlinked names are untouched (identity).
function _resolveCanonical(lowerName) {
  const discordId = _byName.get(lowerName);
  if (!discordId) return lowerName;
  return _byDiscord[discordId]?.canonical ?? lowerName;
}

// Merge every linked name's XP onto the canonical one (max, the rename-
// migrator precedent — the same person, so totals must not double-count).
// The resolver is set aside for the duration: the merge must read and
// write RAW per-name rows, otherwise every linked name would resolve to
// the current canonical and its XP would be "merged" onto itself.
function _mergeXp(names) {
  const lvl = _lvl();
  if (!lvl?.getXp || !lvl?.setXp) return null;
  lvl.setCanonicalNameResolver(null); // raw mode (synchronous window)
  try {
    let canonical = null, best = -1;
    for (const n of names) {
      const xp = lvl.getXp(n);
      if (xp > best) { best = xp; canonical = n; }
    }
    if (!canonical) return null;
    for (const n of names) {
      if (n !== canonical && lvl.getXp(n) > 0) lvl.setXp(n, 0);
    }
    lvl.setXp(canonical, best);
    return canonical;
  } finally {
    lvl.setCanonicalNameResolver(_resolveCanonical);
  }
}

// ── Discord role machinery ────────────────────────────────────────────────────

let _client = null; // set from context.discord.client in init (or test hook)

function _tierForLevel(level) {
  let tier = null;
  for (const t of ROLE_TIERS) {
    if (level >= t && _roles[t]) tier = t; // highest configured tier reached
  }
  return tier;
}

function _guild() {
  const guildId = process.env.DISCORD_GUILD_ID ?? '';
  if (!_client?.guilds?.cache?.get) return null;
  return _client.guilds.cache.get(guildId) ?? null;
}

/**
 * Put the member into the role for their current level tier (and remove
 * any other tier roles they hold). Degrades to a log line when the guild /
 * member / roles aren't reachable — linking and XP still work.
 */
async function _applyTierRoles(discordId, level, memberHint = null) {
  const tier = _tierForLevel(level);
  if (!tier) return null; // no role configured for this level — fine
  const roleId = _roles[tier];
  const otherTiers = ROLE_TIERS.filter(t => t !== tier && _roles[t]);

  let member = memberHint;
  try {
    if (!member) {
      const guild = _guild();
      if (!guild) { log.debug('[account-link] guild not available — role skipped'); return null; }
      member = await guild.members.fetch(discordId); // single-member REST fetch
    }
    const done = [];
    if (member?.roles?.add) {
      const has = (id) => member.roles.cache?.has?.(id) ?? false;
      if (!has(roleId)) {
        await member.roles.add(roleId).catch(e => log.warn('[account-link] role add failed:', e.message));
        done.push(`+<@&${roleId}>`);
      }
      for (const ot of otherTiers) {
        const or = _roles[ot];
        if (has(or)) {
          await member.roles.remove(or).catch(e => log.warn('[account-link] role remove failed:', e.message));
          done.push(`-<@&${or}>`);
        }
      }
    }
    if (done.length) log.info(`[account-link] <@${discordId}> level ${level} → tier ${tier}: ${done.join(' ')}`);
    return roleId;
  } catch (e) {
    log.warn(`[account-link] could not sync roles for ${discordId}: ${e.message}`);
    return null;
  }
}

// ── Link bookkeeping ──────────────────────────────────────────────────────────

function _linkOf(name) {
  const discordId = _byName.get(String(name ?? '').toLowerCase());
  return discordId ? { discordId, link: _byDiscord[discordId] } : null;
}

/**
 * !link <code> from chat: link THIS chat identity to the Discord account
 * that issued the code. The code entry is consumed on any successful link
 * (one-time); an identity already linked to the same account keeps the
 * code alive so the member can still link their other platform with it.
 */
async function _claimChat(ident, code, atWho, send) {
  _pruneCodes();
  const normalized = String(code ?? '').trim().toUpperCase();
  const entry = _codes.get(normalized);
  if (!entry) {
    sendSafe(send, log, `🔗 ${atWho} — unknown or expired code. Run /link start in Discord for a fresh one.`);
    return null;
  }

  const discordId  = entry.discordId;
  const discordTag = entry.discordTag;
  const lower      = ident.name.toLowerCase();

  // Already linked to the same Discord account → say so without burning
  // the code; the member may still need it on their other platform.
  if (_byName.get(lower) === discordId) {
    sendSafe(send, log, `🔗 ${atWho} — this ${ident.platform} identity is already linked to ${discordTag}. Try the code on a platform you haven't linked yet.`);
    return null;
  }

  _codes.delete(normalized); // one-time use

  // The chat identity moves to the issuing Discord account if it was
  // linked elsewhere (e.g. the viewer switched Discord accounts).
  const previous = _byName.get(lower);
  if (previous && previous !== discordId) {
    const prevLink = _byDiscord[previous];
    if (prevLink) {
      prevLink.names = prevLink.names.filter(n => n !== lower);
      const plat = Object.entries(prevLink.platforms).find(([, n]) => n?.toLowerCase() === lower);
      if (plat) delete prevLink.platforms[plat[0]];
      if (prevLink.names.length === 0) delete _byDiscord[previous];
    }
    log.info(`[account-link] ${ident.platform} name "${ident.name}" moved from discord ${previous} to ${discordId}`);
  }

  let link = _byDiscord[discordId] ?? { platforms: {}, names: [], canonical: null, since: new Date().toISOString() };
  link.platforms[ident.platform] = ident.name;
  if (!link.names.includes(lower)) link.names.push(lower);
  _byDiscord[discordId] = link;
  _rebuildIndex();

  const canonical = _mergeXp(link.names) ?? link.names[0] ?? lower;
  link.canonical = canonical;
  _scheduleSave();

  const lvl = _lvl();
  const level = lvl?.getLevel ? lvl.getLevel(canonical) : null;

  let roleLine = '';
  const roleId = await _applyTierRoles(discordId, level ?? 1);
  if (roleId) roleLine = ` Level ${_tierForLevel(level ?? 1)} role applied in Discord.`;

  log.info(`[account-link] ${ident.platform} name "${ident.name}" linked to ${discordTag} (${discordId}) · canonical "${canonical}"`);
  sendSafe(send, log, `🔗 ${atWho} — linked to ${discordTag}!` +
    (level != null ? ` Your linked accounts share XP — you are level ${level}.${roleLine}` : ''));
  return { discordId, canonical, level };
}

function _unlinkDiscord(discordId) {
  const link = _byDiscord[discordId];
  if (!link) return { ok: false, error: 'You have no linked accounts. Run /link start, then type !link <code> in Twitch / YouTube chat.' };
  delete _byDiscord[discordId];
  _rebuildIndex();
  _scheduleSave();
  // XP stays wherever it is — unlinking never deletes progress.
  return { ok: true, lines: [`✅ Unlinked ${Object.values(link.platforms).join(' · ')}. Your XP stays put.`] };
}

// ── Chat side: !link <code> / !unlink ─────────────────────────────────────────

const CMD_LINK   = /^!link\b/i;
const CMD_UNLINK = /^!unlink\s*$/i;
const CODE_ARG   = /^!link\s+([A-Z2-9]{6})\s*$/i; // case-insensitive; normalised on claim

function _identityOf(msg) {
  // Same keying as viewer-registry (issue #51): stable platform ids when
  // present, name fallback. The KEY proves the account across renames; the
  // NAME is what leveling XP and the canonical resolver work with.
  if (msg?.platform === 'youtube' && msg.channelId) return { platform: 'youtube', key: `youtube:${msg.channelId}`, name: msg.username };
  if (msg?.platform === 'twitch'  && msg.userId)     return { platform: 'twitch',  key: `twitch:${msg.userId}`,     name: msg.username };
  return { platform: msg?.platform === 'youtube' ? 'youtube' : 'twitch', key: null, name: msg?.username };
}

async function processMessage(msg) {
  const text = String(msg?.message ?? '').trim();
  if (!CMD_LINK.test(text) && !CMD_UNLINK.test(text)) return { message: msg };
  const send = _reply(msg);
  const who  = msg.username ?? 'someone';
  const atWho = msg.platform === 'twitch' ? `@${who}` : who;

  if (CMD_UNLINK.test(text)) {
    const existing = _linkOf(who);
    if (!existing) {
      sendSafe(send, log, `🔗 ${atWho} — you have no linked accounts.`);
    } else {
      // Remove ONLY this chatter's identity from the link — a link may
      // hold several platforms, and the other identities stay linked.
      const link = existing.link;
      const lower = String(who).toLowerCase();
      link.names = link.names.filter(n => n !== lower);
      const plat = Object.entries(link.platforms).find(([, n]) => String(n).toLowerCase() === lower);
      if (plat) delete link.platforms[plat[0]];
      if (link.names.length === 0) {
        delete _byDiscord[existing.discordId];
      } else {
        _byDiscord[existing.discordId] = link;
      }
      _rebuildIndex();
      _scheduleSave();
      sendSafe(send, log, `🔗 ${atWho} — unlinked your ${plat ? plat[0] : 'chat'} identity${link.names.length ? ' (other linked identities stay)' : ''}. Your XP stays put.`);
    }
    return { message: null };
  }

  // !link <code> — claim a code issued by /link start in Discord.
  const m = text.match(CODE_ARG);
  if (!m) {
    sendSafe(send, log, `🔗 ${atWho} — run /link start in Discord to get your one-time code, then type !link <code> here to link this chat identity.`);
    return { message: null };
  }

  const ident = _identityOf(msg);
  await _claimChat(ident, m[1], atWho, send);
  return { message: null };
}

// ── Discord side: /link slash command ─────────────────────────────────────────
//
// start/status/unlink are open to every member (the start reply is
// EPHEMERAL — only the invoking member ever sees their code); sync is
// mod-gated because it touches every linked member's roles.

const command = new SlashCommandBuilder()
  .setName('link')
  .setDescription('Link your Twitch / YouTube chat identity to Discord (issue #62)')
  .addSubcommand(sub => sub
    .setName('start')
    .setDescription('Get a one-time link code (visible only to you)'))
  .addSubcommand(sub => sub
    .setName('status')
    .setDescription('Show your linked accounts and level'))
  .addSubcommand(sub => sub
    .setName('unlink')
    .setDescription('Remove all your account links (XP is kept)'))
  .addSubcommand(sub => sub
    .setName('sync')
    .setDescription('Re-apply level roles to every linked member (mods only)'));

async function handleInteraction(interaction) {
  if (interaction.commandName !== 'link') return false;
  await interaction.deferReply({ ephemeral: true }); // replies stay private to the member
  const sub = interaction.options.getSubcommand();
  const discordId   = interaction.user?.id ?? '';
  const discordTag = interaction.user?.tag ?? discordId;
  if (!discordId) return interaction.editReply('⚠️ No Discord user on this interaction — /link must be run in Discord.');

  try {
    if (sub === 'start') {
      const code = _issue(discordId, discordTag);
      return interaction.editReply(
        `🔗 Your link code: **${code}**\n` +
        `Type \`!link ${code}\` in Twitch or YouTube chat within 10 minutes — that chat identity will be linked to this Discord account.\n` +
        `(Only you can see this message. The code is one-time and expires in 10 minutes.)`);
    }

    if (sub === 'status') {
      const link = _byDiscord[discordId];
      if (!link) return interaction.editReply('No linked accounts yet. Run /link start for a code, then type !link <code> in Twitch / YouTube chat.');
      const lvl = _lvl();
      const level = lvl?.getLevel ? lvl.getLevel(link.canonical) : null;
      const plats = Object.entries(link.platforms).map(([p, n]) => `• ${p}: ${n}`).join('\n');
      return interaction.editReply(
        `🔗 Linked accounts:\n${plats}\n` +
        (level != null ? `Shared level: **${level}** (canonical chat name: ${link.canonical})` : '')
      );
    }

    if (sub === 'unlink') {
      const result = _unlinkDiscord(discordId);
      return interaction.editReply(result.ok ? result.lines.join('\n') : `❌ ${result.error}`);
    }

    if (sub === 'sync') {
      // Public command, mod-gated subcommand (the start/status/unlink
      // subcommands must stay open to every viewer).
      const allowed = interaction.memberPermissions?.has?.(PermissionFlagsBits.ManageRoles);
      if (!allowed) return interaction.editReply('❌ /link sync is mod-only.');
      let synced = 0, failed = 0;
      const lvl = _lvl();
      for (const [id, link] of Object.entries(_byDiscord)) {
        try {
          const level = lvl?.getLevel ? lvl.getLevel(link.canonical) : 1;
          const roleId = await _applyTierRoles(id, level);
          if (roleId) synced++; else failed++;
        } catch { failed++; }
      }
      return interaction.editReply(`🔄 Role sync done — ${synced} member(s) in their level role, ${failed} without a configured/suitable role.`);
    }

    return interaction.editReply('❌ Unknown subcommand.');
  } catch (err) {
    log.error('[account-link] /link failed:', err.message);
    return interaction.editReply(`❌ Link command failed: ${err.message}`);
  }
}

// ── init / onChatReady ────────────────────────────────────────────────────────

let _chatReply = null;
const _reply = (msg) => replyFor(_chatReply, msg);

let _levelUpHandler = null;

function init(context) {
  // The raw discord.js client appears after login; poll briefly like
  // sub-counter does, since plugins init before the gateway is up.
  _client = context?.discord?.client ?? null;
  if (!_client && context?.discord) {
    const tryPickup = (tries = 0) => {
      _client = context.discord.client ?? null;
      if (!_client && tries < 20) setTimeout(() => tryPickup(tries + 1), 500);
    };
    tryPickup();
  }

  // Unify linked names inside leveling (issue #62's XP half).
  const lvl = _lvl();
  if (lvl?.setCanonicalNameResolver) {
    lvl.setCanonicalNameResolver(_resolveCanonical);
    _levelUpHandler = (username, newLevel) => {
      const discordId = _byName.get(username);
      if (!discordId) return;
      _applyTierRoles(discordId, newLevel).catch(() => {});
    };
    lvl.onLevelUp(_levelUpHandler);
  } else {
    log.warn('[account-link] leveling not available — XP unification disabled');
  }

  log.info(`[account-link] Ready — ${Object.keys(_byDiscord).length} linked account(s), ${ROLE_TIERS.filter(t => _roles[t]).length} level role(s) configured.`);
}

function onChatReady(chatReply) {
  _chatReply = chatReply;
  commandsList.registerCommand('!link', 'Link this chat identity to Discord — get your code with /link start in Discord first', { dynamic: true });
  commandsList.registerCommand('!unlink', 'Remove your account link (XP is kept)', { dynamic: true });
  log.info('[account-link] !link <code> / !unlink registered on Twitch + YouTube.');
}

// ── Export ────────────────────────────────────────────────────────────────────

module.exports = {
  id: 'account-link',
  command,
  handleInteraction,
  init,
  onChatReady,
  processMessage,

  contextDeps: [
    { id: 'discord',     label: 'client.guilds — level role assignment', optional: true },
    { id: 'leveling',     label: 'XP unification + onLevelUp',           optional: true },
    { id: 'commands-list', label: '!link / !unlink listings',            optional: true },
  ],

  // Test hooks
  _resetForTest() {
    _byDiscord = {};
    _byName = new Map();
    _codes.clear();
    if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
    const lvl = _lvl();
    if (lvl) {
      lvl.setCanonicalNameResolver(null);
      if (_levelUpHandler) lvl.offLevelUp(_levelUpHandler);
    }
    _levelUpHandler = null;
  },
  _setChatReplyForTest(cr)    { _chatReply = cr; },
  _setDiscordClientForTest(c) { _client = c; },
  _setRoleForTest(tier, roleId) { _roles[tier] = String(roleId ?? '').trim(); },
  _linksForTest() { return JSON.parse(JSON.stringify(_byDiscord)); },
  _codesForTest() { return _codes; },
  _issueForTest: (discordId, discordTag) => _issue(discordId, discordTag),
};
