'use strict';
/**
 * Tests for the member-tiers plugin + the issue #26–#30 behaviours:
 *   • tier extraction from Twitch IRC badges / EventSub tiers / YT status
 *   • tier persistence + lapse detection
 *   • XP / points multipliers in leveling + yt-points
 *   • "!color rainbow" T3 gating (issue #27)
 *   • paid supers stamped + rendered rainbow (issue #29)
 *   • dashboard / overlay row markup (#28 / #30)
 *
 * Run: node test/member-tiers.test.js
 */

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');

// ── Tier extraction (pure functions) ────────────────────────────────────────

const memberTiers = require('../src/plugins/member-tiers');

assert.strictEqual(memberTiers.tierFromTwitchBadges('subscriber/3,vip/0'), 3, 'T3 badge → tier 3');
assert.strictEqual(memberTiers.tierFromTwitchBadges('subscriber/1'), 1, 'T1 badge → tier 1');
assert.strictEqual(memberTiers.tierFromTwitchBadges('subscriber/2'), 2, 'T2 badge → tier 2');
assert.strictEqual(memberTiers.tierFromTwitchBadges('founder/0'), 1, 'founder → tier 1 (paying supporter)');
assert.strictEqual(memberTiers.tierFromTwitchBadges('vip/0'), 0, 'non-sub badges → 0');
assert.strictEqual(memberTiers.tierFromTwitchBadges(''), 0, 'no badges → 0');

assert.strictEqual(memberTiers.tierFromEventsubTier('1000'), 1, 'EventSub 1000 → tier 1');
assert.strictEqual(memberTiers.tierFromEventsubTier('2000'), 2, 'EventSub 2000 → tier 2');
assert.strictEqual(memberTiers.tierFromEventsubTier('3000'), 3, 'EventSub 3000 → tier 3');
assert.strictEqual(memberTiers.tierFromEventsubTier(undefined), 0, 'missing EventSub tier → 0');

assert.strictEqual(memberTiers.tierFromYtStatus('Member'), 1, 'plain member → tier 1');
assert.strictEqual(memberTiers.tierFromYtStatus('Member (6 months)'), 1, 'duration member → tier 1');
assert.strictEqual(memberTiers.tierFromYtStatus('Tier 2'), 2, 'YT "Tier 2" → tier 2');
assert.strictEqual(memberTiers.tierFromYtStatus('Tier 3'), 3, 'YT "Tier 3" → tier 3');
assert.strictEqual(memberTiers.tierFromYtStatus(undefined), 0, 'no membership → 0');

// ── Multipliers (issue #26: 2x t1, 3x t2, 5x t3) ────────────────────────────

assert.deepStrictEqual(memberTiers.TIER_MULTIPLIERS, [1, 2, 3, 5], 'multiplier table 1/2/3/5');

memberTiers.recordTier('T1Viewer', 1, 'twitch');
memberTiers.recordTier('T2Viewer', 2, 'twitch');
memberTiers.recordTier('T3Viewer', 3, 'youtube');
assert.strictEqual(memberTiers.multiplierFor('T1Viewer'), 2, 't1 → ×2');
assert.strictEqual(memberTiers.multiplierFor('T2Viewer'), 3, 't2 → ×3');
assert.strictEqual(memberTiers.multiplierFor('T3Viewer'), 5, 't3 → ×5');
assert.strictEqual(memberTiers.multiplierFor('NonMember'), 1, 'no tier → ×1');
assert.strictEqual(memberTiers.multiplierFor('T3VIEWER'), 5, 'lookup is case-insensitive');

// ── processMessage: tier stamping + lapse detection ─────────────────────────

(async () => {
  // Twitch chat with a T2 badge → stamped memberTier 2.
  const t2msg = await memberTiers.processMessage({
    platform: 'twitch', username: 'BadgeUser', message: 'hi',
    twitchBadges: 'subscriber/2',
  });
  assert.strictEqual(t2msg.message.memberTier, 2, 'Twitch badge stamped onto message');
  assert.strictEqual(memberTiers.getTier('BadgeUser'), 2, 'tier recorded from chat badge');

  // Same viewer chats later WITHOUT the badge → lapse clears the tier.
  await memberTiers.processMessage({
    platform: 'twitch', username: 'BadgeUser', message: 'hi again',
    twitchBadges: '',
  });
  assert.strictEqual(memberTiers.getTier('BadgeUser'), 0, 'lapsed sub cleared');

  // YouTube member chat: status carries the tier.
  await memberTiers.processMessage({
    platform: 'youtube', username: 'YtMember', message: 'hello',
    ytMembershipStatus: 'Tier 2',
  });
  assert.strictEqual(memberTiers.getTier('YtMember'), 2, 'YT membership status recorded');

  // Cross-platform protection: a Twitch sub chatting on YouTube without
  // membership must NOT clear their Twitch tier.
  memberTiers.recordTier('CrossUser', 3, 'twitch');
  await memberTiers.processMessage({
    platform: 'youtube', username: 'CrossUser', message: 'on yt now',
    ytMembershipStatus: null,
  });
  assert.strictEqual(memberTiers.getTier('CrossUser'), 3, 'cross-platform chat does not clear tier');

  // Paid events stamped (issue #29).
  const paid = await memberTiers.processMessage({
    platform: 'youtube', type: 'superchat', username: 'BigSpender',
    message: 'great stream', amount: 5, currency: 'USD',
  });
  assert.strictEqual(paid.message.paid, true, 'superchat stamped paid:true');

  const sticker = await memberTiers.processMessage({
    platform: 'youtube', type: 'supersticker', username: 'StickerFan',
    message: null, amount: 2, currency: 'USD',
  });
  assert.strictEqual(sticker.message.paid, true, 'supersticker stamped paid:true');

  // ── Donation events record tiers (EventSub) ───────────────────────────────
  memberTiers.onDonation({ platform: 'twitch', type: 'sub', username: 'EventSubber', tier: '3000' });
  assert.strictEqual(memberTiers.getTier('EventSubber'), 3, 'EventSub sub event recorded tier 3');

  memberTiers.onDonation({ platform: 'twitch', type: 'subgift', username: 'Gifter', recipient: 'Gifted', tier: '1000' });
  assert.strictEqual(memberTiers.getTier('Gifter'), 1, 'subgift gifter recorded');
  assert.strictEqual(memberTiers.getTier('Gifted'), 1, 'subgift recipient recorded');

  memberTiers.onDonation({ platform: 'youtube', type: 'subscribe', username: 'NewYtMember' });
  assert.strictEqual(memberTiers.getTier('NewYtMember'), 1, 'YT membership event recorded (default tier 1)');

  // ── Persistence round-trip ────────────────────────────────────────────────
  // recordTier schedules a debounced save (2s). Wait for the flush, read the
  // file, verify the entry, then clean up — and register an exit hook so the
  // file never litters the working tree even if an assertion below throws.
  const TIERS_FILE = path.join(__dirname, '..', 'src', 'plugins', 'member-tiers', 'member-tiers.json');
  process.on('exit', () => { try { fs.rmSync(TIERS_FILE, { force: true }); } catch { /* best effort */ } });
  memberTiers.recordTier('PersistUser', 3, 'twitch');
  await new Promise(r => setTimeout(r, 2500)); // SAVE_DEBOUNCE_MS + slack
  const saved = JSON.parse(fs.readFileSync(TIERS_FILE, 'utf8'));
  assert.strictEqual(saved.persistuser.tier, 3, 'tier table persisted to disk');
  fs.rmSync(TIERS_FILE, { force: true });

  // ── user-colors rainbow gating (issue #27) ────────────────────────────────
  const userColors = require('../src/plugins/user-colors');
  userColors.init();
  const palette = userColors.getPalette();
  assert.ok(palette.some(c => c.name === 'rainbow'), 'rainbow in the !color palette');
  assert.strictEqual(userColors.setColor('NotT3', 'rainbow'), true, 'setColor accepts the name');

  // A T3 member CAN choose rainbow; a non-member cannot (command-level gate).
  memberTiers.recordTier('T3Person', 3, 'twitch');
  const replies = [];
  const send = (text) => replies.push(text);
  // Direct palette lookup + gate check — the command handler is exercised
  // via processMessage:
  await userColors.processMessage({
    platform: 'twitch', username: 'T3Person', message: '!color rainbow', videoId: null,
  });
  await userColors.processMessage({
    platform: 'twitch', username: 'NotAMember', message: '!color rainbow', videoId: null,
  });
  // T3Person: chosen colour = 'rainbow' sentinel; NotAMember: no entry set.
  assert.strictEqual(userColors.getColor('T3Person'), 'rainbow', 'T3 member set rainbow');
  assert.notStrictEqual(userColors.getColor('NotAMember'), 'rainbow', 'non-member denied rainbow');

  // ── Leveling multiplier integration (issue #26) ───────────────────────────
  const leveling = require('../src/plugins/leveling');
  leveling.init({});
  // T1Viewer has tier 1 → +1 XP message award becomes +2.
  const before = leveling.getXp('T1Viewer');
  await leveling.processMessage({ platform: 'twitch', username: 'T1Viewer', message: 'hello world' });
  const after = leveling.getXp('T1Viewer');
  assert.strictEqual(after - before, 2, 'tier-1 viewer earns 2x message XP');

  // Non-member baseline: 1 XP.
  const b2 = leveling.getXp('PlainViewer');
  await leveling.processMessage({ platform: 'twitch', username: 'PlainViewer', message: 'hello world' });
  assert.strictEqual(leveling.getXp('PlainViewer') - b2, 1, 'non-member earns 1x message XP');

  // ── Dashboard + overlay markup (issues #28 / #29 / #30) ───────────────────
  const dashSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'dashboard', 'views', 'dashboard-page.js'), 'utf8');
  assert.ok(dashSrc.includes('chat-msg--member-t2'), 'dashboard: t2 highlight class exists');
  assert.ok(dashSrc.includes('paid-rainbow'), 'dashboard: rainbow username class exists');
  assert.ok(dashSrc.includes('chat-member-badge'), 'dashboard: supporter badge class exists');
  assert.ok(dashSrc.includes('chat-mod-badge'), 'dashboard: mod badge class exists');

  const overlaySrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'plugins', 'zchat-overlay', 'index.js'), 'utf8');
  assert.ok(overlaySrc.includes('member-t2'), 'overlay: t2 highlight class exists');
  assert.ok(overlaySrc.includes('paid-rainbow'), 'overlay: rainbow username class exists');
  assert.ok(overlaySrc.includes('member-badge'), 'overlay: supporter badge class exists');

  console.log('✅ member-tiers + issues #26–#30 behaviour: all assertions passed');
})().catch(err => { console.error(err); process.exit(1); });
