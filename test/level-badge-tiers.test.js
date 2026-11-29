'use strict';

/**
 * level-badge-tiers.test.js — the "Lv" badge colour ladder:
 *
 *   gray (L1-9) → light blue (L10-24) → green (L25-49) → blue (L50-74) →
 *   orange (L75-99) → red (L100+)
 *
 * Single source of truth: leveling exports LEVEL_BADGE_TIERS +
 * levelBadgeColor(level) and stamps `msg.levelColor` alongside `msg.level`.
 * Every render surface (dashboard Live Chat, zchat-overlay client page,
 * zchat-overlay dashboard widgets) consumes the stamped colour; the legacy
 * gold (#ffd166) stays as a fallback for messages without one.
 *
 * Run: node test/level-badge-tiers.test.js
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

const leveling = require('../src/plugins/leveling');
const { levelBadgeColor, LEVEL_BADGE_TIERS, setXp } = leveling;

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── tier function (single source of truth) ──');
// ═════════════════════════════════════════════════════════════════════════════

test('tier boundaries: every ladder edge maps to the requested colour', () => {
  const expected = [
    [1,    '#9e9e9e'], [9,    '#9e9e9e'],   // gray
    [10,   '#7ec8ff'], [24,   '#7ec8ff'],   // light blue
    [25,   '#58d68d'], [49,   '#58d68d'],   // green
    [50,   '#4d8dff'], [74,   '#4d8dff'],   // blue
    [75,   '#ff9f43'], [99,   '#ff9f43'],   // orange
    [100,  '#ff5555'], [150,  '#ff5555'],   // red — L100+
  ];
  for (const [level, hex] of expected) {
    assert.strictEqual(levelBadgeColor(level), hex,
      `L${level} must be ${hex}`);
  }
});

test('defensive inputs never crash and floor to the lowest tier', () => {
  assert.strictEqual(levelBadgeColor(0), '#9e9e9e');
  assert.strictEqual(levelBadgeColor(-5), '#9e9e9e');
  assert.strictEqual(levelBadgeColor(undefined), '#9e9e9e');
  assert.strictEqual(levelBadgeColor('12'), '#7ec8ff', 'numeric strings parse');
  assert.strictEqual(levelBadgeColor(10.9), '#7ec8ff', 'floors fractional levels');
});

test('LEVEL_BADGE_TIERS is ordered, hex-shaped, and red-topped', () => {
  assert.strictEqual(LEVEL_BADGE_TIERS.length, 6);
  let prev = 0;
  for (const tier of LEVEL_BADGE_TIERS) {
    assert.ok(tier.min > prev, `tier mins must strictly increase (${tier.name})`);
    assert.match(tier.color, /^#[0-9a-f]{6}$/, `tier ${tier.name} colour must be a hex triple`);
    prev = tier.min;
  }
  assert.strictEqual(LEVEL_BADGE_TIERS.at(-1).min, 100, 'the top tier starts at L100');
  assert.strictEqual(LEVEL_BADGE_TIERS.at(-1).color, '#ff5555');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── message stamping (leveling processMessage) ──');
// ═════════════════════════════════════════════════════════════════════════════

leveling.init({});

test('normal chat stamps level + levelColor consistent with the tier ladder', async () => {
  const cases = [
    ['rookie',  xpForLevelXp(5),   5,   '#9e9e9e'],
    ['veteran', xpForLevelXp(76),  76,  '#ff9f43'],
    ['legend',  xpForLevelXp(100), 100, '#ff5555'],
  ];
  for (const [user, xp, level, color] of cases) {
    setXp(user, xp);
    const { message: stamped } = await leveling.processMessage({
      platform: 'twitch', username: user, message: `hello from ${user}`,
    });
    assert.strictEqual(stamped.level, level, `${user}: level`);
    assert.strictEqual(stamped.levelColor, color, `${user}: levelColor`);
    assert.strictEqual(levelBadgeColor(stamped.level), stamped.levelColor,
      `${user}: stamped colour must match the tier ladder`);
  }
});

test('unseen viewers stamp as L1 gray', async () => {
  const { message: stamped } = await leveling.processMessage({
    platform: 'twitch', username: 'newcomer-tiers', message: 'first words',
  });
  assert.strictEqual(stamped.level, 1);
  assert.strictEqual(stamped.levelColor, '#9e9e9e');
});

test('command paths stamp too — but !level stays suppressed', async () => {
  setXp('cmdtier', xpForLevelXp(25));
  const cmd = await leveling.processMessage({
    platform: 'twitch', username: 'cmdtier', message: '!somecommand',
  });
  assert.strictEqual(cmd.message.level, 25);
  assert.strictEqual(cmd.message.levelColor, '#58d68d');

  const suppressed = await leveling.processMessage({
    platform: 'twitch', username: 'cmdtier', message: '!level',
  });
  assert.strictEqual(suppressed.message, null);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── end-to-end: overlay receives the stamped colour ──');
// ═════════════════════════════════════════════════════════════════════════════

// Spy on overlay-server BEFORE loadPlugins binds the destructured exports —
// same pattern as the gacha integration tests.
const overlayServer = require('../src/overlay-server');
const capturedSections = {};   // id → registerSection opts (render fns)
const capturedUpdates = {};    // id → latest updateSection payload
const realRegister = overlayServer.registerSection;
const realUpdate   = overlayServer.updateSection;
overlayServer.registerSection = (id, opts) => {
  capturedSections[id] = opts;
  realRegister(id, opts);
};
overlayServer.updateSection = (id, data) => {
  capturedUpdates[id] = data;
  realUpdate(id, data);
};

// Register the real pipeline (leveling stamps, chat-overlay consumes).
require('../src/plugins').loadPlugins();
const zchat = require('../src/plugins/zchat-overlay');
zchat.init({ queue: require('../src/queue') });
const queue = require('../src/queue');

function xpForLevelXp(level) { return leveling.xpForLevel(level); }

// Widget render fns travel as strings (the dashboard evals them client-side) —
// materialise one for functional calls, exactly like the dashboard does.
function renderFnFor(opts) {
  const r = typeof opts.render === 'function' ? opts.render : (0, eval)('(' + opts.render + ')');
  assert.strictEqual(typeof r, 'function', 'widget render must materialise to a function');
  return r;
}

test('queue → pipeline → overlay entry carries level + levelColor', async () => {
  setXp('overlaytier', xpForLevelXp(100));
  queue.pushMessage({ platform: 'twitch', username: 'overlaytier', message: 'red badge please' });
  await new Promise(r => setTimeout(r, 30));
  const payload = capturedUpdates['chat-overlay-twitch'];
  assert.ok(payload?.messages?.length, 'overlay section must receive messages');
  const entry = payload.messages.at(-1);
  assert.strictEqual(entry.username, 'overlaytier');
  assert.ok(entry.level >= 100, `expected L100+, got ${entry.level}`);
  assert.strictEqual(entry.levelColor, '#ff5555');
});

test('overlay dashboard-widget render emits the tier colour (functional)', () => {
  const el = { style: {}, innerHTML: '', textContent: '' };
  renderFnFor(capturedSections['chat-overlay-twitch'])(
    { messages: [{ username: 'overlaytier', level: 100, levelColor: '#ff5555', message: 'hi', platform: 'twitch' }], showLevels: true },
    el,
    s => String(s),
    { badge: { textContent: '' } },
  );
  assert.ok(el.innerHTML.includes('#ff5555'), 'badge text colour must be the tier colour');
  assert.ok(el.innerHTML.includes('rgba(255,85,85,0.12)'), 'badge background derived from the tier colour');
  assert.ok(el.innerHTML.includes('Lv 100'));
});

test('legacy gold fallback when a message arrives without a stamped colour', () => {
  const el = { style: {}, innerHTML: '', textContent: '' };
  renderFnFor(capturedSections['chat-overlay-combined'])(
    { messages: [{ username: 'ghost', level: 12, message: 'no colour', platform: 'youtube' }], showLevels: true },
    el,
    s => String(s),
    { badge: { textContent: '' } },
  );
  assert.ok(el.innerHTML.includes('#ffd166'), 'unstamped badges keep the legacy gold');
  assert.ok(el.innerHTML.includes('rgba(255,209,102,0.12)'));
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── page templates compile + carry the tier logic ──');
// ═════════════════════════════════════════════════════════════════════════════

test('OBS overlay page compiles and derives badge colours client-side', () => {
  for (const mode of ['youtube', 'twitch', 'combined']) {
    const html = zchat.buildPage(mode);
    assert.ok(html.includes('msg.levelColor'), `${mode}: client must consume the stamped colour`);
    assert.ok(html.includes('lvRgb'), `${mode}: rgb helper missing`);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    for (const s of scripts) new vm.Script(s, { filename: `overlay-${mode}.js` });
  }
});

test('dashboard page compiles and derives badge colours client-side', () => {
  const { buildDashboardPage } = require('../src/dashboard/views/dashboard-page');
  const html = buildDashboardPage({ widgets: [], commands: [], initialData: {} });
  assert.ok(html.includes('msg.levelColor'), 'dashboard client must consume the stamped colour');
  assert.ok(html.includes('hexToRgbTrio'), 'rgb helper missing');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  for (const s of scripts) new vm.Script(s, { filename: 'dashboard.js' });
});

test('leveling header + tiers documented (needle guard against regression)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'leveling', 'index.js'), 'utf8');
  assert.ok(src.includes('levelBadgeColor'), 'public API export');
  assert.ok(src.includes('LEVEL_BADGE_TIERS'), 'tier table export');
  assert.ok(src.includes('level, levelColor: levelBadgeColor(level)'), 'both stamp sites must attach the colour');
  const overlaySrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'zchat-overlay', 'index.js'), 'utf8');
  assert.ok(overlaySrc.includes('thirdPartyEmotes, level, levelColor'), 'onMessage must pass the colour through');
});

run();
