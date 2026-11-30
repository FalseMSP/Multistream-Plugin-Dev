'use strict';

/**
 * yt-ban-watch.test.js — bans/timeouts by OTHER YouTube mods, detected from
 * the get_live_chat moderation stream (src/yt-ban-watch.js):
 *   • author-wide message wipe (markChatItemsByAuthorAsDeletedAction /
 *     removeChatItemByAuthorAction) = ban guess → markBanned immediately
 *   • repeated single-message deletes (≥ threshold within window) = ban guess
 *   • retracted:true (author deleted their OWN message) never counts — and
 *     since issue #24 it ANNOUNCES a delete event instead (see
 *     yt-self-delete.test.js for that surface)
 *   • unknown authors (never spoke → no name) are logged and skipped
 *   • our own ytBan double-report dedupes via the banned-users registry
 *   • every mark flows into the same registry the dashboard/overlay consume
 *
 * Run: node test/yt-ban-watch.test.js
 */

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

const BANS_FILE = path.join(__dirname, '..', 'src', 'bans.json');
const priorBans = fs.existsSync(BANS_FILE) ? fs.readFileSync(BANS_FILE, 'utf8') : null;
try { fs.unlinkSync(BANS_FILE); } catch {}

const bannedUsers = require('../src/banned-users');
const banWatch    = require('../src/yt-ban-watch');

/** Synthetic session shaped like youtube.js sessions (participantCache + lazy watcher state). */
function makeSession() {
  return { participantCache: new Map(), _banWatch: undefined };
}

/** Capture registry marks for the duration of fn(). */
function captureMarks(fn) {
  const marks = [];
  const listener = (entry) => marks.push(entry);
  bannedUsers.onBan(listener);
  try { fn(); } finally { bannedUsers.offBan(listener); }
  return marks;
}

function cleanup() { for (const b of bannedUsers.listBanned()) bannedUsers.markUnbanned(b.username); }

// ── Author-wide wipes (what a permanent ban does) ────────────────────────────

test('author wipe marks the viewer banned with a resolved display name', () => {
  cleanup();
  const session = makeSession();
  session.participantCache.set('spammy', 'UC_SPAM_1');
  const marks = captureMarks(() => {
    banWatch.handleAction(session, {
      type: 'markChatItemsByAuthorAsDeletedAction',
      channelId: 'UC_SPAM_1',
      timestamp: new Date(),
    }, 'vid1');
  });
  assert.strictEqual(marks.length, 1, 'one ban mark expected');
  assert.strictEqual(marks[0].username, 'spammy');
  assert.strictEqual(marks[0].platform, 'youtube');
  assert.strictEqual(bannedUsers.isBanned('spammy'), true);
});

test('removeChatItemByAuthorAction (alt author-removal event) marks too', () => {
  cleanup();
  const session = makeSession();
  session.participantCache.set('wipeduser', 'UC_WIPE_1');
  const marks = captureMarks(() => {
    banWatch.handleAction(session, { type: 'removeChatItemByAuthorAction', channelId: 'UC_WIPE_1' }, 'vid1');
  });
  assert.strictEqual(marks.length, 1);
  assert.strictEqual(marks[0].username, 'wipeduser');
});

test('wipe of a channel that never spoke is skipped (name unattributable)', () => {
  cleanup();
  const session = makeSession();
  const marks = captureMarks(() => {
    banWatch.handleAction(session, {
      type: 'markChatItemsByAuthorAsDeletedAction',
      channelId: 'UC_NEVER_SPOKE',
    }, 'vid1');
  });
  assert.strictEqual(marks.length, 0, 'no name → no mark (only a log line)');
});

test('our own ytBan double-report (registry echo) fires the listener once', () => {
  cleanup();
  const session = makeSession();
  session.participantCache.set('double', 'UC_DOUBLE');
  // First mark = our own ytBan direct call; the wipe event then arrives.
  bannedUsers.markBanned('double', { platform: 'youtube', reason: 'Banned via mod action' });
  const marks = captureMarks(() => {
    banWatch.handleAction(session, { type: 'markChatItemsByAuthorAsDeletedAction', channelId: 'UC_DOUBLE' }, 'vid1');
  });
  assert.strictEqual(marks.length, 0, 'registry dedupe: same platform + still permanent → no re-fire');
  assert.strictEqual(bannedUsers.isBanned('double'), true);
});

// ── Single-message deletes accumulating to a ban guess ───────────────────────

function chat(session, id, username, channelId) {
  session.participantCache.set(username.toLowerCase(), channelId);
  banWatch.recordMessage(session, { id, username, channelId });
}

test('two deleted messages: below threshold, no ban', () => {
  cleanup();
  const session = makeSession();
  chat(session, 'm1', 'borderline', 'UC_B1');
  chat(session, 'm2', 'borderline', 'UC_B1');
  const marks = captureMarks(() => {
    banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: 'm1', retracted: false }, 'vid');
    banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: 'm2', retracted: false }, 'vid');
  });
  assert.strictEqual(marks.length, 0, 'threshold is 3 by default');
  assert.strictEqual(bannedUsers.isBanned('borderline'), false);
});

test('third delete within the window crosses the threshold and marks', () => {
  cleanup();
  const session = makeSession();
  chat(session, 'a1', 'spamdam', 'UC_S1');
  chat(session, 'a2', 'spamdam', 'UC_S1');
  chat(session, 'a3', 'spamdam', 'UC_S1');
  const marks = captureMarks(() => {
    for (const id of ['a1', 'a2', 'a3']) {
      banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: id, retracted: false }, 'vid');
    }
  });
  assert.strictEqual(marks.length, 1, '3 deletes = ban guess');
  assert.strictEqual(marks[0].username, 'spamdam');
  assert.ok(marks[0].reason.includes('3 messages'), `reason carries the count: ${marks[0].reason}`);
});

test('removeChatItemAction (the other single-delete event) counts too', () => {
  cleanup();
  const session = makeSession();
  chat(session, 'r1', 'removed', 'UC_R1');
  chat(session, 'r2', 'removed', 'UC_R1');
  chat(session, 'r3', 'removed', 'UC_R1');
  const marks = captureMarks(() => {
    for (const id of ['r1', 'r2', 'r3']) {
      banWatch.handleAction(session, { type: 'removeChatItemAction', targetId: id }, 'vid');
    }
  });
  assert.strictEqual(marks.length, 1);
  assert.strictEqual(marks[0].username, 'removed');
});

test('retracted:true is the author deleting their OWN message — never counts', () => {
  cleanup();
  const session = makeSession();
  chat(session, 'o1', 'shyspeaker', 'UC_O1');
  chat(session, 'o2', 'shyspeaker', 'UC_O1');
  chat(session, 'o3', 'shyspeaker', 'UC_O1');
  const marks = captureMarks(() => {
    for (const id of ['o1', 'o2', 'o3']) {
      banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: id, retracted: true }, 'vid');
    }
  });
  assert.strictEqual(marks.length, 0, 'self-retractions must not trigger a ban guess');
});

test('deletes older than the window do not accumulate (expiry)', () => {
  cleanup();
  const session = makeSession();
  chat(session, 'x1', 'oldspam', 'UC_X1');
  chat(session, 'x2', 'oldspam', 'UC_X1');
  banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: 'x1', retracted: false }, 'vid');
  banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: 'x2', retracted: false }, 'vid');
  // Age the two recorded deletes beyond the 5-minute window, then delete again.
  const counterKey = 'UC_X1';
  const st = session._banWatch;
  st.deleteCounts.set(counterKey, { username: 'oldspam', times: [Date.now() - 6 * 60_000, Date.now() - 5.5 * 60_000] });
  chat(session, 'x3', 'oldspam', 'UC_X1');
  const marks = captureMarks(() => {
    banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: 'x3', retracted: false }, 'vid');
  });
  assert.strictEqual(marks.length, 0, 'stale deletes expire; only 1 fresh delete counts');
});

test('unattributable delete (message aged out of the id map) is ignored', () => {
  cleanup();
  const session = makeSession();
  const marks = captureMarks(() => {
    banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: 'ghost_msg', retracted: false }, 'vid');
  });
  assert.strictEqual(marks.length, 0);
});

test('threshold short-circuit: already-banned users stop accumulating', () => {
  cleanup();
  const session = makeSession();
  bannedUsers.markBanned('already', { platform: 'youtube' });
  chat(session, 'b1', 'already', 'UC_Y1');
  const marks = captureMarks(() => {
    banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: 'b1', retracted: false }, 'vid');
  });
  assert.strictEqual(marks.length, 0, 'no duplicate work for users already on the books');
});

// ── Kill switch + wiring needles ─────────────────────────────────────────────

test('YT_BAN_WATCH=0 disables the watcher entirely', () => {
  process.env.YT_BAN_WATCH = '0';
  delete require.cache[require.resolve('../src/yt-ban-watch')];
  const disabled = require('../src/yt-ban-watch');
  const session = makeSession();
  session.participantCache.set('ignored', 'UC_IGN');
  const marks = captureMarks(() => {
    disabled.handleAction(session, { type: 'markChatItemsByAuthorAsDeletedAction', channelId: 'UC_IGN' }, 'vid');
    disabled.recordMessage(session, { id: 'i1', username: 'ignored', channelId: 'UC_IGN' });
  });
  delete process.env.YT_BAN_WATCH;
  assert.strictEqual(marks.length, 0, 'disabled watcher must produce zero marks');
  assert.strictEqual(session._banWatch, undefined, 'no watcher state even recorded');
});

test('youtube.js dispatch loop wires the watcher (needle guard)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'youtube.js'), 'utf8');
  assert.ok(/require\('\.\/yt-ban-watch'\)/.test(src), 'youtube.js must require the watcher');
  assert.ok(/banWatch\.handleAction\(session, action, videoId\)/.test(src), 'dispatch loop must feed actions');
  assert.ok(/banWatch\.recordMessage\(session, \{ id, username: displayName, channelId \}\)/.test(src), 'dispatch must bind chat messages for delete lookups');
  const watchSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'yt-ban-watch.js'), 'utf8');
  assert.ok(watchSrc.includes('markBanned'), 'watcher marks through the shared registry');
});

// ── Cleanup ──────────────────────────────────────────────────────────────────

cleanup();
if (priorBans !== null) fs.writeFileSync(BANS_FILE, priorBans);
else { try { fs.unlinkSync(BANS_FILE); } catch {} }

run();
