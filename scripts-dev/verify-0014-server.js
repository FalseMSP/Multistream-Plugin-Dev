// Browser-verification server for patch 0014 (issues #41–#46).
// Boots the REAL plugin set, dashboard page and overlay server with mock
// credentials, seeds member-tiers + chatters + a canned command with
// $fields, then serves everything for the headless browser to click
// through: Overlays tab open/click/menu, command user-field autocomplete,
// stream-stats split header, sub-wheel vertical wheel.
// Usage: node scripts-dev/verify-0014-server.js  (exits after 6 minutes)
process.env.DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || 'mock';
process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || 'mock-token';
process.env.STREAM_INFO_POLL_SECONDS = '15';

const http = require('http');

const plugins = require('../src/plugins/index');
plugins.loadPlugins();

const { buildDashboardPage } = require('../src/dashboard/views/dashboard-page');
const dashboard = require('../src/dashboard');

// — seed state so the pages have something real to render —
const memberTiers = require('../src/plugins/member-tiers');
memberTiers.recordTier?.('maple_t1', 1, 'twitch', 'seed');
memberTiers.recordTier?.('oak_t2', 2, 'twitch', 'seed');
memberTiers.recordTier?.('birch_t2yt', 2, 'youtube', 'seed');
memberTiers.recordTier?.('cedar_t3', 3, 'twitch', 'seed');
memberTiers.recordTier?.('fir_t3yt', 3, 'youtube', 'seed');
memberTiers.recordTier?.('elm_t1yt', 1, 'youtube', 'seed');

const chatters = require('../src/chatters');
chatters.noteChatter({ platform: 'twitch', username: 'speedy' });
chatters.noteChatter({ platform: 'twitch', username: 'sparkle' });
chatters.noteChatter({ platform: 'youtube', username: 'ytnadia' });
chatters.noteChatter({ platform: 'youtube', username: 'zenmax' });

// A canned command with replacement fields — shows in !commands catalog.
const commandsList = require('../src/plugins/commands-list');
commandsList.registerCommand('!socials', 'https://everywhere.example — $viewcount watching $game');

// Stream-stats widget: force a LIVE-looking payload with a platform split
// so the split header/chart render with data (the real poller has no
// credentials in the sandbox).
const streamStats = require('../src/plugins/stream-stats');
dashboard.updateWidget('stream-stats', {
  updatedAt: Date.now(),
  csvName: 'verify.csv',
  session: {
    live: true,
    game: 'Geometry Dash',
    title: 'verification run',
    viewers: 137,
    twitchViewers: 92,
    ytViewers: 45,
    startedAt: Date.now() - 42 * 60 * 1000,
    endedAt: null,
    peak: 150, peakAt: Date.now() - 10 * 60 * 1000,
    twitchPeak: 101, ytPeak: 49,
    avg: 120, count: 6, durationMs: 42 * 60 * 1000,
    samples: [
      [Math.floor((Date.now() - 300000) / 1000), 100, 0, 70, 30],
      [Math.floor((Date.now() - 240000) / 1000), 120, 0, 80, 40],
      [Math.floor((Date.now() - 180000) / 1000), 137, 0, 92, 45],
      [Math.floor((Date.now() - 120000) / 1000), 128, 0, 90, 38],
      [Math.floor((Date.now() - 60000) / 1000), 137, 0, 92, 45],
    ],
    games: ['Geometry Dash'],
  },
});

// sub-wheel section: push the seeded member list
require('../src/plugins/sub-wheel')._pushUpdate();

const html = buildDashboardPage();
console.log('dashboard page built:', html.length, 'bytes');

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  // fall through to the REAL overlay server for /sub-wheel, /onscreen-text,
  // /sse, /state/*, /dashboard/chatters (mounted below).
  overlayHandler(req, res);
});

let overlayHandler = (req, res) => { res.writeHead(503); res.end('not ready'); };
const { startOverlayServer } = require('../src/overlay-server');
const overlayServer = require('../src/overlay-server');
const osrv = startOverlayServer(2999);

// Mount the dashboard route table (auth gate, /dashboard/chatters,
// /dashboard/action, …) on the overlay server — same call index.js makes.
dashboard.mountOnOverlayServer(overlayServer);

// share its handler for the proxy on 4321
overlayHandler = osrv._events?.request ? osrv._events.request : overlayHandler;

server.listen(4321, '127.0.0.1', () => console.log('verify server: http://127.0.0.1:4321/'));
setTimeout(() => { console.log('verify server exiting'); process.exit(0); }, 6 * 60 * 1000);
