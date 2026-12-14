// Tests for issue #36 (Discord handling as a plugin) and #37
// (sub wheel overlay: all current subs/members, t2 red, t3 rainbow).
// Run: node test/discord-plugin.test.js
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

const ROOT      = path.join(__dirname, '..');
const TIERS_FILE = path.join(ROOT, 'src', 'plugins', 'member-tiers', 'member-tiers.json');
try { fs.unlinkSync(TIERS_FILE); } catch {}

// ── #36 ─────────────────────────────────────────────────────────────────────

console.log('\n── #36: Discord handling as a plugin ──');

test('src/discord.js core module has NO discord.js dependency', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'discord.js'), 'utf8');
  assert.ok(!/require\(\s*['"]discord\.js['"]\s*\)/.test(src), 'no direct require');
  assert.ok(!/require\(\s*['"]@discordjs\//.test(src), 'no @discordjs require');
  assert.ok(!/from\s+['"]discord\.js['"]/.test(src), 'no esm import');
  assert.ok(!/from\s+['"]@discordjs\//.test(src), 'no @discordjs esm import');
});

test('core façade exports the documented surface', () => {
  const d = require(path.join(ROOT, 'src', 'discord'));
  assert.strictEqual(typeof d.startDiscordBot, 'function');
  assert.strictEqual(typeof d.dispatchCommand, 'function');
  assert.strictEqual(typeof d.getPluginCommandsMeta, 'function');
  assert.strictEqual(typeof d.registerDiscordExtension, 'function');
  assert.strictEqual(typeof d.extensionStatus, 'function');
  assert.deepStrictEqual(
    d.coreCommandsMeta.map(c => c.name), ['ban', 'vip', 'unvip']);
});

test('façade no-ops gracefully before the plugin attaches', async () => {
  const d = require(path.join(ROOT, 'src', 'discord'));
  assert.strictEqual(d.extensionStatus(), 'none');
  const api = await d.startDiscordBot();
  await api.sendChat({ platform: 'twitch', username: 'a', message: 'm' });
  await api.sendRedeem({ username: 'a', title: 't', cost: 10 });
  await api.sendDonation({ type: 'bits', platform: 'twitch', username: 'a', amount: 5 });
  await api.registerCommands();
  assert.strictEqual(api.client, null, 'no client without the extension');
});

test('plugin init attaches its api to the façade', async () => {
  const d = require(path.join(ROOT, 'src', 'discord'));
  const calls = [];
  d.registerDiscordExtension({
    api: {
      sendChat:   async (p) => calls.push(['chat', p]),
      sendRedeem: async (p) => calls.push(['redeem', p]),
      sendDonation:async (p) => calls.push(['donation', p]),
      registerCommands: async () => calls.push(['register']),
      client: { tag: 'fake' },
    },
  });
  assert.strictEqual(d.extensionStatus(), 'active');
  const api = await d.startDiscordBot();
  await api.sendChat({ platform: 'youtube', username: 'x', message: 'y' });
  await api.registerCommands();
  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[0], ['chat', { platform: 'youtube', username: 'x', message: 'y' }]);
  assert.strictEqual(api.client.tag, 'fake');
});

test('dashboard-dispatched /ban runs WITHOUT Discord entirely (core-owned)', async () => {
  const d = require(path.join(ROOT, 'src', 'discord'));
  // register a mod handler like index.js does
  const ran = [];
  d.startDiscordBot().then(api => api.onModAction('ban', async (platform, user, reason) => {
    ran.push([platform, user, reason]);
  }));
  const replies = [];
  const interaction = {
    commandName: 'ban',
    options: {
      getString: (n) => ({ user: 'troll', platform: 'twitch', reason: 'spam' }[n] ?? null),
    },
    deferred: false,
    async deferReply() { this.deferred = true; },
    async editReply(p) { replies.push(p); },
    async followUp(p)  { replies.push(p); },
  };
  await d.dispatchCommand('ban', interaction);
  assert.strictEqual(ran.length, 1, 'handler ran');
  assert.deepStrictEqual(ran[0], ['twitch', 'troll', 'spam']);
  assert.ok(replies.some(r => String(r).includes('✅')), 'success reply');
});

test('discord handling lives in the plugins directory, loaded like any plugin', () => {
  const pluginsMod = require(path.join(ROOT, 'src', 'plugins', 'index'));
  pluginsMod.loadPlugins();
  // The pipeline discovers src/plugins/discord/ the same way as every
  // other plugin (issue #36: plugin, not an extension mechanism).
  const plugin = require(path.join(ROOT, 'src', 'plugins', 'discord'));
  assert.strictEqual(plugin.id, 'discord');
  assert.strictEqual(typeof plugin.init, 'function', 'plugin init() hook');
  assert.strictEqual(typeof pluginsMod.getPluginCommandsMeta, 'function');
  assert.ok(!fs.existsSync(path.join(ROOT, 'extensions')),
    'no separate extensions/ mechanism');
});

test('discord plugin init() degrades without discord.js', () => {
  // With the real package present it attaches + starts login (async,
  // fire-and-forget); without it, init() logs one line and returns.
  // Both paths must return without throwing either way.
  const plugin = require(path.join(ROOT, 'src', 'plugins', 'discord'));
  plugin.init({});
  plugin.init({ discord: require(path.join(ROOT, 'src', 'discord')) });
});

test('hook: shim engages only when discord.js is missing', () => {
  const hook = require(path.join(ROOT, 'src', 'plugins', 'discord', 'hook'));
  hook.ensureDiscordShim();
  // Filesystem check — independent of the (possibly patched) resolver.
  const realPresent = fs.existsSync(path.join(ROOT, 'node_modules', 'discord.js', 'package.json'));

  if (realPresent) {
    const resolved = require.resolve('discord.js');
    assert.ok(!resolved.includes('shim'), 'real package resolves, hook inert');
  } else {
    const resolved = require.resolve('discord.js');
    assert.ok(resolved.endsWith(path.join('src', 'plugins', 'discord', 'shim.js')),
      'missing package redirects to the shim');
    assert.strictEqual(require('discord.js')._isShim, true, 'shim satisfies require');
  }
});

// ── #37 ─────────────────────────────────────────────────────────────────────

console.log('\n── #37: sub wheel ──');

const memberTiers = require(path.join(ROOT, 'src', 'plugins', 'member-tiers'));
const subWheel    = require(path.join(ROOT, 'src', 'plugins', 'sub-wheel'));

test('member-tiers listMembers lists + sorts by tier desc then name', () => {
  memberTiers.recordTier('zeta',  1, 'twitch', 'event');
  memberTiers.recordTier('alice', 2, 'twitch', 'event');
  memberTiers.recordTier('mike',  3, 'youtube', 'event');
  memberTiers.recordTier('bravo', 2, 'youtube', 'chat');
  const list = memberTiers.listMembers();
  assert.strictEqual(list.length, 4);
  assert.strictEqual(list[0].username, 'mike',  't3 first');
  assert.strictEqual(list[1].username, 'alice', 't2 alphabetical');
  assert.strictEqual(list[2].username, 'bravo', 't2 alphabetical');
  assert.strictEqual(list[3].username, 'zeta',  't1 last');
  assert.strictEqual(list[0].platform, 'youtube');
});

test('sub-wheel data payload counts platforms and tiers', () => {
  const data = subWheel._buildData();
  assert.strictEqual(data.counts.total, 4);
  assert.strictEqual(data.counts.twitch, 2);
  assert.strictEqual(data.counts.youtube, 2);
  assert.strictEqual(data.counts.t2, 2);
  assert.strictEqual(data.counts.t3, 1);
  assert.ok(data.updatedAt > 0);
});

test('onMembersChanged fires on record/clear (live overlay refresh)', () => {
  let fired = 0;
  memberTiers.onMembersChanged(() => fired++);
  memberTiers.recordTier('newguy', 1, 'twitch', 'event');
  assert.strictEqual(fired, 1);
  memberTiers.clearTier('newguy');
  assert.strictEqual(fired, 2);
});

test('overlay.html: TOP-DOWN scrolling wheel with t2 red + t3 rainbow (issue #46)', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src', 'plugins', 'sub-wheel', 'overlay.html'), 'utf8');
  // seamless scroll animation — issue #46: VERTICAL top-down (translateY),
  // replacing the old horizontal translateX wheel.
  assert.ok(/@keyframes\s+wheel-scroll/.test(html), 'wheel keyframes');
  assert.ok(/translateY\(-50%\)/.test(html), 'vertical loop wrap translation');
  assert.ok(!/translateX\(-50%\)/.test(html), 'horizontal wrap is gone');
  assert.ok(/flex-direction:\s*column/.test(html), 'vertical strip layout');
  assert.ok(/animation-duration:\s*var\(--wheel-duration/.test(html), 'duration variable');
  // issue #46: no platform emoji dots — platform colour lives on the t1 name
  assert.ok(!html.includes('platform-dot'), 'no platform indicator dots');
  assert.ok(!html.includes('🟣') && !html.includes('🔴'), 'no platform emoji');
  assert.ok(/\.t1\.twitch/.test(html) && /\.t1\.youtube/.test(html), 't1 platform colour classes');
  // t2 red
  assert.ok(/\.t2\s*{[^}]*color:\s*var\(--t2-color\)/.test(html.replace(/\n/g, '')) || /\.t2\s*{[^}]*#ff3f3f/.test(html.replace(/\n/g, '')),
    't2 red');
  assert.ok(/--t2-color:\s*#ff3f3f/.test(html), 'red value');
  // t3 rainbow animation — issue #46: saturated HSL stops, not the muted pastels
  assert.ok(/@keyframes\s+rainbow-slide/.test(html), 'rainbow keyframes');
  assert.ok(/background-clip:\s*text/.test(html), 'gradient text clip');
  assert.ok(/hsl\(\s*0,\s*100%/.test(html), 'fully saturated rainbow stops');
  assert.ok(html.includes('.t3'), 't3 class present');
  // SSE consumption of the section
  assert.ok(html.includes("SSE_ID = 'sub-wheel'"), 'SSE section id');
  assert.ok(/EventSource\('\/sse'\)/.test(html), 'SSE stream');
  assert.ok(/fetch\('\/state\/' \+ SSE_ID\)/.test(html), 'initial state fetch');
  // text escaped (no XSS from usernames)
  assert.ok(/function esc\(/.test(html), 'escaper present');
});

test('sub-wheel registers section + standalone route + pushes data', () => {
  const overlay = require(path.join(ROOT, 'src', 'overlay-server'));
  subWheel.init({});
  subWheel._pushUpdate();
  const meta = overlay._getSectionMeta('sub-wheel');
  assert.ok(meta, 'section registered');
  assert.strictEqual(meta.title, 'Sub Wheel');
  const data = overlay._getSectionData('sub-wheel');
  assert.ok(Array.isArray(data.members), 'member list pushed');
  assert.ok(data.counts.total >= 4, 'counts in payload');
  assert.ok(fs.existsSync(path.join(ROOT, 'src', 'plugins', 'sub-wheel', 'overlay.html')),
    'standalone overlay page exists');
});

try { fs.unlinkSync(TIERS_FILE); } catch {}
run();
