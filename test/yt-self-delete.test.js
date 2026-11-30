'use strict';

/**
 * yt-self-delete.test.js — issue #24 regression: self-deletes are never
 * "banned by moderator". A self-deleted message is announced as a delete,
 * struck on the dashboard ("deleted by user") and dropped from the overlay,
 * while genuine moderator deletions still ban-guess.
 *
 * Run: node test/yt-self-delete.test.js
 */

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
async function run() {
  for (const { name, fn } of tests) {
    let timer;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error('TEST TIMEOUT (5s)')), 5000);
    });
    try {
      await Promise.race([fn(), timeout]);
      passed++; console.log(`  ok  ${name}`);
    } catch (e) {
      failed++; console.error(`  FAIL ${name}\n      ${e.message}`);
    } finally { clearTimeout(timer); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

const BANS_FILE = path.join(__dirname, '..', 'src', 'bans.json');
const priorBans = fs.existsSync(BANS_FILE) ? fs.readFileSync(BANS_FILE, 'utf8') : null;
try { fs.unlinkSync(BANS_FILE); } catch {}

const bannedUsers = require('../src/banned-users');
const banWatch    = require('../src/yt-ban-watch');
const queue       = require('../src/queue');

function makeSession() { return { participantCache: new Map(), _banWatch: undefined }; }
function cleanup() { for (const b of bannedUsers.listBanned()) bannedUsers.markUnbanned(b.username); }

// Wired like index.js: watcher → queue.pushMessageDelete → this consumer.
const deleteEvents = [];
banWatch.setMessageDeleteEmitter((del) => queue.pushMessageDelete(del));
queue.onMessageDelete((del) => deleteEvents.push(del));

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── watcher: self-deletes never ban, they announce ──');
// ═════════════════════════════════════════════════════════════════════════════

test('retracted:true self-delete emits a delete event, never a ban (issue #24)', () => {
  cleanup();
  const session = makeSession();
  banWatch.recordMessage(session, { id: 'yt_msg_1', username: 'selfdeleter', channelId: 'UC_1' });
  const marks = [];
  const listener = (e) => marks.push(e);
  bannedUsers.onBan(listener);
  deleteEvents.length = 0;
  try {
    const marked = banWatch.handleAction(session, {
      type: 'markChatItemAsDeletedAction', targetId: 'yt_msg_1', retracted: true,
    }, 'vid');
    assert.strictEqual(marked, false, 'a self-delete is not a ban mark');
    assert.strictEqual(marks.length, 0, 'no markBanned may fire for a self-delete');
    assert.strictEqual(deleteEvents.length, 1, 'one delete event');
    assert.strictEqual(deleteEvents[0].platform, 'youtube');
    assert.strictEqual(deleteEvents[0].username, 'selfdeleter');
    assert.strictEqual(deleteEvents[0].messageId, 'yt_msg_1');
    assert.strictEqual(bannedUsers.isBanned('selfdeleter'), false, 'viewer stays off the books');
  } finally { bannedUsers.offBan(listener); }
});

test('THREE retracted self-deletes still never ban (old ban-guess path, issue #24)', () => {
  cleanup();
  const session = makeSession();
  for (const id of ['o1', 'o2', 'o3']) {
    banWatch.recordMessage(session, { id, username: 'shyviewer', channelId: 'UC_SHY' });
  }
  const marks = [];
  const listener = (e) => marks.push(e);
  bannedUsers.onBan(listener);
  deleteEvents.length = 0;
  try {
    for (const id of ['o1', 'o2', 'o3']) {
      banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: id, retracted: true }, 'vid');
    }
    assert.strictEqual(marks.length, 0, 'three own-message retracts must NOT trip the ban threshold');
    assert.strictEqual(deleteEvents.length, 3, 'each retraction announces its own delete');
    assert.strictEqual(bannedUsers.isBanned('shyviewer'), false);
  } finally { bannedUsers.offBan(listener); }
});

test('executor === author (case-insensitive) is a self-delete, not moderation', () => {
  cleanup();
  const session = makeSession();
  banWatch.recordMessage(session, { id: 'yt_msg_2', username: 'TidyViewer', channelId: 'UC_2' });
  const marks = [];
  const listener = (e) => marks.push(e);
  bannedUsers.onBan(listener);
  deleteEvents.length = 0;
  try {
    banWatch.handleAction(session, {
      type: 'markChatItemAsDeletedAction',
      targetId: 'yt_msg_2',
      retracted: false,
      executor: 'tidyviewer', // the named deleter IS the author
    }, 'vid');
    assert.strictEqual(marks.length, 0, 'the author deleting their own line is not a mod delete');
    assert.strictEqual(deleteEvents.length, 1);
    assert.strictEqual(deleteEvents[0].messageId, 'yt_msg_2');
    assert.strictEqual(bannedUsers.isBanned('TidyViewer'), false);
  } finally { bannedUsers.offBan(listener); }
});

test('a named OTHER moderator still counts toward the ban guess (unchanged)', () => {
  cleanup();
  const session = makeSession();
  for (const id of ['g1', 'g2', 'g3']) {
    banWatch.recordMessage(session, { id, username: 'spammy', channelId: 'UC_G' });
  }
  const marks = [];
  const listener = (e) => marks.push(e);
  bannedUsers.onBan(listener);
  deleteEvents.length = 0;
  try {
    for (const id of ['g1', 'g2', 'g3']) {
      banWatch.handleAction(session, {
        type: 'markChatItemAsDeletedAction', targetId: id, retracted: false, executor: 'ModKevin',
      }, 'vid');
    }
    assert.strictEqual(marks.length, 1, 'three mod-deleted messages still ban-guess');
    assert.strictEqual(marks[0].bannedBy, 'ModKevin');
    assert.strictEqual(deleteEvents.length, 0, 'mod deletes are not self-deletes — no delete events');
  } finally { bannedUsers.offBan(listener); }
});

test('paired delete actions for one target announce exactly once (dedupe)', () => {
  cleanup();
  const session = makeSession();
  banWatch.recordMessage(session, { id: 'yt_msg_3', username: 'dupuser', channelId: 'UC_3' });
  deleteEvents.length = 0;
  // markChatItemAsDeletedAction can be followed by removeChatItemAction for the same item.
  banWatch.handleAction(session, { type: 'markChatItemAsDeletedAction', targetId: 'yt_msg_3', retracted: true }, 'vid');
  banWatch.handleAction(session, { type: 'removeChatItemAction', targetId: 'yt_msg_3' }, 'vid');
  assert.strictEqual(deleteEvents.length, 1, 'one announcement per self-deleted message');
});

test('self-delete of an unknown/aged-out message is skipped silently', () => {
  cleanup();
  const session = makeSession();
  deleteEvents.length = 0;
  const marked = banWatch.handleAction(session, {
    type: 'markChatItemAsDeletedAction', targetId: 'ghost_id', retracted: true,
  }, 'vid');
  assert.strictEqual(marked, false);
  assert.strictEqual(deleteEvents.length, 0, 'cannot attribute → nothing to announce');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── queue: pushMessageDelete routes to consumers ──');
// ═════════════════════════════════════════════════════════════════════════════

test('queue.pushMessageDelete routes to consumers (index.js wiring shape)', () => {
  const seen = [];
  const fn = (del) => seen.push(del);
  queue.onMessageDelete(fn);
  queue.pushMessageDelete({ platform: 'youtube', username: 'quser', messageId: 'yt_q_1' });
  queue.pushMessageDelete({ platform: 'youtube', username: 'quser' }); // no messageId → dropped
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].messageId, 'yt_q_1');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── dashboard: the ONE row is struck, shows "deleted by user" ──');
// ═════════════════════════════════════════════════════════════════════════════

// Spy on the dashboard SSE broadcaster before widget-registry binds it
// (same pattern as ban-visibility.test.js).
const dashSse = require('../src/dashboard/sse');
const broadcasts = [];
const realDashBroadcast = dashSse.broadcast;
dashSse.broadcast = (payload) => { broadcasts.push(payload); };
const widgetRegistryPath = require.resolve('../src/dashboard/widget-registry.js');
delete require.cache[widgetRegistryPath];
const widgetRegistry = require(widgetRegistryPath);

test('widget-registry stamps the matching row deletedByUser and broadcasts message-delete', () => {
  cleanup();
  widgetRegistry.registerWidget('chat-overlay-youtube', { title: 't', icon: '', order: 1, render: 'function render(){}' });
  widgetRegistry.registerWidget('chat-overlay-combined', { title: 'c', icon: '', order: 2, render: 'function render(){}' });
  widgetRegistry.pushChatMessage({ platform: 'youtube', username: 'selfdeleter', message: 'oops', sourceId: 'yt_msg_9' });
  widgetRegistry.pushChatMessage({ platform: 'youtube', username: 'selfdeleter', message: 'keeps', sourceId: 'yt_msg_8' });
  broadcasts.length = 0;

  const found = widgetRegistry.markChatMessageDeleted({ platform: 'youtube', username: 'selfdeleter', messageId: 'yt_msg_9' });

  assert.strictEqual(found, true, 'the stored row is matched by sourceId');
  const msgs = widgetRegistry._widgetsMap().get('chat-overlay-youtube').data.messages;
  const struck   = msgs.find((m) => m.sourceId === 'yt_msg_9');
  const untouched = msgs.find((m) => m.sourceId === 'yt_msg_8');
  assert.strictEqual(struck.deletedByUser, true, 'the self-deleted message is stamped');
  assert.strictEqual(struck.banned, false, 'and is NOT marked banned');
  assert.strictEqual(untouched.deletedByUser ?? false, false, 'their other message is untouched');
  const evt = broadcasts.find((b) => b.type === 'message-delete');
  assert.ok(evt, 'message-delete event broadcast to dashboard SSE clients');
  assert.strictEqual(evt.messageId, 'yt_msg_9');
  assert.strictEqual(evt.username, 'selfdeleter');
});

test('repeated marks are idempotent (one event, no double stamping)', () => {
  cleanup();
  broadcasts.length = 0;
  widgetRegistry.pushChatMessage({ platform: 'youtube', username: 'selfdeleter', message: 'double', sourceId: 'yt_msg_10' });
  const first  = widgetRegistry.markChatMessageDeleted({ platform: 'youtube', username: 'selfdeleter', messageId: 'yt_msg_10' });
  const second = widgetRegistry.markChatMessageDeleted({ platform: 'youtube', username: 'selfdeleter', messageId: 'yt_msg_10' });
  assert.strictEqual(first, true, 'first mark matches the stored row');
  assert.strictEqual(second, false, 'second mark on the struck row is a no-op');
  assert.strictEqual(broadcasts.filter((b) => b.type === 'message-delete').length, 1,
    'exactly one message-delete event for the pair');
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── OBS overlay: exactly the one row leaves ──');
// ═════════════════════════════════════════════════════════════════════════════

const overlayServer = require('../src/overlay-server');
const overlayEvents = [];
const realBroadcastEvent = overlayServer.broadcastEvent;
overlayServer.broadcastEvent = (payload) => { overlayEvents.push(payload); };
const zchatPath = require.resolve('../src/plugins/zchat-overlay/index.js');
delete require.cache[zchatPath];
const zchat = require(zchatPath);

let overlayOnMessage = null;
zchat.init({ queue: { onMessage: (fn) => { overlayOnMessage = fn; } } });

test('overlay keeps the sourceId so a self-delete can target one row', () => {
  overlayOnMessage({ platform: 'youtube', username: 'Tidy', message: 'keep', sourceId: 'ytA' });
  overlayOnMessage({ platform: 'youtube', username: 'Tidy', message: 'gone', sourceId: 'ytB' });
  const removed = zchat.removeMessage('ytB');
  assert.strictEqual(removed, 2, 'the row leaves the youtube feed AND the combined feed');
  const ev = overlayEvents.find((e) => e.type === 'msg-delete');
  assert.ok(ev, 'msg-delete event goes to the live overlay pages');
  assert.strictEqual(ev.messageId, 'ytB');
});

test('the viewer\'s OTHER rows stay — a self-delete is not a ban purge', () => {
  const html = zchat.buildPage('youtube');
  assert.ok(html.includes('removeMessageRow'), 'page script drops self-deleted rows');
  assert.ok(html.includes("msg.type === 'msg-delete'"), 'page script handles the msg-delete event');
  assert.ok(html.includes('dataset.sid'), 'rows carry their platform message id for the lookup');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  for (const s of scripts) new vm.Script(s, { filename: 'overlay-self-delete.js' });
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── dashboard page: chip + strike + SSE branch ──');
// ═════════════════════════════════════════════════════════════════════════════

test('dashboard page renders the "deleted by user" chip and message-delete branch', () => {
  const { buildDashboardPage } = require('../src/dashboard/views/dashboard-page');
  const html = buildDashboardPage({ widgets: [], commands: [], initialData: {} });
  assert.ok(html.includes('.chat-msg--deleted'), 'self-deleted row CSS missing');
  assert.ok(html.includes('.chat-delmeta'), '"deleted by user" chip CSS missing');
  assert.ok(html.includes("'deleted by user'"), 'chip text missing');
  assert.ok(html.includes('markDeletedInFeed'), 'live restyle helper missing');
  assert.ok(html.includes("msg.type === 'message-delete'"), 'SSE message-delete branch missing');
  assert.ok(html.includes('deletedByUser'), 'stamped rows must render struck on bootstrap');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  for (const s of scripts) new vm.Script(s, { filename: 'dashboard-self-delete.js' });
});

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n── wiring needles (index.js / youtube.js) ──');
// ═════════════════════════════════════════════════════════════════════════════

test('needle guards: emitter wired, sourceId threaded, exported APIs exist', () => {
  const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.ok(idx.includes('setMessageDeleteEmitter'), 'index.js must wire the watcher emitter');
  assert.ok(idx.includes('queue.pushMessageDelete'), 'index.js must forward self-deletes into the queue');
  assert.ok(idx.includes('onMessageDelete'), 'index.js must consume delete events');
  assert.ok(idx.includes('markChatMessageDeleted'), 'index.js must strike the dashboard row');
  const yt = fs.readFileSync(path.join(__dirname, '..', 'src', 'youtube.js'), 'utf8');
  assert.ok(yt.includes('sourceId: id'), 'youtube.js must thread the chat item id as sourceId');
  const q = fs.readFileSync(path.join(__dirname, '..', 'src', 'queue.js'), 'utf8');
  assert.ok(q.includes('pushMessageDelete') && q.includes('onMessageDelete'), 'queue exports both sides');
  const reg = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'widget-registry.js'), 'utf8');
  assert.ok(reg.includes('markChatMessageDeleted'), 'widget-registry implements the stamp');
  const overlay = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'zchat-overlay', 'index.js'), 'utf8');
  assert.ok(overlay.includes('removeMessage'), 'overlay implements removeMessage');
});

// ═════════════════════════════════════════════════════════════════════════════
// Cleanup — restore spies, leave no test bans behind.
// ═════════════════════════════════════════════════════════════════════════════

cleanup();
dashSse.broadcast = realDashBroadcast;
overlayServer.broadcastEvent = realBroadcastEvent;
if (priorBans !== null) fs.writeFileSync(BANS_FILE, priorBans);
else { try { fs.unlinkSync(BANS_FILE); } catch {} }

run();
