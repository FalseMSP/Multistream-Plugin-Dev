// Tests for issues #34 (leaderboard commands) and #35 (YouTube identity
// across name changes).
// Run: node test/leaderboard-identity.test.js
'use strict';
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

const PLUG_DIR = path.join(__dirname, '..', 'src', 'plugins');
const leveling    = require('../src/plugins/leveling');
const watchStreak = require('../src/plugins/watch-streak');
const ytIdentity  = require('../src/plugins/yt-identity');
const ytPoints    = require('../src/plugins/0yt-points');
const memberTiers = require('../src/plugins/member-tiers');

const LEVELS_FILE   = path.join(PLUG_DIR, 'leveling', 'levels.json');
const STREAKS_FILE  = path.join(PLUG_DIR, 'watch-streak', 'streaks.json');
const IDENTITY_FILE = path.join(PLUG_DIR, 'yt-identity', 'yt-identity.json');
const POINTS_FILE   = path.join(PLUG_DIR, '0yt-points', '.yt-points.json');
const TIERS_FILE    = path.join(PLUG_DIR, 'member-tiers', 'member-tiers.json');

// Streak fixture dates — RELATIVE to "now" so the session-start reset logic
// ("gap > 1 day → streak reset") can never age these fixtures out.
const _ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const TODAY     = _ymd(new Date());
const PREV_DAY  = _ymd(new Date(Date.now() - 86_400_000));

for (const f of [LEVELS_FILE, STREAKS_FILE, IDENTITY_FILE, POINTS_FILE, TIERS_FILE]) {
  try { fs.unlinkSync(f); } catch {}
}

// Plugins keep module-level state — reload fresh instances per area by
// clearing require cache for the identity-dependent ones is overkill for
// these tests; they run in one process and the public APIs reset via the
// plugins' own reset paths. yt-identity has _resetForTest; the stores are
// file-backed and reset by deleting the files above plus calling loads.

let sent = [];
const chatReply = {
  twitch: (t) => { sent.push(String(t)); },
  youtube: (t) => { sent.push(String(t)); },
  youtubeSession: (vid, t) => { sent.push(String(t)); },
};

leveling.onChatReady(chatReply);
watchStreak.onChatReady(chatReply);

// ── #34: !lb — top-5 XP leaderboard, streamer excluded ─────────────────────

console.log('\n── #34: !lb leaderboard ──');

test('!lb shows top 5 by XP and excludes the streamer\'s rows', async () => {
  ytIdentity._resetForTest();
  leveling.setXp('RedLifemc', 999999);     // streamer (excluded)
  leveling.setXp('someone', 500);
  leveling.setXp('viewer2', 400);
  leveling.setXp('viewer3', 300);
  leveling.setXp('viewer4', 200);
  leveling.setXp('viewer5', 100);
  leveling.setXp('viewer6', 50);

  sent = [];
  const r = await leveling.processMessage({
    platform: 'youtube', username: 'anyuser', videoId: 'v1',
    message: '!lb',
  });
  assert.strictEqual(r.message, null, 'command suppressed from the feed');
  assert.strictEqual(sent.length, 1, 'one reply');
  const line = sent[0];
  assert.ok(line.includes('#1 someone (L'), 'top XP first');
  assert.ok(!line.toLowerCase().includes('redlifemc'), 'streamer excluded');
  assert.ok(!line.includes('L29') && !line.includes('L30'), 'no streamer level leaked');
  assert.ok(line.includes('#5'), 'five spots');
  assert.ok(!line.includes('#6'), 'only five spots');
});

test('!lb also excludes @RedLifeLive casing variant', async () => {
  leveling.setXp('@RedLifeLive', 999999);
  sent = [];
  await leveling.processMessage({
    platform: 'youtube', username: 'anyuser', videoId: 'v1',
    message: '!lb',
  });
  assert.ok(!sent[0].toLowerCase().includes('redlife'), '@RedLifeLive excluded');
});

test('!level now reports the lb spot', async () => {
  sent = [];
  const r = await leveling.processMessage({
    platform: 'youtube', username: 'viewer3', videoId: 'v1',
    message: '!level',
  });
  assert.strictEqual(r.message, null);
  // viewer3 has 300 XP → #3 of the non-excluded rows
  assert.ok(sent[0].includes('#3 on lb'), `rank in reply: ${sent[0]}`);
});

test('!level without XP has no rank', async () => {
  sent = [];
  await leveling.processMessage({
    platform: 'youtube', username: 'freshviewer', videoId: 'v1',
    message: '!level',
  });
  assert.ok(!sent[0].includes('on lb'), 'no rank when unranked');
  assert.ok(sent[0].includes('level 1'), 'fresh viewer is level 1');
});

// ── #34: !streak — own streak + leaderboard position ───────────────────────

console.log('\n── #34: !streak command ──');

test('!streak replies with own streak + position, and a hint when streakless', async () => {
  watchStreak._resetForTest();
  fs.writeFileSync(STREAKS_FILE, JSON.stringify({
    'youtube:alice': { streak: 5, lastDate: TODAY },
    'youtube:bob':   { streak: 3, lastDate: TODAY },
    'twitch:alice':  { streak: 2, lastDate: TODAY },
  }, null, 2));
  watchStreak._reloadForTest();

  sent = [];
  const r = await watchStreak.processMessage({
    platform: 'youtube', username: 'alice', videoId: 'v2', message: '!streak',
  });
  assert.strictEqual(r.message, null, 'command suppressed');
  assert.strictEqual(sent.length, 1);
  assert.ok(sent[0].includes('alice streak:'), 'greets the viewer');
  assert.ok(sent[0].includes('5 day(s)'), 'best platform streak shown');
  assert.ok(sent[0].includes('#1'), 'leaderboard position shown');

  // streakless viewer
  sent = [];
  await watchStreak.processMessage({
    platform: 'youtube', username: 'nobody', videoId: 'v2', message: '!streak',
  });
  assert.ok(sent[0].includes('no streak yet'), 'streakless hint');
});

test('!streak does not credit a streak day for the command message', async () => {
  watchStreak._resetForTest();
  fs.writeFileSync(STREAKS_FILE, JSON.stringify({
    'youtube:carol': { streak: 9, lastDate: PREV_DAY },
  }, null, 2));
  watchStreak._reloadForTest();
  await watchStreak.processMessage({
    platform: 'youtube', username: 'carol', videoId: 'v2', message: '!streak',
  });
  const data = JSON.parse(fs.readFileSync(STREAKS_FILE, 'utf8'));
  assert.strictEqual(data['youtube:carol'].streak, 9, 'streak not incremented');
});

// ── #35: yt-identity ────────────────────────────────────────────────────────

console.log('\n── #35: yt-identity ──');

test('observe / resolve / currentName / aliases / idOf basics', () => {
  ytIdentity._resetForTest();
  ytIdentity.observe('chanA', 'Reginald');
  assert.strictEqual(ytIdentity.currentName('chanA'), 'Reginald');
  assert.strictEqual(ytIdentity.resolve('chanA'), 'reginald');
  assert.strictEqual(ytIdentity.resolve('chanA', 'fallback'), 'reginald');
  assert.strictEqual(ytIdentity.resolve(null, 'SomeName'), 'somename');
  assert.strictEqual(ytIdentity.idOf('reginald'), 'chanA');

  ytIdentity.observe('chanA', 'Reginald III');   // rename
  assert.strictEqual(ytIdentity.currentName('chanA'), 'Reginald III');
  assert.deepStrictEqual(ytIdentity.aliasesOf('chanA'), ['reginald', 'reginald iii']);
  assert.strictEqual(ytIdentity.idOf('reginald iii'), 'chanA');
  assert.strictEqual(ytIdentity.idOf('reginald'), 'chanA', 'old alias still resolves the id');

  // same-name observe is a no-op (no duplicate alias churn)
  ytIdentity.observe('chanA', 'Reginald III');
  assert.deepStrictEqual(ytIdentity.aliasesOf('chanA'), ['reginald', 'reginald iii']);
});

test('processMessage normalises the username to the canonical name', async () => {
  ytIdentity._resetForTest();
  ytIdentity.observe('chanB', 'Dylan');
  // a message arriving under the canonical name passes unchanged
  let r = await ytIdentity.processMessage({ platform: 'youtube', channelId: 'chanB', username: 'Dylan', message: 'hi' });
  assert.strictEqual(r.message.username, 'Dylan');
  // twitch messages untouched
  r = await ytIdentity.processMessage({ platform: 'twitch', channelId: 'chanB', username: 'Dylan', message: 'hi' });
  assert.strictEqual(r.message.username, 'Dylan');
  // no channelId → untouched
  r = await ytIdentity.processMessage({ platform: 'youtube', username: 'Ghost', message: 'hi' });
  assert.strictEqual(r.message.username, 'Ghost');
});

// ── #35: rename migrators in the keyed stores ───────────────────────────────

console.log('\n── #35: rename migration across stores ──');

test('leveling XP row migrates on rename', async () => {
  ytIdentity._resetForTest();
  leveling.setXp('reginald', 2500);           // ≈ L11+
  const before = leveling.getLevel('reginald');
  ytIdentity.observe('chanC', 'reginald');    // seed the channel
  leveling.init();                             // registers the migrator
  ytIdentity.observe('chanC', 'Reginald III');
  assert.strictEqual(leveling.getXp('reginald iii'), 2500, 'XP followed the person');
  assert.strictEqual(leveling.getXp('reginald'), 0, 'old row gone');
  assert.strictEqual(leveling.getLevel('reginald iii'), before, 'level unchanged');
});

test('watch-streak row migrates on rename (longer streak wins)', async () => {
  ytIdentity._resetForTest();
  watchStreak._resetForTest();
  fs.writeFileSync(STREAKS_FILE, JSON.stringify({
    'youtube:reginald': { streak: 12, lastDate: TODAY },
    'youtube:reginald iii': { streak: 4, lastDate: TODAY },
  }, null, 2));
  watchStreak._reloadForTest();
  watchStreak.init();                          // registers the migrator
  ytIdentity.observe('chanD', 'reginald');
  ytIdentity.observe('chanD', 'Reginald III');
  const data = JSON.parse(fs.readFileSync(STREAKS_FILE, 'utf8'));
  assert.strictEqual(data['youtube:reginald iii'].streak, 12, 'longer streak won');
  assert.ok(!data['youtube:reginald'], 'old row deleted');
});

test('yt-points balance migrates on rename', async () => {
  ytIdentity._resetForTest();
  ytPoints.init({});                            // registers the migrator
  ytPoints.addPoints('reginald', 750, 'test');
  ytIdentity.observe('chanE', 'reginald');
  ytIdentity.observe('chanE', 'Reginald III');
  assert.strictEqual(ytPoints.getPoints('reginald iii'), 750, 'balance followed the person');
  assert.strictEqual(ytPoints.getPoints('reginald'), 0, 'old row gone');
});

test('member-tiers row migrates on rename (higher tier wins)', async () => {
  ytIdentity._resetForTest();
  fs.writeFileSync(TIERS_FILE, JSON.stringify({
    'reginald':   { tier: 2, platform: 'youtube', since: 1, source: 'event' },
    'reginald iii': { tier: 1, platform: 'youtube', since: 2, source: 'event' },
  }, null, 2));
  memberTiers.init({});                         // registers the migrator + loads
  ytIdentity.observe('chanF', 'reginald');
  ytIdentity.observe('chanF', 'Reginald III');
  assert.strictEqual(memberTiers.multiplierFor('reginald iii'), 3, 'tier-2 boost kept (×3)');
  assert.strictEqual(memberTiers.multiplierFor('reginald'), 1, 'old row gone');
});

// ── cleanup ─────────────────────────────────────────────────────────────────

for (const f of [LEVELS_FILE, STREAKS_FILE, IDENTITY_FILE, POINTS_FILE, TIERS_FILE]) {
  try { fs.unlinkSync(f); } catch {}
}

run();
