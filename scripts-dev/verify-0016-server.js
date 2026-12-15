// Browser-verification server for patch 0016 ($ autocomplete in ALL text
// fields + the sub-wheel seamless-loop follow-up). Boots the REAL plugin
// set, dashboard page and overlay server with mock credentials, registers a
// KNOWN replacement field ($acverifygame), seeds onscreen-text + sub-wheel
// state, then serves everything for the headless browser to drive the real
// SSE paths: typing "$" in several kinds of text fields (popup, filter,
// completion) and the sub-wheel's no-op re-push / membership-change loop
// continuity.
// Usage: node scripts-dev/verify-0016-server.js  (kill when done)
process.env.DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || 'mock';
process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || 'mock-token';
process.env.STREAM_INFO_POLL_SECONDS = '15';

const http = require('http');

const plugins = require('../src/plugins/index');
plugins.loadPlugins();

const { buildDashboardPage } = require('../src/dashboard/views/dashboard-page');
const dashboard = require('../src/dashboard');

// A KNOWN replacement field the browser check targets.
const rf = require('../src/replacement-fields');
rf.registerField('$acverifygame', () => 'Geometry Dash', {
  description: 'verification field (patch 0016)',
});

// Seed an onscreen-text message using the field — the widget row must show
// the RESOLVED preview ("Geometry Dash night!") under the raw text.
const onscreen = require('../src/plugins/onscreen-text');
onscreen._resetForTest?.();
onscreen._addMessage('$acverifygame night!');

// Seed members so the sub-wheel overlay renders a REAL strip via its own
// render() — the seamless-loop browser check drives the genuine SSE path
// (no-op re-push + membership-change phase carry) against this data.
const memberTiers = require('../src/plugins/member-tiers');
memberTiers.recordTier?.('maple_t1', 1, 'twitch', 'seed');
memberTiers.recordTier?.('oak_t2', 2, 'twitch', 'seed');
memberTiers.recordTier?.('birch_t2yt', 2, 'youtube', 'seed');
memberTiers.recordTier?.('cedar_t3', 3, 'twitch', 'seed');
memberTiers.recordTier?.('fir_t3yt', 3, 'youtube', 'seed');
memberTiers.recordTier?.('elm_t1yt', 1, 'youtube', 'seed');
require('../src/plugins/sub-wheel')._pushUpdate();

const html = buildDashboardPage();
console.log('dashboard page built:', html.length, 'bytes');

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  // Test-control endpoints: trigger the REAL server-side sub-wheel pushes.
  //   /ctl/wheel-noop   — same-list re-push (updatedAt differs, members identical)
  //   /ctl/wheel-change — real membership change (new member recorded, then push)
  if (url === '/ctl/wheel-noop') {
    require('../src/plugins/sub-wheel')._pushUpdate();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  if (url === '/ctl/wheel-change') {
    const mt = require('../src/plugins/member-tiers');
    mt.recordTier?.('newjoiner_t1', 1, 'twitch', 'seed');
    require('../src/plugins/sub-wheel')._pushUpdate();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  if (url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  overlayHandler(req, res);
});

let overlayHandler = (req, res) => { res.writeHead(503); res.end('not ready'); };
const { startOverlayServer } = require('../src/overlay-server');
const overlayServer = require('../src/overlay-server');
const osrv = startOverlayServer(2999);
dashboard.mountOnOverlayServer(overlayServer);
overlayHandler = osrv._events?.request ? osrv._events.request : overlayHandler;

server.listen(4322, '127.0.0.1', () => console.log('verify-0016: http://127.0.0.1:4322/'));
