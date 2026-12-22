'use strict';

/**
 * issues-60.test.js — regression tests for issue #60 ("color assignment").
 *
 *   "add color assignment / color granting (so i can grant colors to
 *    different people, which will then appear in their !colors menu)"
 *
 * Before #60 the only broadcaster-granted colors were the ten animated
 * gradients (source 'granted'): they were FORCED onto the recipient and
 * invisible from chat — bare "!color" listed the same public palette for
 * everyone, "!color sunset" was denied even for the person who had been
 * gifted it, and there was no way to grant a solid custom hex at all.
 *
 * The #60 model: every grant rides on the colors.json entry as `grant`
 * (a 'grad:<name>' sentinel or a '#RRGGBB' hex), the holder's own !color
 * listing grows a second line naming it, "!color <grant>" wears it, a
 * plain palette pick no longer erases the gift, and revoking the gift
 * leaves a palette pick the viewer made on their own untouched.
 *
 * Run: node test/issues-60.test.js
 */

// The discord.js shim hook (issue #36) — commands-list and other requires
// along the plugin path must survive discord.js NOT being installed, same
// as production boot.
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

// Fresh module handles per test (user-colors keeps module-level state).
const fresh = (p) => { delete require.cache[require.resolve(p)]; return require(p); };

const COLORS_FILE = require('path').resolve(__dirname, '../src/plugins/user-colors/colors.json');

/**
 * Load user-colors with a CAPTURING chat-reply wiring so every chat reply
 * the plugin sends is recorded — the assertions below check actual menu
 * text, not just registry state.
 */
function loadWithReplies() {
  const colors = fresh('../src/plugins/user-colors');
  colors._resetForTest();
  const lines = [];
  colors.onChatReady({
    twitch: (text) => lines.push(text),
    youtubeSession: (videoId, text) => lines.push(text),
  });
  return { colors, lines };
}

/** Drive one chat message through processMessage and return the result. */
function say(colors, text, username = 'tester', platform = 'youtube') {
  return colors.processMessage({ platform, username, message: text, videoId: 'vid' });
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── issue #60: color granting → the recipient\'s !color menu ──');
// ═════════════════════════════════════════════════════════════════════════════

test('hex grant via the API: applied immediately + stored in the grant slot', () => {
  const { colors } = loadWithReplies();
  // With or without the #, any casing — normalised to #RRGGBB.
  assert.ok(colors.setGrantedColor('HexFan', '#50c878'), 'grant with #');
  assert.strictEqual(colors.getColor('hexfan'), '#50C878', 'applied uppercase');
  assert.strictEqual(colors.getGrant('HexFan'), '#50C878', 'grant slot stored');
  assert.ok(colors.setGrantedColor('nofan', '50C878'), 'grant without #');
  assert.strictEqual(colors.getGrant('nofan'), '#50C878', 'bare hex normalised');
  // The grant outranks the Twitch-native default (same precedence as the
  // gradient gifts — the streamer's word wins).
  assert.strictEqual(colors.resolveColor('HexFan', '#FF0000', 'twitch'), '#50C878',
    'granted hex beats native');
  // The panel list carries a solid row (no gradient stops to project).
  const row = colors.listGrantedColors().find(r => r.username === 'hexfan');
  assert.ok(row, 'holder listed');
  assert.strictEqual(row.hex, '#50C878', 'hex projected');
  assert.strictEqual(row.gradient, null, 'no gradient behind a hex grant');
  assert.strictEqual(row.title, '#50C878', 'hex doubles as the title');
  assert.strictEqual(row.stops, null, 'no stops for a solid grant');
  colors._resetForTest();
});

test('invalid grants refused: bad hex, short hex, unknown gradient, empty user', () => {
  const { colors } = loadWithReplies();
  for (const bad of [['x', 'zzz'], ['x', '#12345'], ['x', 'grad:nope'],
                     ['x', '#50C878Z'], ['', 'sunset'], [null, '#112233']]) {
    assert.strictEqual(colors.setGrantedColor(bad[0], bad[1]), false,
      `refused: ${JSON.stringify(bad)}`);
  }
  assert.strictEqual(colors.getGrant('x'), null, 'nothing stored');
  assert.strictEqual(colors.listGrantedColors().length, 0, 'panel list stays empty');
  colors._resetForTest();
});

test('one grant slot per viewer — a new grant replaces the old one', () => {
  const { colors } = loadWithReplies();
  assert.ok(colors.setGrantedColor('switcher', 'Sunset'), 'first grant');
  assert.ok(colors.setGrantedColor('switcher', '#112233'), 'second grant');
  assert.strictEqual(colors.getGrant('switcher'), '#112233', 'replaced');
  assert.strictEqual(colors.listGrantedColors().length, 1, 'one row, not two');
  assert.strictEqual(colors.getColor('switcher'), '#112233', 'active color follows');
  colors._resetForTest();
});

test('bare !color lists the grant for its holder — others see the palette only', async () => {
  const { colors, lines } = loadWithReplies();
  colors.setGrantedColor('gifted', '#50C878');
  await say(colors, '!colors', 'Gifted'); // the !colors spelling is an alias
  assert.strictEqual(lines.length, 2, 'palette line + granted line');
  assert.ok(lines[0].startsWith('🎨 Colors:'), 'palette line first');
  assert.ok(/🎁 Your granted color: #50C878 — !color #50C878 to wear it/.test(lines[1]),
    'granted line names the color and the exact spelling: ' + lines[1]);
  for (const l of lines) assert.ok(l.length <= 200, 'YouTube 200-char cap kept');
  // A viewer without a grant gets the classic single palette line.
  lines.length = 0;
  await say(colors, '!color', 'plainjoe');
  assert.strictEqual(lines.length, 1, 'no granted line without a grant');
  // A gradient grant names the gradient title and the name to type.
  colors.setGrantedColor('gifted2', 'aurora');
  lines.length = 0;
  await say(colors, '!color', 'gifted2');
  assert.ok(/🎁 Your granted color: Aurora — !color aurora to wear it/.test(lines[1]),
    'gradient grant line: ' + (lines[1] ?? ''));
  colors._resetForTest();
});

test('holder wears the granted hex from the menu; everyone else cannot', async () => {
  const { colors, lines } = loadWithReplies();
  colors.setGrantedColor('hexfan', '#50C878');
  // Switch to a palette pick first — the grant must survive it.
  await say(colors, '!color coral', 'HexFan');
  assert.strictEqual(colors.getColor('hexfan'), '#FF7F50', 'coral chosen');
  assert.strictEqual(colors.getGrant('hexfan'), '#50C878', 'grant survived the pick');
  assert.strictEqual(colors.listGrantedColors().length, 1, 'still on the panel list');
  // Now wear the gift back from the menu — bare hex, no #, any casing.
  const r = await say(colors, '!color 50c878', 'HexFan');
  assert.strictEqual(r.message, null, 'command suppressed from the feed');
  assert.strictEqual(colors.getColor('hexfan'), '#50C878', 'wearing the grant again');
  assert.strictEqual(colors.getGrant('hexfan'), '#50C878', 'slot intact');
  assert.ok(lines.some(l => l.includes('Your chat color is now #50C878')), 'confirmed: ' + lines.join(' | '));
  // A viewer WITHOUT the grant is refused (custom hex stays streamer-granted).
  lines.length = 0;
  await say(colors, '!color #aabbcc', 'plainjoe');
  assert.ok(lines.some(l => l.includes('streamer-granted')), 'denial explains grants: ' + lines.join(' | '));
  assert.strictEqual(colors.getColor('plainjoe'), null, 'nothing set for the non-holder');
  // Palette names stay public — no grant needed for the 15 default colors.
  await say(colors, '!color sea-green', 'plainjoe');
  assert.strictEqual(colors.getColor('plainjoe'), '#2E8B57', 'public palette still open');
  colors._resetForTest();
});

test('granted gradients: holder re-wears from the menu, denial kept for others', async () => {
  const { colors, lines } = loadWithReplies();
  colors.setGrantedColor('GiftedFan', 'Sunset');
  // Wearing from the menu → source 'granted' (panel list + precedence kept).
  await say(colors, '!color sunset', 'GiftedFan');
  assert.strictEqual(colors.getColor('giftedfan'), 'grad:sunset', 'worn from the menu');
  const row = colors.listGrantedColors().find(r => r.username === 'giftedfan');
  assert.ok(row && row.gradient === 'sunset' && Array.isArray(row.stops),
    'panel row carries the gradient + stops');
  // The pre-#60 denial is preserved for viewers without the grant.
  lines.length = 0;
  await say(colors, '!color sunset', 'RegularViewer');
  assert.ok(lines.some(l => l.includes('only the streamer can gift it')),
    'denial text intact: ' + lines.join(' | '));
  assert.strictEqual(colors.getColor('regularviewer'), null, 'no color for the non-holder');
  colors._resetForTest();
});

test('revoke takes the gift back — a palette pick the viewer made survives', () => {
  const { colors } = loadWithReplies();
  // Wearing the gift: revoke removes the active color with it.
  colors.setGrantedColor('wearing', '#50C878');
  assert.ok(colors.clearGrantedColor('WEARING'), 'revoke accepts any casing');
  assert.strictEqual(colors.getColor('wearing'), null, 'active gift gone');
  assert.strictEqual(colors.getGrant('wearing'), null, 'slot gone');
  assert.ok(!colors.clearGrantedColor('wearing'), 'double revoke refused');
  // Wearing a palette pick instead: revoke removes ONLY the grant slot.
  colors.setGrantedColor('switched', 'aurora');
  colors.setColor('switched', 'coral'); // picked coral from their menu
  assert.strictEqual(colors.getColor('switched'), '#FF7F50', 'coral active');
  assert.ok(colors.clearGrantedColor('switched'), 'revoke succeeds');
  assert.strictEqual(colors.getColor('switched'), '#FF7F50', 'their own pick survives');
  assert.strictEqual(colors.getGrant('switched'), null, 'gift taken back');
  assert.strictEqual(colors.listGrantedColors().length, 0, 'panel list empty');
  colors._resetForTest();
});

test('grants survive a colors.json reload; stale grants are dropped', () => {
  const fs = require('fs');
  const backup = fs.existsSync(COLORS_FILE) ? fs.readFileSync(COLORS_FILE, 'utf8') : null;
  try {
    fs.writeFileSync(COLORS_FILE, JSON.stringify({
      hexfan:    { color: '#50C878', source: 'granted', grant: '#50C878' },
      legacyfan: { color: 'grad:sunset', source: 'granted' },              // pre-#60 file
      pickedfan: { color: '#FF7F50', source: 'chosen', grant: 'grad:neon' }, // gift + own pick
      stalefan:  { color: '#FF7F50', source: 'chosen', grant: 'grad:renamed-away' }, // stale gift
      stalehex:  { color: '#FF7F50', source: 'chosen', grant: '#zzz123' }, // malformed
      plainfan:  { color: '#FF0000', source: 'chosen' },                   // no grant ever
    }, null, 2));
    const colors = fresh('../src/plugins/user-colors');
    colors.init(); // loads from disk
    assert.strictEqual(colors.getGrant('hexfan'), '#50C878', 'hex grant reloaded');
    assert.strictEqual(colors.getGrant('legacyfan'), 'grad:sunset',
      'pre-#60 granted source synthesises the slot');
    assert.strictEqual(colors.getGrant('pickedfan'), 'grad:neon',
      'grant survives alongside a palette pick');
    assert.strictEqual(colors.getColor('pickedfan'), '#FF7F50', 'their pick is still active');
    assert.strictEqual(colors.getGrant('stalefan'), null, 'renamed gradient dropped');
    assert.strictEqual(colors.getGrant('stalehex'), null, 'malformed hex dropped');
    assert.strictEqual(colors.getGrant('plainfan'), null, 'no grant invented');
    // The reloaded grants land in the panel list AND the !color menu line.
    assert.strictEqual(colors.listGrantedColors().length, 3, 'three holders listed');
    const row = colors.listGrantedColors().find(r => r.username === 'legacyfan');
    assert.ok(row && row.gradient === 'sunset', 'legacy holder listed as a gradient row');
  } finally {
    if (backup !== null) fs.writeFileSync(COLORS_FILE, backup);
    else fs.rmSync(COLORS_FILE, { force: true });
  }
});

test('!colorsgold is NOT the alias — it falls through to the rest of the pipeline', async () => {
  const { colors } = loadWithReplies();
  const r = await say(colors, '!colorsgold', 'tester');
  assert.ok(r.message && r.message.message === '!colorsgold',
    'passes through untouched for later plugins');
  colors._resetForTest();
});

run();
