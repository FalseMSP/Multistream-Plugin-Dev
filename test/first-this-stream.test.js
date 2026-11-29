'use strict';

/**
 * first-this-stream.test.js — regression tests for issue #22.
 *
 * Issue #22: "first time chat (this stream)" — an ORANGE banner in the
 * DASHBOARD ONLY when a returning viewer sends their first chat message of
 * the current stream, as distinct from the purple first-time-EVER highlight.
 * Purple takes precedence: a first-ever chatter is never shown the orange
 * banner. The tracker resets when a NEW stream starts (stream-info emits one
 * 'live' event per distinct started_at) and survives mid-stream bot restarts
 * via session.json.
 *
 * Run: node test/first-this-stream.test.js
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

// ── State-file snapshots ─────────────────────────────────────────────────────

const PLUGIN_DIR  = path.join(__dirname, '..', 'src', 'plugins', 'zfirst-time-chatter');
const SEEN_PATH   = path.join(PLUGIN_DIR, 'seen.json');
const SESSION_PATH = path.join(PLUGIN_DIR, 'session.json');
const seenSnapshot = fs.existsSync(SEEN_PATH) ? fs.readFileSync(SEEN_PATH, 'utf8') : null;

const PLUGIN_PATH = require.resolve('../src/plugins/zfirst-time-chatter');
const streamInfo  = require('../src/stream-info');
const realOnEvent = streamInfo.onStreamEvent;
let liveListener  = null; // the plugin's stream-start listener (recaptured per init)

function loadPluginFresh() {
  delete require.cache[PLUGIN_PATH];
  streamInfo.onStreamEvent = (fn) => { liveListener = fn; return realOnEvent(fn); };
  const plugin = require('../src/plugins/zfirst-time-chatter');
  plugin.init();
  return plugin;
}

function fireLive(startedAt) {
  liveListener({ type: 'live', snapshot: { startedAt } });
}

function writeSeen(obj) {
  fs.writeFileSync(SEEN_PATH, JSON.stringify(obj, null, 2), 'utf8');
}

function msg(platform, username, text, extra = {}) {
  return { platform, username, message: text ?? `hi from ${username}`, ...extra };
}

// ── Fixture: seen.json has returning chatters, no open session ─────────────

writeSeen({ twitch: ['returningone', 'streamvet', 'freshafterrestart'], youtube: ['ytperson'] });
if (fs.existsSync(SESSION_PATH)) fs.unlinkSync(SESSION_PATH);

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── flag logic: purple vs orange precedence ──');
// ═══════════════════════════════════════════════════════════════════════════

const plugin = loadPluginFresh();

test('first-ever chatter → purple flag only (orange suppressed)', async () => {
  const r = await plugin.processMessage(msg('twitch', 'newbie'));
  assert.strictEqual(r.message.firstTimer, true, 'must be flagged firstTimer');
  assert.strictEqual(r.message.firstThisStream, undefined,
    'purple takes precedence — no orange flag for first-ever chatters');
});

test('same chatter again this stream → no flags', async () => {
  const r = await plugin.processMessage(msg('twitch', 'newbie'));
  assert.strictEqual(r.message.firstTimer, undefined);
  assert.strictEqual(r.message.firstThisStream, undefined);
});

test('returning chatter first message THIS stream → orange flag only', async () => {
  const r = await plugin.processMessage(msg('twitch', 'returningone'));
  assert.strictEqual(r.message.firstThisStream, true, 'must be flagged firstThisStream');
  assert.strictEqual(r.message.firstTimer, undefined, 'returning chatter is not purple');
  assert.strictEqual(r.message.suppressDiscord, undefined,
    'dashboard-only: normal Discord chat must not be suppressed');
  assert.strictEqual(r.sideEffect, undefined, 'no Discord embed for the orange banner');
});

test('same returning chatter again this stream → no flags', async () => {
  const r = await plugin.processMessage(msg('twitch', 'returningone'));
  assert.strictEqual(r.message.firstThisStream, undefined);
});

test('per-platform: same username, unseen platform → purple beats orange', async () => {
  // returningone has chatted on Twitch before this test (fixture) but never
  // on YouTube → first-ever on YouTube → purple, even though it is also
  // their first YouTube message of this stream.
  const r = await plugin.processMessage(msg('youtube', 'returningone'));
  assert.strictEqual(r.message.firstTimer, true);
  assert.strictEqual(r.message.firstThisStream, undefined);
});

test('synthetic events are never flagged or marked seen', async () => {
  const r = await plugin.processMessage(msg('twitch', 'streamvet', 'raid thanks', { type: 'subscribe' }));
  assert.strictEqual(r.message.firstTimer, undefined);
  assert.strictEqual(r.message.firstThisStream, undefined);
  // Not marked as having chatted: their next real message still gets orange.
  const r2 = await plugin.processMessage(msg('twitch', 'streamvet'));
  assert.strictEqual(r2.message.firstThisStream, true,
    'synthetic event must not consume the one orange banner per stream');
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── stream session lifecycle (reset / resume / persistence) ──');
// ═══════════════════════════════════════════════════════════════════════════

test('new stream (different started_at) resets the tracker', async () => {
  fireLive(1000);                       // stream #1 starts
  const r1 = await plugin.processMessage(msg('twitch', 'streamvet'));
  assert.strictEqual(r1.message.firstThisStream, true, 'fresh session → orange');
  await plugin.processMessage(msg('twitch', 'streamvet')); // consumed

  fireLive(2000);                       // stream #2 starts → reset
  const r2 = await plugin.processMessage(msg('twitch', 'streamvet'));
  assert.strictEqual(r2.message.firstThisStream, true,
    'new stream must re-arm the orange banner');
  await plugin.processMessage(msg('twitch', 'streamvet')); // consumed
});

test('same started_at again (mid-stream restart) does NOT reset', async () => {
  fireLive(2000); // stream-info re-reports the SAME stream — no reset
  const r = await plugin.processMessage(msg('twitch', 'streamvet'));
  assert.strictEqual(r.message.firstThisStream, undefined,
    'resuming the same stream must keep the session set');
});

test('session.json persists the per-stream set keyed by started_at', () => {
  const raw = JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8'));
  assert.strictEqual(raw.startedAt, 2000);
  assert.ok(raw.twitch.includes('streamvet'), 'streamvet must be in the session set');
  assert.ok(Array.isArray(raw.youtube));
});

test('bot restart mid-stream resumes the session (no re-banner)', async () => {
  // Simulated restart: fresh module instance, session.json on disk from the
  // previous run, stream-info resumes WITHOUT emitting 'live'.
  const fresh = loadPluginFresh();
  // Restart path 1: init() sees a live stream with the SAME started_at.
  const r1 = await fresh.processMessage(msg('twitch', 'streamvet'));
  assert.strictEqual(r1.message.firstThisStream, undefined,
    'resumed session must remember streamvet already chatted');
  // Restart path 2: the 'live' event for the same stream arrives later.
  fireLive(2000);
  const r2 = await fresh.processMessage(msg('twitch', 'streamvet'));
  assert.strictEqual(r2.message.firstThisStream, undefined);
  // …while a returning chatter who hasn't chatted since the restart still
  // gets the banner (purple would take precedence for a first-ever user, so
  // this must be someone already in seen.json).
  const r3 = await fresh.processMessage(msg('twitch', 'freshafterrestart'));
  assert.strictEqual(r3.message.firstThisStream, true);
});

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── dashboard wiring (orange styles + purple precedence) ──');
// ═══════════════════════════════════════════════════════════════════════════

test('served dashboard page renders the orange banner, purple wins the ternary', () => {
  process.env.DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || 'test-pass-123';
  const { buildDashboardPage } = require('../src/dashboard/views/dashboard-page');
  const html = buildDashboardPage({ widgets: [] });

  // The orange machinery must exist in the served page.
  for (const needle of [
    'chat-msg--first-stream',
    'chat-first-stream-badge',
    '✦ first this stream',
    'firstThisStream',
  ]) {
    assert.ok(html.includes(needle), `dashboard page missing "${needle}"`);
  }

  // Purple precedence is pinned at the exact decision point: the row-class
  // ternary checks firstTimer BEFORE firstThisStream (whitespace-insensitive).
  const flat = html.replace(/\s+/g, '');
  assert.ok(
    flat.includes(`msg.firstTimer?'chat-msg--first-timer':(msg.firstThisStream?'chat-msg--first-stream':'')`),
    'row-class ternary must check firstTimer (purple) before firstThisStream (orange)'
  );
});

// ── Cleanup ─────────────────────────────────────────────────────────────────
streamInfo.onStreamEvent = realOnEvent;
process.on('exit', () => {
  if (seenSnapshot !== null) {
    try { fs.writeFileSync(SEEN_PATH, seenSnapshot, 'utf8'); } catch { /* best effort */ }
  } else {
    try { fs.unlinkSync(SEEN_PATH); } catch { /* best effort */ }
  }
  try { fs.unlinkSync(SESSION_PATH); } catch { /* best effort */ }
});

run();
