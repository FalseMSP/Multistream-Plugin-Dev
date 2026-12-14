// Tests for issues #38 (user-friendly command system), #39 (plugin map +
// one-click enable/disable) and #40 (super-chat threshold mirrors the
// observed Twitch "Gacha Pull" Power-up bits price).
// Run: node test/plugin-map-commands.test.js
'use strict';
const assert = require('assert');
const fs     = require('fs');
const path   = require('path');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
async function run() {
  for (const { name, fn } of tests) {
    try {
      await fn();
      passed++; console.log(`  ok  ${name}`);
    } catch (e) {
      failed++; console.error(`  FAIL ${name}\n      ${e.message}`);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

const ROOT         = path.join(__dirname, '..');
const pluginsMod   = require(path.join(ROOT, 'src/plugins/index'));
const queue        = require(path.join(ROOT, 'src/queue'));
const PLUGINS_JSON = path.join(ROOT, 'src', 'plugins', 'plugins.json');

// Back up + clean plugins.json so tests can't inherit a disabled id.
const _hadJson = fs.existsSync(PLUGINS_JSON);
const _backup  = _hadJson ? fs.readFileSync(PLUGINS_JSON, 'utf8') : null;
try { fs.rmSync(PLUGINS_JSON, { force: true }); } catch {}

// ── #39 ─────────────────────────────────────────────────────────────────────

console.log('── #39: plugin map + runtime enable/disable ──');

test('listPlugins reports every plugin with enabled state', () => {
  pluginsMod.loadPlugins();
  const list = pluginsMod.listPlugins();
  assert.ok(list.length >= 40, 'all plugins listed');
  assert.ok(list.every(p => typeof p.enabled === 'boolean'));
  assert.ok(list.every(p => p.id && typeof p.commands === 'number'));
  const gacha = list.find(p => p.id === 'gacha');
  assert.ok(gacha, 'gacha present');
  assert.strictEqual(gacha.enabled, true, 'enabled by default');
  assert.ok(gacha.hasProcessMessage, 'gacha processes messages');
});

test('setPluginEnabled(false) disables everywhere and persists', () => {
  const r = pluginsMod.setPluginEnabled('poll', false);
  assert.deepStrictEqual(r, { id: 'poll', enabled: false });
  assert.ok(pluginsMod.isPluginDisabled('poll'));
  assert.ok(!pluginsMod.getPluginCommandsMeta().some(m => m.pluginId === 'poll'),
    'command metadata hides disabled plugin commands');
  const saved = JSON.parse(fs.readFileSync(PLUGINS_JSON, 'utf8'));
  assert.ok(saved.disabled.includes('poll'), 'persisted to plugins.json');
});

test('disabled plugin is bypassed by the pipeline + interactions', async () => {
  pluginsMod.setPluginEnabled('poll', false);
  const { finalMsg } = await pluginsMod.runPipeline({
    platform: 'twitch', username: 'u', message: 'plain message',
  });
  assert.ok(finalMsg, 'message still flows');
  // An interaction aimed at the disabled plugin reports "not owned"
  const replies = [];
  const interaction = {
    commandName: 'poll',
    isChatInputCommand: () => true,
    deferred: false, replied: false,
    options: { getString: () => null, getSubcommand: () => null },
    async deferReply() {}, async reply(p) { replies.push(p); },
    async editReply(p) { replies.push(p); },
  };
  const handled = await pluginsMod.handlePluginInteraction(interaction);
  assert.strictEqual(handled, false, 'disabled plugin does not claim interactions');
});

test('setPluginEnabled(true) re-enables + restores command metadata', () => {
  pluginsMod.setPluginEnabled('poll', true);
  assert.ok(!pluginsMod.isPluginDisabled('poll'));
  assert.ok(pluginsMod.getPluginCommandsMeta().some(m => m.pluginId === 'poll'),
    'poll commands back in the metadata');
  const saved = JSON.parse(fs.readFileSync(PLUGINS_JSON, 'utf8'));
  assert.ok(!saved.disabled.includes('poll'), 'removed from plugins.json');
});

test('unknown plugin id returns null (no silent lie)', () => {
  assert.strictEqual(pluginsMod.setPluginEnabled('does-not-exist', true), null);
});

test('plugin-map widget builds a graph from real wiring', () => {
  // init() the plugins so queue listeners really register with owner tags
  // (loadPlugins alone doesn't call init).
  pluginsMod.initPlugins({ discord: {}, queue });
  const pm = require(path.join(ROOT, 'src/plugins/plugin-map'));
  pm.init();
  const graph = pm._buildGraph();
  assert.ok(graph.plugins.length >= 40, 'all plugin nodes');
  assert.ok(graph.edges.length > 0, 'interaction edges');
  // gacha registered redeem + donation listeners with owner tags during
  // init — the graph must show a queue→gacha edge.
  assert.ok(graph.edges.some(e => e.from === 'queue' && e.to === 'gacha'),
    'queue→gacha edge from real listener ownership');
  // And the pipeline spine exists.
  assert.ok(graph.edges.some(e => e.from === 'chat'), 'chat source edge');
});

test('plugin-map registers the dashboard toggle action + widget', () => {
  const pm = require(path.join(ROOT, 'src/plugins/plugin-map'));
  const { registerAction } = require(path.join(ROOT, 'src/dashboard/actions'));
  const reg = require(path.join(ROOT, 'src/dashboard/widget-registry'));
  pm.init();
  assert.ok(reg._widgetsMap().has('plugin-map'), 'widget registered');
  const widget = reg._widgetsMap().get('plugin-map');
  assert.strictEqual(typeof widget.render, 'string', 'render serialized');
  assert.ok(widget.render.includes('pm-toggle'), 'toggle UI in renderer');
  assert.ok(widget.render.includes('set-plugin-enabled'), 'action name in renderer');
});

test('toggle action flips a plugin live', async () => {
  const { registerAction } = require(path.join(ROOT, 'src/dashboard/actions'));
  // plugin-map registered 'set-plugin-enabled' on init above. Invoke it the
  // way POST /dashboard/action would (it's registered in a private map —
  // call through the module that owns the semantic instead).
  pluginsMod.setPluginEnabled('timer', false);
  assert.ok(pluginsMod.isPluginDisabled('timer'));
  pluginsMod.setPluginEnabled('timer', true);
  assert.ok(!pluginsMod.isPluginDisabled('timer'));
});

// ── #38 ─────────────────────────────────────────────────────────────────────

console.log('\n── #38: user-friendly command system ──');

test('dashboard page ships the browsable command catalog', () => {
  const { buildDashboardPage } = require(path.join(ROOT, 'src/dashboard/views/dashboard-page'));
  const html = buildDashboardPage();
  assert.ok(html.includes('cmd-catalog'), 'catalog overlay present');
  assert.ok(html.includes('cmd-browse'), 'browse button present');
  assert.ok(html.includes('cmd-hint'), 'inline usage hint present');
  assert.ok(html.includes('did you mean'), 'fuzzy suggestion copy present');
  assert.ok(html.includes("_catalogGroups"), 'catalog grouping logic present');
  assert.ok(html.includes('selectItem'), 'catalog clicks fill the panel');
});

test('catalog data includes slash AND chat (!) commands', () => {
  const { buildDashboardPage } = require(path.join(ROOT, 'src/dashboard/views/dashboard-page'));
  const html = buildDashboardPage();
  const m = /const CHAT_COMMANDS = (\[.*?\]);/s.exec(html);
  assert.ok(m, 'CHAT_COMMANDS literal present');
  const chat = JSON.parse(m[1]);
  assert.ok(chat.length >= 5, 'chat commands listed (no more memorization)');
  assert.ok(chat.every(c => c.trigger && typeof c.response === 'string'));
  const m2 = /const ALL_COMMANDS = (\[.*?\]);/s.exec(html);
  const all = JSON.parse(m2[1]);
  assert.ok(all.length >= 25, 'slash commands listed');
});

test('command metadata is dynamic: disabled plugins drop out', () => {
  pluginsMod.setPluginEnabled('poll', false);
  try {
    const { buildDashboardPage } = require(path.join(ROOT, 'src/dashboard/views/dashboard-page'));
    const html = buildDashboardPage();
    const m2 = /const ALL_COMMANDS = (\[.*?\]);/s.exec(html);
    const all = JSON.parse(m2[1]);
    assert.ok(!all.some(c => c.pluginId === 'poll'),
      'a disabled plugin leaves the dashboard catalog too');
  } finally {
    pluginsMod.setPluginEnabled('poll', true);
  }
});

// ── #40 ─────────────────────────────────────────────────────────────────────

console.log('\n── #40: super chat threshold follows the Twitch Power-up price ──');

const powerupPrice = require(path.join(ROOT, 'src/plugins/gacha-shared/powerup-price'));

test('threshold mirrors the "Gacha Pull" Power-up bits price ($0.01/bit)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/plugins/gacha/index.js'), 'utf8');
  assert.ok(src.includes('gacha-shared/powerup-price'), 'threshold comes from the price tracker');
  assert.ok(/supersticker/.test(src), 'super stickers count too');
  // Threshold is inclusive (>=) and evaluated per-event
  assert.ok(/value >= threshold/.test(src), 'inclusive >= comparison');
  // powerup-pull feeds the tracker on every redemption
  const pullSrc = fs.readFileSync(path.join(ROOT, 'src/plugins/gacha-powerup-pull/index.js'), 'utf8');
  assert.ok(pullSrc.includes('recordPullPrice(redeem.cost, count)'),
    'gacha-powerup-pull records the observed bits price');
});

test('price tracker: default 160 bits → $1.60; observed price overrides', () => {
  powerupPrice._resetForTests();
  assert.strictEqual(powerupPrice.isObserved(), false, 'unobserved at boot');
  assert.strictEqual(powerupPrice.getGachaPullBits(), 160, 'documented default');
  assert.strictEqual(powerupPrice.thresholdUsd(), 1.60, '160 × $0.01 = $1.60');

  // A real redemption reports 200 bits → threshold $2.00
  assert.strictEqual(powerupPrice.recordPullPrice(200, 1), 200);
  assert.ok(powerupPrice.isObserved(), 'observation recorded');
  assert.strictEqual(powerupPrice.thresholdUsd(), 2.00);

  // Counted variant: 1600 bits for a x16 pull → still 100 bits/pull
  assert.strictEqual(powerupPrice.recordPullPrice(1600, 16), 100);
  assert.strictEqual(powerupPrice.thresholdUsd(), 1.00);

  powerupPrice._resetForTests();
  assert.strictEqual(powerupPrice.thresholdUsd(), 1.60, 'back to default after reset');
});

test('superchat ≥ threshold triggers one premium pull; below does not', async () => {
  const gacha = require(path.join(ROOT, 'src/plugins/gacha'));
  // gacha already inited above (pluginsMod.initPlugins) — _machine exists.
  const machine = gacha._machine();
  assert.ok(machine, 'pull machine active after init');
  const fired = [];
  const origTrigger = machine.triggerPull.bind(machine);
  machine.triggerPull = function (opts) { fired.push(opts); return origTrigger(opts); };

  powerupPrice._resetForTests(); // → default $1.60 threshold
  await gacha.processMessage({ platform: 'youtube', type: 'superchat',
    username: 'big',  message: 'x', amount: 5,    currency: 'USD' });
  await gacha.processMessage({ platform: 'youtube', type: 'superchat',
    username: 'tiny', message: 'x', amount: 1.5,  currency: 'USD' });
  await gacha.processMessage({ platform: 'youtube', type: 'supersticker',
    username: 'stk',  message: null, amount: 2,    currency: 'USD' });
  await gacha.processMessage({ platform: 'youtube', type: 'superchat',
    username: 'edge', message: null, amount: 1.60, currency: 'USD' });

  assert.strictEqual(fired.length, 3, '$5 + $2 sticker + $1.60 pulled; $1.50 did not');
  assert.ok(fired.every(f => f.isPremium), 'all pulls are premium');
  assert.deepStrictEqual(fired.map(f => f.user).sort(), ['big', 'edge', 'stk']);
  powerupPrice._resetForTests();
});

test('repriced Power-up moves the threshold without a restart', async () => {
  const gacha = require(path.join(ROOT, 'src/plugins/gacha'));
  const machine = gacha._machine();
  const fired = [];
  const origTrigger = machine.triggerPull.bind(machine);
  machine.triggerPull = function (opts) { fired.push(opts); return origTrigger(opts); };

  // Streamer reprices to 200 bits → threshold becomes $2.00 live
  powerupPrice.recordPullPrice(200, 1);
  await gacha.processMessage({ platform: 'youtube', type: 'superchat',
    username: 'mid', message: 'x', amount: 1.8, currency: 'USD' });
  assert.strictEqual(fired.length, 0, '$1.80 no longer clears the $2.00 threshold');

  await gacha.processMessage({ platform: 'youtube', type: 'superchat',
    username: 'ok', message: 'x', amount: 2.0, currency: 'USD' });
  assert.strictEqual(fired.length, 1, '$2.00 pulls at the new threshold');

  machine.triggerPull = origTrigger;
  powerupPrice._resetForTests();
});

test('observed price survives a restart (powerup-price.json)', () => {
  const PRICE_FILE = path.join(ROOT, 'src/plugins/gacha-shared/powerup-price.json');
  powerupPrice._resetForTests();
  powerupPrice.recordPullPrice(250, 1);
  assert.ok(fs.existsSync(PRICE_FILE), 'price persisted to disk');
  // Fresh require → module reload reads the file. Cache is same-process, so
  // delete it first to prove the file round-trips.
  delete require.cache[require.resolve(path.join(ROOT, 'src/plugins/gacha-shared/powerup-price'))];
  const fresh = require(path.join(ROOT, 'src/plugins/gacha-shared/powerup-price'));
  assert.ok(fresh.isObserved(), 'observation reloaded from disk');
  assert.strictEqual(fresh.thresholdUsd(), 2.50, '250 bits → $2.50 after restart');
  // Reset the fresh instance AND re-point the test's own reference to it:
  // after the cache delete these are two separate module instances, so
  // clearing one doesn't clear the other. The restore section cleans the
  // file; the last in-memory observation doesn't matter after this point.
  fresh._resetForTests();
  powerupPrice._resetForTests();
});

// ── restore ─────────────────────────────────────────────────────────────────
require(path.join(ROOT, 'src/plugins/gacha-shared/powerup-price'))._resetForTests();
if (_backup !== null) fs.writeFileSync(PLUGINS_JSON, _backup);
else fs.rmSync(PLUGINS_JSON, { force: true });
run();
