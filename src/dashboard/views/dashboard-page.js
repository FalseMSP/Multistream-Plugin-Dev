'use strict';

/**
 * Dashboard page HTML builder.
 * ────────────────────────────────────────────────────────────────────────────
 * Returns the full standalone HTML document for GET /dashboard — the entire
 * SPA, including:
 *   • ~350 lines of inline CSS
 *   • ~120 lines of server-rendered HTML shell
 *   • ~1000 lines of inlined browser JS (single IIFE)
 *
 * The browser JS is intentionally kept as a single inline script rather than
 * split into separate ES modules: doing so would require either a build
 * step or serving multiple static files, both of which add machinery for
 * negligible runtime gain. The server-side concerns (auth, routing, SSE,
 * widget registry) are all modularised under src/dashboard/.
 *
 * The function reads widget metadata from the widget registry and slash
 * command metadata from the discord module, then interpolates them into
 * the page as JSON for the browser to consume.
 */

const { getSortedWidgets, _widgetsMap } = require('../widget-registry');
const { collisionBrowserJs } = require('../collision');

/**
 * JSON-in-<script> hardening (surfaced by issue #33's onscreen-text widget):
 * a widget payload may legitimately contain the literal sequence "</script>"
 * (e.g. a chat mirror message quoting one). Raw JSON.stringify output embeds
 * it verbatim, and the HTML parser terminates the client script block at
 * that point — blanking the whole dashboard. Escape "<" as \u003c in the
 * JSON we interpolate so no embedded sequence can ever close the script.
 */
function _safeJsonLiteral(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function buildDashboardPage() {
  const sorted = getSortedWidgets()
    .sort((a, b) => a.order - b.order);

  const widgetMeta    = sorted.map(({ title, icon, render }, i) => {
    const id = [..._widgetsMap().keys()].find(k => _widgetsMap().get(k) === sorted[i]);
    return { id, title, icon, render };
  });
  const initialData   = Object.fromEntries(
    [..._widgetsMap().entries()].map(([id, w]) => [id, w.data])
  );

  // Gather all slash command metadata for the command panel
  const discord = require('../../discord');
  const allCommandsMeta = [
    ...(discord.coreCommandsMeta ?? []),
    ...(typeof discord.getPluginCommandsMeta === 'function' ? discord.getPluginCommandsMeta() : []),
  ];

  // Chat commands (issue #38): the !commands registry from commands-list —
  // the catalog shows them alongside slash commands so nothing requires
  // memorization anymore. Registry may be absent early in tests — degrade.
  let chatCommandsMeta = [];
  try {
    const registry = require('../../plugins/commands-list');
    chatCommandsMeta = (registry.getCommands?.() ?? []).map(c => ({
      trigger:  c.type === 'regex' ? '/' + c.pattern + '/' : '!' + c.trigger,
      response: c.response,
      type:     c.type,
      platform: c.platform,
    }));
  } catch { /* commands-list not loaded yet */ }

  // Issue #42 — every standalone OBS browser-source page declared via
  // overlay.registerOverlayPage(). Built at page-render time; the tab also
  // re-fetches nothing (pages are static metadata that changes on
  // plugin reload/restart, which reloads this page too).
  const overlayPagesMeta = require('../../overlay-server').listOverlayPages();

  // Granted gradient name colors (user-colors 'grad:<name>' sentinels, set
  // via the plugin map): bake the gradient table into the page so the chat
  // column can project them browser-side. Degrades to an empty table if
  // user-colors isn't loaded (early test boot).
  let gradientTable = {};
  try {
    gradientTable = Object.fromEntries(
      require('../../plugins/user-colors').getGradients().map(g => [g.name, g.stops])
    );
  } catch { /* user-colors not loaded yet */ }

  // Replacement fields (issue #44 follow-up): the full $field registry goes
  // into the page so the GLOBAL $-autocomplete (every text field) can offer
  // exactly what the server resolves. listFields() is read at page build —
  // plugins register their fields at module load, which happens before the
  // first GET /dashboard.
  const replacementFieldList = require('../../replacement-fields').listFields();

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stream Dashboard</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;900&family=JetBrains+Mono:wght@400;500;700&display=swap">
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --bg:        #0d0d0f;
    --surface:   #16171a;
    --surface2:  #1c1d21;
    --border:    #2a2b30;
    --accent:    #e53935;
    --accent-lo: rgba(229, 57, 53, 0.12);
    --text:      #e8e8ec;
    --muted:     #5a5a6a;
    --mono:      'JetBrains Mono', monospace;
  }
  html, body { height: 100%; background: var(--bg); font-family: 'Inter', system-ui, sans-serif; color: var(--text); -webkit-font-smoothing: antialiased; }
  /* ── Layout ── */
  .shell { display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
  /* ── Topbar ── */
  .topbar {
    display: flex; align-items: center; gap: 12px; padding: 0 20px; height: 52px;
    background: var(--surface); border-bottom: 1px solid var(--border); flex-shrink: 0;
  }
  .topbar-logo { display: flex; align-items: center; gap: 8px; font-weight: 900; font-size: 14px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text); }
  .topbar-logo svg { color: var(--accent); }
  /* Live status chip (topbar) — driven by the stream-info widget data */
  .live-chip {
    display: flex; align-items: center; gap: 7px;
    background: var(--surface2); border: 1px solid var(--border); color: var(--muted);
    font-family: var(--mono); font-size: 10px; font-weight: 700;
    padding: 3px 9px; border-radius: 3px; letter-spacing: 0.06em;
    text-transform: uppercase; transition: all 0.2s; flex-shrink: 0;
  }
  .live-chip .live-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); flex-shrink: 0; }
  .live-chip[data-state="live"] { background: var(--accent-lo); border-color: rgba(229,57,53,0.45); color: var(--accent); }
  .live-chip[data-state="live"] .live-dot { background: var(--accent); box-shadow: 0 0 0 3px rgba(229,57,53,0.2); animation: pulse 2s ease infinite; }
  .live-chip[data-state="frozen"] { color: #f59e0b; border-color: rgba(245,158,11,0.35); background: rgba(245,158,11,0.08); }
  .live-chip[data-state="frozen"] .live-dot { background: #f59e0b; }
  .live-viewers { font-weight: 700; }
  .topbar-stream { display: none; align-items: center; gap: 8px; min-width: 0; max-width: 38vw; overflow: hidden; }
  .topbar-stream-game { font-size: 11px; font-weight: 700; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex-shrink: 1; min-width: 0; }
  .topbar-stream-sep { color: var(--muted); flex-shrink: 0; }
  .topbar-stream-title { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; min-width: 0; }
  .topbar-uptime { font-family: var(--mono); font-size: 11px; color: var(--muted); flex-shrink: 0; white-space: nowrap; }
  /* Small topbar buttons (layout controls) */
  .topbar-tiny-btn {
    display: flex; align-items: center; gap: 6px;
    font-size: 12px; color: var(--muted); background: none;
    border: 1px solid var(--border); border-radius: 4px;
    padding: 5px 10px; cursor: pointer; font-family: inherit;
    transition: color 0.15s, border-color 0.15s, background 0.15s; flex-shrink: 0;
  }
  .topbar-tiny-btn:hover { color: var(--text); border-color: var(--muted); }
  .topbar-tiny-btn.active { color: var(--accent); border-color: rgba(229,57,53,0.35); background: var(--accent-lo); }
  .layout-controls { display: flex; gap: 6px; }
  .topbar-spacer { flex: 1; }
  .topbar-status { display: flex; align-items: center; gap: 6px; font-family: var(--mono); font-size: 11px; color: var(--muted); }
  .status-dot { width: 6px; height: 6px; border-radius: 50%; background: #22c55e; box-shadow: 0 0 0 2px rgba(34,197,94,0.25); animation: pulse 2s ease infinite; }
  .status-dot.offline { background: var(--muted); box-shadow: none; animation: none; }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.5} }
  .topbar-logout { font-size: 12px; color: var(--muted); text-decoration: none; padding: 5px 10px; border: 1px solid var(--border); border-radius: 4px; transition: color 0.15s, border-color 0.15s; }
  .topbar-logout:hover { color: var(--text); border-color: var(--muted); }
  .topbar-console-btn {
    display: flex; align-items: center; gap: 6px;
    font-size: 12px; color: var(--muted); background: none;
    border: 1px solid var(--border); border-radius: 4px;
    padding: 5px 10px; cursor: pointer; font-family: inherit;
    transition: color 0.15s, border-color 0.15s, background 0.15s;
  }
  .topbar-console-btn:hover { color: var(--text); border-color: var(--muted); }
  .topbar-console-btn.active { color: var(--accent); border-color: rgba(229,57,53,0.35); background: var(--accent-lo); }
  /* ── Layout shell ── */
  .dashboard-layout { flex: 1; display: flex; overflow: hidden; min-height: 0; }
  /* ── Left: widget grid ── */
  .grid { flex: 1; position: relative; overflow: auto; min-height: 0; }
  .grid-inner { position: relative; width: 100%; min-height: 100%; }
  /* ── Right: chat column ── */
  .chat-column {
    width: var(--chat-w, 380px);
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    border-left: 1px solid var(--border);
    background: var(--surface);
    overflow: hidden;
    position: relative;
    transition: width 0.15s ease;
  }
  .chat-column-header {
    display: flex; align-items: center; gap: 10px;
    padding: 11px 14px; border-bottom: 1px solid var(--border);
    background: var(--accent-lo); flex-shrink: 0;
  }
  .chat-column-title { font-size: 12px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--accent); }
  /* Chat column resize handle (left edge) */
  .chat-resize-handle {
    position: absolute; left: 0; top: 0; bottom: 0; width: 7px;
    cursor: col-resize; background: transparent; z-index: 20;
    transition: background 0.15s; touch-action: none;
  }
  .chat-resize-handle:hover, .chat-resize-handle.active { background: rgba(229,57,53,0.3); }
  /* Chat column collapse button + collapsed rail */
  .chat-collapse-btn {
    background: none; border: none; color: var(--muted); cursor: pointer;
    padding: 3px 4px; border-radius: 3px; font-size: 12px; line-height: 1;
    display: flex; align-items: center; flex-shrink: 0;
    transition: color 0.15s, background 0.15s, transform 0.2s;
  }
  .chat-collapse-btn:hover { color: var(--text); background: rgba(255,255,255,0.07); }
  .chat-column-icon { display: flex; align-items: center; flex-shrink: 0; }
  .chat-column.collapsed { width: 42px !important; min-width: 42px; }
  .chat-column.collapsed .chat-feed,
  .chat-column.collapsed .chat-column-tabs,
  .chat-column.collapsed .chat-column-icon { display: none; }
  .chat-column.collapsed .chat-column-header {
    flex-direction: column; align-items: center; justify-content: flex-start;
    padding: 12px 0; gap: 14px; border-bottom: none; flex: 1;
  }
  .chat-column.collapsed .chat-column-title {
    writing-mode: vertical-rl; text-orientation: mixed; letter-spacing: 0.3em;
  }
  .chat-column-tabs { display: flex; gap: 6px; margin-left: auto; }
  .chat-tab {
    font-size: 10px; font-family: var(--mono); font-weight: 700;
    padding: 3px 8px; border-radius: 3px; border: 1px solid var(--border);
    background: transparent; color: var(--muted); cursor: pointer; transition: all 0.15s;
  }
  .chat-tab.active { background: var(--accent-lo); border-color: rgba(229,57,53,0.35); color: var(--accent); }
  .chat-tab:hover:not(.active) { color: var(--text); border-color: var(--muted); }
  .chat-feed {
    flex: 1; overflow-y: auto; padding: 10px 12px;
    display: block;
    scroll-behavior: smooth;
  }
  .chat-feed .chat-msg { margin-bottom: 4px; }
  .chat-feed::-webkit-scrollbar { width: 4px; }
  .chat-feed::-webkit-scrollbar-track { background: transparent; }
  .chat-feed::-webkit-scrollbar-thumb { background: var(--border); border-radius: 2px; }
  .chat-msg { display: flex; align-items: flex-start; gap: 6px; font-size: 13px; line-height: 1.45; padding: 3px 0; border-bottom: 1px solid rgba(255,255,255,0.03); }
  .chat-msg:last-child { border-bottom: none; }
  /* Banned viewer (banned-users registry): history stays visible but is
     crossed out and grayed out — the OBS overlay removes them entirely.
     The !important on the badge overrides the per-tier inline colour. */
  .chat-msg--banned .chat-username,
  .chat-msg--banned .chat-text {
    color: #8a8a8a; text-decoration: line-through; text-decoration-thickness: 1px;
  }
  .chat-msg--banned .chat-level-badge {
    color: #8a8a8a !important; background: rgba(138,138,138,0.10) !important;
    border-color: rgba(138,138,138,0.35) !important;
  }
  .chat-msg--banned { opacity: 0.62; }
  /* "Who banned who" chip (banned-users registry bannedBy): shows the
     dashboard / repeat-ban plugin / the YouTube moderator's display name
     next to the struck-out row. Kept subtle — it's metadata, not content. */
  .chat-banmeta {
    font-size: 10.5px; color: #8a8a8a; background: rgba(138,138,138,0.12);
    border: 1px solid rgba(138,138,138,0.30); border-radius: 8px;
    padding: 1px 6px; margin-left: 4px; white-space: nowrap;
    flex: none;
  }
  /* Self-deleted message (issue #24): struck out like a banned row, with its own chip. */
  .chat-msg--deleted .chat-username,
  .chat-msg--deleted .chat-text {
    color: #8a8a8a; text-decoration: line-through; text-decoration-thickness: 1px;
  }
  .chat-msg--deleted .chat-level-badge {
    color: #8a8a8a !important; background: rgba(138,138,138,0.10) !important;
    border-color: rgba(138,138,138,0.35) !important;
  }
  .chat-msg--deleted { opacity: 0.62; }
  .chat-delmeta {
    font-size: 10.5px; color: #8a8a8a; background: rgba(138,138,138,0.12);
    border: 1px solid rgba(138,138,138,0.30); border-radius: 8px;
    padding: 1px 6px; margin-left: 4px; white-space: nowrap;
    flex: none;
  }
  /* First-chat-THIS-stream highlight (orange — issue #22). Dashboard-only:
     purple (first ever) takes precedence, this only fires for returning
     chatters on their first message of the current stream. */
  .chat-msg--first-stream {
    background: rgba(255, 122, 26, 0.10);
    border-radius: 4px;
    padding: 4px 6px;
    border-bottom: 1px solid rgba(255, 122, 26, 0.20);
    margin: 1px 0;
  }
  .chat-msg--first-stream .chat-text { color: #ffd9b3; }
  .chat-msg--first-stream .chat-sep  { color: #FF8C1A; }
  .chat-first-stream-badge {
    font-size: 9px; font-family: var(--mono); font-weight: 700;
    letter-spacing: 0.06em; text-transform: uppercase;
    color: #FF8C1A; background: rgba(255,140,26,0.16);
    border: 1px solid rgba(255,140,26,0.4);
    border-radius: 3px; padding: 1px 5px;
    flex-shrink: 0; align-self: center; white-space: nowrap;
  }
  /* First-time chatter highlight */
  .chat-msg--first-timer {
    background: rgba(145, 70, 255, 0.10);
    border-radius: 4px;
    padding: 4px 6px;
    border-bottom: 1px solid rgba(145, 70, 255, 0.18);
    margin: 1px 0;
  }
  .chat-msg--first-timer .chat-text { color: #d4b8ff; }
  .chat-msg--first-timer .chat-sep  { color: #9146FF; }
  .chat-first-timer-badge {
    font-size: 9px; font-family: var(--mono); font-weight: 700;
    letter-spacing: 0.06em; text-transform: uppercase;
    color: #9146FF; background: rgba(145,70,255,0.18);
    border: 1px solid rgba(145,70,255,0.4);
    border-radius: 3px; padding: 1px 5px;
    flex-shrink: 0; align-self: center; white-space: nowrap;
  }
  /* ── Membership / paid styling (issues #28 / #29 / #30) ────────────────── */

  /* Tier-2+ sub / channel member highlight (issue #28): red tint, same
     visual language as first-this-stream — deliberately WITHOUT a text
     badge (the supporter icon already conveys it). Dashboard-only: the
     OBS overlay keeps its rows untinted so the animated rainbow usernames
     (paid supers + T3 !color rainbow) stay saturated on stream. */
  .chat-msg--member-t2 {
    background: rgba(255, 70, 70, 0.08);
    border-radius: 4px;
    padding: 4px 6px;
    border-left: 2px solid rgba(255, 70, 70, 0.55);
    margin: 1px 0;
  }
  .chat-msg--member-t2 .chat-sep { color: #ff5555; }

  /* Paid messages (issue #29): super chat / super sticker / super thanks —
     animated rainbow gradient on the username, matching the OBS overlay. */
  .chat-username.paid-rainbow,
  .chat-msg--paid .chat-username.paid-rainbow {
    background: linear-gradient(90deg, #ff5f6d, #ffc371, #7ee8a2, #7ec8ff, #b084ff, #ff5f6d);
    background-size: 300% 100%;
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
    animation: paid-rainbow-slide 3s linear infinite;
  }
  @keyframes paid-rainbow-slide {
    from { background-position: 0% 0%; }
    to   { background-position: 300% 0%; }
  }
  /* Granted gradient name colors (user-colors 'grad:<name>' sentinels,
     streamer-gifted via the plugin map): per-gradient background arrives
     inline from __pmGradCss(); this class only sets transparent glyph fill
     (background-clip:text paints them) and the shared slide pace. */
  .chat-username.grad-name {
    color: transparent;
    -webkit-text-fill-color: transparent;
    animation: grad-color-slide 6s linear infinite;
  }
  @keyframes grad-color-slide {
    from { background-position: 0% 0%; }
    to   { background-position: 300% 0%; }
  }
  /* Subtle rainbow edge on the whole row too, so supers stand out even when
     the username is scrolled out of view. */
  .chat-msg--paid {
    border-left: 2px solid transparent;
    border-image: linear-gradient(90deg, #ff5f6d, #ffc371, #7ee8a2, #7ec8ff, #b084ff) 1;
  }
  /* Supporter badges (issue #30, Twitch iconography): Twitch-style inline-SVG
     sub star (tier-coloured), moderator sword and verified check. Rendered
     LEFT of the username, before the platform dot's sibling order — the
     same position Twitch chat itself uses. YouTube members keep the
     platform's own shield glyph. Founder gets Twitch's crown (founders
     read as T3). */
  .chat-member-badge, .chat-mod-badge, .chat-verified-badge {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    align-self: center;
    line-height: 1;
    width: 15px; height: 15px;
  }
  .chat-member-badge svg, .chat-mod-badge svg, .chat-verified-badge svg {
    width: 14px; height: 14px; display: block;
  }
  .chat-member-badge { color: #b9bbbe; }
  .chat-member-badge.tier-2 { color: #c0c0c0; }
  .chat-member-badge.tier-3 { color: #ffd166; }
  .chat-mod-badge { color: #00ff7f; }
  .chat-verified-badge { color: #7ec8ff; }
  /* Chat level badge — base shape + legacy gold fallback; the tier colour
     (leveling stamps msg.levelColor) overrides these inline per message */
  .chat-level-badge {
    font-size: 9px; font-family: var(--mono); font-weight: 700;
    letter-spacing: 0.04em;
    color: #ffd166; background: rgba(255,209,102,0.10);
    border: 1px solid rgba(255,209,102,0.35);
    border-radius: 3px; padding: 1px 5px;
    flex-shrink: 0; align-self: center; white-space: nowrap;
  }
  .chat-platform-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; margin-top: 5px; }
  .chat-platform-dot.youtube { background: #FF0000; }
  .chat-platform-dot.twitch  { background: #9146FF; }
  .chat-username {
    font-weight: 700; font-size: 12px; flex-shrink: 0;
    cursor: pointer; text-decoration: none;
    transition: opacity 0.15s;
    background: none; border: none; padding: 0;
    font-family: inherit; line-height: inherit;
  }
  .chat-username:hover { opacity: 0.7; text-decoration: underline; }
  .chat-sep { color: var(--muted); flex-shrink: 0; }
  .chat-text { color: var(--text); word-break: break-word; min-width: 0; flex: 1; }
  .chat-empty { color: var(--muted); font-size: 12px; font-family: var(--mono); padding: 20px 0; text-align: center; }
  /* ── Stream event rows (Events tab) ── */
  .stream-event-row {
    display: flex; align-items: flex-start; gap: 8px;
    padding: 5px 0; border-bottom: 1px solid var(--border);
    font-size: 12px; line-height: 1.45;
  }
  .stream-event-row:last-child { border-bottom: none; }
  .stream-event-icon { font-size: 14px; flex-shrink: 0; line-height: 1.4; }
  .stream-event-body { flex: 1; min-width: 0; }
  .stream-event-name {
    font-size: 12px; font-weight: 700;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 160px;
    display: inline-block;
  }
  .stream-event-label {
    font-size: 11px; color: var(--muted);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .stream-event-detail {
    font-size: 10px; color: var(--muted); margin-top: 1px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .stream-event-ts {
    font-family: var(--mono); font-size: 10px; color: var(--muted);
    flex-shrink: 0; align-self: center;
  }
  /* ── Moderation modal ── */
  .mod-overlay {
    display: none; position: fixed; inset: 0; z-index: 1000;
    background: rgba(0,0,0,0.6); align-items: center; justify-content: center;
  }
  .mod-overlay.open { display: flex; }
  .mod-modal {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 8px; padding: 24px; width: 320px; position: relative;
  }
  .mod-modal h3 { font-size: 14px; font-weight: 700; margin-bottom: 4px; }
  .mod-modal .mod-platform { font-size: 11px; font-family: var(--mono); color: var(--muted); margin-bottom: 18px; }
  .mod-actions { display: flex; flex-direction: column; gap: 8px; }
  .mod-btn {
    width: 100%; padding: 9px 14px; border-radius: 5px; border: 1px solid var(--border);
    font-size: 13px; font-weight: 600; cursor: pointer; text-align: left;
    background: var(--surface2); color: var(--text); transition: all 0.15s; font-family: inherit;
  }
  .mod-btn:hover { border-color: var(--muted); }
  .mod-btn.danger { color: #ff5252; border-color: rgba(255,82,82,0.3); }
  .mod-btn.danger:hover { background: rgba(255,82,82,0.1); border-color: #ff5252; }
  .mod-btn.cancel { color: var(--muted); }
  .mod-close { position: absolute; top: 12px; right: 14px; background: none; border: none; color: var(--muted); cursor: pointer; font-size: 18px; line-height: 1; }
  /* Viewer dossier panel (issue #49, redesigned): ALWAYS open inside the
     modal — no "View info" button, the detail loads the moment the modal
     opens. Top: 2×2 stat tiles (XP, streak, first/last seen). Then chips
     (chat color + badges), then compact label lines (prior names,
     punishments, Discord mirror history). Scrollable: the dossier is long;
     the modal itself stays fixed-height. */
  .mod-info {
    margin-bottom: 18px; border: 1px solid var(--border);
    border-radius: 5px; background: var(--surface2);
    max-height: 46vh; overflow-y: auto;
  }
  .mod-info-empty { padding: 10px; font-size: 11px; color: var(--muted); font-family: var(--mono); }
  .mod-info-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 1px; background: var(--border); }
  .mod-info-stat { background: var(--surface2); padding: 7px 10px 6px; min-width: 0; }
  .mod-info-stat b {
    display: block; font-size: 12px; font-weight: 700; font-family: var(--mono);
    color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .mod-info-stat span {
    display: block; font-size: 9px; font-weight: 700; text-transform: uppercase;
    letter-spacing: 0.06em; color: var(--muted); margin-top: 1px;
  }
  .mod-info-chips {
    padding: 8px 10px; display: flex; flex-wrap: wrap; gap: 4px;
    border-top: 1px solid var(--border);
  }
  .mod-info-lines { padding: 6px 10px 8px; border-top: 1px solid var(--border); }
  .mod-info-line { font-size: 11px; color: var(--text); padding: 2px 0; font-family: var(--mono); overflow-wrap: anywhere; }
  .mod-info-line b { font-weight: 700; color: var(--muted); margin-right: 4px; }
  .mod-info-dim { color: var(--muted); }
  .mod-info-chip {
    display: inline-flex; align-items: center; margin: 2px 4px 2px 0; padding: 1px 7px;
    border-radius: 999px; font-size: 10px; font-weight: 700; font-family: var(--mono);
    border: 1px solid var(--border); background: var(--surface);
  }
  /* XP admin row (leveling plugin — dispatches /xp-add /xp-set /xp-remove) */
  .mod-xp {
    margin-bottom: 18px; padding: 10px; border: 1px solid var(--border);
    border-radius: 5px; background: var(--surface2);
  }
  .mod-xp-info {
    font-size: 11px; font-family: var(--mono); color: #ffd166;
    margin-bottom: 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .mod-xp-controls { display: flex; gap: 6px; }
  .mod-xp-input {
    flex: 1; min-width: 0; padding: 7px 10px; border-radius: 5px; border: 1px solid var(--border);
    background: var(--surface); color: var(--text); font-size: 13px; font-family: var(--mono);
  }
  .mod-xp-btn {
    flex-shrink: 0; width: 34px; padding: 7px 0; border-radius: 5px; border: 1px solid var(--border);
    background: var(--surface); color: var(--text); font-size: 14px; font-weight: 700; cursor: pointer;
  }
  .mod-xp-btn:hover { border-color: var(--muted); }
  /* ── Widget card ── */
  .widget-card {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 8px; overflow: hidden; position: absolute;
    width: 320px; min-width: 200px; min-height: 80px;
  }
  .widget-card.snap-preview { outline: 2px dashed var(--accent); outline-offset: 2px; }
  .widget-resize-handle {
    position: absolute; bottom: 0; right: 0;
    width: 14px; height: 14px; cursor: se-resize;
    opacity: 0; transition: opacity 0.15s;
    z-index: 10;
  }
  .widget-resize-handle::after {
    content: '';
    position: absolute; bottom: 3px; right: 3px;
    width: 6px; height: 6px;
    border-right: 2px solid var(--muted);
    border-bottom: 2px solid var(--muted);
    border-radius: 0 0 2px 0;
  }
  .widget-card:hover .widget-resize-handle { opacity: 1; }
  .widget-card.is-resizing { user-select: none; }
  .widget-header { display: flex; align-items: center; gap: 10px; padding: 11px 14px; border-bottom: 1px solid var(--border); background: var(--accent-lo); }
  .widget-icon { width: 20px; height: 20px; flex-shrink: 0; color: var(--accent); }
  .widget-title { font-size: 12px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--accent); }
  .widget-badge { margin-left: auto; font-family: var(--mono); font-size: 10px; color: var(--muted); }
  .widget-body { padding: 12px 14px; font-size: 13px; line-height: 1.5; }
  /* ── Empty state ── */
  .empty { grid-column: 1/-1; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 60px 20px; color: var(--muted); gap: 12px; text-align: center; }
  .empty svg { opacity: 0.3; }
  .empty p { font-size: 14px; }
  /* ── Drag handle ── */
  .widget-card { cursor: default; user-select: none; }
  .widget-header { cursor: grab; }
  .widget-header:active { cursor: grabbing; }
  .widget-card.dragging { opacity: 0.85; box-shadow: 0 12px 40px rgba(0,0,0,0.6); z-index: 50; cursor: grabbing; }
  .widget-card.minimized .widget-body { display: none; }
  /* ── Auto-flow grid mode (topbar layout toggle) ── */
  .grid-inner.grid-mode {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
    gap: 16px;
    align-items: start;
    width: 100% !important;
    min-height: 100%;
  }
  .grid-inner.grid-mode .widget-card {
    position: static !important;
    width: auto !important;
    height: auto !important;
    left: auto !important;
    top: auto !important;
  }
  .grid-inner.grid-mode .widget-resize-handle { display: none !important; }
  .grid-inner.grid-mode .widget-body {
    height: auto !important;
    max-height: 60vh;
    overflow: auto !important;
  }
  .widget-minimize {
    margin-left: 6px; background: none; border: none; color: var(--muted);
    cursor: pointer; padding: 2px 5px; border-radius: 3px; font-size: 14px;
    line-height: 1; transition: color 0.15s, background 0.15s; display: flex; align-items: center;
  }
  .widget-minimize:hover { color: var(--text); background: rgba(255,255,255,0.07); }
  /* ── Widgets menu in topbar ── */
  .widgets-menu-wrap { position: relative; }
  .widgets-menu-btn {
    display: flex; align-items: center; gap: 6px;
    font-size: 12px; color: var(--muted); background: none;
    border: 1px solid var(--border); border-radius: 4px;
    padding: 5px 10px; cursor: pointer; font-family: inherit;
    transition: color 0.15s, border-color 0.15s;
  }
  .widgets-menu-btn:hover { color: var(--text); border-color: var(--muted); }
  .widgets-menu-btn .wm-count {
    background: var(--accent); color: #fff; font-size: 9px; font-weight: 700;
    padding: 1px 5px; border-radius: 3px; font-family: var(--mono);
    display: none;
  }
  .widgets-menu-btn .wm-count.has-items { display: inline-block; }
  .widgets-dropdown {
    display: none; position: absolute; top: calc(100% + 6px); right: 0;
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 6px; min-width: 220px; z-index: 200;
    box-shadow: 0 8px 32px rgba(0,0,0,0.5); overflow: hidden;
  }
  .widgets-dropdown.open { display: block; }
  .widgets-dropdown-header {
    padding: 8px 14px; font-size: 10px; font-weight: 700;
    letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted);
    border-bottom: 1px solid var(--border);
  }
  .widgets-dropdown-empty {
    padding: 14px; font-size: 12px; color: var(--muted); text-align: center; font-family: var(--mono);
  }
  .widgets-dropdown-item {
    display: flex; align-items: center; gap: 10px; padding: 9px 14px;
    border-bottom: 1px solid rgba(255,255,255,0.04); cursor: pointer;
    transition: background 0.12s;
  }
  .widgets-dropdown-item:last-child { border-bottom: none; }
  .widgets-dropdown-item:hover { background: var(--surface2); }
  .widgets-dropdown-item-icon { width: 16px; height: 16px; color: var(--accent); flex-shrink: 0; }
  .widgets-dropdown-item-title { font-size: 12px; font-weight: 600; flex: 1; }
  .widgets-dropdown-item-restore {
    font-size: 10px; font-family: var(--mono); color: var(--accent);
    background: var(--accent-lo); border: 1px solid rgba(229,57,53,0.3);
    border-radius: 3px; padding: 2px 7px; cursor: pointer; transition: all 0.15s; white-space: nowrap;
  }
  .widgets-dropdown-item-restore:hover { background: rgba(229,57,53,0.2); }
  /* ── Log console ── */
  .log-console {
    height: 180px; flex-shrink: 0;
    border-top: 1px solid var(--border);
    display: flex; flex-direction: column;
    background: #0a0a0c;
    transition: height 0.2s ease;
  }
  .log-console.hidden { height: 0 !important; overflow: hidden; border-top: none; }
  .log-console-header {
    display: flex; align-items: center; gap: 8px;
    padding: 6px 14px; border-bottom: 1px solid var(--border);
    background: var(--surface); flex-shrink: 0;
  }
  .log-console-title { font-size: 11px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); }
  .log-console-clear { margin-left: auto; font-size: 10px; font-family: var(--mono); color: var(--muted); background: none; border: 1px solid var(--border); border-radius: 3px; padding: 2px 7px; cursor: pointer; transition: all 0.15s; }
  .log-console-clear:hover { color: var(--text); border-color: var(--muted); }
  .log-console-resize { height: 4px; background: var(--border); cursor: ns-resize; flex-shrink: 0; transition: background 0.15s; }
  .log-console-resize:hover { background: var(--accent); }
  .log-feed { flex: 1; overflow-y: auto; padding: 6px 12px; font-family: var(--mono); font-size: 11px; line-height: 1.6; }
  .log-feed::-webkit-scrollbar { width: 3px; }
  .log-feed::-webkit-scrollbar-thumb { background: var(--border); }
  .log-entry { display: flex; gap: 8px; white-space: pre-wrap; word-break: break-all; }
  .log-entry .log-ts { color: #3a3a4a; flex-shrink: 0; }
  .log-entry.info  .log-msg { color: #a0a0b0; }
  .log-entry.warn  .log-msg { color: #f59e0b; }
  .log-entry.error .log-msg { color: #f87171; }
  .log-entry.info  .log-lvl { color: #4a4a6a; }
  .log-entry.warn  .log-lvl { color: #f59e0b; }
  .log-entry.error .log-lvl { color: #f87171; }
  /* ── Reconnect bar ── */
  .reconnect-bar { display: none; padding: 8px 20px; background: rgba(229,57,53,0.1); border-top: 1px solid rgba(229,57,53,0.25); font-family: var(--mono); font-size: 11px; color: var(--accent); animation: blink 1s step-start infinite; }
  @keyframes blink { 50%{opacity:0} }
  /* ── Slash command panel ── */
  .cmd-panel {
    border-top: 1px solid var(--border);
    background: var(--surface);
    flex-shrink: 0;
  }
  .cmd-panel-resize { height: 4px; background: var(--border); cursor: ns-resize; flex-shrink: 0; transition: background 0.15s; }
  .cmd-panel-resize:hover { background: var(--accent); }
  .cmd-panel-header {
    display: flex; align-items: center; gap: 8px;
    padding: 6px 14px; border-bottom: 1px solid var(--border);
    background: var(--surface); flex-shrink: 0; cursor: pointer;
    user-select: none;
  }
  .cmd-panel-title { font-size: 11px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); }
  .cmd-panel-toggle { margin-left: auto; font-size: 11px; color: var(--muted); font-family: var(--mono); }
  .cmd-panel-body { padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
  .cmd-panel-body.hidden { display: none; }
  .cmd-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: flex-end; }
  .cmd-field { display: flex; flex-direction: column; gap: 4px; }
  .cmd-field label { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
  .cmd-select, .cmd-input {
    background: var(--bg); border: 1px solid var(--border); border-radius: 4px;
    color: var(--text); font-size: 13px; font-family: inherit; padding: 6px 10px;
    outline: none; transition: border-color 0.15s;
  }
  .cmd-select:focus, .cmd-input:focus { border-color: var(--accent); }
  .cmd-select { cursor: pointer; }
  .cmd-input { width: 180px; }
  .cmd-input.wide { width: 240px; }
  .cmd-submit {
    padding: 7px 16px; background: var(--accent); color: #fff;
    border: none; border-radius: 4px; font-size: 12px; font-weight: 700;
    cursor: pointer; letter-spacing: 0.04em; font-family: inherit;
    transition: opacity 0.15s; white-space: nowrap; align-self: flex-end;
  }
  .cmd-submit:hover { opacity: 0.85; }
  .cmd-submit:disabled { opacity: 0.4; cursor: not-allowed; }
  .cmd-result-bar {
    font-family: var(--mono); font-size: 11px; line-height: 1.55;
    padding: 6px 10px; border-radius: 4px; border: 1px solid var(--border);
    background: var(--bg); color: var(--muted); white-space: pre-wrap;
    display: none;
  }
  .cmd-result-bar.visible { display: block; }
  .cmd-result-bar.ok    { color: #4ade80; border-color: rgba(74,222,128,0.3); }
  .cmd-result-bar.warn  { color: #f59e0b; border-color: rgba(245,158,11,0.3); }
  .cmd-result-bar.error { color: #f87171; border-color: rgba(248,113,113,0.3); }
  /* ── Command autocomplete ── */
  .cmd-autocomplete {
    position: fixed; z-index: 9999;
    background: var(--surface2); border: 1px solid var(--border);
    border-radius: 4px; display: none; max-height: 260px; overflow-y: auto;
    box-shadow: 0 -8px 32px rgba(0,0,0,0.55);
    min-width: 320px;
  }
  .cmd-autocomplete.open { display: block; }
  .cmd-ac-item {
    padding: 6px 10px; cursor: pointer; font-size: 12px; font-family: var(--mono);
    display: flex; align-items: baseline; gap: 8px;
    border-bottom: 1px solid var(--border);
  }
  .cmd-ac-item:last-child { border-bottom: none; }
  .cmd-ac-item:hover, .cmd-ac-item.active { background: var(--accent-lo); color: var(--text); }
  .cmd-ac-name  { color: var(--accent); font-weight: 700; white-space: nowrap; }
  .cmd-ac-desc  { color: var(--muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* ── Global $field autocomplete (issue #44 follow-up) — works in EVERY
     text field on the page. One fixed-position popup, driven by document-
     level listeners, so dynamically-rendered widget inputs are covered too. */
  .rf-ac {
    position: fixed; z-index: 10800;
    background: var(--surface2); border: 1px solid var(--accent);
    border-radius: 4px; display: none; max-height: 240px; overflow-y: auto;
    box-shadow: 0 6px 28px rgba(0,0,0,0.5); min-width: 280px;
    font-family: var(--mono);
  }
  .rf-ac.open { display: block; }
  .rf-ac-item {
    padding: 5px 10px; cursor: pointer; font-size: 11px;
    display: flex; align-items: baseline; gap: 8px;
    border-bottom: 1px solid var(--border); color: var(--text);
  }
  .rf-ac-item:last-child { border-bottom: none; }
  .rf-ac-item:hover, .rf-ac-item.active { background: var(--accent); color: #fff; }
  .rf-ac-item .rf-ac-name { color: var(--accent); font-weight: 700; white-space: nowrap; }
  .rf-ac-item:hover .rf-ac-name, .rf-ac-item.active .rf-ac-name { color: #fff; }
  .rf-ac-item .rf-ac-desc { color: var(--muted); font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
  .rf-ac-item:hover .rf-ac-desc, .rf-ac-item.active .rf-ac-desc { color: rgba(255,255,255,0.75); }
  /* ── Chatter autocomplete (issue #43) — dropdown under user-like option
     inputs; same look as the command dropdown. */
  .chatter-ac {
    display: none; position: fixed; z-index: 10500;
    background: var(--surface); border: 1px solid var(--border); border-radius: 4px;
    box-shadow: 0 6px 24px rgba(0,0,0,0.45); max-height: 300px; overflow-y: auto;
  }
  .chatter-ac.open { display: block; }
  .chatter-ac-item {
    padding: 6px 10px; cursor: pointer; font-size: 12px; font-family: var(--mono);
    color: var(--text); border-bottom: 1px solid var(--border);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .chatter-ac-item:last-child { border-bottom: none; }
  .chatter-ac-item:hover, .chatter-ac-item.active { background: var(--accent-lo); color: var(--accent); }
  /* ── Command catalog (issue #38) ── */
  .cmd-browse-btn {
    padding: 6px 12px; background: var(--surface2); color: var(--text);
    border: 1px solid var(--border); border-radius: 4px; font-size: 11px;
    font-weight: 600; cursor: pointer; font-family: inherit; align-self: flex-end;
    transition: border-color 0.15s, background 0.15s; white-space: nowrap;
  }
  .cmd-browse-btn:hover { border-color: var(--accent); background: var(--accent-lo); }
  .cmd-catalog {
    position: fixed; inset: 0; z-index: 10000; display: none;
    background: rgba(0,0,0,0.6); backdrop-filter: blur(2px);
    align-items: flex-start; justify-content: center; padding: 6vh 16px;
  }
  .cmd-catalog.open { display: flex; }
  .cmd-catalog-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
    max-width: 860px; width: 100%; max-height: 82vh; display: flex; flex-direction: column;
    box-shadow: 0 24px 80px rgba(0,0,0,0.6);
  }
  .cmd-catalog-head {
    display: flex; align-items: center; gap: 10px; padding: 14px 18px;
    border-bottom: 1px solid var(--border); flex-shrink: 0;
  }
  .cmd-catalog-title { font-size: 13px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--text); }
  .cmd-catalog-sub { font-size: 11px; color: var(--muted); }
  .cmd-catalog-close {
    margin-left: auto; background: none; border: none; color: var(--muted);
    font-size: 18px; cursor: pointer; padding: 2px 8px; line-height: 1;
  }
  .cmd-catalog-close:hover { color: var(--text); }

  /* ── Fullscreen plugin map (issue #39 follow-up) ───────────────────────── */
  /* Below the topbar's stacking order (topbar gets position:relative +
   * z-index 10100 when the map is open — see .topbar.pmfs-open) so the
   * header buttons stay visible AND clickable while the map is up. The
   * previous inset:0/z-index:10000 covered the header entirely, leaving no
   * way back to the normal view except Escape.
   */
  .pmfs { position: fixed; inset: 0; top: 52px; z-index: 9998; display: none; background: rgba(0,0,0,0.72); backdrop-filter: blur(2px); }
  .pmfs.open { display: block; }
  .topbar.pmfs-open { position: relative; z-index: 10100; }
  .pmfs-inner { position: absolute; inset: 0; background: var(--surface); display: flex; flex-direction: column; }
  .pmfs-head { display: flex; align-items: center; gap: 10px; padding: 12px 18px; border-bottom: 1px solid var(--border); flex-shrink: 0; }
  .pmfs-title { font-size: 13px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--text); display: flex; align-items: baseline; gap: 10px; }
  .pmfs-sub { font-size: 11px; color: var(--muted); font-weight: 400; text-transform: none; letter-spacing: 0; }
  .pmfs-filter { margin-left: auto; width: 200px; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; color: var(--text); font-size: 12px; padding: 6px 10px; outline: none; font-family: var(--mono); }
  .pmfs-filter:focus { border-color: var(--accent); }
  .pmfs-relayout, .pmfs-close { background: none; border: 1px solid var(--border); color: var(--muted); border-radius: 4px; cursor: pointer; font-size: 12px; padding: 5px 10px; }
  .pmfs-relayout:hover { color: var(--text); border-color: var(--muted); }
  .pmfs-close { font-size: 16px; line-height: 1; padding: 2px 9px; }
  .pmfs-close:hover { color: var(--text); }
  .pmfs-body { flex: 1; display: flex; min-height: 0; }
  .pmfs-canvas-wrap { flex: 1; position: relative; min-width: 0; overflow: hidden; }
  .pmfs-svg { width: 100%; height: 100%; display: block; cursor: grab; }
  .pmfs-svg:active { cursor: grabbing; }
  .pmfs-node { cursor: pointer; }
  .pmfs-node text { font-size: 10px; fill: var(--muted); font-family: var(--mono); pointer-events: none; text-anchor: middle; }
  .pmfs-node circle { transition: stroke .15s; }
  .pmfs-node.dim { opacity: .18; }
  /* Edges are colored BY DATA-FLOW CATEGORY so the map reads as "how data
   * moves", not just "who is connected". Particles ride along each edge in
   * the same color, animated with CSS transform along the line geometry
   * (updated per tick from JS — no rebuild, transform only).
   */
  .pmfs-edge { stroke: var(--muted); stroke-opacity: .28; fill: none; transition: stroke-opacity .15s; }
  .pmfs-edge.hot { stroke-opacity: .95; }
  .pmfs-edge.dim { stroke-opacity: .05; }
  .pmfs-edge-label { font-size: 9px; fill: var(--muted); font-family: var(--mono); opacity: .8; pointer-events: none; text-anchor: middle; }
  .pmfs-particle { pointer-events: none; }
  .pmfs-flow-pipeline { stroke: #4fc3f7; }
  .pmfs-flow-queue     { stroke: #ffb74d; }
  .pmfs-flow-points    { stroke: #aed581; }
  .pmfs-flow-commands  { stroke: #ce93d8; }
  .pmfs-flow-mirror    { stroke: #f06292; }
  .pmfs-flow-data      { stroke: #80cbc4; }
  .pmfs-flow-overlay   { stroke: #64b5f6; }
  .pmfs-flow-actions   { stroke: #ff8a65; }
  .pmfs-flow-pipeline.pmfs-particle { fill: #4fc3f7; }
  .pmfs-flow-queue.pmfs-particle     { fill: #ffb74d; }
  .pmfs-flow-points.pmfs-particle    { fill: #aed581; }
  .pmfs-flow-commands.pmfs-particle  { fill: #ce93d8; }
  .pmfs-flow-mirror.pmfs-particle    { fill: #f06292; }
  .pmfs-flow-data.pmfs-particle      { fill: #80cbc4; }
  .pmfs-flow-overlay.pmfs-particle   { fill: #64b5f6; }
  .pmfs-flow-actions.pmfs-particle   { fill: #ff8a65; }
  /* Dashed = optional dependency: the source plugin keeps working (maybe
     degraded) when the target is absent/disabled — e.g. sub-counter needs
     discord only for channel renames, its data fetches run without it. */
  .pmfs-edge-optional { stroke-dasharray: 5 4; }
  .pmfs-legend { position: absolute; left: 14px; bottom: 10px; display: flex; gap: 14px; font-size: 10px; color: var(--muted); pointer-events: none; flex-wrap: wrap; }
  .pmfs-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 4px; vertical-align: middle; }
  .pmfs-sw { display: inline-block; width: 14px; height: 3px; border-radius: 2px; margin-right: 4px; vertical-align: middle; }
  .pmfs-dot-plugin { background: var(--accent); }
  .pmfs-dot-plugin-noknobs { background: #fb8c00; }   /* follow-up: orange = no tunable config */
  .pmfs-dot-core { background: var(--muted); }
  .pmfs-dot-off { background: transparent; border: 1px solid var(--muted); }
  .pmfs-tooltip { position: absolute; pointer-events: none; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; font-size: 11px; color: var(--text); max-width: 280px; display: none; z-index: 5; box-shadow: 0 8px 24px rgba(0,0,0,0.5); }
  .pmfs-details { width: 340px; border-left: 1px solid var(--border); overflow-y: auto; padding: 14px; flex-shrink: 0; }
  .pmfs-details-empty { color: var(--muted); font-size: 12px; padding: 20px 8px; text-align: center; }
  .pmfs-d-title { font-size: 14px; font-weight: 700; color: var(--text); font-family: var(--mono); display: flex; align-items: center; gap: 8px; }
  .pmfs-d-meta { font-size: 11px; color: var(--muted); margin: 4px 0 10px; }
  .pmfs-d-toggle { font-size: 11px; padding: 4px 12px; cursor: pointer; border-radius: 4px; border: 1px solid var(--border); background: transparent; color: inherit; }
  .pmfs-d-toggle.off { background: rgba(229,57,53,.12); color: #e53935; }
  .pmfs-d-sec { margin-top: 14px; }
  .pmfs-d-sec-h { font-size: 10px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); margin-bottom: 6px; }
  .pmfs-d-rel { font-size: 11px; color: var(--text); padding: 3px 0; display: flex; justify-content: space-between; gap: 8px; }
  .pmfs-d-rel .pmfs-d-n { color: var(--accent); font-weight: 700; flex-shrink: 0; }
  .pmfs-d-cmd { font-size: 11px; padding: 4px 0; border-bottom: 1px dashed var(--border); }
  .pmfs-d-cmd b { font-family: var(--mono); color: var(--accent); }
  .pmfs-d-cmd span { color: var(--muted); }
  .pmfs-d-knob { padding: 8px 0; border-bottom: 1px dashed var(--border); }
  .pmfs-d-knob label { display: block; font-size: 11px; color: var(--text); font-weight: 600; margin-bottom: 3px; }
  .pmfs-d-knob .pmfs-d-knob-env { font-size: 10px; color: var(--muted); font-weight: 400; font-family: var(--mono); }
  .pmfs-d-knob input, .pmfs-d-knob select { width: 100%; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; color: var(--text); font-size: 12px; padding: 5px 8px; outline: none; font-family: var(--mono); }
  .pmfs-d-knob input:focus, .pmfs-d-knob select:focus { border-color: var(--accent); }
  .pmfs-d-knob-desc { font-size: 10px; color: var(--muted); margin-top: 3px; }
  .pmfs-d-knob-saved { font-size: 10px; color: #4caf50; margin-top: 3px; }
  .pmfs-d-knob-err { font-size: 10px; color: #e53935; margin-top: 3px; }

  /* Gradient colors panel (user-colors node — streamer-gifted name colors). */
  .pmfs-d-grad-note { font-size: 10px; color: var(--muted); margin: 2px 0 8px; }
  .pmfs-d-grad-grant { display: flex; gap: 6px; margin-bottom: 10px; }
  .pmfs-d-grad-grant input { flex: 1 1 auto; min-width: 0; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; color: var(--text); font-size: 12px; padding: 5px 8px; outline: none; font-family: var(--mono); }
  .pmfs-d-grad-grant select { background: var(--bg); border: 1px solid var(--border); border-radius: 4px; color: var(--text); font-size: 12px; padding: 5px 6px; outline: none; font-family: var(--mono); max-width: 110px; }
  .pmfs-d-grad-grant button { background: var(--accent); border: none; border-radius: 4px; color: #fff; font-size: 11px; font-weight: 600; padding: 5px 12px; cursor: pointer; }
  .pmfs-d-grad-grant button:active { transform: translateY(1px); }
  .pmfs-d-grad-list { display: flex; flex-direction: column; gap: 4px; max-height: 200px; overflow-y: auto; }
  .pmfs-d-grad-row { display: flex; align-items: center; gap: 8px; padding: 3px 0; border-bottom: 1px dashed var(--border); }
  .pmfs-d-grad-name { font-size: 12px; font-weight: 700; }
  .pmfs-d-grad-title { flex: 1; font-size: 10px; color: var(--muted); font-family: var(--mono); }
  .pmfs-d-grad-revoke { background: none; border: 1px solid var(--border); border-radius: 4px; color: var(--muted); cursor: pointer; font-size: 10px; padding: 2px 7px; }
  .pmfs-d-grad-revoke:hover { color: #e53935; border-color: #e53935; }
  .pmfs-d-grad-msg { font-size: 10px; color: var(--muted); margin-top: 6px; min-height: 12px; }
  .pmfs-d-grad-ok { color: #4caf50; }
  .pmfs-d-grad-err { color: #e53935; }
  @media (max-width: 900px) { .pmfs-details { width: 260px; } .pmfs-filter { width: 130px; } }
  @media (max-width: 640px) { .pmfs-body { flex-direction: column; } .pmfs-details { width: auto; max-height: 45%; border-left: none; border-top: 1px solid var(--border); } }

  /* ── Overlays tab (issue #42) ─────────────────────────────────────────
   * Fullscreen overlay list, same chrome as the plugin map: a header
   * button opens it, every registered OBS browser-source page appears as
   * a card with a live scaled-down preview, and clicking a card opens the
   * details menu (recommended OBS width×height + copyable link).
   */
  .ovfs { position: fixed; inset: 0; top: 52px; z-index: 9997; display: none; background: rgba(0,0,0,0.72); backdrop-filter: blur(2px); }
  .ovfs-inner { height: 100%; display: flex; flex-direction: column; }
  .ovfs-head { display: flex; align-items: center; gap: 10px; padding: 14px 18px; border-bottom: 1px solid var(--border); background: var(--surface); }
  .ovfs-title { font-size: 15px; font-weight: 900; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text); }
  .ovfs-sub { font-size: 10px; color: var(--muted); font-family: var(--mono); margin-left: 8px; }
  .ovfs-close { margin-left: auto; background: none; border: 1px solid var(--border); color: var(--muted); border-radius: 4px; cursor: pointer; font-size: 16px; line-height: 1; padding: 2px 9px; }
  .ovfs-close:hover { color: var(--text); }
  .ovfs-grid { flex: 1; overflow-y: auto; padding: 18px; display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 14px; align-content: start; }
  .ov-card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; cursor: pointer; transition: border-color .15s, transform .15s; display: flex; flex-direction: column; }
  .ov-card:hover { border-color: var(--accent); transform: translateY(-2px); }
  .ov-preview { position: relative; height: 132px; background: repeating-conic-gradient(#1a1a1e 0% 25%, #131316 0% 50%) 50% / 22px 22px; border-bottom: 1px solid var(--border); overflow: hidden; }
  .ov-preview iframe { position: absolute; top: 0; left: 0; border: 0; background: transparent; pointer-events: none; transform-origin: 0 0; }
  .ov-badge { position: absolute; right: 6px; bottom: 6px; background: rgba(0,0,0,0.7); color: var(--muted); font-family: var(--mono); font-size: 9px; padding: 2px 6px; border-radius: 3px; }
  .ov-name { font-size: 12px; font-weight: 700; color: var(--text); padding: 8px 10px 2px; display: flex; align-items: center; gap: 6px; }
  .ov-name .ov-route { font-family: var(--mono); font-size: 10px; color: var(--accent); }
  .ov-desc { font-size: 10px; color: var(--muted); padding: 0 10px 8px; line-height: 1.35; }
  /* Details menu — a positioned popover anchored to the clicked card. */
  .ov-menu { position: fixed; z-index: 9999; background: var(--bg); border: 1px solid var(--accent); border-radius: 6px; padding: 12px 14px; width: 300px; box-shadow: 0 10px 32px rgba(0,0,0,0.6); }
  .ov-menu h4 { font-size: 13px; font-weight: 700; color: var(--text); margin: 0 0 2px; display: flex; align-items: center; gap: 8px; }
  .ov-menu .ov-menu-route { font-family: var(--mono); font-size: 10px; color: var(--accent); }
  .ov-menu p { font-size: 11px; color: var(--muted); margin: 2px 0 10px; line-height: 1.4; }
  .ov-specs { display: flex; gap: 8px; margin-bottom: 10px; }
  .ov-spec { flex: 1; background: var(--surface2); border: 1px solid var(--border); border-radius: 4px; padding: 5px 8px; }
  .ov-spec .ov-spec-label { font-size: 9px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
  .ov-spec .ov-spec-value { font-family: var(--mono); font-size: 14px; font-weight: 700; color: var(--text); }
  .ov-link-row { display: flex; gap: 6px; }
  .ov-link-row input { flex: 1; min-width: 0; background: var(--surface2); border: 1px solid var(--border); border-radius: 4px; color: var(--text); font-family: var(--mono); font-size: 10px; padding: 5px 8px; outline: none; }
  .ov-link-row input:focus { border-color: var(--accent); }
  .ov-copy { padding: 5px 12px; border: none; border-radius: 4px; background: var(--accent); color: #fff; font-size: 11px; font-weight: 700; cursor: pointer; }
  .ov-copy.copied { background: #22c55e; }
  .ov-open { width: 100%; margin-top: 8px; padding: 6px 0; border: 1px solid var(--border); border-radius: 4px; background: transparent; color: var(--muted); font-size: 11px; cursor: pointer; }
  .ov-open:hover { color: var(--text); border-color: var(--muted); }
  .ov-empty { grid-column: 1 / -1; color: var(--muted); font-size: 12px; padding: 30px; text-align: center; }
  .cmd-catalog-filter {
    width: 220px; background: var(--bg); border: 1px solid var(--border); border-radius: 4px;
    color: var(--text); font-size: 12px; padding: 6px 10px; outline: none;
    font-family: var(--mono);
  }
  .cmd-catalog-filter:focus { border-color: var(--accent); }
  .cmd-catalog-list { overflow-y: auto; padding: 8px 10px; }
  .cmd-cat-group { padding: 10px 8px 4px; font-size: 10px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); }
  .cmd-cat-item {
    display: flex; align-items: baseline; gap: 10px; padding: 7px 8px;
    border-radius: 4px; cursor: pointer; font-size: 12px;
  }
  .cmd-cat-item:hover { background: var(--accent-lo); }
  .cmd-cat-token { font-family: var(--mono); color: var(--accent); font-weight: 700; white-space: nowrap; }
  .cmd-cat-desc  { color: var(--muted); font-size: 11px; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cmd-cat-usage { font-family: var(--mono); color: var(--text); font-size: 11px; opacity: .85; white-space: nowrap; }
  .cmd-cat-required { color: var(--accent); font-weight: 700; }
  .cmd-hint {
    font-size: 11px; color: var(--muted); font-family: var(--mono);
    min-height: 14px; padding: 0 2px;
  }
  .cmd-hint b { color: var(--text); font-weight: 600; }
  .cmd-hint .did-you-mean { color: var(--accent); cursor: pointer; text-decoration: underline; }
  /* ── Moderation history rows (Mod tab) ── */
  .mod-row { display: flex; align-items: flex-start; gap: 8px; padding: 5px 0; border-bottom: 1px solid var(--border); font-size: 12px; line-height: 1.45; }
  .mod-row:last-child { border-bottom: none; }
  .mod-row-icon { font-size: 14px; flex-shrink: 0; line-height: 1.3; }
  .mod-row-body { flex: 1; min-width: 0; }
  .mod-row-user { font-weight: 700; font-size: 12px; }
  .mod-row-detail { color: var(--muted); font-size: 11px; }
  .mod-row-ts { font-family: var(--mono); font-size: 10px; color: var(--muted); flex-shrink: 0; align-self: center; }
  /* ── Toasts ── */
  .toast-stack { position: fixed; top: 60px; right: 16px; z-index: 2000; display: flex; flex-direction: column; gap: 8px; max-width: 340px; pointer-events: none; }
  .toast {
    background: var(--surface2); border: 1px solid var(--border); border-left: 3px solid var(--accent);
    border-radius: 6px; padding: 10px 14px; font-size: 12px; color: var(--text);
    box-shadow: 0 8px 32px rgba(0,0,0,0.5); animation: toastIn 0.18s ease;
  }
  .toast.ok { border-left-color: #4ade80; }
  .toast.warn { border-left-color: #f59e0b; }
  .toast.error { border-left-color: #f87171; }
  /* Connections widget (review W2) — one row per platform surface */
  .connections-list { display: flex; flex-direction: column; gap: 6px; padding: 4px 0; }
  .connection-row { display: flex; align-items: center; gap: 8px; font-size: 13px; }
  .connection-dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; }
  .connection-ok { background: #4ade80; box-shadow: 0 0 6px rgba(74,222,128,0.6); }
  .connection-degraded { background: #f59e0b; box-shadow: 0 0 6px rgba(245,158,11,0.6); }
  .connection-down { background: #f87171; box-shadow: 0 0 6px rgba(248,113,113,0.7); }
  .connection-off { background: #6b7280; }
  .connection-label { flex: 1; color: var(--fg); }
  .connection-state { font-size: 11px; padding: 1px 7px; border-radius: 8px; border: 1px solid var(--border); color: var(--muted); }
  .connection-state-ok { color: #4ade80; border-color: rgba(74,222,128,0.4); }
  .connection-state-degraded { color: #f59e0b; border-color: rgba(245,158,11,0.4); }
  .connection-state-down { color: #f87171; border-color: rgba(248,113,113,0.5); font-weight: 700; }

  .toast.fade { opacity: 0; transition: opacity 0.35s; }
  @keyframes toastIn { from { transform: translateX(12px); opacity: 0; } to { transform: none; opacity: 1; } }
  /* ── Responsive: laptop / small desktop ── */
  @media (max-width: 1440px) {
    .topbar-stream { max-width: 30vw; }
  }
  /* ── Responsive: tablet — stack chat below the widget grid ── */
  @media (max-width: 1100px) {
    .dashboard-layout { flex-direction: column; }
    .grid { flex: 1 1 auto; min-height: 0; }
    .chat-column { width: 100% !important; height: var(--chat-h, 42vh); border-left: none; border-top: 1px solid var(--border); flex-shrink: 0; }
    .chat-resize-handle { display: none; }
    .chat-column.collapsed { width: 100% !important; height: 40px !important; min-width: 0; }
    .chat-column.collapsed .chat-column-header { flex-direction: row; padding: 8px 14px; gap: 10px; }
    .chat-column.collapsed .chat-column-title { writing-mode: horizontal-tb; letter-spacing: 0.12em; }
  }
  /* ── Responsive: phone ── */
  @media (max-width: 760px) {
    .topbar { flex-wrap: wrap; height: auto; padding: 8px 10px; gap: 8px; row-gap: 6px; }
    .topbar-stream { display: none !important; }
    .chat-column { height: 48vh; }
    .mod-modal { width: min(320px, 92vw); }
    .grid-inner.grid-mode { grid-template-columns: 1fr; }
    .toast-stack { left: 12px; right: 12px; max-width: none; top: 96px; }
  }
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="topbar-logo">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>
      </svg>
      Dashboard
    </div>
    <div class="live-chip" id="live-chip" data-state="unknown" title="Stream status (from stream-stats)">
      <span class="live-dot"></span>
      <span class="live-label" id="live-label">—</span>
      <span class="live-viewers" id="live-viewers"></span>
    </div>
    <div class="topbar-stream" id="topbar-stream">
      <span class="topbar-stream-game" id="stream-game"></span>
      <span class="topbar-stream-sep" id="stream-sep">·</span>
      <span class="topbar-stream-title" id="stream-title"></span>
      <span class="topbar-uptime" id="stream-uptime"></span>
    </div>
    <div class="topbar-spacer"></div>
    <div class="layout-controls">
      <button class="topbar-tiny-btn" id="layout-mode-btn" title="Toggle between auto-flow CSS Grid layout and freeform drag layout">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
        <span id="layout-mode-label">Grid</span>
      </button>
      <button class="topbar-tiny-btn" id="layout-reset-btn" title="Reset widget layout — clears saved positions/sizes and stale entries">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
        Reset
      </button>
    </div>
    <button class="topbar-tiny-btn" id="plugin-map-btn" title="Fullscreen plugin relationship map (issue #39) — graph, commands, live config knobs">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="6" r="2.5"/><circle cx="19" cy="6" r="2.5"/><circle cx="12" cy="19" r="2.5"/><path d="M7 7.2 11 17"/><path d="M17 7.2 13 17"/><path d="M7.5 6h9"/></svg>
      Plugin Map
    </button>
    <button class="topbar-tiny-btn" id="overlays-btn" title="All registered overlay pages (issue #42) — previews, recommended OBS sizes, links">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="13" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
      Overlays
    </button>
    <div class="widgets-menu-wrap" id="widgets-menu-wrap">
      <button class="widgets-menu-btn" id="widgets-menu-btn" title="Minimized widgets">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
        Widgets
        <span class="wm-count" id="wm-count">0</span>
      </button>
      <div class="widgets-dropdown" id="widgets-dropdown">
        <div class="widgets-dropdown-header">Minimized Widgets</div>
        <div id="widgets-dropdown-list"><div class="widgets-dropdown-empty">No minimized widgets</div></div>
      </div>
    </div>
    <button class="topbar-console-btn" id="console-toggle-btn" title="Toggle console">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
      Console
    </button>
    <div class="topbar-status">
      <span class="status-dot" id="status-dot"></span>
      <span id="status-text">connected</span>
    </div>
    <a class="topbar-logout" href="/dashboard/logout">Sign out</a>
  </header>

  <div class="dashboard-layout">
    <div class="grid" id="widget-grid-wrap">
      <main class="grid-inner" id="widget-grid">
        ${_widgetsMap().size === 0 ? `
        <div class="empty">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
          <p>No widgets registered yet.<br>Call <code>dashboard.registerWidget()</code> to add one.</p>
        </div>` : ''}
      </main>
    </div>

    <aside class="chat-column" id="chat-column">
      <div class="chat-resize-handle" id="chat-resize-handle" title="Drag to resize the chat column"></div>
      <div class="chat-column-header">
        <button class="chat-collapse-btn" id="chat-collapse-btn" title="Collapse / expand the chat column">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
        </button>
        <span class="chat-column-icon" style="color:var(--accent)">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
          </svg>
        </span>
        <span class="chat-column-title">Live Chat</span>
        <div class="chat-column-tabs">
          <button class="chat-tab active" data-feed="combined">All</button>
          <button class="chat-tab" data-feed="youtube">
            <span style="color:#FF0000">▶</span> YT
          </button>
          <button class="chat-tab" data-feed="twitch">
            <span style="color:#9146FF">◆</span> TW
          </button>
          <button class="chat-tab" data-feed="events">
            <span style="color:#fbbd08">⚡</span> Events
          </button>
          <button class="chat-tab" data-feed="modlog">
            <span style="color:#4ade80">🛡</span> Mod
          </button>
        </div>
      </div>
      <div class="chat-feed" id="chat-feed">
        <div class="chat-empty">No messages yet</div>
      </div>
    </aside>
  </div>

  <div class="reconnect-bar" id="reconnect-bar">⚠ Lost connection — reconnecting…</div>

  <!-- Slash command panel -->
  <div class="cmd-panel" id="cmd-panel">
    <div class="cmd-panel-resize" id="cmd-resize"></div>
    <div class="cmd-panel-header" id="cmd-panel-header">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--accent)"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
      <span class="cmd-panel-title">/ Commands</span>
      <span class="cmd-panel-toggle" id="cmd-toggle">▲</span>
    </div>
    <div class="cmd-panel-body" id="cmd-panel-body">
      <div class="cmd-row">
        <div class="cmd-field">
          <label for="cmd-input">Command</label>
          <input class="cmd-input wide" id="cmd-input" type="text" placeholder="type /, pick from the list, or hit Browse" autocomplete="off" spellcheck="false">
        </div>
        <div class="cmd-field" id="cmd-dynamic-fields"></div>
        <button class="cmd-browse-btn" id="cmd-browse" title="Browse every available command (issue #38)">📖 Browse</button>
        <button class="cmd-submit" id="cmd-submit">Run</button>
      </div>
      <div class="cmd-hint" id="cmd-hint"></div>
      <div class="cmd-result-bar" id="cmd-result"></div>
    </div>
  </div>

  <!-- Log console -->
  <div class="log-console" id="log-console">
    <div class="log-console-resize" id="log-resize"></div>
    <div class="log-console-header">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" style="color:var(--muted)"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
      <span class="log-console-title">Console</span>
      <button class="log-console-clear" id="log-clear">Clear</button>
    </div>
    <div class="log-feed" id="log-feed"></div>
  </div>
</div>

<!-- Fullscreen plugin map (issue #39 follow-up: header button, not a widget) -->
<div class="pmfs" id="pmfs">
  <div class="pmfs-inner">
    <div class="pmfs-head">
      <div class="pmfs-title">
        Plugin Map
        <span class="pmfs-sub" id="pmfs-sub">loading…</span>
      </div>
      <input class="pmfs-filter" id="pmfs-filter" placeholder="filter plugins…">
      <button class="pmfs-relayout" id="pmfs-reset" title="Reset pan/zoom back to the centered default view">Reset view</button>
      <button class="pmfs-relayout" id="pmfs-relayout" title="Re-run the force layout from scratch">Relayout</button>
      <button class="pmfs-close" id="pmfs-close">×</button>
    </div>
    <div class="pmfs-body">
      <div class="pmfs-canvas-wrap" id="pmfs-canvas-wrap">
        <svg class="pmfs-svg" id="pmfs-svg"></svg>
        <div class="pmfs-legend" id="pmfs-legend">
          <span><i class="pmfs-dot pmfs-dot-plugin"></i> w/ config</span>
          <span><i class="pmfs-dot pmfs-dot-plugin-noknobs"></i> w/o config</span>
          <span><i class="pmfs-dot pmfs-dot-core"></i> core</span>
          <span><i class="pmfs-dot pmfs-dot-off"></i> disabled</span>
          <span>▸ pipeline · ⌘ commands · ⚙ knobs · ✕ off</span>
        </div>
        <div class="pmfs-legend pmfs-legend-flows" style="left:14px;bottom:28px">
          <span><i class="pmfs-sw pmfs-flow-pipeline"></i> chat pipeline</span>
          <span><i class="pmfs-sw pmfs-flow-queue"></i> redeems / donations</span>
          <span><i class="pmfs-sw pmfs-flow-points"></i> points bridge</span>
          <span><i class="pmfs-sw pmfs-flow-commands"></i> slash commands</span>
          <span><i class="pmfs-sw pmfs-flow-mirror"></i> discord mirror</span>
          <span><i class="pmfs-sw pmfs-flow-data"></i> declared data deps</span>
          <span><i class="pmfs-sw pmfs-flow-overlay"></i> OBS pages / sections</span>
          <span><i class="pmfs-sw pmfs-flow-actions"></i> dashboard actions</span>
          <span>node size = relationships · width = ways · dots = data flow</span>
        </div>
        <div class="pmfs-tooltip" id="pmfs-tooltip"></div>
      </div>
      <aside class="pmfs-details" id="pmfs-details">
        <div class="pmfs-details-empty">Click a plugin node to inspect it.</div>
      </aside>
    </div>
  </div>
</div>

<!-- Overlays tab (issue #42): every registered OBS browser-source page -->
<div class="ovfs" id="ovfs">
  <div class="ovfs-inner">
    <div class="ovfs-head">
      <div class="ovfs-title">Overlays</div>
      <span class="ovfs-sub" id="ovfs-sub"></span>
      <button class="ovfs-close" id="ovfs-close">×</button>
    </div>
    <div class="ovfs-grid" id="ovfs-grid"></div>
  </div>
</div>

<!-- Moderation modal -->
<div class="mod-overlay" id="mod-overlay">
  <div class="mod-modal">
    <button class="mod-close" id="mod-close">×</button>
    <h3 id="mod-username"></h3>
    <div class="mod-platform" id="mod-platform"></div>
    <div class="mod-info" id="mod-info">
      <div class="mod-info-empty" id="mod-info-body">loading dossier…</div>
    </div>
    <div class="mod-xp" id="mod-xp">
      <div class="mod-xp-info" id="mod-xp-info">XP: loading…</div>
      <div class="mod-xp-controls">
        <input class="mod-xp-input" id="mod-xp-amount" type="number" min="0" step="1" placeholder="XP amount">
        <button class="mod-xp-btn" id="mod-xp-add" title="Add XP">＋</button>
        <button class="mod-xp-btn" id="mod-xp-set" title="Set absolute XP">≡</button>
        <button class="mod-xp-btn" id="mod-xp-remove" title="Remove XP">−</button>
      </div>
    </div>
    <div class="mod-actions">
      <button class="mod-btn" id="mod-timeout-60">⏱ Timeout 60s</button>
      <button class="mod-btn" id="mod-timeout-600">⏱ Timeout 10 min</button>
      <button class="mod-btn" id="mod-timeout-3600">⏱ Timeout 1 hour</button>
      <button class="mod-btn danger" id="mod-ban">🚫 Ban permanently</button>
      <button class="mod-btn cancel" id="mod-cancel">Cancel</button>
    </div>
  </div>
</div>

<!-- Toast notifications -->
<div class="toast-stack" id="toast-stack"></div>

<!-- Autocomplete portal (top-level to avoid clipping) -->
<div class="cmd-autocomplete" id="cmd-autocomplete"></div>

<!-- Global $field autocomplete portal (issue #44 follow-up) — shared by
     EVERY text field; one popup, document-level delegation. -->
<div class="rf-ac" id="rf-ac"></div>

<!-- Command catalog overlay (issue #38: no more pure memorization) -->
<div class="cmd-catalog" id="cmd-catalog">
  <div class="cmd-catalog-card">
    <div class="cmd-catalog-head">
      <span class="cmd-catalog-title">Commands</span>
      <span class="cmd-catalog-sub" id="cmd-catalog-sub"></span>
      <input class="cmd-catalog-filter" id="cmd-catalog-filter" type="text" placeholder="filter commands…" autocomplete="off" spellcheck="false">
      <button class="cmd-catalog-close" id="cmd-catalog-close" title="Close">×</button>
    </div>
    <div class="cmd-catalog-list" id="cmd-catalog-list"></div>
  </div>
</div>

<script>
(function () {
  const WIDGETS     = ${_safeJsonLiteral(widgetMeta)};
  const initialData = ${_safeJsonLiteral(initialData)};
  const ALL_COMMANDS = ${_safeJsonLiteral(allCommandsMeta)};
  // Per-plugin grouping for the fullscreen Plugin Map details panel.
  const PM_COMMANDS = {};
  for (const c of ALL_COMMANDS) {
    if (!c.pluginId) continue;
    (PM_COMMANDS[c.pluginId] ??= []).push({ name: c.name, description: c.description || '' });
  }
  window.__pmCommands = PM_COMMANDS;
  const CHAT_COMMANDS = ${_safeJsonLiteral(chatCommandsMeta)};
  // Issue #42 — every declared standalone OBS page (registerOverlayPage()).
  const OVERLAY_PAGES = ${_safeJsonLiteral(overlayPagesMeta)};
  // Granted gradient name colors (user-colors): the 'grad:<name>' → stops
  // table baked in at page-build time, projected onto usernames by the chat
  // column via __pmGradCss().
  const GRADIENT_TABLE = ${_safeJsonLiteral(gradientTable)};
  window.__pmGrads = GRADIENT_TABLE;
  window.__pmGradCss = function (c) {
    if (typeof c !== 'string' || c.slice(0, 5) !== 'grad:') return null;
    const stops = GRADIENT_TABLE[c.slice(5).toLowerCase()];
    if (!stops) return 'color:#aaa'; // unknown sentinel → neutral, never leak
    return 'background:linear-gradient(90deg,' + stops.join(',') + ');' +
      'background-size:300% 100%;-webkit-background-clip:text;background-clip:text;' +
      '-webkit-text-fill-color:transparent;text-shadow:none;' +
      'animation:grad-color-slide 6s linear infinite';
  };
  // Replacement fields (issue #44 follow-up) — the $-autocomplete list for
  // EVERY text field on the page. Consumed by the global acInit() below.
  const REPLACEMENT_FIELDS = ${_safeJsonLiteral(replacementFieldList)};

  // Compile render functions
  const renderers = {};
  for (const w of WIDGETS) {
    try {
      renderers[w.id] = new Function('return (' + w.render + ')')();
    } catch (e) {
      console.error('[dashboard] compile error in', w.id, e);
      renderers[w.id] = () => {};
    }
  }

  function esc(s) {
    return String(s)
      .replace(/&/g,'&amp;').replace(/</g,'&lt;')
      .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }
  // Widget icons are either plain text/emoji (render as text) or the small
  // inline <svg>…</svg> glyphs most widgets register (render as markup).
  // Blanket-escaping broke every SVG icon into visible '<svg …>' text, so
  // this is an allowlist instead: a value passes as HTML ONLY if it is one
  // well-formed <svg> root with whitelisted tags/attributes and no event
  // handlers, scripts, external refs or entity tricks; everything else —
  // emoji, malformed markup, payloads — is escaped as inert text.
  // NOTE: this client code is served through a server-side template
  // literal: escape sequences written here get eaten or collapsed at
  // serve time ('\\t' becomes a raw TAB that corrupts the served regex;
  // the lines.join('\\n') incident class). So this block uses NO regex
  // literals and NO escape sequences — only plain string operations and
  // single-character comparisons.
  const _ICON_TAG_OK = new Set(['svg','g','path','circle','rect','line','polyline','polygon','ellipse','text','title','defs','use']);
  const _ICON_ATTR_OK = new Set(['xmlns','viewbox','width','height','fill','stroke','stroke-width','stroke-linecap','stroke-linejoin','stroke-dasharray','stroke-dashoffset','stroke-opacity','fill-opacity','opacity','d','cx','cy','r','rx','ry','x','y','x1','y1','x2','y2','points','transform','class','style','aria-hidden','focusable','shape-rendering','paint-order','fill-rule','clip-rule','clip-path','mask','filter','vector-effect','marker-start','marker-end','preserveaspectratio','text-anchor','font-size','font-family','font-weight','lengthadjust','textlength','dx','dy']);
  const _TAB = String.fromCharCode(9), _LF = String.fromCharCode(10), _CR = String.fromCharCode(13);
  function _iconBad(s) { return esc(s); }
  function _isIconWs(c) { return c === ' ' || c === _TAB || c === _LF || c === _CR; }
  function _hasBadWord(s, words) {
    const low = s.toLowerCase();
    for (const w of words) if (low.indexOf(w) !== -1) return true;
    return false;
  }
  function _isAlpha(c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
  function _isAlnumDash(c) { return _isAlpha(c) || (c >= '0' && c <= '9') || c === '-'; }
  function iconHtml(v) {
    const s = String(v ?? '').trim();
    if (s === '') return '';
    // Structural: must start '<svg' + ws-or-'>' and end '</svg>'.
    if (!s.startsWith('<svg')) return _iconBad(s);
    if (s.length > 5 && !_isIconWs(s[4]) && s[4] !== '>') return _iconBad(s);
    if (!s.endsWith('</svg>')) return _iconBad(s);
    // No entities (decode tricks), no comments.
    if (s.indexOf('&') !== -1 || s.indexOf('<!--') !== -1) return _iconBad(s);
    // Single pass: validate every tag name, attribute and quoted value.
    let i = 0;
    const n = s.length;
    while (i < n) {
      const lt = s.indexOf('<', i);
      if (lt === -1) break;
      let j = lt + 1;
      if (s[j] === '/') j++;
      if (!_isAlpha(s[j])) return _iconBad(s);       // stray '<' junk
      let k = j;
      while (k < n && _isAlnumDash(s[k])) k++;
      const tagName = s.slice(j, k).toLowerCase();
      if (!_ICON_TAG_OK.has(tagName)) return _iconBad(s);
      // Attributes until '>' or '/>'.
      let m = k;
      while (m < n && s[m] !== '>') {
        while (m < n && _isIconWs(s[m])) m++;
        if (s[m] === '/' && s[m + 1] === '>') break;
        if (s[m] === '>') break;
        let p = m;
        while (p < n && _isAlnumDash(s[p])) p++;
        if (p === m) return _iconBad(s);             // junk char inside tag head
        const attrName = s.slice(m, p).toLowerCase();
        if (!_ICON_ATTR_OK.has(attrName)) return _iconBad(s);
        let q = p;
        while (q < n && _isIconWs(s[q])) q++;
        if (s[q] === '=') {
          q++;
          while (q < n && _isIconWs(s[q])) q++;
          if (s[q] !== '"') return _iconBad(s);      // unquoted / single-quoted value
          const close = s.indexOf('"', q + 1);
          if (close === -1) return _iconBad(s);      // unterminated value
          const val = s.slice(q + 1, close);
          if (val.indexOf('<') !== -1 || val.indexOf('>') !== -1) return _iconBad(s);
          if (attrName === 'style' && _hasBadWord(val, ['url(', '@import', 'expression('])) return _iconBad(s);
          m = close + 1;
        } else {
          m = p;                                     // bare attribute (e.g. focusable)
        }
      }
      const gt = s.indexOf('>', m);
      if (gt === -1) return _iconBad(s);             // unterminated tag
      i = gt + 1;
    }
    // Belt-and-braces: no event handlers, scripts or external refs anywhere.
    if (_hasBadWord(s, ['onload=', 'onerror=', 'onclick=', 'onmouseover=', '<script', 'javascript:', 'data:text', 'href=', 'xlink', 'foreignobject', '<iframe', '<image', '<embed', '<animate'])) return _iconBad(s);
    return s; // well-formed safe SVG → passes through as HTML
  }

  // Build widget cards
  const grid      = document.getElementById('widget-grid-wrap');
  const gridInner = document.getElementById('widget-grid');
  const bodies = {};
  const badges = {};
  const cards  = {};   // outer .widget-card elements — handed to render fns

  if (WIDGETS.length > 0) gridInner.innerHTML = '';

  for (const w of WIDGETS) {
    const card  = document.createElement('div');
    card.className = 'widget-card';
    card.id        = 'wcard-' + w.id;
    card.innerHTML =
      '<div class="widget-header">' +
        '<span class="widget-icon">'  + iconHtml(w.icon)   + '</span>' +
        '<span class="widget-title">' + esc(w.title)       + '</span>' +
        '<span class="widget-badge" id="wbadge-' + w.id + '"></span>' +
        '<button class="widget-minimize" data-widget-id="' + w.id + '" title="Minimize widget">' +
          '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>' +
        '</button>' +
      '</div>' +
      '<div class="widget-body" id="wbody-' + w.id + '"></div>' +
      '<div class="widget-resize-handle" data-widget-resize="' + w.id + '"></div>';
    gridInner.appendChild(card);
    cards[w.id]  = card;
    bodies[w.id] = card.querySelector('.widget-body');
    badges[w.id] = card.querySelector('.widget-badge');
  }

  // ── Freeform widget positioning ──────────────────────────────────────────
  const SNAP_GRID = 20; // px grid when shift held

  // Prune stale localStorage entries — ids of widgets that are no longer
  // registered (plugin removed / renamed) accumulate forever otherwise.
  function _pruneMap(key, knownIds) {
    let map;
    try { map = JSON.parse(localStorage.getItem(key) || '{}'); }
    catch { map = {}; }
    let changed = false;
    for (const id of Object.keys(map)) {
      if (!knownIds.has(id)) { delete map[id]; changed = true; }
    }
    if (changed) {
      try { localStorage.setItem(key, JSON.stringify(map)); } catch {}
    }
    return map;
  }
  function _pruneArray(key, knownIds) {
    let arr;
    try { arr = JSON.parse(localStorage.getItem(key) || '[]'); }
    catch { arr = []; }
    const filtered = arr.filter(id => knownIds.has(id));
    if (filtered.length !== arr.length) {
      try { localStorage.setItem(key, JSON.stringify(filtered)); } catch {}
    }
    return filtered;
  }

  let widgetPositions = _pruneMap('dash-positions', new Set(WIDGETS.map(w => 'wcard-' + w.id)));

  function savePositions() {
    const pos = {};
    document.querySelectorAll('.widget-card').forEach(c => {
      pos[c.id] = { x: parseInt(c.style.left) || 0, y: parseInt(c.style.top) || 0,
                    w: c.style.width || '', h: c.style.height || '' };
    });
    localStorage.setItem('dash-positions', JSON.stringify(pos));
  }

  function applyPositions() {
    // Auto-layout: place widgets in a loose grid as default
    let col = 0, row = 0, maxRowH = 0;
    const PAD = 20, COLS = 3, DEF_W = 320;
    gridInner.querySelectorAll('.widget-card').forEach((card) => {
      const saved = widgetPositions[card.id];
      if (saved) {
        card.style.left   = saved.x + 'px';
        card.style.top    = saved.y + 'px';
        if (saved.w) card.style.width  = saved.w;
        if (saved.h) card.style.height = saved.h;
      } else {
        // Initial grid placement
        const x = PAD + col * (DEF_W + PAD);
        const y = PAD + row * (maxRowH || 160 + PAD);
        card.style.left = x + 'px';
        card.style.top  = y + 'px';
        col++;
        if (col >= COLS) { col = 0; row++; maxRowH = 0; }
      }
    });
  }

  // ── Layout mode: auto-flow CSS Grid vs freeform absolute positioning ─────
  let layoutMode = 'free';
  try { layoutMode = localStorage.getItem('dash-layout-mode') || 'free'; } catch {}
  const layoutModeBtn   = document.getElementById('layout-mode-btn');
  const layoutModeLabel = document.getElementById('layout-mode-label');
  const layoutResetBtn  = document.getElementById('layout-reset-btn');

  function setLayoutMode(mode) {
    layoutMode = mode;
    try { localStorage.setItem('dash-layout-mode', mode); } catch {}
    gridInner.classList.toggle('grid-mode', mode === 'grid');
    if (layoutModeLabel) layoutModeLabel.textContent = mode === 'grid' ? 'Grid' : 'Free';
    if (layoutModeBtn) layoutModeBtn.classList.toggle('active', mode === 'grid');
    if (mode === 'grid') {
      // CSS grid drives geometry — drop the expanded-canvas inline dims.
      gridInner.style.width  = '';
      gridInner.style.height = '';
    } else {
      applyPositions();
      expandCanvas();
    }
  }

  if (layoutModeBtn) {
    layoutModeBtn.addEventListener('click', () => {
      setLayoutMode(layoutMode === 'grid' ? 'free' : 'grid');
    });
  }

  if (layoutResetBtn) {
    layoutResetBtn.addEventListener('click', () => {
      widgetPositions = {};
      try { localStorage.removeItem('dash-positions'); } catch {}
      gridInner.querySelectorAll('.widget-card').forEach(card => {
        card.style.left = ''; card.style.top = '';
        card.style.width = ''; card.style.height = '';
        const body = card.querySelector('.widget-body');
        if (body) { body.style.height = ''; body.style.overflow = ''; }
      });
      if (layoutMode === 'free') { applyPositions(); expandCanvas(); }
      toast('Widget layout reset', 'ok');
    });
  }

  // Apply layout after cards are in DOM — grid mode is pure CSS auto-flow,
  // freeform mode applies saved / auto-computed absolute positions.
  setLayoutMode(layoutMode);

  // Expand canvas to fit all cards
  function expandCanvas() {
    let maxX = 0, maxY = 0;
    gridInner.querySelectorAll('.widget-card').forEach(c => {
      maxX = Math.max(maxX, (parseInt(c.style.left) || 0) + c.offsetWidth + 20);
      maxY = Math.max(maxY, (parseInt(c.style.top)  || 0) + c.offsetHeight + 20);
    });
    gridInner.style.width  = Math.max(maxX, grid.clientWidth)  + 'px';
    gridInner.style.height = Math.max(maxY, grid.clientHeight) + 'px';
  }

  // ── Mouse drag on widget headers ─────────────────────────────────────────
  // Collision resolution (freeform mode) is spliced in from
  // src/dashboard/collision.js — shared verbatim with the Node-side tests
  // (test/collision.test.js). Shortest-path escape semantics: a dropped card
  // that overlaps another is pushed out along whichever axial route (right /
  // left / down / up) needs the least displacement, instead of the old
  // always-shove-downward behaviour.
${collisionBrowserJs()}

  let wDrag = null;
  grid.addEventListener('mousedown', (e) => {
    const header = e.target.closest('.widget-header');
    if (!header) return;
    if (e.target.closest('.widget-minimize')) return;
    if (layoutMode === 'grid') return; // dragging disabled in auto-flow mode
    const card = header.closest('.widget-card');
    if (!card) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const startL = parseInt(card.style.left) || 0;
    const startT = parseInt(card.style.top)  || 0;
    card.style.zIndex = '50';
    card.classList.add('dragging');
    wDrag = { card, startX, startY, startL, startT };

    function onMove(e) {
      let nx = startL + (e.clientX - startX);
      let ny = startT + (e.clientY - startY);
      if (e.shiftKey) {
        nx = Math.round(nx / SNAP_GRID) * SNAP_GRID;
        ny = Math.round(ny / SNAP_GRID) * SNAP_GRID;
        card.classList.add('snap-preview');
      } else {
        card.classList.remove('snap-preview');
      }
      card.style.left = Math.max(0, nx) + 'px';
      card.style.top  = Math.max(0, ny) + 'px';
    }

    function onUp() {
      card.classList.remove('dragging', 'snap-preview');
      card.style.zIndex = '';
      if (layoutMode === 'free') resolveCollisions(card);
      expandCanvas();
      savePositions();
      wDrag = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup',   onUp);
    }

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup',   onUp);
  });

  // ── Widget resize ────────────────────────────────────────────────────────
  document.addEventListener('mousedown', (e) => {
    const handle = e.target.closest('.widget-resize-handle');
    if (!handle) return;
    if (layoutMode === 'grid') return; // resizing disabled in auto-flow mode
    const card = handle.closest('.widget-card');
    if (!card) return;
    e.preventDefault();
    const startX = e.clientX, startY = e.clientY;
    const startW = card.offsetWidth, startH = card.offsetHeight;
    card.classList.add('is-resizing');
    document.body.style.cursor = 'se-resize';

    function onMove(e) {
      const newW = Math.max(220, startW + (e.clientX - startX));
      const newH = Math.max(120, startH + (e.clientY - startY));
      card.style.width  = newW + 'px';
      card.style.height = newH + 'px';
      const body = card.querySelector('.widget-body');
      if (body) {
        const headerH = card.querySelector('.widget-header')?.offsetHeight || 0;
        body.style.height = (newH - headerH) + 'px';
        body.style.overflow = 'auto';
      }
    }

    function onUp() {
      card.classList.remove('is-resizing');
      document.body.style.cursor = '';
      expandCanvas();
      savePositions();
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup',   onUp);
    }

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup',   onUp);
  });

  function invoke(id, data) {
    if (!renderers[id] || !bodies[id]) return;
    try {
      // { card, badge } — the render contract WIDGET_AUTHORING.md documents
      // (and the overlay mosaic has always honored). card is the outer
      // .widget-card — use card.dataset.state for visual modes; badge is the
      // header pill. The dashboard used to pass only { badge }, which made
      // any render fn that touched card.* throw a TypeError that this
      // try/catch swallowed — the widget body then stayed permanently blank
      // (that's exactly how the "Live Viewers" widget went dark). Renderers
      // that destructure only { badge } simply ignore the extra card key.
      renderers[id](data, bodies[id], esc, { card: cards[id], badge: badges[id] });
    } catch (e) { console.error('[dashboard] render error in', id, e); }
  }

  for (const w of WIDGETS) invoke(w.id, initialData[w.id]);
  if (layoutMode !== 'grid') expandCanvas();

  // ── Topbar live status — driven by the stream-info widget ──────────────
  // The old topbar LIVE badge was hardcoded HTML; this replaces it with
  // real isLive / viewer / game / title / uptime data. Source of truth is
  // the shared stream-info module (src/stream-info.js), surfaced on the
  // dashboard as the 'stream-stats' widget (initial snapshot here, live
  // updates via SSE 'widget' events for id 'stream-stats').
  // Payload shape: { unavailable?, session: { live, game, title, viewers,
  //   startedAt, endedAt, peak, avg, durationMs, … } | null }
  const liveChip       = document.getElementById('live-chip');
  const liveLabel      = document.getElementById('live-label');
  const liveViewers    = document.getElementById('live-viewers');
  const topbarStream   = document.getElementById('topbar-stream');
  const streamGame     = document.getElementById('stream-game');
  const streamSep      = document.getElementById('stream-sep');
  const streamTitleEl  = document.getElementById('stream-title');
  const streamUptime   = document.getElementById('stream-uptime');

  let streamStatus = null;

  function fmtUptime(ms) {
    if (!ms || ms < 0) ms = 0;
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const p = n => String(n).padStart(2, '0');
    return (h > 0 ? h + 'h ' : '') + p(m) + 'm ' + p(sec) + 's';
  }
  function fmtNum(n) {
    return (n === null || n === undefined) ? '' : Number(n).toLocaleString('en-US');
  }

  function updateStreamStatus(data) {
    streamStatus = data || null;

    const session = data && data.session ? data.session : null;

    if (!data) {
      liveChip.dataset.state = 'unknown';
      liveChip.title = 'No stream-stats data (plugin not loaded?)';
      liveLabel.textContent = '—';
      liveViewers.textContent = '';
      topbarStream.style.display = 'none';
      return;
    }

    if (data.unavailable) {
      liveChip.dataset.state = 'unknown';
      liveChip.title = 'stream-info module unavailable';
      liveLabel.textContent = '—';
      liveViewers.textContent = '';
      topbarStream.style.display = 'none';
      return;
    }

    if (session && session.live) {
      liveChip.dataset.state = 'live';
      liveChip.title = 'Stream is live (Twitch)';
      liveLabel.textContent = 'LIVE';
      liveViewers.textContent = session.viewers != null ? fmtNum(session.viewers) + ' watching' : '';
      topbarStream.style.display = 'flex';
      streamGame.textContent = session.game || '—';
      streamSep.style.display = (session.game && session.title) ? '' : 'none';
      streamTitleEl.textContent = session.title || '';
      streamTitleEl.title = session.title || '';
      streamUptime.textContent = fmtUptime(session.startedAt ? Date.now() - session.startedAt : 0);
      streamUptime.title = 'Uptime';
    } else if (session && session.endedAt) {
      // Frozen — the stream ended, dataset preserved (downloadable as CSV).
      liveChip.dataset.state = 'frozen';
      liveChip.title = 'Stream ended — data frozen (downloadable as CSV)';
      liveLabel.textContent = 'ENDED';
      liveViewers.textContent = session.peak != null ? 'peak ' + fmtNum(session.peak) : '';
      topbarStream.style.display = 'flex';
      streamGame.textContent = session.game || 'Last stream';
      streamSep.style.display = (session.game && session.title) ? '' : 'none';
      streamTitleEl.textContent = session.title || '';
      streamTitleEl.title = session.title || '';
      streamUptime.textContent = fmtUptime(session.durationMs != null
        ? session.durationMs
        : (session.endedAt || Date.now()) - (session.startedAt || 0));
      streamUptime.title = 'Stream duration';
    } else {
      // Offline — no live session and nothing frozen to show.
      liveChip.dataset.state = 'offline';
      liveChip.title = 'Offline';
      liveLabel.textContent = 'OFFLINE';
      liveViewers.textContent = '';
      topbarStream.style.display = 'none';
    }
  }

  // Uptime ticker — single interval, recomputed from the latest snapshot.
  setInterval(() => {
    if (!streamStatus || !streamStatus.session || !streamStatus.session.live) return;
    if (!streamStatus.session.startedAt) return;
    if (topbarStream.style.display === 'none') return;
    streamUptime.textContent = fmtUptime(Date.now() - streamStatus.session.startedAt);
  }, 1000);

  // ── Chat column ──────────────────────────────────────────────────────────

  const chatFeed   = document.getElementById('chat-feed');
  const chatTabs   = document.querySelectorAll('.chat-tab');
  let   chatFilter = 'combined';  // 'combined' | 'youtube' | 'twitch' | 'events'

  // All received messages, keyed by platform
  const allMessages = { youtube: [], twitch: [], combined: [] };
  const MAX_CHAT = 200;

  // Stream events feed
  const streamEvents = [];
  const MAX_EVENTS   = 200;

  const EVENT_COLORS = {
    follow: '#9147ff', sub: '#00b5ad', resub: '#00b5ad', subgift: '#f2711c',
    redeem: '#fbbd08', bits: '#00d4aa',
    subscribe: '#ff0000', video: '#ff6b6b', like: '#ff9f43', superchat: '#ffd700',
    supersticker: '#ffb300', gift: '#ff8ff0',
    raid: '#ff9800', 'watch-streak': '#ff5722',
  };
  const EVENT_ICONS = {
    follow: '👤', sub: '⭐', resub: '🔁', subgift: '🎁', redeem: '🏆', bits: '💎',
    subscribe: '📺', video: '🎬', like: '👍', superchat: '💛',
    supersticker: '🏷️', gift: '🎁',
    raid: '⚔️', 'watch-streak': '🔥',
  };

  const PLATFORM_COLORS = { youtube: '#FF0000', twitch: '#9146FF' };

  // ── Toasts ──────────────────────────────────────────────────────────────
  const toastStack = document.getElementById('toast-stack');

  function toast(message, kind) {
    const t = document.createElement('div');
    t.className = 'toast ' + (kind || 'info');
    t.textContent = message;
    toastStack.appendChild(t);
    // Cap the stack at 5 visible toasts
    while (toastStack.children.length > 5) toastStack.removeChild(toastStack.firstChild);
    setTimeout(() => { t.classList.add('fade'); }, 3800);
    setTimeout(() => { if (t.parentNode) t.remove(); }, 4200);
  }

  // ── Moderation action history (Mod tab) ─────────────────────────────
  const modLog = [];
  const MAX_MODLOG = 100;

  function buildModRow(a) {
    const row = document.createElement('div');
    row.className = 'mod-row';
    const icon = a.action === 'ban' ? '🚫' : '⏱';
    const platformColor = PLATFORM_COLORS[a.platform] || 'var(--muted)';
    const detail = a.action === 'ban'
      ? 'permanent ban'
      : 'timeout ' + (a.duration ? a.duration + 's' : '');
    const ts = new Date(a.ts || Date.now());
    const p = n => String(n).padStart(2, '0');
    const tsStr = p(ts.getHours()) + ':' + p(ts.getMinutes()) + ':' + p(ts.getSeconds());
    row.innerHTML =
      '<span class="mod-row-icon">' + icon + '</span>' +
      '<div class="mod-row-body">' +
        '<span class="mod-row-user" style="color:' + platformColor + '">' + esc(a.username || '?') + '</span>' +
        '<span class="mod-row-detail"> · ' + detail + ' · ' + esc(a.platform || '?') + '</span>' +
      '</div>' +
      '<span class="mod-row-ts">' + tsStr + '</span>';
    return row;
  }

  function pushModAction(a) {
    if (!a || !a.username) return;
    const entry = { ...a, ts: a.ts || Date.now() };
    modLog.push(entry);
    if (modLog.length > MAX_MODLOG) modLog.splice(0, modLog.length - MAX_MODLOG);

    if (chatFilter === 'modlog') {
      const empty = chatFeed.querySelector('.chat-empty');
      if (empty) empty.remove();
      const atBottom = chatFeed.scrollHeight - chatFeed.scrollTop - chatFeed.clientHeight < 60;
      chatFeed.appendChild(buildModRow(entry));
      if (atBottom) chatFeed.scrollTop = chatFeed.scrollHeight;
    }
  }

  chatTabs.forEach(tab => {
    tab.addEventListener('click', () => {
      chatTabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      chatFilter = tab.dataset.feed;
      rerenderChat();
    });
  });

  // ── Chat column resize + collapse ────────────────────────────────────
  const chatColumn    = document.getElementById('chat-column');
  const chatResizeH   = document.getElementById('chat-resize-handle');
  const chatCollapseB = document.getElementById('chat-collapse-btn');
  const CHAT_W_KEY    = 'dash-chat-width';
  const CHAT_COLLAPSED_KEY = 'dash-chat-collapsed';
  const narrowLayout  = () => window.matchMedia('(max-width: 1100px)').matches;

  function chatIsCollapsed() { return chatColumn.classList.contains('collapsed'); }

  function applyChatWidth() {
    // Stacked (≤1100px) and collapsed layouts own their geometry — the
    // width var is ignored there thanks to CSS !important overrides.
    let saved = 380;
    try { saved = parseInt(localStorage.getItem(CHAT_W_KEY)) || 380; } catch {}
    const cap = Math.max(280, Math.min(760, Math.floor(window.innerWidth * 0.5)));
    chatColumn.style.setProperty('--chat-w', Math.max(280, Math.min(saved, cap)) + 'px');
  }
  applyChatWidth();
  window.addEventListener('resize', applyChatWidth);

  if (chatResizeH) {
    chatResizeH.addEventListener('mousedown', (e) => {
      if (narrowLayout() || chatIsCollapsed()) return;
      e.preventDefault();
      const startX = e.clientX;
      const startW = chatColumn.getBoundingClientRect().width;
      chatResizeH.classList.add('active');
      document.body.style.cursor = 'col-resize';

      function onMove(e) {
        const cap = Math.max(280, Math.min(760, Math.floor(window.innerWidth * 0.5)));
        const w = Math.max(280, Math.min(cap, startW + (startX - e.clientX)));
        chatColumn.style.setProperty('--chat-w', w + 'px');
      }
      function onUp() {
        chatResizeH.classList.remove('active');
        document.body.style.cursor = '';
        try {
          localStorage.setItem(CHAT_W_KEY, String(parseInt(chatColumn.getBoundingClientRect().width) || 380));
        } catch {}
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      }
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  if (chatCollapseB) {
    // Restore persisted collapsed state
    let collapsed = false;
    try { collapsed = localStorage.getItem(CHAT_COLLAPSED_KEY) === '1'; } catch {}
    chatColumn.classList.toggle('collapsed', collapsed);
    if (collapsed) chatCollapseB.style.transform = 'rotate(180deg)';

    chatCollapseB.addEventListener('click', () => {
      const now = chatColumn.classList.toggle('collapsed');
      try { localStorage.setItem(CHAT_COLLAPSED_KEY, now ? '1' : '0'); } catch {}
      if (!now) applyChatWidth();
      chatCollapseB.style.transform = now ? 'rotate(180deg)' : '';
    });
  }

  // '#7ec8ff' → '126,200,255' — lets badge styles derive their translucent
  // background/border from the tier colour the leveling plugin stamps.
  function hexToRgbTrio(hex) {
    const h = String(hex || '').replace('#', '');
    const n = parseInt(h.length === 3 ? h.replace(/./g, '$&$&') : h, 16);
    return (n >> 16) + ',' + ((n >> 8) & 255) + ',' + (n & 255);
  }

  // Live ban event (banned-users registry → widget-registry broadcast):
  // cross out and gray out the rows this viewer already has on screen, and
  // tag them with who issued the ban (payload.bannedBy).
  function markBannedInFeed(username, bannedBy) {
    const lower = String(username ?? '').toLowerCase();
    if (!lower) return;
    chatFeed.querySelectorAll('.chat-msg').forEach((row) => {
      if (row.dataset.username !== lower) return;
      row.classList.add('chat-msg--banned');
      appendBanMeta(row, bannedBy);
    });
  }

  // "banned by …" chip. One per row — a live ban event may land on rows that
  // already carried the chip from the server-side stamp.
  function appendBanMeta(row, bannedBy) {
    if (!row || row.querySelector('.chat-banmeta')) return;
    const meta = document.createElement('span');
    meta.className = 'chat-banmeta';
    meta.textContent = bannedBy ? 'banned by ' + bannedBy : 'banned';
    row.appendChild(meta);
  }

  // "deleted by user" chip (issue #24); one per row, like appendBanMeta.
  function appendDeleteMeta(row) {
    if (!row || row.querySelector('.chat-delmeta')) return;
    const meta = document.createElement('span');
    meta.className = 'chat-delmeta';
    meta.textContent = 'deleted by user';
    row.appendChild(meta);
  }

  // Live self-delete event: strike the one row matching messageId.
  function markDeletedInFeed(messageId) {
    if (messageId == null) return;
    chatFeed.querySelectorAll('.chat-msg').forEach((row) => {
      if (String(row.dataset.sourceId ?? '') !== String(messageId)) return;
      row.classList.add('chat-msg--deleted');
      appendDeleteMeta(row);
    });
  }

  function buildChatRow(msg) {
    const row = document.createElement('div');
    // Purple (first-ever) takes precedence over the orange this-stream banner
    // (issue #22) — a message is never styled as both.
    row.className = 'chat-msg' + (msg.firstTimer
      ? ' chat-msg--first-timer'
      : (msg.firstThisStream ? ' chat-msg--first-stream' : ''));
    // Banned viewers (banned-users registry) keep their history visible but
    // crossed out + grayed out; live ban events restyle existing rows via
    // markBannedInFeed below.
    if (msg.banned) {
      row.classList.add('chat-msg--banned');
      appendBanMeta(row, msg.bannedBy);
    }
    // Self-deleted message (issue #24) — struck out, with its own chip.
    if (msg.deletedByUser) {
      row.classList.add('chat-msg--deleted');
      appendDeleteMeta(row);
    }
    row.dataset.username = String(msg.username ?? '').toLowerCase();
    if (msg.sourceId != null) row.dataset.sourceId = String(msg.sourceId);

    // ── Supporter / mod / verified badges (issue #30, Twitch iconography) ──
    // Rendered LEFT of the username (same slot Twitch chat uses), before
    // the platform dot. Inline SVGs in Twitch's badge style:
    //   sub star (tier-coloured) · founder crown · broadcaster camera ·
    //   moderator sword · check.
    // YouTube members keep their own shield glyph. Colour comes from the
    // CSS class (currentColor), so the SVGs stay a single copy each.
    const badgeSvg = (label, paths) => {
      const el = document.createElement('span');
      el.className = label;
      el.innerHTML =
        '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' + paths + '</svg>';
      return el;
    };
    // Twitch sub star — an 8-point starburst (their subscriber badge shape).
    const SUB_STAR =
      '<path d="M8 0l1.2 2.6L11.5 1.3 11 4.3l3-.6-1.4 2.4 3 1.4-2.7 1.4 1.6 2.3-3-.4.2 3-2.4-1.6L8 15l-1.3-2.8-2.4 1.6.2-3-3 .4 1.6-2.3L.4 7.5l3-1.4L2 3.7l3 .6L4.5 1.3 6.8 2.6z"/>';
    // Founder crown (Twitch's founder badge is a crown over the star slot).
    const FOUNDER_CROWN =
      '<path d="M1.5 4l2.8 2L8 1.5 11.7 6l2.8-2-1 7.2a1.5 1.5 0 0 1-1.5 1.3H4a1.5 1.5 0 0 1-1.5-1.3zM4 13.6h8v1a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/>';
    // Broadcaster camera (gold, tier-3) — Twitch's broadcaster badge.
    const BROADCAST_CAM =
      '<path d="M10.5 5.5l3.2-1.8a.8.8 0 0 1 1.3.7v7.2a.8.8 0 0 1-1.3.7l-3.2-1.8V12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h7.5a1 1 0 0 1 1 1zM3 5v6h5.5V5z"/>';
    // Moderator sword (green), Twitch mod-badge silhouette.
    const MOD_SWORD =
      '<path d="M13.7 1.5l.8.8-6.2 6.2.9.9-1.5 1.5-.9-.9-2 2a1 1 0 0 1-1.4 0l-.5-.5-1.4 3 3-1.4-.5-.5a1 1 0 0 1 0-1.4l2-2-.9-.9L6.6 6l.9.9zM4.5 12.9l-.7.7a1.6 1.6 0 0 1-2.3-2.3l.7-.7z"/>';
    // Verified check (blue circle + tick), Twitch's verified badge.
    const VERIFIED_CHECK =
      '<path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0zm3.3 5.3a1 1 0 0 0-1.4 0L6.8 8.4 5.4 7a1 1 0 1 0-1.4 1.4l2.1 2.1a1 1 0 0 0 1.4 0l4.5-4.5a1 1 0 0 0 0-1.4z" fill-rule="evenodd"/>';
    // YouTube member shield.
    const YT_SHIELD =
      '<path d="M8 0l6 2.2v4.2c0 3.9-2.6 7.4-6 9.6-3.4-2.2-6-5.7-6-9.6V2.2zM8 2.4L3.8 3.9v2.6c0 2.8 1.7 5.4 4.2 7.1 2.5-1.7 4.2-4.3 4.2-7.1V3.9z" fill-rule="evenodd"/>';

    // The creator gets the broadcaster camera (tier-3 gold) INSTEAD of the
    // sub star — and the mod sword is suppressed for them (Twitch itself
    // never shows a broadcaster a mod badge; the camera already says it).
    if (msg.memberIsBroadcaster) {
      const bcBadge = badgeSvg('chat-member-badge tier-3', BROADCAST_CAM);
      bcBadge.title = 'Broadcaster — Tier 3';
      row.appendChild(bcBadge);
    } else if (msg.memberTier) {
      const memberBadge = badgeSvg(
        'chat-member-badge' + (msg.memberTier >= 2 ? ' tier-' + msg.memberTier : ''),
        msg.memberIsFounder ? FOUNDER_CROWN
          : (msg.platform === 'youtube' ? YT_SHIELD : SUB_STAR)
      );
      memberBadge.title = (msg.memberIsFounder ? 'Founder'
        : (msg.platform === 'youtube' ? 'Channel member' : 'Subscriber'))
        + ' — Tier ' + msg.memberTier;
      row.appendChild(memberBadge);
    }
    if (msg.memberIsMod && !msg.memberIsBroadcaster) {
      const modBadge = badgeSvg('chat-mod-badge', MOD_SWORD);
      modBadge.title = 'Moderator';
      row.appendChild(modBadge);
    }
    if (msg.memberIsVerified) {
      const verBadge = badgeSvg('chat-verified-badge', VERIFIED_CHECK);
      verBadge.title = 'Verified';
      row.appendChild(verBadge);
    }

    const dot = document.createElement('span');
    dot.className = 'chat-platform-dot ' + msg.platform;
    row.appendChild(dot);

    const nameBtn = document.createElement('button');
    nameBtn.className = 'chat-username';
    nameBtn.textContent = msg.username;
    // Paid messages (issue #29): animated rainbow gradient username — takes
    // precedence over any colour, supers are impossible to miss.
    // "!color rainbow" (issue #27): T3 supporters may CHOOSE rainbow as
    // their permanent colour — same animated gradient, any message.
    const rainbow = msg.paid || msg.color === 'rainbow';
    if (rainbow) nameBtn.classList.add('paid-rainbow');
    // Granted gradient ('grad:<name>', streamer-gifted via the plugin map):
    // same clip+slide treatment; stops come from window.__pmGrads (baked
    // into the page source from user-colors at build time).
    const gcss = (!rainbow && typeof msg.color === 'string' && msg.color.slice(0, 5) === 'grad:')
      ? __pmGradCss(msg.color) : null;
    if (gcss) { nameBtn.classList.add('grad-name'); nameBtn.style.cssText = gcss; }
    const nameColor = rainbow || gcss ? null : (msg.firstTimer
      ? '#b084ff'
      : (msg.firstThisStream
        ? '#ffab5e'
        : (msg.color || PLATFORM_COLORS[msg.platform] || '#ffffff')));
    if (nameColor) nameBtn.style.color = nameColor;
    nameBtn.addEventListener('click', () => openModModal(msg.username, msg.platform));
    row.appendChild(nameBtn);

    // Tier-2+ member highlight (issue #28): red row tint, no text badge —
    // the supporter icon (left of the name) already conveys membership.
    // Dashboard-only (the OBS overlay stays untinted — the tint washed out
    // its animated rainbow usernames).
    if (msg.memberTier >= 2) row.classList.add('chat-msg--member-t2');
    // Paid row edge (issue #29).
    if (msg.paid) row.classList.add('chat-msg--paid');

    // Level badge (leveling plugin stamps msg.level + msg.levelColor) — sits
    // between the username and the message separator. The colour climbs the
    // leveling tier ladder (gray → light blue → green → blue → orange → red
    // at L100+); the CSS class keeps the legacy gold as a fallback for any
    // message that arrives without a stamped colour.
    if (msg.level != null) {
      const levelBadge = document.createElement('span');
      levelBadge.className = 'chat-level-badge';
      levelBadge.textContent = 'Lv ' + msg.level;
      if (msg.levelColor) {
        const rgb = hexToRgbTrio(msg.levelColor);
        levelBadge.style.cssText = 'color:' + msg.levelColor +
          ';background:rgba(' + rgb + ',0.10)' +
          ';border:1px solid rgba(' + rgb + ',0.35)';
      }
      row.appendChild(levelBadge);
    }

    const sep = document.createElement('span');
    sep.className = 'chat-sep';
    sep.textContent = ':';
    row.appendChild(sep);

    const text = document.createElement('span');
    text.className = 'chat-text';
    if (Array.isArray(msg.segments) && msg.segments.length) {
      for (const seg of msg.segments) {
        if (seg.type === 'emote') {
          const img = document.createElement('img');
          img.src = seg.url; img.alt = seg.alt || '';
          img.style.cssText = 'height:1.3em;vertical-align:middle;margin:0 1px';
          text.appendChild(img);
        } else {
          text.appendChild(document.createTextNode(seg.text));
        }
      }
    } else {
      text.textContent = msg.message;
    }
    row.appendChild(text);

    if (msg.firstTimer) {
      const badge = document.createElement('span');
      badge.className = 'chat-first-timer-badge';
      badge.textContent = '✦ first chat';
      row.appendChild(badge);
    } else if (msg.firstThisStream) {
      // Orange banner (issue #22) — first message of THIS stream from a
      // returning chatter. Dashboard-only by design.
      const badge = document.createElement('span');
      badge.className = 'chat-first-stream-badge';
      badge.textContent = '✦ first this stream';
      row.appendChild(badge);
    }

    return row;
  }

  function buildEventRow(ev) {
    const row = document.createElement('div');
    row.className = 'stream-event-row';
    const color = EVENT_COLORS[ev.type] || 'var(--muted)';
    const icon  = EVENT_ICONS[ev.type]  || '📡';
    row.innerHTML =
      '<span class="stream-event-icon">' + icon + '</span>' +
      '<div class="stream-event-body">' +
        '<div style="display:flex;align-items:baseline;gap:6px;flex-wrap:wrap">' +
          '<span class="stream-event-name" style="color:' + color + '">' + esc(ev.username || 'anonymous') + '</span>' +
          '<span class="stream-event-label">' + esc(ev.label) + '</span>' +
        '</div>' +
        (ev.detail ? '<div class="stream-event-detail">' + esc(ev.detail) + '</div>' : '') +
      '</div>' +
      '<span class="stream-event-ts">' + esc(ev.ts) + '</span>';
    return row;
  }

  function pushStreamEvents(events) {
    if (!Array.isArray(events) || !events.length) return;

    // events from the widget arrive newest-first; reverse to get chronological order for appending
    const incoming = [...events].reverse();

    // Deduplicate by ts+type+username key (no stable id on events)
    const newEvents = [];
    for (const ev of incoming) {
      const key = ev.ts + '|' + ev.type + '|' + (ev.username || '');
      if (!streamEvents.find(x => x._key === key)) {
        // Derive a numeric sort id from the HH:MM:SS timestamp so events
        // interleave correctly with chat messages in the combined feed.
        const parts = (ev.ts || '00:00:00').split(':').map(Number);
        const sortId = (parts[0] * 3600 + parts[1] * 60 + (parts[2] || 0)) * 1000;
        const entry = { ...ev, _key: key, id: sortId, _isEvent: true };
        streamEvents.push(entry);
        newEvents.push(entry);
      }
    }

    // Keep newest MAX_EVENTS entries (array is chronological, so trim from front)
    if (streamEvents.length > MAX_EVENTS) streamEvents.splice(0, streamEvents.length - MAX_EVENTS);

    // Also insert new events into the combined feed and keep it sorted
    for (const entry of newEvents) {
      if (!allMessages.combined.find(x => x._key === entry._key)) {
        allMessages.combined.push(entry);
      }
    }
    if (allMessages.combined.length > MAX_CHAT) allMessages.combined.splice(0, allMessages.combined.length - MAX_CHAT);
    allMessages.combined.sort((a, b) => a.id - b.id);

    if (chatFilter === 'events') {
      rerenderChat();
      return;
    }

    // If on the All tab, append new event rows live (without full rebuild)
    if (chatFilter === 'combined') {
      const empty = chatFeed.querySelector('.chat-empty');
      if (empty) empty.remove();

      const atBottom = chatFeed.scrollHeight - chatFeed.scrollTop - chatFeed.clientHeight < 60;

      for (const entry of newEvents) {
        if (!renderedIds.has(entry._key)) {
          chatFeed.appendChild(buildEventRow(entry));
          renderedIds.add(entry._key);
        }
      }

      while (chatFeed.children.length > MAX_CHAT) chatFeed.removeChild(chatFeed.firstChild);
      if (atBottom) chatFeed.scrollTop = chatFeed.scrollHeight;
    }
  }

  // Tracks which message ids are currently rendered in the feed
  const renderedIds = new Set();

  function rerenderChat() {
    // Full rebuild — used when switching tabs
    renderedIds.clear();
    chatFeed.innerHTML = '';

    if (chatFilter === 'modlog') {
      if (!modLog.length) {
        chatFeed.innerHTML = '<div class="chat-empty">No moderation actions yet</div>';
        return;
      }
      // Newest first
      const toShow = [...modLog].reverse();
      for (const a of toShow) chatFeed.appendChild(buildModRow(a));
      chatFeed.scrollTop = chatFeed.scrollHeight;
      return;
    }

    if (chatFilter === 'events') {
      if (!streamEvents.length) {
        chatFeed.innerHTML = '<div class="chat-empty">No events yet</div>';
        return;
      }
      // Show newest first
      const toShow = [...streamEvents].reverse();
      for (const ev of toShow) chatFeed.appendChild(buildEventRow(ev));
      chatFeed.scrollTop = chatFeed.scrollHeight;
      return;
    }

    const msgs = allMessages[chatFilter] || [];
    if (!msgs.length) {
      chatFeed.innerHTML = '<div class="chat-empty">No messages yet</div>';
      return;
    }
    for (const m of msgs) {
      if (m._isEvent) {
        chatFeed.appendChild(buildEventRow(m));
        renderedIds.add(m._key);
      } else {
        chatFeed.appendChild(buildChatRow(m));
        renderedIds.add(m.id);
      }
    }
    chatFeed.scrollTop = chatFeed.scrollHeight;
  }

  function pushChatMessages(platform, messages) {
    const list = allMessages[platform];

    for (const m of messages) {
      if (m.dashboardSuppress) continue;
      if (!list.find(x => x.id === m.id)) {
        list.push(m);
        if (platform !== 'combined') {
          if (!allMessages.combined.find(x => x.id === m.id)) {
            allMessages.combined.push(m);
          }
        }
      }
    }

    // Trim
    if (list.length > MAX_CHAT) list.splice(0, list.length - MAX_CHAT);
    if (allMessages.combined.length > MAX_CHAT) allMessages.combined.splice(0, allMessages.combined.length - MAX_CHAT);
    allMessages.combined.sort((a, b) => a.id - b.id);

    // Only append messages that belong to the currently active tab
    const toAppend = messages.filter(m => {
      if (m.dashboardSuppress) return false;
      if (m._isEvent) return false;          // events have their own append path
      if (renderedIds.has(m.id)) return false;
      if (chatFilter === 'combined') return true;
      return m.platform === chatFilter;
    });

    if (!toAppend.length) return;

    // Remove the 'no messages' placeholder if present
    const empty = chatFeed.querySelector('.chat-empty');
    if (empty) empty.remove();

    const atBottom = chatFeed.scrollHeight - chatFeed.scrollTop - chatFeed.clientHeight < 60;

    for (const m of toAppend) {
      chatFeed.appendChild(buildChatRow(m));
      renderedIds.add(m.id);
    }

    // Trim excess DOM nodes from the top
    while (chatFeed.children.length > MAX_CHAT) chatFeed.removeChild(chatFeed.firstChild);

    if (atBottom) chatFeed.scrollTop = chatFeed.scrollHeight;
  }

  // Handle SSE widget updates that carry chat data
  const CHAT_SECTION_IDS = {
    'chat-overlay-youtube':  'youtube',
    'chat-overlay-twitch':   'twitch',
    'chat-overlay-combined': 'combined',
  };

  // ── Log console ──────────────────────────────────────────────────────────
  const logFeed    = document.getElementById('log-feed');
  const logClear   = document.getElementById('log-clear');
  const logConsole = document.getElementById('log-console');
  const logResize  = document.getElementById('log-resize');

  function addLogEntry(entry) {
    const atBottom = logFeed.scrollHeight - logFeed.scrollTop - logFeed.clientHeight < 40;
    const row = document.createElement('div');
    row.className = 'log-entry ' + (entry.level || 'info');
    const ts = new Date(entry.ts);
    const pad = n => String(n).padStart(2, '0');
    const timeStr = pad(ts.getHours()) + ':' + pad(ts.getMinutes()) + ':' + pad(ts.getSeconds());
    row.innerHTML =
      '<span class="log-ts">' + timeStr + '</span>' +
      '<span class="log-lvl">[' + (entry.level || 'info').toUpperCase().padEnd(5) + ']</span>' +
      '<span class="log-msg">' + esc(entry.message) + '</span>';
    logFeed.appendChild(row);
    // Cap at 500 entries
    while (logFeed.children.length > 500) logFeed.removeChild(logFeed.firstChild);
    if (atBottom) logFeed.scrollTop = logFeed.scrollHeight;
  }

  logClear.addEventListener('click', () => { logFeed.innerHTML = ''; });

  // Resizable console (drag the top border)
  let resizing = false, resizeStartY = 0, resizeStartH = 0;
  logResize.addEventListener('mousedown', (e) => {
    resizing     = true;
    resizeStartY = e.clientY;
    resizeStartH = logConsole.offsetHeight;
    document.body.style.cursor = 'ns-resize';
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!resizing) return;
    const delta = resizeStartY - e.clientY;
    logConsole.style.height = Math.max(80, Math.min(600, resizeStartH + delta)) + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (!resizing) return;
    resizing = false;
    document.body.style.cursor = '';
  });

  // ── Console show/hide toggle ─────────────────────────────────────────────
  // ── Fullscreen Plugin Map (issue #39 follow-up) ─────────────────────────
  // Header button → fullscreen overlay. NOT a widget: the graph streams in
  // over SSE ('plugin-map' events), the overlay renders it with D3 v7
  // (loaded lazily from CDN; radial fallback if offline). Node size =
  // relationship count; edge width/count = how many ways two nodes relate;
  // clicking a node opens commands + editable config knobs (persisted to
  // plugin-config.json server-side via the set-plugin-config action).
  const pmfs         = document.getElementById('pmfs');
  const pmfsSvg      = document.getElementById('pmfs-svg');
  const pmfsSub      = document.getElementById('pmfs-sub');
  const pmfsFilter   = document.getElementById('pmfs-filter');
  const pmfsDetails  = document.getElementById('pmfs-details');
  const pmfsTooltip  = document.getElementById('pmfs-tooltip');
  const pmfsBtn      = document.getElementById('plugin-map-btn');
  // Synthetic anchor ids ONLY — never a real plugin id. 'discord' used to be
  // listed here, which rendered the (very real, toggleable) discord plugin as
  // a hollow core node: once it was disabled and the bot restarted,
  // loadPlugins() no longer listed it, clicking it said "Core node — click a
  // plugin for details." and there was no Enable button anywhere. The core
  // anchors are the non-plugin hubs chat / pipeline / queue.
  const PM_CORE_IDS  = new Set(['chat', 'pipeline', 'queue']);
  // Runtime context hubs (connection-mapping follow-up): real modules in the
  // init context that plugins declare deps on via contextDeps, plus the
  // surface hubs (overlay = OBS pages/sections, dashboard = widget actions).
  // They render like core anchors (hollow, dark) because they're not
  // toggleable plugins — but they are real data sources, so deps point AT
  // them.
  const PM_HUB_IDS   = new Set(['twitch', 'youtube', 'streamInfo', 'overlay', 'dashboard']);

  let pmGraph = null;        // latest SSE graph payload
  let pmSim   = null;        // d3 force simulation
  let pmD3    = null;        // loaded d3 namespace
  let pmSelected = null;     // currently focused node id
  let pmFilterText = '';

  // Graph rendering is size-dependent: only run while the overlay is open.
  function pmIsOpen() { return pmfs.classList.contains('open'); }

  // Lazy-load D3 v7 from CDN once; resolve to null when unreachable so the
  // radial fallback layout takes over. Promise cached — repeated opens and
  // SSE refreshes reuse it.
  let pmD3Promise = null;
  function pmLoadD3() {
    if (pmD3Promise) return pmD3Promise;
    pmD3Promise = new Promise((resolve) => {
      if (window.d3) return resolve(window.d3);
      const t = setTimeout(() => resolve(null), 8000); // give up → fallback
      const sc = document.createElement('script');
      sc.src = 'https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js';
      sc.onload = () => { clearTimeout(t); resolve(window.d3 || null); };
      sc.onerror = () => { clearTimeout(t); resolve(null); };
      document.head.appendChild(sc);
    });
    return pmD3Promise;
  }

  function pmOpen() {
    pmfs.classList.add('open');
    document.querySelector('.topbar').classList.add('pmfs-open'); // header stays above + clickable
    pmDraw();
  }
  function pmClose() {
    pmfs.classList.remove('open');
    document.querySelector('.topbar').classList.remove('pmfs-open');
    pmStopSim();
    pmViz = null;       // the loop's guards fail on the next tick
    pmParticleGen++;    // and the generation bump makes it explicit
    pmfsTooltip.style.display = 'none';
  }

  function pmStopSim() {
    if (pmSim) { pmSim.stop(); pmSim = null; }
  }

  // Nodes: plugins + the synthetic core ids actually referenced by edges.
  function pmGraphModel() {
    if (!pmGraph) return { nodes: [], links: [] };
    const nodes = new Map();
    for (const p of pmGraph.plugins) {
      nodes.set(p.id, {
        id: p.id, label: p.id, plugin: p,
        degree: p.degree || 0, enabled: p.enabled, core: false,
        // Follow-up: red when the plugin exposes tunable config knobs,
        // orange when it doesn't (fill applied in pmBuildDom).
        hasKnobs: (p.knobCount ?? ((pmGraph.knobs?.[p.id]) ?? []).length) > 0,
      });
    }
    const links = [];
    for (const e of pmGraph.edges) {
      for (const end of [e.from, e.to]) {
        if (!nodes.has(end)) nodes.set(end, { id: end, label: end, degree: e.count, enabled: true, core: PM_CORE_IDS.has(end) || PM_HUB_IDS.has(end) });
      }
      // "optional" (bundled): every relation in this edge is a dep the
      // source plugin degrades gracefully without — drawn dashed so the
      // map distinguishes hard wiring from best-effort usage.
      links.push({ source: e.from, target: e.to, count: e.count, flow: e.flow || 'pipeline', kinds: e.kinds, optional: e.optional === true });
      // Degrees for synthetic nodes accumulate across their edges.
      if (!PM_CORE_IDS.has(e.from) && !pmGraph.plugins.some(p => p.id === e.from)) {
        const n = nodes.get(e.from); n.degree = (n.degree || 0);
      }
    }
    return { nodes: [...nodes.values()], links };
  }

  // Draw the whole graph: positions restart each open/refresh, but that's
  // fine — the overlay is a "pull it up, mess around, close it" surface.
  // ── Rendering architecture (stutter fix) ────────────────────────────────
  // The old renderer wiped + rebuilt the whole SVG on EVERY force tick
  // (re-creating ~130 elements and their listeners 60×/s) and ran a
  // 160-tick synchronous warm-up that froze the main thread — hence the
  // stutter. Now: build the DOM ONCE per graph, then ticks only update
  // x/y/transform attributes; pan/zoom live on a separate <g> that never
  // gets rebuilt; d3.zoom handles cursor-anchored smooth zooming.

  let pmRoot = null;         // <g> under <svg>: zoom/pan transform lives here
  let pmViz   = null;         // <g> inside root: nodes + edges live here
  let pmNodeEls = new Map();  // node id → <g> (for attribute-only updates)
  let pmEdgeEls = [];         // [{ line, labelEl, particleEls, s, t, count, flow }]
  let pmZoomBehavior = null;  // d3.zoom instance (survives redraws)
  let pmCurTransform = { k: 1, x: 0, y: 0 };
  let pmLayoutDone = false;   // first settled layout → record "home" transform
  let pmParticleGen = 0;          // generation token: only the newest rAF chain lives

  // Build/rebuild the static DOM for a graph, then start the sim.
  // Called on open, on SSE refresh, on Relayout. NOT called per tick.
  function pmDraw() {
    if (!pmIsOpen() || !pmGraph) return;
    const { nodes, links } = pmGraphModel();
    const w = pmfsSvg.clientWidth  || 800;
    const h = pmfsSvg.clientHeight || 600;
    if (!nodes.length) { pmfsSub.textContent = 'no plugins loaded'; return; }

    pmLoadD3().then((d3) => {
      if (!pmIsOpen()) return;
      pmD3 = d3;
      pmBuildDom(nodes, links, w, h);
      if (d3) pmDrawForce(nodes, links, w, h, d3);
      else pmDrawRadial(nodes, links, w, h);
    });
  }

  // Create the SVG structure once per draw. Positions come from the node/link
  // objects themselves — ticks and drag only mutate those + attributes.
  function pmBuildDom(nodes, links, w, h) {
    const esc = (window.__pmEsc = window.__pmEsc || (s => String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',"'":'&#39;' }[c]))));
    const svgNs = 'http://www.w3.org/2000/svg';
    pmfsSvg.innerHTML = '';
    pmNodeEls = new Map();
    pmEdgeEls = [];

    pmRoot = document.createElementNS(svgNs, 'g');   // zoom/pan transform
    pmViz  = document.createElementNS(svgNs, 'g');   // graph geometry
    pmRoot.appendChild(pmViz);
    pmfsSvg.appendChild(pmRoot);

    const byId = new Map(nodes.map(n => [n.id, n]));
    const maxDeg = Math.max(1, ...nodes.map(n => n.degree));

    // Edges first (drawn under nodes). One <line> + one count label +
    // flow particles per bundle. Particle count = related-ways, capped so a
    // hub edge doesn't spawn 20 dots.
    for (const l of links) {
      const s = typeof l.source === 'object' ? l.source : byId.get(l.source);
      const t = typeof l.target === 'object' ? l.target : byId.get(l.target);
      if (!s || !t) continue;
      const flow = l.flow || 'pipeline';
      const line = document.createElementNS(svgNs, 'line');
      line.setAttribute('class', 'pmfs-edge pmfs-flow-' + flow + (l.optional ? ' pmfs-edge-optional' : ''));
      line.setAttribute('stroke-width', Math.min(1 + (l.count || 1) * 0.9, 7));
      pmViz.appendChild(line);

      let labelEl = null;
      if ((l.count || 1) > 1) {
        labelEl = document.createElementNS(svgNs, 'text');
        labelEl.setAttribute('class', 'pmfs-edge-label');
        labelEl.textContent = '×' + l.count;
        pmViz.appendChild(labelEl);
      }

      const nParts = Math.min(l.count || 1, 4);
      const particleEls = [];
      for (let i = 0; i < nParts; i++) {
        const c = document.createElementNS(svgNs, 'circle');
        c.setAttribute('class', 'pmfs-particle pmfs-flow-' + flow);
        c.setAttribute('r', 2.5);
        c.dataset.phase = String(i / nParts); // stagger along the edge
        pmViz.appendChild(c);
        particleEls.push(c);
      }

      line.addEventListener('mousemove', (ev) => {
        pmShowTooltip(ev, '<b>' + esc(s.id) + ' → ' + esc(t.id) + '</b><br>' +
          l.kinds.map(k => esc(k.count + '× ' + k.label)).join('<br>') +
          (l.optional ? '<br><i>optional — degrades without it</i>' : ''));
      });
      line.addEventListener('mouseleave', pmHideTooltip);
      pmEdgeEls.push({ line, labelEl, particleEls, s, t, count: l.count || 1, flow, optional: l.optional === true });
    }

    // Nodes: circle sized by degree + label + hover/click.
    // Follow-up coloring: plugins with tunable config knobs fill RED,
    // plugins without fill ORANGE (core nodes stay hollow dark; disabled
    // plugins stay transparent). The class carries the state for CSS/tests
    // too — keep it in sync with the fill attribute.
    for (const n of nodes) {
      n.r = n.core ? 10 + 6 * (n.degree / maxDeg) : 7 + 13 * (n.degree / maxDeg);
      const g = document.createElementNS(svgNs, 'g');
      g.setAttribute('class', 'pmfs-node' +
        (!n.core && n.hasKnobs ? ' has-knobs' : '') +
        (!n.core && !n.hasKnobs ? ' no-knobs' : '') +
        (n.core ? ' core' : ''));
      const c = document.createElementNS(svgNs, 'circle');
      c.setAttribute('r', n.r || 8);
      c.setAttribute('fill',
        n.core ? 'var(--bg)'
        : (n.enabled === false ? 'transparent'
          : (n.hasKnobs ? 'var(--accent)' : '#fb8c00')));
      c.setAttribute('stroke', n.enabled === false ? 'var(--muted)' : 'var(--border)');
      c.setAttribute('stroke-width', '1.5');
      g.appendChild(c);
      // Role glyphs under the name: ▸ message pipeline · ⌘ slash commands ·
      // ⚙ config knobs · ✕ disabled — the panel data without the panel.
      const marks = [];
      if (!n.core) {
        if (n.plugin?.hasProcessMessage) marks.push('▸');
        if ((n.plugin?.commands ?? 0) > 0) marks.push('⌘' + n.plugin.commands);
        if (n.hasKnobs) marks.push('⚙');
        if (n.enabled === false) marks.push('✕');
      }
      const tx = document.createElementNS(svgNs, 'text');
      tx.setAttribute('y', (n.r || 8) + 11);
      tx.textContent = n.id + (marks.length ? '  ' + marks.join(' ') : '');
      g.appendChild(tx);
      g.addEventListener('mousemove', (ev) => {
        const rels = n.plugin?.relations ?? [];
        pmShowTooltip(ev, '<b>' + esc(n.id) + '</b>' +
          (rels.length ? '<br>' + rels.slice(0, 6).map(r => esc(r.count + '× ' + r.label)).join('<br>') : ''));
      });
      g.addEventListener('mouseleave', pmHideTooltip);
      g.addEventListener('click', (ev) => { ev.stopPropagation(); pmSelect(n.id); });
      pmViz.appendChild(g);
      pmNodeEls.set(n.id, { g, node: n });
    }

    pmApplyDim();       // selection/filter classes
    pmUpdatePositions(); // initial coordinates into the DOM

    // Pan/zoom: d3.zoom translates ONLY pmRoot — the graph DOM inside is
    // untouched, so zoom/pan costs one transform update (cheap, smooth).
    if (pmD3) {
      pmZoomBehavior = pmD3.zoom()
        .scaleExtent([0.15, 4])
        .filter((ev) => !ev.ctrlKey) // plain wheel zooms; ctrl+wheel lets the browser page-zoom through
        .on('zoom', (ev) => {
          pmCurTransform = ev.transform;
          pmRoot.setAttribute('transform',
            'translate(' + ev.transform.x + ',' + ev.transform.y + ') scale(' + ev.transform.k + ')');
        });
      pmD3.select(pmfsSvg).call(pmZoomBehavior);
      if (!pmLayoutDone) {
        // Home view = identity; d3.zoom starts there anyway.
        pmCurTransform = { k: 1, x: 0, y: 0 };
        pmLayoutDone = true;
      }
    } else {
      pmFallbackPan(); // no D3: manual pan + cursor-anchored wheel zoom
    }
  }

  // Cursor-anchored zoom without D3: keep the point under the mouse glued
  // by solving translate' = p - k'·(p - t)/k. Used by the radial fallback.
  function pmFallbackPan() {
    let pan = { x: 0, y: 0 }, k = 1;
    const apply = () => pmRoot.setAttribute('transform', 'translate(' + pan.x + ',' + pan.y + ') scale(' + k + ')');
    let dragging = false, lx = 0, ly = 0, moved = 0;
    pmfsSvg.onmousedown = (ev) => {
      if (ev.target === pmfsSvg || ev.target === pmViz) {
        dragging = true; moved = 0; lx = ev.clientX; ly = ev.clientY;
      }
    };
    window.addEventListener('mouseup', () => { dragging = false; });
    pmfsSvg.onmousemove = (ev) => {
      if (!dragging) return;
      const dx = ev.clientX - lx, dy = ev.clientY - ly;
      moved += Math.abs(dx) + Math.abs(dy);
      pan.x += dx; pan.y += dy; lx = ev.clientX; ly = ev.clientY;
      pmCurTransform = { k, x: pan.x, y: pan.y };
      apply();
    };
    pmfsSvg.onwheel = (ev) => {
      ev.preventDefault();
      const rect = pmfsSvg.getBoundingClientRect();
      const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
      const f = ev.deltaY < 0 ? 1.15 : 0.87;
      const nk = Math.max(0.15, Math.min(4, k * f));
      pan.x = mx - (mx - pan.x) * (nk / k);
      pan.y = my - (my - pan.y) * (nk / k);
      k = nk;
      pmCurTransform = { k, x: pan.x, y: pan.y };
      apply();
    };
    // Background click deselects (and distinguishes a drag from a click).
    pmfsSvg.onclick = (ev) => {
      if ((ev.target === pmfsSvg || ev.target === pmViz) && moved < 6) pmDeselect();
    };
  }

  // Attribute-only FULL position update — the sim-tick / drag path. No
  // innerHTML, no createElement, no listener churn: geometry attributes only.
  function pmUpdatePositions() {
    for (const { g, node: n } of pmNodeEls.values()) {
      g.setAttribute('transform', 'translate(' + n.x + ',' + n.y + ')');
    }
    for (const e of pmEdgeEls) {
      const { s, t } = e;
      e.line.setAttribute('x1', s.x); e.line.setAttribute('y1', s.y);
      e.line.setAttribute('x2', t.x); e.line.setAttribute('y2', t.y);
      if (e.labelEl) {
        e.labelEl.setAttribute('x', (s.x + t.x) / 2);
        e.labelEl.setAttribute('y', (s.y + t.y) / 2 - 4);
      }
    }
    pmUpdateParticles();
  }

  // Particle-only update — the steady-state rAF path. Once the sim has
  // settled (and nothing is being dragged) the graph geometry is frozen and
  // only the flow dots move; updating 68 particles costs ~200 attr writes
  // vs ~650 for the whole graph, keeping idle CPU (and the frame budget) low.
  function pmUpdateParticles() {
    const now = performance.now();
    for (const e of pmEdgeEls) {
      const { s, t } = e;
      const speed = 14; // px per second along the edge
      const len = Math.hypot(t.x - s.x, t.y - s.y) || 1;
      const loopMs = (len / speed) * 1000;
      for (const c of e.particleEls) {
        const ph = Number(c.dataset.phase);
        const p = ((now / loopMs + ph) % 1 + 1) % 1;
        c.setAttribute('cx', s.x + (t.x - s.x) * p);
        c.setAttribute('cy', s.y + (t.y - s.y) * p);
        // fade in/out at the ends so dots don't pop (1-decimal precision —
        // also keeps the DOM attr string short and the write cheap)
        const op = (Math.sin(p * Math.PI) * 0.9).toFixed(1);
        if (c.dataset.op !== op) { c.dataset.op = op; c.setAttribute('opacity', op); }
      }
    }
  }

  // Steady-state animation loop: while the sim is running, its own tick
  // handler does the full update; this rAF loop only advances particles.
  // SINGLE instance — pmDraw runs on every open/SSE-refresh/relayout and a
  // loop-per-draw would stack N concurrent loops writing the same attrs N
  // times per frame (the exact stutter feedback the follow-up reported).
  const PM_PARTICLE_FRAME_MS = 33; // ~30fps: flow direction reads fine at
  // 30fps, and painting 68 moving dots every single frame cost a whole
  // frame budget on GPU-less setups (measured: 33ms p95 spikes that
  // vanished the moment the dots were display:none'd).
  function pmParticleLoop(gen, lastAt) {
    // Stale chain (superseded by a newer draw/close): die silently. The
    // boolean version had a race — a close's pending tick cleared the flag
    // AFTER a reopen started a fresh loop, killing it.
    if (gen !== pmParticleGen || !pmIsOpen() || !pmViz) return;
    requestAnimationFrame((t) => {
      if (gen !== pmParticleGen) return;
      if (t - (lastAt || 0) >= PM_PARTICLE_FRAME_MS) {
        pmUpdateParticles();
        pmParticleLoop(gen, t);
      } else {
        pmParticleLoop(gen, lastAt);
      }
    });
  }
  function pmEnsureParticleLoop() {
    if (!pmIsOpen()) return;
    pmParticleGen++;                    // any previous chain is now stale
    const gen = pmParticleGen;
    requestAnimationFrame((t) => pmParticleLoop(gen, t));
  }

  function pmShowTooltip(ev, html) {
    const rect = pmfsSvg.getBoundingClientRect();
    pmfsTooltip.style.display = 'block';
    pmfsTooltip.style.left = Math.min(ev.clientX - rect.left + 14, rect.width - 290) + 'px';
    pmfsTooltip.style.top  = (ev.clientY - rect.top + 12) + 'px';
    pmfsTooltip.innerHTML = html;
  }
  function pmHideTooltip() { pmfsTooltip.style.display = 'none'; }

  // Selection/dim classes without touching geometry. Any filter/selection
  // change reuses this — the graph stays put (no relayout-on-select).
  function pmApplyDim() {
    for (const [id, { g }] of pmNodeEls) {
      const filterMatch = !pmFilterText || id.toLowerCase().includes(pmFilterText);
      const inSpotlight = !pmSelected || id === pmSelected;
      g.classList.toggle('dim', pmFilterText ? !filterMatch : !inSpotlight);
    }
    for (const e of pmEdgeEls) {
      const isHot = pmSelected && (e.s.id === pmSelected || e.t.id === pmSelected);
      e.line.classList.toggle('hot', !!isHot);
      e.line.classList.toggle('dim', !!pmSelected && !isHot);
      e.particleEls.forEach(c => {
        c.style.display = (!pmSelected || isHot) ? '' : 'none';
      });
    }
  }

  // Clicking a node selects it; clicking empty canvas DEselects (and lets
  // the backdrop close handle only true outside-the-map clicks).
  function pmDeselect() {
    pmSelected = null;
    pmfsDetails.innerHTML = '<div class="pmfs-details-empty">Click a plugin node to inspect it.</div>';
    pmApplyDim();
  }

  // Deterministic radial fallback (offline / CDN unreachable).
  function pmDrawRadial(nodes, links, w, h) {
    pmStopSim();
    const cx = w / 2, cy = h / 2;
    const maxDeg = Math.max(1, ...nodes.map(n => n.degree));
    nodes.sort((a, b) => b.degree - a.degree);
    const R = Math.min(w, h) * 0.42;
    nodes.forEach((n, i) => {
      const ring = n.core ? 0.08 : (0.3 + 0.7 * (1 - n.degree / maxDeg));
      const ang  = (i / nodes.length) * Math.PI * 2;
      n.x = cx + Math.cos(ang) * R * (0.25 + ring);
      n.y = cy + Math.sin(ang) * R * (0.25 + ring);
    });
    pmUpdatePositions();
    pmEnsureParticleLoop();
    pmfsSub.innerHTML = pmStatsHtml() + ' <span style="opacity:.6">(radial fallback — D3 CDN unreachable)</span>';
  }

  // D3 force layout: ticks only mutate node.x/y and call pmUpdatePositions —
  // the DOM tree is built once, so ticks are attribute writes, not rebuilds.
  function pmDrawForce(nodes, links, w, h, d3) {
    pmStopSim();
    const byId = new Map(nodes.map(n => [n.id, n]));
    const simLinks = links.map(l => {
      const s = byId.get(typeof l.source === 'object' ? l.source.id : l.source);
      const t = byId.get(typeof l.target === 'object' ? l.target.id : l.target);
      return { ...l, source: s ?? l.source, target: t ?? l.target };
    });
    nodes.forEach((n, i) => {
      if (!Number.isFinite(n.x)) n.x = w / 2 + Math.sin(i * 2.4) * w * 0.3;
      if (!Number.isFinite(n.y)) n.y = h / 2 + Math.cos(i * 2.4) * h * 0.3;
    });

    pmSim = d3.forceSimulation(nodes)
      .force('link', d3.forceLink(simLinks).id(d => d.id).distance(l => 90 + 80 / Math.max(1, l.count)).strength(0.35))
      .force('charge', d3.forceManyBody().strength(-260))
      .force('center', d3.forceCenter(w / 2, h / 2))
      .force('collide', d3.forceCollide().radius(d => (d.r || 8) + 22))
      .on('tick', pmUpdatePositions);
    // Warm up a LITTLE (16 ticks) so the initial frame isn't a hairball,
    // then let it settle live — the old 160-tick sync loop froze the UI.
    pmSim.stop();
    for (let i = 0; i < 16; i++) pmSim.tick();
    pmUpdatePositions();
    pmSim.restart();
    // Freeze after settling so an idle map costs nothing; the particle loop
    // keeps running (it's rAF-driven and cheap).
    setTimeout(() => { if (pmSim) pmSim.stop(); }, 4000);

    // Node dragging: pinch a node and the layout reacts — d3.drag mutates
    // n.x/n.y, fixes the node during drag, releases it after.
    const drag = d3.drag()
      .on('start', (ev, d) => {
        if (!ev.active) pmSim?.alphaTarget(0.3).restart();
        ev.subject.fx = ev.subject.x; ev.subject.fy = ev.subject.y;
      })
      .on('drag', (ev, d) => { ev.subject.fx = ev.x; ev.subject.fy = ev.y; pmUpdatePositions(); })
      .on('end', (ev, d) => {
        if (!ev.active) pmSim?.alphaTarget(0);
        ev.subject.fx = null; ev.subject.fy = null;
      });
    for (const { g } of pmNodeEls.values()) drag(pmD3.select(g));

    pmEnsureParticleLoop();
    pmfsSub.innerHTML = pmStatsHtml();
  }

  // At-a-glance header summary from the graph payload's stats block:
  // enabled/total · pipeline stages · total relations · per-flow counts.
  function pmStatsHtml() {
    const s = pmGraph?.stats;
    if (!s) {
      const n = pmGraph?.plugins.length ?? 0;
      const on = pmGraph?.plugins.filter(p => p.enabled).length ?? 0;
      return on + '/' + n + ' on';
    }
    const flows = Object.entries(s.flows ?? {})
      .map(([f, n]) => '<span style="color:var(--muted)">·</span> ' +
        '<i class="pmfs-sw pmfs-flow-' + f + '"></i>' + n)
      .join(' ');
    return '<b>' + s.enabled + '/' + s.total + ' on</b>' +
      ' · ' + s.pipeline + '-stage pipeline' +
      ' · ' + s.relations + ' relations' +
      (flows ? ' ' + flows : '');
  }

  // Surface-hub details panel (overlay / dashboard): the inventory the
  // backend's surfaces block carries — OBS pages+sections or widget
  // actions, grouped by owning plugin. null for ids with no inventory.
  function pmHubPanel(id) {
    const surfaces = pmGraph?.surfaces?.[id];
    if (!Array.isArray(surfaces) || surfaces.length === 0) return null;
    const esc = window.__pmEsc;
    const HUB_META = {
      overlay:   { title: 'Overlay server', meta: 'OBS pages + dashboard mosaic sections' },
      dashboard: { title: 'Dashboard actions', meta: 'widget buttons → POST /dashboard/action' },
    };
    const meta = HUB_META[id] ?? { title: id, meta: 'surface hub' };
    let html = '<div class="pmfs-d-title">' + esc(meta.title) + '</div>' +
      '<div class="pmfs-d-meta">' + esc(meta.meta) + ' · ' + surfaces.length + ' total</div>';
    const byOwner = new Map();
    for (const s of surfaces) {
      (byOwner.set(s.owner, byOwner.get(s.owner) ?? []).get(s.owner)).push(s);
    }
    for (const [owner, list] of [...byOwner.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      html += '<div class="pmfs-d-sec"><div class="pmfs-d-sec-h">' + esc(owner) +
        ' (' + list.length + ')</div>';
      for (const s of list) {
        html += '<div class="pmfs-d-cmd"><b>' + esc(s.id) + '</b> <span>' + esc(s.kind) +
          (s.title && s.title !== s.id ? ' — ' + esc(s.title) : '') + '</span></div>';
      }
      html += '</div>';
    }
    return html;
  }

  // Details panel for a plugin node: toggle, relations, commands, knobs.
  // Selecting only re-dims the graph — no relayout, so the view you had
  // stays exactly where it was.
  function pmSelect(id) {
    pmSelected = id;
    const p = pmGraph?.plugins.find(x => x.id === id);
    if (!p) { pmfsDetails.innerHTML = pmHubPanel(id) ?? '<div class="pmfs-details-empty">Core node — click a plugin for details.</div>'; pmApplyDim(); return; }
    const esc = window.__pmEsc;
    const knobs = (pmGraph.knobs?.[id]) ?? [];
    const cmds  = pmGraph.commands?.[id] ?? [];

    let html = '<div class="pmfs-d-title">' + esc(p.id) +
      '<button class="pmfs-d-toggle' + (p.enabled ? '' : ' off') + '" id="pmfs-d-toggle">' +
      (p.enabled ? 'Disable' : 'Enable') + '</button></div>';
    html += '<div class="pmfs-d-meta">' +
      (p.commands ? '/' + p.commands + ' command' + (p.commands > 1 ? 's' : '') + ' · ' : '') +
      (p.hasProcessMessage ? 'message pipeline · ' : '') +
      (p.hasInteraction ? 'interactions · ' : '') +
      p.degree + ' relationships · ' + (p.enabled ? 'enabled' : 'disabled') + '</div>';

    if (p.relations?.length) {
      html += '<div class="pmfs-d-sec"><div class="pmfs-d-sec-h">Relationships (' + p.degree + ')</div>';
      for (const r of p.relations) {
        html += '<div class="pmfs-d-rel"><span>' + esc(r.label) + '</span><span class="pmfs-d-n">' + r.count + '</span></div>';
      }
      html += '</div>';
    }

    if (cmds.length) {
      html += '<div class="pmfs-d-sec"><div class="pmfs-d-sec-h">Commands</div>';
      for (const c of cmds) {
        html += '<div class="pmfs-d-cmd"><b>/' + esc(c.name) + '</b> <span>' + esc(c.description || '') + '</span></div>';
      }
      html += '</div>';
    }

    if (knobs.length) {
      html += '<div class="pmfs-d-sec"><div class="pmfs-d-sec-h">Config knobs</div>';
      for (const k of knobs) {
        html += '<div class="pmfs-d-knob" data-key="' + esc(k.key) + '"><label>' + esc(k.label) +
          (k.env ? ' <span class="pmfs-d-knob-env">env: ' + esc(k.env) + '</span>' : '') + '</label>';
        if (k.type === 'boolean') {
          html += '<select><option value="true"' + (k.value !== false ? ' selected' : '') + '>on</option><option value="false"' + (k.value === false ? ' selected' : '') + '>off</option></select>';
        } else if (Array.isArray(k.options)) {
          html += '<select>' + k.options.map(o => '<option' + (o === k.value ? ' selected' : '') + '>' + esc(o) + '</option>').join('') + '</select>';
        } else if (k.type === 'number') {
          html += '<input type="number" value="' + esc(String(k.value)) + '"' +
            (k.min !== undefined && k.min !== null ? ' min="' + k.min + '"' : '') +
            (k.max !== undefined && k.max !== null ? ' max="' + k.max + '"' : '') +
            (k.step ? ' step="' + k.step + '"' : '') + '>';
        } else {
          html += '<input type="text" value="' + esc(String(k.value ?? '')) + '">';
        }
        html += '<div class="pmfs-d-knob-desc" style="display:' + (k.describe ? 'block' : 'none') + '">' + esc(k.describe || '') + '</div>';
        html += '<div class="pmfs-d-knob-msg"></div></div>';
      }
      html += '</div>';
    } else {
      html += '<div class="pmfs-d-sec"><div class="pmfs-d-sec-h">Config knobs</div><div class="pmfs-details-empty">No editable knobs.</div></div>';
    }

    // ── Granted colors panel (user-colors only) ──
    // The broadcaster-facing view of granted name colors: who holds what,
    // with a per-grant ✕ revoke. Since #60b GRANTING happens through the
    // /grantcolor slash command (Discord + the "/" command panel) — no form
    // here anymore; the panel lists the grantable catalog as a reference.
    if (id === 'user-colors' && pmGraph.gradients) {
      html += '<div class="pmfs-d-sec"><div class="pmfs-d-sec-h">Granted colors</div>';
      html += '<div class="pmfs-d-grad-note">Grant with <b>/grantcolor add &lt;user&gt; &lt;gradient | #hex&gt;</b> — from Discord or the &quot;/&quot; command panel. Remove with <b>/grantcolor remove</b>, or the ✕ next to a row. Unlimited grants per viewer; every grant lands in that viewer&#39;s !color menu (issue #60).</div>';
      // Grantable catalog — what the add subcommand accepts. Gradient names
      // render in their own animation; hex colors are typed as #RRGGBB.
      html += '<div class="pmfs-d-grad-list" style="margin-bottom:8px">';
      for (const g of pmGraph.gradients) {
        const css = esc(__pmGradCss('grad:' + g.name));
        html += '<div class="pmfs-d-grad-row"><span class="pmfs-d-grad-name" style="' + css + '">' +
          esc(g.name) + '</span><span class="pmfs-d-grad-title">' + esc(g.title) + '</span></div>';
      }
      html += '</div>';
      // Live grant list (refreshed on every SSE graph update). Gradient rows
      // render through the clip+slide treatment; custom hex rows get a solid
      // colored chip with the hex as the title. ✕ carries the row's stored
      // grant value so revoke stays surgical when a viewer holds several.
      const granted = pmGraph.grantedColors ?? [];
      if (granted.length) {
        html += '<div class="pmfs-d-sec-h" style="font-size:10px;margin:6px 0 2px">Granted — ' + granted.length + '</div>';
        html += '<div class="pmfs-d-grad-list">';
        for (const gc of granted) {
          const nameCss = gc.hex
            ? esc('color:' + gc.hex + ';text-shadow:none')
            : esc(__pmGradCss('grad:' + gc.gradient)) ?? '';
          const title = esc(gc.hex ? gc.hex + ' (custom)' : gc.title);
          html += '<div class="pmfs-d-grad-row"><span class="pmfs-d-grad-name" style="' + nameCss + '">' +
            esc(gc.username) + '</span><span class="pmfs-d-grad-title">' + title +
            '</span><button class="pmfs-d-grad-revoke" data-user="' + esc(gc.username) +
            '" data-color="' + esc(gc.value ?? gc.hex ?? ('grad:' + gc.gradient)) + '">✕</button></div>';
        }
        html += '</div>';
      } else {
        html += '<div class="pmfs-details-empty">No granted colors yet — /grantcolor add to gift one.</div>';
      }
      html += '<div class="pmfs-d-grad-msg" id="pmfs-grad-msg"></div>';
      html += '</div>';
    }

    pmfsDetails.innerHTML = html;
    pmApplyDim(); // highlight only — the graph stays put

    // Granted colors panel wiring (user-colors node): the ✕ buttons revoke
    // that exact grant through the plugin-map action; the SSE graph refresh
    // re-renders the panel with the new granted list.
    if (id === 'user-colors' && pmGraph.gradients) {
      const msg = document.getElementById('pmfs-grad-msg');
      pmfsDetails.querySelectorAll('.pmfs-d-grad-revoke').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const username = btn.getAttribute('data-user');
          const color    = btn.getAttribute('data-color');
          msg.className = 'pmfs-d-grad-msg'; msg.textContent = 'revoking…';
          try {
            const resp = await fetch('/dashboard/action', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'revoke-gradient', username, color }),
            });
            const result = await resp.json();
            if (!result.ok) throw new Error(result.error || 'revoke failed');
            msg.className = 'pmfs-d-grad-msg pmfs-d-grad-ok'; msg.textContent = 'revoked ✓';
          } catch (e) {
            msg.className = 'pmfs-d-grad-msg pmfs-d-grad-err'; msg.textContent = e.message;
          }
        });
      });
    }

    const tgl = document.getElementById('pmfs-d-toggle');
    if (tgl) tgl.addEventListener('click', async () => {
      tgl.disabled = true;
      try {
        const resp = await fetch('/dashboard/action', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'set-plugin-enabled', pluginId: p.id, enabled: !p.enabled }),
        });
        const result = await resp.json();
        if (!result.ok) throw new Error(result.error || 'toggle failed');
      } catch (e) { console.error('[plugin-map] toggle failed:', e.message); tgl.disabled = false; }
    });

    // Knob editor: apply on change → set-plugin-config → SSE refreshes.
    pmfsDetails.querySelectorAll('.pmfs-d-knob').forEach((box) => {
      const key  = box.getAttribute('data-key');
      const knob = knobs.find(k => k.key === key);
      const msg  = box.querySelector('.pmfs-d-knob-msg');
      const input = box.querySelector('input,select');
      input.addEventListener('change', async () => {
        let value = input.value;
        if (knob.type === 'boolean') value = value === 'true';
        else if (knob.type === 'number') value = Number(value);
        msg.className = 'pmfs-d-knob-msg'; msg.textContent = 'saving…';
        try {
          const resp = await fetch('/dashboard/action', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'set-plugin-config', pluginId: p.id, key, value }),
          });
          const result = await resp.json();
          if (!result.ok) throw new Error(result.error || 'save failed');
          msg.className = 'pmfs-d-knob-msg pmfs-d-knob-saved'; msg.textContent = 'saved ✓ (persisted to plugin-config.json)';
        } catch (e) {
          msg.className = 'pmfs-d-knob-msg pmfs-d-knob-err'; msg.textContent = e.message;
        }
      });
    });
  }

  // Header button is a TOGGLE: opens when closed, closes when open — the
  // follow-up's "can't go back to the normal view" — plus it stays clickable
  // above the map thanks to .topbar.pmfs-open.
  if (pmfsBtn) pmfsBtn.addEventListener('click', () => {
    if (pmIsOpen()) pmClose(); else pmOpen();
  });
  document.getElementById('pmfs-close').addEventListener('click', pmClose);
  document.getElementById('pmfs-relayout').addEventListener('click', pmDraw);
  // Reset view: smooth transition back to the default centered pan/zoom.
  document.getElementById('pmfs-reset').addEventListener('click', () => {
    if (pmD3 && pmZoomBehavior) {
      pmD3.select(pmfsSvg).transition().duration(400)
        .call(pmZoomBehavior.transform, pmD3.zoomIdentity);
    } else if (pmRoot) {
      pmRoot.setAttribute('transform', 'translate(0,0) scale(1)');
      pmCurTransform = { k: 1, x: 0, y: 0 };
    }
  });
  pmfsFilter.addEventListener('input', () => {
    pmFilterText = pmfsFilter.value.trim().toLowerCase();
    pmApplyDim(); // dim classes only — no relayout while typing
  });
  // Clicking empty canvas deselects the current node (the earlier behavior
  // kept the last node highlighted forever — there was no deselect path).
  pmfsSvg.addEventListener('click', (ev) => {
    if (ev.target === pmfsSvg || ev.target === pmViz) pmDeselect();
  });
  pmfs.addEventListener('click', (ev) => { if (ev.target === pmfs) pmClose(); });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pmIsOpen()) { closeCatalog(); pmClose(); }
  });

  // SSE: fresh graph whenever a plugin toggles or a knob saves. The server
  // broadcasts { type: 'plugin-map', data } — plugged in the SSE handler.
  window.__pmOnGraph = (data) => {
    pmGraph = data;
    if (pmGraph && !pmGraph.commands) pmGraph.commands = window.__pmCommands || {};
    if (pmIsOpen()) pmDraw();
    // Keep the details panel in sync when the selected plugin changed state.
    if (pmSelected && pmIsOpen()) pmSelect(pmSelected);
  };

  const consoleToggleBtn = document.getElementById('console-toggle-btn');
  let consoleVisible = true;

  consoleToggleBtn.addEventListener('click', () => {
    consoleVisible = !consoleVisible;
    logConsole.classList.toggle('hidden', !consoleVisible);
    consoleToggleBtn.classList.toggle('active', consoleVisible);
  });
  // Start with console visible and button highlighted
  consoleToggleBtn.classList.add('active');

  // ── Overlays tab (issue #42) ───────────────────────────────────────────
  // "create a tab to show all registered overlays — it would show all
  // visual what each overlay shows, and then clicking on any of them will
  // bring up a menu that includes the recommended specs (ie width x height)
  // and a link."
  //
  // Grid of cards, one per registerOverlayPage() entry. Each card carries a
  // LIVE preview: an <iframe> of the real page, scaled down so the
  // recommended canvas fits the card (transform: scale). iframes are
  // pointer-events:none so clicks open the menu instead of navigating the
  // preview. The menu popover shows the recommended OBS width×height, the
  // absolute URL (prefilled, one-click copy), and an open-in-tab button.
  const ovfs       = document.getElementById('ovfs');
  const ovfsGrid   = document.getElementById('ovfs-grid');
  const ovfsSub    = document.getElementById('ovfs-sub');
  const ovfsBtn    = document.getElementById('overlays-btn');
  const ovfsClose  = document.getElementById('ovfs-close');
  let   ovMenuEl   = null;   // the open details popover, if any

  function ovCloseMenu() {
    if (ovMenuEl) { ovMenuEl.remove(); ovMenuEl = null; }
  }

  function ovBuildGrid() {
    ovfsGrid.innerHTML = '';
    if (!OVERLAY_PAGES.length) {
      ovfsGrid.innerHTML = '<div class="ov-empty">No overlay pages registered.<br>Plugins declare their OBS pages with <code>overlay.registerOverlayPage()</code>.</div>';
      ovfsSub.textContent = '0 pages';
      return;
    }
    ovfsSub.textContent = OVERLAY_PAGES.length + ' page' + (OVERLAY_PAGES.length === 1 ? '' : 's');
    for (const p of OVERLAY_PAGES) {
      const card = document.createElement('div');
      card.className = 'ov-card';
      card.dataset.route = p.route;

      // Live scaled preview: iframe at the page's recommended canvas size,
      // scaled to the card width. transform-origin 0 0 + absolute fill.
      const preview = document.createElement('div');
      preview.className = 'ov-preview';
      const frame = document.createElement('iframe');
      frame.loading = 'lazy';
      frame.title = p.title;
      frame.style.width  = p.width + 'px';
      frame.style.height = p.height + 'px';
      preview.appendChild(frame);
      // Scale applied on the next frame, once the card width is measurable.
      requestAnimationFrame(() => {
        const w = preview.clientWidth;
        if (w > 0) frame.style.transform = 'scale(' + (w / p.width) + ')';
      });
      const badge = document.createElement('span');
      badge.className = 'ov-badge';
      badge.textContent = p.width + '×' + p.height;
      preview.appendChild(badge);

      const name = document.createElement('div');
      name.className = 'ov-name';
      name.innerHTML = esc(p.title) + ' <span class="ov-route">' + esc(p.route) + '</span>';

      const desc = document.createElement('div');
      desc.className = 'ov-desc';
      desc.textContent = p.description;

      card.appendChild(preview);
      card.appendChild(name);
      card.appendChild(desc);
      card.addEventListener('click', (ev) => {
        if (ev.target.closest('.ov-menu')) return;
        ovOpenMenu(card, p);
      });
      ovfsGrid.appendChild(card);
      frame.src = p.route;   // set AFTER append: load begins inside the grid
    }
  }

  function ovOpenMenu(card, p) {
    ovCloseMenu();
    const menu = document.createElement('div');
    menu.className = 'ov-menu';

    const link = window.location.origin + p.route;
    menu.innerHTML =
      '<h4>' + esc(p.title) + ' <span class="ov-menu-route">' + esc(p.route) + '</span></h4>' +
      '<p>' + esc(p.description) + '</p>' +
      '<div class="ov-specs">' +
        '<div class="ov-spec"><div class="ov-spec-label">OBS width</div><div class="ov-spec-value">' + p.width + '</div></div>' +
        '<div class="ov-spec"><div class="ov-spec-label">OBS height</div><div class="ov-spec-value">' + p.height + '</div></div>' +
      '</div>' +
      '<div class="ov-link-row">' +
        '<input type="text" readonly value="' + esc(link) + '" onclick="this.select()">' +
        '<button class="ov-copy">Copy</button>' +
      '</div>' +
      '<button class="ov-open">Open in browser tab</button>';

    const copyBtn = menu.querySelector('.ov-copy');
    copyBtn.addEventListener('click', () => {
      const inp = menu.querySelector('input');
      inp.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      if (!ok && navigator.clipboard) navigator.clipboard.writeText(link).catch(() => {});
      copyBtn.textContent = 'Copied ✓';
      copyBtn.classList.add('copied');
      setTimeout(() => { copyBtn.textContent = 'Copy'; copyBtn.classList.remove('copied'); }, 1500);
    });
    menu.querySelector('.ov-open').addEventListener('click', () => {
      window.open(p.route, '_blank');
    });

    document.body.appendChild(menu);
    // Position: prefer beside the card, clamped to the viewport.
    const r = card.getBoundingClientRect();
    const mw = menu.offsetWidth || 300, mh = menu.offsetHeight || 260;
    let left = r.right + 12;
    if (left + mw > window.innerWidth - 12) left = Math.max(12, r.left - mw - 12);
    if (left + mw > window.innerWidth - 12) left = Math.max(12, (window.innerWidth - mw) / 2);
    let top = Math.min(Math.max(12, r.top), window.innerHeight - mh - 12);
    menu.style.left = left + 'px';
    menu.style.top  = top + 'px';
    ovMenuEl = menu;

    const dismiss = (ev) => {
      if (ovMenuEl && !ovMenuEl.contains(ev.target) && !card.contains(ev.target)) {
        ovCloseMenu();
        document.removeEventListener('click', dismiss, true);
      }
    };
    setTimeout(() => document.addEventListener('click', dismiss, true), 0);
  }

  function ovSetOpen(open) {
    ovfs.style.display = open ? 'block' : 'none';
    ovfsBtn.classList.toggle('active', open);
    if (open) { ovBuildGrid(); }
    else { ovCloseMenu(); ovfsGrid.innerHTML = ''; }   // iframes off when closed
  }
  ovfsBtn.addEventListener('click', () => {
    ovSetOpen(ovfs.style.display !== 'block');
  });
  ovfsClose.addEventListener('click', () => ovSetOpen(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ovfs.style.display === 'block') ovSetOpen(false);
  });

  // ── Cmd panel resize ─────────────────────────────────────────────────────
  const cmdPanel  = document.getElementById('cmd-panel');
  const cmdResize = document.getElementById('cmd-resize');
  let cmdResizing = false, cmdResizeStartY = 0, cmdResizeStartH = 0;

  cmdResize.addEventListener('mousedown', (e) => {
    e.stopPropagation();
    cmdResizing     = true;
    cmdResizeStartY = e.clientY;
    cmdResizeStartH = cmdPanel.offsetHeight;
    document.body.style.cursor = 'ns-resize';
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!cmdResizing) return;
    const delta = cmdResizeStartY - e.clientY;
    const newH = Math.max(48, Math.min(400, cmdResizeStartH + delta));
    cmdPanel.style.minHeight = newH + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (!cmdResizing) return;
    cmdResizing = false;
    document.body.style.cursor = '';
  });

  // ── Moderation modal ─────────────────────────────────────────────────────

  const modOverlay  = document.getElementById('mod-overlay');
  let   modTarget   = { username: '', platform: '' };

  function openModModal(username, platform) {
    modTarget = { username, platform };
    document.getElementById('mod-username').textContent = username;
    document.getElementById('mod-platform').textContent =
      (platform === 'youtube' ? '▶ YouTube' : '◆ Twitch') + ' · click an action below';
    // Issue #49 — the dossier is ALWAYS visible now (the "View info" button
    // is gone). Reset it on every open so a stale dossier from the previous
    // viewer never flashes in, and fetch it immediately in parallel with the
    // XP row.
    const infoBody = document.getElementById('mod-info-body');
    infoBody.className = 'mod-info-empty';
    infoBody.textContent = 'loading dossier…';
    modOverlay.classList.add('open');
    loadModInfo();
    loadModXp(username);
  }

  function closeModModal() { modOverlay.classList.remove('open'); }

  // ── Viewer dossier (issue #49 — click-info plugin, redesigned) ─────────
  // The dossier loads the moment the modal opens (no "ℹ View info" toggle)
  // via POST /dashboard/action { action: 'click-info' }, and renders every
  // store the bot keeps on this viewer inside the modal: XP/level, streak,
  // first/last seen as stat tiles; name color + badges as chips; prior
  // names, punishment history (#50) and — when the Discord bot is up —
  // their recent mirror-channel message history as compact lines.

  async function loadModInfo() {
    const body = document.getElementById('mod-info-body');
    const target = modTarget.username; // race guard: discard stale responses
    try {
      const resp = await fetch('/dashboard/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'click-info', username: target }),
      });
      if (resp.status === 401) {
        window.location.href = '/dashboard/login?redirect=' + encodeURIComponent('/dashboard');
        return;
      }
      const data = await resp.json().catch(() => null);
      if (modTarget.username !== target) return; // modal moved on — drop it
      if (!resp.ok || !data || !data.ok) {
        body.textContent = '⚠ ' + ((data && data.error) || ('HTTP ' + resp.status));
        return;
      }
      renderModInfo(data);
    } catch (e) {
      if (modTarget.username !== target) return;
      console.warn('[dashboard] click-info request failed:', e);
      body.textContent = '⚠ ' + e.message;
    }
  }

  function renderModInfo(d) {
    const body = document.getElementById('mod-info-body');
    body.className = '';
    const esc2 = s => String(s ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    // ── Top: 2×2 stat tiles (the numbers a mod glances at first) ──
    const tile = (value, label) =>
      '<div class="mod-info-stat"><b>' + value + '</b><span>' + label + '</span></div>';
    let html = '<div class="mod-info-stats">';
    html += tile(d.xp != null ? d.xp.toLocaleString() : '—', 'XP · level ' + (d.level ?? '?'));
    html += tile(d.streak != null ? d.streak + 'd' : '—', 'watch streak');
    html += tile(esc2(d.firstSeenLabel || 'never'), 'first seen');
    html += tile(esc2(d.lastSeenLabel || 'never') +
                 (d.lastSeenBeforeStream ? ' <i class="mod-info-dim">· pre-stream</i>' : ''),
                 'last seen');
    html += '</div>';

    // ── Chips: chat color + badges (one scannable row) ──
    const chips = [];
    if (d.color) {
      // Granted gradient ('grad:<name>'): project it the same way the chat
      // column does, so the chip previews what the name actually looks like
      // instead of leaking the sentinel string into a CSS color.
      const chipGrad = (typeof d.color === 'string' && d.color.slice(0, 5) === 'grad:')
        ? window.__pmGradCss(d.color) : null;
      if (chipGrad) {
        const gName = d.color.slice(5);
        chips.push('<span class="mod-info-chip grad-name" style="' + esc2(chipGrad) + '">' +
          esc2(gName) + ' gradient</span>');
      } else {
        chips.push('<span class="mod-info-chip" style="color:' + esc2(d.color) +
          ';border-color:' + esc2(d.color) + '">' + esc2(d.color) +
          (d.color === 'rainbow' ? ' 🌈' : '') + '</span>');
      }
    }
    if (d.badges && d.badges.length) {
      for (const b of d.badges) {
        chips.push('<span class="mod-info-chip" style="color:' + esc2(b.color) +
          ';border-color:' + esc2(b.color) + '">' + esc2(b.label) + '</span>');
      }
    }
    if (chips.length) html += '<div class="mod-info-chips">' + chips.join('') + '</div>';

    // ── Compact detail lines: prior names, punishments, Discord history ──
    const lines = [];
    if (d.priorNames && d.priorNames.length) {
      lines.push(['Prior names', d.priorNames.map(esc2).join(' · ')]);
    }
    const p = d.punishments;
    if (p) {
      if (!p.count) {
        lines.push(['Punishments', '<span class="mod-info-dim">clean — never punished</span>']);
      } else {
        const totalMin = Math.round(p.totalSec / 60);
        const served = p.ongoing
          ? p.totalSec + 's + ongoing (' + p.ongoingSec + 's so far)'
          : (totalMin >= 60 ? Math.floor(totalMin / 60) + 'h ' + (totalMin % 60) + 'm' : totalMin + 'm');
        lines.push(['Punishments', esc2(p.count + '× · ' + served)]);
        const recent = (p.records || []).slice(-3).reverse();
        for (const r of recent) {
          const when = r.at ? new Date(r.at).toISOString().slice(0, 16).replace('T', ' ') + 'Z' : '?';
          const kind  = r.durationSec ? 'timeout ' + r.durationSec + 's' : 'ban';
          const dur   = r.actualSec != null ? ' · served ' + r.actualSec + 's' : ' · ongoing';
          lines.push([when, esc2(kind + dur + (r.reason ? ' — ' + r.reason : ''))]);
        }
      }
    }
    if (d.discordHistory && d.discordHistory.length) {
      for (const m of d.discordHistory) {
        lines.push([esc2(m.atLabel || ''), esc2((m.text || '').slice(0, 120))]);
      }
    }
    if (lines.length) {
      html += '<div class="mod-info-lines">';
      for (const [k, v] of lines) {
        html += '<div class="mod-info-line"><b>' + k + '</b>' + v + '</div>';
      }
      html += '</div>';
    }

    body.innerHTML = html;
  }

  // ── XP admin (leveling plugin) ─────────────────────────────────────────────
  // The mod modal dispatches the leveling plugin's /xp-* slash commands via
  // POST /dashboard/command — the exact path the command panel uses, so
  // Discord and the dashboard share one implementation. xp-show fills the
  // info line when the modal opens; ＋/≡/− add, set, or remove XP.

  function stripMd(text) { return String(text).split('**').join(''); }

  async function dispatchXpCommand(name, options) {
    const resp = await fetch('/dashboard/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, options }),
    });
    if (resp.status === 401) {
      window.location.href = '/dashboard/login?redirect=' + encodeURIComponent('/dashboard');
      return null;
    }
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data || !data.ok) {
      toast('⭐ XP command failed — ' + ((data && data.error) || ('HTTP ' + resp.status)), 'error');
      return null;
    }
    return data.results || [];
  }

  async function loadModXp(username) {
    const info = document.getElementById('mod-xp-info');
    info.textContent = 'XP: loading…';
    const results = await dispatchXpCommand('xp-show', { user: username });
    // Only apply if the modal is still open on the same viewer.
    if (modTarget.username !== username) return;
    info.textContent = results && results.length
      ? 'XP: ' + stripMd(results.join(' '))
      : 'XP: no level data yet';
  }

  async function sendModXp(action) {
    const amount = parseInt(document.getElementById('mod-xp-amount').value, 10);
    if (!Number.isFinite(amount) || amount < 0) {
      toast('⭐ Enter a whole XP amount first (≥ 0).', 'error');
      return;
    }
    const results = await dispatchXpCommand('xp-' + action, { user: modTarget.username, amount: String(amount) });
    if (results) {
      toast('⭐ ' + stripMd(results.join(' ')), 'ok');
      loadModXp(modTarget.username);
    }
  }

  async function sendModAction(action, duration) {
    closeModModal();
    try {
      const resp = await fetch('/dashboard/moderate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: modTarget.username, platform: modTarget.platform, action, duration }),
      });
      // Read the real per-platform outcome (review W2): the server now
      // awaits the dispatch and returns { ok, results: [...] } — show
      // failures instead of a blanket optimistic success.
      if (resp.status === 401) {
        window.location.href = '/dashboard/login?redirect=' + encodeURIComponent('/dashboard');
        return;
      }
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data || !data.ok) {
        const why = (data && data.results && data.results.filter(r => !r.ok).map(r => r.error).join('; '))
          || (data && data.error) || ('HTTP ' + resp.status);
        toast('🛡 ' + modTarget.username + ': action FAILED — ' + why, 'error');
      } else {
        const failed = (data.results || []).filter(r => !r.ok);
        if (failed.length) {
          toast('🛡 ' + modTarget.username + ': partially failed — ' + failed.map(r => r.error).join('; '), 'error');
        } else {
          toast('🛡 ' + modTarget.username + ' ' + (action === 'ban' ? 'banned' : 'timed out' + (duration ? ' (' + duration + 's)' : '')) + ' on ' + modTarget.platform, 'ok');
        }
      }
    } catch (e) {
      console.warn('[dashboard] moderate request failed:', e);
      toast('🛡 ' + modTarget.username + ': request failed — ' + e.message, 'error');
    }
  }

  document.getElementById('mod-close').addEventListener('click', closeModModal);
  document.getElementById('mod-cancel').addEventListener('click', closeModModal);
  document.getElementById('mod-timeout-60').addEventListener('click',   () => sendModAction('timeout', 60));
  document.getElementById('mod-timeout-600').addEventListener('click',  () => sendModAction('timeout', 600));
  document.getElementById('mod-timeout-3600').addEventListener('click', () => sendModAction('timeout', 3600));
  document.getElementById('mod-ban').addEventListener('click',          () => sendModAction('ban', 0));
  document.getElementById('mod-xp-add').addEventListener('click',       () => sendModXp('add'));
  document.getElementById('mod-xp-set').addEventListener('click',       () => sendModXp('set'));
  document.getElementById('mod-xp-remove').addEventListener('click',    () => sendModXp('remove'));
  modOverlay.addEventListener('click', (e) => { if (e.target === modOverlay) closeModModal(); });

  // Escape closes the moderation modal. Command autocomplete keeps
  // priority while it is open (its own keydown handler runs first and this
  // guard avoids double-handling).
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (acVisible) return;
    if (modOverlay.classList.contains('open')) closeModModal();
  });

  // ── Global $field autocomplete (issue #44 follow-up) ─────────────────────
  //
  // Typing "$" in ANY text field on the page (input[type=text|search|url|
  // email|password|number] or textarea — static dashboard markup, widget-
  // rendered inputs, dynamically created ones) pops a suggestion list of
  // every registered replacement field; what follows the "$" filters by
  // prefix. Arrow keys navigate, Enter/Tab complete, Escape closes, click
  // picks. Completion inserts the full "$name " at the caret.
  //
  // Architecture: ONE fixed-position popup + document-level listeners.
  //   • 'input' events bubble  → one 'input' listener on document sees
  //     every keystroke in every field, present or future (no per-field
  //     wiring, no __wired flags, nothing for widgets to break).
  //   • Widget handlers (e.g. onscreen-text's) call stopPropagation() on
  //     keydown, which would shield a bubble-phase listener — so the
  //     keydown handler runs on the CAPTURE phase at document level and
  //     always sees the key first.
  //   • 'focusin' (bubbles, unlike focus) re-renders on field switches.
  const rfAc     = document.getElementById('rf-ac');
  let rfItems    = [];    // currently listed fields
  let rfIndex    = -1;     // highlighted row
  let rfTarget   = null;   // the field the "$" was typed in

  function rfEsc(s) {
    return String(s).replace(/[&<>"']/g, c => ({
      '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  }

  /** Is this a text-entry field the autocomplete should serve? */
  function rfEligible(el) {
    if (!el || el.disabled || el.readOnly) return false;
    if (el.isContentEditable) return true;
    const t = (el.tagName === 'INPUT') ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    return t === 'text' || t === 'search' || t === 'url' || t === 'email'
        || t === 'password' || t === 'number' || el.tagName === 'TEXTAREA';
  }

  /** Caret→segment in the CURRENT field, or null when not in a "$…". */
  function rfSegment(el) {
    if (el.isContentEditable) {
      // best-effort for rich fields: expand from the anchor text node back
      // to the last "$" before the caret.
      const txt = el.textContent ?? '';
      const anchor = window.getSelection()?.anchorNode;
      const at = anchor?.nodeType === 3 ? anchor.textContent : txt;
      const m = /\\$([A-Za-z0-9_]*)$/.exec(at ?? '');
      return m ? { start: at.length - m[0].length, word: m[1] } : null;
    }
    const v = el.value ?? '';
    const pos = el.selectionStart ?? v.length;
    const m = /\\$([A-Za-z0-9_]*)$/.exec(v.slice(0, pos));
    return m ? { start: pos - m[0].length, word: m[1] } : null;
  }

  function rfClose() {
    rfAc.classList.remove('open');
    rfAc.innerHTML = '';
    rfItems = []; rfIndex = -1; rfTarget = null;
  }

  function rfRender() {
    const el = rfTarget;
    if (!el) { rfClose(); return; }
    const seg = rfSegment(el);
    if (!seg) { rfClose(); return; }
    const q = seg.word.toLowerCase();
    rfItems = REPLACEMENT_FIELDS.filter(
      f => f.name.slice(1).toLowerCase().startsWith(q));
    if (!rfItems.length) { rfClose(); return; }

    rfAc.innerHTML = rfItems.map((f, i) =>
      '<div class="rf-ac-item' + (i === rfIndex ? ' active' : '') + '" data-i="' + i + '">' +
        '<span class="rf-ac-name">' + rfEsc(f.name) + '</span>' +
        '<span class="rf-ac-desc">' + rfEsc(f.description || '') + '</span>' +
      '</div>').join('');

    // Anchor to the caret: a fixed popup near the field, flipped above when
    // there is more room there (same positioning idea as the command list).
    const rect = el.getBoundingClientRect();
    rfAc.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - 300)) + 'px';
    rfAc.style.minWidth = Math.min(Math.max(rect.width, 280), window.innerWidth - 16) + 'px';
    rfAc.style.top = '';
    rfAc.style.bottom = '';
    const h = Math.min(240, rfItems.length * 26 + 8);
    if (rect.top - h > 8) {
      rfAc.style.bottom = (window.innerHeight - rect.top + 4) + 'px';
    } else {
      rfAc.style.top = (rect.bottom + 4) + 'px';
    }
    rfAc.classList.add('open');
  }

  function rfPick(i) {
    const f = rfItems[i];
    const el = rfTarget;
    if (!f || !el) { rfClose(); return; }
    if (el.isContentEditable) {
      // Replace the "$…" run in the anchor text node with the full name.
      const sel = window.getSelection();
      const node = sel?.anchorNode;
      if (node?.nodeType === 3) {
        const at = node.textContent;
        const m = /\\$([A-Za-z0-9_]*)$/.exec(at);
        if (m) node.textContent = at.slice(0, at.length - m[0].length) + f.name + ' ';
      }
      rfClose();
      return;
    }
    const v   = el.value;
    const pos = el.selectionStart;
    const seg = rfSegment(el);
    if (!seg) { rfClose(); return; }
    el.value = v.slice(0, seg.start) + f.name + ' ' + v.slice(pos);
    const np = seg.start + f.name.length + 1;
    el.setSelectionRange(np, np);
    el.focus();
    rfClose();
    el.dispatchEvent(new Event('input', { bubbles: true })); // let widgets react
  }

  // 'input' bubbles → one listener covers every field, including ones
  // rendered later by widgets (no wiring needed at render time).
  document.addEventListener('input', (e) => {
    if (!rfEligible(e.target)) return;
    rfTarget = e.target;
    rfRender();
  });

  // Focus switches re-evaluate the popup for the newly focused field.
  document.addEventListener('focusin', (e) => {
    if (!rfEligible(e.target)) { if (rfTarget) rfClose(); return; }
    rfTarget = e.target;
    rfRender();
  });

  // Capture phase at document level: runs BEFORE widget keydown handlers
  // that stopPropagation(), so navigation keys always reach the popup.
  document.addEventListener('keydown', (e) => {
    if (!rfItems.length) {
      if (e.key === 'Escape' && rfAc.classList.contains('open')) rfClose();
      return;
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); rfIndex = Math.min(rfIndex + 1, rfItems.length - 1); rfRender(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); rfIndex = Math.max(rfIndex - 1, 0); rfRender(); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); rfPick(rfIndex >= 0 ? rfIndex : 0); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); rfClose(); }
  }, true);

  // Click a suggestion → complete (mousedown so the field never blurs).
  rfAc.addEventListener('mousedown', (e) => {
    const item = e.target.closest('.rf-ac-item');
    if (!item) return;
    e.preventDefault();
    rfPick(Number(item.getAttribute('data-i')));
  });

  // Clicking anywhere else closes the popup.
  document.addEventListener('mousedown', (e) => {
    if (rfAc.classList.contains('open') && !rfAc.contains(e.target)) rfClose();
  });

  // Window resize/scroll would leave the popup anchored to stale coords.
  window.addEventListener('resize', rfClose);

  // ── SSE ──────────────────────────────────────────────────────────────────

  const statusDot  = document.getElementById('status-dot');
  const statusText = document.getElementById('status-text');
  const reconnBar  = document.getElementById('reconnect-bar');

  function setOnline(online) {
    statusDot.className  = 'status-dot' + (online ? '' : ' offline');
    statusText.textContent = online ? 'connected' : 'disconnected';
    reconnBar.style.display = online ? 'none' : 'block';
  }

  let es;
  let hadDisconnect = false;
  let _sseFailures = 0; // rapid consecutive errors with no onopen → expired session
  function connect() {
    es = new EventSource('/dashboard/sse');
    es.onopen = () => {
      _sseFailures = 0;
      setOnline(true);
      if (hadDisconnect) {
        hadDisconnect = false;
        toast('Reconnected — chat and widgets refreshed', 'ok');
      }
    };
    es.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === 'chat-message' && msg.entry) {
          // Lean, single-message update (see widget-registry.pushChatMessage).
          // This is now the normal path for live chat — much cheaper than
          // resending the whole message buffer per line, which used to add
          // a big serialize/parse/dedupe cost (and therefore visible delay)
          // to every single chat message on the dashboard.
          pushChatMessages(msg.platform, [msg.entry]);
        } else if (msg.type === 'plugin-map') {
          // Fullscreen Plugin Map graph (issue #39 follow-up): streamed on
          // every toggle / knob save / map init.
          if (window.__pmOnGraph) window.__pmOnGraph(msg.data);
        } else if (msg.type === 'widget') {
          invoke(msg.id, msg.data);
          // Feed events tab from stream-events widget
          if (msg.id === 'stream-events' && msg.data && Array.isArray(msg.data.events)) {
            pushStreamEvents(msg.data.events);
          }
          // Reconnect backfill: the server flushes the full chat-overlay-*
          // widget snapshots to every (re)connecting SSE client. Feeding
          // them through the chat pipeline recovers messages that arrived
          // while the connection was down — previously they vanished until
          // a full page reload, because the chat column only bootstrapped
          // from the page-load initialData. pushChatMessages dedupes by
          // id, so the initial bootstrap and this flush coexist safely.
          if (CHAT_SECTION_IDS[msg.id] && msg.data && Array.isArray(msg.data.messages)) {
            pushChatMessages(CHAT_SECTION_IDS[msg.id], msg.data.messages);
          }
          // Topbar live badge / game / title / uptime
          if (msg.id === 'stream-stats') {
            updateStreamStatus(msg.data);
          }
        } else if (msg.type === 'log' && msg.entry) {
          addLogEntry(msg.entry);
        } else if (msg.type === 'moderate') {
          // Mod-action feedback: toast + Mod history tab. The event now
          // carries the REAL outcome (ok/results) — legacy fired before
          // dispatch, so failures were structurally invisible (review W2).
          pushModAction(msg);
          const what = msg.action === 'ban'
            ? 'banned'
            : 'timed out ' + (msg.duration ? '(' + msg.duration + 's)' : '');
          if (msg.ok === false) {
            const why = (msg.results || []).filter(r => !r.ok).map(r => r.error).join('; ') || 'unknown error';
            toast('🛡 ' + msg.username + ' ' + what + ' on ' + msg.platform + ' — FAILED: ' + why, 'error');
          } else {
            toast('🛡 ' + msg.username + ' ' + what + ' on ' + msg.platform,
                  msg.action === 'ban' ? 'warn' : 'ok');
          }
        } else if (msg.type === 'ban' && msg.username) {
          // Banned-users registry → widget-registry broadcast: cross out and
          // gray out every row this viewer already has on screen, and tag the
          // rows with who issued the ban. Future rows arrive stamped "banned"
          // (+ bannedBy) from the server (pushChatMessage).
          markBannedInFeed(msg.username, msg.bannedBy);
        } else if (msg.type === 'message-delete' && msg.messageId != null) {
          // Self-delete (issue #24): strike the one matching row.
          markDeletedInFeed(msg.messageId);
        }
      } catch {}
    };
    es.onerror = () => {
      setOnline(false);
      hadDisconnect = true;
      // When the SESSION (not just the socket) died, the server answers 401
      // and every retry fails again. Track rapid consecutive failures with
      // no successful open and bounce to the login page instead of looping
      // on the reconnect bar forever. (This handler used to be duplicated
      // further up — the second assignment silently replaced the first, so
      // the failure counter never ran.)
      if (!es.readyState /* CONNECTING */ || es.readyState === 2 /* CLOSED */) {
        if (_sseFailures++ > 3) {
          window.location.href = '/dashboard/login?redirect=' + encodeURIComponent('/dashboard');
          return;
        }
      }
      es.close();
      setTimeout(connect, 3000);
    };
  }
  connect();

  // Bootstrap chat from initial data
  for (const [sectionId, platform] of Object.entries(CHAT_SECTION_IDS)) {
    const d = initialData[sectionId];
    if (d && Array.isArray(d.messages)) pushChatMessages(platform, d.messages);
  }
  // Bootstrap stream events from initial data
  const initEvents = initialData['stream-events'];
  if (initEvents && Array.isArray(initEvents.events)) pushStreamEvents(initEvents.events);
  // Bootstrap topbar live status from initial data
  updateStreamStatus(initialData['stream-stats'] ?? null);
  // ── Minimize / restore widgets ───────────────────────────────────────────

  const minimizedSet = new Set(
    _pruneArray('dash-minimized', new Set(WIDGETS.map(w => w.id)))
  );

  function saveMinimized() {
    localStorage.setItem('dash-minimized', JSON.stringify([...minimizedSet]));
  }

  const wmCount      = document.getElementById('wm-count');
  const wmDropdown   = document.getElementById('widgets-dropdown');
  const wmList       = document.getElementById('widgets-dropdown-list');
  const wmBtn        = document.getElementById('widgets-menu-btn');
  const wmWrap       = document.getElementById('widgets-menu-wrap');

  function updateWidgetsMenu() {
    const minimized = WIDGETS.filter(w => minimizedSet.has(w.id));
    const count = minimized.length;
    wmCount.textContent = count;
    wmCount.classList.toggle('has-items', count > 0);

    if (count === 0) {
      wmList.innerHTML = '<div class="widgets-dropdown-empty">No minimized widgets</div>';
    } else {
      wmList.innerHTML = '';
      for (const w of minimized) {
        const item = document.createElement('div');
        item.className = 'widgets-dropdown-item';
        item.innerHTML =
          '<span class="widgets-dropdown-item-icon">' + iconHtml(w.icon) + '</span>' +
          '<span class="widgets-dropdown-item-title">' + esc(w.title) + '</span>' +
          '<button class="widgets-dropdown-item-restore" data-restore-id="' + w.id + '">Restore</button>';
        wmList.appendChild(item);
      }
    }
  }

  // Store removed cards so they can be restored
  const removedCards = {};

  function minimizeWidget(id) {
    minimizedSet.add(id);
    saveMinimized();
    const card = document.getElementById('wcard-' + id);
    if (card) {
      removedCards[id] = card;
      card.remove();
    }
    updateWidgetsMenu();
  }

  function restoreWidget(id) {
    minimizedSet.delete(id);
    saveMinimized();
    const card = removedCards[id];
    if (card) {
      gridInner.appendChild(card);
      // Re-apply saved position
      const savedPos = widgetPositions[card.id];
      if (savedPos) {
        card.style.left = savedPos.x + 'px';
        card.style.top  = savedPos.y + 'px';
      }
      delete removedCards[id];
      if (layoutMode !== 'grid') expandCanvas();
    }
    updateWidgetsMenu();
  }

  // Apply persisted minimized state on load
  for (const id of minimizedSet) {
    const card = document.getElementById('wcard-' + id);
    if (card) {
      removedCards[id] = card;
      card.remove();
    }
  }
  updateWidgetsMenu();

  // Delegate minimize button clicks on grid
  grid.addEventListener('click', (e) => {
    const btn = e.target.closest('.widget-minimize');
    if (!btn) return;
    e.stopPropagation();
    minimizeWidget(btn.dataset.widgetId);
  });

  // Delegate restore button clicks in dropdown
  wmList.addEventListener('click', (e) => {
    const btn = e.target.closest('.widgets-dropdown-item-restore');
    if (!btn) return;
    restoreWidget(btn.dataset.restoreId);
    if (!minimizedSet.size) wmDropdown.classList.remove('open');
  });

  // Toggle dropdown
  wmBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    wmDropdown.classList.toggle('open');
  });
  document.addEventListener('click', (e) => {
    if (!wmWrap.contains(e.target)) wmDropdown.classList.remove('open');
  });

  // ── Slash command panel ──────────────────────────────────────────────────

  const cmdPanelBody = document.getElementById('cmd-panel-body');
  const cmdHeader    = document.getElementById('cmd-panel-header');
  const cmdToggle    = document.getElementById('cmd-toggle');
  const cmdInput     = document.getElementById('cmd-input');
  const cmdAC        = document.getElementById('cmd-autocomplete');
  const cmdDynFields = document.getElementById('cmd-dynamic-fields');
  const cmdSubmit    = document.getElementById('cmd-submit');
  const cmdResult    = document.getElementById('cmd-result');

  // ── Build a flat list of every invocable command token ──────────────────
  // For commands with subcommands: "/queue list", "/queue clear", etc.
  // For plain commands: "/ban", "/sendchat", etc.
  // acItems: [{ token, name, subcommand, subcommandGroup, description, leafOptions }]
  const OPT_SUB = 1, OPT_SUB_GROUP = 2;

  const acItems = [];
  for (const cmd of ALL_COMMANDS) {
    const hasSubcommands = cmd.options.some(o => o.type === OPT_SUB || o.type === OPT_SUB_GROUP);
    if (!hasSubcommands) {
      acItems.push({
        token:           '/' + cmd.name,
        name:            cmd.name,
        subcommand:      null,
        subcommandGroup: null,
        description:     cmd.description,
        leafOptions:     cmd.options,
      });
    } else {
      for (const opt of cmd.options) {
        if (opt.type === OPT_SUB) {
          acItems.push({
            token:           '/' + cmd.name + ' ' + opt.name,
            name:            cmd.name,
            subcommand:      opt.name,
            subcommandGroup: null,
            description:     opt.description,
            leafOptions:     opt.options ?? [],
          });
        } else if (opt.type === OPT_SUB_GROUP) {
          for (const sub of (opt.options ?? [])) {
            acItems.push({
              token:           '/' + cmd.name + ' ' + opt.name + ' ' + sub.name,
              name:            cmd.name,
              subcommand:      sub.name,
              subcommandGroup: opt.name,
              description:     sub.description,
              leafOptions:     sub.options ?? [],
            });
          }
        }
      }
    }
  }

  // ── Autocomplete state ───────────────────────────────────────────────────
  let acVisible  = false;
  let acIndex    = -1;
  let acFiltered = [];
  let _currentItem    = null;   // resolved acItem
  let _currentInputs  = {};     // optName → <input|select>

  function acFilter(raw) {
    const q = raw.startsWith('/') ? raw.toLowerCase() : ('/' + raw).toLowerCase();
    return acItems.filter(i => i.token.toLowerCase().startsWith(q));
  }

  function acRender(items) {
    acFiltered = items;
    acIndex    = -1;
    acAC();
  }

  function acAC() {
    if (!acFiltered.length) { acClose(); return; }
    acAC_inner();
    // Position above the input using fixed coords so no clipping
    const rect = cmdInput.getBoundingClientRect();
    cmdAC.style.left  = rect.left + 'px';
    cmdAC.style.width = Math.max(rect.width, 320) + 'px';
    // Show above, but flip below if not enough room
    const acH = Math.min(260, acFiltered.length * 36);
    if (rect.top - acH > 8) {
      cmdAC.style.top    = '';
      cmdAC.style.bottom = (window.innerHeight - rect.top + 4) + 'px';
    } else {
      cmdAC.style.bottom = '';
      cmdAC.style.top    = (rect.bottom + 4) + 'px';
    }
    acVisible = true;
    cmdAC.classList.add('open');
  }

  function acAC_inner() {
    cmdAC.innerHTML = '';
    acFiltered.slice(0, 20).forEach((item, i) => {
      const el = document.createElement('div');
      el.className = 'cmd-ac-item' + (i === acIndex ? ' active' : '');
      el.innerHTML = '<span class="cmd-ac-name">' + esc(item.token) + '</span>' +
                     '<span class="cmd-ac-desc">'  + esc(item.description) + '</span>';
      el.addEventListener('mousedown', (e) => { e.preventDefault(); selectItem(item); });
      cmdAC.appendChild(el);
    });
  }

  function acClose() {
    acVisible = false;
    acIndex   = -1;
    cmdAC.classList.remove('open');
    cmdAC.innerHTML = '';
  }

  function selectItem(item) {
    _currentItem = item;
    cmdInput.value = item.token;
    acClose();
    renderDynamicFields(item);
    // Focus first dynamic input if any
    const first = cmdDynFields.querySelector('input, select');
    if (first) first.focus();
  }

  cmdInput.addEventListener('input', () => {
    cmdResult.className = 'cmd-result-bar';
    const val = cmdInput.value.trim();
    if (!val) { acClose(); _currentItem = null; renderDynamicFields(null); return; }

    // Check for exact match — resolve immediately without showing dropdown
    const exact = acItems.find(i => i.token.toLowerCase() === val.toLowerCase());
    if (exact) { _currentItem = exact; acClose(); renderDynamicFields(exact); return; }

    _currentItem = null;
    renderDynamicFields(null);
    acRender(acFilter(val));
  });

  cmdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' || e.key === 'ArrowDown') {
      if (!acVisible && cmdInput.value.trim()) {
        acRender(acFilter(cmdInput.value.trim()));
      }
      if (acVisible) {
        e.preventDefault();
        acIndex = (acIndex + 1) % acFiltered.length;
        acAC_inner();
      }
    } else if (e.key === 'ArrowUp') {
      if (acVisible) {
        e.preventDefault();
        acIndex = (acIndex - 1 + acFiltered.length) % acFiltered.length;
        acAC_inner();
      }
    } else if (e.key === 'Enter') {
      if (acVisible && acIndex >= 0) {
        e.preventDefault();
        selectItem(acFiltered[acIndex]);
      } else if (_currentItem) {
        cmdSubmit.click();
      }
    } else if (e.key === 'Escape') {
      acClose();
    }
  });

  document.addEventListener('click', (e) => {
    if (!cmdInput.contains(e.target) && !cmdAC.contains(e.target)) acClose();
  });

  // ── Robustness + friendliness (issue #38) ────────────────────────────────
  // No more pure memorization: a browsable catalog of EVERY command, a live
  // usage hint under the input, and "did you mean" fuzzy suggestions for
  // near-misses instead of a silent no-op.

  const cmdHint    = document.getElementById('cmd-hint');
  const cmdBrowse  = document.getElementById('cmd-browse');
  const catalog    = document.getElementById('cmd-catalog');
  const catFilter  = document.getElementById('cmd-catalog-filter');
  const catList    = document.getElementById('cmd-catalog-list');
  const catSub     = document.getElementById('cmd-catalog-sub');
  const catClose   = document.getElementById('cmd-catalog-close');

  function _usageTokens(item) {
    if (!item) return '';
    const opts = item.leafOptions ?? [];
    const parts = [];
    for (const o of opts) {
      parts.push(o.required ? ('<' + o.name + '>') : ('[' + o.name + ']'));
    }
    return (parts.length ? ' ' : '') + parts.join(' ');
  }

  function _updateHint() {
    const val = (cmdInput.value ?? '').trim();
    if (!val) {
      cmdHint.innerHTML = 'type <b>/</b> to list commands — or <b>📖 Browse</b> for the full catalog';
      return;
    }
    if (_currentItem) {
      cmdHint.innerHTML = '<b>' + esc(_currentItem.token) + '</b>' +
        esc(_usageTokens(_currentItem)) +
        ' — ' + esc(_currentItem.description || 'runs ' + _currentItem.name);
      return;
    }
    // No exact command: fuzzy-suggest
    const lower = (val.startsWith('/') ? val : '/' + val).toLowerCase();
    const starts = acItems.filter(i => i.token.toLowerCase().startsWith(lower));
    const suggestion = starts.length
      ? starts
      : acItems.filter(i => {
          const t = i.token.toLowerCase();
          // token contains ALL typed words, any order
          return lower.split(/[\\s/]+/).filter(Boolean).every(w => t.includes(w));
        });
    if (suggestion.length) {
      cmdHint.innerHTML = 'did you mean ' +
        suggestion.slice(0, 3).map(i =>
          '<span class="did-you-mean" data-token="' + esc(i.token) + '">' + esc(i.token) + '</span>'
        ).join(' · ') + ' ?';
      cmdHint.querySelectorAll('.did-you-mean').forEach((el) => {
        el.addEventListener('click', () => {
          const item = acItems.find(i => i.token === el.getAttribute('data-token'));
          if (item) selectItem(item);
          _updateHint();
        });
      });
    } else {
      cmdHint.innerHTML = 'no command matches <b>' + esc(val) + '</b> — try <b>📖 Browse</b>';
    }
  }

  // ── Catalog overlay ──────────────────────────────────────────────────────
  function _catalogGroups(filter) {
    const q = (filter ?? '').toLowerCase().replace(/^[/]/, '');
    const groups = new Map(); // pluginId → items
    for (const cmd of ALL_COMMANDS) {
      const hasSubs = cmd.options.some(o => o.type === OPT_SUB || o.type === OPT_SUB_GROUP);
      const items = [];
      if (!hasSubs) {
        items.push({ token: '/' + cmd.name, description: cmd.description,
                     leafOptions: cmd.options, subcommand: null, name: cmd.name,
                     subcommandGroup: null });
      } else {
        for (const opt of cmd.options) {
          if (opt.type === OPT_SUB) {
            items.push({ token: '/' + cmd.name + ' ' + opt.name, description: opt.description,
                         leafOptions: opt.options ?? [], name: cmd.name,
                         subcommand: opt.name, subcommandGroup: null });
          } else if (opt.type === OPT_SUB_GROUP) {
            for (const sub of (opt.options ?? [])) {
              items.push({ token: '/' + cmd.name + ' ' + opt.name + ' ' + sub.name,
                           description: sub.description, leafOptions: sub.options ?? [],
                           name: cmd.name, subcommand: sub.name, subcommandGroup: opt.name });
            }
          }
        }
      }
      const key = cmd.pluginId || 'core';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(...items);
    }
    // Filter inside each group
    for (const [key, items] of groups) {
      if (!q) continue;
      groups.set(key, items.filter(i =>
        (i.token + ' ' + (i.description ?? '')).toLowerCase().includes(q)));
    }
    const out = [...groups.entries()].filter(([, items]) => items.length);

    // Chat commands (issue #38) — shown as their own group at the top.
    const chat = (CHAT_COMMANDS || [])
      .filter(c => !q || (c.trigger + ' ' + (c.response ?? '')).toLowerCase().includes(q))
      .map(c => ({ ...c, isChat: true }));
    if (chat.length) out.unshift(['chat (!) — viewers type these in chat', chat]);
    return out;
  }

  function _renderCatalog() {
    const groups = _catalogGroups(catFilter.value);
    const total = groups.reduce((n, [, items]) => n + items.length, 0);
    catSub.textContent = total + ' command' + (total === 1 ? '' : 's');
    let html = '';
    for (const [group, items] of groups) {
      html += '<div class="cmd-cat-group">' + esc(group) + '</div>';
      for (const i of items) {
        if (i.isChat) {
          html += '<div class="cmd-cat-item" style="cursor:default;opacity:.85">' +
            '<span class="cmd-cat-token">' + esc(i.trigger) + '</span>' +
            '<span class="cmd-cat-desc">' + esc(i.response ?? '') + '</span>' +
            '<span class="cmd-cat-usage">' + esc(i.platform || 'both platforms') + '</span></div>';
        } else {
          html += '<div class="cmd-cat-item" data-token="' + esc(i.token) + '">' +
            '<span class="cmd-cat-token">' + esc(i.token) + '</span>' +
            '<span class="cmd-cat-desc">' + esc(i.description ?? '') + '</span>' +
            '<span class="cmd-cat-usage">' + esc(_usageTokens(i)) + '</span></div>';
        }
      }
    }
    catList.innerHTML = html || '<div style="padding:20px;color:var(--muted);font-size:12px">nothing matches that filter</div>';
    catList.querySelectorAll('.cmd-cat-item').forEach((el) => {
      el.addEventListener('click', () => {
        const token = el.getAttribute('data-token');
        const item = acItems.find(i => i.token === token);
        if (item) { selectItem(item); closeCatalog(); }
      });
    });
  }

  function openCatalog() { catalog.classList.add('open'); catFilter.value = ''; _renderCatalog(); catFilter.focus(); }
  function closeCatalog() { catalog.classList.remove('open'); cmdInput.focus(); }

  cmdBrowse.addEventListener('click', openCatalog);
  catClose.addEventListener('click', closeCatalog);
  catalog.addEventListener('click', (e) => { if (e.target === catalog) closeCatalog(); });
  catFilter.addEventListener('input', _renderCatalog);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && catalog.classList.contains('open')) closeCatalog();
    if (e.key === '/' && !catalog.classList.contains('open') &&
        !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      e.preventDefault(); cmdInput.focus(); cmdInput.value = '/'; cmdInput.dispatchEvent(new Event('input'));
    }
  });

  // Live hint refresh on every input change (after the exact-match branch so
  // _currentItem is settled for this keystroke) and on selection.
  const _origSelectItem = selectItem;
  selectItem = function (item) { _origSelectItem(item); _updateHint(); };
  cmdInput.addEventListener('input', () => setTimeout(_updateHint, 0));
  _updateHint();

  // ── Dynamic fields ───────────────────────────────────────────────────────

  // ── Issue #43: chatter autocomplete for user-like option inputs ────────
  // Fetch /dashboard/chatters?q=<typed> (debounced 150 ms) and render a
  // suggestion dropdown under the input; ArrowUp/Down move, Enter/Tab or a
  // click picks, Escape closes. Suggestions are people who actually sent a
  // chat message in the last 10 minutes — "currently in chat" — which is
  // the exact audience the issue asked for.
  let _chatterACInput = null;   // input currently owning the dropdown
  let _chatterACList  = [];     // current suggestions (usernames)
  let _chatterACIdx   = -1;     // highlighted index
  let _chatterACTimer = null;   // debounce timer
  const _chatterACDiv = document.createElement('div');
  _chatterACDiv.className = 'chatter-ac';
  document.body.appendChild(_chatterACDiv);

  function _chatterACRender() {
    _chatterACDiv.innerHTML = '';
    if (!_chatterACList.length) { _chatterACDiv.classList.remove('open'); return; }
    _chatterACList.slice(0, 10).forEach((name, i) => {
      const row = document.createElement('div');
      row.className = 'chatter-ac-item' + (i === _chatterACIdx ? ' active' : '');
      row.textContent = name;
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        if (_chatterACInput) _chatterACInput.value = name;
        _chatterACClose();
      });
      _chatterACDiv.appendChild(row);
    });
    const rect = _chatterACInput.getBoundingClientRect();
    _chatterACDiv.style.left  = rect.left + 'px';
    _chatterACDiv.style.width = rect.width + 'px';
    _chatterACDiv.style.top    = (rect.bottom + 4) + 'px';
    _chatterACDiv.classList.add('open');
  }

  function _chatterACClose() {
    _chatterACDiv.classList.remove('open');
    _chatterACDiv.innerHTML = '';
    _chatterACList = [];
    _chatterACIdx  = -1;
  }

  function attachChatterAC(input) {
    input.addEventListener('focus', () => {
      _chatterACInput = input;
      input.dispatchEvent(new Event('input'));   // seed with everyone
    });
    input.addEventListener('input', () => {
      _chatterACInput = input;
      if (_chatterACTimer) clearTimeout(_chatterACTimer);
      _chatterACTimer = setTimeout(async () => {
        try {
          const resp = await fetch('/dashboard/chatters?q=' + encodeURIComponent(input.value.trim()));
          if (resp.status === 401) { window.location.href = '/dashboard/login?redirect=' + encodeURIComponent('/dashboard'); return; }
          const data = await resp.json();
          if (!data.ok || !_chatterACInput || _chatterACInput !== input) return;
          _chatterACList = data.usernames ?? [];
          _chatterACIdx  = -1;
          _chatterACRender();
        } catch { /* network blip — dropdown just stays closed */ }
      }, 150);
    });
    input.addEventListener('keydown', (e) => {
      if (!_chatterACDiv.classList.contains('open')) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        _chatterACIdx = (_chatterACIdx + 1) % Math.min(_chatterACList.length, 10);
        _chatterACRender();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        _chatterACIdx = (_chatterACIdx - 1 + Math.min(_chatterACList.length, 10)) % Math.min(_chatterACList.length, 10);
        _chatterACRender();
      } else if (e.key === 'Enter' && _chatterACIdx >= 0) {
        e.preventDefault();
        input.value = _chatterACList[_chatterACIdx];
        _chatterACClose();
      } else if (e.key === 'Tab' && _chatterACIdx >= 0) {
        e.preventDefault();
        input.value = _chatterACList[_chatterACIdx];
        _chatterACClose();
      } else if (e.key === 'Escape') {
        _chatterACClose();
      }
    });
    input.addEventListener('blur', () => {
      // Clicking a suggestion uses mousedown (prevents blur before pick);
      // a real blur outside closes after a tick.
      setTimeout(() => { if (document.activeElement !== input) _chatterACClose(); }, 120);
    });
  }

  function renderDynamicFields(item) {
    _currentInputs = {};
    cmdDynFields.innerHTML = '';
    if (!item || !item.leafOptions.length) return;

    for (const opt of item.leafOptions) {
      const wrap = document.createElement('div');
      wrap.className = 'cmd-field';

      const lbl = document.createElement('label');
      lbl.setAttribute('for', 'cmd-opt-' + opt.name);
      lbl.innerHTML = esc(opt.name.charAt(0).toUpperCase() + opt.name.slice(1)) +
        (opt.required ? ' <span style="color:var(--accent)">*</span>' : '');
      wrap.appendChild(lbl);

      let input;
      if (opt.choices && opt.choices.length) {
        input = document.createElement('select');
        input.className = 'cmd-select';
        if (!opt.required) {
          const none = document.createElement('option');
          none.value = ''; none.textContent = '—';
          input.appendChild(none);
        }
        for (const ch of opt.choices) {
          const o = document.createElement('option');
          o.value = ch.value; o.textContent = ch.name;
          input.appendChild(o);
        }
      } else {
        input = document.createElement('input');
        input.className = 'cmd-input' + (opt.name === 'reason' ? ' wide' : '');
        input.type = 'text';
        input.placeholder = opt.required ? opt.name : 'optional';
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') cmdSubmit.click(); });

        // ── Issue #43: user-like options autocomplete to live chatters ──
        // /ban, /vip, /unvip, /timeout, /points give … every command whose
        // option is named like a username (user, username, target, viewer)
        // gets a dropdown of people CURRENTLY IN CHAT (chatted in the last
        // 10 min), filtered live as the operator types. Selecting a
        // suggestion fills the input.
        if (/^(user|username|target|viewer|person|chatter)s?$/i.test(opt.name)) {
          attachChatterAC(input);
        }

        // ── Issue #60c: color options autofill the gradient catalog ──
        // /grantcolor's color field gets a native datalist of the ten named
        // gradients (browser dropdown, click or arrow-keys to fill — the
        // "color tab gets autofilled" ask) while staying FREE-FORM: a custom
        // #hex grant is still typed by hand, so this is a datalist rather
        // than the choices-select above, which would hard-lock the value.
        // GRADIENT_TABLE is the same baked catalog the chat column projects.
        if (/^(color|gradient)s?$/i.test(opt.name) && Object.keys(GRADIENT_TABLE).length) {
          const dl = document.createElement('datalist');
          dl.id = 'cmd-datalist-' + opt.name;
          for (const gradName of Object.keys(GRADIENT_TABLE)) {
            const o = document.createElement('option');
            o.value = gradName;
            dl.appendChild(o);
          }
          wrap.appendChild(dl);
          input.setAttribute('list', dl.id);
          input.placeholder = opt.required ? 'sunset, aurora… or #hex' : 'optional — sunset, aurora… or #hex';
        }
      }
      input.id = 'cmd-opt-' + opt.name;
      wrap.appendChild(input);
      cmdDynFields.appendChild(wrap);
      _currentInputs[opt.name] = input;
    }
  }

  // Collapse / expand panel — only on a true click, not after resize drag
  cmdHeader.addEventListener('click', (e) => {
    if (cmdResizing) return;
    if (e.target.closest('#cmd-resize')) return;
    const hidden = cmdPanelBody.classList.toggle('hidden');
    cmdToggle.textContent = hidden ? '▼' : '▲';
  });

  function showResult(lines) {
    // Colour ONLY explicit markers (review W2): legacy treated every plain
    // result line (queue listings, points output) as a warning because it
    // did not start with ✅. Plain output is neutral; ❌/⚠️ are errors,
    // all-✅ is success.
    const hasError = lines.some(l => l.startsWith('❌') || l.startsWith('⚠️'));
    const allOk    = lines.length > 0 && lines.every(l => l.startsWith('✅'));
    cmdResult.textContent = lines.join('\\n'); // NOTE: escaped — this client code lives inside a server-side template literal
    cmdResult.className   = 'cmd-result-bar visible ' + (hasError ? 'error' : allOk ? 'ok' : '');
  }

  cmdSubmit.addEventListener('click', async () => {
    if (!_currentItem) {
      showResult(['⚠️ Type a command first, e.g. /ban or /queue list']);
      cmdInput.focus();
      return;
    }

    const optionValues = {};
    let missingField = null;
    for (const opt of _currentItem.leafOptions) {
      const el  = _currentInputs[opt.name];
      const val = el ? el.value.trim() : '';
      if (opt.required && !val) { missingField = opt.name; break; }
      if (val) optionValues[opt.name] = val;
    }

    if (missingField) {
      showResult(['⚠️ ' + missingField.charAt(0).toUpperCase() + missingField.slice(1) + ' is required']);
      if (_currentInputs[missingField]) _currentInputs[missingField].focus();
      return;
    }

    // Pass subcommand info as special keys so the server can set them on the synthetic interaction
    if (_currentItem.subcommand)      optionValues._subcommand      = _currentItem.subcommand;
    if (_currentItem.subcommandGroup) optionValues._subcommandGroup = _currentItem.subcommandGroup;

    cmdSubmit.disabled  = true;
    cmdResult.className = 'cmd-result-bar';

    try {
      const resp = await fetch('/dashboard/command', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ name: _currentItem.name, options: optionValues }),
      });
      if (resp.status === 401) {
        // Session expired (review W2): the server now returns a real 401
        // for programmatic requests — redirect instead of throwing an
        // "Unexpected token <" parse error and looping.
        window.location.href = '/dashboard/login?redirect=' + encodeURIComponent('/dashboard');
        return;
      }
      const data = await resp.json();
      showResult(data.results ?? ['⚠️ No response from server']);
    } catch (e) {
      showResult(['❌ Request failed: ' + e.message]);
    } finally {
      cmdSubmit.disabled = false;
    }
  });

})();
</script>
</body>
</html>`;
}


module.exports = { buildDashboardPage };
