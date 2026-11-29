'use strict';

/**
 * leveling-admin.test.js — regression tests for the leveling rework:
 *
 *   • Piecewise level curve (quadratic ramp L≤10, linear forever after) and
 *     the 1-year ≈ level 100 balance target.
 *   • Watch XP: +1 XP per minute tick while live, for viewers whose last
 *     chat is inside the activity window; nothing while offline.
 *   • Donation XP: Twitch bits (+1 XP/bit via queue.onDonation) and YouTube
 *     super chats (+100 XP per currency unit, number or formatted string).
 *   • Admin API (setXp/removeXp) and the /xp-add /xp-set /xp-remove /xp-show
 *     slash commands (Discord + dashboard share the same handler).
 *   • Overlay toggle: /overlay-levels flips the OBS Lv badges live, persists
 *     to settings.json, and reaches both the overlay pages (baked default +
 *     SSE update) and the dashboard preview renders.
 *   • Dashboard mod modal wiring dispatches the same /xp-* commands.
 *
 * Run: node test/leveling-admin.test.js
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

// ── State-file snapshots (restore on exit) ───────────────────────────────────

const LEVELS_PATH   = path.join(__dirname, '..', 'src', 'plugins', 'leveling', 'levels.json');
const SETTINGS_PATH = path.join(__dirname, '..', 'src', 'plugins', 'zchat-overlay', 'settings.json');
const levelsSnapshot   = fs.existsSync(LEVELS_PATH)   ? fs.readFileSync(LEVELS_PATH, 'utf8')   : null;
if (fs.existsSync(SETTINGS_PATH)) fs.unlinkSync(SETTINGS_PATH); // deterministic boot default

const streamInfo = require('../src/stream-info');
const queue      = require('../src/queue');
const leveling   = require('../src/plugins/leveling');
const overlay    = require('../src/plugins/zchat-overlay');

leveling.init({}); // registers the queue.onDonation bits handler + watch timer

// ── Fake slash interaction (same surface dashboard.js builds) ────────────────

function fakeInteraction(name, options = {}) {
  const replies = [];
  return {
    commandName: name,
    user: { tag: 'tester#0000' },
    options: {
      getString:  (k) => options[k] ?? null,
      getInteger: (k) => (options[k] != null ? parseInt(options[k], 10) : null),
    },
    async deferReply() {},
    async editReply(payload) {
      replies.push(typeof payload === 'string' ? payload : (payload.content ?? ''));
    },
    _replies: replies,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── piecewise level curve + balance target ──');
// ═════════════════════════════════════════════════════════════════════════════

test('quadratic ramp unchanged through L10, linear forever after', () => {
  assert.strictEqual(leveling.xpForLevel(1), 0);
  assert.strictEqual(leveling.xpForLevel(2), 25);
  assert.strictEqual(leveling.xpForLevel(10), 2025, 'L10 = 25*9^2 — original curve preserved');
  assert.strictEqual(leveling.xpForLevel(11), 3325, 'L11 = 2025 + 1300');
  assert.strictEqual(leveling.xpForLevel(12), 4625);
  assert.strictEqual(leveling.xpForLevel(100), 119025, 'L100 = 2025 + 1300*90');
  for (let l = 11; l <= 150; l++) {
    assert.strictEqual(leveling.xpForLevel(l) - leveling.xpForLevel(l - 1), 1300,
      `every level past 10 costs exactly LINEAR_STEP (broken at L${l})`);
  }
});

test('levelForXp inverts xpForLevel exactly across the ramp boundary', () => {
  for (let l = 1; l <= 150; l++) {
    assert.strictEqual(leveling.levelForXp(leveling.xpForLevel(l)), l, `roundtrip failed at L${l}`);
  }
  assert.strictEqual(leveling.levelForXp(2025), 10);
  assert.strictEqual(leveling.levelForXp(2026), 10, 'one XP into the linear zone is still L10');
  assert.strictEqual(leveling.levelForXp(3324), 10);
  assert.strictEqual(leveling.levelForXp(3325), 11);
  assert.strictEqual(leveling.levelForXp(0), 1);
});

test('balance target: a year of daily watching + chatting lands ~L100', () => {
  // Reference day documented in the plugin header: 5 h stream watched
  // (300 watch XP) + ~1 eligible message / 5 min (~60 chat XP) ≈ 360 XP.
  const leanYear  = leveling.levelForXp(300 * 365);
  const refYear   = leveling.levelForXp(360 * 365);
  assert.ok(leanYear >= 90,  `a lean year must reach at least L90 (got L${leanYear})`);
  assert.ok(refYear >= 100 && refYear <= 110, `a reference year must land ~L100 (got L${refYear})`);
  // "Pretty linear after that": year two of the same grind adds ~the same.
  const yearTwo = leveling.levelForXp(360 * 365 * 2) - refYear;
  assert.ok(yearTwo >= 90 && yearTwo <= 105, `year two should add ~100 levels (got +${yearTwo})`);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── watch XP (presence tick) ──');
// ═════════════════════════════════════════════════════════════════════════════

const realGetSnapshot = streamInfo.getSnapshot;
function setLive(live) {
  streamInfo.getSnapshot = () => ({ isLive: !!live, startedAt: 1000 });
}

test('live tick awards watch XP to recently-active chatters', async () => {
  setLive(true);
  const t0 = Date.now();
  await leveling.processMessage({ platform: 'twitch', username: 'watcher', message: 'hi' });
  const afterChat = leveling.getXp('watcher');
  assert.strictEqual(afterChat, 1, 'chat message itself earns +1 (30s cooldown gate)');

  assert.strictEqual(leveling.tickWatchXp(t0 + 61 * 1000), 1, 'one active viewer awarded');
  assert.strictEqual(leveling.getXp('watcher'), afterChat + 1, '+1 XP for the watch minute');
  assert.strictEqual(leveling.tickWatchXp(t0 + 62 * 1000), 1, 'each tick awards again');
  assert.strictEqual(leveling.getXp('watcher'), afterChat + 2);
});

test('watch XP stops after the activity window and while offline', async () => {
  setLive(true);
  // Age out everyone from earlier tests (a far-future tick skips every
  // lastSeen older than the window) so this test's counts are isolated.
  leveling.tickWatchXp(Date.now() + 20 * 60 * 1000);
  const t0 = Date.now();
  await leveling.processMessage({ platform: 'twitch', username: 'gone', message: 'brb' });
  const base = leveling.getXp('gone');
  assert.strictEqual(leveling.tickWatchXp(t0 + 10 * 60 * 1000), 1, 'exactly at the window edge still counts');
  assert.strictEqual(leveling.tickWatchXp(t0 + 11 * 60 * 1000), 0, 'past the window nobody is awarded');
  assert.strictEqual(leveling.getXp('gone'), base + 1);

  setLive(false);
  await leveling.processMessage({ platform: 'twitch', username: 'offlinechatter', message: 'offline chat' });
  assert.strictEqual(leveling.tickWatchXp(Date.now() + 61 * 1000), 0, 'offline: no watch XP at all');
  assert.strictEqual(leveling.getXp('offlinechatter'), 1, 'chat XP still works while offline');
});

test('command messages keep presence but never earn message XP', async () => {
  setLive(true);
  leveling.tickWatchXp(Date.now() + 20 * 60 * 1000); // isolate from earlier tests
  const t0 = Date.now();
  await leveling.processMessage({ platform: 'twitch', username: 'cmdy', message: '!level' });
  assert.strictEqual(leveling.getXp('cmdy'), 0, '!commands earn no XP');
  assert.strictEqual(leveling.tickWatchXp(t0 + 61 * 1000), 1, 'but chatting a command keeps them "watching"');
  assert.strictEqual(leveling.getXp('cmdy'), 1);
  setLive(false);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── donation XP (bits + super chat) ──');
// ═════════════════════════════════════════════════════════════════════════════

test('Twitch bits award 1 XP per bit through queue.onDonation', () => {
  const before = leveling.getXp('cheery');
  queue.pushDonation({ platform: 'twitch', type: 'bits', username: 'cheery', amount: 500 });
  assert.strictEqual(leveling.getXp('cheery'), before + 500, '500 bits → +500 XP');
});

test('non-bit donations and malformed amounts grant nothing', () => {
  const before = leveling.getXp('cheery');
  queue.pushDonation({ platform: 'twitch', type: 'sub', username: 'cheery', tier: '1000' });
  queue.pushDonation({ platform: 'twitch', type: 'bits', username: 'cheery', amount: undefined });
  queue.pushDonation({ platform: 'twitch', type: 'bits', username: undefined, amount: 100 });
  assert.strictEqual(leveling.getXp('cheery'), before, 'subs are not donations; bad amounts are ignored');
});

test('YouTube super chats award 100 XP per currency unit (number or string)', async () => {
  const before = leveling.getXp('cheery');
  const r1 = await leveling.processMessage({
    platform: 'youtube', type: 'superchat', username: 'cheery', amount: 5,
  });
  assert.strictEqual(leveling.getXp('cheery'), before + 500, '$5 → +500 XP');
  await leveling.processMessage({
    platform: 'youtube', type: 'superchat', username: 'cheery', amount: 'US$2.50',
  });
  assert.strictEqual(leveling.getXp('cheery'), before + 750, 'formatted string parses');
  assert.strictEqual(r1.message.type, 'superchat', 'super chat passes through untouched');
  await leveling.processMessage({ platform: 'youtube', type: 'superchat', username: 'cheery' });
  assert.strictEqual(leveling.getXp('cheery'), before + 750, 'missing amount → no XP, no crash');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── admin API + /xp-* slash commands ──');
// ═════════════════════════════════════════════════════════════════════════════

test('setXp / removeXp clamp at zero and down-level silently', () => {
  assert.strictEqual(leveling.setXp('admined', 5000), 5000);
  assert.strictEqual(leveling.removeXp('admined', 2000), 3000);
  assert.strictEqual(leveling.removeXp('admined', 99999), 0, 'floors at 0');
  assert.strictEqual(leveling.setXp('admined', -5), 0, 'negative set clamps to 0');
  assert.strictEqual(leveling.addXp('admined', -100), 0, 'negative add is a no-op');
});

test('/xp-add grants XP and reports the new level', async () => {
  leveling.setXp('bobby', 4000);
  const i = fakeInteraction('xp-add', { user: 'Bobby', amount: '100' });
  assert.strictEqual(await leveling.handleInteraction(i), true);
  assert.match(i._replies[0], /Added 100 XP to \*\*Bobby\*\*/);
  assert.match(i._replies[0], /4,100 XP/);
  assert.strictEqual(leveling.getXp('bobby'), 4100);
});

test('/xp-set replaces the total, /xp-remove floors at zero', async () => {
  const s = fakeInteraction('xp-set', { user: 'bobby', amount: '5000' });
  await leveling.handleInteraction(s);
  assert.match(s._replies[0], /4,100 → 5,000 XP/);
  assert.strictEqual(leveling.getXp('bobby'), 5000);

  const r = fakeInteraction('xp-remove', { user: 'bobby', amount: '2000' });
  await leveling.handleInteraction(r);
  assert.strictEqual(leveling.getXp('bobby'), 3000);

  const r2 = fakeInteraction('xp-remove', { user: 'bobby', amount: '99999' });
  await leveling.handleInteraction(r2);
  assert.match(r2._replies[0], /Removed 3,000 XP/, 'reports the amount actually removed');
  assert.strictEqual(leveling.getXp('bobby'), 0);
});

test('/xp-show reports level, XP and progress', async () => {
  leveling.setXp('bobby', 4100);
  const i = fakeInteraction('xp-show', { user: 'bobby' });
  await leveling.handleInteraction(i);
  // 4100 XP sits in the linear zone: L11 = 2025 + 1300, L12 = 2025 + 2600.
  assert.match(i._replies[0], /level 11 · 4,100 XP · 525 XP to L12/);
});

test('invalid admin input is rejected without crashing', async () => {
  const noUser = fakeInteraction('xp-add', { amount: '100' });
  await leveling.handleInteraction(noUser);
  assert.match(noUser._replies[0], /No username provided/);

  const zero = fakeInteraction('xp-add', { user: 'bobby', amount: '0' });
  await leveling.handleInteraction(zero);
  assert.match(zero._replies[0], /Invalid amount/, 'add/remove require a positive amount');

  const neg = fakeInteraction('xp-remove', { user: 'bobby', amount: '-5' });
  await leveling.handleInteraction(neg);
  assert.match(neg._replies[0], /Invalid amount/);

  const unset = fakeInteraction('xp-set', { user: 'bobby' });
  await leveling.handleInteraction(unset);
  assert.match(unset._replies[0], /Invalid amount/);

  assert.strictEqual(await leveling.handleInteraction(fakeInteraction('ban', {})), false,
    'commands the plugin does not own are declined');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── overlay level-badge toggle ──');
// ═════════════════════════════════════════════════════════════════════════════

test('toggle flips state, persists settings.json and changes the baked page default', () => {
  assert.strictEqual(overlay.getShowLevels(), true, 'boot default with no settings.json is show');

  overlay.setShowLevels(false);
  assert.strictEqual(overlay.getShowLevels(), false);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')), { showLevels: false });
  assert.ok(overlay.buildPage('twitch').includes('var SHOW_LEVELS = false'),
    'rebuilt overlay pages bake the hidden default');

  overlay.setShowLevels(true);
  assert.strictEqual(overlay.getShowLevels(), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')), { showLevels: true });
  assert.ok(overlay.buildPage('twitch').includes('var SHOW_LEVELS = true'));
});

test('overlay pages pick up the toggle live via the section payload', () => {
  const page = overlay.buildPage('combined');
  assert.ok(page.includes("typeof msg.data.showLevels === 'boolean'"),
    'client SSE handler must re-read showLevels from section data');
  assert.ok(page.includes('SHOW_LEVELS && msg.level != null'),
    'client render must gate the Lv badge on the toggle');
});

test('/overlay-levels slash command flips the toggle', async () => {
  const hide = fakeInteraction('overlay-levels', { mode: 'hide' });
  assert.strictEqual(await overlay.handleInteraction(hide), true);
  assert.match(hide._replies[0], /HIDDEN/);
  assert.strictEqual(overlay.getShowLevels(), false);

  const show = fakeInteraction('overlay-levels', { mode: 'show' });
  await overlay.handleInteraction(show);
  assert.match(show._replies[0], /SHOWN/);
  assert.strictEqual(overlay.getShowLevels(), true);

  const bad = fakeInteraction('overlay-levels', { mode: 'explode' });
  await overlay.handleInteraction(bad);
  assert.match(bad._replies[0], /mode must be/);

  assert.strictEqual(await overlay.handleInteraction(fakeInteraction('ban', {})), false,
    'commands the plugin does not own are declined');
});

test('dashboard widget previews honour the toggle via data.showLevels', () => {
  const renderSrc = overlay.buildPage; // page builder only — check the registered render source
  const mod = require('../src/plugins/zchat-overlay');
  // The registered widget render functions carry the gate; verify via the
  // module's section registration state (re-read from the source strings).
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'zchat-overlay', 'index.js'), 'utf8');
  assert.ok(src.includes("(data.showLevels !== false && m.level)"),
    'dashboard preview renders must gate on the section flag');
  assert.ok(typeof renderSrc === 'function');
  void mod;
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── dashboard mod modal wiring ──');
// ═════════════════════════════════════════════════════════════════════════════

test('served dashboard embeds the XP admin controls dispatching /xp-* commands', () => {
  process.env.DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || 'test-pass-123';
  const { buildDashboardPage } = require('../src/dashboard/views/dashboard-page');
  const html = buildDashboardPage({ widgets: [] });

  for (const needle of [
    'mod-xp-amount',
    'mod-xp-add',
    'mod-xp-set',
    'mod-xp-remove',
    "dispatchXpCommand('xp-show'",
    "dispatchXpCommand('xp-' + action",
    "'/dashboard/command'",
  ]) {
    assert.ok(html.includes(needle), `dashboard page missing "${needle}"`);
  }
});

// ── Cleanup ──────────────────────────────────────────────────────────────────
streamInfo.getSnapshot = realGetSnapshot;
process.on('exit', () => {
  if (levelsSnapshot !== null) {
    try { fs.writeFileSync(LEVELS_PATH, levelsSnapshot, 'utf8'); } catch { /* best effort */ }
  }
  try { fs.unlinkSync(SETTINGS_PATH); } catch { /* best effort */ }
});

run();
