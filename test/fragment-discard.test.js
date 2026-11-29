'use strict';

/**
 * fragment-discard.test.js — regression tests for issue #23.
 *
 * Issue #23: `"viewer" can get pull fragments`. Budget gacha pulls triggered
 * by YouTube like events have NO username, so the pull was attributed to the
 * placeholder "a viewer" — and when the roll landed on Pull Fragment, the
 * synthetic redeem awarded a fragment to that phantom name (which no real
 * viewer owns and which could even win a premium pull).
 *
 * The fix, asserted here at every layer:
 *   1. the shared pull machine accepts `anonymous` on a pull and DISCARDS
 *      `needsOwner` redeems (Pull Fragment) for anonymous pulls — while the
 *      reveal animation still plays, and non-owner redeems (SFX etc.) still
 *      dispatch;
 *   2. both variants' real loot tables mark the fragment `needsOwner: true`;
 *   3. the budgetgacha plugin marks like pulls (and ownerless sub pulls)
 *      anonymous end-to-end: no fragment redeem reaches the queue, but a
 *      real-username sub pull still awards;
 *   4. the pull-fragment consumer refuses phantom names (no `?? 'someone'`
 *      fallback) and HEALS fragments.json by dropping phantom entries that
 *      the old bug already wrote.
 *
 * Run: node test/fragment-discard.test.js
 */

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');

const { ManualClock, REAL_CLOCK } = require('../src/fsm');
const { createGachaMachine, REVEAL_MS, IDLE_MS, BETWEEN_MS } = require('../src/plugins/gacha-shared/pull-machine');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
async function run() {
  for (const { name, fn } of tests) {
    let timer;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error('TEST TIMEOUT (8s)')), 8000);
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

// ── Fixtures (same style as gacha-machine.test.js) ──────────────────────────

// Deterministic RNG: always returns the same fraction.
const fixedRng = (fraction) => () => fraction;

// Fixture: an owner-awarded item and a plain SFX item, both reachable.
const DISCARD_TABLE = [
  { id: 'vine-boom',      label: 'Vine Boom',      rarity: 'common',   icon: 'vine-boom',      odds: 10, premiumOdds: 0, redeem: 'Vine Boom' },
  { id: 'pull-fragment',  label: 'Pull Fragment',  rarity: 'uncommon', icon: 'pull-fragment',  odds: 10, premiumOdds: 0, redeem: 'Pull Fragment', needsOwner: true },
];

function makeHarness(opts = {}) {
  const clock = new ManualClock();
  const frames = [];     // SSE frames in emit order
  const redeems = [];    // synthetic redeems dispatched to the queue
  const results = [];    // emitted pull results
  let resultId = 0;

  const cfg = {
    sectionId: 'budgetgacha',
    lootTable: opts.lootTable ?? DISCARD_TABLE,
    rng: opts.rng ?? fixedRng(0.75), // 0.75 → second pool entry (Pull Fragment)
    clock,
    emit: frame => frames.push({ ...frame, at: clock.now() }),
    dispatchRedeem: r => redeems.push({ ...r, at: clock.now() }),
    results: { emit: r => results.push({ ...r, at: clock.now() }), nextId: () => ++resultId },
    onLog: () => {},
    videoFor: () => '/gachavids/gacha-at-home.mp4',
    dudCount: 0,
    grid: { enabled: false },
  };

  const m = createGachaMachine(cfg);
  return { clock, frames, redeems, results, m, cfg };
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── shared pull machine: anonymous pulls vs needsOwner items ──');
// ═══════════════════════════════════════════════════════════════════════════

test('anonymous pull rolls fragment → redeem DISCARDED, reveal still plays', () => {
  const h = makeHarness();
  h.m.triggerPull({ user: 'a viewer', isPremium: false, anonymous: true });
  h.clock.advance(REVEAL_MS);

  assert.strictEqual(h.redeems.length, 0, `fragment redeem dispatched: ${JSON.stringify(h.redeems)}`);
  // The reveal animation is unaffected — viewers still see the pull happen.
  const result = h.frames.find(f => f.state === 'result');
  assert.ok(result, 'result frame missing');
  assert.strictEqual(result.result.label, 'Pull Fragment');
  assert.strictEqual(result.result.user, 'a viewer');
});

test('owned pull rolls fragment → redeem dispatched to that user', () => {
  const h = makeHarness();
  h.m.triggerPull({ user: 'RealUser', isPremium: false, anonymous: false });
  h.clock.advance(REVEAL_MS);

  assert.strictEqual(h.redeems.length, 1, JSON.stringify(h.redeems));
  assert.strictEqual(h.redeems[0].title, 'Pull Fragment');
  assert.strictEqual(h.redeems[0].username, 'RealUser');
  assert.strictEqual(h.redeems[0]._fromGacha, true);
});

test('anonymous pull rolls non-owner item → redeem still dispatched', () => {
  const h = makeHarness({ rng: fixedRng(0) }); // 0 → first pool entry (Vine Boom)
  h.m.triggerPull({ user: 'a viewer', isPremium: false, anonymous: true });
  h.clock.advance(REVEAL_MS);

  assert.strictEqual(h.redeems.length, 1, 'SFX redeems must not be dropped for anonymous pulls');
  assert.strictEqual(h.redeems[0].title, 'Vine Boom');
});

test('queued anonymous pull keeps its flag through the queue', () => {
  const h = makeHarness();
  h.m.triggerPull({ user: 'RealUser', isPremium: false, anonymous: false }); // starts now
  h.m.triggerPull({ user: 'a viewer', isPremium: false, anonymous: true });  // queued
  assert.strictEqual(h.m.queueLength(), 1);

  h.clock.advance(REVEAL_MS);                                // first reveal
  assert.strictEqual(h.redeems.length, 1);                   // RealUser got theirs
  h.clock.advance((IDLE_MS - REVEAL_MS) + BETWEEN_MS);       // idle → breath → queued pull starts
  h.clock.advance(REVEAL_MS);                                // second reveal

  assert.strictEqual(h.redeems.length, 1, `queue must honour anonymous: ${JSON.stringify(h.redeems)}`);
  assert.strictEqual(h.redeems[0].username, 'RealUser');
});

test('real loot tables: Pull Fragment is needsOwner and reachable in both variants', () => {
  const budget = require('../src/plugins/gacha-at-home').LOOT_TABLE;
  const main   = require('../src/plugins/gacha').LOOT_TABLE;
  for (const [name, table] of [['budgetgacha', budget], ['gacha', main]]) {
    const frag = table.find(e => e.id === 'pull-fragment');
    assert.ok(frag, `${name}: no pull-fragment entry`);
    assert.strictEqual(frag.needsOwner, true, `${name}: pull-fragment must be needsOwner`);
    assert.ok(frag.odds > 0 || frag.premiumOdds > 0, `${name}: fragment unreachable — discard path dead`);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── budgetgacha end-to-end: like / subscribe wiring ──');
// ═══════════════════════════════════════════════════════════════════════════

// Deterministic end-to-end: pin Math.random to the exact fraction that lands
// on Pull Fragment in the REAL budget table (computed from the exported
// table, so the test survives odds rebalancing), and swap REAL_CLOCK for a
// ManualClock so no test waits 8 s of reveal animation.
function rngValueFor(table, itemId) {
  const pool = table.filter(e => e.odds > 0);
  const total = pool.reduce((s, e) => s + e.odds, 0);
  let cum = 0;
  for (const e of pool) {
    if (e.id === itemId) return (cum + e.odds * 0.5) / total;
    cum += e.odds;
  }
  throw new Error(`${itemId} not in pool`);
}

const YT_SUB_BATCH_WAIT = 2200; // gacha-at-home batches subs for 2000 ms (real timer)

test('like + anonymous sub → no fragment redeem; real-username sub → awarded', async () => {
  const budgetgacha = require('../src/plugins/gacha-at-home');
  const fragRng = rngValueFor(budgetgacha.LOOT_TABLE, 'pull-fragment');
  const origRandom = Math.random;
  Math.random = fixedRng(fragRng); // every roll lands on Pull Fragment

  const clock = new ManualClock();
  const origSetTimeout   = REAL_CLOCK.setTimeout;
  const origClearTimeout = REAL_CLOCK.clearTimeout;
  REAL_CLOCK.setTimeout   = clock.setTimeout.bind(clock);   // machine uses the manual clock
  REAL_CLOCK.clearTimeout = clock.clearTimeout.bind(clock);

  try {
    const pushed = [];   // queue.pushRedeem spy
    const fakeQueue = {
      pushRedeem: r => pushed.push(r),
      onRedeem:   () => {},
      onDonation: () => {},
    };
    budgetgacha.init({ queue: fakeQueue });

    // 1. YT like (username null) → pull plays, fragment discarded.
    await budgetgacha.processMessage({ platform: 'youtube', type: 'like' });
    clock.advance(REVEAL_MS);
    assert.strictEqual(pushed.length, 0, `like pull dispatched: ${JSON.stringify(pushed)}`);

    // 2. YT sub with NO username → anonymous → fragment discarded.
    await budgetgacha.processMessage({ platform: 'youtube', type: 'subscribe', username: null });
    await new Promise(r => setTimeout(r, YT_SUB_BATCH_WAIT)); // real batch timer
    clock.advance((IDLE_MS - REVEAL_MS) + BETWEEN_MS + REVEAL_MS);
    assert.strictEqual(pushed.length, 0, `anonymous sub dispatched: ${JSON.stringify(pushed)}`);

    // 3. YT sub WITH a username → real pull → fragment awarded to them.
    await budgetgacha.processMessage({ platform: 'youtube', type: 'subscribe', username: 'SubGuy' });
    await new Promise(r => setTimeout(r, YT_SUB_BATCH_WAIT));
    clock.advance((IDLE_MS - REVEAL_MS) + BETWEEN_MS + REVEAL_MS);
    assert.strictEqual(pushed.length, 1, `real sub pull must award: ${JSON.stringify(pushed)}`);
    assert.strictEqual(pushed[0].username, 'SubGuy');
    assert.strictEqual(pushed[0].title, 'Pull Fragment');
  } finally {
    Math.random = origRandom;
    REAL_CLOCK.setTimeout   = origSetTimeout;
    REAL_CLOCK.clearTimeout = origClearTimeout;
  }
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── pull-fragment consumer: phantom guard + ledger healing ──');
// ═══════════════════════════════════════════════════════════════════════════

const DATA_FILE = path.join(__dirname, '..', 'src', 'plugins', 'pull-fragment', 'fragments.json');
const dataSnapshot = fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, 'utf8') : null;

function readLedger() {
  return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}
function writeLedger(obj) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(obj, null, 2), 'utf8');
}
function makeFakeQueue() {
  const redeemHandlers = [];
  return {
    onRedeem: fn => redeemHandlers.push(fn),
    onDonation: () => {},
    _handlers: redeemHandlers,
  };
}

test('phantom-name fragments are discarded (a viewer / viewer / null / someone)', async () => {
  writeLedger({});
  const pullFragment = require('../src/plugins/pull-fragment');
  const fq = makeFakeQueue();
  pullFragment.init({ queue: fq });
  const onRedeem = fq._handlers[fq._handlers.length - 1];

  for (const phantom of ['a viewer', 'viewer', 'VIEWER', null, undefined, 'someone', 'anonymous']) {
    onRedeem({ _fromGacha: true, title: 'Pull Fragment', username: phantom });
  }
  assert.deepStrictEqual(readLedger(), {}, `phantom fragments awarded: ${JSON.stringify(readLedger())}`);
});

test('real viewer fragments still award; 3 fragments trigger the premium pull', async () => {
  writeLedger({});
  const pullFragment = require('../src/plugins/pull-fragment');
  const gacha = require('../src/plugins/gacha');
  const origTrigger = gacha.triggerPull;
  const premiumPulls = [];
  gacha.triggerPull = (o) => premiumPulls.push(o);

  try {
    const fq = makeFakeQueue();
    pullFragment.init({ queue: fq });
    const onRedeem = fq._handlers[fq._handlers.length - 1];

    onRedeem({ _fromGacha: true, title: 'Pull Fragment', username: 'FragmentFan' });
    assert.deepStrictEqual(readLedger(), { fragmentfan: 1 });

    onRedeem({ _fromGacha: true, title: 'Pull Fragment', username: 'FragmentFan' });
    onRedeem({ _fromGacha: true, title: 'Pull Fragment', username: 'FragmentFan' });

    assert.deepStrictEqual(readLedger(), { fragmentfan: 0 }, 'threshold must consume the fragments');
    await new Promise(r => setTimeout(r, 2300)); // _triggerPremiumPull fires after 2 s
    assert.strictEqual(premiumPulls.length, 1, 'premium pull must fire at 3/3');
    assert.strictEqual(premiumPulls[0].user, 'FragmentFan');
    assert.strictEqual(premiumPulls[0].isPremium, true);
  } finally {
    gacha.triggerPull = origTrigger;
  }
});

test('ledger healing: phantom entries from the old bug are dropped on load', async () => {
  writeLedger({ 'a viewer': 2, viewer: 1, someone: 1, anonymous: 4, realguy: 2 });
  const pullFragment = require('../src/plugins/pull-fragment');
  const fq = makeFakeQueue();
  pullFragment.init({ queue: fq });

  assert.deepStrictEqual(readLedger(), { realguy: 2 },
    'phantom entries must be removed, real viewers kept');
});

// ── Cleanup ─────────────────────────────────────────────────────────────────
process.on('exit', () => {
  if (dataSnapshot !== null) {
    try { fs.writeFileSync(DATA_FILE, dataSnapshot, 'utf8'); } catch { /* best effort */ }
  } else {
    try { fs.unlinkSync(DATA_FILE); } catch { /* best effort */ }
  }
});

run();
