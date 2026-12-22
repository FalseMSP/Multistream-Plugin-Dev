'use strict';

/**
 * issues-59.test.js — TTS on paid support (issue #59).
 *
 * "TTS (100 bits twitch) … also YT superchat over $1". A qualifying cheer
 * or Super Chat pushes a seq-stamped payload onto the 'tts' overlay
 * section; the standalone /tts page (OBS browser source) speaks it with the
 * browser's speechSynthesis. These tests pin the trigger thresholds, the
 * payload contract, pass-through of paid events (gacha listens to the same
 * messages), the overlay-page registration, and the dashboard test action
 * — all via an updateSection spy, no browser, no network.
 *
 * Run: node test/issues-59.test.js
 */

require('../src/plugins/discord/hook').ensureDiscordShim();

const assert = require('assert');
const overlayServer = require('../src/overlay-server');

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

const settle = (ms = 20) => new Promise(r => setTimeout(r, ms));

// ── 1. Bits threshold ─────────────────────────────────────────────────────────

console.log('── #59-1: bits trigger (default 100) ──');

test('a 100-bit cheer speaks — payload carries user/text/via/seq', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    q.reg.donation({ platform: 'twitch', type: 'bits', username: 'alice', amount: 100, message: 'hello stream' });
    await settle();
    assert.strictEqual(spy.frames.length, 1, 'exactly one section update');
    const f = spy.frames[0];
    assert.strictEqual(f.user, 'alice');
    assert.ok(f.text.includes('hello stream'), 'message spoken');
    assert.strictEqual(f.via, '100 bits', 'via labels the amount');
    assert.ok(Number.isInteger(f.seq) && f.seq > 0, 'seq present for dedupe');
    assert.strictEqual(typeof f.volume, 'number', 'volume flows to the overlay');
  } finally { spy.restore(); }
});

test('a 99-bit cheer stays silent', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    q.reg.donation({ platform: 'twitch', type: 'bits', username: 'bob', amount: 99, message: 'nope' });
    await settle();
    assert.strictEqual(spy.frames.length, 0, 'below the threshold');
  } finally { spy.restore(); }
});

test('bits without a message still thank the viewer', async () => {
  const tts = fresh();
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    q.reg.donation({ platform: 'twitch', type: 'bits', username: 'carol', amount: 500, message: null });
    await settle();
    assert.strictEqual(spy.frames.length, 1, 'message-less cheer speaks a thank-you');
    assert.ok(spy.frames[0].text.toLowerCase().includes('thank'), 'gratitude is spoken: ' + spy.frames[0].text);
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
  } finally { spy.restore(); }
});

test('the bits threshold is a live knob', async () => {
  const tts = fresh();
  tts._setKnobsForTest({ bitsThreshold: 250 });
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    q.reg.donation({ platform: 'twitch', type: 'bits', username: 'frank', amount: 200, message: 'under now' });
    q.reg.donation({ platform: 'twitch', type: 'bits', username: 'grace', amount: 250, message: 'exactly at it' });
    await settle();
    assert.strictEqual(spy.frames.length, 1, 'only the at/above-threshold cheer spoke');
    assert.strictEqual(spy.frames[0].user, 'grace');
  } finally { spy.restore(); }
});

// ── 2. Super Chat threshold ───────────────────────────────────────────────────

console.log('── #59-2: super chat / super sticker trigger (default $1) ──');

test('a $1.50 super chat speaks with the amount as the via label', async () => {
  const tts = fresh();
  const spy = spySections();
  try {
    await tts.processMessage({
      platform: 'youtube', videoId: 'v1', type: 'superchat',
      username: 'henry', channelId: 'c1', message: 'love the stream', amount: 1.5, currency: 'USD',
    });
    await settle();
    assert.strictEqual(spy.frames.length, 1);
    const f = spy.frames[0];
    assert.strictEqual(f.user, 'henry');
    assert.ok(f.text.includes('love the stream'));
    assert.ok(/\$1\.50/.test(f.via), 'via is the formatted amount: ' + f.via);
  } finally { spy.restore(); }
});

test('a $0.99 super chat stays silent; $1.01 speaks', async () => {
  const tts = fresh();
  const spy = spySections();
  try {
    await tts.processMessage({
      platform: 'youtube', videoId: 'v1', type: 'superchat',
      username: 'iris', message: 'small one', amount: 0.99, currency: 'USD',
    });
    assert.strictEqual(spy.frames.length, 0, 'below the dollar threshold');
    await tts.processMessage({
      platform: 'youtube', videoId: 'v1', type: 'superchat',
      username: 'iris', message: 'just over', amount: 1.01, currency: 'USD',
    });
    assert.strictEqual(spy.frames.length, 1, 'over the threshold speaks');
  } finally { spy.restore(); }
});

test('super stickers above the threshold speak their sticker text', async () => {
  const tts = fresh();
  const spy = spySections();
  try {
    await tts.processMessage({
      platform: 'youtube', videoId: 'v1', type: 'supersticker',
      username: 'jack', message: 'GOOD LUCK', amount: 2, currency: 'USD',
    });
    assert.strictEqual(spy.frames.length, 1);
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
    assert.strictEqual(spy.frames.length, 1, 'and the TTS still fired');
  } finally { spy.restore(); }
});

// ── 3. Payload contract + kill switch ─────────────────────────────────────────

console.log('── #59-3: payload contract, truncation, kill switch ──');

test('long messages are truncated to the knob cap', async () => {
  const tts = fresh();
  const spy = spySections();
  try {
    await tts.processMessage({
      platform: 'youtube', videoId: 'v1', type: 'superchat',
      username: 'long Larry', message: 'x'.repeat(1000), amount: 10, currency: 'USD',
    });
    assert.ok(spy.frames[0].text.length <= 300, 'capped at 300 chars: ' + spy.frames[0].text.length);
  } finally { spy.restore(); }
});

test('the kill switch silences everything without touching the pipeline', async () => {
  const tts = fresh();
  tts._setKnobsForTest({ enabled: false });
  const q = fakeQueue();
  tts.init({ queue: q });
  const spy = spySections();
  try {
    q.reg.donation({ platform: 'twitch', type: 'bits', username: 'mina', amount: 1000, message: 'mute test' });
    const res = await tts.processMessage({
      platform: 'youtube', videoId: 'v1', type: 'superchat',
      username: 'mina', message: 'mute test 2', amount: 5, currency: 'USD',
    });
    await settle();
    assert.strictEqual(spy.frames.length, 0, 'nothing spoken while muted');
    assert.strictEqual(res.message.type, 'superchat', 'pipeline untouched');
  } finally { spy.restore(); }
});

// ── 4. Wiring: overlay page, dashboard action ─────────────────────────────────

console.log('── #59-4: overlay page + dashboard test button ──');

test('the /tts overlay page is registered for the Overlays tab', () => {
  const pages = overlayServer.listOverlayPages();
  const page = pages.find(p => p.route === '/tts');
  assert.ok(page, '/tts page declared');
  assert.strictEqual(page.sectionId, 'tts', 'listens to the tts section');
  assert.strictEqual(page.source, 'tts');
  assert.ok(page.title && page.description, 'titled for the dashboard card');
});

test('the dashboard tts-test action speaks through the same pipeline', async () => {
  const tts = fresh();
  // The dashboard façade registers actions into dashboard/actions.js;
  // _handlers() exposes the live registry for exactly this kind of test.
  const { _handlers } = require('../src/dashboard/actions');
  const handler = _handlers().get('tts-test');
  assert.strictEqual(typeof handler, 'function', 'tts-test registered');
  const spy = spySections();
  try {
    const out = await handler({ text: 'overlay wiring check' });
    assert.strictEqual(out.ok, true, 'action succeeds');
    assert.strictEqual(spy.frames.length, 1);
    assert.strictEqual(spy.frames[0].user, 'Test');
    assert.ok(spy.frames[0].text.includes('overlay wiring check'));
    assert.ok(tts._recentForTest().some(r => r.via === 'test'), 'shows up in the widget history');
  } finally { spy.restore(); }
});

test('init without a queue degrades gracefully', async () => {
  const tts = fresh();
  tts.init({}); // no queue key at all — must not throw
  await settle();
});

// ── run ───────────────────────────────────────────────────────────────────────

run();
