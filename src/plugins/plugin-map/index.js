'use strict';

/**
 * Plugin: plugin-map (issue #39 + fullscreen follow-up)
 * ─────────────────────────────────────────────────────────────────────────────
 * A fullscreen, D3-force-directed relationship graph of every plugin, opened
 * from a header button on the dashboard (NOT a widget anymore — the follow-up
 * issue asked for a button that pulls it up fullscreen to mess around with).
 *
 * What the graph shows (built from REAL wiring, dynamic as plugins toggle):
 *   • Every plugin as a node, sized by its relationship count (degree) so
 *     you can see at a glance how connected each thing is.
 *   • Bundled edges: when two nodes are related in N ways (e.g. a plugin
 *     owns 3 slash commands AND listens to queue redeems), that's ONE edge
 *     whose thickness + count label = N, with the breakdown in its tooltip.
 *   • Hovering a node highlights its edges; clicking opens the details
 *     panel with the plugin's commands, editable config knobs (inner
 *     variables, persisted to plugin-config.json) and the enable toggle.
 *
 * Data model (pushed over SSE 'plugin-map' events on every change):
 *   {
 *     plugins: [{ id, enabled, commands, hasProcessMessage, hasInteraction,
 *                 degree, relations: [{ label, count }] }],
 *     edges:   [{ from, to, count, flow, kinds: [{ label, count, flow }] }],
 *     knobs:   plugin-config.list() — every editable knob + current value
 *     updatedAt
 *   }
 *
 * `flow` is the DATA-FLOW category the edge belongs to — the follow-up
 * asked for a visual of how data moves through the system, not just who is
 * related to whom. The dashboard colors edges and animates particles along
 * them by category:
 *   pipeline  chat message hops (chat → pipeline → each processMessage plugin)
 *   queue     redeem / donation events (queue → listeners)
 *   points    the points bridge (yt-points → onPointsReady plugins)
 *   commands  slash-command ownership (plugin → discord dispatcher)
 *   mirror    the pipeline's final messages mirrored into the Discord feed
 *
 * Edges are derived from live registries (queue listener ownership, command
 * metadata, the points bridge, the Discord façade), so disabling a plugin
 * makes its edges disappear and the graph rebroadcasts immediately.
 *
 * Actions (dashboard POST /dashboard/action):
 *   • set-plugin-enabled (unchanged from the widget era)
 *   • set-plugin-config  → plugin-config.set() + rebroadcast
 */

const log        = require('../../logger');
const { broadcast } = require('../../dashboard/sse');
const { registerAction } = require('../../dashboard/actions');
const plugins    = require('../index');
const queue      = require('../../queue');
const pluginCfg  = require('../plugin-config');

// ── Graph construction ───────────────────────────────────────────────────────

/**
 * Describe every plugin node + bundled interaction edges. Parallel
 * relationships between the same pair merge into one counted edge so the
 * drawing answers "how many things relate these two?" per line.
 */
function _buildGraph() {
  const list  = plugins.listPlugins();
  const nodes = new Set(list.map(p => p.id));

  // kind → list of { from, to, label } raw relations. The SAME pair can
  // carry many relations; _bundle() merges them per pair.
  const raw = [];

  // 1) Chat pipeline spine: every message walks the processMessage chain
  //    in load order. chat→pipeline→p1→p2→… Each hop is a real data path.
  const pipeline = list.filter(p => p.hasProcessMessage);
  raw.push({ from: 'chat', to: 'pipeline', label: 'every message', flow: 'pipeline' });
  let prev = 'pipeline';
  for (const p of pipeline) {
    raw.push({ from: prev, to: p.id, label: 'message hop', flow: 'pipeline' });
    prev = p.id;
  }

  // 2) Queue listeners (redeems / donations / messages) — real registrations
  //    pulled from queue.listHandlers() owner tags.
  for (const owner of _queueListenerOwners()) {
    if (owner === 'plugin-map') continue; // don't self-loop the registry peek
    if (nodes.has(owner)) {
      raw.push({ from: 'queue', to: owner, label: 'redeem/donation events', flow: 'queue' });
    }
  }

  // 3) Points bridge: the points plugin (module id 'yt-points'; directory
  //    0yt-points — match the REGISTERED id, not the folder name) hands
  //    itself to every plugin that exports onPointsReady (the loader in
  //    plugins/index.js wires this during init).
  if (nodes.has('yt-points')) {
    for (const p of list) {
      if (p.id !== 'yt-points' && p.hasInit && _hasPointsReady(p.id)) {
        raw.push({ from: 'yt-points', to: p.id, label: 'points bridge', flow: 'points' });
      }
    }
  }

  // 4) Slash commands: each command-owning plugin feeds the dispatcher.
  const cmdMeta = plugins.getPluginCommandsMeta();
  const perOwner = new Map();
  for (const m of cmdMeta) {
    perOwner.set(m.pluginId, (perOwner.get(m.pluginId) ?? 0) + 1);
  }
  // Guard: only draw the dispatcher edges when the discord plugin is actually
  // loaded — a command edge into a node the graph doesn't have would spawn a
  // phantom core node with no details panel behind it.
  if (nodes.has('discord')) {
    for (const [owner, n] of perOwner) {
      if (owner === 'discord') continue;
      raw.push({ from: owner, to: 'discord', label: `${n} slash command${n === 1 ? '' : 's'}`, flow: 'commands' });
    }
  }

  // 5) Discord façade mirror (issue #36): the pipeline's final messages are
  //    mirrored into the Discord feed.
  if (nodes.has('discord')) {
    raw.push({ from: 'pipeline', to: 'discord', label: 'chat mirror', flow: 'mirror' });
  }

  // 6) Declared runtime dependencies (connection-mapping follow-up): each
  //    plugin lists the context modules it consumes via `contextDeps` — the
  //    wiring the five registries above can't see (sub-counter fetching
  //    counts from twitch/youtube was invisible, so disabling discord
  //    "mysteriously" killed its data). `optional: true` marks deps the
  //    plugin degrades gracefully without (sub-counter only needs discord
  //    for channel RENAMES); the dashboard renders those dashed.
  for (const p of list) {
    for (const dep of p.contextDeps ?? []) {
      // Draw data edges only to real plugin nodes or the known core hubs —
      // an unknown id is a declaration typo, not a node to invent.
      if (!nodes.has(dep.id) && !['twitch', 'youtube', 'streamInfo'].includes(dep.id)) continue;
      raw.push({
        from: p.id, to: dep.id,
        label: dep.label ?? 'data',
        flow: 'data',
        optional: dep.optional === true,
      });
    }
  }

  // Bundle per unordered pair (directed pairs kept distinct: chat→x ≠ x→chat).
  const edges = _bundle(raw);

  // Per-plugin degree (relationship count) + labelled relation list.
  const degree = new Map(list.map(p => [p.id, 0]));
  const rels   = new Map(list.map(p => [p.id, []]));
  const bump = (id, label, n = 1) => {
    if (!degree.has(id)) return;
    degree.set(id, degree.get(id) + n);
    const arr = rels.get(id);
    const found = arr.find(r => r.label === label);
    if (found) found.count += n; else arr.push({ label, count: n });
  };
  for (const e of edges) {
    bump(e.from, `→ ${e.to}`, e.count);
    if (e.to !== e.from) bump(e.to, `← ${e.from}`, e.count);
  }

  const pluginsOut = list.map(p => ({
    ...p,
    degree:     degree.get(p.id) ?? 0,
    relations:  rels.get(p.id) ?? [],
    // Follow-up: how many tunable config knobs this plugin registered —
    // the dashboard colors nodes red (has knobs) vs orange (none).
    knobCount:  (pluginCfg.list()[p.id] ?? []).length,
  }));

  // Per-plugin slash commands for the details panel (name + description).
  const commands = {};
  for (const m of cmdMeta) {
    (commands[m.pluginId] ??= []).push({ name: m.name, description: m.description ?? '' });
  }

  return {
    plugins: pluginsOut,
    edges,
    knobs:  pluginCfg.list(),
    commands,
    updatedAt: Date.now(),
  };
}

/**
 * Merge raw relations into bundled edges per ordered (from,to) pair.
 * Each bundle: { from, to, count, flow, kinds: [{ label, count, flow }] } —
 * count is the total number of ways these two nodes relate, and flow is the
 * dominant data-flow category (highest-count kind) for coloring/animation.
 */
function _bundle(raw) {
  const map = new Map();
  for (const r of raw) {
    const k = `${r.from}\u0000${r.to}`;
    if (!map.has(k)) map.set(k, { from: r.from, to: r.to, count: 0, kinds: [], optional: true });
    const b = map.get(k);
    b.count++;
    // An edge is a HARD dependency unless every relation in it is optional
    // (a data dep marked optional:false → dashed=false below).
    if (r.optional !== true) b.optional = false;
    const kind = b.kinds.find(kn => kn.label === r.label);
    if (kind) kind.count++;
    else b.kinds.push({ label: r.label, count: 1, flow: r.flow ?? 'pipeline', optional: r.optional === true });
  }
  for (const b of map.values()) {
    b.flow = b.kinds.reduce((best, k) => (k.count > best.count ? k : best), b.kinds[0]).flow;
  }
  return [...map.values()];
}

/** Which plugin ids currently hold queue listeners — from listHandlers()
 *  owner tags (plugins pass their id when registering; core = null). */
function _queueListenerOwners() {
  const owners = new Set();
  let reg;
  try { reg = queue.listHandlers(); } catch { return owners; }
  for (const kind of ['redeem', 'donation', 'message']) {
    for (const h of reg[kind] ?? []) {
      if (h.owner) owners.add(h.owner);
    }
  }
  return owners;
}

/** Does the plugin module export onPointsReady? (module-level check) */
function _hasPointsReady(id) {
  try {
    const mod = require(require('path').join(__dirname, '..', id));
    return typeof mod.onPointsReady === 'function';
  } catch { return false; }
}

// ── SSE push + actions ──────────────────────────────────────────────────────

function _push() {
  try {
    broadcast({ type: 'plugin-map', data: _buildGraph() });
  } catch (err) {
    log.error('[plugin-map] broadcast failed:', err.message);
  }
}

function init() {
  // One-click toggle (issue #39). Body: { pluginId, enabled }.
  registerAction('set-plugin-enabled', async (body) => {
    const { pluginId, enabled } = body ?? {};
    if (!pluginId) return { ok: false, error: 'Missing pluginId' };
    const result = plugins.setPluginEnabled(pluginId, enabled);
    if (!result) return { ok: false, error: `Unknown plugin id: ${pluginId}` };
    _push();
    return { ok: true, ...result };
  });

  // Config-knob editor (fullscreen follow-up). Body: { pluginId, key, value }.
  registerAction('set-plugin-config', async (body) => {
    const { pluginId, key } = body ?? {};
    if (!pluginId || !key) return { ok: false, error: 'Missing pluginId/key' };
    const result = pluginCfg.set(pluginId, key, body.value);
    _push(); // knob value in graph data + any live describe() text
    return result;
  });

  _push();
  log.info('[plugin-map] Loaded — fullscreen map data streaming over SSE; header button opens it.');
}

module.exports = {
  id: 'plugin-map',
  init,
  _buildGraph,
  _push,
};
