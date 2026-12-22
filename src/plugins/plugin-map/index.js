'use strict';

/**
 * Plugin: plugin-map (issue #39)
 *
 * Fullscreen D3 relationship graph of the plugin ecosystem, streamed to the
 * dashboard over SSE ('plugin-map' events). Nodes are plugins (size =
 * relationship count, red = has config knobs, orange = none, hollow = core
 * hub, transparent = disabled); edges bundle every relation between a pair
 * into one counted line colored by flow category (pipeline / queue / points /
 * commands / mirror / data), dashed when purely optional. Derived from the
 * live registries, so toggles and knob saves rebroadcast immediately.
 *
 * Graph payload: { plugins, edges, knobs, commands, stats, updatedAt } —
 * `stats` carries the at-a-glance summary (enabled/total, pipeline length,
 * relations total, per-flow counts) the header renders.
 */

const log        = require('../../logger');
const { broadcast } = require('../../dashboard/sse');
const actions   = require('../../dashboard/actions');
const { registerAction } = actions;
const plugins    = require('../index');
const queue      = require('../../queue');
const overlay    = require('../../overlay-server');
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

  // Chat pipeline spine: every message walks the processMessage chain in
  // load order (chat → pipeline → p1 → p2 → …).
  const pipeline = list.filter(p => p.hasProcessMessage);
  raw.push({ from: 'chat', to: 'pipeline', label: 'every message', flow: 'pipeline' });
  let prev = 'pipeline';
  for (const p of pipeline) {
    raw.push({ from: prev, to: p.id, label: 'message hop', flow: 'pipeline' });
    prev = p.id;
  }

  // Queue listeners — real registrations pulled from listHandlers() owner tags.
  for (const owner of _queueListenerOwners()) {
    if (owner === 'plugin-map') continue; // don't self-loop the registry peek
    if (nodes.has(owner)) {
      raw.push({ from: 'queue', to: owner, label: 'redeem/donation events', flow: 'queue' });
    }
  }

  // Points bridge: yt-points (module id, not the 0yt-points folder name) hands
  // itself to every plugin exporting onPointsReady during init.
  if (nodes.has('yt-points')) {
    for (const p of list) {
      if (p.id !== 'yt-points' && p.hasInit && _hasPointsReady(p.id)) {
        raw.push({ from: 'yt-points', to: p.id, label: 'points bridge', flow: 'points' });
      }
    }
  }

  // Slash-command ownership → the dispatcher. Only drawn when the discord
  // plugin is loaded — an edge into a missing node would spawn a phantom
  // core node with no details panel behind it.
  const cmdMeta = plugins.getPluginCommandsMeta();
  const perOwner = new Map();
  for (const m of cmdMeta) {
    perOwner.set(m.pluginId, (perOwner.get(m.pluginId) ?? 0) + 1);
  }
  if (nodes.has('discord')) {
    for (const [owner, n] of perOwner) {
      if (owner === 'discord') continue;
      raw.push({ from: owner, to: 'discord', label: `${n} slash command${n === 1 ? '' : 's'}`, flow: 'commands' });
    }
  }

  // The pipeline's final messages are mirrored into the Discord feed.
  if (nodes.has('discord')) {
    raw.push({ from: 'pipeline', to: 'discord', label: 'chat mirror', flow: 'mirror' });
  }

  // Declared runtime deps (contextDeps) — wiring the registries above can't
  // see. `optional: true` → the plugin degrades gracefully without it
  // (rendered dashed); an unknown id is a declaration typo, not a node.
  for (const p of list) {
    for (const dep of p.contextDeps ?? []) {
      if (!nodes.has(dep.id) && !['twitch', 'youtube', 'streamInfo'].includes(dep.id)) continue;
      raw.push({
        from: p.id, to: dep.id,
        label: dep.label ?? 'data',
        flow: 'data',
        optional: dep.optional === true,
      });
    }
  }

  // OBS surfaces: every overlay page + mosaic section feeds the overlay
  // server (owner tags from registerOverlayPage's source / registerSection's
  // source). Only owners that are real plugins draw edges — core
  // registrants (dashboard itself) don't spawn phantom nodes.
  const overlaySurfaces = [];
  try { overlaySurfaces.push(...overlay.listOverlayPages()); } catch { /* overlay server absent */ }
  try { overlaySurfaces.push(...overlay.listSections()); } catch { /* overlay server absent */ }
  const overlayOwners = new Map();
  for (const s of overlaySurfaces) {
    const owner = s.source ?? s.id;
    if (!nodes.has(owner)) continue;
    const kind = s.route !== undefined ? 'OBS page' : 'overlay section';
    const n = overlayOwners.get(owner) ?? { pages: 0, sections: 0 };
    if (kind === 'OBS page') n.pages++; else n.sections++;
    overlayOwners.set(owner, n);
  }
  for (const [owner, n] of overlayOwners) {
    const parts = [];
    if (n.pages) parts.push(`${n.pages} OBS page${n.pages === 1 ? '' : 's'}`);
    if (n.sections) parts.push(`${n.sections} overlay section${n.sections === 1 ? '' : 's'}`);
    raw.push({ from: owner, to: 'overlay', label: parts.join(' + '), flow: 'overlay' });
  }

  // Dashboard actions: widget buttons POST /dashboard/action — the owner tag
  // comes from registerAction(name, handler, owner). Same phantom-node rule.
  let actionList = [];
  try { actionList = actions.listActions(); } catch { /* actions registry absent */ }
  const actionOwners = new Map();
  for (const a of actionList) {
    if (!a.owner || !nodes.has(a.owner)) continue;
    actionOwners.set(a.owner, (actionOwners.get(a.owner) ?? 0) + 1);
  }
  for (const [owner, n] of actionOwners) {
    raw.push({ from: 'dashboard', to: owner, label: `${n} action${n === 1 ? '' : 's'}`, flow: 'actions' });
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

  // Hub surface inventories for the details panel: clicking the overlay or
  // dashboard hub lists every OBS page/section or widget action it serves.
  const surfaces = {
    overlay: overlaySurfaces.map(s => ({
      id: s.route ?? s.id,
      title: s.title ?? s.id,
      owner: s.source ?? s.id,
      kind: s.route !== undefined ? 'page' : 'section',
    })),
    dashboard: actionList
      .filter(a => a.owner)
      .map(a => ({ id: a.name, title: a.name, owner: a.owner, kind: 'action' })),
  };

  return {
    plugins: pluginsOut,
    edges,
    knobs:  pluginCfg.list(),
    commands,
    surfaces,
    // Gradient colors (user-colors): the grantable catalog + the live grant
    // list for the user-colors details panel. Degrades to empty when
    // user-colors isn't loaded (early boot / plugin disabled).
    gradients:     _tryRequireUserColors()?.getGradients() ?? [],
    grantedColors: _tryRequireUserColors()?.listGrantedColors() ?? [],
    stats: {
      enabled:   list.filter(p => p.enabled).length,
      total:     list.length,
      pipeline:  pipeline.length,
      inPipeline: pipeline.filter(p => p.enabled).length,
      relations: edges.reduce((s, e) => s + e.count, 0),
      flows:     Object.fromEntries([...edges.reduce((m, e) =>
        m.set(e.flow, (m.get(e.flow) ?? 0) + e.count), new Map())]),
      disabledList: list.filter(p => !p.enabled).map(p => p.id),
    },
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
  }, 'plugin-map');

  // Config-knob editor (fullscreen follow-up). Body: { pluginId, key, value }.
  registerAction('set-plugin-config', async (body) => {
    const { pluginId, key } = body ?? {};
    if (!pluginId || !key) return { ok: false, error: 'Missing pluginId/key' };
    const result = pluginCfg.set(pluginId, key, body.value);
    _push(); // knob value in graph data + any live describe() text
    return result;
  }, 'plugin-map');

  // Granted color management (issue #60/#60b): the streamer grants with
  // /grantcolor (Discord + the "/" command panel) — the actions below stay
  // as the programmatic path and power the map panel's per-grant ✕ buttons.
  registerAction('grant-gradient', async (body) => {
    const { username, gradient } = body ?? {};
    if (!username || !gradient) return { ok: false, error: 'Missing username/gradient' };
    const userColors = _tryRequireUserColors();
    if (!userColors) return { ok: false, error: 'user-colors plugin unavailable' };
    const ok = userColors.setGrantedColor(username, gradient);
    if (!ok) return { ok: false, error: `Unknown gradient: ${gradient}` };
    _push(); // refresh the panel's granted list over SSE
    return { ok: true, username: String(username).toLowerCase(), gradient };
  }, 'plugin-map');

  // Solid hex color grants: setGrantedColor accepts gradient names as well,
  // so one action covers both gift flavours; the grant lands in the
  // viewer's own !color listing. Body: { username, color } / { username }.
  registerAction('grant-color', async (body) => {
    const { username, color } = body ?? {};
    if (!username || !color) return { ok: false, error: 'Missing username/color' };
    const userColors = _tryRequireUserColors();
    if (!userColors) return { ok: false, error: 'user-colors plugin unavailable' };
    const ok = userColors.setGrantedColor(username, color);
    if (!ok) return { ok: false, error: `Unknown color: ${color} — use a gradient name or #hex` };
    _push();
    return { ok: true, username: String(username).toLowerCase(), color };
  }, 'plugin-map');

  // Revoke: { username, color } surgically removes ONE grant (the panel's
  // per-row ✕ sends the row's stored value); { username } alone revokes all
  // of that viewer's grants. Viewers can hold unlimited grants (#60b).
  registerAction('revoke-gradient', async (body) => {
    const { username, color } = body ?? {};
    if (!username) return { ok: false, error: 'Missing username' };
    const userColors = _tryRequireUserColors();
    if (!userColors) return { ok: false, error: 'user-colors plugin unavailable' };
    const ok = userColors.clearGrantedColor(username, color ?? undefined);
    if (!ok) return { ok: false, error: `${username} holds no matching granted color` };
    _push();
    return { ok: true, username: String(username).toLowerCase(), color: color ?? null };
  }, 'plugin-map');

  _push();
  log.info('[plugin-map] Loaded — fullscreen map data streaming over SSE; header button opens it.');
}

/** user-colors via require cache (it may not be loaded in early boot). */
function _tryRequireUserColors() {
  try {
    const mod = require('../user-colors');
    return typeof mod.setGrantedColor === 'function' ? mod : null;
  } catch { return null; }
}

module.exports = {
  id: 'plugin-map',
  init,
  _buildGraph,
  _push,
};
