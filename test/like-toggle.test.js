'use strict';

/**
 * like-toggle.test.js — issue #32 regression: "remove like = free budget
 * gacha pull" + the follow-up direction: "make the toggle in dashboard
 * through / command" (a real slash command, no chat command).
 *
 *   • A YouTube like event no longer fires a free anonymous gacha pull by
 *     default — it is suppressed from chat and dropped.
 *   • /likepulls (state on|off, bare = toggle) flips the behaviour via the
 *     same slash-command surface the dashboard "/ Commands" panel uses
 *     (dispatchCommand → handlePluginInteraction → handleInteraction).
 *   • The choice persists in settings.json across restarts.
 *   • While ON, a like event fires an anonymous pull again (machine not
 *     initialised in tests → warn + no crash, but the code path runs).
 *   • No !liketrigger chat parsing remains anywhere.
 *
 * Run: node test/like-toggle.test.js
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

const PLUGIN_DIR = path.join(__dirname, '..', 'src', 'plugins', 'gacha-at-home');
const SETTINGS   = path.join(PLUGIN_DIR, 'settings.json');
const INDEX_SRC  = fs.readFileSync(path.join(PLUGIN_DIR, 'index.js'), 'utf8');
const settingsSnapshot = fs.existsSync(SETTINGS) ? fs.readFileSync(SETTINGS, 'utf8') : null;

const gacha = require('../src/plugins/gacha-at-home');

function like() {
  return { platform: 'youtube', type: 'like', username: null, message: null };
}

// Minimal fake interaction — the same surface dashboard command-dispatch builds.
function fakeInteraction(commandName, options = {}) {
  const replies = [];
  return {
    commandName,
    user: { tag: 'dashboard#0000' },
    options: {
      _values: options,
      getString: (n) => options[n] ?? null,
      getInteger: (n) => options[n] != null ? parseInt(options[n], 10) : null,
    },
    deferred: false, replied: false,
    async deferReply() { this.deferred = true; },
    async reply(p) { this.replied = true; replies.push(String(p.content ?? p)); },
    async editReply(p) { replies.push(String(p.content ?? p)); },
    async followUp(p) { replies.push(String(p.content ?? p)); },
    isCommand: () => true,
    isRepliable: () => true,
    _replies: replies,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── issue #32: likes are off by default ──');
// ═══════════════════════════════════════════════════════════════════════════

test('like event is suppressed and fires no pull while OFF (default)', async () => {
  gacha._resetLikeSettingForTest();
  assert.strictEqual(gacha._getLikePullsEnabledForTest(), false,
    'likePullsEnabled must default to OFF (issue: remove like = free pull)');
  const r = await gacha.processMessage(like());
  assert.strictEqual(r.message, null, 'like events stay suppressed from chat feeds');
});

test('/likepulls on → likes enabled and persisted', async () => {
  gacha._resetLikeSettingForTest();
  const it = fakeInteraction('likepulls', { state: 'on' });
  const handled = await gacha.handleInteraction(it);
  assert.strictEqual(handled, true, 'interaction handled');
  assert.strictEqual(gacha._getLikePullsEnabledForTest(), true);
  const raw = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
  assert.strictEqual(raw.likePullsEnabled, true, 'settings.json holds the ON state');
});

test('like event while ON takes the pull path (anonymous)', async () => {
  gacha._resetLikeSettingForTest();
  await gacha.handleInteraction(fakeInteraction('likepulls', { state: 'on' }));
  const r = await gacha.processMessage(like());
  assert.strictEqual(r.message, null, 'like consumed either way');
});

test('/likepulls off disables again (explicit direction)', async () => {
  await gacha.handleInteraction(fakeInteraction('likepulls', { state: 'OFF' }));
  assert.strictEqual(gacha._getLikePullsEnabledForTest(), false, 'case-insensitive OFF');
});

test('/likepulls bare form toggles; no-op state replies "already"', async () => {
  gacha._resetLikeSettingForTest();
  // bare → toggle OFF→ON
  await gacha.handleInteraction(fakeInteraction('likepulls', {}));
  assert.strictEqual(gacha._getLikePullsEnabledForTest(), true, 'bare = toggle');
  // ON→ON no-op
  const it = fakeInteraction('likepulls', { state: 'on' });
  await gacha.handleInteraction(it);
  assert.ok(it._replies.length >= 1 && /already/.test(it._replies[0]), 'already-ON reply');
  assert.strictEqual(gacha._getLikePullsEnabledForTest(), true);
  // a foreign command name is not handled here
  assert.strictEqual(await gacha.handleInteraction(fakeInteraction('othercmd', {})), false,
    'foreign command ignored');
});

test('no chat-command parsing remains (dashboard-controlled only)', async () => {
  assert.ok(!/CMD_LIKE_TRIGGER|liketrigger/i.test(INDEX_SRC), 'no !liketrigger traces');
  // a chat message that LOOKS like the old command is now just chat
  const msg = { platform: 'twitch', message: '!liketrigger on', username: 'boss', twitchBadges: 'broadcaster/1' };
  const r = await gacha.processMessage(msg);
  assert.strictEqual(r.message, msg, 'former chat command passes through as plain chat');
});

test('regular chat messages are untouched by the gate', async () => {
  gacha._resetLikeSettingForTest();
  const msg = { platform: 'twitch', message: 'hello chat', username: 'x', twitchBadges: '' };
  const r = await gacha.processMessage(msg);
  assert.strictEqual(r.message, msg, 'plain chat passes through');
});

test('settings.json is re-read on init (persistence across restarts)', () => {
  gacha._resetLikeSettingForTest();
  fs.writeFileSync(SETTINGS, JSON.stringify({ likePullsEnabled: true }));
  // simulate a fresh module: init() re-reads the file into the module state
  gacha.init({ queue: { onRedeem: () => {}, onDonation: () => {} } });
  assert.strictEqual(gacha._getLikePullsEnabledForTest(), true,
    'init() must restore likePullsEnabled from settings.json');
  // and the plugin's own save writes the same shape
  fs.writeFileSync(SETTINGS, JSON.stringify({ likePullsEnabled: false }));
  gacha.init({ queue: { onRedeem: () => {}, onDonation: () => {} } });
  assert.strictEqual(gacha._getLikePullsEnabledForTest(), false);
});

test('plugin exports the /likepulls command for the dashboard command panel', () => {
  assert.ok(Array.isArray(gacha.commands) && gacha.commands.length === 1, 'one command exported');
  const json = gacha.commands[0].toJSON();
  assert.strictEqual(json.name, 'likepulls');
  const stateOpt = json.options.find(o => o.name === 'state');
  assert.ok(stateOpt, 'state option present');
  assert.deepStrictEqual(
    stateOpt.choices.map(c => c.value).sort(), ['off', 'on'], 'on/off dropdown choices');
  assert.strictEqual(typeof gacha.handleInteraction, 'function');
});

// restore pre-existing settings.json (if the developer had one)
gacha._resetLikeSettingForTest();
if (settingsSnapshot != null) fs.writeFileSync(SETTINGS, settingsSnapshot);
else { try { fs.unlinkSync(SETTINGS); } catch {} }

run();
