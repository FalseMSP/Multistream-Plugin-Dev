'use strict';

/**
 * sub-drift.test.js — issue #31 regression: "Fake estimation of sub count
 * to help ADHD people tweak harder — make it randomly go up and down until
 * we get confirmation that it went up by more than 10 (or the significant
 * figure)". Dashboard-controlled: the /subdrift slash command flips the
 * drift; no chat command exists. The overlay animates changes as a
 * SocialBlade-style ticker (smooth roll up/down, not a jump-cut).
 *
 *   • Until a poll CONFIRMS a jump > 10, the displayed YT sub count drifts
 *     randomly up/down around the last confirmed value (bounded ±9, always
 *     moving ≥ 2 per step).
 *   • A confirmed jump of MORE than 10 snaps the display to the real count
 *     and re-anchors the wobble range.
 *   • /subdrift (state on|off, bare = toggle) flips the estimation; OFF
 *     shows the real API count verbatim. Persisted in drift.json.
 *   • The drift state (enabled + confirmed + displayed) persists in drift.json.
 *   • The overlay rolls smoothly between counts (green up / red down).
 *
 * Run: node test/sub-drift.test.js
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

const PLUGIN_DIR  = path.join(__dirname, '..', 'src', 'plugins', 'sub-counter');
const DRIFT_PATH  = path.join(PLUGIN_DIR, 'drift.json');
const OVERLAY_SRC = fs.readFileSync(path.join(PLUGIN_DIR, 'overlay.html'), 'utf8');
const INDEX_SRC   = fs.readFileSync(path.join(PLUGIN_DIR, 'index.js'), 'utf8');
const driftSnapshot = fs.existsSync(DRIFT_PATH) ? fs.readFileSync(DRIFT_PATH, 'utf8') : null;

const sc = require('../src/plugins/sub-counter');

function fresh() {
  sc._resetDriftForTest();
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── wobble behaviour (unconfirmed counts) ──');
// ═══════════════════════════════════════════════════════════════════════════

test('baseline poll anchors confirmed = displayed = count', () => {
  fresh();
  const shown = sc._applyConfirmedYtCount(1200);
  assert.strictEqual(shown, 1200);
  assert.deepStrictEqual(sc._getDriftForTest(), { enabled: true, confirmed: 1200, displayed: 1200 });
});

test('repeated identical polls keep wobbling within ±9', () => {
  fresh();
  sc._applyConfirmedYtCount(1200);
  let driftOk = true;
  for (let i = 0; i < 200; i++) {
    const shown = sc._applyConfirmedYtCount(1200);
    if (Math.abs(shown - 1200) > 9) { driftOk = false; break; }
    if (shown === 1200 && i > 0) { /* staying put occasionally is fine */ }
  }
  assert.ok(driftOk, 'every wobble stays within ±9 of the confirmed count');
});

test('wobble always moves at least 2 between refreshes (visible motion)', () => {
  fresh();
  sc._applyConfirmedYtCount(1200);
  let prev = 1200;
  for (let i = 0; i < 100; i++) {
    const next = sc._nextWobble(1200, prev);
    assert.ok(Math.abs(next - prev) >= 2, `wobble step |${next} - ${prev}| must be ≥ 2`);
    assert.ok(Math.abs(next - 1200) <= 9, 'wobble bound ±9');
    prev = next;
  }
});

test('confirmed jump of MORE than 10 snaps to the real count', () => {
  fresh();
  sc._applyConfirmedYtCount(1200);
  // wobble first so we're off the confirmed value
  let shown = sc._applyConfirmedYtCount(1200);
  // then a poll that's +11 → real snap
  shown = sc._applyConfirmedYtCount(1211);
  assert.strictEqual(shown, 1211, 'jump +11 > 10 → display the real count');
  assert.deepStrictEqual(sc._getDriftForTest(), { enabled: true, confirmed: 1211, displayed: 1211 });
});

test('confirmed jump of exactly 10 does NOT snap (issue says "more than 10")', () => {
  fresh();
  sc._applyConfirmedYtCount(1200);
  const shown = sc._applyConfirmedYtCount(1210);
  assert.strictEqual(sc._getDriftForTest().confirmed, 1200,
    'confirmed anchor stays — +10 is not "more than 10"');
  assert.ok(Math.abs(shown - 1200) <= 9, 'display still wobbles around the old anchor');
});

test('downward or unchanged polls keep the anchor and wobble', () => {
  fresh();
  sc._applyConfirmedYtCount(1200);
  sc._applyConfirmedYtCount(1195); // API reports lower — significant figure jitter
  assert.strictEqual(sc._getDriftForTest().confirmed, 1200,
    'a lower poll never re-anchors downward (the API rounds down)');
  const shown = sc._applyConfirmedYtCount(1200);
  assert.ok(Math.abs(shown - 1200) <= 9);
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── dashboard-controlled toggle: /subdrift ──');
// ═══════════════════════════════════════════════════════════════════════════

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

test('/subdrift off stops the estimation — real counts pass through verbatim', async () => {
  fresh();
  sc._applyConfirmedYtCount(1200);
  const it = fakeInteraction('subdrift', { state: 'off' });
  const handled = await sc.handleInteraction(it);
  assert.strictEqual(handled, true, 'interaction handled');
  assert.strictEqual(sc._getDriftEnabledForTest(), false, 'drift disabled');
  const raw = JSON.parse(fs.readFileSync(DRIFT_PATH, 'utf8'));
  assert.strictEqual(raw.enabled, false, 'toggle persisted to drift.json');
  // unchanged poll while OFF → real count, no wobble
  const shown = sc._applyConfirmedYtCount(1200);
  assert.strictEqual(shown, 1200, 'OFF → no estimation, real count verbatim');
});

test('/subdrift bare form toggles; on/off strings and foreign commands', async () => {
  fresh();
  sc._applyConfirmedYtCount(1200);
  // bare → toggle from ON to OFF
  let it = fakeInteraction('subdrift', {});
  await sc.handleInteraction(it);
  assert.strictEqual(sc._getDriftEnabledForTest(), false, 'bare = toggle ON→OFF');

  // explicit on
  it = fakeInteraction('subdrift', { state: 'on' });
  await sc.handleInteraction(it);
  assert.strictEqual(sc._getDriftEnabledForTest(), true, 'state on → ON');

  // same-state no-op still replies
  it = fakeInteraction('subdrift', { state: 'on' });
  await sc.handleInteraction(it);
  assert.ok(it._replies.length >= 1 && /already/.test(it._replies[0]), 'already-on reply');

  // a different command name is NOT handled by this plugin
  const other = fakeInteraction('someothercommand', {});
  assert.strictEqual(await sc.handleInteraction(other), false, 'foreign command ignored');
});

test('drift re-enabled via /subdrift on → estimation resumes on next poll', async () => {
  fresh();
  sc._applyConfirmedYtCount(1200);
  await sc.handleInteraction(fakeInteraction('subdrift', { state: 'off' }));
  await sc.handleInteraction(fakeInteraction('subdrift', { state: 'on' }));
  assert.strictEqual(sc._getDriftEnabledForTest(), true);
  // identical poll wobbles again instead of staying at 1200 forever
  let moved = false;
  for (let i = 0; i < 50 && !moved; i++) moved = sc._applyConfirmedYtCount(1200) !== 1200;
  assert.ok(moved, 'ON → identical polls produce wobble motion');
});

test('drift OFF survives a reload from drift.json (persisted toggle)', () => {
  fresh();
  sc._applyConfirmedYtCount(1200);
  // simulate a restart: in-memory state cleared to defaults, disk intact
  sc._resetDriftForTest();
  fs.writeFileSync(DRIFT_PATH, JSON.stringify({ enabled: false, confirmed: 1200, displayed: 1205 }));
  sc._loadDrift();
  assert.strictEqual(sc._getDriftEnabledForTest(), false, 'enabled flag resumes from disk');
  assert.strictEqual(sc._getDriftForTest().confirmed, 1200, 'anchor resumes from disk');
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── persistence + clamp ──');
// ═══════════════════════════════════════════════════════════════════════════

test('drift state persists to drift.json and survives a reload', () => {
  fresh();
  sc._applyConfirmedYtCount(1200);
  sc._applyConfirmedYtCount(1200); // establish a wobble != confirmed
  assert.ok(fs.existsSync(DRIFT_PATH), 'drift.json written');
  const raw = JSON.parse(fs.readFileSync(DRIFT_PATH, 'utf8'));
  assert.ok(Number.isFinite(raw.confirmed) && Number.isFinite(raw.displayed));
  // Simulated restart: fresh module state, disk file intact.
  sc._resetDriftForTest();
  fs.writeFileSync(DRIFT_PATH, JSON.stringify(raw));
  sc._loadDrift();
  assert.deepStrictEqual(sc._getDriftForTest(), { enabled: true, confirmed: raw.confirmed, displayed: raw.displayed },
    'drift state resumes from disk');
});

test('clampDisplayed keeps the display inside ±9 of confirmed', () => {
  fresh();
  assert.strictEqual(sc._clampDisplayed(1200, 1215), 1209, 'above → clamped to +9');
  assert.strictEqual(sc._clampDisplayed(1200, 1185), 1191, 'below → clamped to -9');
  assert.strictEqual(sc._clampDisplayed(1200, 1197), 1197, 'inside → untouched');
});

test('first-ever poll with no prior state displays the real count (no wobble on baseline)', () => {
  fresh();
  const shown = sc._applyConfirmedYtCount(5000);
  assert.strictEqual(shown, 5000);
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── overlay: SocialBlade-style smooth ticker ──');
// ═══════════════════════════════════════════════════════════════════════════

test('overlay rolls smoothly between counts (ticker, not jump-cut)', () => {
  assert.ok(/function rollTo/.test(OVERLAY_SRC), 'rollTo animator exists');
  assert.ok(/setInterval/.test(OVERLAY_SRC) && /clearInterval/.test(OVERLAY_SRC), 'stepped roll timer');
  assert.ok(/cur = Math\.min\(cur \+ 1, to\)/.test(OVERLAY_SRC) &&
            /cur = Math\.max\(cur - 1, to\)/.test(OVERLAY_SRC),
    'steps through every intermediate count one at a time');
});

test('ticker tints green going up, red going down (SocialBlade colours)', () => {
  assert.ok(/\.count\.up\s*{[^}]*#4ade80/.test(OVERLAY_SRC), 'green gain colour');
  assert.ok(/\.count\.down\s*{[^}]*#f87171/.test(OVERLAY_SRC), 'red loss colour');
  assert.ok(/classList\.add\('up'/.test(OVERLAY_SRC) && /classList\.add\('down'/.test(OVERLAY_SRC),
    'direction classes applied while rolling');
});

test('roll speed is distance-aware (big confirmed snaps still finish fast)', () => {
  assert.ok(/function stepDelay/.test(OVERLAY_SRC), 'stepDelay exists');
  assert.ok(/2000 \/ dist/.test(OVERLAY_SRC), 'long distances accelerate');
});

test('overlay stops mid-roll timers on SSE reconnect (no runaway intervals)', () => {
  assert.ok(/es\.onerror[\s\S]{0,300}stopRoll\(\)/.test(OVERLAY_SRC), 'stopRoll() called on SSE error');
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── plugin surface: dashboard-registered slash command ──');
// ═══════════════════════════════════════════════════════════════════════════

test('plugin exports the /subdrift command for the dashboard command panel', () => {
  assert.ok(Array.isArray(sc.commands) && sc.commands.length === 1, 'one command exported');
  const json = sc.commands[0].toJSON();
  assert.strictEqual(json.name, 'subdrift');
  const stateOpt = json.options.find(o => o.name === 'state');
  assert.ok(stateOpt, 'state option present');
  assert.deepStrictEqual(
    stateOpt.choices.map(c => c.value).sort(), ['off', 'on'], 'on/off dropdown choices');
  assert.strictEqual(typeof sc.handleInteraction, 'function');
});

test('no chat-command parsing remains in sub-counter (dashboard-controlled only)', () => {
  assert.ok(!/CMD_[A-Z_]+\s*=/.test(INDEX_SRC), 'no chat command regex constants');
  assert.ok(!/!\s*subdrift|!\s*drift/i.test(INDEX_SRC), 'no !-prefixed chat trigger');
});

test('widget surfaces the drift state to the dashboard (ON/OFF row)', () => {
  assert.ok(INDEX_SRC.includes('drift: _drift.enabled'), 'payload carries drift flag');
  assert.ok(/\/subdrift/.test(INDEX_SRC), 'widget points operators at the /subdrift command');
});

// restore pre-existing drift.json (if the developer had one)
fresh();
if (driftSnapshot != null) fs.writeFileSync(DRIFT_PATH, driftSnapshot);
else { try { fs.unlinkSync(DRIFT_PATH); } catch {} }

run();
