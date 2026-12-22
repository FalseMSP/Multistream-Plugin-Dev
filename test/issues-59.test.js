'use strict';

/**
 * issues-59.test.js — TTS on paid support (issue #59), queue-first.
 *
 * "TTS (100 bits twitch) … also YT superchat over $1" — and the follow-up
 * ask: qualifying events go into a QUEUE the operator reads when they
 * choose. A cheer or Super Chat lands in the server-side pending queue
 * (HOLD, the default); the dashboard widget buttons (tts-queue-next /
 * -all / -clear / -remove / -mode) and /tts queue release or manage it;
 * each released line is a seq-stamped payload on the 'tts' overlay
 * section, spoken by the /tts page's speechSynthesis. AUTO mode restores
 * the original speak-on-arrival behaviour. These tests pin the
 * thresholds, the queue/release contract, FIFO order, the cap, the kill
 * switch, pass-through of paid events (gacha listens to the same
 * messages), the overlay-page registration, the dashboard actions and
 * the slash command — all via an updateSection spy, no browser, no
 * network.
 *
 * Run: node test/issues-59.test.js
 */

require('../src/plugins/discord/hook').ensureDiscordShim();

const assert = require('assert');
const overlayServer = require('../src/overlay-server');
const { _handlers } = require('../src/dashboard/actions');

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
  process.exit(failed > 0 ? 1 : 0);
}

// ── Harness ───────────────────────────────────────────────────────────────────

const fresh = () => {
  delete require.cache[require.resolve('../src/plugins/tts')];
  const plugin = require('../src/plugins/tts');
  plugin._resetForTest();
  return plugin;
};

/** Spy on overlay.updateSection, capturing only 'tts' frames. */
function spySections() {
  const frames = [];
  const real = overlayServer.updateSection;
  overlayServer.updateSection = (id, data) => {
    if (id === 'tts') frames.push(data);
    return real(id, data);
  };
  return {
    frames,
    restore() { overlayServer.updateSection = real; },
  };
}

/** Fake queue capturing the onDonation handler init() registers. */
function fakeQueue() {
  const reg = { donation: null };
  return {
    reg,
    onDonation(fn) { reg.donation = fn; },
  };
}

/** A registered dashboard action handler by name (see dashboard/actions.js). */
const action = (name) => _handlers().get(name);

const cheer = (q, username, amount, message) =>
  q.reg.donation({ platform: 'twitch', type: 'bits', username, amount, message });

const superchat = (tts, username, amount, message, type = 'superchat') =>
  tts.processMessage({
    platform: 'youtube', videoId: 'v1', type,
    username, channelId: 'c1', message, amount, currency: 'USD',
  });

const settle = (ms = 20) => new Promise(r => setTimeout(r, ms));

// ── 1. Bits threshold — events queue, release speaks ─────────────────────────

console.log('── #59-1: bits trigger (default 100) queues, operator reads ──');

test('a 100-bit cheer waits in the queue — nothing spoken until Read next', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'alice', 100, 'hello stream');
    await settle();
    assert.strictEqual(spy.frames.length, 0, 'hold mode: no section update on arrival');
    assert.strictEqual(tts._queueForTest().length, 1, 'the cheer landed in the queue');
    const item = tts._queueForTest()[0];
    assert.strictEqual(item.user, 'alice');
    assert.ok(item.text.includes('hello stream'), 'message queued');
    assert.strictEqual(item.via, '100 bits', 'via labels the amount');
    assert.ok(Number.isInteger(item.id) && item.id > 0, 'queue id present for per-item drop');

    const out = await action('tts-queue-next')({});
    assert.strictEqual(out.ok, true, 'action succeeds');
    assert.strictEqual(spy.frames.length, 1, 'exactly one section update on release');
    const f = spy.frames[0];
    assert.strictEqual(f.user, 'alice');
    assert.ok(f.text.includes('hello stream'), 'message spoken');
    assert.strictEqual(f.via, '100 bits', 'via labels the amount');
    assert.ok(Number.isInteger(f.seq) && f.seq > 0, 'seq present for dedupe');
    assert.strictEqual(typeof f.volume, 'number', 'volume flows to the overlay');
    assert.strictEqual(tts._queueForTest().length, 0, 'queue drained by one');
    assert.ok(tts._recentForTest().some(r => r.user === 'alice'), 'released line shows in history');
  } finally { spy.restore(); }
});

test('a 99-bit cheer is ignored entirely', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'bob', 99, 'nope');
    await settle();
    assert.strictEqual(spy.frames.length, 0, 'below the threshold');
    assert.strictEqual(tts._queueForTest().length, 0, 'not queued either');
  } finally { spy.restore(); }
});

test('bits without a message still queue a thank-you', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'carol', 500, null);
    await settle();
    assert.strictEqual(tts._queueForTest().length, 1, 'message-less cheer queues a thank-you');
    assert.ok(tts._queueForTest()[0].text.toLowerCase().includes('thank'), 'gratitude is queued: ' + tts._queueForTest()[0].text);
    await action('tts-queue-next')({});
    assert.ok(spy.frames[0].text.toLowerCase().includes('thank'), 'and is spoken on release');
  } finally { spy.restore(); }
});

test('subs and follows never trigger TTS (bits only, per the issue)', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    q.reg.donation({ platform: 'twitch', type: 'sub', username: 'dave', amount: 0, message: 'sub message' });
    q.reg.donation({ platform: 'twitch', type: 'resub', username: 'erin', amount: 500, message: 'big resub' });
    await settle();
    assert.strictEqual(spy.frames.length, 0, 'no TTS for non-bits donations');
    assert.strictEqual(tts._queueForTest().length, 0, 'and nothing queued');
  } finally { spy.restore(); }
});

test('the bits threshold is a live knob', async () => {
  const tts = fresh();
  tts._setKnobsForTest({ bitsThreshold: 250 });
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'frank', 200, 'under now');
    cheer(q, 'grace', 250, 'exactly at it');
    await settle();
    assert.strictEqual(tts._queueForTest().length, 1, 'only the at/above-threshold cheer queued');
    assert.strictEqual(tts._queueForTest()[0].user, 'grace');
    assert.strictEqual(spy.frames.length, 0, 'still nothing spoken — hold mode');
  } finally { spy.restore(); }
});

test('AUTO mode restores speak-on-arrival (the legacy behaviour)', async () => {
  const tts = fresh();
  tts._setKnobsForTest({ mode: 'auto' });
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'hank', 100, 'right away please');
    await settle();
    assert.strictEqual(spy.frames.length, 1, 'auto mode speaks immediately');
    assert.strictEqual(tts._queueForTest().length, 0, 'nothing left waiting');
    assert.strictEqual(spy.frames[0].user, 'hank');
  } finally { spy.restore(); }
});

// ── 2. Super Chat threshold ───────────────────────────────────────────────────

console.log('── #59-2: super chat / super sticker trigger (default $1) ──');

test('a $1.50 super chat queues with the amount as the via label', async () => {
  const tts = fresh();
  const spy = spySections();
  try {
    await superchat(tts, 'henry', 1.5, 'love the stream');
    assert.strictEqual(spy.frames.length, 0, 'hold mode: queued, not spoken');
    assert.strictEqual(tts._queueForTest().length, 1);
    await action('tts-queue-next')({});
    assert.strictEqual(spy.frames.length, 1);
    const f = spy.frames[0];
    assert.strictEqual(f.user, 'henry');
    assert.ok(f.text.includes('love the stream'));
    assert.ok(/\$1\.50/.test(f.via), 'via is the formatted amount: ' + f.via);
  } finally { spy.restore(); }
});

test('a $0.99 super chat stays silent; $1.01 queues', async () => {
  const tts = fresh();
  const spy = spySections();
  try {
    await superchat(tts, 'iris', 0.99, 'small one');
    assert.strictEqual(tts._queueForTest().length, 0, 'below the dollar threshold');
    await superchat(tts, 'iris', 1.01, 'just over');
    assert.strictEqual(tts._queueForTest().length, 1, 'over the threshold queues');
    assert.strictEqual(spy.frames.length, 0, 'but nothing spoke yet');
  } finally { spy.restore(); }
});

test('super stickers above the threshold queue their sticker text', async () => {
  const tts = fresh();
  const spy = spySections();
  try {
    await superchat(tts, 'jack', 2, 'GOOD LUCK', 'supersticker');
    assert.strictEqual(tts._queueForTest().length, 1);
    assert.ok(tts._queueForTest()[0].text.includes('GOOD LUCK'));
    await action('tts-queue-next')({});
    assert.ok(spy.frames[0].text.includes('GOOD LUCK'));
  } finally { spy.restore(); }
});

test('paid events ALWAYS pass through — gacha still sees them', async () => {
  const tts = fresh();
  const spy = spySections();
  try {
    const msg = {
      platform: 'youtube', videoId: 'v1', type: 'superchat',
      username: 'kate', message: 'hello', amount: 5, currency: 'USD',
    };
    const res = await tts.processMessage(msg);
    assert.strictEqual(res.message, msg, 'the exact message object passes through');
    assert.notStrictEqual(res.message, null, 'never suppressed');
    assert.strictEqual(spy.frames.length, 0, 'and the TTS only queued it, as designed');
    assert.strictEqual(tts._queueForTest().length, 1);
  } finally { spy.restore(); }
});

// ── 3. Payload contract, truncation, cap, kill switch ─────────────────────────

console.log('── #59-3: payload contract, truncation, queue cap, kill switch ──');

test('long messages are truncated to the knob cap when queued', async () => {
  const tts = fresh();
  const spy = spySections();
  try {
    await superchat(tts, 'long Larry', 10, 'x'.repeat(1000));
    assert.ok(tts._queueForTest()[0].text.length <= 300, 'capped at 300 chars in the queue: ' + tts._queueForTest()[0].text.length);
    await action('tts-queue-next')({});
    assert.ok(spy.frames[0].text.length <= 300, 'and the released frame is capped too');
  } finally { spy.restore(); }
});

test('the queue cap drops the OLDEST waiting message past the knob', async () => {
  const tts = fresh();
  tts._setKnobsForTest({ queueMax: 2 });
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'alice', 100, 'first');
    cheer(q, 'bob', 100, 'second');
    cheer(q, 'carol', 100, 'third');
    await settle();
    const queued = tts._queueForTest();
    assert.strictEqual(queued.length, 2, 'capped at the knob value');
    assert.strictEqual(queued[0].user, 'bob', 'oldest (alice) dropped, FIFO tail kept');
    assert.strictEqual(queued[1].user, 'carol');
    assert.strictEqual(spy.frames.length, 0, 'nothing spoken while holding');
  } finally { spy.restore(); }
});

test('the kill switch silences and stops queueing without touching the pipeline', async () => {
  const tts = fresh();
  tts._setKnobsForTest({ enabled: false });
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'mina', 1000, 'mute test');
    const res = await superchat(tts, 'mina', 5, 'mute test 2');
    await settle();
    assert.strictEqual(spy.frames.length, 0, 'nothing spoken while muted');
    assert.strictEqual(tts._queueForTest().length, 0, 'nothing queued while muted');
    assert.strictEqual(res.message.type, 'superchat', 'pipeline untouched');
  } finally { spy.restore(); }
});

test('Read next while muted keeps the message queued instead of dropping it', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'nia', 100, 'wait for it');
    tts._setKnobsForTest({ enabled: false });
    const out = await action('tts-queue-next')({});
    assert.strictEqual(out.ok, false, 'release refused while muted');
    assert.strictEqual(tts._queueForTest().length, 1, 'head restored to the queue');
    assert.strictEqual(spy.frames.length, 0);
    tts._setKnobsForTest({ enabled: true });
    const out2 = await action('tts-queue-next')({});
    assert.strictEqual(out2.ok, true, 'release works once unmuted');
    assert.ok(spy.frames[0].text.includes('wait for it'));
  } finally { spy.restore(); }
});

// ── 4. Queue controls: the dashboard actions ───────────────────────────────────

console.log('── #59-4: queue widget actions + overlay page + test button ──');

test('Read all drains the queue in FIFO order, one seq-stamped frame each', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'one', 100, 'first up');
    await superchat(tts, 'two', 5, 'second up');
    cheer(q, 'three', 300, 'last up');
    assert.strictEqual(tts._queueForTest().length, 3);

    const out = await action('tts-queue-all')({});
    assert.strictEqual(out.ok, true, 'action succeeds');
    assert.strictEqual(out.count, 3, 'reports how many were read');
    assert.strictEqual(spy.frames.length, 3, 'one frame per queued message');
    assert.deepStrictEqual(spy.frames.map(f => f.user), ['one', 'two', 'three'], 'oldest first');
    assert.deepStrictEqual(spy.frames.map(f => f.seq), [1, 2, 3], 'monotonic release seqs');
    assert.strictEqual(tts._queueForTest().length, 0, 'queue drained');
  } finally { spy.restore(); }
});

test('the per-item drop removes exactly one queued message', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'keep-a', 100, 'a');
    cheer(q, 'drop-me', 100, 'b');
    cheer(q, 'keep-c', 100, 'c');
    const ids = tts._queueForTest().map(i => i.id);
    const out = await action('tts-queue-remove')({ id: ids[1] });
    assert.strictEqual(out.ok, true);
    const left = tts._queueForTest();
    assert.strictEqual(left.length, 2, 'only the middle one dropped');
    assert.deepStrictEqual(left.map(i => i.user), ['keep-a', 'keep-c']);
    const out2 = await action('tts-queue-remove')({ id: ids[1] });
    assert.strictEqual(out2.ok, false, 'dropping it again fails cleanly');
  } finally { spy.restore(); }
});

test('Clear drops everything without speaking a word', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'one', 100, 'a');
    cheer(q, 'two', 100, 'b');
    const out = await action('tts-queue-clear')({});
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.dropped, 2, 'reports the drop count');
    assert.strictEqual(tts._queueForTest().length, 0);
    assert.strictEqual(spy.frames.length, 0, 'nothing spoken');
  } finally { spy.restore(); }
});

test('the queue-mode action flips hold ⇄ auto', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    const out = await action('tts-queue-mode')({ mode: 'auto' });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.mode, 'auto');
    cheer(q, 'live', 100, 'immediate please');
    await settle();
    assert.strictEqual(spy.frames.length, 1, 'auto speaks on arrival');

    await action('tts-queue-mode')({ mode: 'hold' });
    cheer(q, 'later', 100, 'hold this');
    await settle();
    assert.strictEqual(spy.frames.length, 1, 'hold queues again — no new frame');
    assert.strictEqual(tts._queueForTest().length, 1);
  } finally { spy.restore(); }
});

test('the /tts overlay page is registered for the Overlays tab', () => {
  const pages = overlayServer.listOverlayPages();
  const page = pages.find(p => p.route === '/tts');
  assert.ok(page, '/tts page declared');
  assert.strictEqual(page.sectionId, 'tts', 'listens to the tts section');
  assert.strictEqual(page.source, 'tts');
  assert.ok(page.title && page.description, 'titled for the dashboard card');
});

test('the dashboard tts-test action speaks right now, bypassing the queue', async () => {
  const tts = fresh();
  const handler = action('tts-test');
  assert.strictEqual(typeof handler, 'function', 'tts-test registered');
  const spy = spySections();
  try {
    const out = await handler({ text: 'overlay wiring check' });
    assert.strictEqual(out.ok, true, 'action succeeds');
    assert.strictEqual(spy.frames.length, 1);
    assert.strictEqual(spy.frames[0].user, 'Test');
    assert.ok(spy.frames[0].text.includes('overlay wiring check'));
    assert.strictEqual(tts._queueForTest().length, 0, 'the test line never queues');
    assert.ok(tts._recentForTest().some(r => r.via === 'test'), 'shows up in the widget history');
  } finally { spy.restore(); }
});

test('init without a queue degrades gracefully', async () => {
  const tts = fresh();
  tts.init({}); // no queue key at all — must not throw
  await settle();
});

// ── 5. /tts debug slash command (#59 follow-up) ───────────────────────────────

console.log('── #59-5: /tts debug command (Discord + dashboard "/" panel) ──');

/**
 * Drive /tts through the exact path the dashboard "/" command panel uses
 * (command-dispatch's synthetic interaction, subcommand via the
 * `_subcommand` special key) — the same surface as the /grantcolor tests.
 */
async function runTts(options, commandName = 'tts') {
  const { _buildFakeInteraction } = require('../src/dashboard/command-dispatch');
  const replies = [];
  const interaction = _buildFakeInteraction(commandName, options, replies);
  await require('../src/plugins/tts').handleInteraction(interaction);
  return replies;
}

test('/tts say speaks RIGHT NOW through the same pipeline, bypassing the queue', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    cheer(q, 'waiting-walter', 100, 'still waiting');
    const replies = await runTts({ _subcommand: 'say', text: 'overlay wiring check' });
    assert.strictEqual(spy.frames.length, 1, 'exactly one section update');
    const f = spy.frames[0];
    assert.strictEqual(f.user, 'dashboard', 'speaker is the invoking mod');
    assert.strictEqual(f.via, '/tts say', 'via labels the command');
    assert.ok(f.text.includes('overlay wiring check'), 'text spoken');
    assert.strictEqual(f.seq, 1, 'first frame stamps seq 1');
    assert.ok(replies[0].includes('seq #1'), 'reply reports the seq: ' + replies[0]);
    assert.ok(replies[0].includes('volume') && replies[0].includes('rate'), 'reply carries the speech knobs');
    assert.ok(replies[0].includes('bypassed'), 'reply says the queue was bypassed');
    assert.strictEqual(tts._queueForTest().length, 1, 'the queued cheer was NOT spoken by /tts say');
    // Same counter as the paid path: releasing the queue speaks under seq 2.
    await action('tts-queue-next')({});
    assert.strictEqual(spy.frames.length, 2, 'queued cheer also spoke');
    assert.strictEqual(spy.frames[1].seq, 2, 'shared monotonic counter');
  } finally { spy.restore(); }
});

test('/tts say respects the kill switch instead of bypassing it', async () => {
  const tts = fresh();
  tts._setKnobsForTest({ enabled: false });
  const spy = spySections();
  try {
    const replies = await runTts({ _subcommand: 'say', text: 'should stay silent' });
    assert.strictEqual(spy.frames.length, 0, 'nothing spoken while muted');
    assert.ok(/kill switch/i.test(replies[0]), 'reply explains the mute: ' + replies[0]);
  } finally { spy.restore(); }
});

test('/tts say truncates to the char cap and the reply says so', async () => {
  const tts = fresh();
  tts._setKnobsForTest({ maxChars: 20 });
  const spy = spySections();
  try {
    const replies = await runTts({ _subcommand: 'say', text: 'a'.repeat(40) });
    assert.strictEqual(spy.frames[0].text.length, 20, 'capped at the knob value');
    assert.ok(/cut to the 20-char cap/.test(replies[0]), 'reply notes the cut: ' + replies[0]);
  } finally { spy.restore(); }
});

test('/tts say with no text warns instead of speaking', async () => {
  const tts = fresh();
  const spy = spySections();
  try {
    const replies = await runTts({ _subcommand: 'say' });
    assert.strictEqual(spy.frames.length, 0, 'nothing spoken');
    assert.ok(/nothing to say/i.test(replies[0]), 'usage hint: ' + replies[0]);
  } finally { spy.restore(); }
});

test('/tts status dumps the knobs, the mode, the queue and the recent lines', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  cheer(q, 'olga', 100, 'hi');
  await settle();
  const spy = spySections();
  try {
    const replies = await runTts({ _subcommand: 'status' });
    const r = replies[0];
    assert.ok(r.includes('ON'), 'enabled state shown');
    assert.ok(r.includes('100+ bits') && r.includes('$1'), 'thresholds shown');
    assert.ok(/volume 1/.test(r) && /rate 1/.test(r) && /cap 300 chars/.test(r), 'speech knobs shown');
    assert.ok(r.includes('HOLD'), 'queue mode shown');
    assert.ok(r.includes('1 waiting'), 'queue depth shown');
    assert.ok(r.includes('seq #0'), 'last seq shown (nothing released yet)');
    assert.strictEqual(spy.frames.length, 0, 'status only reports — nothing spoken');
  } finally { spy.restore(); }
});

test('/tts stop pushes a stop frame with a fresh seq and keeps the pending queue', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  cheer(q, 'pete', 100, 'hello');        // queued, no seq spent yet
  await action('tts-queue-next')({});    // seq 1
  cheer(q, 'quinn', 100, 'later');       // still waiting
  const spy = spySections();
  try {
    const replies = await runTts({ _subcommand: 'stop' });
    assert.strictEqual(spy.frames.length, 1, 'exactly the stop frame');
    assert.strictEqual(spy.frames[0].seq, 2, 'fresh seq after the spoken one');
    assert.strictEqual(spy.frames[0].stop, true, 'flagged as a stop');
    assert.strictEqual(spy.frames[0].text, undefined, 'no text rides the stop frame');
    assert.ok(/stopped/i.test(replies[0]), 'reply confirms the flush');
    assert.ok(replies[0].includes('still wait'), 'reply says the pending queue survived');
    assert.strictEqual(tts._queueForTest().length, 1, 'queued line untouched by stop');
    assert.strictEqual(tts._recentForTest().length, 1, 'spoken history preserved for the widget');
  } finally { spy.restore(); }
});

// ── 6. /tts queue — the moderation mirror of the widget ───────────────────────

console.log('── #59-6: /tts queue subcommand ──');

test('/tts queue with no action peeks at the queue without speaking', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  cheer(q, 'rita', 100, 'peek at me');
  const spy = spySections();
  try {
    const replies = await runTts({ _subcommand: 'queue' });
    const r = replies[0];
    assert.ok(r.includes('HOLD'), 'mode shown');
    assert.ok(r.includes('1 waiting'), 'depth shown');
    assert.ok(r.includes('rita') && r.includes('peek at me'), 'head of the queue listed');
    assert.strictEqual(spy.frames.length, 0, 'peek only reports');
  } finally { spy.restore(); }
});

test('/tts queue next reads the head, /tts queue all drains the rest', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  cheer(q, 'sam', 100, 'first');
  cheer(q, 'tina', 100, 'second');
  const spy = spySections();
  try {
    let replies = await runTts({ _subcommand: 'queue', action: 'next' });
    assert.strictEqual(spy.frames.length, 1);
    assert.strictEqual(spy.frames[0].user, 'sam', 'oldest read first');
    assert.ok(replies[0].includes('seq #1') && replies[0].includes('1 still waiting'), 'reply reports the read and what is left: ' + replies[0]);

    replies = await runTts({ _subcommand: 'queue', action: 'all' });
    assert.strictEqual(spy.frames.length, 2);
    assert.strictEqual(spy.frames[1].user, 'tina');
    assert.ok(/read 1 queued message/i.test(replies[0]), 'drain reply: ' + replies[0]);
    assert.strictEqual(tts._queueForTest().length, 0);
  } finally { spy.restore(); }
});

test('/tts queue clear drops without reading; empty queue replies say so', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  cheer(q, 'uma', 100, 'a');
  cheer(q, 'vic', 100, 'b');
  const spy = spySections();
  try {
    let replies = await runTts({ _subcommand: 'queue', action: 'clear' });
    assert.ok(/dropped 2/i.test(replies[0]), 'clear reply: ' + replies[0]);
    assert.strictEqual(spy.frames.length, 0);

    replies = await runTts({ _subcommand: 'queue', action: 'next' });
    assert.ok(/nothing waiting/i.test(replies[0]), 'empty next reply: ' + replies[0]);
    replies = await runTts({ _subcommand: 'queue', action: 'all' });
    assert.ok(/nothing waiting/i.test(replies[0]), 'empty all reply: ' + replies[0]);
  } finally { spy.restore(); }
});

test('/tts queue hold/auto flips the mode from Discord', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    let replies = await runTts({ _subcommand: 'queue', action: 'auto' });
    assert.ok(/auto mode/i.test(replies[0]), 'auto reply: ' + replies[0]);
    cheer(q, 'wade', 100, 'immediate');
    await settle();
    assert.strictEqual(spy.frames.length, 1, 'speaks on arrival in auto');

    replies = await runTts({ _subcommand: 'queue', action: 'hold' });
    assert.ok(/hold mode/i.test(replies[0]), 'hold reply: ' + replies[0]);
    cheer(q, 'xena', 100, 'queued');
    await settle();
    assert.strictEqual(spy.frames.length, 1, 'hold queues again — no new frame');
    assert.strictEqual(tts._queueForTest().length, 1);
  } finally { spy.restore(); }
});

test('/tts is mod-gated like /grantcolor and claims only its own command', async () => {
  const tts = fresh();
  const { PermissionFlagsBits } = require('discord.js');
  const json = tts.commands[0].toJSON();
  assert.strictEqual(json.name, 'tts', 'commands[0] is /tts');
  assert.strictEqual(json.default_member_permissions, String(PermissionFlagsBits.ModerateMembers),
    'moderator-gated by default, like /grantcolor');
  const sub = json.options.map((o) => o.name).sort();
  assert.deepStrictEqual(sub, ['queue', 'say', 'status', 'stop'], 'four debug subcommands');
  // Foreign commands must fall through to other plugins.
  const { _buildFakeInteraction } = require('../src/dashboard/command-dispatch');
  const replies = [];
  assert.strictEqual(await tts.handleInteraction(_buildFakeInteraction('grantcolor', {}, replies)), false,
    'not claimed');
});

// ── run ───────────────────────────────────────────────────────────────────────

run();
