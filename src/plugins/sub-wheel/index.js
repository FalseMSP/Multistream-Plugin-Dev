'use strict';

/**
 * Plugin: sub-wheel (issue #37)
 * ─────────────────────────────────────────────────────────────────────────────
 * "List of all currently subscribed channels" — every current Twitch sub and
 * YouTube channel member, in ONE overlay element: a scrolling wheel.
 *
 *   • Data source: member-tiers (the single source of truth for who is a
 *     supporter and at which tier — see listMembers()).
 *   • Tier styling: t2 names render RED, t3 names render RAINBOW
 *     (animated hue rotation). t1/plain get the default style; YouTube
 *     members and Twitch subs share the same tier ladder.
 *   • Refresh: on every member-tiers change signal (this plugin listens to
 *     the member-tiers module via onMembersChanged) AND a slow 30 s
 *     re-read safety net so a missed signal self-heals.
 *   • Render: GET /sub-wheel — a standalone OBS browser-source page
 *     (same pattern as onscreen-text). The page consumes SSE section
 *     updates pushed by updateSection(); names scroll continuously in a
 *     horizontal wheel — an infinite marquee that keeps the whole list
 *     visible over time without needing a tall overlay slot.
 *
 * Wheel semantics ("scrolling wheel"): the full list scrolls horizontally
 * through the overlay in a loop. Duplicate the strip once in the DOM so
 * the animation can wrap seamlessly; pause on hover via CSS.
 */

const path   = require('path');
const fs     = require('fs');
const log    = require('../../logger');
const overlay = require('../../overlay-server');
const memberTiers = require('../member-tiers');

const OVERLAY_HTML = path.join(__dirname, 'overlay.html');
const SECTION_ID  = 'sub-wheel';
const REFRESH_MS  = 30 * 1000; // safety-net re-read of member-tiers state

let _refreshTimer = null;

/** Current member list → section data payload for the overlay. */
function _buildData() {
  const members = memberTiers.listMembers();
  return {
    members,
    counts: {
      total:    members.length,
      twitch:   members.filter(m => m.platform === 'twitch').length,
      youtube:  members.filter(m => m.platform === 'youtube').length,
      t2:       members.filter(m => m.tier === 2).length,
      t3:       members.filter(m => m.tier === 3).length,
    },
    updatedAt: Date.now(),
  };
}

/** Push the current member list to every connected overlay page. */
function pushUpdate() {
  try {
    overlay.updateSection(SECTION_ID, _buildData());
  } catch (err) {
    log.error('[sub-wheel] updateSection failed:', err.message);
  }
}

// Issue #42 — declare the page for the dashboard's Overlays tab. The
// section + route register at module top level too (same model as
// onscreen-text / sub-counter / stream-stats): the page is loadable the
// moment the plugin file is required, independent of init timing.
overlay.registerSection(SECTION_ID, {
  title: 'Sub Wheel',
  order: 56,
  render: (function render() {}).toString(), // standalone page renders itself
});

overlay.addRoute('/sub-wheel', (req, res) => {
  try {
    const html = fs.readFileSync(OVERLAY_HTML, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch (e) {
    log.error('[sub-wheel] Could not read overlay.html:', e.message);
    res.writeHead(500); res.end('Sub wheel overlay not found');
  }
});

overlay.registerOverlayPage('/sub-wheel', {
  title:       'Sub Wheel',
  description: 'Every current sub & member scrolling top-down as a vertical wheel — platform colors, red t2, rainbow t3.',
  width:       400,
  height:      600,
  order:       56,
  sectionId:   SECTION_ID,
  source:      'sub-wheel',
});

function init() {

  // Live updates: member-tiers notifies on every record/clear/rename
  // migration. The lazy require inside member-tiers' own onMembersChanged
  // registration keeps the load order safe (member-tiers may load after
  // this plugin alphabetically — 'sub-wheel' > 'member-tiers').
  try {
    memberTiers.onMembersChanged?.(pushUpdate);
  } catch { /* older member-tiers without the hook — the timer below covers it */ }

  // Safety net: re-read the tier table periodically. Covers restarts,
  // missed signals, and any mutation path that doesn't fire the hook.
  _refreshTimer = setInterval(() => {
    try { pushUpdate(); } catch (e) { log.error('[sub-wheel] refresh error:', e.message); }
  }, REFRESH_MS);
  _refreshTimer.unref?.();

  pushUpdate();
  log.info('[sub-wheel] Registered. Overlay: http://127.0.0.1:2999/sub-wheel');
}

function processMessage(msg) {
  return { message: msg }; // passthrough — this is a display surface only
}

module.exports = {
  id: 'sub-wheel',
  init,
  processMessage,

  // Test hooks
  _pushUpdate: pushUpdate,
  _buildData,
};
