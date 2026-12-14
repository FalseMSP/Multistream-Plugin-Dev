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
 *     edges:   [{ from, to, count, kinds: [{ label, count }] }],
 *     knobs:   plugin-config.list() — every editable knob + current value
 *     updatedAt
 *   }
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
  raw.push({ from: 'chat', to: 'pipeline', label: 'every message' });
  let prev = 'pipeline';
  for (const p of pipeline) {
    raw.push({ from: prev, to: p.id, label: 'message hop' });
    prev = p.id;
  }

  // 2) Queue listeners (redeems / donations / messages) — real registrations
  //    pulled from queue.listHandlers() owner tags.
  for (const owner of _queueListenerOwners()) {
    if (owner === 'plugin-map') continue; // don't self-loop the registry peek
    if (nodes.has(owner)) {
      raw.push({ from: 'queue', to: owner, label: 'redeem/donation events' });
    }
  }

  // 3) Points bridge: yt-points hands its points snapshot to every plugin
  //    that exports onPointsReady.
  if (nodes.has('0yt-points')) {
    for (const p of list) {
      if (p.id !== '0yt-points' && p.hasInit && _hasPointsReady(p.id)) {
        raw.push({ from: '0yt-points', to: p.id, label: 'points snapshot' });
      }
    }
  }

  // 4) Slash commands: each command-owning plugin feeds the dispatcher.
  const cmdMeta = plugins.getPluginCommandsMeta();
  const perOwner = new Map();
  for (const m of cmdMeta) {
    perOwner.set(m.pluginId, (perOwner.get(m.pluginId) ?? 0) + 1);
  }
  for (const [owner, n] of perOwner) {
    if (owner === 'discord') continue;
    raw.push({ from: owner, to: 'discord', label: `${n} slash command${n === 1 ? '' : 's'}` });
  }

  // 5) Discord façade mirror (issue #36): the pipeline's final messages are
  //    mirrored into the Discord feed.
  if (nodes.has('discord')) {
    raw.push({ from: 'pipeline', to: 'discord', label: 'chat mirror' });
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
 * Each bundle: { from, to, count, kinds: [{ label, count }] } — count is the
 * total number of ways these two nodes relate (the "how many things" number).
 */
function _bundle(raw) {
  const map = new Map();
  for (const r of raw) {
    const k = `${r.from}\u0000${r.to}`;
    if (!map.has(k)) map.set(k, { from: r.from, to: r.to, count: 0, kinds: [] });
    const b = map.get(k);
    b.count++;
    const kind = b.kinds.find(kn => kn.label === r.label);
    if (kind) kind.count++;
    else b.kinds.push({ label: r.label, count: 1 });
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
