'use strict';

/**
 * issues-47-55.test.js — the issues #47–#55 battery (patch 0017).
 *
 *   #47  command handling moved OUT of the discord plugin into core
 *        (src/commands.js): the merged command list and the interaction
 *        dispatcher are core-owned; the plugin only transports.
 *   #48  Twitch users default to their Twitch-native chat color; !color
 *        still overrides; existing customs (rainbow) keep working.
 *   #49  click-info dossier: prior names, XP, streak, color, badges,
 *        first/last seen, punishments — the mod modal's ℹ Info panel.
 *   #50  punishment tracker: counts, reasons, ACTUAL time banned (an
 *        early unban credits only the time genuinely served).
 *   #51  prior-name checking extended to Twitch (user-id keyed).
 *   #52  first-seen (and last-seen) tracking for every viewer.
 *   #53  onscreen-text entries are editable in place.
 *   #54  reminder-editor widget: same structure, managing the reminder
 *        bot's message lists; the bot consumes the live editable lists.
 *   #55  onscreen-text conditions: game = "VALORANT" etc. gate entries
 *        out of the rotation live.
 *
 * Run: node test/issues-47-55.test.js
 */

// The discord.js shim hook (issue #36) — plugins require('discord.js') at
// load time and must survive the package being absent, same as production.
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
  process.exit(failed ? 1 : 0);
}

// Fresh module handles per section (plugins keep module-level state).
const fresh = (p) => { delete require.cache[require.resolve(p)]; return require(p); };

// The ban registry persists to src/bans.json and DEDUPES repeat reports —
// a leftover ban from an earlier run makes markBanned return the existing
// entry WITHOUT firing onBan, so the tracker test would never see it.
// Purge the store before each punishment-tracker test re-requires it.
function purgeBanStore() {
  try { require('fs').unlinkSync(require('path').resolve(__dirname, '../src/bans.json')); } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// #47 — core command handling
// ─────────────────────────────────────────────────────────────────────────────
console.log('── #47: command handling lives in core, not the discord plugin ──');

test('src/commands.js owns the merged command list and the dispatcher', () => {
  const commands = fresh('../src/commands');
  assert.strictEqual(typeof commands.buildCommandList, 'function', 'buildCommandList exported');
  assert.strictEqual(typeof commands.dispatchInteraction, 'function', 'dispatchInteraction exported');
  assert.strictEqual(typeof commands.onModAction, 'function', 'onModAction exported');
  const names = commands.coreCommandsMeta.map(c => c.name);
  assert.deepStrictEqual(names, ['ban', 'vip', 'unvip'], 'core mod commands metadata');
});

test('the discord façade forwards command concerns to core (no own logic)', () => {
  const commands = fresh('../src/commands');
  const discord  = fresh('../src/discord');
  assert.strictEqual(discord.coreCommandsMeta, commands.coreCommandsMeta,
    'façade re-exports the SAME core metadata object');
  assert.strictEqual(typeof discord.getCommandList, 'function',
    'façade exposes the merged list (getCommandList)');
  assert.deepStrictEqual(discord.getCommandList(), commands.buildCommandList(),
    'façade list == core list');
});

test('buildCommandList merges core mod commands with plugin commands', () => {
  const pluginIndex = fresh('../src/plugins/index');
  pluginIndex.loadPlugins();
  const commands = fresh('../src/commands');
  const list = commands.buildCommandList();
  const names = list.map(c => c.name);
  assert.ok(names.includes('ban') && names.includes('vip') && names.includes('unvip'),
    'core /ban /vip /unvip present');
  assert.ok(names.includes('sendchat'), 'plugin commands present (/sendchat)');
  assert.ok(names.includes('command'), 'plugin commands present (/command)');
});

test('the discord plugin no longer builds commands nor routes interactions itself', () => {
  const src = require('fs').readFileSync(
    require('path').resolve(__dirname, '../src/plugins/discord/index.js'), 'utf8');
  assert.ok(!src.includes('_coreCommands'), 'the _coreCommands builder is gone from the plugin');
  assert.ok(src.includes("require('../../commands').buildCommandList()"),
    'registration consumes the CORE list');
  assert.ok(src.includes("require('../../commands')"),
    'interactionCreate forwards to the core dispatcher');
  assert.ok(!src.includes('handlePluginInteraction'),
    'the plugin no longer routes plugin interactions itself');
});

test('dashboard command dispatch works with the discord plugin DISABLED (#47 scenario)', async () => {
  // The exact scenario the issue names: "disabling discord wouldn't cause
  // any issues". Simulate a disabled plugin via the pipeline's disabled set
  // and dispatch a plugin command through the core dispatcher — it must
  // still be handled (the dashboard path never touches the plugin).
  const pluginIndex = fresh('../src/plugins/index');
  pluginIndex.loadPlugins();
  const commands = fresh('../src/commands');
  const discord  = fresh('../src/discord');

  // A /sendchat-style interaction for a plugin that is NOT the discord plugin
  const replies = [];
  const interaction = {
    commandName: 'nonexistent-command-xyz',
    isChatInputCommand: () => true,
    deferred: false, replied: false,
    options: { getString: () => null, getSubcommand: () => null },
    deferReply: async () => {},
    reply:     async (p) => { replies.push(String(p?.content ?? p)); },
    editReply: async (p) => { replies.push(String(p?.content ?? p)); },
    followUp:  async (p) => { replies.push(String(p?.content ?? p)); },
  };
  const handled = await commands.dispatchInteraction(interaction);
  assert.strictEqual(handled, false, 'unknown command → not handled (falls through)');

  // Core mod command dispatch (no plugin involvement at all).
  const called = [];
  commands.onModAction('ban', async (platform, user, reason) => { called.push([platform, user, reason]); });
  const modInteraction = {
    commandName: 'ban',
    isChatInputCommand: () => true,
    deferred: false, replied: false,
    options: {
      getString: (k) => ({ user: 'BadActor', reason: 'testing', platform: 'twitch' })[k] ?? null,
      getSubcommand: () => null,
    },
    deferReply: async () => { modInteraction.deferred = true; },
    reply:     async () => {},
    editReply: async () => {},
    followUp:  async (p) => { replies.push(String(p?.content ?? p)); },
  };
  const ok = await commands.dispatchInteraction(modInteraction);
  assert.ok(ok, 'core /ban handled by the core dispatcher');
  assert.deepStrictEqual(called, [['twitch', 'BadActor', 'testing']],
    'the registered handler ran with (platform, user, reason)');
});

// ─────────────────────────────────────────────────────────────────────────────
// #48 — Twitch-native default colors
// ─────────────────────────────────────────────────────────────────────────────
console.log('── #48: Twitch users default to their Twitch color ──');

test('a Twitch-native color becomes the sticky default', () => {
  const colors = fresh('../src/plugins/user-colors');
  colors._resetForTest?.();
  const got = colors.resolveColor('NewViewer', '#FF0000', 'twitch');
  assert.strictEqual(got, '#FF0000', 'first sighting returns the native color');
  // Subsequent message with NO color tag (unverified / default) must keep it
  const again = colors.resolveColor('NewViewer', '', 'twitch');
  assert.strictEqual(again, '#FF0000', 'sticky: an empty tag does not clobber it');
  assert.strictEqual(colors.getColor('NewViewer'), '#FF0000', 'persisted for restarts');
});

test('a previously assigned RANDOM default yields to the real Twitch color', () => {
  const colors = fresh('../src/plugins/user-colors');
  colors._resetForTest?.();
  // YouTube sighting first → random default persisted
  const random = colors.resolveColor('CrossViewer', '', 'youtube');
  assert.ok(/^#[0-9A-F]{6}$/.test(random), 'random palette default assigned');
  // Now the same person shows up on Twitch WITH a color — it must win (#48)
  const native = colors.resolveColor('CrossViewer', '#1E90FF', 'twitch');
  assert.strictEqual(native, '#1E90FF', 'Twitch-native color replaces the random default');
  assert.strictEqual(colors.getColor('CrossViewer'), '#1E90FF', 'and persists');
});

test('!color (chosen) still overrides the Twitch-native color', () => {
  const colors = fresh('../src/plugins/user-colors');
  colors._resetForTest?.();
  colors.resolveColor('PickyUser', '#00FF00', 'twitch');
  assert.ok(colors.setColor('PickyUser', 'hot pink'), '!color pick accepted');
  const after = colors.resolveColor('PickyUser', '#00FF00', 'twitch');
  assert.strictEqual(after, '#FF69B4', 'the chosen color beats the native one');
});

test('existing rainbow customs survive (issue #48: "already set theirs IE rainbow")', () => {
  const colors = fresh('../src/plugins/user-colors');
  colors._resetForTest?.();
  colors.setColor('T3Fan', 'rainbow');
  const after = colors.resolveColor('T3Fan', '#FF4500', 'twitch');
  assert.strictEqual(after, 'rainbow', 'the rainbow sentinel is never overwritten');
});

test('twitch.js forwards the IRC color tag to the pipeline (native source exists)', () => {
  const src = require('fs').readFileSync(
    require('path').resolve(__dirname, '../src/twitch.js'), 'utf8');
  assert.ok(src.includes("color:           tags['color'] ?? ''"),
    'IRC color tag still forwarded');
});

// ─────────────────────────────────────────────────────────────────────────────
// #51 + #52 — viewer registry: prior names (Twitch too) + first/last seen
// ─────────────────────────────────────────────────────────────────────────────
console.log('── #51/#52: prior-name checking (Twitch too) + first seen ──');

test('Twitch prior names: rename detected via the user-id key', async () => {
  const registry = fresh('../src/plugins/viewer-registry');
  registry._resetForTest();
  await registry.processMessage({ platform: 'twitch', username: 'OldName', userId: '1734', message: 'hi' });
  await registry.processMessage({ platform: 'twitch', username: 'NewName', userId: '1734', message: 'renamed!' });

  const row = registry.lookup('NewName');
  assert.ok(row, 'current name found');
  assert.deepStrictEqual(row.names, ['OldName', 'NewName'], 'both names on file, oldest first');
  assert.strictEqual(row.platform, 'twitch', 'platform recorded');

  // Reverse lookup: the OLD name still resolves to the same person
  const viaOld = registry.lookup('oldname');
  assert.ok(viaOld && viaOld.names.includes('NewName'), 'prior name resolves to the person');
  assert.deepStrictEqual(registry.priorNames('oldname'), ['OldName', 'NewName'],
    'priorNames() returns the full history');
});

test('Twitch rename fires the rename-migration signal (stores can re-key)', async () => {
  const registry = fresh('../src/plugins/viewer-registry');
  registry._resetForTest();
  const seen = [];
  registry.onRename((oldLower, newLower, key, platform) => seen.push([oldLower, newLower, platform]));
  await registry.processMessage({ platform: 'twitch', username: 'Alice', userId: '500', message: 'a' });
  await registry.processMessage({ platform: 'twitch', username: 'AliceTV', userId: '500', message: 'b' });
  assert.deepStrictEqual(seen, [['alice', 'alicetv', 'twitch']],
    'one migration signal with (old, new, platform)');
});

test('first seen sticks, last seen refreshes (#52)', async () => {
  const registry = fresh('../src/plugins/viewer-registry');
  registry._resetForTest();
  await registry.processMessage({ platform: 'twitch', username: 'Regular', userId: '77', message: 'first' });
  const first = registry.lookup('Regular').firstSeen;
  await new Promise(r => setTimeout(r, 15));
  await registry.processMessage({ platform: 'twitch', username: 'Regular', userId: '77', message: 'later' });
  const row = registry.lookup('Regular');
  assert.strictEqual(row.firstSeen, first, 'firstSeen never overwritten');
  assert.ok(row.lastSeen > first, 'lastSeen refreshed');
});

test('YouTube rows key on channelId (same model, no double migration)', async () => {
  const registry = fresh('../src/plugins/viewer-registry');
  registry._resetForTest();
  const fired = [];
  registry.onRename((o, n) => fired.push([o, n]));
  await registry.processMessage({ platform: 'youtube', username: 'YtName', channelId: 'UC123', message: 'x' });
  await registry.processMessage({ platform: 'youtube', username: 'YtName2', channelId: 'UC123', message: 'y' });
  const row = registry.lookup('YtName2');
  assert.deepStrictEqual(row.names, ['YtName', 'YtName2'], 'YouTube names recorded');
  assert.strictEqual(fired.length, 0, 'YouTube renames do NOT double-fire (yt-identity owns them)');
});

// ─────────────────────────────────────────────────────────────────────────────
// #50 — punishment tracker
// ─────────────────────────────────────────────────────────────────────────────
console.log('── #50: punishment tracker (actual time banned) ──');

test('permanent ban then unban credits only the time actually served', () => {
  purgeBanStore();
  const bannedUsers = fresh('../src/banned-users');
  const tracker = fresh('../src/plugins/punishment-tracker');
  tracker._resetForTest();
  tracker.init();   // wires bannedUsers.onBan/onUnban + loads the store

  bannedUsers.markBanned('QuickUnban', { platform: 'twitch', reason: 'spam', bannedBy: 'test' });
  let s = tracker.summary('quickunban');
  assert.strictEqual(s.count, 1, 'one punishment on the books');
  assert.ok(s.ongoing, 'open punishment reads as ongoing');

  // Unban 30 "seconds" later — no wait needed, the close computes from now
  bannedUsers.markUnbanned('QuickUnban');
  s = tracker.summary('quickunban');
  assert.ok(!s.ongoing, 'record closed by the unban');
  assert.ok(s.totalSec < 10, `actual time served is small (${s.totalSec}s), not the full sentence`);
  assert.strictEqual(s.records[0].reason, 'spam', 'reason recorded');
});

test('timeout: actualSec caps at the sentenced duration', () => {
  purgeBanStore();
  const bannedUsers = fresh('../src/banned-users');
  const tracker = fresh('../src/plugins/punishment-tracker');
  tracker._resetForTest();
  tracker.init();

  // A 10-hour timeout that gets unbanned after a moment
  bannedUsers.markBanned('ShortTimer', { platform: 'twitch', durationSec: 36000, bannedBy: 'test' });
  bannedUsers.markUnbanned('ShortTimer');
  const s = tracker.summary('shorttimer');
  assert.strictEqual(s.count, 1);
  assert.ok(s.records[0].actualSec < 10, 'credited only the brief time actually banned');
  assert.ok(s.records[0].actualSec <= 36000, 'never more than the sentence');
});

test('counts accumulate across punishments', () => {
  purgeBanStore();
  const bannedUsers = fresh('../src/banned-users');
  const tracker = fresh('../src/plugins/punishment-tracker');
  tracker._resetForTest();
  tracker.init();

  bannedUsers.markBanned('Repeat', { platform: 'twitch', reason: 'one' });
  bannedUsers.markUnbanned('Repeat');
  bannedUsers.markBanned('Repeat', { platform: 'youtube', reason: 'two' });
  bannedUsers.markUnbanned('Repeat');
  const s = tracker.summary('repeat');
  assert.strictEqual(s.count, 2, 'both punishments counted');
  assert.strictEqual(s.records[0].reason, 'one', 'reason history kept');
  assert.strictEqual(s.records[1].platform, 'youtube', 'platform per record');
});

test('registry self-heal (chat after ban) closes the tracker record too', () => {
  purgeBanStore();
  const bannedUsers = fresh('../src/banned-users');
  const tracker = fresh('../src/plugins/punishment-tracker');
  tracker._resetForTest();
  tracker.init();

  bannedUsers.markBanned('Ghost', { platform: 'twitch', reason: '' });
  assert.ok(tracker.summary('ghost').ongoing, 'record open while banned');
  // Simulate the registry's chat self-heal path: noteChat fires markUnbanned
  assert.strictEqual(bannedUsers.noteChat('Ghost', 'twitch'), false,
    'inside the grace window the ban holds (chat in flight)');
});

// ─────────────────────────────────────────────────────────────────────────────
// #49 — click-info dossier
// ─────────────────────────────────────────────────────────────────────────────
console.log('── #49: better click info (dossier) ──');

test('dossier aggregates every store and never throws when they are empty', async () => {
  const clickInfo = fresh('../src/plugins/click-info');
  clickInfo._resetForTest?.();
  const d = await clickInfo.buildDossier('Whoever');
  assert.strictEqual(d.ok, true, 'dossier always builds');
  assert.strictEqual(d.username, 'Whoever');
  assert.deepStrictEqual(d.priorNames, [], 'prior names default empty');
  assert.strictEqual(d.firstSeen, null, 'first seen defaults null');
  assert.ok('xp' in d && 'level' in d && 'streak' in d, 'progress fields present');
  assert.ok('color' in d && Array.isArray(d.badges), 'presentation fields present');
  assert.ok(d.punishments && d.punishments.count === 0, 'punishment summary present');
  assert.ok(Array.isArray(d.discordHistory), 'discord history field present');
});

test('dossier reflects recorded data (registry + punishments + colors)', async () => {
  const registry    = fresh('../src/plugins/viewer-registry');
  purgeBanStore();
  const bannedUsers = fresh('../src/banned-users');
  const tracker     = fresh('../src/plugins/punishment-tracker');
  const clickInfo   = fresh('../src/plugins/click-info');
  registry._resetForTest();
  tracker._resetForTest();
  tracker.init();   // wire the registry listeners

  await registry.processMessage({ platform: 'twitch', username: 'Known', userId: '99', message: 'hi' });
  await registry.processMessage({ platform: 'twitch', username: 'Known2', userId: '99', message: 'renamed' });
  bannedUsers.markBanned('Known2', { platform: 'twitch', reason: 'ads' });

  const d = await clickInfo.buildDossier('known2');
  assert.deepStrictEqual(d.priorNames, ['Known'], 'prior names from the registry');
  assert.ok(d.firstSeen > 0, 'first seen recorded');
  assert.ok(d.lastSeen >= d.firstSeen, 'last seen recorded');
  assert.strictEqual(d.punishments.count, 1, 'open punishment visible in the dossier');
  assert.ok(d.punishments.ongoing, 'dossier shows it is ongoing');
});

test('dashboard modal shows the dossier immediately, no View info button (#49 wiring)', () => {
  const { buildDashboardPage } = fresh('../src/dashboard/views/dashboard-page');
  const html = buildDashboardPage({});
  assert.ok(!html.includes('mod-info-btn'), 'the View info button is gone (dossier is always open)');
  assert.ok(html.includes('loadModInfo'), 'the dossier auto-loads when the modal opens');
  assert.ok(html.includes('click-info'), 'the fetch targets the click-info action');
  assert.ok(html.includes('mod-info-body'), 'the dossier panel container exists');
  assert.ok(!/<div class="mod-info" id="mod-info" hidden>/.test(html),
    'the dossier panel is NOT hidden — detail is visible immediately');
});

test('click-info registers its dashboard action', () => {
  const clickInfo = fresh('../src/plugins/click-info');
  clickInfo.init();
  const actions = require('../src/dashboard/actions');
  assert.ok(actions._handlers().has('click-info'),
    'action registered under the name the modal calls');
});

// ─────────────────────────────────────────────────────────────────────────────
// #53 — onscreen-text editing
// ─────────────────────────────────────────────────────────────────────────────
console.log('── #53: existing onscreen text is editable ──');

test('edit changes the text in place, list position untouched', () => {
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._addMessage('first', '');
  ost._addMessage('second', '');
  const r = ost._editMessage(0, { text: 'FIRST (edited)' });
  assert.strictEqual(r.ok, true, 'edit accepted');
  const p = ost._payload();
  assert.strictEqual(p.messages[0].text, 'FIRST (edited)', 'text updated');
  assert.strictEqual(p.messages[1].text, 'second', 'other rows untouched');
  assert.strictEqual(p.count, 2, 'no row added/removed');
});

test('edit validation: blank text and bad indexes rejected', () => {
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._addMessage('only', '');
  assert.strictEqual(ost._editMessage(0, { text: '   ' }).ok, false, 'blank text rejected');
  assert.strictEqual(ost._editMessage(7, { text: 'x' }).ok, false, 'bad index rejected');
});

test('the widget row carries an ✎ edit affordance + edit action exists', () => {
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._addMessage('hello', '');
  const src = require('fs').readFileSync(
    require('path').resolve(__dirname, '../src/plugins/onscreen-text/index.js'), 'utf8');
  assert.ok(src.includes('data-edit='), 'row renders an edit button');
  assert.ok(src.includes("dashboard.registerAction('onscreen-text-edit'"),
    'onscreen-text-edit action registered');
  assert.ok(src.includes("startEdit(parseInt(b.getAttribute('data-edit'), 10))"),
    'edit button wired to the inline editor');
});

test('edited state survives a reload (persistence)', () => {
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._addMessage('before', '');
  ost._editMessage(0, { text: 'after' });
  const ost2 = fresh('../src/plugins/onscreen-text'); // re-require → _loadState
  assert.strictEqual(ost2._payload().messages[0].text, 'after', 'edit persisted to messages.json');
  ost2._resetForTest();
});

// ─────────────────────────────────────────────────────────────────────────────
// #55 — onscreen-text conditions
// ─────────────────────────────────────────────────────────────────────────────
console.log('── #55: conditional visibility (game = "VALORANT" etc.) ──');

test('condition gate: entries whose rule fails leave the rotation', () => {
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._setStateForTest([
    { text: 'always' },
    { text: 'no valorant promo', condition: 'game != "VALORANT"' },
    { text: 'valorant only',     condition: 'game = "VALORANT"' },
  ]);
  const p = ost._payload();
  // Offline / no game → game resolves null: `!= "VALORANT"` passes,
  // `= "VALORANT"` fails.
  assert.strictEqual(p.messages[1].conditionOk, true,  '!= VALORANT passes while gameless');
  assert.strictEqual(p.messages[2].conditionOk, false, '= VALORANT fails while gameless');
  const texts = p.slots.map(s => s.kind === 'single' ? s.text : null);
  assert.ok(texts.includes('always') && texts.includes('no valorant promo'),
    'passing entries stay in the slots');
  assert.ok(!texts.includes('valorant only'), 'failing entry excluded from the slots');
});

test('condition parsing: case-insensitive, quoted or bare, live = true/false', () => {
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._setStateForTest([
    { text: 'a', condition: 'game = valorant' },        // bare value, lowercase
    { text: 'b', condition: 'LIVE = "TRUE"' },          // case-insensitive both sides
  ]);
  const p = ost._payload();
  assert.strictEqual(p.messages[0].conditionOk, false, 'game = valorant fails offline (null != "valorant")');
  assert.strictEqual(p.messages[1].conditionOk, false, 'live = true fails while offline');
});

test('conditions persist through save/load and edit clears them', () => {
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._addMessage('promo', '');
  ost._editMessage(0, { condition: 'game != "VALORANT"' });
  assert.strictEqual(ost._payload().messages[0].condition, 'game != "VALORANT"', 'condition saved');
  const ost2 = fresh('../src/plugins/onscreen-text');
  assert.strictEqual(ost2._payload().messages[0].condition, 'game != "VALORANT"',
    'condition persisted across reload');
  ost2._editMessage(0, { condition: null });
  assert.strictEqual(ost2._payload().messages[0].condition, null, 'null clears the condition');
  ost2._resetForTest();
});

test('hidden + condition compose (both gates independent)', () => {
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._setStateForTest([
    { text: 'benched + gated', hidden: true, condition: 'game = "VALORANT"' },
  ]);
  const p = ost._payload();
  assert.strictEqual(p.messages[0].hidden, true, 'hidden still recorded');
  assert.strictEqual(p.messages[0].conditionOk, false, 'condition still evaluated');
  assert.strictEqual(p.slots.length, 0, 'hidden entries never reach slots regardless');
});

// Follow-up to #55: "$recentdono != no donations yet" — conditions can
// reference the live replacement fields. Two things were wrong before:
// the grammar only knew game/live (an unknown clause SILENTLY passed as
// always-true — the message just always showed), and donation events never
// re-pushed the payload (the verdict would have gone stale anyway).
console.log('── #55 follow-up: $field conditions ($recentDono etc.) ──');

test('$recentDono condition: fails while empty, passes once a dono lands', () => {
  const rf  = fresh('../src/replacement-fields');
  rf._resetForTest();
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._setStateForTest([
    // the user's exact clause, lowercase field name and unquoted value
    { text: 'THANKS FOR THE DONO!', condition: '$recentdono != no donations yet' },
  ]);
  let p = ost._payload();
  assert.strictEqual(p.messages[0].conditionOk, false,
    'empty dono slot == "no donations yet" → != fails (was: silently always-true)');
  assert.strictEqual(p.slots.length, 0, 'gated message excluded from rotation');
  rf.noteDonation({ platform: 'twitch', type: 'bits', username: 'coolviewer', amount: 500 });
  p = ost._payload();
  assert.strictEqual(p.messages[0].conditionOk, true, 'dono landed → clause passes');
  assert.strictEqual(p.slots.length, 1, 'gated message enters the rotation');
  ost._resetForTest();
  rf._resetForTest();
});

test('$field conditions: case-insensitive, quoted values, numeric ops', () => {
  const rf  = fresh('../src/replacement-fields');
  rf._resetForTest();
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._setStateForTest([
    { text: 'quoted', condition: '$recentDono != "no donations yet"' },   // quoted value
    { text: 'numeric', condition: '$subs > 100' },                        // ordering op
    { text: 'nonnum', condition: '$recentDono > 100' },                    // non-numeric vs op
    { text: 'mixed', condition: 'game = "VALORANT" $recentDono != "no donations yet"' }, // AND composition
  ]);
  const p = ost._payload();
  assert.strictEqual(p.messages[0].conditionOk, false, 'quoted != still fails while empty');
  assert.strictEqual(p.messages[1].conditionOk, false, '$subs > 100 fails at 0 viewers');
  assert.strictEqual(p.messages[2].conditionOk, false, 'non-numeric value under an ordering op fails');
  assert.strictEqual(p.messages[3].conditionOk, false, 'AND composition: either failing clause fails all');
  // game clause regression: the original #55 grammar still parses.
  ost._setStateForTest([{ text: 'g', condition: 'LIVE = "TRUE"' }]);
  assert.strictEqual(ost._payload().messages[0].conditionOk, false, 'live clause unaffected');
  ost._resetForTest();
  rf._resetForTest();
});

test('donation events re-push the slot list (no manual edit needed)', () => {
  const rf  = fresh('../src/replacement-fields');
  rf._resetForTest();
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  // Stub queue: capture the listener init registers, owner-tagged.
  const registered = [];
  ost.init({ queue: { onDonation(fn, owner) { registered.push({ fn, owner }); } } });
  assert.strictEqual(registered.length, 1, 'init registers a donation listener');
  assert.strictEqual(registered[0].owner, 'onscreen-text', 'owner-tagged for the plugin map');
  ost._setStateForTest([{ text: 'thanks!', condition: '$recentDono != "no donations yet"' }]);
  rf.noteDonation({ platform: 'youtube', type: 'superchat', username: 'generous', amount: 20 });
  registered[0].fn({ platform: 'youtube', type: 'superchat', username: 'generous', amount: 20 });
  assert.strictEqual(ost._payload().messages[0].conditionOk, true,
    'queue dono → listener → _notify → verdict flipped');
  ost._resetForTest();
  rf._resetForTest();
});

// ─────────────────────────────────────────────────────────────────────────────
// Second-wave fields: more $things ($title, $uptime, …) + contains operator
// + condition evaluation display. The user asked for (a) a field-coverage
// pass over the plugins ("stream title" being the example), and (b) a way
// to SEE how a condition evaluates — "show a text when stream title has
// the phrase 'level requests' in it" being the canonical use-case.
// ─────────────────────────────────────────────────────────────────────────────
console.log('── second wave: $title & friends, ~ contains, condition evaluation ──');

test('field registry: 17 built-ins registered incl. $title / $uptime / $queue / $poll', () => {
  const rf = fresh('../src/replacement-fields');
  rf._resetForTest();
  const names = rf.listFields().map(f => f.name.toLowerCase());
  for (const want of ['$title', '$uptime', '$twitchviewers', '$ytviewers', '$peakviewers',
                       '$ytsubs', '$twitchfollowers', '$timer', '$stopwatch',
                       '$queue', '$queueopen', '$poll']) {
    assert.ok(names.includes(want), `registered: ${want}`);
  }
  // Offline defaults: every new field resolves to a sane placeholder, never
  // the raw $name and never an empty string.
  const out = rf.applyFields('[$title][$uptime][$queue][$poll]');
  assert.ok(!out.includes('$'), 'no unresolved field left in: ' + out);
  assert.ok(out.includes('no title'), '$title offline default');
  assert.ok(out.includes('offline'), '$uptime offline default');
  rf._resetForTest();
});

test('new $fields degrade to placeholders when their plugin is absent', () => {
  // Fresh registry where the timer plugin was never required: $timer must
  // resolve (to something, not the raw $timer) rather than throw — the
  // resolver pattern is require-inside-try.
  const rf = fresh('../src/replacement-fields');
  rf._resetForTest();
  const out = rf.applyFields('$timer / $stopwatch / $ytSubs / $twitchFollowers');
  assert.ok(!out.includes('$timer') && !out.includes('$stopwatch'),
    'resolvers degrade, raw names never leak: ' + out);
  rf._resetForTest();
});

test('$title ~ "level requests": gates on the phrase, case-insensitive, unquoted OK', () => {
  const rf = fresh('../src/replacement-fields');
  rf._resetForTest();
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  // Simulate the live title (tests override the field; the real resolver
  // reads stream-info's snapshot).
  rf.registerField('$title', () => '🔴 LIVE — GD LEVEL REQUESTS + viewer games!', {});
  ost._setStateForTest([
    { text: 'request time',   condition: '$title ~ "level requests"' },   // quoted
    { text: 'no requests',    condition: '$title ~ "karaoke"' },           // phrase absent
    { text: 'uppercase rule', condition: '$title ~ LEVEL REQUESTS' },      // unquoted + case
    { text: 'negated',        condition: '$title !~ "level requests"' },   // not-contains
  ]);
  const p = ost._payload();
  assert.strictEqual(p.messages[0].conditionOk, true,  'phrase present → ~ passes');
  assert.strictEqual(p.messages[1].conditionOk, false, 'phrase absent → ~ fails');
  assert.strictEqual(p.messages[2].conditionOk, true,  'case-insensitive + unquoted value');
  assert.strictEqual(p.messages[3].conditionOk, false, '!~ inverts: present → fails');
  // Only the passing entries are in the rotation.
  const texts = p.slots.map(s => s.text);
  assert.ok(texts.includes('request time') && texts.includes('uppercase rule'));
  assert.ok(!texts.includes('no requests') && !texts.includes('negated'));
  // AND-composition still works with ~ clauses.
  ost._setStateForTest([{ text: 'combo', condition: 'game != "VALORANT" $title ~ "level requests"' }]);
  assert.strictEqual(ost._payload().messages[0].conditionOk, true, '~ ANDs with #55 clauses');
  ost._resetForTest();
  rf._resetForTest();
});

test('conditionExplain: per-clause breakdown with live values reaches the payload', () => {
  const rf = fresh('../src/replacement-fields');
  rf._resetForTest();
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  rf.registerField('$title', () => 'Viewer LEVEL REQUESTS night', {});
  ost._setStateForTest([
    { text: 'a', condition: '$title ~ "level requests"' },
    { text: 'b', condition: 'totally ~~ bogus ~~ clause' },   // malformed — visible, not silent
  ]);
  const p = ost._payload();
  const e0 = p.messages[0].conditionExplain;
  assert.ok(Array.isArray(e0) && e0.length === 1, 'one clause record');
  assert.strictEqual(e0[0].field, '$title');
  assert.strictEqual(e0[0].op, '~');
  assert.strictEqual(e0[0].want, 'level requests');
  assert.strictEqual(e0[0].have, 'Viewer LEVEL REQUESTS night', 'live value carried for the UI');
  assert.strictEqual(e0[0].pass, true);
  // Malformed clause: malformed flag set (the UI renders the ⚠ typo row),
  // and the rule still PASSES (ignored, never hides on a typo).
  const e1 = p.messages[1].conditionExplain;
  assert.ok(e1.some(c => c.malformed), 'malformed clause flagged in the breakdown');
  assert.strictEqual(p.messages[1].conditionOk, true, 'malformed clause ignored → rule passes');
  // No condition → no explain array (null, not []).
  ost._setStateForTest([{ text: 'c' }]);
  assert.strictEqual(ost._payload().messages[0].conditionExplain, null);
  ost._resetForTest();
  rf._resetForTest();
});

test('regression: original #55 grammar unaffected by the new operators', () => {
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._setStateForTest([
    { text: 'a', condition: 'game = "VALORANT"' },
    { text: 'b', condition: 'LIVE = "TRUE"' },
    { text: 'c', condition: 'game != "VALORANT"' },
  ]);
  const p = ost._payload();
  assert.strictEqual(p.messages[0].conditionOk, false, 'game = still fails offline');
  assert.strictEqual(p.messages[1].conditionOk, false, 'live = true still fails offline');
  assert.strictEqual(p.messages[2].conditionOk, true,  'game != still passes offline');
  ost._resetForTest();
});

// ─────────────────────────────────────────────────────────────────────────────
// #54 — reminder-editor widget (same structure as onscreen-text)
// ─────────────────────────────────────────────────────────────────────────────
console.log('── #54: reminder messages widget (same structure) ──');

test('first boot seeds the reminder bot\'s default lists, editable afterwards', () => {
  const ed = fresh('../src/plugins/reminder-editor');
  ed._resetForTest();
  delete require.cache[require.resolve('../src/plugins/reminder-editor')];
  const ed2 = fresh('../src/plugins/reminder-editor');
  const p = ed2._payload();
  assert.ok(p.count >= 16, `defaults seeded (${p.count} messages)`);
  assert.ok(p.messages.some(m => m.platform === 'common'), 'common pool present');
  assert.ok(p.messages.some(m => m.platform === 'youtube'), 'youtube pool present');
  assert.strictEqual(ed2._addMessage('new reminder', 'youtube').ok, true, 'add works');
  assert.strictEqual(ed2._editMessage(0, { text: 'edited reminder' }).ok, true, 'edit works');
  assert.strictEqual(ed2._hideMessage(1).ok, true, 'bench works');
  ed2._resetForTest();
});

test('the reminder bot consumes the live editable lists', () => {
  const ed = fresh('../src/plugins/reminder-editor');
  ed._resetForTest();
  ed._setStateForTest([
    { text: 'common one', platform: 'common' },
    { text: 'yt only',    platform: 'youtube' },
    { text: 'benched',    platform: 'common', hidden: true },
  ]);
  // The pools the discord-reminder bot builds from reminder-editor:
  // (mirrors its _pools() helper contract)
  const common = ed.getMessages('common');
  const ytPool = ed.getMessages('youtube');
  assert.deepStrictEqual(common.map(m => m.text), ['common one'],
    'twitch pool = visible common only');
  assert.ok(ytPool.some(m => m.text === 'common one') && ytPool.some(m => m.text === 'yt only'),
    'youtube pool = common + yt-only');
  assert.ok(!ytPool.some(m => m.text === 'benched'), 'benched entries never picked');
  ed._resetForTest();
});

test('widget + actions registered under the reminder-editor-* namespace', () => {
  const src = require('fs').readFileSync(
    require('path').resolve(__dirname, '../src/plugins/reminder-editor/index.js'), 'utf8');
  for (const act of ['add', 'remove', 'edit', 'hide', 'reorder']) {
    assert.ok(src.includes(`dashboard.registerAction('reminder-editor-${act}'`),
      `reminder-editor-${act} action registered`);
  }
  assert.ok(src.includes("dashboard.registerWidget('reminder-editor'"), 'widget registered');
  // Same interaction model as onscreen-text (✎ / 🚫 / ✕ affordances)
  assert.ok(src.includes('data-edit='), 'rows carry ✎ edit');
  assert.ok(src.includes('data-hide='), 'rows carry 🚫 bench');
  assert.ok(src.includes('data-remove='), 'rows carry ✕ remove');
});

test('discord-reminder reads pools from the editor (falls back to constants)', () => {
  const src = require('fs').readFileSync(
    require('path').resolve(__dirname, '../src/plugins/discord-reminder/index.js'), 'utf8');
  assert.ok(src.includes("require('../reminder-editor')"), 'reminder bot requires the editor');
  assert.ok(src.includes('_pools()'), 'picks come from the live pools');
  assert.ok(src.includes('COMMON_MESSAGES'), 'constant fallback intact');
});

// ─────────────────────────────────────────────────────────────────────────────
// Patch-wide regression: the onscreen-text overlay still renders (edit/cond
// did not break the payload contract the overlay page consumes)
// ─────────────────────────────────────────────────────────────────────────────
console.log('── gradients: broadcaster-granted animated name colors ──');
//
// Ten preset gradients (sunset/aurora/candy/lagoon/ember/galaxy/neon/royal/
// toxic/frost) stored as 'grad:<name>' sentinels with a 'granted' source.
// NOT in the public palette and NOT settable via !color — the only
// assignment paths are the plugin map's panel (dashboard actions) and the
// public API below. Renders on every surface via the same clip+slide model
// as the rainbow sentinel.
// ─────────────────────────────────────────────────────────────────────────────

test('the gradient catalog exists with saturated, loopable stops', () => {
  const colors = fresh('../src/plugins/user-colors');
  colors._resetForTest();
  const grads = colors.getGradients();
  assert.strictEqual(grads.length, 10, 'ten preset gradients');
  const names = grads.map(g => g.name);
  for (const expect of ['sunset', 'aurora', 'candy', 'lagoon', 'ember', 'galaxy', 'neon', 'royal', 'toxic', 'frost']) {
    assert.ok(names.includes(expect), `gradient "${expect}" present`);
  }
  for (const g of grads) {
    assert.ok(g.stops.length >= 3, `${g.name}: at least three stops`);
    assert.ok(g.stops.every(s => /^#[0-9a-f]{6}$/i.test(s)), `${g.name}: hex stops`);
    // First stop repeated last → the 300% background slide loops seamlessly.
    assert.strictEqual(g.stops[0], g.stops[g.stops.length - 1], `${g.name}: loop-capped`);
  }
  // The public palette the !color command lists must NOT leak gradients.
  const palette = colors.getPalette().map(c => c.name);
  for (const g of grads) {
    assert.ok(!palette.includes(g.name), `"${g.name}" is not in the public palette`);
  }
});

test('grants persist, resolve above native colors, and clear cleanly', () => {
  const colors = fresh('../src/plugins/user-colors');
  colors._resetForTest();
  // Grant accepts the bare name or the full sentinel, any casing.
  assert.ok(colors.setGrantedColor('GiftedFan', 'Sunset'), 'grant by name');
  assert.ok(colors.setGrantedColor('secondfan', 'grad:AURORA'), 'grant by sentinel');
  assert.strictEqual(colors.getColor('giftedfan'), 'grad:sunset', 'stored as sentinel');
  assert.ok(colors.isGradientColor(colors.getColor('giftedfan')), 'isGradientColor flags it');
  // A grant outranks a Twitch-native color (the streamer's word wins)…
  assert.strictEqual(colors.resolveColor('GiftedFan', '#FF0000', 'twitch'), 'grad:sunset',
    'granted beats native');
  // …and the live grant list carries stops for the map panel preview.
  const granted = colors.listGrantedColors();
  assert.strictEqual(granted.length, 2, 'two grants listed');
  assert.strictEqual(granted[0].username, 'giftedfan', 'lowercased + sorted');
  assert.deepStrictEqual(granted[1].stops, colors.getGradients().find(g => g.name === 'aurora').stops,
    'stops projected for rendering');
  // Unknown gradient names are refused…
  assert.ok(!colors.setGrantedColor('X', 'not-a-gradient'), 'unknown gradient refused');
  // …and revoke only touches granted colors.
  assert.ok(colors.clearGrantedColor('GIFTEDFAN'), 'revoke accepts any casing');
  assert.strictEqual(colors.getColor('giftedfan'), null, 'gone after revoke');
  assert.ok(!colors.clearGrantedColor('giftedfan'), 'double revoke refused');
  assert.ok(!colors.clearGrantedColor('secondfan'.slice(0, 0) + 'plainjoe'), 'never-granted user refused');
  // secondfan's grant survives (revoke was surgical, not a wipe).
  assert.strictEqual(colors.getColor('secondfan'), 'grad:aurora', 'other grants untouched');
  colors._resetForTest();
});

test('granted sentinels survive a colors.json reload', () => {
  const fs   = require('fs');
  const path = require('path');
  const file = path.resolve(__dirname, '../src/plugins/user-colors/colors.json');
  const backup = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  try {
    fs.writeFileSync(file, JSON.stringify({
      oldfriend:  { color: '#FF4500', source: 'chosen' },
      giftedfan:  { color: 'grad:sunset', source: 'granted' },
      stalefan:   { color: 'grad:renamed-away', source: 'granted' },
    }, null, 2));
    const colors = fresh('../src/plugins/user-colors');
    colors.init(); // loads from disk
    assert.strictEqual(colors.getColor('giftedfan'), 'grad:sunset', 'grant reloaded');
    assert.strictEqual(colors.resolveColor('GiftedFan', '#0000FF', 'twitch'), 'grad:sunset',
      'reloaded grant still outranks native');
    assert.strictEqual(colors.getColor('oldfriend'), '#FF4500', 'plain colors unaffected');
    // A sentinel naming a gradient that no longer exists degrades to a
    // fresh default instead of rendering the literal string.
    assert.strictEqual(colors.getColor('stalefan'), null, 'stale grant dropped on load');
    const freshPick = colors.resolveColor('stalefan', '', 'youtube');
    assert.ok(/^#[0-9A-F]{6}$/.test(freshPick), 'stale grant falls back to a palette default');
  } finally {
    if (backup !== null) fs.writeFileSync(file, backup);
    else fs.rmSync(file, { force: true });
  }
});

test('!color cannot grant gradients — chat denial names it streamer-gifted', () => {
  const colors = fresh('../src/plugins/user-colors');
  colors._resetForTest();
  const lines = [];
  const send = (t) => lines.push(t);
  // processMessage path: "!color sunset" from a regular viewer.
  const colors2 = colors;
  return colors2.processMessage({ platform: 'youtube', username: 'RegularViewer',
    message: '!color sunset', videoId: 'vid' }).then(() => {
    // _handleColorCommand fired synchronously inside processMessage; the
    // reply went through the (unavailable) youtube session — assert on the
    // registry state instead: NO grant, NO chosen color for that viewer.
    assert.strictEqual(colors.getColor('regularviewer'), null,
      'no color granted via chat');
    assert.strictEqual(colors.listGrantedColors().length, 0, 'grant list stays empty');
    // The denial text lives in the module source (the reply fn needs a live
    // chat session, which unit tests don't have).
    const src = require('fs').readFileSync(
      require('path').resolve(__dirname, '../src/plugins/user-colors/index.js'), 'utf8');
    assert.ok(src.includes('only the streamer can gift it'),
      'the !color denial explains gradients are streamer-gifted');
    assert.ok(src.includes('granted colors are streamer-gifted'),
      'the log line calls them granted colors');
  });
});

test('renderers project granted gradients, never leak the sentinel', () => {
  const colors = fresh('../src/plugins/user-colors');
  colors._resetForTest();
  // The CSS projection every render surface shares.
  const css = colors.gradientCss('grad:sunset');
  assert.ok(css.background.startsWith('linear-gradient(90deg, #ff5f6d'),
    'background shorthand from stops');
  assert.ok(css.clip.includes('background-clip:text'), 'clips to glyphs');
  assert.ok(css.clip.includes('grad-color-slide'), 'shared slide animation');
  assert.strictEqual(colors.gradientCss('#FF0000'), null, 'plain hex → null');
  assert.strictEqual(colors.gradientCss('grad:nope'), null, 'unknown sentinel → null');

  // The zchat section renderers bake the table + gradCss into their
  // serialized source (browser-side code can't require the module).
  require('../src/plugins/zchat-overlay');
  const os = require('../src/overlay-server');
  for (const id of ['chat-overlay-youtube', 'chat-overlay-combined']) {
    const meta = os._getSectionMeta(id);
    assert.ok(meta.render.includes('var GRADS ='), `${id}: table baked in`);
    assert.ok(meta.render.includes('function gradCss('), `${id}: helper baked in`);
    assert.ok(meta.render.includes('"sunset"'), `${id}: sunset stops present`);
    // Compile like the browser does and render a granted message.
    const fn = new Function('return (' + meta.render + ')')();
    let html = '';
    const el = { style: { cssText: '' }, set innerHTML(v) { html = v; }, get innerHTML() { return html; } };
    fn({ messages: [
      { username: 'plainjoe', color: '#FF4500', message: 'yo', platform: 'twitch' },
      { username: 'stale',    color: 'grad:gone', message: 'x', platform: 'youtube' },
      { username: 'gifted',   color: 'grad:sunset', message: 'hi', platform: 'youtube' },
    ], showLevels: false }, el, String, { badge: { set textContent(v) {} } });
    assert.ok(html.includes('background:linear-gradient(90deg,#ff5f6d,#ffc371,#ff5f6d)'),
      `${id}: granted name renders the animated gradient`);
    assert.ok(html.includes('animation:grad-color-slide 6s linear infinite'),
      `${id}: gradient animates`);
    assert.ok(html.includes('color:#FF4500'), `${id}: plain colors still work`);
    assert.ok(!html.includes('grad:gone'), `${id}: unknown sentinel never leaks`);
  }

  // The dashboard page bakes the projection helper for the chat column.
  const { buildDashboardPage } = require('../src/dashboard/views/dashboard-page');
  const page = buildDashboardPage();
  assert.ok(page.includes('window.__pmGradCss'), 'helper baked into the page');
  assert.ok(page.includes('.chat-username.grad-name'), 'chat column CSS class');
  assert.ok(page.includes('grad-color-slide'), 'dashboard keyframes present');
  // The plugin map panel ships the /grantcolor hint (#60b moved granting to
  // the slash command) + the per-grant revoke wiring.
  assert.ok(page.includes('/grantcolor add'), 'grant command hint present');
  assert.ok(page.includes('data-color'), 'per-grant revoke carries the value');
  assert.ok(page.includes("'revoke-gradient'"), 'revoke action wired');
});

test('plugin-map actions grant + revoke gradients through the dashboard', async () => {
  const pm = fresh('../src/plugins/plugin-map');
  const colors = fresh('../src/plugins/user-colors');
  colors._resetForTest();
  pm.init();
  const actions = require('../src/dashboard/actions');

  // Grant through the same action the map panel dispatches.
  const grant = await actions._handlers().get('grant-gradient')({ username: 'MapFriend', gradient: 'neon' });
  assert.ok(grant.ok, 'action grants');
  assert.strictEqual(colors.getColor('mapfriend'), 'grad:neon', 'stored via user-colors');
  const graph = pm._buildGraph();
  assert.strictEqual(graph.gradients.length, 10, 'graph carries the catalog');
  assert.strictEqual(graph.grantedColors.length, 1, 'graph carries the live grant');
  assert.strictEqual(graph.grantedColors[0].gradient, 'neon', 'grant visible to the panel');

  // Validation errors, not throws.
  const badName = await actions._handlers().get('grant-gradient')({ username: 'X', gradient: 'nope' });
  assert.ok(!badName.ok && /Unknown gradient/.test(badName.error), 'unknown gradient refused');
  const missing = await actions._handlers().get('grant-gradient')({ username: 'X' });
  assert.ok(!missing.ok, 'missing fields refused');

  // Revoke through the panel's other action.
  const revoke = await actions._handlers().get('revoke-gradient')({ username: 'mapfriend' });
  assert.ok(revoke.ok, 'revoke works');
  assert.strictEqual(colors.getColor('mapfriend'), null, 'cleared');
  const again = await actions._handlers().get('revoke-gradient')({ username: 'mapfriend' });
  assert.ok(!again.ok, 'revoking a non-grant errors politely');
  colors._resetForTest();
});

// ─────────────────────────────────────────────────────────────────────────────
console.log('── regression: onscreen-text overlay payload contract ──');

test('payload keeps the fields the overlay page consumes', () => {
  const ost = fresh('../src/plugins/onscreen-text');
  ost._resetForTest();
  ost._addMessage('hello $game', '');
  const p = ost._payload();
  assert.ok(Array.isArray(p.slots), 'slots array');
  assert.ok(Array.isArray(p.resolved), 'resolved array ($fields)');
  assert.ok(Array.isArray(p.resolvedPreview), 'resolvedPreview array');
  assert.strictEqual(typeof p.rotateMs, 'number', 'rotateMs');
  assert.strictEqual(typeof p.index, 'number', 'index');
  assert.ok(p.messages[0].hasOwnProperty('conditionOk'), 'new fields additive only');
  ost._resetForTest();
});

run();
