'use strict';

/**
 * issues-62.test.js — account linking + level roles (issue #62).
 *
 * "some method to link twitch / yt / discord … then make it so people get
 * roles based on their level in discord."
 *
 * Covers the full handshake: !link issues a one-time code on both chat
 * platforms, /link code claims it in Discord, linked identities share ONE
 * XP pool inside leveling (canonical resolver + max-merge), !unlink and
 * /link unlink manage the links without deleting XP, and level tiers get
 * their Discord roles on claim, on level-up, and via the mod-only
 * /link sync — all against a fake discord client, no gateway, no REST.
 *
 * Run: node test/issues-62.test.js
 */

require('../src/plugins/discord/hook').ensureDiscordShim();

process.env.DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID ?? 'guild-1';

const assert = require('assert');
const leveling = require('../src/plugins/leveling');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
async function run() {
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log('  ok  ' + t.name);
    } catch (err) {
      failed++;
      console.log('  FAIL ' + t.name);
      console.log('       ' + (err.message ?? err));
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

// ── Harness ───────────────────────────────────────────────────────────────────

const fresh = () => {
  delete require.cache[require.resolve('../src/plugins/account-link')];
  const plugin = require('../src/plugins/account-link');
  plugin._resetForTest();
  return plugin;
};

/** Chat-reply recorder. */
function makeChatReply() {
  const sent = { twitch: [], youtube: [], youtubeSession: [] };
  return {
    sent,
    chatReply: {
      twitch:         (t) => { sent.twitch.push(t); },
      youtube:        (t) => { sent.youtube.push(t); },
      youtubeSession: (vid, t) => { sent.youtubeSession.push([vid, t]); },
    },
  };
}

/** Synthetic /link interaction (the user-colors shape). */
function makeInteraction(sub, opts = {}) {
  const replies = [];
  return {
    commandName: 'link',
    user: { id: opts.discordId ?? 'd-111', tag: opts.tag ?? 'tester#0001' },
    member: opts.member ?? null,
    memberPermissions: opts.memberPermissions ?? null,
    options: {
      getSubcommand: () => sub,
      getString: (k) => (k === 'code' ? (opts.code ?? null) : null),
    },
    deferReply: async () => {},
    editReply: async (t) => { replies.push(String(t)); return t; },
    replies,
  };
}

/**
 * Fake discord.js client. Members PERSIST per id (like the real guild):
 * the member an interaction carries and the member members.fetch() returns
 * are the same object, so a role added at claim time is seen (and swapped)
 * by the later level-up sync.
 */
function makeFakeClient() {
  const ops = { added: [], removed: [], fetched: [] };
  const members = {};
  const memberFor = (id) => {
    if (!members[id]) {
      const held = new Set();
      members[id] = {
        roles: {
          cache: { has: (r) => held.has(r) },
          add: async (r) => { held.add(r); ops.added.push({ id, r }); },
          remove: async (r) => { held.delete(r); ops.removed.push({ id, r }); },
        },
      };
    }
    return members[id];
  };
  const guild = { members: { fetch: async (id) => { ops.fetched.push(id); return memberFor(id); } } };
  return { client: { guilds: { cache: new Map([['guild-1', guild]]) } }, ops, memberFor };
}

/** Member hint for interactions (same shape the fake client returns). */
function makeMember() {
  const held = new Set();
  const ops = { added: [], removed: [] };
  return {
    member: {
      roles: {
        cache: { has: (r) => held.has(r) },
        add: async (r) => { held.add(r); ops.added.push(r); },
        remove: async (r) => { held.delete(r); ops.removed.push(r); },
      },
    },
    ops,
  };
}

/** Run !link on a platform and return the MOST RECENT code from the reply. */
async function issueCode(plugin, chat, msg) {
  await plugin.processMessage(msg);
  const bucket = msg.platform === 'twitch' ? chat.sent.twitch : chat.sent.youtubeSession.map(([, t]) => t);
  const lines = bucket.filter(t => /your link code is [A-Z2-9]{6}/i.test(t));
  const m = lines[lines.length - 1]?.match(/your link code is ([A-Z2-9]{6})/i);
  return m ? m[1] : null;
}

const settle = (ms = 10) => new Promise(r => setTimeout(r, ms));

// ── 1. The !link handshake ────────────────────────────────────────────────────

console.log('── #62-1: !link issues one-time codes on both platforms ──');

test('!link on Twitch replies with a code and Discord instructions', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);
  plugin._resetForTest();

  const res = await plugin.processMessage({ platform: 'twitch', userId: 't-777', username: 'LinkA', message: '!link', twitchBadges: '' });
  assert.strictEqual(res.message, null, 'command suppressed from the mirror');
  assert.ok(chat.sent.twitch.some(t => /your link code is [A-Z2-9]{6}/i.test(t)), 'code line posted');
  assert.ok(chat.sent.twitch.some(t => t.includes('/link code:')), 'instructions point at Discord');
  assert.ok(chat.sent.twitch.some(t => t.includes('@LinkA')), 'credits the requester');
});

test('!link on YouTube issues codes too (channelId identity)', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  await plugin.processMessage({ platform: 'youtube', videoId: 'vid-1', channelId: 'UC-9', username: 'LinkB', message: '!link' });
  assert.ok(chat.sent.youtubeSession.some(([, t]) => /your link code is [A-Z2-9]{6}/i.test(t)), 'code posted to that stream');
  assert.ok(plugin._codesForTest().size === 1, 'one code live');
});

test('ordinary chat is untouched; !link with extra words still works', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  const passthrough = await plugin.processMessage({ platform: 'twitch', userId: 't-1', username: 'x', message: 'i love linking things' });
  assert.notStrictEqual(passthrough.message, null, 'not hijacked');

  const res = await plugin.processMessage({ platform: 'twitch', userId: 't-1', username: 'LinkC', message: '!link please' });
  assert.strictEqual(res.message, null, 'suppressed');
  assert.ok(chat.sent.twitch.some(t => /your link code is [A-Z2-9]{6}/i.test(t)), 'still issues a code');
});

test('a linked identity is told so instead of getting a second code', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);
  const code = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-5', username: 'LinkedGuy', message: '!link' });
  assert.ok(code, 'code issued');

  const it = makeInteraction('code', { code, discordId: 'd-5', member: makeMember().member });
  await plugin.handleInteraction(it);
  assert.ok(it.replies[0].startsWith('✅'), 'claim succeeded: ' + it.replies[0]);

  await plugin.processMessage({ platform: 'twitch', userId: 't-5', username: 'LinkedGuy', message: '!link' });
  assert.ok(chat.sent.twitch.some(t => t.includes('already linked')), 'second !link is told it is linked');
  assert.strictEqual(plugin._codesForTest().size, 0, 'no extra code issued (the claimed one was consumed)');
});

// ── 2. Claiming on Discord ────────────────────────────────────────────────────

console.log('── #62-2: /link code claim, validation, XP merge ──');

test('claiming a valid code links the identity and confirms the level', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);
  const code = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-10', username: 'ClaimA', message: '!link' });

  const it = makeInteraction('code', { code, discordId: 'd-10', tag: 'claima#0001' });
  await plugin.handleInteraction(it);
  assert.ok(it.replies[0].includes('✅ Linked'), 'confirmed: ' + it.replies[0]);
  assert.ok(it.replies[0].includes('twitch: ClaimA'), 'names the linked platform identity');

  const links = plugin._linksForTest();
  assert.ok(links['d-10'], 'link stored by discord id');
  assert.ok(links['d-10'].names.includes('claima'), 'lowercased name recorded');
  assert.strictEqual(links['d-10'].canonical, 'claima', 'canonical set');
});

test('wrong or expired codes are refused politely; codes are one-time', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);
  const code = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-11', username: 'ClaimB', message: '!link' });

  const bad = makeInteraction('code', { code: 'ZZZZZZ', discordId: 'd-11' });
  await plugin.handleInteraction(bad);
  assert.ok(bad.replies[0].startsWith('❌'), 'unknown code refused');
  assert.ok(bad.replies[0].includes('!link'), 'error tells them how to get a code');

  // Expire the live code → same polite refusal.
  plugin._codesForTest().get(code).expires = Date.now() - 1;
  const late = makeInteraction('code', { code, discordId: 'd-11' });
  await plugin.handleInteraction(late);
  assert.ok(late.replies[0].includes('expired'), 'expired code refused');

  // A fresh code works exactly once.
  const c2 = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-11', username: 'ClaimB', message: '!link' });
  const first = makeInteraction('code', { code: c2, discordId: 'd-11', member: makeMember().member });
  await plugin.handleInteraction(first);
  assert.ok(first.replies[0].includes('✅'), 'first claim ok');
  const again = makeInteraction('code', { code: c2, discordId: 'd-12' });
  await plugin.handleInteraction(again);
  assert.ok(again.replies[0].startsWith('❌'), 'codes are single-use');
});

test('claiming the same identity from a second Discord account moves it', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  let code = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-12', username: 'Mover', message: '!link' });
  await plugin.handleInteraction(makeInteraction('code', { code, discordId: 'd-A', member: makeMember().member }));

  // Identity re-issued (after unlink or just re-!link? must be unlinked first) —
  // simplest: !unlink on chat then a fresh code claimed by someone else.
  await plugin.processMessage({ platform: 'twitch', userId: 't-12', username: 'Mover', message: '!unlink' });
  code = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-12', username: 'Mover', message: '!link' });
  const it = makeInteraction('code', { code, discordId: 'd-B', member: makeMember().member });
  await plugin.handleInteraction(it);
  assert.ok(it.replies[0].includes('✅'), 'moved to the new account');

  const links = plugin._linksForTest();
  assert.ok(!links['d-A'] || !links['d-A'].names.includes('mover'), 'old account no longer holds it');
  assert.ok(links['d-B'].names.includes('mover'), 'new account does');
});

// ── 3. XP unification ─────────────────────────────────────────────────────────

console.log('── #62-3: linked names share ONE XP pool ──');

test('XP merges on claim and accrues to one pool afterwards', async () => {
  const plugin = fresh();
  plugin.init({}); // registers the canonical resolver + level-up listener
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  // Twitch name has 500 XP, YouTube name has 300 — the link must show max.
  leveling.setXp('PoolGuy', 500);
  leveling.setXp('PoolGal', 300);

  const cT = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-20', username: 'PoolGuy', message: '!link' });
  const rT = makeInteraction('code', { code: cT, discordId: 'd-20', member: makeMember().member });
  await plugin.handleInteraction(rT);
  assert.ok(rT.replies[0].includes('✅'), 'twitch claim ok: ' + rT.replies[0]);
  const cY = await issueCode(plugin, chat, { platform: 'youtube', videoId: 'vid-20', channelId: 'UC-20', username: 'PoolGal', message: '!link' });
  const rY = makeInteraction('code', { code: cY, discordId: 'd-20', member: makeMember().member });
  await plugin.handleInteraction(rY);
  assert.ok(rY.replies[0].includes('✅'), 'youtube claim ok: ' + rY.replies[0]);

  assert.strictEqual(leveling.getXp('PoolGuy'), 500, 'max XP survives the merge');
  assert.strictEqual(leveling.getXp('PoolGal'), 500, 'the other linked name reads the same pool');
  assert.strictEqual(leveling.getLevel('PoolGal'), leveling.getLevel('PoolGuy'), 'one level');

  // Earning on the secondary name lands in the shared pool.
  const before = leveling.getXp('PoolGuy');
  leveling.addXp('PoolGal', 25);
  assert.strictEqual(leveling.getXp('PoolGuy'), before + 25, 'XP earned as either name is shared');
});

test('the canonical resolver is scoped: unlinked names are untouched', async () => {
  const plugin = fresh();
  leveling.setXp('SoloDude', 40);
  assert.strictEqual(leveling.getXp('SoloDude'), 40);
  assert.strictEqual(leveling.getXp('somebodyelse'), 0, 'no leakage to unknown names');
});

// ── 4. Unlinking ───────────────────────────────────────────────────────────────

console.log('── #62-4: unlink keeps XP ──');

test('!unlink removes only the sender identity; other platforms stay linked', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  const cT = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-30', username: 'BothSides', message: '!link' });
  const rT = makeInteraction('code', { code: cT, discordId: 'd-30', member: makeMember().member });
  await plugin.handleInteraction(rT);
  assert.ok(rT.replies[0].includes('✅'), 'twitch claim ok');
  const cY = await issueCode(plugin, chat, { platform: 'youtube', videoId: 'vid-30', channelId: 'UC-30', username: 'BothSidesYT', message: '!link' });
  const rY = makeInteraction('code', { code: cY, discordId: 'd-30', member: makeMember().member });
  await plugin.handleInteraction(rY);
  assert.ok(rY.replies[0].includes('✅'), 'youtube claim ok');

  leveling.setXp('BothSides', 100);

  await plugin.processMessage({ platform: 'twitch', userId: 't-30', username: 'BothSides', message: '!unlink' });
  assert.ok(chat.sent.twitch.some(t => t.includes('unlinked your twitch identity')), 'chat confirms: ' + chat.sent.twitch.join(' | '));

  const links = plugin._linksForTest();
  assert.ok(links['d-30'], 'link record survives');
  assert.ok(!links['d-30'].names.includes('bothsides'), 'twitch identity gone');
  assert.ok(links['d-30'].names.includes('bothsidesyt'), 'youtube identity stays');
  assert.strictEqual(leveling.getXp('BothSides'), 100, 'XP never deleted by unlink');
});

test('/link unlink removes the whole link; /link status reflects state', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  const code = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-31', username: 'UnlinkMe', message: '!link' });
  await plugin.handleInteraction(makeInteraction('code', { code, discordId: 'd-31', member: makeMember().member }));

  const status = makeInteraction('status', { discordId: 'd-31' });
  await plugin.handleInteraction(status);
  assert.ok(status.replies[0].includes('twitch: UnlinkMe'), 'status shows the link');

  const un = makeInteraction('unlink', { discordId: 'd-31' });
  await plugin.handleInteraction(un);
  assert.ok(un.replies[0].includes('✅ Unlinked'), 'unlink confirmed');

  const after = makeInteraction('status', { discordId: 'd-31' });
  await plugin.handleInteraction(after);
  assert.ok(after.replies[0].includes('No linked accounts'), 'status reflects the removal');

  const stranger = makeInteraction('status', { discordId: 'd-999' });
  await plugin.handleInteraction(stranger);
  assert.ok(stranger.replies[0].includes('!link'), 'unknown user is pointed at the flow');
});

// ── 5. Level roles ─────────────────────────────────────────────────────────────

console.log('── #62-5: Discord roles by level ──');

test('claiming assigns the tier role for the member\'s level', async () => {
  const plugin = fresh();
  const { client, ops } = makeFakeClient();
  plugin._setDiscordClientForTest(client);
  plugin._setRoleForTest(1, 'role-level-1');
  plugin._setRoleForTest(10, 'role-level-10');
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  const code = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-40', username: 'RoleGuy', message: '!link' });
  const hint = makeMember();
  const it = makeInteraction('code', { code, discordId: 'd-40', member: hint.member });
  await plugin.handleInteraction(it);

  assert.ok(it.replies[0].includes('level 1 role'), 'reply mentions the role: ' + it.replies[0]);
  assert.ok(hint.ops.added.includes('role-level-1'), 'the level-1 role was added');
});

test('crossing a tier on level-up swaps the role', async () => {
  const plugin = fresh();
  const { client, ops, memberFor } = makeFakeClient();
  plugin._setDiscordClientForTest(client);
  plugin._setRoleForTest(1, 'role-level-1');
  plugin._setRoleForTest(10, 'role-level-10');
  plugin.init({ discord: { client } });
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  const code = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-41', username: 'RoleClimber', message: '!link' });
  // Claim carries the guild member — same object members.fetch() returns.
  await plugin.handleInteraction(makeInteraction('code', { code, discordId: 'd-41', member: memberFor('d-41') }));

  // Level 10 needs 2025 XP (LEVEL_BASE 25, RAMP 10). Earn it through the
  // linked name — the level-up listener must fire with the canonical name.
  leveling.setXp('RoleClimber', 0);
  leveling.addXp('RoleClimber', 2100);
  await settle();

  assert.strictEqual(leveling.getLevel('RoleClimber'), 10, 'reached the tier');
  assert.ok(ops.added.some(a => a.id === 'd-41' && a.r === 'role-level-10'),
    'level-10 role added via REST fetch: ' + JSON.stringify(ops.added));
  assert.ok(ops.removed.some(a => a.id === 'd-41' && a.r === 'role-level-1'),
    'old tier role removed');
});

test('/link sync is mod-only and re-applies everyone\'s tier roles', async () => {
  const plugin = fresh();
  const { client, ops } = makeFakeClient();
  plugin._setDiscordClientForTest(client);
  plugin._setRoleForTest(10, 'role-level-10');
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  const code = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-42', username: 'SyncTarget', message: '!link' });
  await plugin.handleInteraction(makeInteraction('code', { code, discordId: 'd-42', member: makeMember().member }));
  leveling.setXp('SyncTarget', 2500);

  const denied = makeInteraction('sync', { discordId: 'd-42' });
  await plugin.handleInteraction(denied);
  assert.ok(denied.replies[0].includes('mod-only'), 'non-mod refused');

  const mod = makeInteraction('sync', { discordId: 'd-42', memberPermissions: { has: () => true } });
  await plugin.handleInteraction(mod);
  assert.ok(/sync done/.test(mod.replies[0]), 'sync ran: ' + mod.replies[0]);
  assert.ok(ops.added.some(a => a.id === 'd-42' && a.r === 'role-level-10'), 'role re-applied');
});

test('no role configured → linking still works, silently roleless', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);
  const code = await issueCode(plugin, chat, { platform: 'twitch', userId: 't-43', username: 'Roleless', message: '!link' });
  const it = makeInteraction('code', { code, discordId: 'd-43', member: makeMember().member });
  await plugin.handleInteraction(it);
  assert.ok(it.replies[0].includes('✅ Linked'), 'link fine without roles: ' + it.replies[0]);
  assert.ok(!it.replies[0].includes('role'), 'no role mentioned');
});

test('unrelated commands are left for other plugins (pipeline contract)', async () => {
  const plugin = fresh();
  const outsider = { commandName: 'xp-add', options: { getSubcommand: () => null } };
  assert.strictEqual(await plugin.handleInteraction(outsider), false, 'not claimed');
});

// ── run ───────────────────────────────────────────────────────────────────────

run();
