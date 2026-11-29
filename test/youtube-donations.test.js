'use strict';

/**
 * youtube-donations.test.js — YouTube paid-event handling:
 *
 *   • youtube.js maps masterchat's addSuperChatItemAction /
 *     addSuperStickerItemAction to queue events (type 'superchat' /
 *     'supersticker') via the exported _ytPaidEvent helper.
 *   • The fetch lane actually emits those events through queue.pushMessage.
 *   • leveling grants donation XP for both types (100 XP per currency unit).
 *   • queue.formatYtAmount renders "$5.00"-style labels (JPY/KRW have no
 *     minor unit).
 *   • Both event feeds (dashboard stream-events, OBS event-feed) carry the
 *     new types.
 *
 * Run: node test/youtube-donations.test.js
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

const yt   = require('../src/youtube');
const queue = require('../src/queue');
const leveling = require('../src/plugins/leveling');

const ytSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'youtube.js'), 'utf8');
const seSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'stream-events', 'index.js'), 'utf8');
const efSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'event-feed', 'index.js'), 'utf8');

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── masterchat action → queue event mapping ──');
// ═════════════════════════════════════════════════════════════════════════════

test('addSuperChatItemAction maps to a superchat event with runs stringified', () => {
  const ev = yt._ytPaidEvent({
    type: 'addSuperChatItemAction',
    id: 'sc-1',
    authorName: 'alice',
    authorChannelId: 'UC-1',
    message: [{ text: 'great stream' }, { text: ' 👋' }],
    amount: 5,
    currency: 'USD',
  });
  assert.deepStrictEqual(ev, {
    type: 'superchat',
    username: 'alice',
    channelId: 'UC-1',
    message: 'great stream 👋',
    amount: 5,
    currency: 'USD',
  });
});

test('addSuperStickerItemAction maps to a supersticker event with sticker fields', () => {
  const ev = yt._ytPaidEvent({
    type: 'addSuperStickerItemAction',
    id: 'st-1',
    authorName: 'bob',
    authorChannelId: 'UC-2',
    amount: 2.5,
    currency: 'EUR',
    stickerUrl: 'https://example.com/sticker.webp',
    stickerText: 'goat',
  });
  assert.strictEqual(ev.type, 'supersticker');
  assert.strictEqual(ev.message, 'goat', 'sticker text doubles as the message');
  assert.strictEqual(ev.stickerUrl, 'https://example.com/sticker.webp');
  assert.strictEqual(ev.stickerText, 'goat');
  assert.strictEqual(ev.amount, 2.5);
  assert.strictEqual(ev.currency, 'EUR');
});

test('edge cases: unknown actions, anonymous spenders, no message', () => {
  assert.strictEqual(yt._ytPaidEvent({ type: 'addChatItemAction' }), null);
  assert.strictEqual(yt._ytPaidEvent({ type: 'addMembershipItemAction' }), null,
    'membership events stay on the subscribe lane');
  assert.strictEqual(yt._ytPaidEvent(null), null);
  assert.strictEqual(yt._ytPaidEvent(undefined), null);

  const anon = yt._ytPaidEvent({
    type: 'addSuperChatItemAction', id: 'x', amount: 1, currency: 'USD', message: null,
  });
  assert.strictEqual(anon.username, null, 'authorName can be undefined (d.ts)');
  assert.strictEqual(anon.message, null);
});

test('formatYtAmount renders symbol-style labels (no decimals for JPY/KRW)', () => {
  assert.strictEqual(queue.formatYtAmount(5, 'USD'), '$5.00');
  assert.strictEqual(queue.formatYtAmount(2.5, 'EUR'), '€2.50');
  assert.strictEqual(queue.formatYtAmount(1000, 'JPY'), '¥1000');
  assert.strictEqual(queue.formatYtAmount(3000.7, 'KRW'), '₩3001');
  assert.strictEqual(queue.formatYtAmount(10, 'XYZ'), 'XYZ 10.00', 'unknown ISO code falls back');
  assert.strictEqual(queue.formatYtAmount(5, undefined), '5.00');
  assert.strictEqual(queue.formatYtAmount(null, 'USD'), null);
  assert.strictEqual(queue.formatYtAmount(undefined, 'USD'), null);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── end-to-end: paid events through the pipeline ──');
// ═════════════════════════════════════════════════════════════════════════════

// Full integration: register the real plugin pipeline so queue.pushMessage
// fans the message out to every plugin's processMessage (leveling included).
require('../src/plugins').loadPlugins();
leveling.init({});

test('supersticker pushed through the queue grants XP (100 per currency unit)', async () => {
  queue.pushMessage({
    platform: 'youtube', type: 'supersticker',
    username: 'stickerfan', amount: 5, currency: 'USD', stickerText: 'goat',
  });
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(leveling.getXp('stickerfan'), 500, '$5 sticker → +500 XP');
});

test('superchat through the queue still grants XP after the refactor', async () => {
  queue.pushMessage({
    platform: 'youtube', type: 'superchat',
    username: 'chatter', message: 'lets go', amount: 12.34, currency: 'USD',
  });
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(leveling.getXp('chatter'), 1234, '$12.34 → +1234 XP');
});

test('paid events with no amount or no username grant nothing but never crash', async () => {
  queue.pushMessage({ platform: 'youtube', type: 'supersticker', username: 'ghost', amount: null, currency: 'USD' });
  queue.pushMessage({ platform: 'youtube', type: 'superchat', username: null, amount: 9, currency: 'USD' });
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(leveling.getXp('ghost'), 0);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── lane emission + consumer wiring (source assertions) ──');
// ═════════════════════════════════════════════════════════════════════════════

test('fetch lane emits _ytPaidEvent results through queue.pushMessage', () => {
  assert.ok(ytSrc.includes('const paid = _ytPaidEvent(action);'),
    'the action loop must consult the paid-event mapping');
  assert.ok(ytSrc.includes("queue.pushMessage({ platform: 'youtube', ...paid });"),
    'paid events ride the onMessage lane (like subscribe/like)');
  assert.ok(ytSrc.includes('_ytPaidEvent,'),
    'helper exported for tests');
  // Must be wired BEFORE the membership branch so it wins the dispatch order.
  assert.ok(ytSrc.indexOf('const paid = _ytPaidEvent(action);')
           < ytSrc.indexOf("action.type === 'addMembershipItemAction'"),
    'paid-event branch must sit ahead of the membership branch');
});

test('youtube.js compiles (template breakage guard)', () => {
  new vm.Script(ytSrc, { filename: 'youtube.js' });
});

test('stream-events feed handles both paid types with the shared formatter', () => {
  assert.ok(seSrc.includes("type === 'supersticker'"), 'supersticker branch present');
  assert.ok(seSrc.includes("formatYtAmount(amount, currency)"), 'shared amount formatter used');
  assert.ok(seSrc.includes("supersticker: '#ffb300'"), 'feed colour for stickers');
  assert.ok(seSrc.includes("supersticker: '🏷️'"), 'feed icon for stickers');
  assert.ok(seSrc.includes('super sticker'), 'sticker label text');
});

test('event-feed overlay handles both paid types', () => {
  assert.ok(efSrc.includes("msg.type === 'superchat' || msg.type === 'supersticker'"),
    'overlay feed branch present');
  assert.ok(efSrc.includes("superchat:     { emoji: '💛', color: '#ffd700', label: 'Super Chat' }"));
  assert.ok(efSrc.includes("supersticker:  { emoji: '🏷️', color: '#ffb300', label: 'Super Sticker' }"));
  assert.ok(efSrc.includes('formatYtAmount'), 'overlay feed shows the amount');
});

test('leveling grants XP for both paid types with the same rate', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'leveling', 'index.js'), 'utf8');
  assert.ok(src.includes("msg?.type === 'superchat' || msg?.type === 'supersticker'"),
    'single XP branch for both paid types');
  assert.ok(src.includes('XP_PER_CURRENCY_UNIT'), 'shared rate constant');
});

run();
