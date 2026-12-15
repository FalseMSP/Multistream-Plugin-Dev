'use strict';

/**
 * sub-wheel-seamless-loop.test.js — "clear jump when it loops" follow-up.
 *
 * The jump had two independent sources:
 *   1. SEAM MATH — the strip carried `padding: 1vh 0` and a flex `gap`, with
 *      the two list copies as bare children. translateY(-50%) moves by half
 *      the STRIP height, which is (copy×2 + padding) — NOT one copy. At wrap
 *      the list snapped by (padding − gap/2) ≈ 0.78vh and the strip's own
 *      padding read as a blank pause. Fix: the strip carries NOTHING; each
 *      .copy wrapper owns the rhythm (gap between members, padding-bottom
 *      == gap) so strip height is exactly copy × 2.
 *   2. PERIODIC RESTART — the no-op guard hashed `updatedAt` into the
 *      render signature. The 30 s safety-net re-push always stamps a fresh
 *      `updatedAt` (Date.now()), so the guard never skipped: the strip was
 *      rebuilt and the CSS animation RESTARTED from the top every 30 s —
 *      a mid-scroll jump even with a static member list. Fix: signature is
 *      the member list only; the phase is additionally carried across
 *      genuine membership changes so even real updates don't snap.
 *
 * Run: node test/sub-wheel-seamless-loop.test.js
 */

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
async function run() {
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log('  ok  ' + t.name);
    } catch (err) {
      failed++;
      console.log('  FAIL ' + t.name);
      console.log('       ' + (err.message ?? err));
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

const HTML = fs.readFileSync(
  path.resolve(__dirname, '..', 'src/plugins/sub-wheel/overlay.html'), 'utf8');

console.log('── seam math: strip height == exactly one copy ──');

test('the strip carries no padding/gap of its own', () => {
  const strip = HTML.match(/\.strip\s*{([^}]*)}/)?.[1] ?? '';
  assert.ok(!/padding/.test(strip), '.strip must not carry padding (breaks -50% math)');
  assert.ok(!/gap/.test(strip), '.strip must not carry gap (breaks -50% math)');
  assert.ok(/animation:\s*wheel-scroll/.test(strip), 'strip still runs the scroll animation');
});

test('each copy owns the rhythm: intra-gap plus an identical trailing pad', () => {
  const copy = HTML.match(/\.copy\s*{([^}]*)}/)?.[1] ?? '';
  assert.ok(/display:\s*flex/.test(copy) && /flex-direction:\s*column/.test(copy),
    'copy is a flex column');
  const gap  = copy.match(/gap:\s*([\d.]+)vh/)?.[1];
  const pad  = copy.match(/padding:\s*[^;]*?\b0\s+([\d.]+)vh\b[^;]*?0\s*$/m)?.[1]
    ?? copy.match(/padding:\s*0\s+([\d.]+)vh/)?.[1]
    ?? copy.match(/padding:\s*([^;]+);/)?.[1];
  assert.ok(gap, 'copy declares a gap');
  // trailing clearance must equal the gap for uniform seam rhythm
  const padVal = (copy.match(/padding:\s*[^;]*?([\d.]+)vh[^;]*;/) ?? [])[1];
  assert.ok(padVal, `copy declares a trailing padding (${pad})`);
  assert.strictEqual(parseFloat(padVal), parseFloat(gap),
    `trailing padding (${padVal}vh) == gap (${gap}vh) — uniform rhythm at the seam`);
});

test('the two copies are the strip\'s only children (no stray text nodes)', () => {
  // The innerHTML template must inject the copies back-to-back inside one
  // assignment — any interpolation whitespace between them would add a
  // text node to the flex column and break strip == copy × 2.
  assert.ok(HTML.includes('`<div class="copy">${one}</div><div class="copy">${one}</div>`'),
    'both copies injected in one back-to-back innerHTML run');
});

test('keyframes unchanged: -50% → 0 top-down wrap', () => {
  assert.ok(/@keyframes\s+wheel-scroll\s*{\s*from\s*{\s*transform:\s*translateY\(-50%\)/.test(HTML),
    'starts at -50% (one copy above view)');
  assert.ok(/to\s*{\s*transform:\s*translateY\(0\)/.test(HTML),
    'ends at 0 — and 0 ≡ -50% visually when the seam is exact');
});

console.log('── periodic restart: 30 s no-op pushes must not rebuild ──');

test('render signature EXCLUDES updatedAt (the safety net is a true no-op)', () => {
  assert.ok(HTML.includes('const sig = JSON.stringify(payload.members);'),
    'signature is the member list only');
  assert.ok(!HTML.includes('JSON.stringify(payload.members) + \':\' + payload.updatedAt'),
    'old updatedAt-in-signature guard is gone');
});

test('empty state also records the signature (list can empty→refill without ghosts)', () => {
  const m = /if\s*\(!payload\.members\.length\)\s*{[\s\S]*?lastPayload\s*=\s*sig;/.exec(HTML);
  assert.ok(m, 'empty branch stores lastPayload');
});

console.log('── genuine membership changes keep the scroll position ──');

test('position carry: reads the old strip\'s live translateY from its matrix', () => {
  assert.ok(HTML.includes('getComputedStyle(prevStrip).transform'),
    'position read from the computed transform matrix');
  assert.ok(HTML.includes("tr.split(/[()]/)[1].split(',').pop()"),
    'matrix Y component parsed');
  assert.ok(/catch\s*{\s*\/\* unreadable matrix/.test(HTML),
    'matrix read guarded — clean top-restart as fallback');
});

test('position carry: solves the periodic position, applied as negative delay', () => {
  assert.ok(HTML.includes('const p = ((1 + (2 * yOld) / H) % 1 + 1) % 1;'),
    'position reduced mod one copy height (translateY is periodic)');
  assert.ok(HTML.includes("strip.style.animationDelay = (-(p * dur)).toFixed(4) + 's';"),
    'carried position re-applied as a negative animation-delay');
  assert.ok(HTML.includes('const H = strip.getBoundingClientRect().height'),
    'position solved against the NEW strip height');
});

console.log('── plugin side: the push cadence is unchanged (no new moving parts) ──');

test('sub-wheel plugin still pushes the same payload shape', () => {
  const fresh = (p) => { delete require.cache[require.resolve(p)]; return require(p); };
  const plugin = fresh('../src/plugins/sub-wheel');
  const data = plugin._buildData();
  assert.ok(Array.isArray(data.members), 'members array');
  assert.ok(data.counts && typeof data.counts.total === 'number', 'counts block');
  assert.ok(typeof data.updatedAt === 'number', 'updatedAt still shipped (display-only)');
});

run();
