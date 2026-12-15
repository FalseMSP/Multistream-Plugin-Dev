'use strict';

/**
 * punishment-tracker plugin (issue #50)
 * ─────────────────────────────────────────────────────────────────────────────
 * "create a punishment tracker for people": track how many times a person
 * was punished, the reasons (if the platform reports them), and the total
 * time they ACTUALLY spent banned — "if a person gets unbanned quickly they
 * shouldn't be credited with the full 10 hours, only the brief seconds
 * they were genuinely unable to chat."
 *
 * Data sources — the banned-users registry is the single choke point every
 * ban flows through (dashboard buttons, Discord /ban, Twitch UI mods, the
 * YouTube ban watcher):
 *   • bannedUsers.onBan      → open a punishment record { at, reason,
 *                              bannedBy, platform, durationSec (timeouts) }.
 *   • bannedUsers.onUnban    → close the open record; actualSec = now − at.
 *   • Expired timeouts       → the registry flips isBanned() to false when
 *                              the TTL lapses; a lazy sweep on every
 *                              summary() closes such records with
 *                              actualSec = min(now − at, durationSec).
 *   • Chat self-heal         → bannedUsers.noteChat lifts a stale mark when
 *                              a "banned" viewer chats again (Twitch UI
 *                              unban); that fires onUnban → same close path.
 *
 * Actual-time semantics:
 *   • timeout:  actualSec is capped at durationSec (it can only end early).
 *   • permanent ban: the record stays OPEN until an unban/chat-return is
 *     observed; a summary shows it as "ongoing", with the running total
 *     growing until then.
 *
 * Persistence: punishments.json —
 *   { "<lowercase username>": { count, totalSec, ongoingAt, ongoingStart,
 *     records: [{ at, until|null, durationSec|null, actualSec|null, reason,
 *                 bannedBy, platform, closedAt }] } }
 * Debounced save (2 s), same pattern as every other keyed store.
 *
 * Public API (click-info #49 and other consumers):
 *   tracker.summary(username) → { count, totalSec, ongoing, records }
 *   tracker.notePunishment(username, { reason, ... }) → manual record
 *   (for punishment paths the registry misses, e.g. a warned-then-kicked
 *   viewer a mod wants on the books)
 */

const fs   = require('fs');
const path = require('path');
const log  = require('../../logger');
const bannedUsers = require('../../banned-users');

const DATA_FILE = path.join(__dirname, 'punishments.json');

/** @type {Map<string, object>} lowercase username → person record */
const _data = new Map();

let _saveTimer = null;

function _scheduleSave() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(Object.fromEntries(_data), null, 2));
    } catch (err) {
      log.error('[punishment-tracker] Failed to save punishments:', err.message);
    }
  }, 2000);
}

function _load() {
  if (!fs.existsSync(DATA_FILE)) return;
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const [name, rec] of Object.entries(data)) {
      if (!rec || typeof rec !== 'object') continue;
      _data.set(name, {
        count:    Number(rec.count)    || 0,
        totalSec: Number(rec.totalSec) || 0,
        records:  Array.isArray(rec.records)
          ? rec.records.filter(r => r && typeof r === 'object' && r.at)
          : [],
      });
    }
    log.info(`[punishment-tracker] Loaded ${_data.size} punished viewer(s).`);
  } catch (err) {
    log.warn('[punishment-tracker] Could not read punishments file:', err.message);
  }
}

// ─── Record lifecycle ───────────────────────────────────────────────────────

function _person(username) {
  const key = String(username ?? '').toLowerCase();
  if (!key) return null;
  let rec = _data.get(key);
  if (!rec) {
    rec = { count: 0, totalSec: 0, records: [] };
    _data.set(key, rec);
  }
  return rec;
}

/**
 * Open a punishment record. Called from the registry's onBan signal (which
 * dedupes direct-call + IRC-echo double reports) and from the public
 * notePunishment() for paths the registry misses.
 */
function _open(username, info = {}) {
  const rec = _person(username);
  if (!rec) return null;
  // One open record at a time: a second punishment while one is open
  // (permanent ban re-issued, or a ban race) closes the previous one at
  // "until now" — the person was continuously banned.
  _closeOpen(rec, Date.now());
  const record = {
    at:          Date.now(),
    until:       info.until ?? null,          // timeouts: expiry ms; perm: null
    durationSec: info.durationSec ?? null,    // timeouts: sentenced seconds
    actualSec:   null,                        // filled when the record closes
    reason:      info.reason ?? '',
    bannedBy:    info.bannedBy ?? '',
    platform:    info.platform ?? '',
    closedAt:    null,
  };
  rec.count   += 1;
  rec.records.push(record);
  _scheduleSave();
  log.info(
    `[punishment-tracker] ${username} punished (#${rec.count})` +
    `${record.platform ? ` on ${record.platform}` : ''}` +
    `${record.durationSec ? ` — timeout ${record.durationSec}s` : ' — permanent ban'}` +
    `${record.reason ? ` (reason: ${record.reason})` : ''}`
  );
  return record;
}

/**
 * Close a person's open record at `now`: actualSec = now − at, capped at
 * the sentenced duration for timeouts. Adds the actual time to totalSec.
 */
function _closeOpen(rec, now) {
  const open = rec.records.find(r => !r.closedAt);
  if (!open) return;
  const elapsed = Math.max(0, Math.round((now - open.at) / 1000));
  open.actualSec = open.durationSec != null ? Math.min(elapsed, open.durationSec) : elapsed;
  open.closedAt  = now;
  rec.totalSec  += open.actualSec;
  _scheduleSave();
}

/** Close open records whose timeout TTL already lapsed (lazy sweep). */
function _sweepExpired() {
  const now = Date.now();
  for (const rec of _data.values()) {
    const open = rec.records.find(r => !r.closedAt);
    if (!open) continue;
    if (open.until != null && open.until <= now) _closeOpen(rec, now);
  }
}

// ─── Registry signals ────────────────────────────────────────────────────────

function _onBan(entry) {
  _open(entry.username, {
    until:       entry.until ?? null,
    durationSec: entry.until != null
      ? Math.max(1, Math.round((entry.until - (entry.at ?? Date.now())) / 1000))
      : null,
    reason:   entry.reason   ?? '',
    bannedBy: entry.bannedBy ?? '',
    platform: entry.platform ?? '',
  });
}

function _onUnban(entry) {
  const rec = _data.get(String(entry.username ?? '').toLowerCase());
  if (!rec) return;
  _closeOpen(rec, Date.now());
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Manual record for punishment paths the registry never sees. Same shape
 * as registry-fed records.
 */
function notePunishment(username, info = {}) {
  return _open(username, info);
}

/**
 * A viewer's punishment summary.
 *   count     — total punishments (open one included)
 *   totalSec  — total time ACTUALLY spent banned (closed records)
 *   ongoing   — true when a punishment is currently open
 *   ongoingSec— seconds the open punishment has run so far (0 when none)
 *   records   — full history, newest last
 * @returns {{ count: number, totalSec: number, ongoing: boolean, ongoingSec: number, records: object[] }}
 */
function summary(username) {
  _sweepExpired();
  const rec = _data.get(String(username ?? '').toLowerCase());
  if (!rec) return { count: 0, totalSec: 0, ongoing: false, ongoingSec: 0, records: [] };
  const now = Date.now();
  const open = rec.records.find(r => !r.closedAt);
  const ongoingSec = open ? Math.max(0, Math.round((now - open.at) / 1000)) : 0;
  return {
    count:     rec.count,
    totalSec:  rec.totalSec,
    ongoing:   !!open,
    ongoingSec,
    records:   rec.records.map(r => ({ ...r })),
  };
}

// ─── Plugin lifecycle ────────────────────────────────────────────────────────

function init() {
  _load();
  bannedUsers.onBan(_onBan);
  bannedUsers.onUnban(_onUnban);
}

async function processMessage(msg) {
  // A still-marked viewer chatting again means the platform ban is gone —
  // bannedUsers.noteChat (queue.pushMessage) lifts the registry mark and
  // fires onUnban, which closes our open record. Nothing to do here except
  // the lazy sweep, which keeps long-open timeout records honest.
  return { message: msg };
}

module.exports = {
  id: 'punishment-tracker',
  init,
  processMessage,

  // Public API
  summary,
  notePunishment,

  // Test-only hooks (not part of the plugin contract)
  _resetForTest() {
    _data.clear();
    if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
    try { fs.unlinkSync(DATA_FILE); } catch {}
  },
  _closeOpenForTest(now = Date.now()) {
    for (const rec of _data.values()) _closeOpen(rec, now);
  },
};
