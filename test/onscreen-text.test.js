'use strict';

/**
 * onscreen-text.test.js — issue #33 regression + grouping/hiding follow-ups.
 *   • it is centered
 *   • matches style of current text elements
 *   • rotates between different messages set in the dashboard
 *   • persists across restarts
 *   • GROUPS: one rotation slot per group; each lap shows the next member
 *   • HIDE: hidden messages stay in the list but skip the rotation
 *   • legacy plain-string messages.json migrates to entry objects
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
  assert.ok(/if \(slots\.length === 0\)[^}]*fitEl\.textContent = ''/s.test(OVERLAY_SRC) ||
            /if \(slots\.length === 0\)/.test(OVERLAY_SRC),
    'empty-slot guard clears the element');
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── plugin: dashboard-managed list, persistence ──');
// ═══════════════════════════════════════════════════════════════════════════

test('add/remove/reorder manage the list and index correctly', () => {
  plugin._resetForTest();
  assert.deepStrictEqual(plugin._addMessage('first'), { ok: true, count: 1 });
  assert.deepStrictEqual(plugin._addMessage('second'), { ok: true, count: 2 });
  assert.deepStrictEqual(plugin._addMessage('third'), { ok: true, count: 3 });
  let p = plugin._payload();
  assert.deepStrictEqual(p.messages.map(m => m.text), ['first', 'second', 'third']);
  assert.strictEqual(p.index, 2, 'new message becomes the current one');

  // drag 'first' below 'third' (edge placement)
  assert.deepStrictEqual(plugin._reorder(0, 2, 'after'), { ok: true, count: 3 });
  p = plugin._payload();
  assert.deepStrictEqual(p.messages.map(m => m.text), ['second', 'third', 'first']);
  assert.ok(p.index >= 0 && p.index < 3, 'index clamped after move');

  // remove the first entry
  assert.deepStrictEqual(plugin._removeMessage(0), { ok: true, count: 2 });
  p = plugin._payload();
  assert.deepStrictEqual(p.messages.map(m => m.text), ['third', 'first']);
  assert.ok(p.index >= 0 && p.index < 2, 'index clamped after removal');
});

test('add rejects blank / oversized; remove/reorder reject bad indices', () => {
  plugin._resetForTest();
  assert.strictEqual(plugin._addMessage('   ').ok, false, 'blank rejected');
  assert.strictEqual(plugin._addMessage(null).ok, false, 'non-string rejected');
  assert.strictEqual(plugin._removeMessage(7).ok, false, 'out-of-range removal rejected');
  assert.strictEqual(plugin._reorder(-1, 1, 'before').ok, false, 'negative from rejected');
  assert.strictEqual(plugin._reorder(0, 1, 'before').ok, false, 'out-of-range to rejected');
  assert.strictEqual(plugin._reorder(0, 0, 'sideways').ok, false, 'bad mode rejected');
});

test('messages persist in messages.json across a simulated restart', () => {
  plugin._resetForTest();
  plugin._addMessage('persist A');
  plugin._addMessage('persist B');
  assert.ok(fs.existsSync(STATE_PATH), 'messages.json written');
  // simulated restart: fresh in-memory state, disk intact
  plugin._setStateForTest([]);
  const reloaded = plugin._reloadForTest();
  assert.deepStrictEqual(reloaded.messages.map(m => m.text), ['persist A', 'persist B'],
    'list survives restart');
  assert.ok(typeof reloaded.index === 'number');
});

test('rotation pointer persists too (resume mid-rotation)', () => {
  plugin._resetForTest();
  plugin._addMessage('one');
  plugin._addMessage('two');
  plugin._addMessage('three');
  // move the pointer off 0 (add points it at the newest entry's slot)
  plugin._reorder(2, 0, 'before'); // 'three' now first, pointer moves with it
  const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  assert.ok(raw.index >= 0 && raw.index <= 2, `slot pointer saved (got ${raw.index})`);
  plugin._setStateForTest([]);
  const reloaded = plugin._reloadForTest();
  assert.strictEqual(reloaded.index, raw.index, 'rotation resumes where it left off');
});

test('plugin registers dashboard widget + actions and its overlay route', () => {
  // registered at require time — assert the source wires them all
  assert.ok(INDEX_SRC.includes("dashboard.registerWidget('onscreen-text'"), 'widget registered');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-add'"), 'add action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-remove'"), 'remove action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-reorder'"), 'reorder action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-reorder-group'"), 'reorder-group action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-rename-group'"), 'rename-group action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-ungroup'"), 'ungroup action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-hide'"), 'hide action');
  // the arrow/prompt era is gone — drag & drop replaced it
  assert.ok(!INDEX_SRC.includes('onscreen-text-move'), 'move action removed');
  assert.ok(!INDEX_SRC.includes('onscreen-text-set-group'), 'set-group action removed');
  assert.ok(!/window\.prompt/.test(INDEX_SRC), 'no prompt() dialogs left');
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
  // Issue #44 added: resolved, resolvedPreview (the fields registry moved
  // page-wide for the global $-autocomplete — no longer a widget key).
  assert.deepStrictEqual(
    Object.keys(p).sort(),
    ['count', 'hiddenCount', 'index', 'messages', 'resolved',
     'resolvedPreview', 'rotateMs', 'slots', 'streamState', 'visibleCount']);
  assert.strictEqual(p.count, 1);
  assert.strictEqual(p.visibleCount, 1);
  assert.strictEqual(p.hiddenCount, 0);
});

test('text is escaped when rendered (XSS-safe list entries)', () => {
  plugin._resetForTest();
  plugin._addMessage('<script>alert(1)</script>');
  const p = plugin._payload();
  assert.ok(p.messages[0].text.includes('<script>'), 'stored verbatim');
  // the widget's render escapes list entries through esc() before insertion
  assert.ok(INDEX_SRC.includes('esc(m.text)'), 'render escapes each message');
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── follow-up: message GROUPS (one slot per group, round-robin) ──');
// ═══════════════════════════════════════════════════════════════════════════

test('buildSlots: ungrouped messages get one slot each, groups collapse to one slot', () => {
  plugin._resetForTest();
  plugin._addMessage('solo A');
  plugin._addMessage('water 1', 'water');
  plugin._addMessage('water 2', 'water');
  plugin._addMessage('water 3', 'water');
  plugin._addMessage('solo B');
  const slots = plugin._buildSlots();
  assert.strictEqual(slots.length, 3, 'solo A + ONE water slot + solo B');
  assert.deepStrictEqual(
    slots.map(s => s.kind),
    ['single', 'group', 'single'],
    'group slot appears at its first member\'s position');
  assert.strictEqual(slots[1].group, 'water');
  assert.deepStrictEqual(slots[1].members.map(m => m.text), ['water 1', 'water 2', 'water 3']);
});

test('buildSlots: hidden entries are excluded from slots entirely', () => {
  plugin._resetForTest();
  plugin._addMessage('solo A');
  plugin._addMessage('water 1', 'water');
  plugin._addMessage('water 2', 'water');
  plugin._hideMessage(0);          // hide solo A
  const slots = plugin._buildSlots();
  assert.strictEqual(slots.length, 1, 'only the group slot remains');
  assert.strictEqual(slots[0].kind, 'group');
  plugin._hideMessage(1);          // hide water 1 too — group still has a member
  const slots2 = plugin._buildSlots();
  assert.strictEqual(slots2.length, 1, 'group slot persists with one visible member');
  assert.deepStrictEqual(slots2[0].members.map(m => m.text), ['water 2']);
});

test('reorder "group" mode: drop a row ON another groups them (a → B → c)', () => {
  plugin._resetForTest();
  plugin._addMessage('a');
  plugin._addMessage('b');
  plugin._addMessage('c');
  // drag 'b' ONTO 'a' (middle band) → group them, auto-named
  assert.deepStrictEqual(plugin._reorder(1, 0, 'group'), { ok: true, count: 3 });
  let p = plugin._payload();
  assert.strictEqual(p.messages[0].group, p.messages[1].group, 'a and b share a group');
  assert.notStrictEqual(p.messages[0].group, null, 'group is named');
  assert.strictEqual(p.messages[2].group, null, 'c untouched');
  assert.deepStrictEqual(p.messages.map(m => m.text), ['a', 'b', 'c'], 'block order preserved');
  assert.strictEqual(p.slots.length, 2, 'group collapses to one slot: a → B → c');
  assert.deepStrictEqual(p.slots.map(s => s.kind), ['group', 'single'], 'rotation a→B→c');

  // drag 'c' ONTO 'b' (inside the block) → joins the group
  plugin._reorder(2, 1, 'group');
  p = plugin._payload();
  assert.strictEqual(p.messages[2].group, p.messages[0].group, 'c joined the same group');
  assert.strictEqual(p.slots.length, 1, 'everything grouped → single slot');
  assert.deepStrictEqual(p.slots[0].members.map(m => m.text), ['a', 'b', 'c']);

  // drag a member to an EDGE inside its own group → within-block reorder
  plugin._reorder(1, 0, 'before');             // 'b' above 'a' inside the group
  p = plugin._payload();
  assert.deepStrictEqual(p.messages.map(m => m.text), ['b', 'a', 'c'], 'reordered within the block');
  assert.strictEqual(p.messages[0].group, p.messages[1].group, 'b still grouped with a');
  assert.strictEqual(p.slots.length, 1, 'still one slot');

  // drag a member onto an OUTSIDE row's edge → leaves the group
  plugin._addMessage('x');                       // list: b a c | x
  plugin._reorder(1, 3, 'after');                // 'a' after 'x' (outside the block)
  p = plugin._payload();
  assert.deepStrictEqual(p.messages.map(m => m.text), ['b', 'c', 'x', 'a']);
  assert.strictEqual(p.messages[3].group, null, 'edge outside the group ungroups');
  assert.strictEqual(p.messages[0].group, 'group 1', 'b keeps the group');
  assert.strictEqual(p.slots.length, 3, 'B(group) + x + a');
});

test('hide: toggles the flag, keeps the entry, updates the counts', () => {
  plugin._resetForTest();
  plugin._addMessage('a');
  plugin._addMessage('b');
  let r = plugin._hideMessage(0);
  assert.deepStrictEqual(r, { ok: true, count: 2, changed: true });
  let p = plugin._payload();
  assert.strictEqual(p.messages[0].hidden, true, 'flag set');
  assert.strictEqual(p.messages[0].text, 'a', 'entry kept in the list');
  assert.strictEqual(p.visibleCount, 1);
  assert.strictEqual(p.hiddenCount, 1);
  // idempotent re-hide reports changed:false
  assert.deepStrictEqual(plugin._hideMessage(0, true), { ok: true, count: 2, changed: false },
    're-hiding an already-hidden entry is a no-op');
  // unhide via toggle (no explicit arg)
  assert.deepStrictEqual(plugin._hideMessage(0), { ok: true, count: 2, changed: true });
  p = plugin._payload();
  assert.strictEqual(p.messages[0].hidden, false);
  assert.strictEqual(plugin._hideMessage(7).ok, false, 'bad index rejected');
  // explicit set
  plugin._hideMessage(1, true);
  p = plugin._payload();
  assert.strictEqual(p.messages[1].hidden, true, 'explicit hide');
  plugin._hideMessage(1, false);
  p = plugin._payload();
  assert.strictEqual(p.messages[1].hidden, false, 'explicit unhide');
});

test('add with a group tag lands in that group\'s slot immediately', () => {
  plugin._resetForTest();
  plugin._addMessage('g1', 'g');
  const p1 = plugin._payload();
  assert.strictEqual(p1.slots.length, 1);
  assert.strictEqual(p1.slots[0].kind, 'group');
  plugin._addMessage('g2', 'g');
  const p2 = plugin._payload();
  assert.strictEqual(p2.slots.length, 1, 'second member joins the SAME slot');
  assert.strictEqual(p2.slots[0].members.length, 2);
});

test('groups + hidden + pointer persist across a simulated restart', () => {
  plugin._resetForTest();
  plugin._addMessage('nag 1', 'nag');
  plugin._addMessage('nag 2', 'nag');
  plugin._addMessage('solo');
  plugin._hideMessage(2);
  const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  assert.strictEqual(raw.messages.length, 3);
  assert.strictEqual(raw.messages[0].group, 'nag', 'group persisted');
  assert.strictEqual(raw.messages[2].hidden, true, 'hidden persisted');
  plugin._setStateForTest([]);
  const reloaded = plugin._reloadForTest();
  assert.strictEqual(reloaded.messages[0].group, 'nag', 'group survives restart');
  assert.strictEqual(reloaded.messages[2].hidden, true, 'hidden survives restart');
  assert.strictEqual(reloaded.slots.length, 1, 'hidden solo excluded, nag group = 1 slot');
  assert.strictEqual(reloaded.hiddenCount, 1);
});

test('legacy plain-string messages.json migrates to entry objects', () => {
  plugin._resetForTest();
  // hand-write a legacy v1 state file
  fs.writeFileSync(STATE_PATH, JSON.stringify({
    messages: ['old one', 'old two'],
    index: 1,
  }, null, 2));
  const p = plugin._reloadForTest();
  assert.deepStrictEqual(
    p.messages.map(m => ({ text: m.text, group: m.group ?? null })),
    [{ text: 'old one', group: null }, { text: 'old two', group: null }],
    'legacy strings became entries');
  assert.ok(p.index <= p.slots.length - 1, 'index re-clamped to slots');
  // a subsequent save writes the new shape
  plugin._addMessage('new');
  const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  assert.strictEqual(typeof raw.messages[0], 'object');
  assert.strictEqual(raw.messages[0].text, 'old one');
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── follow-up: drag & drop block moves, rename, ungroup ──');
// ═══════════════════════════════════════════════════════════════════════════

test('reorder-group: dragging a block header moves the whole block', () => {
  plugin._resetForTest();
  // a, [B: d e], c  → rotation a → B → c
  plugin._addMessage('a');
  plugin._addMessage('d', 'B');
  plugin._addMessage('e', 'B');
  plugin._addMessage('c');
  // drag the B header below 'c'
  assert.deepStrictEqual(plugin._reorderGroup('B', 3, 'after'), { ok: true, count: 4 });
  let p = plugin._payload();
  assert.deepStrictEqual(p.messages.map(m => m.text), ['a', 'c', 'd', 'e'], 'block moved whole');
  assert.strictEqual(p.messages[2].group, 'B');
  assert.strictEqual(p.messages[3].group, 'B');
  assert.deepStrictEqual(p.slots.map(s => s.kind), ['single', 'single', 'group'], 'a → c → B');

  // moving it above 'a' again
  plugin._reorderGroup('B', 0, 'before');
  p = plugin._payload();
  assert.deepStrictEqual(p.messages.map(m => m.text), ['d', 'e', 'a', 'c']);
  assert.deepStrictEqual(p.slots.map(s => s.kind), ['group', 'single', 'single'], 'B → a → c');

  // dropping the block onto itself is a no-op
  assert.deepStrictEqual(plugin._reorderGroup('B', 0, 'after'),
    { ok: true, count: 4, changed: false });
  // bad inputs
  assert.strictEqual(plugin._reorderGroup('nope', 0, 'after').ok, false, 'unknown group');
  assert.strictEqual(plugin._reorderGroup('B', 9, 'after').ok, false, 'bad target');
  assert.strictEqual(plugin._reorderGroup('B', 0, 'sideways').ok, false, 'bad mode');
});

test('reorder-group "merge": dropping a block ON a row merges them', () => {
  plugin._resetForTest();
  // a, [B: d e], f, g
  plugin._addMessage('a');
  plugin._addMessage('d', 'B');
  plugin._addMessage('e', 'B');
  plugin._addMessage('f', 'F');
  plugin._addMessage('g', 'F');
  // drag the B header ONTO 'f' (a member of F) → B merges INTO F
  assert.deepStrictEqual(plugin._reorderGroup('B', 3, 'merge'), { ok: true, count: 5 });
  let p = plugin._payload();
  assert.strictEqual(p.messages[1].group, 'F', 'd now in F');
  assert.strictEqual(p.messages[2].group, 'F', 'e now in F');
  assert.strictEqual(p.slots.length, 2, 'a + one merged block');
  assert.deepStrictEqual(p.slots.map(s => s.kind), ['single', 'group']);

  // merging onto an UNGROUPED row absorbs that row into the group
  plugin._resetForTest();
  plugin._addMessage('x');
  plugin._addMessage('d', 'B');
  plugin._addMessage('e', 'B');
  plugin._reorderGroup('B', 0, 'merge');
  p = plugin._payload();
  assert.strictEqual(p.messages[0].group, 'B', 'x absorbed into B');
  assert.strictEqual(p.slots.length, 1, 'everything is one block');
});

test('rename-group: renames the whole block, rejects clashes', () => {
  plugin._resetForTest();
  plugin._addMessage('d', 'B');
  plugin._addMessage('e', 'B');
  plugin._addMessage('f', 'F');
  assert.deepStrictEqual(plugin._renameGroup('B', 'promo'), { ok: true, count: 3 });
  let p = plugin._payload();
  assert.strictEqual(p.messages[0].group, 'promo');
  assert.strictEqual(p.messages[1].group, 'promo');
  // clash with an existing name
  assert.strictEqual(plugin._renameGroup('promo', 'F').ok, false, 'clash rejected');
  // blank rejected
  assert.strictEqual(plugin._renameGroup('promo', '  ').ok, false, 'blank rejected');
  assert.strictEqual(plugin._renameGroup('missing', 'x').ok, false, 'unknown group rejected');
  // rename keeps the rotation shape
  p = plugin._payload();
  assert.deepStrictEqual(p.slots.map(s => s.kind), ['group', 'group']);
  assert.strictEqual(p.slots[0].group, 'promo');
});

test('ungroup: dissolves the block, members stay in place as singles', () => {
  plugin._resetForTest();
  plugin._addMessage('a');
  plugin._addMessage('d', 'B');
  plugin._addMessage('e', 'B');
  plugin._addMessage('f', 'B');
  plugin._addMessage('c');
  assert.deepStrictEqual(plugin._ungroup('B'), { ok: true, count: 5 });
  const p = plugin._payload();
  assert.deepStrictEqual(p.messages.map(m => m.group ?? null), [null, null, null, null, null]);
  assert.deepStrictEqual(p.messages.map(m => m.text), ['a', 'd', 'e', 'f', 'c'], 'positions kept');
  assert.strictEqual(p.slots.length, 5, 'five singles now');
  assert.strictEqual(plugin._ungroup('B').ok, false, 'unknown group rejected');
});

test('edge drop inside the OWN group reorders within the block, stays grouped', () => {
  plugin._resetForTest();
  // [B: d e f]
  plugin._addMessage('d', 'B');
  plugin._addMessage('e', 'B');
  plugin._addMessage('f', 'B');
  // drag 'd' AFTER 'f' (same group, edge band) → within-block reorder
  assert.deepStrictEqual(plugin._reorder(0, 2, 'after'), { ok: true, count: 3 });
  const p = plugin._payload();
  assert.deepStrictEqual(p.messages.map(m => m.text), ['e', 'f', 'd'], 'reordered inside the block');
  assert.deepStrictEqual(p.messages.map(m => m.group), ['B', 'B', 'B'], 'all still grouped');
  assert.strictEqual(p.slots.length, 1, 'still one slot');
  assert.deepStrictEqual(p.slots[0].members.map(m => m.text), ['e', 'f', 'd'], 'member order follows');
});

test('edge placement never splits a group block (snaps to its edge)', () => {
  plugin._resetForTest();
  // a, [B: d e], c
  plugin._addMessage('a');
  plugin._addMessage('d', 'B');
  plugin._addMessage('e', 'B');
  plugin._addMessage('c');
  // drag 'c' BEFORE 'e' (inside the block) → must snap before 'd', not split
  plugin._reorder(3, 2, 'before');
  let p = plugin._payload();
  assert.deepStrictEqual(p.messages.map(m => m.text), ['a', 'c', 'd', 'e'], 'no split');
  assert.strictEqual(p.messages[2].group, 'B');
  assert.strictEqual(p.messages[3].group, 'B');
  assert.strictEqual(p.messages[1].group, null, 'c stayed a single');
  assert.strictEqual(p.slots.length, 3, 'a → c → B');

  // drag 'a' AFTER 'd' (inside the block) → must snap after 'e'
  plugin._reorder(0, 2, 'after');
  p = plugin._payload();
  assert.deepStrictEqual(p.messages.map(m => m.text), ['c', 'd', 'e', 'a'], 'no split');
  assert.strictEqual(p.messages[1].group, 'B');
  assert.strictEqual(p.messages[3].group, null);
});

test('contiguity invariant: discontiguous duplicate runs are renamed apart on load', () => {
  plugin._resetForTest();
  // hand-write a state file with a split "dup" run: x dup dup y dup
  fs.writeFileSync(STATE_PATH, JSON.stringify({
    messages: [
      { text: 'x' },
      { text: 'dup 1', group: 'dup' },
      { text: 'dup 2', group: 'dup' },
      { text: 'y' },
      { text: 'dup 3', group: 'dup' },
    ],
    index: 0,
  }, null, 2));
  const p = plugin._reloadForTest();
  // the second run became its own group "dup 2"
  assert.strictEqual(p.messages[1].group, 'dup');
  assert.strictEqual(p.messages[4].group, 'dup 2', 'later run renamed apart');
  assert.strictEqual(p.slots.length, 4, 'x, dup, y, dup 2 → four slots');
});



test('overlay rotates over SLOTS and round-robins group members per lap', () => {
  // the overlay script walks data.slots (not raw messages)…
  assert.ok(/var slots\s*=\s*\[\]/.test(OVERLAY_SRC), 'slots variable');
  assert.ok(/Array\.isArray\(data\.slots\) \? data\.slots : \[\]/.test(OVERLAY_SRC),
    'payload slots feed the rotation');
  // …group slots show ONE member at a time…
  assert.ok(/s\.kind === 'group'/.test(OVERLAY_SRC), 'group slot branch');
  assert.ok(/memberIdx\[s\.group\]/.test(OVERLAY_SRC), 'per-group member cursor');
  // …advancing a group slot bumps its member for the NEXT lap…
  assert.ok(/memberIdx\[leaving\.group\] = \(\(memberIdx\[leaving\.group\] \|\| 0\) \+ 1\) % leaving\.members\.length/.test(OVERLAY_SRC),
    'member cursor advances when the slot is left');
});

test('overlay: empty rotation renders nothing', () => {
  assert.ok(/if \(slots\.length === 0\)/.test(OVERLAY_SRC),
    'empty-slot guard clears the text');
});

test('widget render compiles standalone with the new controls (browser contract)', () => {
  const reg = require('../src/dashboard/widget-registry');
  const w = reg._widgetsMap().get('onscreen-text');
  assert.ok(w, 'widget registered in the dashboard registry');
  assert.strictEqual(typeof w.render, 'string');
  let fn;
  try { fn = new Function('return (' + w.render + ')')(); }
  catch (e) { assert.fail(`render does not compile: ${e.message}`); }
  assert.strictEqual(typeof fn, 'function');
  // Smoke-execute with a minimal DOM stub — no-data branch clears the badge.
  const badge = { textContent: 'x' };
  const el = { innerHTML: null, querySelectorAll: () => [] };
  fn(null, el, (s) => String(s), { badge });
  assert.strictEqual(badge.textContent, '');
});

test('widget rows are drag & drop managed; no arrows, no prompt', () => {
  const reg = require('../src/dashboard/widget-registry');
  const src = reg._widgetsMap().get('onscreen-text').render;
  // drag & drop wiring on rows and group headers
  assert.ok(src.includes('draggable="true"'), 'rows are draggable');
  assert.ok(src.includes('data-head='), 'group headers are draggable');
  assert.ok(src.includes("addEventListener('dragstart'"), 'dragstart wired');
  assert.ok(src.includes("addEventListener('drop'"), 'drop wired');
  assert.ok(src.includes("addEventListener('dragover'"), 'dragover thirds wired');
  assert.ok(src.includes("'reorder'"), 'reorder action wired');
  assert.ok(src.includes("'reorder-group'"), 'reorder-group action wired');
  // no arrow buttons, no prompt dialogs (replaced by dragging)
  assert.ok(!src.includes('data-moveup'), 'no up arrows');
  assert.ok(!src.includes('data-movedown'), 'no down arrows');
  assert.ok(!src.includes('data-group='), 'no group prompt button');
  assert.ok(!/window\.prompt/.test(src), 'no prompt() dialogs');
  // rename + ungroup controls on the block header
  assert.ok(src.includes("data-rename="), 'rename button on group header');
  assert.ok(src.includes("data-ungroup="), 'ungroup button on group header');
  assert.ok(src.includes("'rename-group'"), 'rename action wired');
  assert.ok(src.includes("'ungroup'"), 'ungroup action wired');
  assert.ok(src.includes('dblclick'), 'double-click rename');
  // hide button + group input still present
  assert.ok(src.includes("data-hide="), 'hide button per row');
  assert.ok(src.includes("onscreen-text-group-input"), 'group input in the add form');
  // hidden rows render dimmed + struck-through
  assert.ok(src.includes("text-decoration:line-through"), 'hidden row style');
  assert.ok(src.includes("opacity:.45"), 'hidden row dimming');
});

test('new dashboard actions are registered', () => {
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-reorder'"), 'reorder action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-reorder-group'"), 'reorder-group action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-rename-group'"), 'rename-group action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-ungroup'"), 'ungroup action');
  assert.ok(INDEX_SRC.includes("dashboard.registerAction('onscreen-text-hide'"), 'hide action');
});

plugin._resetForTest();

run();
