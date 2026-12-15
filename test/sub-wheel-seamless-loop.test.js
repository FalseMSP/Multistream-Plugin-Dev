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
  // The innerHTML templates must inject the copies back-to-back inside one
  // assignment — any interpolation whitespace between them would add a
  // text node to the flex column and break strip == copy × 2.
  assert.ok(HTML.includes('`<div class="copy" data-k="1">${one}</div><div class="copy" data-k="1">${one}</div>`'),
    'measurement pass copies injected in one back-to-back innerHTML run');
  assert.ok(HTML.includes('${padded}${padded}'),
    'final padded copies injected in one back-to-back innerHTML run');
});

test('keyframes pinned to the measured copy height (follow-up 3)', () => {
  // -50% of the strip drifts when vh/gap sub-pixel rounding makes the strip
  // height ≠ 2 × copy (the residual pop-out). The keyframe must translate
  // by the MEASURED copy height in px via --copy-h, falling back to -50%
  // only for the pre-measurement frame.
  assert.ok(
    /@keyframes\s+wheel-scroll\s*{\s*from\s*{\s*transform:\s*translateY\(calc\(-1\s\*\s*var\(--copy-h,\s*50%\)\)\)/.test(HTML),
    'starts at exactly one measured copy (calc + --copy-h, -50% fallback)');
  assert.ok(/to\s*{\s*transform:\s*translateY\(0\)/.test(HTML),
    'ends at 0 — and 0 ≡ -copy-h visually when the seam is exact');
  assert.ok(HTML.includes("stripEl.style.setProperty('--copy-h', measuredCopyH + 'px')"),
    'render() measures the copy and pins --copy-h before the loop starts');
});

console.log('── follow-up 2: the copy must fill the viewport (no pop-out) ──');

test('viewport fill: k repetitions per copy, k = ceil(vh / copyH)', () => {
  // The measurement pass renders k=1, measures the real copy height, then
  // pads. Without this, a SHORT list leaves the copy shorter than the
  // viewport and the list's tail "pops out of existence" at the wrap.
  assert.ok(HTML.includes('Math.max(1, Math.ceil((vh + 1) / copyH))'),
    'k = ceil((viewport + 1) / copyHeight), min 1');
  assert.ok(HTML.includes('const vh = wheel.clientHeight'),
    'viewport measured from the wheel element itself');
  assert.ok(HTML.includes('for (let r = 0; r < k; r++) rows += one;'),
    'repetitions rendered INSIDE each copy (seam math untouched)');
});

test('duration scales with the padded row count, clamped 12–240 s', () => {
  assert.ok(HTML.includes('const rowsTotal = payload.members.length * k;'),
    'duration driven by members × k');
  assert.ok(HTML.includes('Math.min(240, Math.max(12, rowsTotal * 1.6))'),
    'same per-row pace, same clamps as before');
});

test('geometry re-check: resize and font-load re-pad without a data push', () => {
  assert.ok(HTML.includes("window.addEventListener('resize', scheduleGeometryCheck)"),
    'resize listener attached');
  assert.ok(HTML.includes('document.fonts?.ready?.then?.(scheduleGeometryCheck)'),
    'webfont swap covered (row heights change after first paint)');
  assert.ok(HTML.includes("copy.getAttribute('data-k')"),
    'the built k is recoverable from the copy itself');
  assert.ok(HTML.includes('render({ members: lastMembers })'),
    'geometry rebuild reuses the cached member list');
});

console.log('── periodic restart: 30 s no-op pushes must not rebuild ──');

test('render signature EXCLUDES updatedAt (the safety net is a true no-op)', () => {
  assert.ok(HTML.includes('const sig = JSON.stringify(payload.members);'),
    'signature is the member list only');
  assert.ok(!HTML.includes('JSON.stringify(payload.members) + \':\' + payload.updatedAt'),
    'old updatedAt-in-signature guard is gone');
});

test('empty state also records the signature (list can empty→refill without ghosts)', () => {
  const m = /if\s*\(!payload\.members\.length\)\s*{[\s\S]*?wheel\.innerHTML[\s\S]*?return;/.exec(HTML);
  assert.ok(m, 'empty branch renders the empty state and returns');
  // the signature is stored BEFORE the branch, so empty→refill works
  assert.ok(HTML.indexOf('lastPayload = sig;') < HTML.indexOf('if (!payload.members.length)'),
    'signature recorded before the empty branch');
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
  // Follow-up 3: the phase is computed against the MEASURED copy height
  // (px), not the strip-height ratio — same periodicity, no sub-pixel drift.
  assert.ok(HTML.includes('const p = ((yOld / copyH) % 1 + 1) % 1;'),
    'position reduced mod one MEASURED copy height (translateY is periodic)');
  assert.ok(HTML.includes("stripEl.style.animationDelay = (-(p * dur)).toFixed(4) + 's';"),
    'carried position re-applied as a negative animation-delay');
  assert.ok(HTML.includes('const measuredCopyH = stripEl.querySelector(\'.copy\').getBoundingClientRect().height'),
    'copy height measured from the freshly built strip');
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

console.log('── rotation regression: the browser must SEE the animation rules ──');

test('CSS comments are balanced — no rule can be swallowed by an open /*', () => {
  // The bug this guards against (introduced alongside the Follow-up 2
  // notes, reported as "sub wheel isn't rotating"): a paragraph was
  // appended into the <style> block's big doc comment and the closing */
  // before `.wheel {` got lost. The next */ sat 60 lines later, so the
  // browser parsed `.wheel`, `.strip` AND the `animation: wheel-scroll`
  // rule as comment text — the keyframes existed but nothing referenced
  // them, and every string-match test kept passing because the RAW file
  // still contained the words. This test counts comment delimiters the
  // way a CSS parser sees them: every /* must have a matching */.
  const css = HTML.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
  assert.ok(css, '<style> block found');
  let open = 0, depth = 0, swallowDepth = 0;
  for (let i = 0; i < css.length - 1; i++) {
    if (css[i] === '/' && css[i + 1] === '*') { depth++; open++; i++; }
    else if (css[i] === '*' && css[i + 1] === '/') { depth--; i++; }
    if (depth < 0) throw new Error('*/ with no matching /*');
    if (depth > swallowDepth) swallowDepth = depth;   // deepest nesting seen
  }
  assert.strictEqual(depth, 0,
    `${open} comment block(s), last one never closed — everything after it is invisible to the browser`);
  assert.strictEqual(swallowDepth, 1, 'comments must not nest');
});

test('after comment-stripping, the strip rule still carries the animation', () => {
  // Parse like the BROWSER: strip /* … */ spans FIRST, then match rules.
  // This is the test that would have caught the swallowed-animation bug
  // (the raw-HTML asserts above all passed while the wheel stood still).
  const css = (HTML.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const strip = css.match(/\.strip\s*{([^}]*)}/)?.[1] ?? '';
  assert.ok(/animation:\s*wheel-scroll/.test(strip),
    '.strip rule survives comment parsing and still references wheel-scroll');
  const wheel = css.match(/\.wheel\s*{([^}]*)}/)?.[1] ?? '';
  assert.ok(/overflow:\s*hidden/.test(wheel),
    '.wheel rule survives comment parsing (overflow clip)');
  assert.ok(/@keyframes\s+wheel-scroll/.test(css),
    'wheel-scroll keyframes survive comment parsing');
});

run();
