'use strict';

/**
 * issues-62.test.js — account linking + level roles (issue #62).
 *
 * "some method to link twitch / yt / discord … then make it so people get
 * roles based on their level in discord."
 *
 * Covers the full handshake, private-issue → chat-claim: /link start
 * replies EPHEMERALLY in Discord with a one-time code (one live code per
 * account), !link <code> claims it from Twitch or YouTube chat and links
 * that chat identity to the issuing Discord account, linked identities
 * share ONE XP pool inside leveling (canonical resolver + max-merge),
 * !unlink and /link unlink manage the links without deleting XP, and
 * level tiers get their Discord roles on claim, on level-up, and via the
 * mod-only /link sync — all against a fake discord client, no gateway,
 * no REST.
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

/** Synthetic /link interaction; records deferReply options (ephemerality). */
function makeInteraction(sub, opts = {}) {
  const replies = [];
  const it = {
    commandName: 'link',
    user: { id: opts.discordId ?? 'd-111', tag: opts.tag ?? 'tester#0001' },
    member: opts.member ?? null,
    memberPermissions: opts.memberPermissions ?? null,
    options: {
      getSubcommand: () => sub,
      getString: () => null,
    },
    deferReply: async (d) => { it.deferred = d; },
    editReply: async (t) => { replies.push(String(t)); return t; },
    replies,
  };
  return it;
}

/** Run /link start as a Discord member → { code, interaction }. */
async function startLink(plugin, opts = {}) {
  const it = makeInteraction('start', opts);
  await plugin.handleInteraction(it);
  const m = (it.replies[0] ?? '').match(/Your link code: \*\*([A-Z2-9]{6})\*\*/);
  return { code: m ? m[1] : null, it };
}

/** Claim a code from Twitch chat. */
const claimTwitch = (plugin, userId, username, code) =>
  plugin.processMessage({ platform: 'twitch', userId, username, message: `!link ${code}` });

/** Claim a code from YouTube chat. */
const claimYouTube = (plugin, channelId, username, code, videoId = 'vid-1') =>
  plugin.processMessage({ platform: 'youtube', videoId, channelId, username, message: `!link ${code}` });

/**
 * Fake discord.js client. Members PERSIST per id (like the real guild):
 * the member members.fetch() returns at claim time is the same object a
 * later level-up fetch returns, so a role added at claim is seen (and
 * kept — roles are cumulative) by the later sync.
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

const settle = (ms = 10) => new Promise(r => setTimeout(r, ms));

// ── 1. /link start — the private issue ────────────────────────────────────────

console.log('── #62-1: /link start issues ephemeral one-time codes ──');

test('/link start replies EPHEMERALLY with a one-time code and chat instructions', async () => {
  const plugin = fresh();
  const { code, it } = await startLink(plugin, { discordId: 'd-1', tag: 'issuer#0001' });
  assert.ok(code, 'a 6-character code is in the reply');
  assert.ok(it.deferred?.ephemeral === true, 'the reply is ephemeral — only the member sees it');
  assert.ok(it.replies[0].includes(`!link ${code}`), 'instructions name the chat command with the code');
  assert.ok(/10 minutes/.test(it.replies[0]), 'expiry is stated');
  assert.ok(/only you can see this/i.test(it.replies[0]), 'privacy is stated');
  assert.strictEqual(plugin._codesForTest().size, 1, 'one live code');
});

test('re-running /link start replaces the member\'s previous code', async () => {
  const plugin = fresh();
  const first  = await startLink(plugin, { discordId: 'd-2' });
  const second = await startLink(plugin, { discordId: 'd-2' });
  assert.ok(first.code && second.code && first.code !== second.code, 'a fresh code each time');
  assert.strictEqual(plugin._codesForTest().size, 1, 'the old code is invalidated — one live per account');
  assert.ok(!plugin._codesForTest().has(first.code), 'first code dead');
  assert.ok(plugin._codesForTest().has(second.code), 'second code live');
});

test('two different members can hold codes at the same time', async () => {
  const plugin = fresh();
  await startLink(plugin, { discordId: 'd-3a' });
  await startLink(plugin, { discordId: 'd-3b' });
  assert.strictEqual(plugin._codesForTest().size, 2, 'one code per account, both live');
});

// ── 2. !link <code> — the chat claim ─────────────────────────────────────────

console.log('── #62-2: !link <code> claim, validation, XP merge ──');

test('claiming on Twitch links the identity and confirms the Discord account', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);
  const { code } = await startLink(plugin, { discordId: 'd-10', tag: 'claima#0001' });

  const res = await claimTwitch(plugin, 't-10', 'ClaimA', code);
  assert.strictEqual(res.message, null, 'command suppressed from the mirror');
  assert.ok(chat.sent.twitch.some(t => t.includes('linked to claima#0001')), 'chat confirms the Discord account: ' + chat.sent.twitch.join(' | '));
  assert.ok(chat.sent.twitch.some(t => t.includes('@ClaimA')), 'credits the chatter');

  const links = plugin._linksForTest();
  assert.ok(links['d-10'], 'link stored by discord id');
  assert.ok(links['d-10'].names.includes('claima'), 'lowercased name recorded');
  assert.strictEqual(links['d-10'].canonical, 'claima', 'canonical set');
  assert.strictEqual(plugin._codesForTest().size, 0, 'the code was consumed (one-time)');
});

test('claiming on YouTube links the channelId identity too', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);
  const { code } = await startLink(plugin, { discordId: 'd-10b', tag: 'claimb#0002' });

  await claimYouTube(plugin, 'UC-9', 'LinkB', code, 'vid-1');
  assert.ok(chat.sent.youtubeSession.some(([, t]) => t.includes('linked to claimb#0002')), 'posted to that stream');
  assert.ok(plugin._linksForTest()['d-10b'].names.includes('linkb'), 'linked');
});

test('!link without a code points at /link start instead of issuing anything', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  const res = await plugin.processMessage({ platform: 'twitch', userId: 't-1', username: 'NoCode', message: '!link' });
  assert.strictEqual(res.message, null, 'suppressed');
  assert.ok(chat.sent.twitch.some(t => t.includes('/link start')), 'points at Discord: ' + chat.sent.twitch.join(' | '));
  assert.strictEqual(plugin._codesForTest().size, 0, 'no code exists yet — codes only come from Discord');

  const words = await plugin.processMessage({ platform: 'twitch', userId: 't-1', username: 'NoCode', message: '!link please' });
  assert.strictEqual(words.message, null, 'also suppressed');
  assert.ok(chat.sent.twitch.some(t => t.includes('/link start')), 'extra words get the same guidance');
});

test('wrong or expired codes are refused politely; codes are one-time', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);
  const { code } = await startLink(plugin, { discordId: 'd-11' });

  await claimTwitch(plugin, 't-11', 'ClaimB', 'ZZZZZZ');
  assert.ok(chat.sent.twitch.some(t => /unknown or expired code/i.test(t)), 'unknown code refused');
  assert.ok(chat.sent.twitch.some(t => t.includes('/link start')), 'error tells them how to get a code');

  // Expire the live code → same polite refusal.
  plugin._codesForTest().get(code).expires = Date.now() - 1;
  await claimTwitch(plugin, 't-11', 'ClaimB', code);
  assert.ok(chat.sent.twitch.filter(t => /unknown or expired code/i.test(t)).length >= 2, 'expired code refused the same way');
  assert.ok(!plugin._linksForTest()['d-11'], 'nothing linked');

  // A fresh code works exactly once.
  const second = await startLink(plugin, { discordId: 'd-11' });
  await claimTwitch(plugin, 't-11', 'ClaimB', second.code);
  assert.ok(plugin._linksForTest()['d-11'], 'first claim ok');
  await claimTwitch(plugin, 't-99', 'OtherGuy', second.code);
  assert.ok(chat.sent.twitch.some(t => /unknown or expired code/i.test(t) && t.includes('@OtherGuy')), 'codes are single-use');
  assert.ok(!plugin._linksForTest()['d-11']?.names.includes('otherguy'), 'second chatter did not link');
});

test('an identity already linked to the same account is told so WITHOUT burning the code', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);
  const first = await startLink(plugin, { discordId: 'd-12', tag: 'twice#0003' });
  await claimTwitch(plugin, 't-12', 'LinkedGuy', first.code);
  assert.ok(plugin._linksForTest()['d-12'], 'first claim ok');

  // Same member, same Twitch identity, a SECOND code → polite refusal,
  // code stays live so they can still link their YouTube with it.
  const second = await startLink(plugin, { discordId: 'd-12', tag: 'twice#0003' });
  await claimTwitch(plugin, 't-12', 'LinkedGuy', second.code);
  assert.ok(chat.sent.twitch.some(t => t.includes('already linked')), 'told it is linked');
  assert.ok(plugin._codesForTest().has(second.code), 'the code is NOT consumed');

  await claimYouTube(plugin, 'UC-12', 'LinkedGuyYT', second.code);
  const links = plugin._linksForTest()['d-12'];
  assert.ok(links && links.names.includes('linkedguyyt'), 'the same code then linked their YouTube');
  assert.ok(links.names.includes('linkedguy'), 'twitch identity still linked');
});

test('claiming the same identity from a second Discord account moves it', async () => {
  const plugin = fresh();
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  const a = await startLink(plugin, { discordId: 'd-A' });
  await claimTwitch(plugin, 't-13', 'Mover', a.code);

  const b = await startLink(plugin, { discordId: 'd-B' });
  await claimTwitch(plugin, 't-13', 'Mover', b.code);
  assert.ok(chat.sent.twitch.some(t => t.includes('linked to tester#0001')), 'claimed by the second account');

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

  const cT = await startLink(plugin, { discordId: 'd-20', tag: 'pool#0004' });
  await claimTwitch(plugin, 't-20', 'PoolGuy', cT.code);
  assert.ok(chat.sent.twitch.some(t => t.includes('level 5')), 'twitch claim reports the shared level: ' + chat.sent.twitch.join(' | '));

  // Same Discord account, second platform: a fresh /link start code.
  const cY = await startLink(plugin, { discordId: 'd-20', tag: 'pool#0004' });
  await claimYouTube(plugin, 'UC-20', 'PoolGal', cY.code);
  assert.ok(chat.sent.youtubeSession.some(([, t]) => t.includes('linked to pool#0004')), 'youtube claim ok');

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

  const cT = await startLink(plugin, { discordId: 'd-30', tag: 'both#0005' });
  await claimTwitch(plugin, 't-30', 'BothSides', cT.code);
  const cY = await startLink(plugin, { discordId: 'd-30', tag: 'both#0005' });
  await claimYouTube(plugin, 'UC-30', 'BothSidesYT', cY.code);
  assert.ok(plugin._linksForTest()['d-30'].names.length === 2, 'both identities linked');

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
  const { code } = await startLink(plugin, { discordId: 'd-31' });
  await claimTwitch(plugin, 't-31', 'UnlinkMe', code);

  const status = makeInteraction('status', { discordId: 'd-31' });
  await plugin.handleInteraction(status);
  assert.ok(status.replies[0].includes('twitch: UnlinkMe'), 'status shows the link');

  const un = makeInteraction('unlink', { discordId: 'd-31' });
  await plugin.handleInteraction(un);
  assert.ok(un.replies[0].includes('✅ Unlinked'), 'unlink confirmed');

  const after = makeInteraction('status', { discordId: 'd-31' });
  await plugin.handleInteraction(after);
  assert.ok(after.replies[0].includes('No linked accounts'), 'status reflects the removal');
  assert.ok(after.replies[0].includes('/link start'), 'unknown user is pointed at the flow');

  const stranger = makeInteraction('status', { discordId: 'd-999' });
  await plugin.handleInteraction(stranger);
  assert.ok(stranger.replies[0].includes('/link start'), 'stranger is pointed at the flow');
});

// ── 5. Level roles ─────────────────────────────────────────────────────────────

console.log('── #62-5: Discord roles by level ──');

test('claiming assigns EVERY tier role the member has reached (cumulative)', async () => {
  const plugin = fresh();
  const { client, ops } = makeFakeClient();
  plugin._setDiscordClientForTest(client);
  plugin._setRoleForTest(1, 'role-level-1');
  plugin._setRoleForTest(10, 'role-level-10');
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  // Level-1 viewer → just the first rung of the ladder.
  const first = await startLink(plugin, { discordId: 'd-40', tag: 'roleguy#0006' });
  await claimTwitch(plugin, 't-40', 'RoleGuy', first.code);
  assert.ok(ops.fetched.includes('d-40'), 'the member was fetched for the role');
  assert.ok(ops.added.some(a => a.id === 'd-40' && a.r === 'role-level-1'), 'the level-1 role was added');
  assert.ok(!ops.added.some(a => a.id === 'd-40' && a.r === 'role-level-10'), 'level-10 role not yet');
  assert.ok(chat.sent.twitch.some(t => t.includes('Level roles applied in Discord')), 'chat mentions the roles: ' + chat.sent.twitch.join(' | '));

  // A level-10 viewer claims → BOTH rungs of the ladder at once.
  leveling.setXp('RoleTen', 2100); // level 10 (LEVEL_BASE 25, RAMP 10)
  const second = await startLink(plugin, { discordId: 'd-44', tag: 'roleten#0007' });
  await claimTwitch(plugin, 't-44', 'RoleTen', second.code);
  assert.ok(ops.added.some(a => a.id === 'd-44' && a.r === 'role-level-1'), 'level-1 role added');
  assert.ok(ops.added.some(a => a.id === 'd-44' && a.r === 'role-level-10'), 'level-10 role added too');
  assert.ok(!ops.removed.some(a => a.id === 'd-44'), 'nothing removed — roles only accumulate');
});

test('crossing a tier on level-up adds the next role and KEEPS earlier ones', async () => {
  const plugin = fresh();
  const { client, ops, memberFor } = makeFakeClient();
  plugin._setDiscordClientForTest(client);
  plugin._setRoleForTest(1, 'role-level-1');
  plugin._setRoleForTest(10, 'role-level-10');
  plugin.init({ discord: { client } });
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  const { code } = await startLink(plugin, { discordId: 'd-41' });
  await claimTwitch(plugin, 't-41', 'RoleClimber', code);
  assert.ok(ops.added.some(a => a.id === 'd-41' && a.r === 'role-level-1'), 'first rung held at claim');

  // Level 10 needs 2025 XP (LEVEL_BASE 25, RAMP 10). Earn it through the
  // linked name — the level-up listener must fire with the canonical name.
  leveling.setXp('RoleClimber', 0);
  leveling.addXp('RoleClimber', 2100);
  await settle();

  assert.strictEqual(leveling.getLevel('RoleClimber'), 10, 'reached the tier');
  assert.ok(ops.added.some(a => a.id === 'd-41' && a.r === 'role-level-10'),
    'level-10 role added via REST fetch: ' + JSON.stringify(ops.added));
  assert.ok(!ops.removed.some(a => a.id === 'd-41'),
    'the level-1 role is KEPT — tier roles are cumulative: ' + JSON.stringify(ops.removed));
});

test('/link sync is mod-only and re-applies everyone\'s tier roles', async () => {
  const plugin = fresh();
  const { client, ops } = makeFakeClient();
  plugin._setDiscordClientForTest(client);
  plugin._setRoleForTest(10, 'role-level-10');
  const chat = makeChatReply();
  plugin._setChatReplyForTest(chat.chatReply);

  const { code } = await startLink(plugin, { discordId: 'd-42' });
  await claimTwitch(plugin, 't-42', 'SyncTarget', code);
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
  const { code } = await startLink(plugin, { discordId: 'd-43' });
  await claimTwitch(plugin, 't-43', 'Roleless', code);
  assert.ok(chat.sent.twitch.some(t => t.includes('linked to tester#0001')), 'link fine without roles: ' + chat.sent.twitch.join(' | '));
  assert.ok(!chat.sent.twitch.some(t => t.includes('role')), 'no role mentioned');
});

test('unrelated commands are left for other plugins (pipeline contract)', async () => {
  const plugin = fresh();
  const outsider = { commandName: 'xp-add', options: { getSubcommand: () => null } };
  assert.strictEqual(await plugin.handleInteraction(outsider), false, 'not claimed');
});

// ── run ───────────────────────────────────────────────────────────────────────

run();
