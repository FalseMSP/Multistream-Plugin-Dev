'use strict';

/**
 * onscreen-text.test.js — issue #33 regression: "feat: onscreen text plugin".
 *   • it is centered
 *   • matches style of current text elements
 *   • rotates between different messages set in the dashboard
 *   • persists across restarts
 *
 * Run: node test/onscreen-text.test.js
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

const PLUGIN_DIR  = path.join(__dirname, '..', 'src', 'plugins', 'onscreen-text');
const STATE_PATH  = path.join(PLUGIN_DIR, 'messages.json');
const OVERLAY_SRC = fs.readFileSync(path.join(PLUGIN_DIR, 'overlay.html'), 'utf8');
const INDEX_SRC   = fs.readFileSync(path.join(PLUGIN_DIR, 'index.js'), 'utf8');

const plugin = require('../src/plugins/onscreen-text');

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── overlay page: centered + styled + rotating ──');
// ═══════════════════════════════════════════════════════════════════════════

test('page centers the text on both axes (flex center on body)', () => {
  assert.ok(/body\s*{[^}]*display:\s*flex/s.test(OVERLAY_SRC), 'body is a flex container');
  assert.ok(/body\s*{[^}]*align-items:\s*center/s.test(OVERLAY_SRC), 'vertically centered');
  assert.ok(/body\s*{[^}]*justify-content:\s*center/s.test(OVERLAY_SRC), 'horizontally centered');
  assert.ok(/text-align:\s*center/.test(OVERLAY_SRC), 'text itself centered');
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── overlay page: fill-the-screen follow-up (10px margins) ──');
// ═══════════════════════════════════════════════════════════════════════════

test('text area fills the whole viewport inset by 10px on every side', () => {
  assert.ok(/body\s*{[^}]*padding:\s*10px/s.test(OVERLAY_SRC), 'body inset 10px all around');
  assert.ok(/html,\s*body\s*{[^}]*width:\s*100vw[^}]*height:\s*100vh/s.test(OVERLAY_SRC) ||
            /html,\s*body\s*{[^}]*height:\s*100vh[^}]*width:\s*100vw/s.test(OVERLAY_SRC),
    'viewport-sized root');
});

test('fill box occupies the full margin-adjusted area (100% × 100%)', () => {
  assert.ok(/#text\s*{[^}]*width:\s*100%/s.test(OVERLAY_SRC), 'full width');
  assert.ok(/#text\s*{[^}]*height:\s*100%/s.test(OVERLAY_SRC), 'full height');
});

test('font size auto-fits per message: short text huge, long text wraps + shrinks', () => {
  assert.ok(/function fit\(\)/.test(OVERLAY_SRC), 'fit routine exists');
  assert.ok(/scrollWidth\s*<=\s*el\.clientWidth/.test(OVERLAY_SRC) &&
            /scrollHeight\s*<=\s*el\.clientHeight/.test(OVERLAY_SRC),
    'measures both wrapped height and width against the fill box');
  assert.ok(/while \(lo <= hi\)/.test(OVERLAY_SRC), 'binary search over font sizes');
  assert.ok(/overflow-wrap:\s*anywhere/.test(OVERLAY_SRC), 'long words break instead of overflowing');
  assert.ok(/fitEl\.style\.fontSize = best \+ 'px'/.test(OVERLAY_SRC), 'best size applied');
});

test('re-fits when the browser source is resized or the webfont lands', () => {
  assert.ok(/addEventListener\('resize',\s*fit\)/.test(OVERLAY_SRC), 'resize listener');
  assert.ok(/document\.fonts\.ready/.test(OVERLAY_SRC), 'webfont-ready re-fit');
});

test('transparent background (OBS browser source)', () => {
  assert.ok(/background:\s*transparent/.test(OVERLAY_SRC));
});

test('style matches the current text elements (Inter stack, white, soft shadow)', () => {
  assert.ok(/Inter/.test(OVERLAY_SRC), 'same font family as other overlays');
  assert.ok(/font-weight:\s*800/.test(OVERLAY_SRC), 'weight 800 like the sub-counter counts');
  assert.ok(/color:\s*#ffffff/.test(OVERLAY_SRC), 'white text');
  assert.ok(/text-shadow/.test(OVERLAY_SRC), 'soft legibility shadow over any scene');
});

test('rotation: fade swap + setInterval cadence from rotateMs', () => {
  assert.ok(/setInterval\(advance,\s*rotateMs\)/.test(OVERLAY_SRC), 'timer drives rotation');
  assert.ok(/transition:\s*opacity/.test(OVERLAY_SRC), 'soft fade between messages');
  assert.ok(/\.swap/.test(OVERLAY_SRC), 'swap class toggles the fade');
});

test('overlay listens on the SSE stream for its section', () => {
  assert.ok(/EventSource\('\/sse'\)/.test(OVERLAY_SRC), 'connects to /sse');
  assert.ok(/'onscreen-text'/.test(OVERLAY_SRC), 'filters on its section id');
});

test('empty message list renders nothing (no artifacts)', () => {
  assert.ok(/messages\.length === 0[^;]*;[^}]*el\.textContent = ''/.test(OVERLAY_SRC) ||
            /if \(messages\.length === 0\)/.test(OVERLAY_SRC),
    'empty-list guard clears the element');
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── plugin: dashboard-managed list, persistence ──');
// ═══════════════════════════════════════════════════════════════════════════

test('add/remove/move manage the list and index correctly', () => {
  plugin._resetForTest();
  assert.deepStrictEqual(plugin._addMessage('first'), { ok: true, count: 1 });
  assert.deepStrictEqual(plugin._addMessage('second'), { ok: true, count: 2 });
  assert.deepStrictEqual(plugin._addMessage('third'), { ok: true, count: 3 });
  let p = plugin._payload();
  assert.deepStrictEqual(p.messages, ['first', 'second', 'third']);
  assert.strictEqual(p.index, 2, 'new message becomes the current one');

  // move 'third' up (index 2 → 1)
  assert.deepStrictEqual(plugin._moveMessage(2, -1), { ok: true, count: 3 });
  p = plugin._payload();
  assert.deepStrictEqual(p.messages, ['first', 'third', 'second']);
  assert.strictEqual(p.index, 1, 'pointer follows its message');

  // remove the first entry
  assert.deepStrictEqual(plugin._removeMessage(0), { ok: true, count: 2 });
  p = plugin._payload();
  assert.deepStrictEqual(p.messages, ['third', 'second']);
  assert.ok(p.index >= 0 && p.index < 2, 'index clamped after removal');
});

test('add rejects blank / oversized; remove/move reject bad indices', () => {
  plugin._resetForTest();
  assert.strictEqual(plugin._addMessage('   ').ok, false, 'blank rejected');
  assert.strictEqual(plugin._addMessage(null).ok, false, 'non-string rejected');
  assert.strictEqual(plugin._removeMessage(7).ok, false, 'out-of-range removal rejected');
  assert.strictEqual(plugin._moveMessage(-1, 1).ok, false, 'negative index rejected');
  assert.strictEqual(plugin._moveMessage(0, 1).ok, false, 'moving past the end rejected');
});

test('messages persist in messages.json across a simulated restart', () => {
  plugin._resetForTest();
  plugin._addMessage('persist A');
  plugin._addMessage('persist B');
  assert.ok(fs.existsSync(STATE_PATH), 'messages.json written');
  // simulated restart: fresh in-memory state, disk intact
  plugin._setStateForTest([]);
  const reloaded = plugin._reloadForTest();
  assert.deepStrictEqual(reloaded.messages, ['persist A', 'persist B'],
    'list survives restart');
  assert.ok(typeof reloaded.index === 'number');
});

test('rotation pointer persists too (resume mid-rotation)', () => {
  plugin._resetForTest();
  plugin._addMessage('one');
  plugin._addMessage('two');
  plugin._addMessage('three');
  // advance the pointer (add sets it to the last message; move it)
  plugin._moveMessage(2, -1); // pointer now on 'three' at index 1
  const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  assert.strictEqual(raw.index, 1, 'pointer saved');
  plugin._setStateForTest([]);
  const reloaded = plugin._reloadForTest();
  assert.strictEqual(reloaded.index, 1, 'rotation resumes where it left off');
});

test('plugin registers dashboard widget + actions and its overlay route', () => {
  // registered at require time — assert the source wires them all
  assert.ok(INDEX_SRC.includes("dashboard.registerWidget('onscreen-text'"), 'widget registered');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-add'"), 'add action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-remove'"), 'remove action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-move'"), 'move action');
  assert.ok(INDEX_SRC.includes("overlay.registerSection('onscreen-text'"), 'overlay section');
  assert.ok(INDEX_SRC.includes("overlay.addRoute('/onscreen-text'"), 'standalone OBS route');
});

test('widget render function compiles standalone (browser contract)', () => {
  // Compile the ACTUAL registered render source (what the dashboard ships
  // to the browser), not a regex-extracted copy. The plugin was required
  // above, so its widget is already in the registry.
  const reg = require('../src/dashboard/widget-registry');
  const w = reg._widgetsMap().get('onscreen-text');
  assert.ok(w, 'widget registered in the dashboard registry');
  assert.strictEqual(typeof w.render, 'string');
  let fn;
  try { fn = new Function('return (' + w.render + ')')(); }
  catch (e) { assert.fail(`render does not compile: ${e.message}`); }
  assert.strictEqual(typeof fn, 'function');
  // Smoke-execute with a minimal DOM stub — must not throw on the no-data
  // branch and must clear the badge.
  const badge = { textContent: 'x' };
  const el = { innerHTML: null, querySelectorAll: () => [] };
  fn(null, el, (s) => String(s), { badge });
  assert.strictEqual(badge.textContent, '');
});

test('payload shape: messages + current + rotateMs + count', () => {
  plugin._resetForTest();
  plugin._addMessage('hello');
  const p = plugin._payload();
  assert.deepStrictEqual(
    Object.keys(p).sort(),
    ['count', 'current', 'index', 'messages', 'rotateMs']);
  assert.strictEqual(p.current, 'hello');
  assert.strictEqual(p.count, 1);
});

test('text is escaped when rendered (XSS-safe list entries)', () => {
  plugin._resetForTest();
  plugin._addMessage('<script>alert(1)</script>');
  const p = plugin._payload();
  assert.ok(p.messages[0].includes('<script>'), 'stored verbatim');
  // the widget's render escapes list entries through esc() before insertion
  assert.ok(INDEX_SRC.includes('esc(list[i])'), 'render escapes each message');
});

plugin._resetForTest();

run();
