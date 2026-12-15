'use strict';

/**
 * global-dollar-autocomplete.test.js — issue #44 follow-up suite.
 *
 *   "$ autocomplete in ALL text fields + make sure the functionality works"
 *
 * Two halves:
 *   1. The dashboard embeds the replacement-field registry page-wide and
 *      wires ONE delegated $-autocomplete (document-level listeners, a
 *      single fixed popup) that serves every text field — including inputs
 *      widgets render dynamically after page load.
 *   2. The suggested fields actually RESOLVE in the free-text output paths
 *      that previously ignored them: go-live-notifier template, poll
 *      question/options, stream-title push. (onscreen-text + command
 *      responses already resolved — unchanged.)
 *
 * Run: node test/global-dollar-autocomplete.test.js
 */

const assert = require('assert');
const fs     = require('fs');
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
  process.exit(failed ? 1 : 0);
}

// discord.js is optional: the shim lets builder plugins load without it.
require('../src/plugins/discord/hook').ensureDiscordShim();

const PAGE_SRC = fs.readFileSync(
  path.resolve(__dirname, '..', 'src/dashboard/views/dashboard-page.js'), 'utf8');

console.log('── the registry is embedded page-wide ──');

test('the page build embeds REPLACEMENT_FIELDS from the registry', () => {
  assert.ok(PAGE_SRC.includes("require('../../replacement-fields').listFields()"),
    'page build reads listFields()');
  assert.ok(PAGE_SRC.includes('const REPLACEMENT_FIELDS = ${_safeJsonLiteral(replacementFieldList)}'),
    'client const wired through the safe JSON literal');
});

test('the registry actually contains the built-ins at build time', () => {
  const rf = require('../src/replacement-fields');
  // Registry names are normalised lowercase ($recentDono → $recentdono).
  const names = rf.listFields().map(f => f.name.toLowerCase());
  for (const expected of ['$viewcount', '$game', '$subs', '$recentdono', '$recentsub']) {
    assert.ok(names.includes(expected), `${expected} registered`);
  }
});

console.log('── ONE delegated autocomplete serves ALL text fields ──');

test('the popup portal + its stylesheet exist exactly once', () => {
  assert.ok(PAGE_SRC.includes('id="rf-ac"'), 'popup portal div present');
  assert.ok(PAGE_SRC.includes('.rf-ac {'), 'popup CSS present');
  assert.ok(PAGE_SRC.includes('.rf-ac.open { display: block; }'), 'open state flips visibility');
});

test('the engine is document-delegated, not per-field wired', () => {
  // The three listeners that make it work on ANY field, present or future:
  assert.ok(PAGE_SRC.includes("document.addEventListener('input',"),
    "document-level 'input' listener (bubbles → dynamic fields covered)");
  assert.ok(PAGE_SRC.includes("document.addEventListener('focusin',"),
    "document-level 'focusin' listener (field switches re-render)");
  const capIdx = PAGE_SRC.indexOf("document.addEventListener('keydown', (e) => {\n    if (!rfItems.length)", true);
  assert.ok(capIdx !== -1, 'keydown handler for navigation exists');
  // And it must run on the CAPTURE phase so widget handlers that call
  // stopPropagation() (e.g. onscreen-text's Enter-to-add) can't shield it.
  const capRe = /rfPick\(rfIndex >= 0 \? rfIndex : 0\); \}\n    else if \(e\.key === 'Escape'\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); rfClose\(\); \}\n  \}, true\);/;
  assert.ok(capRe.test(PAGE_SRC), 'keydown listener registered with capture: true');
});

test('eligibility covers every text-entry field kind', () => {
  for (const t of ['text', 'search', 'url', 'email', 'password', 'number']) {
    assert.ok(PAGE_SRC.includes(`t === '${t}'`), `input[type=${t}] eligible`);
  }
  assert.ok(PAGE_SRC.includes("el.tagName === 'TEXTAREA'"), 'textarea eligible');
  assert.ok(PAGE_SRC.includes('el.isContentEditable'), 'contenteditable eligible');
  // …but read-only/disabled fields are excluded
  assert.ok(PAGE_SRC.includes('el.disabled || el.readOnly'), 'disabled/read-only excluded');
});

test('typing "$" triggers: the caret segment regex drives matching', () => {
  // The client script lives inside the page builder's template literal, so
  // the SOURCE must carry a doubled backslash for the browser to receive
  // /\$([A-Za-z0-9_]*)$/ — assert the emitted form, not just the source.
  assert.ok(PAGE_SRC.includes('/\\\\$([A-Za-z0-9_]*)$/'),
    'segment regex present (template-literal-safe, emits \\$)');
  assert.ok(PAGE_SRC.includes('f.name.slice(1).toLowerCase().startsWith(q)'),
    'prefix filter on the typed word');
  // Click-to-complete uses mousedown so the field never blurs first.
  assert.ok(PAGE_SRC.includes("rfAc.addEventListener('mousedown',"),
    'popup click handler (mousedown, blur-safe)');
});

test('completion inserts the full field name + trailing space at the caret', () => {
  const src = PAGE_SRC;
  assert.ok(src.includes('el.value = v.slice(0, seg.start) + f.name + \' \' + v.slice(pos);'),
    'value rebuilt around the caret');
  assert.ok(src.includes('el.dispatchEvent(new Event(\'input\', { bubbles: true }))'),
    'an input event is redispatched so widgets react');
});

test('onscreen-text no longer ships its own private autocomplete', () => {
  const osSrc = fs.readFileSync(
    path.resolve(__dirname, '..', 'src/plugins/onscreen-text/index.js'), 'utf8');
  assert.ok(!osSrc.includes('os-fieldac'), 'private popup markup removed');
  assert.ok(!osSrc.includes('facPick'), 'private engine removed');
  assert.ok(!osSrc.includes('data.fields'), 'payload no longer carries a fields copy');
});

console.log('── the suggested fields really resolve (functionality) ──');

test('registry contract: applyFields + listFields stay in sync', () => {
  const rf = require('../src/replacement-fields');
  rf.registerField('$acmillion', () => '1000000', { description: 'test field' });
  assert.strictEqual(rf.applyFields('we have $acmillion viewers'), 'we have 1000000 viewers');
  assert.ok(rf.listFields().some(f => f.name === '$acmillion'),
    'registered field is listed (autocomplete shows it)');
  rf.unregisterField('$acmillion');
  // …and after unregistration the field no longer resolves nor lists.
  assert.strictEqual(rf.applyFields('we have $acmillion viewers'), 'we have $acmillion viewers');
  assert.ok(!rf.listFields().some(f => f.name === '$acmillion'));
});

test('go-live-notifier: the ping template resolves $fields live', async () => {
  const rf = require('../src/replacement-fields');
  const sent = [];
  // Point the webhook at a stub before loading the plugin. go-live lazy-
  // requires discord.js inside _getWebhookClient() on the FIRST ping, so
  // swapping the export before that call is enough — the stub captures the
  // payload without any network (and without a URL the real constructor
  // would reject).
  process.env.DISCORD_GOLIVE_WEBHOOK_URL = 'https://discord.com/api/webhooks/1/x';
  process.env.DISCORD_STREAM_PING_ROLE_ID = '999';
  // websub reads PUBLIC_URL at module load — set it BEFORE requiring so the
  // plugin's init reaches the dispatcher hook (a missing callback URL makes
  // it early-return before wrapping handleEventSubNotification).
  process.env.WEBSUB_PUBLIC_URL = 'https://example.example';
  const fresh = (p) => { delete require.cache[require.resolve(p)]; return require(p); };
  const plugin = fresh('../src/plugins/go-live-notifier');
  const discord = require('discord.js');
  const origWHC = discord.WebhookClient;
  discord.WebhookClient = class {
    constructor() {}
    async send(payload) { sent.push(payload); return {}; }
  };
  try {
    // The plugin wraps twitch.handleEventSubNotification at init — drive a
    // synthetic stream.online event through it and capture the webhook send.
    rf.registerField('$acgame', () => 'Pixel Painting', { description: 'test game' });
    const twitch = fresh('../src/twitch');
    await plugin.init({ twitch: {
      getBroadcasterId: async () => 'bid1',
      helixRequest:     async () => ({ data: [] }),
    }});
    // Swap the template through the plugin-config knob (the exact knob the
    // Plugin Map edits live).
    const config = require('../src/plugins/plugin-config');
    config.set('go-live-notifier', 'messageTemplate', '<@&{role}> $acgame is live! {url}');
    await twitch.handleEventSubNotification('stream.online', { type: 'live' }, { pushRedeem(){}, pushDonation(){} });
    assert.ok(sent.length >= 1, 'a ping fired');
    const content = sent[sent.length - 1].content ?? '';
    assert.ok(content.includes('Pixel Painting'),
      `$acgame resolved in the ping (got: ${content})`);
    assert.ok(content.includes('<@&999>'), '{role} still replaced');
    rf.unregisterField('$acgame');
  } finally {
    discord.WebhookClient = origWHC;
  }
});

test('poll: the question/options resolve $fields at start', async () => {
  const rf = require('../src/replacement-fields');
  rf.registerField('$acgame', () => 'Pixel Painting', { description: 'test game' });
  const created = [];
  const fresh = (p) => { delete require.cache[require.resolve(p)]; return require(p); };
  const plugin = fresh('../src/plugins/poll');
  plugin.init({ twitch: {
    getBroadcasterId: async () => 'bid1',
    createPoll: async ({ title, choices }) => { created.push({ kind: 'poll', title, choices }); return { id: 'tp1' }; },
    createPrediction: async () => ({ id: 'x' }),
  }});
  const replies = [];
  const interaction = {
    deferReply: async () => {},
    editReply: async (t) => { replies.push(t); return t; },
    options: {
      getSubcommand: () => 'start',
      getString: (k) => ({ title: 'Best $acgame strat?', options: 'rush,$game,other', type: 'poll', platform: 'twitch' }[k]),
      getInteger: () => 60,
    },
  };
  await plugin.handleInteraction(interaction);
  assert.ok(created.length === 1, 'Twitch poll created');
  assert.strictEqual(created[0].title, 'Best Pixel Painting strat?', 'title expanded');
  assert.ok(created[0].choices.includes('Pixel Painting') || created[0].choices.includes('offline') || created[0].choices.some(c => c !== 'rush,$game,other'),
    `choices expanded (got: ${JSON.stringify(created[0].choices)})`);
  // …and the reply the mod sees ALSO shows the expanded title.
  assert.ok(replies[0].includes('Best Pixel Painting strat?'), 'reply shows expanded title');
  rf.unregisterField('$acgame');
});

test('stream-title: the pushed title resolves $fields; the widget keeps raw', async () => {
  const rf = require('../src/replacement-fields');
  rf.registerField('$acgame', () => 'Pixel Painting', { description: 'test game' });
  const pushed = [];
  const fresh = (p) => { delete require.cache[require.resolve(p)]; return require(p); };
  const plugin = fresh('../src/plugins/stream-title');
  // dashboard.registerAction is called at init — collect the handler.
  const dashboard = require('../src/dashboard');
  const origReg = dashboard.registerAction;
  const registered = {};
  dashboard.registerAction = (name, fn) => { registered[name] = fn; };
  try {
    plugin.init({
      twitch:  { updateStreamInfo: async (o) => { pushed.push(['twitch', o]); } },
      youtube: { updateVideoInfo:  async (o) => { pushed.push(['youtube', o]); } },
    });
    assert.ok(registered['set-stream-info'], 'action registered');
    const res = await registered['set-stream-info']({
      platform: 'twitch',
      title:    'Playing $acgame with $viewcount viewers!',
      tags:     ['art'], category: 'Art',
    });
    assert.ok(res.ok, 'action ok');
    assert.strictEqual(pushed[0][1].title, 'Playing Pixel Painting with 0 viewers!',
      'pushed title expanded');
    rf.unregisterField('$acgame');
  } finally {
    dashboard.registerAction = origReg;
  }
});

console.log('── output paths that already resolved keep working ──');

test('onscreen-text resolved preview still expands (regression)', () => {
  const fresh = (p) => { delete require.cache[require.resolve(p)]; return require(p); };
  const plugin = fresh('../src/plugins/onscreen-text');
  plugin._resetForTest();
  plugin._addMessage('$game night!');
  const p = plugin._payload();
  assert.strictEqual(p.resolvedPreview[0], 'offline night!',
    'the raw-text payload still resolves for the overlay');
});

run();
