// Tests for issues #38 (user-friendly command system), #39 (fullscreen
// plugin map + one-click enable/disable + live config knobs) and #40
// (super-chat threshold mirrors the observed Twitch "Gacha Pull" Power-up
// bits price).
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

test('boot with a disabled id in plugins.json: plugin still loads, is listed, and can be re-enabled', () => {
  // Regression: disabling a plugin in the map, then restarting, used to SKIP
  // loading it entirely — it vanished from listPlugins(), the plugin map
  // rendered it as a synthetic "core" node ("Core node — click a plugin for
  // details."), and there was no Enable button: the UI could never turn it
  // back on. (Reported with the discord plugin.)
  fs.writeFileSync(PLUGINS_JSON, JSON.stringify({ disabled: ['discord'] }));
  // Snapshot the cache entries we bypass so lazy requires elsewhere
  // (commands.buildCommandList → require('./plugins/index')) keep seeing the
  // ORIGINAL singleton after this test.
  const coreAbs = path.join(ROOT, 'src/plugins/index');
  const pmAbs   = path.join(ROOT, 'src/plugins/plugin-map');
  const coreEntry = require.cache[require.resolve(coreAbs)];
  const pmEntry   = require.cache[require.resolve(pmAbs)];
  try {
    // Fresh core registry — plugin modules themselves come from the require
    // cache, exactly like a real restart re-reading them from disk.
    delete require.cache[require.resolve(coreAbs)];
    const freshPlugins = require(coreAbs);
    freshPlugins.loadPlugins();

    // The plugin must be LISTED (old code: skipped → not in the registry).
    const discord = freshPlugins.listPlugins().find(p => p.id === 'discord');
    assert.ok(discord, 'disabled plugin still appears in listPlugins()');
    assert.strictEqual(discord.enabled, false, 'and reports disabled');
    assert.ok(freshPlugins.isPluginDisabled('discord'), 'dispatch points bypass it');

    // The graph still renders it as a real plugin node (no phantom core node)
    // — checked BEFORE re-enabling, while it is still disabled.
    delete require.cache[require.resolve(pmAbs)];
    const freshMap = require(pmAbs); // its require('../index') → freshPlugins
    const graph = freshMap._buildGraph();
    const node = graph.plugins.find(p => p.id === 'discord');
    assert.ok(node, 'graph lists discord even while disabled');
    assert.strictEqual(node.enabled, false);

    // …and the map action can turn it back on (was: "Unknown plugin id").
    const r = freshPlugins.setPluginEnabled('discord', true);
    assert.deepStrictEqual(r, { id: 'discord', enabled: true });
    const saved = JSON.parse(fs.readFileSync(PLUGINS_JSON, 'utf8'));
    assert.ok(!saved.disabled.includes('discord'), 'plugins.json updated');
  } finally {
    // Restore the original registry + map modules so later tests (and their
    // lazy requires) keep talking to the singleton this file started with.
    if (coreEntry) require.cache[require.resolve(coreAbs)] = coreEntry;
    if (pmEntry)   require.cache[require.resolve(pmAbs)]   = pmEntry;
    if (_hadJson) fs.writeFileSync(PLUGINS_JSON, _backup);
    else { try { fs.rmSync(PLUGINS_JSON, { force: true }); } catch {} }
  }
});

test('plugin-map graph: bundled counted edges + degrees from real wiring', () => {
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

  // ── follow-up: relationships are COUNTED, not just drawn ──
  // Every edge carries count + kinds breakdown (the "how many things
  // relate these two" number the follow-up asked to see graphically).
  for (const e of graph.edges) {
    assert.ok(typeof e.count === 'number' && e.count >= 1, 'edge count present');
    assert.ok(Array.isArray(e.kinds) && e.kinds.length >= 1, 'edge kinds breakdown');
    assert.strictEqual(e.kinds.reduce((s, k) => s + k.count, 0), e.count,
      'kind counts sum to the bundled count');
    // Flow category (follow-up: visualize the flow of DATA, not just
    // relationships): every edge and every kind is tagged with one of the
    // eight categories the map colors + animates.
    const FLOWS = ['pipeline', 'queue', 'points', 'commands', 'mirror', 'data', 'overlay', 'actions'];
    assert.ok(FLOWS.includes(e.flow), `edge flow category present (${e.flow})`);
    for (const k of e.kinds) assert.ok(FLOWS.includes(k.flow), 'kind flow category');
  }
  // All eight categories really occur in a booted graph.
  const flowsSeen = new Set(graph.edges.map(e => e.flow));
  for (const f of ['pipeline', 'queue', 'points', 'commands', 'mirror', 'data', 'overlay', 'actions']) {
    assert.ok(flowsSeen.has(f), `flow category ${f} occurs`);
  }
  // The points bridge targets the plugin's REGISTERED id ('yt-points', not
  // the 0yt-points folder name).
  assert.ok(graph.edges.some(e => e.flow === 'points' && e.from === 'yt-points'),
    'points bridge edge from yt-points');

  // ── connection-mapping follow-up: declared runtime deps (contextDeps) ──
  // sub-counter declares twitch/youtube as HARD data deps and discord as
  // OPTIONAL (renames only) — the wiring the registries can't see, which is
  // why disabling discord "mysteriously" killed its data fetches before.
  const sc = graph.plugins.find(p => p.id === 'sub-counter');
  assert.ok(Array.isArray(sc.contextDeps) && sc.contextDeps.length > 0,
    'sub-counter lists its context deps');
  const scYt = graph.edges.find(e => e.from === 'sub-counter' && e.to === 'youtube');
  assert.ok(scYt, 'sub-counter→youtube data edge exists');
  assert.strictEqual(scYt.flow, 'data');
  assert.ok(scYt.kinds.some(k => /subscriber count/i.test(k.label)), 'labelled');
  // The discord dep bundles into the slash-command edge while discord is
  // enabled — assert on the KIND (the map tooltip lists kinds), and on the
  // edge-level optional flag flipping when the command kind drops out.
  const scDisc = graph.edges.find(e => e.from === 'sub-counter' && e.to === 'discord');
  assert.ok(scDisc, 'sub-counter→discord edge exists');
  const renameKind = scDisc.kinds.find(k => /channel renames/i.test(k.label));
  assert.ok(renameKind, 'discord dep listed as a kind (channel renames only)');
  assert.strictEqual(renameKind.flow, 'data');
  assert.strictEqual(renameKind.optional, true, 'discord dep marked optional');
  assert.strictEqual(scYt.optional, false, 'youtube dep is hard');
  // Unknown dep ids must NOT spawn phantom nodes (declaration typo guard).
  assert.ok(!graph.edges.some(e => e.to === 'does-not-exist'), 'no phantom dep nodes');
  // ── surface hubs: OBS + dashboard wiring the registries now expose ──
  // The overlay hub exists and carries counted edges from section/page
  // owners (sfx registers a section; stopwatch registers a page).
  assert.ok(graph.edges.some(e => e.to === 'overlay' && e.flow === 'overlay'),
    'overlay hub edge exists');
  const sfxEdge = graph.edges.find(e => e.from === 'sfx' && e.to === 'overlay');
  assert.ok(sfxEdge, 'sfx→overlay edge from section ownership');
  assert.ok(sfxEdge.kinds.some(k => /overlay section/.test(k.label)),
    'edge labels the section count');
  const swEdge = graph.edges.find(e => e.from === 'stopwatch' && e.to === 'overlay');
  assert.ok(swEdge, 'stopwatch→overlay edge from OBS page ownership');
  // The dashboard hub: actions flow FROM the dashboard widgets INTO the
  // plugin that registered the handler (owner tags).
  const osdEdge = graph.edges.find(e => e.from === 'dashboard' && e.to === 'onscreen-text');
  assert.ok(osdEdge, 'dashboard→onscreen-text action edge exists');
  assert.strictEqual(osdEdge.flow, 'actions');
  assert.ok(osdEdge.kinds.some(k => /8 actions/.test(k.label)),
    'all 8 onscreen-text actions counted');
  // Hub surface inventories — the details panel lists them per hub.
  assert.ok(Array.isArray(graph.surfaces?.overlay) && graph.surfaces.overlay.length > 0,
    'overlay surface inventory present');
  assert.ok(graph.surfaces.overlay.some(s => s.owner === 'stopwatch' && s.kind === 'page'),
    'stopwatch OBS page inventoried');
  assert.ok(Array.isArray(graph.surfaces?.dashboard) && graph.surfaces.dashboard.length > 0,
    'dashboard action inventory present');
  assert.ok(graph.surfaces.dashboard.some(s => s.owner === 'timer' && s.kind === 'action'),
    'timer actions inventoried');
  // Every plugin node reports its relationship total (degree) and a
  // labelled relation list summing to the same number.
  for (const p of graph.plugins) {
    assert.ok(typeof p.degree === 'number' && p.degree >= 0, 'degree present');
    const relSum = (p.relations ?? []).reduce((s, r) => s + r.count, 0);
    if (p.relations?.length) assert.strictEqual(relSum, p.degree,
      `relations sum to degree for ${p.id}`);
  }
  // A plugin with commands must show them in the graph payload too (the
  // details panel renders them from graph.commands).
  assert.ok(graph.commands && typeof graph.commands === 'object', 'commands map present');
  // premium-roll owns /pull — the map must list it under its plugin.
  const prCmds = graph.commands['premium-roll'] ?? [];
  assert.ok(Array.isArray(prCmds) && prCmds.some(c => c.name === 'pull'),
    'premium-roll /pull listed in graph.commands');
  // Knobs are embedded for the config editor.
  assert.ok(graph.knobs && typeof graph.knobs === 'object', 'knobs map present');
  // At-a-glance stats block (header summary): consistent with the payload
  // itself, so the dashboard never recomputes from edges.
  const s = graph.stats;
  assert.ok(s && typeof s === 'object', 'stats block present');
  assert.strictEqual(s.total, graph.plugins.length, 'stats.total matches plugins');
  assert.strictEqual(s.enabled, graph.plugins.filter(p => p.enabled).length, 'stats.enabled matches');
  assert.strictEqual(s.relations, graph.edges.reduce((acc, e) => acc + e.count, 0), 'stats.relations matches edges');
  assert.ok(s.pipeline >= 1 && s.pipeline <= s.total, 'stats.pipeline is the message chain length');
  const flowSum = Object.values(s.flows ?? {}).reduce((acc, n) => acc + n, 0);
  assert.strictEqual(flowSum, s.relations, 'stats.flows sum to relations');
});

test('plugin-config registry: real knobs registered, editable, persisted', async () => {
  // Use the suite's LIVE registry (loaded with the plugins) — no cache
  // busting: busting plugin modules mid-suite creates two module instances
  // and the action handlers would keep talking to the dead one.
  const cfg = require(path.join(ROOT, 'src/plugins/plugin-config'));
  const keys = cfg.keysFor('sfx');
  assert.ok(keys.includes('masterVolume') && keys.includes('cooldownMs'),
    'sfx registers masterVolume + cooldownMs: ' + keys.join(','));
  assert.strictEqual(cfg.get('sfx', 'masterVolume'), 1.0, 'default from env');

  // set() applies live + persists to plugin-config.json
  let r = cfg.set('sfx', 'masterVolume', 0.5);
  assert.ok(r.ok, 'set succeeds');
  assert.strictEqual(cfg.get('sfx', 'masterVolume'), 0.5, 'live value applied');
  const store = JSON.parse(fs.readFileSync(cfg.CONFIG_FILE, 'utf8'));
  assert.strictEqual(store.sfx.masterVolume, 0.5, 'persisted to plugin-config.json');

  // validation: min/max + unknown knob
  assert.ok(!cfg.set('sfx', 'masterVolume', 5).ok, 'max enforced');
  assert.ok(!cfg.set('sfx', 'nope', 1).ok, 'unknown knob rejected');

  // applyPersisted() proves the file → setter round-trip WITHOUT touching
  // the module cache (a real restart reloads everything anyway — here we
  // simulate just the "boot re-applies the store" step on the live
  // registry): persist a probe value, stomp the closure, re-apply from
  // the file, and watch the persisted value win.
  let probe = 'unset';
  cfg.register('sfx', 'restartProbe', {
    label: 'Restart probe', type: 'number',
    get: () => probe, set: v => { probe = v; },
  });
  assert.ok(cfg.set('sfx', 'restartProbe', 7).ok, 'probe persisted');
  probe = 'stomped'; // simulate the pre-apply boot state
  const n = cfg.applyPersisted();
  assert.ok(n >= 2, 'applyPersisted re-applies stored values');
  assert.strictEqual(probe, 7, 'file value beats the in-memory stomp');
  assert.strictEqual(cfg.get('sfx', 'masterVolume'), 0.5,
    'masterVolume re-applied too');
  cfg.set('sfx', 'masterVolume', 1.0); // restore default for later tests
});

test('set-plugin-config action applies + persists through the dashboard', async () => {
  const actions = require(path.join(ROOT, 'src/dashboard/actions'));
  const handlers = actions._handlers();
  const handler = handlers.get('set-plugin-config');
  assert.ok(typeof handler === 'function', 'action handler registered');

  const r = await handler({ pluginId: 'sfx', key: 'masterVolume', value: 0.25 });
  assert.ok(r.ok, 'action applies the value');
  const cfg = require(path.join(ROOT, 'src/plugins/plugin-config'));
  assert.strictEqual(cfg.get('sfx', 'masterVolume'), 0.25, 'live getter reflects it');
  const bad = await handler({ pluginId: 'sfx', key: 'masterVolume', value: 99 });
  assert.ok(!bad.ok, 'range validation flows through the action');
  // NOTE: reset is intentionally NOT called here — the action test runs
  // against the registry instance plugin-map's handlers captured at init,
  // and the previous test's cleanup already removed the file. The restore
  // section below performs the final file cleanup for the whole suite.
});

test('plugin-map: NO widget (moved to fullscreen), actions registered', () => {
  const pm = require(path.join(ROOT, 'src/plugins/plugin-map'));
  pm.init();
  const reg = require(path.join(ROOT, 'src/dashboard/widget-registry'));
  assert.ok(!reg._widgetsMap().has('plugin-map'),
    'plugin-map is NOT a widget anymore — fullscreen overlay from a header button');

  // The dashboard page carries the header button + fullscreen overlay.
  const { buildDashboardPage } = require(path.join(ROOT, 'src/dashboard/views/dashboard-page'));
  const html = buildDashboardPage();
  assert.ok(html.includes('id="plugin-map-btn"'), 'header button present');
  assert.ok(html.includes('id="pmfs"'), 'fullscreen overlay present');
  assert.ok(html.includes('cdn.jsdelivr.net/npm/d3@7'), 'D3 v7 CDN loader');
  assert.ok(html.includes('__pmOnGraph'), 'SSE graph hook');
  assert.ok(html.includes('set-plugin-config'), 'config-knob action wired');
  assert.ok(html.includes('set-plugin-enabled'), 'toggle action wired');
  // Follow-up UX: reset-view button, toggle behavior, flow legend, topbar
  // stays clickable above the map.
  assert.ok(html.includes('id="pmfs-reset"'), 'reset-view button present');
  assert.ok(html.includes('.topbar.pmfs-open'), 'topbar z-index escape hatch present');
  assert.ok(html.includes('pmfs-flow-pipeline') && html.includes('pmfs-flow-mirror'),
    'flow color classes present');
  assert.ok(html.includes('chat pipeline</span>'), 'flow legend labels present');
  assert.ok(html.includes('pmParticleLoop'), 'particle animation loop present');
  assert.ok(html.includes('pmD3.zoom()'), 'd3.zoom cursor-anchored zoom present');

  // Actions resolve through the registry the same way POST /dashboard/action
  // dispatches them.
  const actions = require(path.join(ROOT, 'src/dashboard/actions'));
  const handlers = actions._handlers ? actions._handlers() : null;
  if (handlers) {
    assert.ok(handlers.has('set-plugin-enabled'), 'toggle action registered');
    assert.ok(handlers.has('set-plugin-config'), 'config action registered');
  }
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

test('registries expose owner tags for the map: sections + actions', () => {
  // registerSection stores the source (defaults to the section id) and
  // listSections() projects it back out; registerAction stores the owner
  // and listActions() projects it back out. The map's overlay/dashboard
  // edges are only as trustworthy as these two pass-throughs.
  const os = require(path.join(ROOT, 'src/overlay-server'));
  os.registerSection('map-test-section', {
    title: 'Map Test', order: 99,
    render: (function render() { return ''; }).toString(),
  });
  os.registerSection('map-test-owned', {
    title: 'Map Test Owned', order: 99,
    render: (function render() { return ''; }).toString(),
    source: 'sfx',   // deliberately different from the id
  });
  const sections = os.listSections();
  const plain  = sections.find(s => s.id === 'map-test-section');
  const owned  = sections.find(s => s.id === 'map-test-owned');
  assert.ok(plain && plain.source === 'map-test-section', 'source defaults to the section id');
  assert.ok(owned && owned.source === 'sfx', 'explicit source wins over the id');

  const actions = require(path.join(ROOT, 'src/dashboard/actions'));
  actions.registerAction('map-test-action', async () => ({ ok: true }), 'map-test-plugin');
  actions.registerAction('map-test-legacy', async () => ({ ok: true })); // no owner (core)
  const list = actions.listActions();
  assert.ok(list.some(a => a.name === 'map-test-action' && a.owner === 'map-test-plugin'),
    'owner pass-through');
  assert.ok(list.some(a => a.name === 'map-test-legacy' && a.owner === null),
    'core registration stays ownerless');

  // _handlers() keeps the raw fn map for existing tests.
  const handler = actions._handlers().get('map-test-action');
  assert.strictEqual(typeof handler, 'function', '_handlers() still yields fns');
});

// ── restore ─────────────────────────────────────────────────────────────────
require(path.join(ROOT, 'src/plugins/plugin-config'))._resetForTests();
require(path.join(ROOT, 'src/plugins/gacha-shared/powerup-price'))._resetForTests();
if (_backup !== null) fs.writeFileSync(PLUGINS_JSON, _backup);
else fs.rmSync(PLUGINS_JSON, { force: true });
run();
