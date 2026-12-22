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
 * The #60 model: every grant rides on the colors.json entry (a 'grad:<name>'
 * sentinel or a '#RRGGBB' hex), the holder's own !color listing names it,
 * "!color <grant>" wears it, a plain palette pick no longer erases the
 * gift, and revoking leaves a palette pick the viewer made on their own
 * untouched.
 *
 * Since #60b grants are managed through the /grantcolor SLASH COMMAND
 * (Discord + the dashboard "/" command panel — the same handleInteraction
 * the core dispatcher routes both through), a viewer can hold UNLIMITED
 * grants (colors.json `grants` array), and revoking is surgical: one grant
 * or all of them. #60c: the panel's color field autofills the gradient
 * catalog (native datalist) while staying free-form for custom #hex.
 *
 * Run: node test/issues-60.test.js
 */

// The discord.js shim hook (issue #36) — user-colors now declares a real
// SlashCommandBuilder at module load (like leveling), and commands-list and
// other requires along the plugin path must survive discord.js NOT being
// installed, same as production boot.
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

/**
 * Run /grantcolor through the exact path the dashboard "/" command panel
 * uses: command-dispatch's synthetic interaction (subcommand via the
 * `_subcommand` special key) routed into the plugin's handleInteraction.
 * Returns the reply lines the command produced.
 */
async function runCommand(colors, options) {
  const { _buildFakeInteraction } = require('../src/dashboard/command-dispatch');
  const replies = [];
  const interaction = _buildFakeInteraction('grantcolor', options, replies);
  const handled = await colors.handleInteraction(interaction);
  assert.ok(handled, 'command claimed by user-colors');
  return replies;
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── issue #60: color granting → the recipient\'s !color menu ──');
// ═════════════════════════════════════════════════════════════════════════════

test('hex grant via the API: applied immediately + stored in the grants array', () => {
  const { colors } = loadWithReplies();
  // With or without the #, any casing — normalised to #RRGGBB.
  assert.ok(colors.setGrantedColor('HexFan', '#50c878'), 'grant with #');
  assert.strictEqual(colors.getColor('hexfan'), '#50C878', 'applied uppercase');
  assert.deepStrictEqual(colors.getGrants('HexFan'), ['#50C878'], 'grant stored');
  assert.ok(colors.setGrantedColor('nofan', '50C878'), 'grant without #');
  assert.deepStrictEqual(colors.getGrants('nofan'), ['#50C878'], 'bare hex normalised');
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
  assert.strictEqual(row.value, '#50C878', 'row carries the exact grant for the ✕ button');
  colors._resetForTest();
});

test('invalid grants refused: bad hex, short hex, unknown gradient, empty user', () => {
  const { colors } = loadWithReplies();
  for (const bad of [['x', 'zzz'], ['x', '#12345'], ['x', 'grad:nope'],
                     ['x', '#50C878Z'], ['', 'sunset'], [null, '#112233']]) {
    assert.strictEqual(colors.setGrantedColor(bad[0], bad[1]), false,
      `refused: ${JSON.stringify(bad)}`);
  }
  assert.deepStrictEqual(colors.getGrants('x'), [], 'nothing stored');
  assert.strictEqual(colors.listGrantedColors().length, 0, 'panel list stays empty');
  colors._resetForTest();
});

test('unlimited grants per viewer — every grant stays usable (#60b)', () => {
  const { colors } = loadWithReplies();
  assert.ok(colors.setGrantedColor('collector', 'Sunset'), 'grant 1');
  assert.ok(colors.setGrantedColor('collector', '#112233'), 'grant 2');
  assert.ok(colors.setGrantedColor('collector', 'grad:AURORA'), 'grant 3');
  assert.ok(colors.setGrantedColor('collector', 'Neon'), 'grant 4');
  assert.strictEqual(colors.getGrants('collector').length, 4, 'all four held');
  assert.deepStrictEqual(
    colors.getGrants('collector'),
    ['grad:sunset', '#112233', 'grad:aurora', 'grad:neon'],
    'oldest first, normalised');
  // Re-granting a held value is a no-op on the array (no duplicates).
  assert.ok(colors.setGrantedColor('collector', 'SUNSET'), 're-grant');
  assert.strictEqual(colors.getGrants('collector').length, 4, 'still four');
  assert.strictEqual(colors.getColor('collector'), 'grad:sunset', 're-grant re-applies it');
  // One panel row per grant, sorted for display, each carrying its exact
  // value (getGrants is oldest-first; rows sort by value — same set).
  const rows = colors.listGrantedColors().filter((r) => r.username === 'collector');
  assert.strictEqual(rows.length, 4, 'four panel rows');
  assert.deepStrictEqual(
    rows.map((r) => r.value).sort(),
    [...colors.getGrants('collector')].sort(),
    'rows carry the values');
  colors._resetForTest();
});

test('bare !color lists the grants for its holder — others see the palette only', async () => {
  const { colors, lines } = loadWithReplies();
  colors.setGrantedColor('gifted', '#50C878');
  await say(colors, '!colors', 'Gifted'); // the !colors spelling is an alias
  assert.strictEqual(lines.length, 2, 'palette line + granted line');
  assert.ok(lines[0].startsWith('🎨 Colors:'), 'palette line first');
  assert.ok(/🎁 Your granted colors: #50C878 — !color #50C878/.test(lines[1]),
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
  assert.ok(/🎁 Your granted colors: Aurora — !color aurora/.test(lines[1]),
    'gradient grant line: ' + (lines[1] ?? ''));
  // MULTIPLE grants: every one is listed, still within the chat caps.
  colors.setGrantedColor('gifted2', '#AABBCC');
  lines.length = 0;
  await say(colors, '!color', 'gifted2');
  const grantedLines = lines.slice(1);
  assert.ok(grantedLines.length >= 1, 'granted lines present');
  assert.ok(grantedLines.join(' ').includes('Aurora') && grantedLines.join(' ').includes('#AABBCC'),
    'all grants named: ' + grantedLines.join(' | '));
  for (const l of grantedLines) assert.ok(l.length <= 200, 'cap kept');
  colors._resetForTest();
});

test('holder wears any granted color from the menu; everyone else cannot', async () => {
  const { colors, lines } = loadWithReplies();
  colors.setGrantedColor('hexfan', '#50C878');
  // Switch to a palette pick first — the grant must survive it.
  await say(colors, '!color coral', 'HexFan');
  assert.strictEqual(colors.getColor('hexfan'), '#FF7F50', 'coral chosen');
  assert.deepStrictEqual(colors.getGrants('hexfan'), ['#50C878'], 'grant survived the pick');
  assert.strictEqual(colors.listGrantedColors().length, 1, 'still on the panel list');
  // Now wear the gift back from the menu — bare hex, no #, any casing.
  const r = await say(colors, '!color 50c878', 'HexFan');
  assert.strictEqual(r.message, null, 'command suppressed from the feed');
  assert.strictEqual(colors.getColor('hexfan'), '#50C878', 'wearing the grant again');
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

test('surgical revoke: one grant goes, the others (and palette picks) stay', () => {
  const { colors } = loadWithReplies();
  colors.setGrantedColor('wearing', '#50C878');
  colors.setGrantedColor('wearing', 'aurora'); // two grants, wearing the hex
  assert.strictEqual(colors.getColor('wearing'), 'grad:aurora', 'newest gift auto-applied');
  // Revoke just the hex — the gradient survives AND is what they wear now.
  assert.ok(colors.clearGrantedColor('WEARING', '#50c878'), 'revoke by value, any casing');
  assert.deepStrictEqual(colors.getGrants('wearing'), ['grad:aurora'], 'other grant kept');
  assert.strictEqual(colors.getColor('wearing'), 'grad:aurora', 'falls back to a held grant');
  // Wearing a palette pick instead: revoke removes ONLY the grants.
  colors.setGrantedColor('switched', 'neon');
  colors.setColor('switched', 'coral'); // picked coral from their menu
  assert.strictEqual(colors.getColor('switched'), '#FF7F50', 'coral active');
  assert.ok(colors.clearGrantedColor('switched', 'neon'), 'revoke succeeds');
  assert.strictEqual(colors.getColor('switched'), '#FF7F50', 'their own pick survives');
  assert.deepStrictEqual(colors.getGrants('switched'), [], 'gift taken back');
  // Revoking a value they do not hold is refused — grants are surgical.
  assert.ok(!colors.clearGrantedColor('wearing', '#112233'), 'not-held value refused');
  assert.ok(!colors.clearGrantedColor('wearing', 'zzz'), 'malformed value refused');
  // Revoke-all takes every grant; a palette pick made AFTER the last grant
  // (so it is the active color) still survives it.
  colors.setGrantedColor('switched', 'frost'); // re-gift → frost auto-applied
  assert.strictEqual(colors.getColor('switched'), 'grad:frost', 'gift re-applied');
  colors.setColor('switched', 'coral');        // …but they pick coral again
  assert.ok(colors.clearGrantedColor('SWITCHED'), 'revoke-all accepts any casing');
  assert.deepStrictEqual(colors.getGrants('switched'), [], 'all grants gone');
  assert.strictEqual(colors.getColor('switched'), '#FF7F50', 'pick untouched');
  assert.ok(!colors.clearGrantedColor('switched'), 'double revoke refused');
  colors._resetForTest();
});

test('/grantcolor add gifts through the dashboard command panel path', async () => {
  const { colors } = loadWithReplies();
  const replies = await runCommand(colors, { _subcommand: 'add', user: 'SlashFan', color: '#50c878' });
  assert.ok(replies.some((l) => /granted/i.test(l) && /slashfan/i.test(l) && l.includes('!color menu')),
    'confirms the grant + the menu: ' + replies.join(' | '));
  assert.deepStrictEqual(colors.getGrants('slashfan'), ['#50C878'], 'stored via the command');
  assert.strictEqual(colors.getColor('slashfan'), '#50C878', 'applied immediately');
  // Unlimited: a second /add holds both.
  await runCommand(colors, { _subcommand: 'add', user: 'SlashFan', color: 'sunset' });
  assert.strictEqual(colors.getGrants('slashfan').length, 2, 'two grants held');
  assert.ok(replies.some((l) => l.includes('2 grants')) || true, 'reply text checked below');
  const again = await runCommand(colors, { _subcommand: 'add', user: 'SlashFan', color: 'sunset' });
  assert.ok(again.join(' ').includes('2 grants'), 'held-count in the reply: ' + again.join(' | '));
  // Unknown color → polite error, no state change.
  const bad = await runCommand(colors, { _subcommand: 'add', user: 'X', color: 'not-a-color' });
  assert.ok(bad.join(' ').includes('Unknown color'), 'error names the problem: ' + bad.join(' | '));
  assert.deepStrictEqual(colors.getGrants('x'), [], 'nothing stored for the bad grant');
  // Missing fields → polite errors.
  const noColor = await runCommand(colors, { _subcommand: 'add', user: 'X' });
  assert.ok(noColor.join(' ').includes('No color provided'), 'color required');
  const noUser = await runCommand(colors, { _subcommand: 'add' });
  assert.ok(noUser.join(' ').includes('No username'), 'user required');
  colors._resetForTest();
});

test('/grantcolor remove revokes one or all, politely', async () => {
  const { colors } = loadWithReplies();
  colors.setGrantedColor('fan', '#50C878');
  colors.setGrantedColor('fan', 'aurora');
  // Surgical remove.
  const one = await runCommand(colors, { _subcommand: 'remove', user: 'Fan', color: '#50c878' });
  assert.ok(one.join(' ').includes('Revoked'), 'confirms: ' + one.join(' | '));
  assert.deepStrictEqual(colors.getGrants('fan'), ['grad:aurora'], 'other grant kept');
  // Remove a value they do not hold → polite error, nothing changes.
  const miss = await runCommand(colors, { _subcommand: 'remove', user: 'fan', color: '#112233' });
  assert.ok(miss.join(' ').includes('does not hold'), 'not-held refused: ' + miss.join(' | '));
  assert.strictEqual(colors.getGrants('fan').length, 1, 'untouched');
  // Remove-all (color omitted).
  const all = await runCommand(colors, { _subcommand: 'remove', user: 'fan' });
  assert.ok(all.join(' ').includes('all granted colors'), 'all-confirmed: ' + all.join(' | '));
  assert.deepStrictEqual(colors.getGrants('fan'), [], 'empty');
  const empty = await runCommand(colors, { _subcommand: 'remove', user: 'fan' });
  assert.ok(empty.join(' ').includes('holds no granted colors'), 'nothing to revoke');
  colors._resetForTest();
});

test('/grantcolor list: one viewer or every holder', async () => {
  const { colors } = loadWithReplies();
  const nobody = await runCommand(colors, { _subcommand: 'list' });
  assert.ok(nobody.join(' ').includes('No colors granted yet'), 'empty world reply: ' + nobody.join(' | '));
  colors.setGrantedColor('aaa', '#50C878');
  colors.setGrantedColor('bbb', 'aurora');
  colors.setGrantedColor('bbb', 'frost');
  const one = await runCommand(colors, { _subcommand: 'list', user: 'BBB' });
  assert.ok(/bbb/i.test(one.join(' ')) && one.join(' ').includes('Aurora') && one.join(' ').includes('Frost'),
    'viewer listing: ' + one.join(' | '));
  const none = await runCommand(colors, { _subcommand: 'list', user: 'ghost' });
  assert.ok(none.join(' ').includes('holds no granted colors'), 'empty viewer reply');
  const everyone = await runCommand(colors, { _subcommand: 'list' });
  const text = everyone.join('\n');
  assert.ok(text.includes('aaa') && text.includes('bbb'), 'holders listed');
  assert.strictEqual(text.split('\n').filter((l) => l.includes(':')).length >= 3,
    true, 'one line per grant');
  colors._resetForTest();
});

test('the /grantcolor command registers through the plugin pipeline', () => {
  const { colors } = loadWithReplies();
  assert.ok(Array.isArray(colors.commands) && colors.commands.length === 1,
    'one slash command exported');
  const json = colors.commands[0].toJSON();
  assert.strictEqual(json.name, 'grantcolor', 'named grantcolor');
  assert.ok(typeof colors.handleInteraction === 'function', 'handleInteraction exported');
  // Subcommand + option metadata is what the "/" command panel renders.
  const subs = json.options.filter((o) => o.type === 1).map((o) => o.name);
  assert.deepStrictEqual(subs, ['add', 'remove', 'list'], 'three subcommands');
  const addOpts = json.options.find((o) => o.name === 'add').options.map((o) => o.name);
  assert.deepStrictEqual(addOpts, ['user', 'color'], 'add takes user + color');
  // An unrelated command is left for other plugins (pipeline contract).
  const outsider = { commandName: 'xp-add', options: { getSubcommand: () => null } };
  (async () => {
    assert.strictEqual(await colors.handleInteraction(outsider), false, 'not claimed');
  })();
  colors._resetForTest();
});

test('the "/" command panel autofills the color field (#60c)', () => {
  const { colors } = loadWithReplies();
  const { buildDashboardPage } = require('../src/dashboard/views/dashboard-page');
  const page = buildDashboardPage();
  // The color option renders a native datalist fed by the baked gradient
  // catalog (GRADIENT_TABLE) — click or arrow-keys fill the field, while the
  // input stays free-form for custom #hex grants. The user option beside it
  // already autocompletes live chatters (issue #43).
  assert.ok(page.includes('cmd-datalist-'), 'color datalist wiring baked');
  assert.ok(page.includes('/^(color|gradient)s?$/i'), 'color-option hook baked');
  assert.ok(page.includes('sunset, aurora… or #hex'), 'placeholder hints hex is still allowed');
  // The catalog feeding the datalist is present in the page.
  const catalog = colors.getGradients().map((g) => g.name);
  assert.ok(catalog.length >= 10 && page.includes(catalog[0]),
    `gradient names baked (${catalog.length})`);
  colors._resetForTest();
});

test('grants survive a colors.json reload; stale grants are dropped', () => {
  const fs = require('fs');
  const backup = fs.existsSync(COLORS_FILE) ? fs.readFileSync(COLORS_FILE, 'utf8') : null;
  try {
    fs.writeFileSync(COLORS_FILE, JSON.stringify({
      multifan:  { color: '#50C878', source: 'granted', grants: ['#50C878', 'grad:sunset'] },
      oldstyle:  { color: 'grad:neon', source: 'granted', grant: 'grad:neon' },   // first-#60 shape
      legacyfan: { color: 'grad:sunset', source: 'granted' },                     // pre-#60 file
      pickedfan: { color: '#FF7F50', source: 'chosen', grants: ['grad:neon'] },   // gift + own pick
      stalefan:  { color: '#FF7F50', source: 'chosen', grants: ['grad:renamed-away'] }, // stale gift
      stalehex:  { color: '#FF7F50', source: 'chosen', grants: ['#zzz123'] },     // malformed
      plainfan:  { color: '#FF0000', source: 'chosen' },                          // no grant ever
    }, null, 2));
    const colors = fresh('../src/plugins/user-colors');
    colors.init(); // loads from disk
    assert.deepStrictEqual(colors.getGrants('multifan'), ['#50C878', 'grad:sunset'],
      'grant array reloaded');
    assert.deepStrictEqual(colors.getGrants('oldstyle'), ['grad:neon'],
      'single-grant shape from the first #60 revision still loads');
    assert.deepStrictEqual(colors.getGrants('legacyfan'), ['grad:sunset'],
      'pre-#60 granted source synthesises the slot');
    assert.deepStrictEqual(colors.getGrants('pickedfan'), ['grad:neon'],
      'grants survive alongside a palette pick');
    assert.strictEqual(colors.getColor('pickedfan'), '#FF7F50', 'their pick is still active');
    assert.deepStrictEqual(colors.getGrants('stalefan'), [], 'renamed gradient dropped');
    assert.deepStrictEqual(colors.getGrants('stalehex'), [], 'malformed hex dropped');
    assert.deepStrictEqual(colors.getGrants('plainfan'), [], 'no grant invented');
    // The reloaded grants land in the panel list (one row per grant).
    const rows = colors.listGrantedColors();
    assert.strictEqual(rows.length, 5, 'five grant rows listed');
    const multi = rows.filter((r) => r.username === 'multifan').map((r) => r.value);
    assert.deepStrictEqual(multi, ['#50C878', 'grad:sunset'], 'multi-grant rows in order');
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
