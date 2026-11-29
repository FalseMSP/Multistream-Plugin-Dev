'use strict';

/**
 * leveling-colors.test.js — regression tests for issues #20 + #21.
 *
 * Issue #21 (Add leveling): chat messages carry a `level` field stamped by
 * the leveling plugin; the OBS chat overlay and the dashboard chat column
 * render it as a badge next to the username.
 *
 * Issue #20 (colors): viewers get a RANDOM color by default, drawn from
 * Twitch's default chat palette; "!color" lists the palette and
 * "!color <name>" sets (and persists) a choice; Twitch viewers keep their
 * native IRC color unless they choose one.
 *
 * What is covered, in the spirit of dashboard-render.test.js (evaluate what
 * the BROWSER actually sees, not just the server side):
 *   1. level-curve math,
 *   2. pipeline behaviour with the real plugin modules (enrichment, XP
 *      cooldown, command suppression, !level / !color replies through a
 *      stub chatReply),
 *   3. the OBS overlay page: the client <script> is vm-COMPILED (a syntax
 *      error in the template literal would blank the whole overlay) and the
 *      badge markup/CSS are present,
 *   4. every chat-overlay widget render function still compiles (the
 *      dashboard's exact compile step) and emits the level badge,
 *   5. dashboard page script compiles with the badge changes in place.
 *
 * Run: node test/leveling-colors.test.js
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

// ── Fixtures ────────────────────────────────────────────────────────────────

// commands-list persists registrations to its tracked state.json as soon as
// onChatReady runs — snapshot it and restore after the run so the battery
// never dirties the working tree.
const STATE_JSON = path.join(__dirname, '..', 'src', 'plugins', 'commands-list', 'state.json');
const stateSnapshot = fs.existsSync(STATE_JSON) ? fs.readFileSync(STATE_JSON, 'utf8') : null;

// Plugin state files created by this run (gitignored runtime state).
const pluginStateFiles = [
  path.join(__dirname, '..', 'src', 'plugins', 'leveling', 'levels.json'),
  path.join(__dirname, '..', 'src', 'plugins', 'user-colors', 'colors.json'),
];

const leveling   = require('../src/plugins/leveling');
const userColors = require('../src/plugins/user-colors');

// Same merge order + semantics as src/plugins/index.js runPipeline.
async function pipeline(msg) {
  let current = { ...msg };
  for (const plugin of [leveling, userColors]) { // alphabetical load order
    const result = await plugin.processMessage(current);
    if (result === null || result === undefined) return null;
    if (result.message === null) return null;
    if (result.message) current = { ...current, ...result.message };
  }
  return current;
}

const sent = { twitch: [], youtube: [], sessions: {} };
const chatReply = {
  twitch:         async (t) => sent.twitch.push(t),
  youtube:        async (t) => sent.youtube.push(t),
  youtubeSession: async (vid, t) => { (sent.sessions[vid] ??= []).push(t); },
};

const HEX_RE = /^#[0-9A-F]{6}$/i;

// ── 1. Level curve ──────────────────────────────────────────────────────────

test('level curve: quadratic, min level 1', () => {
  assert.strictEqual(leveling.levelForXp(0), 1);
  assert.strictEqual(leveling.levelForXp(24), 1);
  assert.strictEqual(leveling.levelForXp(25), 2);
  assert.strictEqual(leveling.levelForXp(100), 3);
  assert.strictEqual(leveling.levelForXp(-5), 1); // never negative
  assert.strictEqual(leveling.xpForLevel(1), 0);
  assert.strictEqual(leveling.xpForLevel(2), 25);
  assert.strictEqual(leveling.xpForLevel(3), 100);
});

// ── 2. Pipeline behaviour ───────────────────────────────────────────────────

test('enrichment: YouTube message gets level + random palette color', async () => {
  leveling.init(); userColors.init();
  leveling.onChatReady(chatReply); userColors.onChatReady(chatReply);

  const out = await pipeline({ platform: 'youtube', videoId: 'v1', username: 'Ria', message: 'hi!' });
  assert.strictEqual(out.level, 1);
  assert.ok(HEX_RE.test(out.color), `color ${out.color} not a hex`);
  assert.ok(userColors.getPalette().some(c => c.hex === out.color), 'color not from Twitch palette');
});

test('random default is stable per viewer across messages and cases', async () => {
  const a = await pipeline({ platform: 'youtube', videoId: 'v1', username: 'StableSam', message: 'one' });
  const b = await pipeline({ platform: 'youtube', videoId: 'v1', username: 'STABLESAM', message: 'two' });
  assert.strictEqual(a.color, b.color);
  assert.strictEqual(userColors.getColor('stablesam'), a.color);
});

test('Twitch native color passes through; empty tag gets a palette default', async () => {
  const withColor = await pipeline({ platform: 'twitch', username: 'NativeColor', message: 'hi', color: '#1E90FF' });
  assert.strictEqual(withColor.color, '#1E90FF');

  const noColor = await pipeline({ platform: 'twitch', username: 'NoColor', message: 'hi', color: '' });
  assert.ok(HEX_RE.test(noColor.color) && userColors.getPalette().some(c => c.hex === noColor.color));
});

test('!color lists the palette on one ≤200-char line; !color <name> sets and persists', async () => {
  sent.twitch.length = 0; sent.sessions = {};

  await pipeline({ platform: 'twitch', username: 'Chooser', message: '!color' });
  const list = sent.twitch[0] ?? '';
  for (const c of userColors.getPalette()) assert.ok(list.includes(c.name), `missing ${c.name} in "${list}"`);
  assert.ok(list.length <= 200, `palette line ${list.length} chars exceeds YouTube cap`);

  await pipeline({ platform: 'youtube', videoId: 'v2', username: 'Chooser', message: '!color hot pink' });
  assert.ok((sent.sessions.v2 ?? []).some(t => t.includes('Hot Pink')), JSON.stringify(sent.sessions.v2));
  assert.strictEqual(userColors.getColor('chooser'), '#FF69B4');

  const next = await pipeline({ platform: 'youtube', videoId: 'v2', username: 'Chooser', message: 'now colored' });
  assert.strictEqual(next.color, '#FF69B4', 'chosen color must override the random default');
});

test('unknown color name is rejected with the list hint; !color suppressed from feed', async () => {
  sent.sessions = {};
  const suppressed = await pipeline({ platform: 'youtube', videoId: 'v3', username: 'Chooser', message: '!color notacolor' });
  assert.strictEqual(suppressed, null, '!color must not reach the main feed');
  assert.ok((sent.sessions.v3 ?? []).some(t => t.startsWith('❌')), JSON.stringify(sent.sessions.v3));
});

test('XP: cooldown-gated award, !level replies, command never earns XP', async () => {
  sent.sessions = {};
  const first = await pipeline({ platform: 'youtube', videoId: 'v4', username: 'XpGuy', message: 'earning' });
  assert.strictEqual(first.level, 1);
  const xpAfterFirst = leveling.getXp('xpguy');

  await pipeline({ platform: 'youtube', videoId: 'v4', username: 'XpGuy', message: 'inside cooldown' });
  assert.strictEqual(leveling.getXp('xpguy'), xpAfterFirst, 'XP must be cooldown-gated');

  await pipeline({ platform: 'youtube', videoId: 'v4', username: 'XpGuy', message: '!level' });
  assert.ok((sent.sessions.v4 ?? []).some(t => t.includes('level 1')), JSON.stringify(sent.sessions.v4));

  const xpAfterCommand = leveling.getXp('xpguy');
  await pipeline({ platform: 'youtube', videoId: 'v4', username: 'XpGuy', message: '!level' });
  assert.strictEqual(leveling.getXp('xpguy'), xpAfterCommand, 'command messages must never earn XP');
});

test('level-up via addXp fires onLevelUp with the new level', async () => {
  const ups = [];
  const listener = (name, lvl) => ups.push([name, lvl]);
  leveling.onLevelUp(listener);
  try {
    leveling.addXp('LevelUpGuy', leveling.xpForLevel(2)); // 0 → 25 = L2
    assert.deepStrictEqual(ups, [['levelupguy', 2]]);
  } finally {
    leveling.offLevelUp(listener);
  }
});

test('event pushes (no message text) pass through untouched', async () => {
  const sub = await pipeline({ platform: 'youtube', type: 'subscribe', username: null });
  assert.strictEqual(sub.level, undefined);
  assert.strictEqual(sub.color, undefined);
});

// ── 3. OBS overlay page ─────────────────────────────────────────────────────

// Requires the overlay module without starting its HTTP listener (the page
// builder is pure) — see dashboard-render.test.js for the same trick.
function getOverlayPage(mode) {
  const overlay = require('../src/plugins/zchat-overlay');
  assert.strictEqual(typeof overlay.buildPage, 'function', 'zchat-overlay must export buildPage for tests');
  return overlay.buildPage(mode);
}

test('OBS overlay page script compiles and carries the level badge', () => {
  for (const mode of ['youtube', 'twitch', 'combined']) {
    const html = getOverlayPage(mode);
    // CSS badge class present
    assert.ok(html.includes('.level-badge'), `${mode}: .level-badge CSS missing`);
    // Client script vm-compiles (catches template-literal escape breakage)
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    assert.ok(scripts.length >= 1, `${mode}: no <script> block found`);
    for (const s of scripts) new vm.Script(s, { filename: `overlay-${mode}.js` });
    // Badge construction code present in the client
    assert.ok(html.includes("levelEl.className = 'level-badge'"), `${mode}: badge element missing`);
  }
});

// ── 4. Widget render functions (dashboard compile step) ─────────────────────

test('chat-overlay widget render functions compile and emit the level badge', () => {
  // zchat-overlay registers its widgets into the dashboard widget registry at
  // require time (top-level registration calls), so the registry now holds
  // all three chat widgets.
  require('../src/plugins/zchat-overlay');
  const registryApi = require('../src/dashboard/widget-registry');
  const ids = ['chat-overlay-youtube', 'chat-overlay-twitch', 'chat-overlay-combined'];
  const widgets = ids.map(id => registryApi._widgetsMap().get(id));
  assert.strictEqual(widgets.filter(Boolean).length, 3, 'expected the 3 chat-overlay widgets to be registered');

  for (const w of widgets) {
    assert.ok(typeof w.render === 'string' || typeof w.render === 'function', `${w.id}: no render fn`);
    const fn = new Function('return (' + w.render.toString() + ')')();
    assert.ok(fn.toString().includes("Lv '"), `${w.id}: render does not emit the Lv badge`);
    // Execute against a stub element with a message that has a level.
    const el = { style: {}, set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; }, textContent: '' };
    fn({ messages: [{ id: 1, platform: 'twitch', username: 'Ria', message: 'hello', color: '#FF0000', level: 7 }] },
       el, (s) => String(s).replace(/[&<>"']/g, ''), { badge: { textContent: '' } });
    assert.ok(el.innerHTML.includes('Lv 7'), `${w.id}: badge not rendered for msg.level=7`);
    assert.ok(el.innerHTML.includes('#FF0000'), `${w.id}: username color lost`);
  }
});

// ── 5. Dashboard page ───────────────────────────────────────────────────────

test('dashboard page: badge CSS + buildChatRow wiring survive compilation', () => {
  process.env.DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || 'test-pass-123';
  const { buildDashboardPage } = require('../src/dashboard/views/dashboard-page');
  const html = buildDashboardPage({ widgets: [], commands: [], initialData: {} });
  assert.ok(html.includes('.chat-level-badge'), 'dashboard: .chat-level-badge CSS missing');
  assert.ok(html.includes("chat-level-badge"), 'dashboard: badge class not applied in buildChatRow');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(scripts.length >= 1);
  for (const s of scripts) new vm.Script(s, { filename: 'dashboard.js' });
});

// ── Cleanup ─────────────────────────────────────────────────────────────────

process.on('exit', (code) => {
  if (stateSnapshot !== null) {
    try { fs.writeFileSync(STATE_JSON, stateSnapshot, 'utf8'); } catch { /* best effort */ }
  } else {
    try { fs.unlinkSync(STATE_JSON); } catch { /* best effort */ }
  }
  for (const f of pluginStateFiles) { try { fs.unlinkSync(f); } catch { /* best effort */ } }
});

run();
