'use strict';

/**
 * ban-auto-unban.test.js — chat activity lifts stale bans:
 *   • a chat message that arrives while the registry still holds the name
 *     banned, WELL AFTER the ban landed, is proof the platform-side ban is
 *     gone (or the mark was a bad guess) → noteChat() lifts it and fires
 *     the onUnban listeners
 *   • messages still in flight when the ban lands (within the grace window)
 *     must NOT lift the ban they caused
 *   • the lift only counts on the platform that banned (registry keys are
 *     person-level cross-platform names; a same-name stranger elsewhere is
 *     not evidence); entries without a platform lift on any chat
 *   • a lapsed timeout lifts lazily via isBanned — noteChat never resurrects
 *   • BAN_AUTO_UNBAN_ON_CHAT=0 disables the whole behaviour
 *   • queue.pushMessage wires noteChat in BEFORE the pipeline and dispatch
 *     (needle guards, same style as ban-attribution.test.js)
 *
 * Run: node test/ban-auto-unban.test.js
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

// Shrink the windows BEFORE the registry loads so the tests don't sleep:
// 60 ms grace (real default is 2 min) and the 200 ms pair window.
process.env.BAN_PAIR_WINDOW_MS = '200';
process.env.BAN_AUTO_UNBAN_GRACE_MS = '60';

const bannedUsers = require('../src/banned-users');

function cleanup(bu = bannedUsers) { for (const b of bu.listBanned()) bu.markUnbanned(b.username); }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Toggle: the behaviour can be switched off entirely ───────────────────────

test('BAN_AUTO_UNBAN_ON_CHAT=0 disables the auto-unban', async () => {
  process.env.BAN_AUTO_UNBAN_ON_CHAT = '0';
  delete require.cache[require.resolve('../src/banned-users')];
  const disabled = require('../src/banned-users');
  try {
    disabled.markBanned('silenced', { platform: 'twitch', reason: 'test' });
    await sleep(120);
    assert.strictEqual(disabled.noteChat('silenced', 'twitch'), false, 'noteChat must be a no-op when disabled');
    assert.strictEqual(disabled.isBanned('silenced'), true, 'ban must survive chat while disabled');
  } finally {
    disabled.markUnbanned('silenced');
    delete process.env.BAN_AUTO_UNBAN_ON_CHAT;
    delete require.cache[require.resolve('../src/banned-users')];
  }
});

// ── Core semantics: grace window, lift, platform guard ───────────────────────

test('chat within the grace window does NOT lift the ban (messages still in flight)', () => {
  cleanup();
  bannedUsers.markBanned('graceful', { platform: 'twitch', reason: 'test' });
  // Chat reported instantly after the ban — a pre-ban message surfacing from
  // the pipeline, not evidence the platform lifted anything.
  assert.strictEqual(bannedUsers.noteChat('graceful', 'twitch'), false);
  assert.strictEqual(bannedUsers.isBanned('graceful'), true, 'a fresh ban must survive its own in-flight messages');
});

test('chat after the grace window lifts the ban and fires onUnban', async () => {
  cleanup();
  bannedUsers.markBanned('reborn', { platform: 'twitch', reason: 'test', bannedBy: 'dashboard' });
  let unbanEvent = null;
  const listener = (e) => { unbanEvent = e; };
  bannedUsers.onUnban(listener);
  try {
    await sleep(120); // > 60 ms grace
    assert.strictEqual(bannedUsers.noteChat('Reborn', 'twitch'), true, 'display-cased chat lifts the ban');
    assert.strictEqual(bannedUsers.isBanned('reborn'), false, 'ban must be gone after the lift');
    assert.strictEqual(unbanEvent?.username, 'reborn', 'onUnban listeners must fire');
    assert.strictEqual(bannedUsers.noteChat('reborn', 'twitch'), false, 'further chat is a no-op once unbanned');
  } finally {
    bannedUsers.offUnban(listener);
  }
});

test('chat on the OTHER platform does not lift the ban; matching platform does', async () => {
  cleanup();
  bannedUsers.markBanned('crosseyed', { platform: 'twitch', reason: 'test' });
  await sleep(120);
  assert.strictEqual(bannedUsers.noteChat('crosseyed', 'youtube'), false, 'same-name stranger elsewhere is not evidence');
  assert.strictEqual(bannedUsers.isBanned('crosseyed'), true);
  assert.strictEqual(bannedUsers.noteChat('crosseyed', 'twitch'), true, 'chat on the banned platform lifts');
});

test('an entry stored without a platform lifts on chat from any platform', async () => {
  cleanup();
  bannedUsers.markBanned('anywhere', { reason: 'test' });
  await sleep(120);
  assert.strictEqual(bannedUsers.noteChat('anywhere', 'youtube'), true);
});

test('noteChat on an unbanned name is a no-op', () => {
  cleanup();
  assert.strictEqual(bannedUsers.noteChat('nobody-here', 'twitch'), false);
});

test('a lapsed timeout lifts lazily — noteChat never resurrects it', async () => {
  cleanup();
  bannedUsers.markBanned('expired', { platform: 'twitch', durationSec: 1, reason: 'test' });
  await sleep(1100); // let the 1 s timeout lapse
  assert.strictEqual(bannedUsers.noteChat('expired', 'twitch'), false, 'nothing left to lift');
  assert.strictEqual(bannedUsers.getBan('expired'), null, 'expired entries read as absent');
});

// ── Wiring: queue.pushMessage reports every chat BEFORE pipeline/dispatch ────

test('queue.pushMessage wires noteChat in before the pipeline and dispatch', () => {
  const q = fs.readFileSync(path.join(__dirname, '..', 'src', 'queue.js'), 'utf8');
  const iRequire  = q.indexOf("require('./banned-users')");
  const iHook     = q.indexOf('bannedUsers.noteChat(msg.username, msg.platform)');
  const iPipeline = q.indexOf('_getPipeline()(msg)');
  const iDispatch = q.indexOf('_dispatch(_messageHandlers');
  assert.ok(iRequire !== -1, 'queue requires the registry');
  assert.ok(iHook !== -1, 'pushMessage reports chat activity');
  assert.ok(iPipeline !== -1 && iDispatch !== -1, 'pipeline + dispatch anchors found');
  assert.ok(iHook > iRequire, 'hook runs after the require');
  assert.ok(iHook < iPipeline, 'hook runs BEFORE the plugin pipeline');
  assert.ok(iHook < iDispatch, 'hook runs BEFORE consumer dispatch');
});

test('registry exposes noteChat with its env knobs documented', () => {
  const bu = fs.readFileSync(path.join(__dirname, '..', 'src', 'banned-users.js'), 'utf8');
  assert.ok(bu.includes('function noteChat('), 'noteChat exists');
  assert.ok(bu.includes('BAN_AUTO_UNBAN_ON_CHAT'), 'toggle env knob present');
  assert.ok(bu.includes('BAN_AUTO_UNBAN_GRACE_MS'), 'grace window env knob present');
  const exports = bu.slice(bu.indexOf('module.exports'));
  assert.ok(/noteChat/.test(exports), 'noteChat is exported');
});

// ── Cleanup ──────────────────────────────────────────────────────────────────

cleanup();
if (priorBans !== null) fs.writeFileSync(BANS_FILE, priorBans);
else { try { fs.unlinkSync(BANS_FILE); } catch {} }

run();
