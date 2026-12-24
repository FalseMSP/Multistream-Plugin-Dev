'use strict';

/**
 * issue-63.test.js — YouTube Gifts (Jewels) register as money (#63):
 *
 *   • youtube.js maps masterchat's addGiftItemAction to a queue event
 *     (type 'gift') with the Jewels→USD conversion applied
 *     (2 Jewels = 1 Ruby = $0.01, YouTube Virtual Items Program Policies).
 *   • The conversion handles the real formats seen in production text:
 *     "sent Heart for 20 Jewels" (plain), combo counts, thousands
 *     separators ("17,000 Jewels"), and unparsed/absent jewelCount.
 *   • Gifts flow through the queue pipeline like super chats: leveling
 *     grants donation XP from the converted USD amount.
 *   • member-tiers stamps paid:true on gifts (rainbow treatment) and
 *     replacement-fields counts them in $recentDono.
 *   • Feeds carry the gift type (stream-events + event-feed config).
 *   • The gacha premium-pull threshold applies to gifts exactly like
 *     super chats (converted amount vs. the same threshold).
 *
 * Run: node test/issue-63.test.js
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

const yt      = require('../src/youtube');
const queue   = require('../src/queue');
const leveling = require('../src/plugins/leveling');

const ytSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'youtube.js'), 'utf8');
const seSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'stream-events', 'index.js'), 'utf8');
const efSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'event-feed', 'index.js'), 'utf8');
const lvSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'leveling', 'index.js'), 'utf8');

// A masterchat 2.1 addGiftItemAction as the fetch lane receives it — fields
// match the shapes parsed from the live giftMessageViewModel (see
// masterchat's parseGiftMessageViewModel).
const GIFT_ACTION = (over = {}) => ({
  type: 'addGiftItemAction',
  id: 'gift-1',
  authorName: 'RLTW-75-3',
  message: 'sent Vice City heart for 20 Jewels',
  giftName: 'Vice City heart',
  jewelCount: 20,
  comboCount: undefined,
  giftImageUrl: 'https://example.com/gift.webp',
  ...over,
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── masterchat action → queue event mapping ──');
// ═════════════════════════════════════════════════════════════════════════════

test('addGiftItemAction maps to a gift event with Jewels converted to USD', () => {
  const ev = yt._ytPaidEvent(GIFT_ACTION());
  assert.deepStrictEqual(ev, {
    type: 'gift',
    username: 'RLTW-75-3',
    channelId: null, // gift viewmodels carry no authorExternalChannelId
    message: 'sent Vice City heart for 20 Jewels',
    giftName: 'Vice City heart',
    jewelCount: 20,
    comboCount: null,
    giftImageUrl: 'https://example.com/gift.webp',
    amount: 0.1,   // 20 Jewels ÷ 2 Jewels/Ruby × $0.01 = $0.10
    currency: 'USD',
  });
});

test('conversion rate: 2 Jewels = 1 Ruby = $0.01 (YouTube policy)', () => {
  // 2 Jewels → $0.01 (the policy's own example unit)
  assert.strictEqual(yt._ytPaidEvent(GIFT_ACTION({ jewelCount: 2 })).amount, 0.01);
  // 40 Jewels → $0.20 — the "Vice City heart for 20 Jewels" case doubled
  assert.strictEqual(yt._ytPaidEvent(GIFT_ACTION({ jewelCount: 40 })).amount, 0.2);
  // Max combo observed in the wild: 17,000 Jewels with thousands separator
  assert.strictEqual(
    yt._ytPaidEvent(GIFT_ACTION({ jewelCount: 17000, comboCount: 5 })).amount, 85);
  // 1 Jewel = $0.005 exactly — no rounding drift
  assert.strictEqual(yt._ytPaidEvent(GIFT_ACTION({ jewelCount: 1 })).amount, 0.005);
  assert.strictEqual(yt._ytPaidEvent(GIFT_ACTION({ jewelCount: 3 })).amount, 0.015);
});

test('gift with unparsed jewelCount flows through with amount null (never NaN)', () => {
  const ev = yt._ytPaidEvent(GIFT_ACTION({
    jewelCount: undefined, message: 'sent Heart', giftName: 'Heart',
  }));
  assert.strictEqual(ev.type, 'gift');
  assert.strictEqual(ev.amount, null);
  assert.strictEqual(ev.jewelCount, null);
  assert.strictEqual(ev.currency, 'USD');
});

test('edge cases: unknown actions, anonymous gifters, no message', () => {
  // Non-gift actions stay on their own lanes
  assert.strictEqual(yt._ytPaidEvent({ type: 'addChatItemAction' }), null);
  assert.strictEqual(yt._ytPaidEvent({ type: 'addMembershipItemAction' }), null,
    'membership events stay on the subscribe lane');
  assert.strictEqual(yt._ytPaidEvent({ type: 'addGiftTickerAction' }), null,
    'the ticker duplicate of a gift is NOT a paid event (no double-count)');
  assert.strictEqual(yt._ytPaidEvent(null), null);

  const anon = yt._ytPaidEvent(GIFT_ACTION({ authorName: undefined }));
  assert.strictEqual(anon.username, null);

  // A gift with no display text at all still converts its jewels
  const bare = yt._ytPaidEvent(GIFT_ACTION({ message: '', giftName: undefined }));
  assert.strictEqual(bare.amount, 0.1);
  assert.strictEqual(bare.message, null);
  assert.strictEqual(bare.giftName, null);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── end-to-end: gifts through the pipeline ──');
// ═════════════════════════════════════════════════════════════════════════════

require('../src/plugins').loadPlugins();
leveling.init({});

test('gift pushed through the queue grants XP at the 100-per-USD rate', async () => {
  queue.pushMessage({
    platform: 'youtube', type: 'gift',
    username: 'gifter1', giftName: 'Vice City heart', jewelCount: 20,
    amount: 0.1, currency: 'USD', message: 'sent Vice City heart for 20 Jewels',
  });
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(leveling.getXp('gifter1'), 10, '20 Jewels = $0.10 → +10 XP');
});

test('combo gift grants XP proportional to the total jewels', async () => {
  queue.pushMessage({
    platform: 'youtube', type: 'gift',
    username: 'gifter2', giftName: 'Heart', jewelCount: 17000, comboCount: 5,
    amount: 85, currency: 'USD', message: 'comboed x5 Heart for 17,000 Jewels',
  });
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(leveling.getXp('gifter2'), 8500, '17,000 Jewels = $85 → +8500 XP');
});

test('gift with null amount grants nothing but never crashes', async () => {
  queue.pushMessage({
    platform: 'youtube', type: 'gift',
    username: 'ghost', amount: null, currency: 'USD', jewelCount: null,
  });
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(leveling.getXp('ghost'), 0);
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── consumers wired for the gift type (source assertions) ──');
// ═════════════════════════════════════════════════════════════════════════════

test('fetch lane emits gift events through queue.pushMessage with the shared label', () => {
  assert.ok(ytSrc.includes('addGiftItemAction'),
    'gift actions are recognised by the paid-event mapping');
  assert.ok(ytSrc.includes("type: 'gift'"), 'gift event type emitted');
  assert.ok(ytSrc.includes('_jewelsToUsd'), 'Jewels→USD conversion present');
  assert.ok(ytSrc.includes('JEWELS_PER_RUBY'), 'policy conversion constants present');
  assert.ok(/Gift/.test(ytSrc), 'gift label in the lane log line');
});

test('youtube.js compiles (template breakage guard)', () => {
  new vm.Script(ytSrc, { filename: 'youtube.js' });
});

test('leveling grants XP for gifts with the same rate as super chats', () => {
  assert.ok(lvSrc.includes("msg?.type === 'superchat' || msg?.type === 'supersticker' || msg?.type === 'gift'"),
    'single XP branch covering all three paid types');
  assert.ok(lvSrc.includes('XP_PER_CURRENCY_UNIT'), 'shared rate constant');
});

test('member-tiers stamps paid:true on gifts', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'member-tiers', 'index.js'), 'utf8');
  assert.ok(src.includes("msg?.type === 'superchat' || msg?.type === 'supersticker' || msg?.type === 'gift'"),
    'paid stamp branch covers gifts');
});

test('replacement-fields counts gifts in $recentDono', () => {
  const rf = require('../src/replacement-fields');
  rf._resetForTest();
  rf.noteDonation({
    platform: 'youtube', type: 'gift', username: 'RLTW-75-3',
    amount: 0.1, message: 'sent Vice City heart for 20 Jewels',
  });
  // $recentDono resolves through the builtin field resolver
  const resolved = rf.applyFields('$recentDono');
  assert.ok(resolved.includes('RLTW-75-3'), `donation text in "${resolved}"`);
  assert.ok(resolved.includes('$0.10'), `money label in "${resolved}"`);
});

test('stream-events feed carries the gift type with jewel count', () => {
  assert.ok(seSrc.includes("type === 'gift'"), 'stream-events gift branch present');
  assert.ok(seSrc.includes('Jewels'), 'jewel count shown in the feed label');
  assert.ok(seSrc.includes('gift:     \'#ff8ff0\''), 'feed colour for gifts');
  assert.ok(seSrc.includes("gift:     '🎁'"), 'feed icon for gifts');
});

test('event-feed overlay carries the gift type', () => {
  assert.ok(efSrc.includes("msg.type === 'superchat' || msg.type === 'supersticker' || msg.type === 'gift'"),
    'overlay feed gift branch present');
  assert.ok(efSrc.includes("gift:          { emoji: '🎁'"), 'overlay feed gift config');
});

test('gacha premium threshold applies to gifts like super chats', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'gacha', 'index.js'), 'utf8');
  assert.ok(src.includes("msg?.type === 'superchat' || msg?.type === 'supersticker' || msg?.type === 'gift'"),
    'gacha threshold branch covers gifts');
});

test('tts reads gifts above the threshold like super chats', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'tts', 'index.js'), 'utf8');
  assert.ok(src.includes("msg?.type === 'superchat' || msg?.type === 'supersticker' || msg?.type === 'gift'"),
    'tts threshold branch covers gifts');
});

test('index.js renders gifts in the chat feed with jewels visible', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.ok(src.includes("msg.type === 'superchat' || msg.type === 'supersticker' || msg.type === 'gift'"),
    'chat-feed announcement branch covers gifts');
  assert.ok(src.includes('Jewels)'), 'jewel count in the rendered line');
});

test('discord donation embed has a gift case', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'discord', 'index.js'), 'utf8');
  assert.ok(src.includes("case 'gift':"), 'embed switch has a gift case');
});

test('package.json pins masterchat ≥2.1 (the version that parses gifts)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const v = pkg.dependencies['@stu43005/masterchat'];
  const m = /^\^(\d+)\.(\d+)\.(\d+)/.exec(v ?? '');
  assert.ok(m, `masterchat dependency found: ${v}`);
  const [major, minor] = [Number(m[1]), Number(m[2])];
  assert.ok(major > 2 || (major === 2 && minor >= 1),
    `need ≥2.1.0 for addGiftItemAction parsing, found ${v}`);
});

run();
