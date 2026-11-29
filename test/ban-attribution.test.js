'use strict';

/**
 * ban-attribution.test.js — "who banned who" (patch I):
 *   • registry entries carry bannedBy ('dashboard', 'repeat-ban plugin',
 *     a YouTube moderator's display name, or the anonymous platform labels)
 *   • the direct-call + IRC-echo duplicate filter keeps the FIRST label,
 *     even for timeouts whose echo recomputes `until` milliseconds later
 *     (5 s pair window, see banned-users.markBanned)
 *   • the YouTube watcher attributes single-message deletes to the named
 *     executor; author-wide wipes have no actor → anonymous label
 *   • widget-registry stamps bannedBy into stored rows + broadcasts it
 *   • dashboard renders the chip; needle guards on every wiring point
 *
 * Run: node test/ban-attribution.test.js
 */

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
async function run() {
  for (const { name, fn } of tests) {
    let timer;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error('TEST TIMEOUT (5s)')), 5000);
    });
    try {
      await Promise.race([fn(), timeout]);
      passed++; console.log(`  ok  ${name}`);
    } catch (e) {
      failed++; console.error(`  FAIL ${name}\n      ${e.message}`);
    } finally { clearTimeout(timer); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

const BANS_FILE = path.join(__dirname, '..', 'src', 'bans.json');
const priorBans = fs.existsSync(BANS_FILE) ? fs.readFileSync(BANS_FILE, 'utf8') : null;
try { fs.unlinkSync(BANS_FILE); } catch {}

// Shrink the direct-call + echo pair window BEFORE the registry loads so the
// re-timeout test doesn't sleep five seconds.
process.env.BAN_PAIR_WINDOW_MS = '200';

const bannedUsers = require('../src/banned-users');
const banWatch    = require('../src/yt-ban-watch');

function cleanup() { for (const b of bannedUsers.listBanned()) bannedUsers.markUnbanned(b.username); }
function makeSession() { return { participantCache: new Map(), _banWatch: undefined }; }

// ── Registry: bannedBy stored, exposed, logged ──────────────────────────────

test('markBanned stores bannedBy and listBanned exposes it', () => {
  cleanup();
  bannedUsers.markBanned('captor', { platform: 'twitch', reason: 'test', bannedBy: 'dashboard' });
  const entry = bannedUsers.getBan('captor');
  assert.strictEqual(entry.bannedBy, 'dashboard');
  assert.ok(bannedUsers.listBanned().some((e) => e.username === 'captor' && e.bannedBy === 'dashboard'));
});

test('direct call + IRC echo within 5s keeps the FIRST attribution (permanent ban)', () => {
  cleanup();
  bannedUsers.markBanned('pair1', { platform: 'twitch', reason: 'x', bannedBy: 'dashboard' });
  bannedUsers.markBanned('pair1', { platform: 'twitch', reason: 'x', bannedBy: 'a Twitch moderator' });
  assert.strictEqual(bannedUsers.getBan('pair1').bannedBy, 'dashboard',
    'IRC echo must not overwrite the dashboard label');
});

test('timeout echo (recomputed until) within 5s still keeps the first attribution', () => {
  cleanup();
  // Dashboard timeout: direct call lands first…
  bannedUsers.markBanned('pair2', { platform: 'twitch', durationSec: 600, reason: 'x', bannedBy: 'dashboard' });
  // …and the IRC echo recomputes until ≈ 1s later → different until value.
  bannedUsers.markBanned('pair2', { platform: 'twitch', durationSec: 600, reason: 'x', bannedBy: 'a Twitch moderator' });
  assert.strictEqual(bannedUsers.getBan('pair2').bannedBy, 'dashboard',
    'the 5s pair window must cover timeout echoes');
});

test('a genuinely NEW ban later replaces the attribution (re-timeout)', async () => {
  cleanup();
  bannedUsers.markBanned('pair3', { platform: 'twitch', durationSec: 600, bannedBy: 'dashboard' });
  // Let the (env-shrunk) direct+echo pair window lapse, then a real second ban lands.
  await new Promise((r) => setTimeout(r, 300));
  bannedUsers.markBanned('pair3', { platform: 'twitch', durationSec: 300, bannedBy: 'a Twitch moderator' });
  assert.strictEqual(bannedUsers.getBan('pair3').bannedBy, 'a Twitch moderator',
    'a real second ban (aged past the pair window) updates the label');
  assert.strictEqual(bannedUsers.getBan('pair3').until != null, true, 'new expiry sticks');
});

// ── Watcher: executor attribution ────────────────────────────────────────────

function chat(session, id, username, channelId) {
  session.participantCache.set(username.toLowerCase(), channelId);
  banWatch.recordMessage(session, { id, username, channelId });
}

test('single deletes attribute the ban to the named executor', () => {
  cleanup();
  const session = makeSession();
  chat(session, 'e1', 'attributed', 'UC_A1');
  chat(session, 'e2', 'attributed', 'UC_A1');
  chat(session, 'e3', 'attributed', 'UC_A1');
  banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: 'e1', retracted: false, executor: 'ModKevin' }, 'vid');
  banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: 'e2', retracted: false, executor: 'ModKevin' }, 'vid');
  banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: 'e3', retracted: false, executor: 'ModSarah' }, 'vid');
  const entry = bannedUsers.getBan('attributed');
  assert.ok(entry, 'threshold crossed');
  assert.strictEqual(entry.bannedBy, 'ModSarah', 'the LAST deleting moderator names the ban');
});

test('deletes without an executor fall back to the anonymous label', () => {
  cleanup();
  const session = makeSession();
  chat(session, 'f1', 'anonpath', 'UC_A2');
  chat(session, 'f2', 'anonpath', 'UC_A2');
  chat(session, 'f3', 'anonpath', 'UC_A2');
  for (const id of ['f1', 'f2', 'f3']) {
    banWatch.handleAction(session, { type: 'removeChatItemAction', targetId: id }, 'vid');
  }
  assert.strictEqual(bannedUsers.getBan('anonpath').bannedBy, 'a YouTube moderator');
});

test('author wipe (no actor in the event) attributes anonymously', () => {
  cleanup();
  const session = makeSession();
  session.participantCache.set('wipedout', 'UC_A3');
  banWatch.handleAction(session, { type: 'markChatItemsByAuthorAsDeletedAction', channelId: 'UC_A3' }, 'vid');
  assert.strictEqual(bannedUsers.getBan('wipedout').bannedBy, 'a YouTube moderator');
});

// ── widget-registry: stamp + broadcast carry bannedBy ────────────────────────

test('widget-registry stamps bannedBy into stored rows and broadcasts it', () => {
  cleanup();
  // Spy on the dashboard SSE broadcaster BEFORE widget-registry binds it
  // (same pattern as ban-visibility.test.js).
  const dashSse = require('../src/dashboard/sse');
  const realDashBroadcast = dashSse.broadcast;
  const broadcasts = [];
  dashSse.broadcast = (payload) => { broadcasts.push(payload); };
  const widgetRegistryPath = require.resolve('../src/dashboard/widget-registry.js');
  delete require.cache[widgetRegistryPath];
  const widgetRegistry = require(widgetRegistryPath);
  try {
    // pushChatMessage writes to chat-overlay-<platform> + chat-overlay-combined.
    widgetRegistry.registerWidget('chat-overlay-youtube', { title: 't', icon: '', order: 1, render: 'function render(){}' });
    widgetRegistry.registerWidget('chat-overlay-combined', { title: 'c', icon: '', order: 2, render: 'function render(){}' });
    // Pre-ban history + a post-ban message: both must carry bannedBy after the mark.
    widgetRegistry.pushChatMessage({ platform: 'youtube', username: 'stamped', message: 'pre-ban history' });
    bannedUsers.markBanned('stamped', { platform: 'youtube', bannedBy: 'ModKevin' });
    const messages = widgetRegistry._widgetsMap().get('chat-overlay-youtube').data.messages;
    const stamped = messages.find((m) => m.username === 'stamped');
    assert.strictEqual(stamped.banned, true);
    assert.strictEqual(stamped.bannedBy, 'ModKevin');
    const evt = broadcasts.find((b) => b.type === 'ban' && b.username === 'stamped');
    assert.ok(evt, 'ban broadcast sent');
    assert.strictEqual(evt.bannedBy, 'ModKevin');
    // A later message from the banned viewer arrives already stamped.
    widgetRegistry.pushChatMessage({ platform: 'youtube', username: 'stamped', message: 'post-ban' });
    assert.strictEqual(messages.at(-1).bannedBy, 'ModKevin');
  } finally {
    dashSse.broadcast = realDashBroadcast;
    delete require.cache[widgetRegistryPath];
  }
});

// ── Needle guards on every wiring point ──────────────────────────────────────

test('needle guards: twitch, youtube, repeat-ban, dashboard page', () => {
  const tw = fs.readFileSync(path.join(__dirname, '..', 'src', 'twitch.js'), 'utf8');
  assert.ok(tw.includes("bannedBy: 'a Twitch moderator'"), 'IRC handlers label anonymously');
  assert.ok(tw.includes("{ bannedBy: 'dashboard' }"), 'dashboard handler wrapper attributes');
  assert.ok(/async function twitchBan\(platform, username, reason, opts = \{\}\)/.test(tw), 'twitchBan takes opts');
  assert.ok(/async function twitchTimeout\(platform, username, duration, reason, opts = \{\}\)/.test(tw), 'twitchTimeout takes opts');
  assert.ok(/async function ban\(username, reason, opts = \{\}\)/.test(tw), 'plugin wrapper forwards opts');

  const yt = fs.readFileSync(path.join(__dirname, '..', 'src', 'youtube.js'), 'utf8');
  assert.ok(/async function ytBan\(_, username, opts = \{\}\)/.test(yt), 'ytBan takes opts');
  assert.ok(/async ban\(username, opts = \{\}\)/.test(yt), 'youtube plugin wrapper forwards opts');
  assert.ok(yt.includes("{ bannedBy: 'dashboard' }"), 'youtube dashboard wrapper attributes');

  const rb = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'repeat-ban', 'index.js'), 'utf8');
  assert.ok(rb.includes("bannedBy: 'repeat-ban plugin'"), 'repeat-ban labels its automatic bans');

  const dp = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'views', 'dashboard-page.js'), 'utf8');
  assert.ok(dp.includes('function appendBanMeta'), 'dashboard has the chip builder');
  assert.ok(dp.includes('.chat-banmeta'), 'dashboard has the chip CSS');
  assert.ok(dp.includes('markBannedInFeed(msg.username, msg.bannedBy)'), 'SSE listener passes bannedBy');
  assert.ok(dp.includes('appendBanMeta(row, msg.bannedBy)'), 'row builder uses the stamped bannedBy');
});

// ── Cleanup ──────────────────────────────────────────────────────────────────

cleanup();
if (priorBans !== null) fs.writeFileSync(BANS_FILE, priorBans);
else { try { fs.unlinkSync(BANS_FILE); } catch {} }

run();
