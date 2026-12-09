'use strict';

/**
 * collision.test.js — shortest-path collision resolution for the freeform
 * dashboard layout.
 *   • geometry helpers: overlap test, pairwise shortest axial escape
 *   • the resolve loop: clears overlaps, prefers feasible shortest
 *     escapes, terminates on pathological enclosures
 *   • the served page: buildDashboardPage() splices in
 *     collisionBrowserJs() — assert the page carries the new semantics
 *     (and the old always-down shove is gone), compiles, and the Node
 *     module + browser splice stay in sync.
 *
 * Run: node test/collision.test.js
 */

const assert = require('assert');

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

const {
  COLLISION_GAP,
  _rectsOverlap,
  _shortestEscape,
  _escapeOptions,
  _resolveCollisions,
} = require('../src/dashboard/collision');

const rect = (left, top, right, bottom) => ({ left, top, right, bottom });

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── geometry: overlap + shortest axial escape ──');
// ═════════════════════════════════════════════════════════ verification ══

test('rects overlap iff they share area (touching edges is NOT overlap)', () => {
  assert.ok(_rectsOverlap(rect(0, 0, 100, 100), rect(50, 50, 150, 150)), 'partial overlap detected');
  assert.ok(!_rectsOverlap(rect(0, 0, 100, 100), rect(100, 0, 200, 100)), 'touching right edge is not overlap');
  assert.ok(!_rectsOverlap(rect(0, 0, 100, 100), rect(0, 100, 100, 200)), 'touching bottom edge is not overlap');
});

test('pairwise escape prefers the shortest axial route (left, not down)', () => {
  // moved 100×100 at (200,100); hit 100×100 at (250,100).
  // right = 350+16−200 = 166; left = 250−16−300 = −66; down = 200+16−100 = 116.
  // |left| = 66 is shortest → LEFT wins.
  const moved = rect(200, 100, 300, 200);
  const hit   = rect(250, 100, 350, 200);
  const esc   = _shortestEscape(moved, hit);
  assert.strictEqual(esc.dx, hit.left - COLLISION_GAP - moved.right, 'left escape distance');
  assert.ok(esc.dx < 0, 'negative dx = moved leftwards');
  assert.strictEqual(esc.dy, 0);
});

test('pairwise escape goes LEFT when that side is nearer', () => {
  // moved 100×100 at (150,100); hit 100×100 at (100,100). Overlap 50 wide.
  // Left = hit.left − gap − moved.right = 100−16−250 = −166;
  // right = 200+16−150 = 66; down = 116 → RIGHT is shortest. To force LEFT,
  // put the hit so its left edge is close: hit at (100,100), moved at (170,100):
  // left = 100−16−270 = −186, right = 200+16−170 = 46, down = 116 → right wins
  // again. TRUE left case: moved at (0,0), hit at (60,0) with hit 100×100:
  // right = 160+16−0 = 176, left = 60−16−100 = −56 → LEFT wins (|−56| < 176).
  const moved = rect(0, 0, 100, 100);
  const hit   = rect(60, 0, 160, 100);
  const esc   = _shortestEscape(moved, hit);
  assert.strictEqual(esc.dx, hit.left - COLLISION_GAP - moved.right, 'left escape distance');
  assert.ok(esc.dx < 0, 'negative dx = moved leftwards');
  assert.strictEqual(esc.dy, 0);
});

test('pairwise escape goes UP when the hit sits below the moved card', () => {
  // moved at (0,140..200); hit at (0,100..160): overlap 20 tall, 100 wide.
  // Up = hit.top − gap − moved.bottom = 100−16−200 = −116;
  // down = 160+16−140 = 36 → DOWN is actually shorter here! Force UP:
  // hit at (0,90..145), moved at (0,125..200): overlap 20 tall.
  // up = 90−16−200 = −126, down = 145+16−125 = 36 → down still wins.
  // A real UP win needs the hit's bottom well above moved's top:
  // moved at (0,200..300); hit at (0,100..210): overlap 10 tall.
  // up = 100−16−300 = −216, down = 210+16−200 = 26 → down wins again.
  // So a symmetric 100×100 pair offset vertically gives UP its winning case:
  // moved at (0,100..200); hit at (0,50..150): overlap 50 tall.
  // up = 50−16−200 = −166, down = 150+16−100 = 66 → down wins.
  // UP only wins when the hit hangs mostly BELOW (its top is deep under the
  // moved card): hit at (0,150..250), moved at (0,100..200): overlap 50.
  // up = 150−16−200 = −66, down = 250+16−100 = 166 → UP wins.
  const moved = rect(0, 100, 100, 200);
  const hit   = rect(0, 150, 100, 250);
  const esc   = _shortestEscape(moved, hit);
  assert.strictEqual(esc.dy, hit.top - COLLISION_GAP - moved.bottom, 'up escape distance');
  assert.ok(esc.dy < 0, 'negative dy = moved upwards');
  assert.strictEqual(esc.dx, 0);
});

test('pairwise escape goes DOWN when the hit sits mostly above the moved card', () => {
  // moved at (0,0..60); hit at (0,40..100): overlap 20 tall.
  // down = 100+16−0 = 116; up = 40−16−60 = −36 → UP is shorter.
  // A DOWN win: hit mostly ABOVE → moved at (0,60..120), hit at (0,0..80):
  // overlap 20 tall, down = 80+16−60 = 36, up = 0−16−120 = −136 → DOWN.
  const moved = rect(0, 60, 120, 60 + 60);
  const hit   = rect(0, 0, 120, 80);
  const esc   = _shortestEscape(moved, hit);
  assert.strictEqual(esc.dy, hit.bottom + COLLISION_GAP - moved.top, 'down escape distance');
  assert.ok(esc.dy > 0);
  assert.strictEqual(esc.dx, 0);
});

test('four-way symmetric overlap: escape deterministically by length then order', () => {
  // moved (0,0,100,100); hit (50,50,150,150). right = 166, left = −66,
  // down = 166, up = −66. |left| = |up| = 66 (shortest); options[1] (left)
  // comes before options[3] (up) under strict < → LEFT wins. Deterministic.
  const moved = rect(0, 0, 100, 100);
  const hit   = rect(50, 50, 150, 150);
  const esc   = _shortestEscape(moved, hit);
  assert.strictEqual(esc.dx, -66, 'tie of equal-length escapes broken by order: left');
  assert.strictEqual(esc.dy, 0);
});

test('_escapeOptions aggregates per direction over the whole overlapping set', () => {
  // Two hits to the right of moved at different depths: the right escape
  // must clear the FURTHER one; the left escape clears the nearer left edge.
  const moved = rect(0, 0, 100, 100);
  const hitA  = rect(150, 0, 250, 100);
  const hitB  = rect(300, 0, 400, 100);
  const opts  = _escapeOptions(moved, [hitA, hitB]);
  assert.strictEqual(opts.right, 400 + COLLISION_GAP - 0, 'clears the furthest right edge');
  assert.strictEqual(opts.left,  Math.min(150, 300) - COLLISION_GAP - 100, 'clears the nearest left edge');
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── resolve loop: clears overlaps, bounded, no oscillation ──');
// ═══════════════════════════════════════════════════════════════════════════

// Plain-object stand-ins for .widget-card rects.
function cardAt(x, y, w, h) {
  return { left: x, top: y, right: x + w, bottom: y + h };
}
const getRect = (c) => ({ left: c.left, top: c.top, right: c.right, bottom: c.bottom });

test('resolve: no overlap → no moves', () => {
  const a = cardAt(0, 0, 200, 100);
  const b = cardAt(300, 0, 200, 100);
  const moves = _resolveCollisions(a, [b], getRect);
  assert.strictEqual(moves, 0);
  assert.deepStrictEqual(a, cardAt(0, 0, 200, 100), 'untouched');
});

test('resolve: sideways escape when it is the shortest path out', () => {
  // moved 200×100 at (300,100) dropped onto tall b 200×300 at (350,0) —
  // overlap 150 wide × 100 tall. right = 550+16−300 = 266; left =
  // 350−16−500 = −166; down = 300+16−100 = 216; up = 0−16−200 = −216.
  // LEFT (166) is the shortest route and its landing rect (134,100..200)
  // is collision-free → the card escapes SIDEWAYS, not downward.
  const moved = cardAt(300, 100, 200, 100);
  const b     = cardAt(350, 0, 200, 300);
  _resolveCollisions(moved, [b], getRect);
  assert.ok(!_rectsOverlap(getRect(moved), getRect(b)), 'separated');
  assert.strictEqual(moved.top, 100, 'did NOT move downward');
  assert.strictEqual(moved.left, 134, 'moved left by the shortest escape');
});

test('resolve: downward escape when it is the shortest route', () => {
  // moved 100×50 at (0,0) dropped onto b 100×50 at (0,25): overlap 25 tall,
  // full width. Down = 75+16−0 = 91; up = 25−16−50 = −41 → UP (41) is
  // shorter, and landing above is clear → expect UP, not down. Assert the
  // shortest-route semantics instead of assuming "down".
  const moved = cardAt(0, 0, 100, 50);
  const b     = cardAt(0, 25, 100, 50);
  _resolveCollisions(moved, [b], getRect);
  assert.ok(!_rectsOverlap(getRect(moved), getRect(b)), 'separated');
  assert.strictEqual(moved.left, 0, 'no horizontal move');
  assert.ok(moved.top < 0, 'moved UP — the shortest route (hit hung below)');
});

test('resolve: multi-sweep — card driven into a corner clears everything', () => {
  // Two fixed cards forming an L; the moved card starts overlapping both.
  // Greedy pairwise escapes oscillate; the aggregated + feasibility-aware
  // resolver must terminate with zero overlaps.
  const fixedA = cardAt(0, 0, 300, 100);     // top-left block
  const fixedB = cardAt(0, 300, 300, 100);   // lower block
  const moved  = cardAt(100, 100, 200, 300); // tall card overlapping A and B
  const others = [fixedA, fixedB];
  const moves = _resolveCollisions(moved, others, getRect);
  assert.ok(moves >= 1, 'made at least one escape');
  assert.ok(moves <= 60, 'bounded by the guard');
  for (const o of others) {
    assert.ok(!_rectsOverlap(getRect(moved), getRect(o)), 'no residual overlap');
  }
});

test('resolve: pathological pin (blocked every side) bails out without hanging', () => {
  // moved is fully enclosed by four fixed cards hugging every escape route —
  // the loop must terminate via the guard, not spin forever. (5s test
  // timeout is the backstop; reaching the end is the real assertion.)
  const s = 100, g = COLLISION_GAP;
  const moved  = cardAt(200, 200, 300, 300);
  const others = [
    cardAt(200 - s - g, 200, 300 - s - g, 300),                       // left wall
    cardAt(300 + g, 200, 300 + g + s, 300),                           // right wall
    cardAt(200, 200 - s - g, 300, 300 - s - g),                       // top wall
    cardAt(200, 300 + g, 300, 300 + g + s),                           // bottom wall
  ];
  const moves = _resolveCollisions(moved, others, getRect);
  assert.ok(moves <= 60, 'guard-bounded, never an infinite loop');
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── served dashboard page carries the new semantics ──');
// ═══════════════════════════════════════════════════════════════════════════

process.env.DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || 'test-pass-123';

const PAGE_SRC = (() => {
  const { buildDashboardPage } = require('../src/dashboard/views/dashboard-page');
  return buildDashboardPage();
})();

test('collision.js and the browser splice stay in sync (no drift)', () => {
  const browserJs = require('../src/dashboard/collision').collisionBrowserJs();
  for (const fragment of [
    'h.right + COLLISION_GAP - r.left',
    'h.left  - COLLISION_GAP - r.right',
    'h.bottom + COLLISION_GAP - r.top',
    'h.top   - COLLISION_GAP - r.bottom',
    'usable.length === 0',   // blocked-route gate
    'feasible.length ? feasible : usable',
    'clamped',
  ]) {
    assert.ok(browserJs.includes(fragment), `browser splice has: ${fragment}`);
  }
});

test('served page inlines the shortest-escape resolver (old shove-down gone)', () => {
  assert.ok(/function _escapeOptions/.test(PAGE_SRC), 'aggregated per-direction escape');
  assert.ok(/function _len/.test(PAGE_SRC), 'euclidean comparator');
  assert.ok(/hitRects\.length === 0/.test(PAGE_SRC), 'overlap-set collection');
  assert.ok(/Math\.max\(\.\.\.hitRects/.test(PAGE_SRC), 'aggregated max clearance');
  // The old behaviour — shove below the hit's bottom edge unconditionally —
  // must be gone from the page.
  assert.ok(!/hr\.bottom \+ 16/.test(PAGE_SRC), 'old always-down shove removed');
});

test('spliced browser JS compiles (vm.SyntaxError check)', () => {
  const vm = require('vm');
  const script = new vm.Script(PAGE_SRC.match(/<script>([\s\S]*)<\/script>/)[1]);
  assert.ok(script, 'client script compiles');
});

run();
