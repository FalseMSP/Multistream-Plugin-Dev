'use strict';

/**
 * issues-57.test.js — !clip command (issue #57).
 *
 * Covers both-platform capture, the Nightbot-style shared cooldown (mod
 * bypass included), per-chat reply routing (twitch / youtubeSession /
 * broadcast fallback), and the offline + failure paths — all via the
 * plugin's test hooks, no Helix, no discord.js. The rework (owner report:
 * "it never returns the link") additionally pins: the link is delivered
 * IMMEDIATELY from the clip id (no publish polling — a broken getClip path
 * can no longer swallow it), and failure replies name the actual cause
 * (missing login / missing clips:edit scope / offline).
 *
 * Run: node test/issues-57.test.js
 */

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

// Fresh plugin handle per test (top-level config.register is idempotent-ish
// but the cooldown state must start clean).
const fresh = () => {
  delete require.cache[require.resolve('../src/plugins/clip')];
  return require('../src/plugins/clip');
};

// ── Stub harness ─────────────────────────────────────────────────────────────

/** Record every call; resolves createClip/getClip from scripted replies. */
function makeTwitchStub({ clipUrl = 'https://clips.twitch.tv/TestClipSlug', failCreate = false } = {}) {
  const calls = { createClip: [], getClip: [] };
  const stub = {
    async createClip(opts) {
      calls.createClip.push(opts);
      if (failCreate) throw new Error('Twitch API 401: missing clips:edit scope');
      return { id: 'TestClipSlug', edit_url: 'https://www.twitch.tv/user/clip/TestClipSlug' };
    },
    async getClip(id) {
      calls.getClip.push(id);
      return clipUrl ? { id, url: clipUrl } : null;
    },
  };
  return { stub, calls };
}

/** Chat-reply recorder: twitch / youtube / youtubeSession each get an array. */
function makeChatReplyStub() {
  const sent = { twitch: [], youtube: [], youtubeSession: [] };
  return {
    sent,
    chatReply: {
      twitch:         (t) => { sent.twitch.push(t); },
      youtube:        (t) => { sent.youtube.push(t); },
      youtubeSession: (vid, t) => { sent.youtubeSession.push([vid, t]); },
    },
  };
}

/** stream-info stub with a togglable live flag. */
function makeStreamInfoStub(live = true) {
  return { isLive: () => live };
}

// Wait for pending _runClip promises to settle (fire-and-forget in
// processMessage). 50 ms is far more than a stubbed async hop needs.
const settle = (ms = 50) => new Promise(r => setTimeout(r, ms));

// ── 1. Both platforms clip the moment on Twitch ──────────────────────────────

console.log('── #57-1: !clip on both platforms creates the Twitch clip ──');

test('!clip on Twitch calls createClip once and posts the link back to Twitch chat', async () => {
  const clip = fresh();
  const { stub, calls } = makeTwitchStub();
  clip._setTwitchForTest(stub);
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { sent, chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  const result = await clip.processMessage({ platform: 'twitch', username: 'FalseMSP', message: '!clip', twitchBadges: '' });

  assert.strictEqual(result.message, null, 'command must be suppressed from the mirror');
  await settle();
  assert.strictEqual(calls.createClip.length, 1, 'createClip called exactly once');
  assert.ok(sent.twitch.some(t => t.includes('https://clips.twitch.tv/TestClipSlug')),
    'clip link posted to Twitch chat');
  assert.ok(sent.twitch.some(t => t.includes('@FalseMSP')), 'reply mentions the requester');
  assert.strictEqual(sent.youtube.length, 0, 'nothing broadcast to YouTube');
});

test('!clip on YouTube (with videoId) clips on Twitch and replies to that YT stream only', async () => {
  const clip = fresh();
  const { stub, calls } = makeTwitchStub();
  clip._setTwitchForTest(stub);
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { sent, chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  const result = await clip.processMessage({ platform: 'youtube', username: 'FalseMSP', message: '!clip', videoId: 'vid-789' });

  assert.strictEqual(result.message, null, 'suppressed from the mirror');
  await settle();
  assert.strictEqual(calls.createClip.length, 1, 'the capture is Twitch-side (createClip), per the issue');
  assert.ok(sent.youtubeSession.some(([vid, t]) => vid === 'vid-789' && t.includes('https://clips.twitch.tv/TestClipSlug')),
    'link sent to the YT session the command came from');
  assert.ok(sent.youtubeSession.some(([, t]) => t.includes('FalseMSP') && !t.includes('@FalseMSP')),
    'YouTube reply uses the plain name (no @ syntax on YT)');
  assert.strictEqual(sent.youtube.length, 0, 'no broadcast — only the origin session');
  assert.strictEqual(sent.twitch.length, 0, 'no cross-post to Twitch chat');
});

test('!clip on YouTube without videoId falls back to the all-sessions broadcast', async () => {
  const clip = fresh();
  const { stub } = makeTwitchStub();
  clip._setTwitchForTest(stub);
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { sent, chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  await clip.processMessage({ platform: 'youtube', username: 'alice', message: '!clip' });
  await settle();
  assert.ok(sent.youtube.some(t => t.includes('https://clips.twitch.tv/TestClipSlug')),
    'broadcast fallback delivers the link');
});

test('!clip with trailing text still triggers; non-commands pass through untouched', async () => {
  const clip = fresh();
  const { stub, calls } = makeTwitchStub();
  clip._setTwitchForTest(stub);
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  const passthrough = await clip.processMessage({ platform: 'twitch', username: 'bob', message: 'nice clip bro', twitchBadges: '' });
  assert.notStrictEqual(passthrough.message, null, 'ordinary chat mentioning "clip" is not hijacked');
  assert.strictEqual(calls.createClip.length, 0, 'no clip made for ordinary chat');

  await clip.processMessage({ platform: 'twitch', username: 'bob', message: '!clip plz', twitchBadges: '' });
  await settle();
  assert.strictEqual(calls.createClip.length, 1, '!clip with trailing words still triggers');
});

// ── 2. Nightbot-style cooldown ────────────────────────────────────────────────

console.log('── #57-2: cooldown (one shared window, mod bypass) ──');

test('second !clip inside the window is refused with a nudge, no second Helix call', async () => {
  const clip = fresh();
  clip._setCooldownForTest(30);
  const { stub, calls } = makeTwitchStub();
  clip._setTwitchForTest(stub);
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { sent, chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  await clip.processMessage({ platform: 'twitch', username: 'alice', message: '!clip', twitchBadges: '' });
  await settle();
  assert.strictEqual(calls.createClip.length, 1, 'first !clip accepted');

  const result = await clip.processMessage({ platform: 'twitch', username: 'bob', message: '!clip', twitchBadges: '' });
  assert.strictEqual(result.message, null, 'refused !clip is still a command — suppressed');
  await settle();
  assert.strictEqual(calls.createClip.length, 1, 'cooldown blocked the second Helix call');
  const nudge = sent.twitch.find(t => t.includes('try again in'));
  assert.ok(nudge, 'nudge message sent');
  assert.ok(nudge.includes('@alice'), 'nudge says who already clipped');
  assert.ok(/\d+s/.test(nudge), 'nudge includes a seconds countdown');
});

test('cooldown is shared across platforms (Twitch clip blocks a YouTube !clip)', async () => {
  const clip = fresh();
  clip._setCooldownForTest(30);
  const { stub, calls } = makeTwitchStub();
  clip._setTwitchForTest(stub);
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { sent, chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  await clip.processMessage({ platform: 'twitch', username: 'alice', message: '!clip', twitchBadges: '' });
  await clip.processMessage({ platform: 'youtube', username: 'carol', message: '!clip', videoId: 'vid-1' });
  await settle();
  assert.strictEqual(calls.createClip.length, 1, 'one capture across both platforms');
  assert.ok(sent.youtubeSession.some(([, t]) => t.includes('try again in')),
    'YouTube refuser gets the nudge too');
});

test('mod / broadcaster / VIP badges bypass the cooldown', async () => {
  const clip = fresh();
  clip._setCooldownForTest(30);
  const { stub, calls } = makeTwitchStub();
  clip._setTwitchForTest(stub);
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  await clip.processMessage({ platform: 'twitch', username: 'alice', message: '!clip', twitchBadges: '' });
  for (const badges of ['broadcaster/1', 'moderator/1,vip/0', 'vip/0']) {
    await clip.processMessage({ platform: 'twitch', username: 'streamer', message: '!clip', twitchBadges: badges });
  }
  await settle();
  assert.strictEqual(calls.createClip.length, 4, 'streamer-side badges pass the gate every time');
});

test('cooldown expires and a new !clip is accepted', async () => {
  const clip = fresh();
  clip._setCooldownForTest(0.05); // 50 ms — the clamp allows sub-second test values
  const { stub, calls } = makeTwitchStub();
  clip._setTwitchForTest(stub);
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  await clip.processMessage({ platform: 'twitch', username: 'alice', message: '!clip', twitchBadges: '' });
  await settle(80); // let the window lapse
  await clip.processMessage({ platform: 'twitch', username: 'bob', message: '!clip', twitchBadges: '' });
  await settle();
  assert.strictEqual(calls.createClip.length, 2, 'window lapsed — second clip accepted');
});

// ── 3. Reply routing + error paths ─────────────────────────────────────────────

console.log('── #57-3: link delivery, offline gate, failure paths ──');

test('offline stream is refused with a chat line, no Helix call', async () => {
  const clip = fresh();
  const { stub, calls } = makeTwitchStub();
  clip._setTwitchForTest(stub);
  clip._setStreamInfoForTest(makeStreamInfoStub(false));
  const { sent, chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  await clip.processMessage({ platform: 'twitch', username: 'alice', message: '!clip', twitchBadges: '' });
  await settle();
  assert.strictEqual(calls.createClip.length, 0, 'no capture while offline');
  assert.ok(sent.twitch.some(t => t.includes('not live')), 'chat told the stream is offline');
});

test('Helix failure surfaces as a chat line that names the fix (never silent)', async () => {
  const clip = fresh();
  clip._setTwitchForTest({
    async createClip() { throw new Error('Twitch API 401: missing clips:edit scope'); },
    async getClip()    { return null; },
  });
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { sent, chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  await clip.processMessage({ platform: 'twitch', username: 'alice', message: '!clip', twitchBadges: '' });
  await settle();
  assert.ok(sent.twitch.some(t => t.includes('twitch_auth.js')),
    'auth failure tells the operator how to fix it: ' + sent.twitch.join(' | '));
});

test('unknown Helix failure still surfaces as the generic chat line', async () => {
  const clip = fresh();
  clip._setTwitchForTest({
    async createClip() { throw new Error('Helix blew up'); },
    async getClip()    { return null; },
  });
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { sent, chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  await clip.processMessage({ platform: 'twitch', username: 'alice', message: '!clip', twitchBadges: '' });
  await settle();
  assert.ok(sent.twitch.some(t => t.includes('Could not create the clip')),
    'failure message posted to the origin chat');
});

test('missing broadcaster token points at the one-time login, not a shrug', async () => {
  const clip = fresh();
  clip._setTwitchForTest({
    async createClip() { throw new Error('Missing User OAUTH Token — run twitch-auth.js'); },
    async getClip()    { return null; },
  });
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { sent, chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  await clip.processMessage({ platform: 'twitch', username: 'alice', message: '!clip', twitchBadges: '' });
  await settle();
  assert.ok(sent.twitch.some(t => t.includes('not set up yet') && t.includes('twitch_auth.js')),
    'setup hint posted: ' + sent.twitch.join(' | '));
});

test('the link is delivered instantly — a broken getClip path can no longer swallow it', async () => {
  // Regression for the owner's report: the old flow polled GET /clips until
  // published; if that confirmation path failed (bad app token, offline
  // GET, timeouts) chat NEVER got the link even though the clip existed.
  // Now the id IS the link — getClip is never even called.
  const clip = fresh();
  const { stub, calls } = makeTwitchStub();
  stub.getClip = async () => { throw new Error('app token broken — GET /clips always fails'); };
  clip._setTwitchForTest(stub);
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { sent, chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  await clip.processMessage({ platform: 'twitch', username: 'alice', message: '!clip', twitchBadges: '' });
  await settle();
  assert.strictEqual(calls.createClip.length, 1, 'capture was made');
  assert.strictEqual(calls.getClip.length, 0, 'no publish polling at all');
  assert.ok(sent.twitch.some(t => t.includes('https://clips.twitch.tv/TestClipSlug')),
    'link posted immediately from the clip id: ' + sent.twitch.join(' | '));
});

test('!commands listing registers !clip as dynamic (add-commands leaves it alone)', () => {
  const clip = fresh();
  // onChatReady registers !clip into the shared commands-list state; the
  // test-suite state snapshot in run-tests.sh restores state.json after.
  clip.onChatReady({ twitch: () => {}, youtube: () => {}, youtubeSession: () => {} });
  const registry = require('../src/plugins/commands-list');
  const entry = registry.getCommands().find(c => c.trigger === 'clip');
  assert.ok(entry, '!clip appears in the !commands listing');
  assert.strictEqual(entry.dynamic, true, 'flagged dynamic — owned by this plugin');
  assert.strictEqual(entry.platform, null, 'available on BOTH platforms (no platform restriction)');
  registry.removeCommand('clip');
});

test('missing twitch module replies with a configuration error', async () => {
  const clip = fresh();
  clip._setTwitchForTest(null);
  clip._setStreamInfoForTest(makeStreamInfoStub(true));
  const { sent, chatReply } = makeChatReplyStub();
  clip._setChatReplyForTest(chatReply);

  await clip.processMessage({ platform: 'twitch', username: 'alice', message: '!clip', twitchBadges: '' });
  await settle();
  assert.ok(sent.twitch.some(t => t.includes('not configured')), 'configuration error surfaced');
});

// ── run ───────────────────────────────────────────────────────────────────────

run();
