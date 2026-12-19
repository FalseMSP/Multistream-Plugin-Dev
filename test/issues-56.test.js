'use strict';

/**
 * issues-56.test.js — regression test for issue #56 ("console spam").
 *
 *   Symptom (issue body):
 *     21:42:56 [WARN ] [replacement-fields] resolver for $uptime threw: started is not defined
 *
 *   Root cause: _builtinUptime() read startedAt from the snapshot but then
 *   subtracted an undefined `started` — a ReferenceError, but only on the
 *   LIVE path (the offline early-return hides the bug, which is why the
 *   offline-default test in issues-47-55 never caught it). applyFields()
 *   resolves EVERY registered field for any $-containing text — chat
 *   commands, onscreen-text payloads, conditions — so one throwing
 *   resolver meant one warn line per evaluated text: constant console
 *   spam the whole time the stream was live.
 *
 *   Fix: subtract startedAt. These tests stub a LIVE stream-info snapshot
 *   (the resolver requires it lazily inside the function, so a module-
 *   cache stub is what it sees) and record logger.warn output — before
 *   the fix, the first test fails with the exact warn line from the
 *   issue and '—' in place of the duration.
 *
 * Run: node test/issues-56.test.js
 */

// The discord.js shim hook (issue #36) — resolvers lazily require plugins
// (sub-counter via $subs, …) that require('discord.js') at load time; same
// as production boot, they must survive the package being absent.
require('../src/plugins/discord/hook').ensureDiscordShim();

const assert = require('assert');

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

// Fresh module handles per test (replacement-fields keeps registry state).
const fresh = (p) => { delete require.cache[require.resolve(p)]; return require(p); };

// ── Logger recorder ─────────────────────────────────────────────────────────
// Installed for the whole process BEFORE any repo module loads, so every
// log.warn from any resolver (or the dashboard/plugin chain they lazily
// require) is captured instead of printed. The assertions filter for the
// '[replacement-fields] resolver … threw' spam line from the issue; the
// unrelated DASHBOARD_PASSWORD-style require-time warnings stay recorded
// but ignored.
const warnLog = [];
{
  const loggerPath = require.resolve('../src/logger');
  require.cache[loggerPath] = {
    id: loggerPath, filename: loggerPath, loaded: true,
    exports: {
      debug: () => {},
      info:  () => {},
      warn:  (...a) => warnLog.push(a.map(String).join(' ')),
      error: (...a) => warnLog.push(a.map(String).join(' ')),
    },
  };
}

/** The issue #56 spam lines: `[replacement-fields] resolver for $x threw: …` */
const resolverWarns = () => warnLog.filter(l => l.includes('[replacement-fields] resolver'));

// ── Live-stream-info stub ────────────────────────────────────────────────────
// _builtinUptime (and the other stream-info-reading built-ins) require
// './stream-info' LAZILY inside the resolver, so a module-cache stub is
// what they see. The real module schedules poll timers at load time — the
// stub avoids that and keeps the test hermetic; it exports the same
// read accessors the built-ins use.
function stubStreamInfo({ isLive, startedAt, title }) {
  const siPath = require.resolve('../src/stream-info');
  const snap = {
    isLive: !!isLive, title: title ?? null, startedAt,
    viewers: 0, twitchViewers: 0, ytViewers: 0,
    gameName: null, gameId: null, gameSinceAt: null, fetchedAt: 0,
  };
  require.cache[siPath] = {
    id: siPath, filename: siPath, loaded: true,
    exports: {
      isLive:            () => snap.isLive,
      getSnapshot:       () => ({ ...snap }),
      getViewerCount:    () => (snap.isLive ? snap.viewers : 0),
      getActiveGame:     () => null,
      getCurrentSession: () => null,
      getLastSession:    () => null,
    },
  };
  return () => { delete require.cache[siPath]; };
}

const H = 3600000, M = 60000;

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── issue #56: $uptime live path (was: "started is not defined") ──');
// ═════════════════════════════════════════════════════════════════════════════

test('live $uptime → "2h 14m", resolver no longer throws or warns', () => {
  const rf = fresh('../src/replacement-fields');
  rf._resetForTest();
  const restore = stubStreamInfo({ isLive: true, startedAt: Date.now() - (2 * H + 14 * M) });
  try {
    warnLog.length = 0;
    const out = rf.applyFields('live for $uptime');
    assert.ok(out.includes('2h 14m'), 'formats the duration, got: ' + out);
    assert.strictEqual(resolverWarns().length, 0,
      'the issue #56 warn line must be gone; got: ' + resolverWarns().join(' | '));
  } finally { restore(); rf._resetForTest(); }
});

test('live under an hour → "14m" (minutes-only formatting)', () => {
  const rf = fresh('../src/replacement-fields');
  rf._resetForTest();
  const restore = stubStreamInfo({ isLive: true, startedAt: Date.now() - 14 * M });
  try {
    warnLog.length = 0;
    const out = rf.applyFields('up $uptime');
    assert.ok(out.includes('14m'), 'minutes-only format, got: ' + out);
    assert.strictEqual(resolverWarns().length, 0, 'no resolver warn');
  } finally { restore(); rf._resetForTest(); }
});

test('clock skew: startedAt in the future → "just started"', () => {
  const rf = fresh('../src/replacement-fields');
  rf._resetForTest();
  const restore = stubStreamInfo({ isLive: true, startedAt: Date.now() + 5 * M });
  try {
    const out = rf.applyFields('$uptime');
    assert.ok(out.includes('just started'), 'negative elapsed clamps, got: ' + out);
  } finally { restore(); rf._resetForTest(); }
});

test('offline still → "offline" (early return unaffected by the fix)', () => {
  const rf = fresh('../src/replacement-fields');
  rf._resetForTest();
  const restore = stubStreamInfo({ isLive: false, startedAt: null });
  try {
    warnLog.length = 0;
    const out = rf.applyFields('$uptime');
    assert.ok(out.includes('offline'), 'offline default preserved, got: ' + out);
    assert.strictEqual(resolverWarns().length, 0, 'no resolver warn');
  } finally { restore(); rf._resetForTest(); }
});

test('whole registry while LIVE: every built-in resolves, zero resolver warns', () => {
  // The spam mechanism: applyFields resolves EVERY registered field, so
  // ANY live-path throw would repeat per evaluated text. Sweep them all
  // with a live snapshot and assert not one resolver threw.
  const rf = fresh('../src/replacement-fields');
  rf._resetForTest();
  const names = rf.listFields().map(f => f.name);
  const restore = stubStreamInfo({ isLive: true, startedAt: Date.now() - (2 * H + 14 * M), title: 'TEST LIVE' });
  try {
    warnLog.length = 0;
    const out = rf.applyFields(names.join(' '));
    assert.ok(!out.includes('$'), 'no unresolved field left in: ' + out);
    assert.strictEqual(resolverWarns().length, 0,
      'no resolver throws while live: ' + resolverWarns().join(' | '));
    assert.ok(out.includes('2h 14m'), 'sweep carried the fixed $uptime, got: ' + out);
  } finally { restore(); rf._resetForTest(); }
});

run();
