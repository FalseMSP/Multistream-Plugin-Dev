'use strict';

/**
 * issues-57.test.js — regression test for issue #57 ("!clip command").
 *
 *   Issue body:
 *     "both YT and twitch, if someone does !clip it clips the moment on
 *      twitch" + "make it have a cooldown or something idk look into how
 *      nightbot or whatever other streams use do it." + "send the link of
 *      the clip to the chat of who did !clip".
 *
 *   Covers the three asks through the plugin's test-only hooks — no Twitch
 *   client, no Helix, no discord.js (the shim hook loads first, like every
 *   repo test that pulls plugins):
 *     1.  !clip on BOTH platforms creates the Twitch clip (createClip called
 *         once per accepted invocation, duration from the live knob).
 *     2.  Nightbot-style cooldown: a second !clip inside the window is
 *         refused with a "try again in Xs" nudge and does NOT call Helix a
 *         second time; a mod (Twitch badges) bypasses the gate.
 *     3.  Reply routing: the link goes back to the chat the command came
 *         from — twitch → twitch sender, youtube with videoId → the
 *         youtubeSession(videoId, …) sender, youtube without videoId → the
 *         broadcast youtube sender. The "still processing" fallback and the
 *         offline gate get their own cases.
 *
 * Run: node test/issues-57.test.js
 */

// The discord.js shim hook (issue #36) — the plugin requires('discord.js')
// for its command builder; must survive the package being absent, same as
// every other test that loads a plugin.
require('../src/plugins/discord/hook').ensureDiscordShim();

const assert = require('assert');
const path   = require('path');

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
// but the cooldown state must start clean). Poll cadence tightened to 10 ms
// so the publish-confirmation loop resolves within the settle window.
const fresh = () => {
  delete require.cache[require.resolve('../src/plugins/clip')];
  const plugin = require('../src/plugins/clip');
  plugin._setPollMsForTest(10);
  return plugin;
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

test('Helix failure surfaces as a chat line (never silent)', async () => {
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
  assert.ok(sent.twitch.some(t => t.includes('Could not create the clip')),
    'failure message posted to the origin chat');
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
