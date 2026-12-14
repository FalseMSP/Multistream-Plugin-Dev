'use strict';

/**
 * Plugin: plugin-map (issue #39)
 * ─────────────────────────────────────────────────────────────────────────────
 * A dashboard widget that showcases all active plugins and how they interact:
 * a graphical pipeline of what module touches what, dynamic as plugins get
 * turned off/on, with one-click enable/disable right inside the menu (per
 * the issue's follow-up comment).
 *
 * Data model (pushed over SSE on every change):
 *   {
 *     plugins: [{ id, enabled, commands, hasProcessMessage, hasInteraction,
 *                 hasInit }],
 *     edges:   [{ from, to, label }],
 *     updatedAt
 *   }
 *
 * The graph is built from REAL wiring, not a hand-drawn diagram:
 *   • queue.onMessage/onRedeem/onDonation listeners → which plugin ids
 *     subscribed (extracted from queue's listener registries)
 *   • plugins with processMessage → 'chat pipeline' nodes in load order
 *   • the discord plugin ↔ the core façade
 *   • yt-points → every plugin with onPointsReady (the points bridge)
 * Edges derived this way automatically appear/disappear as plugins are
 * disabled — disabled plugins stop registering handlers at dispatch time,
 * and the graph re-reads the live registry on every toggle.
 *
 * Toggling persists via src/plugins/index.js setPluginEnabled() (writes
 * plugins.json) and pushes a fresh graph immediately.
 */

const fs    = require('fs');
const path  = require('path');
const log   = require('../../logger');
const dashboard = require('../../dashboard');
const { registerWidget, updateWidget } = require('../../dashboard/widget-registry');
const { registerAction } = require('../../dashboard/actions');
const plugins   = require('../index');
const queue     = require('../../queue');

const WIDGET_ID = 'plugin-map';

// ── Graph construction ───────────────────────────────────────────────────────

/**
 * Describe every plugin node + the real interaction edges.
 */
function _buildGraph() {
  const list = plugins.listPlugins();
  const ids  = new Set(list.map(p => p.id));

  const nodes = list.map(p => ({
    id:    p.id,
    label: p.id,
    enabled:        p.enabled,
    commands:       p.commands,
    hasProcessMessage: p.hasProcessMessage,
    hasInteraction:    p.hasInteraction,
  }));

  const edges = [];

  // Core pipeline spine: chat enters the pipeline, each processMessage
  // plugin transforms/consumes it in order.
  const pipeline = list.filter(p => p.hasProcessMessage);
  edges.push({ from: 'chat', to: 'pipeline', label: 'every message' });
  let prev = 'pipeline';
  for (const p of pipeline) {
    edges.push({ from: prev, to: p.id, label: p.enabled ? '' : 'off' });
    prev = p.id;
  }

  // Queue listeners (redeems / donations) — real registrations.
  for (const listenerId of _queueListenerOwners()) {
    if (ids.has(listenerId)) {
      edges.push({ from: 'queue', to: listenerId, label: 'onRedeem/onDonation' });
    }
  }

  // Points bridge: yt-points hands itself to every onPointsReady plugin.
  if (ids.has('yt-points')) {
    for (const p of list) {
      if (p.id !== 'yt-points' && p.hasInit && _hasPointsReady(p.id)) {
        edges.push({ from: 'yt-points', to: p.id, label: 'points' });
      }
    }
  }

  // Discord façade ↔ discord plugin (issue #36 shape).
  if (ids.has('discord')) {
    edges.push({ from: 'discord', to: 'discord-feed', label: 'embeds' });
    edges.push({ from: 'pipeline', to: 'discord', label: 'mirror' });
  }

  // Slash commands: every command-owning plugin links to discord dispatch.
  for (const p of list) {
    if (p.commands > 0 && p.id !== 'discord') {
      edges.push({ from: p.id, to: 'slash', label: '/' + p.commands });
    }
  }
  if (edges.some(e => e.to === 'slash')) {
    edges.push({ from: 'slash', to: 'discord', label: 'dispatch' });
  }

  return { plugins: list, edges, updatedAt: Date.now() };
}

/** Which plugin ids currently hold queue.onRedeem/onDonation listeners —
 *  from queue.listHandlers() owner tags (plugins pass their id as the 2nd
 *  argument when registering; core callers have owner null). */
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
    const mod = require(path.join(__dirname, '..', id));
    return typeof mod.onPointsReady === 'function';
  } catch { return false; }
}

// ── Widget + action ─────────────────────────────────────────────────────────

function _push() {
  try {
    updateWidget(WIDGET_ID, _buildGraph());
  } catch (err) {
    log.error('[plugin-map] updateWidget failed:', err.message);
  }
}

function init() {
  registerWidget(WIDGET_ID, {
    title: 'Plugin Map',
    order: 5,
    render: _render.toString(),
  });

  // One-click toggle (issue #39 follow-up comment). Body: { pluginId, enabled }.
  registerAction('set-plugin-enabled', async (body) => {
    const { pluginId, enabled } = body ?? {};
    if (!pluginId) return { ok: false, error: 'Missing pluginId' };
    const result = plugins.setPluginEnabled(pluginId, enabled);
    if (!result) return { ok: false, error: `Unknown plugin id: ${pluginId}` };
    _push();
    return { ok: true, ...result };
  });

  _push();
  log.info('[plugin-map] Registered. Toggle plugins from the dashboard.');
}

// Client-side renderer (stringified into the dashboard page; the dashboard
// invokes it as render(data, el, esc, { card, badge }) on initial load and
// on every SSE 'widget' update for this id). Fully self-contained — no
// outer-scope references. Draws the pipeline graph with per-plugin toggles.
function _render(data, el, esc, { card, badge } = {}) {
  function draw() {
    if (!data) return;
    const plugins = data.plugins ?? [];
    const edges   = data.edges   ?? [];
    const nodes   = new Map(plugins.map(p => [p.id, p]));

    // Pipeline chain: follow pipeline→plugin edges in declared order.
    const chain = [];
    const seen  = new Set();
    let cur = 'pipeline';
    while (true) {
      const next = edges.filter(e => e.from === cur).map(e => e.to)
        .find(t => nodes.has(t) && !seen.has(t));
      if (!next) break;
      chain.push(next); seen.add(next); cur = next;
    }
    const pipelineIds = chain.filter(id => nodes.get(id).hasProcessMessage);
    const otherIds    = plugins.map(p => p.id).filter(id => !pipelineIds.includes(id));

    function pluginCard(p) {
      const badges = [];
      if (p.commands) badges.push('/' + p.commands);
      if (p.hasInteraction) badges.push('⌨️');
      const badgeHtml = badges.length
        ? ' <span style="opacity:.55;font-size:10px">' + esc(badges.join(' ')) + '</span>' : '';
      const toggle = p.enabled
        ? '<button class="pm-toggle" data-plugin="' + esc(p.id) + '" data-enabled="1" ' +
          'style="font-size:10px;padding:2px 8px;margin:2px 0;cursor:pointer;border:1px solid var(--border,#2a2b30);background:transparent;color:inherit;border-radius:4px">Disable</button>'
        : '<button class="pm-toggle" data-plugin="' + esc(p.id) + '" data-enabled="0" ' +
          'style="font-size:10px;padding:2px 8px;margin:2px 0;cursor:pointer;border:1px solid var(--border,#2a2b30);background:rgba(229,57,53,.12);color:#e53935;border-radius:4px">Enable</button>';
      return '<div style="padding:3px 0;' + (p.enabled ? '' : 'opacity:.45;') + '">' +
        esc(p.id) + badgeHtml + '<br>' + toggle + '</div>';
    }

    let html = '<div style="display:flex;gap:14px;font-size:12px;align-items:flex-start">';

    // Sources
    html += '<div style="display:flex;flex-direction:column;gap:8px;min-width:90px">' +
      '<div style="padding:6px;border:1px dashed var(--border,#2a2b30);border-radius:6px">💬 chat</div>' +
      '<div style="padding:6px;border:1px dashed var(--border,#2a2b30);border-radius:6px">🎁 queue</div></div>';

    html += '<div style="color:var(--muted,#5a5a6a)">→</div>';

    // Pipeline column (message-processing plugins, in wiring order)
    html += '<div style="display:flex;flex-direction:column;gap:4px;min-width:150px">';
    for (const id of pipelineIds) html += pluginCard(nodes.get(id));
    if (!pipelineIds.length) html += '<div style="opacity:.4">no message plugins</div>';
    html += '</div>';

    html += '<div style="color:var(--muted,#5a5a6a)">→</div>';

    // Sinks + non-pipeline plugins
    html += '<div style="display:flex;flex-direction:column;gap:4px;min-width:150px">';
    for (const id of otherIds) html += pluginCard(nodes.get(id));
    html += '<div style="padding:3px 0;opacity:.75">📺 Discord feed</div>' +
            '<div style="padding:3px 0;opacity:.75">⌨️ slash commands</div>';
    html += '</div></div>';

    el.innerHTML = html;
    if (badge) badge.textContent = plugins.filter(p => p.enabled).length + '/' + plugins.length + ' on';
    if (card) card.dataset.state = 'live';

    // One-click toggles → POST /dashboard/action; SSE re-invokes this render
    // with fresh data on success, so no manual DOM patching.
    el.querySelectorAll('.pm-toggle').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-plugin');
        const enabled = btn.getAttribute('data-enabled') === '1';
        btn.disabled = true;
        try {
          const resp = await fetch('/dashboard/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'set-plugin-enabled', pluginId: id, enabled: !enabled }),
          });
          const result = await resp.json();
          if (!result.ok) throw new Error(result.error || 'toggle failed');
        } catch (e) {
          btn.disabled = false;
          console.error('[plugin-map] toggle failed:', e.message);
        }
      });
    });
  }
  draw();
}

module.exports = {
  id: 'plugin-map',
  init,
  _buildGraph,
  _push,
};
