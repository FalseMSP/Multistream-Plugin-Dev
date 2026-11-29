'use strict';

/**
 * ban-visibility.test.js — banned viewers:
 *   • dashboard chat: history STAYS, crossed out + grayed out
 *     (widget-registry stamps entries `banned` + broadcasts {type:'ban'};
 *     the client adds .chat-msg--banned / restyles live rows)
 *   • OBS overlay: fully removed — purgeBanned() wipes every feed's state,
 *     {type:'purge'} drops rendered rows, and future messages are dropped
 *     at the door in zchat-overlay's queue.onMessage
 *   • timeouts expire (TTL) so a lapsed timeout un-suppresses the viewer
 *   • everything hangs off the single source of truth src/banned-users.js,
 *     whose choke points (Twitch IRC events + ytBan/ytTimeout) cover the
 *     dashboard modal, Discord /ban, repeat-ban, and external Twitch mods
 *
 * Run: node test/ban-visibility.test.js
 */

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');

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

// Start from a clean slate; restore any pre-existing state at the end.
const priorBans = fs.existsSync(BANS_FILE) ? fs.readFileSync(BANS_FILE, 'utf8') : null;
try { fs.unlinkSync(BANS_FILE); } catch {}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── banned-users registry (single source of truth) ──');
// ═════════════════════════════════════════════════════════════════════════════

const bannedUsers = require('../src/banned-users');

test('permanent ban: isBanned true, entry carries platform + reason', () => {
  bannedUsers.markBanned('troublemaker', { platform: 'twitch', reason: 'spam' });
  assert.strictEqual(bannedUsers.isBanned('troublemaker'), true);
  assert.strictEqual(bannedUsers.isBanned('TROUBLEMAKER'), true, 'case-insensitive');
  const b = bannedUsers.getBan('troublemaker');
  assert.strictEqual(b.platform, 'twitch');
  assert.strictEqual(b.reason, 'spam');
  assert.strictEqual(b.until, null, 'permanent bans carry no TTL');
});

test('timeout bans carry a TTL and expire back to not-banned', async () => {
  bannedUsers.markBanned('shortfuse', { platform: 'twitch', durationSec: 0.4 });
  assert.strictEqual(bannedUsers.isBanned('shortfuse'), true);
  await new Promise((r) => setTimeout(r, 500));
  assert.strictEqual(bannedUsers.isBanned('shortfuse'), false,
    'a lapsed timeout must un-suppress the viewer (they can chat again)');
});

test('duplicate report (direct call + IRC echo) fires listeners only once', () => {
  let fired = 0;
  const fn = () => { fired++; };
  bannedUsers.onBan(fn);
  bannedUsers.markBanned('dupe', { platform: 'twitch', reason: 'x' });
  bannedUsers.markBanned('dupe', { platform: 'twitch', reason: 'x' }); // echo
  bannedUsers.offBan(fn);
  assert.strictEqual(fired, 1, 'same platform + same expiry must dedupe');
});

test('a second ban from another platform still fires (cross-platform report)', () => {
  let fired = 0;
  const fn = () => { fired++; };
  bannedUsers.onBan(fn);
  bannedUsers.markBanned('dupe', { platform: 'youtube' });
  bannedUsers.offBan(fn);
  assert.strictEqual(fired, 1);
  assert.strictEqual(bannedUsers.isBanned('dupe'), true);
});

test('markUnbanned lifts the ban and fires onUnban', () => {
  let unbanned = null;
  const fn = (e) => { unbanned = e.username; };
  bannedUsers.onUnban(fn);
  const did = bannedUsers.markUnbanned('troublemaker');
  bannedUsers.offUnban(fn);
  assert.strictEqual(did, true);
  assert.strictEqual(unbanned, 'troublemaker');
  assert.strictEqual(bannedUsers.isBanned('troublemaker'), false);
  assert.strictEqual(bannedUsers.markUnbanned('never-banned'), false);
});

test('state persists to src/bans.json and survives a module reload', () => {
  bannedUsers.markBanned('survivor', { platform: 'youtube' });
  assert.ok(fs.existsSync(BANS_FILE), 'bans.json must be written');
  delete require.cache[require.resolve('../src/banned-users')];
  const reloaded = require('../src/banned-users');
  assert.strictEqual(reloaded.isBanned('survivor'), true, 'ban survives restart');
  assert.strictEqual(reloaded.getBan('survivor').platform, 'youtube');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── dashboard: stamp + broadcast, history stays ──');
// ═════════════════════════════════════════════════════════════════════════════

// Spy on the dashboard SSE broadcaster BEFORE widget-registry binds its
// destructured import (same pattern as the gacha integration tests).
const dashSse = require('../src/dashboard/sse');
const dashBroadcasts = [];
const realDashBroadcast = dashSse.broadcast;
dashSse.broadcast = (payload) => { dashBroadcasts.push(payload); realDashBroadcast(payload); };

const widgetRegistryPath = require.resolve('../src/dashboard/widget-registry.js');
delete require.cache[widgetRegistryPath];
const widgetRegistry = require(widgetRegistryPath);

function dashWidget(id) { return widgetRegistry._widgetsMap().get(id); }

test('new messages from banned viewers arrive stamped banned: true', () => {
  widgetRegistry.registerWidget('chat-overlay-twitch', { title: 't', icon: '', order: 1, render: 'function render(){}' });
  bannedUsers.markBanned('dashbanned', { platform: 'twitch' });
  widgetRegistry.pushChatMessage({ platform: 'twitch', username: 'dashbanned', message: 'race window msg' });
  const snapshot = dashWidget('chat-overlay-twitch');
  const entry = snapshot.data.messages.at(-1);
  assert.strictEqual(entry.banned, true, 'post-ban messages must render struck');
  widgetRegistry.pushChatMessage({ platform: 'twitch', username: 'innocent', message: 'hi' });
  assert.strictEqual(snapshot.data.messages.at(-1).banned, false);
});

test('a ban broadcasts {type: "ban"} and stamps stored history entries', () => {
  widgetRegistry.pushChatMessage({ platform: 'twitch', username: 'oldmsg', message: 'pre-ban history' });
  dashBroadcasts.length = 0;
  bannedUsers.markBanned('oldmsg', { platform: 'twitch', reason: 'history test' });
  const ev = dashBroadcasts.find((p) => p.type === 'ban');
  assert.ok(ev, 'ban event must be broadcast to dashboard SSE clients');
  assert.strictEqual(ev.username, 'oldmsg');
  assert.strictEqual(ev.platform, 'twitch');
  assert.ok(typeof ev.until === 'number' || ev.until === null);
  const stamped = dashWidget('chat-overlay-twitch').data.messages.find((m) => m.username === 'oldmsg');
  assert.strictEqual(stamped.banned, true, 'stored history must bootstrap struck after a reload');
  // Combined widget (if present) gets the same treatment.
  const combined = dashWidget('chat-overlay-combined');
  if (combined) {
    const c = (combined.data.messages ?? []).find((m) => m.username === 'oldmsg');
    if (c) assert.strictEqual(c.banned, true);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── OBS overlay: fully removed ──');
// ═════════════════════════════════════════════════════════════════════════════

// Spy on overlay-server BEFORE zchat-overlay binds its destructured imports.
const overlayServer = require('../src/overlay-server');
const sectionUpdates = [];   // (id, data) captures
const overlayEvents = [];    // broadcastEvent captures
const realUpdateSection = overlayServer.updateSection;
const realBroadcastEvent = overlayServer.broadcastEvent;
overlayServer.updateSection = (id, data) => { sectionUpdates.push({ id, data }); realUpdateSection(id, data); };
overlayServer.broadcastEvent = (payload) => { overlayEvents.push(payload); realBroadcastEvent(payload); };

const zchatPath = require.resolve('../src/plugins/zchat-overlay/index.js');
delete require.cache[zchatPath];
const zchat = require(zchatPath);

// Stub queue: capture the handler zchat registers, then drive it manually.
let overlayOnMessage = null;
zchat.init({ queue: { onMessage: (fn) => { overlayOnMessage = fn; } } });
assert.strictEqual(typeof overlayOnMessage, 'function', 'zchat-overlay must register a queue.onMessage handler');

function feedOverlay(msg) { overlayOnMessage(msg); }

function overlayState(platform) {
  const s = overlayServer._getSectionData?.(`chat-overlay-${platform}`);
  if (s) return s.messages;
  // Fallback: the section update captured by our spy is the source of truth.
  const last = [...sectionUpdates].reverse().find((u) => u.id === `chat-overlay-${platform}`);
  return last?.data?.messages ?? [];
}

test('pre-ban messages flow into the overlay feeds', () => {
  feedOverlay({ platform: 'twitch', username: 'overlaybanned', message: 'hello overlay' });
  feedOverlay({ platform: 'youtube', username: 'overlaybanned', message: 'hello youtube' });
  feedOverlay({ platform: 'twitch', username: 'bystander', message: 'normal msg' });
  const twitchMsgs = overlayState('twitch');
  assert.ok(twitchMsgs.some((m) => m.username === 'overlaybanned'), 'pre-ban twitch message stored');
  assert.ok(twitchMsgs.some((m) => m.username === 'bystander'));
});

test('a ban purges the viewer from EVERY feed and broadcasts {type: "purge"}', () => {
  sectionUpdates.length = 0;
  overlayEvents.length = 0;
  bannedUsers.markBanned('overlaybanned', { platform: 'youtube' });

  const ev = overlayEvents.find((p) => p.type === 'purge');
  assert.ok(ev, 'purge event must go to all overlay pages');
  assert.strictEqual(ev.username, 'overlaybanned');

  for (const feed of ['twitch', 'youtube', 'combined']) {
    const msgs = overlayState(feed);
    assert.ok(!msgs.some((m) => String(m.username).toLowerCase() === 'overlaybanned'),
      `${feed} feed must contain zero messages from the banned viewer`);
  }
  assert.ok(overlayState('twitch').some((m) => m.username === 'bystander'),
    'other viewers are untouched');
});

test('future messages from a banned viewer are dropped at the door', () => {
  feedOverlay({ platform: 'twitch', username: 'overlaybanned', message: 'let me back in??' });
  assert.ok(!overlayState('twitch').some((m) => m.message === 'let me back in??'),
    'post-ban messages must never reach the overlay');
});

test('after unban (or TTL lapse) the viewer flows normally again', () => {
  bannedUsers.markUnbanned('overlaybanned');
  feedOverlay({ platform: 'twitch', username: 'overlaybanned', message: 'parole msg' });
  assert.ok(overlayState('twitch').some((m) => m.message === 'parole msg'),
    'unbanned viewer messages reach the overlay again');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── page templates compile + carry the purge/strike logic ──');
// ═════════════════════════════════════════════════════════════════════════════

test('OBS overlay page compiles and handles the purge event', () => {
  for (const mode of ['youtube', 'twitch', 'combined']) {
    const html = zchat.buildPage(mode);
    assert.ok(html.includes("row.dataset.username"), `${mode}: rows must carry the username for purging`);
    assert.ok(html.includes('purgeUsername'), `${mode}: purge handler missing`);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    for (const s of scripts) new vm.Script(s, { filename: `overlay-${mode}.js` });
  }
});

test('dashboard page compiles with the banned-row styling + live restyle', () => {
  const { buildDashboardPage } = require('../src/dashboard/views/dashboard-page');
  const html = buildDashboardPage({ widgets: [], commands: [], initialData: {} });
  assert.ok(html.includes('.chat-msg--banned'), 'banned row CSS missing');
  assert.ok(html.includes('markBannedInFeed'), 'live restyle helper missing');
  assert.ok(html.includes("msg.type === 'ban'"), 'SSE ban branch missing');
  assert.ok(html.includes('line-through'), 'strikethrough missing');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  for (const s of scripts) new vm.Script(s, { filename: 'dashboard.js' });
});

test('platform choke points mark the registry (needle guard)', () => {
  const twitchSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'twitch.js'), 'utf8');
  assert.ok(/client\.on\('ban'[\s\S]*?markBanned\(/.test(twitchSrc), "twitch.js 'ban' event must mark");
  assert.ok(/client\.on\('timeout'[\s\S]*?markBanned\(/.test(twitchSrc), "twitch.js 'timeout' event must mark");
  assert.ok(/async function twitchBan[\s\S]*?markBanned\(/.test(twitchSrc), 'twitchBan must mark directly');
  const ytSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'youtube.js'), 'utf8');
  assert.ok(/async function ytBan[\s\S]*?markBanned\(/.test(ytSrc), 'ytBan must mark');
  assert.ok(/async function ytTimeout[\s\S]*?markBanned\(/.test(ytSrc), 'ytTimeout must mark');
  const regSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'widget-registry.js'), 'utf8');
  assert.ok(regSrc.includes("type: 'ban'"), 'widget-registry must broadcast the ban event');
  assert.ok(regSrc.includes('bannedUsers.onBan'), 'widget-registry must subscribe to bans');
});

// ═════════════════════════════════════════════════════════════════════════════
// Cleanup — leave no test bans behind.
// ═════════════════════════════════════════════════════════════════════════════

for (const b of bannedUsers.listBanned()) bannedUsers.markUnbanned(b.username);
if (priorBans !== null) fs.writeFileSync(BANS_FILE, priorBans);
else { try { fs.unlinkSync(BANS_FILE); } catch {}

}

run();
