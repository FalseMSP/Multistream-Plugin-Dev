'use strict';

/**
 * sub-counter-discord-decoupling.test.js — connection-mapping regression:
 * "why does sub-counter fail to fetch data when discord gets disabled?"
 *
 * Root cause: the plugin's ENTIRE data lifecycle (initial YT/Twitch count
 * fetches, the 60 s reconfirm poll, the drift wobble loop) was nested inside
 * _whenReady(), which polls forever for context.discord.client. With the
 * discord plugin disabled that client never attaches → the callbacks never
 * fire → no data is ever fetched, even though the counts come from the
 * youtube/twitch context modules and have nothing to do with Discord. Only
 * the channel RENAME needs the client.
 *
 * Fixed by decoupling: the data path runs immediately in init(); renames
 * lazy-pick up the client via _whenClient() and degrade to a warn line when
 * discord is absent.
 *
 * Run: node test/sub-counter-discord-decoupling.test.js
 */

const assert = require('assert');
const path  = require('path');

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

const ROOT = path.join(__dirname, '..');
const sc   = require(path.join(ROOT, 'src/plugins/sub-counter'));

// ── Fixture: init WITHOUT any discord client — exactly the state the plugin
//    is left in when the discord plugin is disabled (context.discord exists
//    as a dependency-free façade but .client never attaches).
const NO_DISCORD_CONTEXT = {
  discord: {},                       // façade present, client never attaches
  queue:   { onMessage() {} },       // inert stub — no events
  twitch:  { async getFollowerCount() { return 1234; } },
  youtube: { async getSubscriberCount() { return 4321; } },
};

test('data fetches run with NO discord client (init starts them immediately)', async () => {
  sc._resetDriftForTest();
  sc.init(NO_DISCORD_CONTEXT);
  // The initial fetches are fire-and-forget promises — give them a tick.
  await new Promise(r => setTimeout(r, 50));
  const subs      = sc._getDisplayedForTest();
  const followers = sc._getFollowersForTest();
  assert.strictEqual(subs, 4321,
    'YT sub count fetched WITHOUT a discord client (was: never fetched)');
  assert.strictEqual(followers, 1234,
    'Twitch follower count fetched WITHOUT a discord client');
});

test('live queue events update counts without a discord client', async () => {
  sc._resetDriftForTest();
  const events = [];
  sc.init({
    ...NO_DISCORD_CONTEXT,
    queue: { onMessage(fn) { events.push(fn); } },
  });
  // Wait for the initial (discord-free) fetch to land, then fire a live
  // follow event through the captured queue listener.
  await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(sc._getFollowersForTest(), 1234, 'initial fetch landed');
  events[0]({ platform: 'twitch', type: 'follow', username: 'viewer' });
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(sc._getFollowersForTest(), 1235,
    'follow event bumped the count with discord disabled');
});

test('contextDeps declares the split: hard twitch/youtube deps, optional discord', () => {
  const deps = sc.contextDeps;
  assert.ok(Array.isArray(deps), 'contextDeps exported');
  const byId = Object.fromEntries(deps.map(d => [d.id, d]));
  assert.ok(byId.twitch && byId.twitch.optional !== true, 'twitch is a hard dep');
  assert.ok(byId.youtube && byId.youtube.optional !== true, 'youtube is a hard dep');
  assert.ok(byId.discord && byId.discord.optional === true,
    'discord is optional (renames only) — the dependency the map never showed');
});

run();
