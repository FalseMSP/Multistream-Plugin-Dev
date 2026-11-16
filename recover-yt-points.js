#!/usr/bin/env node
// recover-yt-points.js — one-off importer for the yt-points economy reset.
//
// WHAT HAPPENED: the W3 review fix changed 0yt-points' POINTS_FILE from
//   <wherever-you-launched-the-bot>/.yt-points.json   (process.cwd())
// to the fixed plugin directory:
//   <repo>/src/plugins/0yt-points/.yt-points.json
// The bot now reads the new path, finds nothing, and starts an empty
// economy — the old balances still exist wherever the bot used to be
// launched from. This script finds those orphaned files and merges them
// into the canonical location.
//
// MERGE RULE: per-username MAX across all sources and the live file.
// Taking the max can never fabricate points the viewer never held (unlike
// summing, which would re-award spent points); it only restores the highest
// balance on record.
//
// SAFETY: re-runnable. Every imported source file is renamed to
// .yt-points.json.imported-<timestamp> so a second run can't double-import;
// an existing live file is backed up to .yt-points.json.bak-<timestamp>
// before it is modified. Nothing is deleted. --dry shows the plan only.
//
// USAGE (from the bot repo root, or anywhere with --root):
//   node recover-yt-points.js --dry     # preview, no writes
//   node recover-yt-points.js           # do it
//   node recover-yt-points.js --root /path/to/repo [--dir /extra/search/dir]...
//
// Zero dependencies — plain Node fs/path. Node 14+.

'use strict';
const fs = require('fs');
const path = require('path');

const DRY = process.argv.includes('--dry');
const argAfter = (flag) => {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')
    ? path.resolve(process.argv[i + 1]) : null;
};

// ── 1. Locate the bot repo (plugin dir) ─────────────────────────────────────
const PLUGIN_MARKER = 'index.js';
function findRoot() {
  const candidates = [];
  const explicit = argAfter('--root');
  if (explicit) candidates.push(explicit);
  // Script sitting in the repo root itself (drop-in style)?
  candidates.push(path.dirname(__filename));
  // Walk up from cwd — handles `node scripts/recover-yt-points.js` too.
  let d = process.cwd();
  for (let i = 0; i < 8 && d !== path.dirname(d); i++, d = path.dirname(d)) {
    candidates.push(d);
  }
  for (const c of candidates) {
    const pluginDir = path.join(c, 'src', 'plugins', '0yt-points');
    if (fs.existsSync(path.join(pluginDir, PLUGIN_MARKER)) ||
        fs.existsSync(path.join(pluginDir, 'index.js'))) {
      return c;
    }
  }
  return null;
}

const ROOT = findRoot();
if (!ROOT) {
  console.error(
    '[recover] Could not find the bot repo (expected src/plugins/0yt-points).\n' +
    '           Run from the repo root, or pass  --root /path/to/repo');
  process.exit(2);
}
const TARGET = path.join(ROOT, 'src', 'plugins', '0yt-points', '.yt-points.json');
console.log(`[recover] repo root : ${ROOT}`);
console.log(`[recover] target   : ${TARGET}`);

// ── 2. Collect candidate source files ──────────────────────────────────────
const NAME = '.yt-points.json';
const extraDirs = [];
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] === '--dir' && process.argv[i + 1]) extraDirs.push(path.resolve(process.argv[i + 1]));
}

// Bounded scan: depth ≤ 3, skip heavy/irrelevant trees. Returns absolute
// paths of files named .yt-points.json found under `start`.
function scan(start) {
  const found = [];
  const SKIP = new Set(['node_modules', '.git', '.cache', 'AppData', 'Library',
    'Cache', 'Caches', 'site-packages', 'proc', 'sys', 'dev']);
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }                       // unreadable → skip silently
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name === NAME) { found.push(p); continue; }
      if (e.isDirectory() && depth < 3 && !SKIP.has(e.name) && !e.name.startsWith('.')) {
        walk(p, depth + 1);
      }
    }
  };
  walk(start, 0);
  return found;
}

const candidates = new Set();
candidates.add(path.join(ROOT, NAME));                       // bot launched from repo root
candidates.add(path.join(process.cwd(), NAME));               // launched from wherever you ran node
if (process.env.HOME) candidates.add(path.join(process.env.HOME, NAME)); // launched from ~
for (const d of extraDirs) candidates.add(path.join(d, NAME));
for (const d of [ROOT, process.env.HOME, ...extraDirs].filter(Boolean)) {
  for (const f of scan(d)) candidates.add(f);                // nested launch dirs, clones
}

const sources = [...candidates].filter((f) => {
  try { return fs.statSync(f).isFile() && path.resolve(f) !== path.resolve(TARGET); }
  catch { return false; }
}).filter((f) => !path.basename(f).startsWith(NAME + '.imported')); // never re-import
console.log(`[recover] ${sources.length} candidate source file(s) found`);

// ── 3. Read + validate (same rules as the plugin's _loadPoints) ─────────────
function readPoints(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) { console.warn(`[recover]   unreadable, skipping: ${file} (${e.code})`); return null; }
  try { return JSON.parse(raw); }
  catch (e) { console.warn(`[recover]   corrupt JSON, skipping: ${file} (${e.message})`); return null; }
}

const merged = {};    // username → best (max) value seen
const imported = []; // files that actually parsed — only these get renamed
let totalGood = 0, totalBad = 0;
for (const f of sources) {
  const data = readPoints(f);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    if (data) console.warn(`[recover]   not an object, skipping: ${f}`);
    continue;                                             // NOT renamed — its contents were never merged
  }
  let good = 0;
  for (const [user, pts] of Object.entries(data)) {
    const key = String(user).toLowerCase();               // plugin lowercases
    if (typeof pts === 'number' && Number.isFinite(pts) && pts >= 0) {
      merged[key] = Math.max(merged[key] ?? -1, Math.floor(pts));
      good++;
    } else {
      totalBad++;
    }
  }
  totalGood += good;
  imported.push(f);
  console.log(`[recover]   ${f} → ${good} valid balance(s)`);
}

// Fold in the live file (if any) so the max-merge never lowers it.
let liveCount = 0;
try {
  if (fs.existsSync(TARGET)) {
    const live = JSON.parse(fs.readFileSync(TARGET, 'utf8'));
    for (const [user, pts] of Object.entries(live)) {
      if (typeof pts === 'number' && Number.isFinite(pts) && pts >= 0) {
        merged[String(user).toLowerCase()] = Math.max(merged[String(user).toLowerCase()] ?? -1, Math.floor(pts));
        liveCount++;
      }
    }
  }
} catch (e) { console.warn(`[recover] live file unreadable (${e.message}) — will be backed up, not merged`); }

if (imported.length === 0) {
  console.log('\n[recover] No importable .yt-points.json found anywhere.');
  console.log('[recover] Search a machine/drive where an older copy of the bot ran,');
  console.log('[recover] then re-run with:  node recover-yt-points.js --dir /that/path');
  process.exit(0);
}

console.log(`\n[recover] merged ${totalGood} source balance(s) + ${liveCount} live balance(s)` +
  (totalBad ? `, skipped ${totalBad} invalid entr${totalBad === 1 ? 'y' : 'ies'}` : ''));
const top = Object.entries(merged).sort((a, b) => b[1] - a[1]).slice(0, 8);
for (const [u, p] of top) console.log(`[recover]   ${u.padEnd(20)} ${p}`);
if (Object.keys(merged).length > 8) console.log(`[recover]   … ${Object.keys(merged).length - 8} more`);

// ── 4. Write (unless --dry) ─────────────────────────────────────────────────
if (DRY) {
  console.log('\n[recover] DRY RUN — nothing written. Re-run without --dry to apply.');
  process.exit(0);
}

const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
try {
  if (fs.existsSync(TARGET)) {
    fs.copyFileSync(TARGET, `${TARGET}.bak-${ts}`);
    console.log(`[recover] backed up live file → .bak-${ts}`);
  }
  fs.writeFileSync(TARGET, JSON.stringify(merged, null, 2) + '\n');
  console.log(`[recover] wrote ${Object.keys(merged).length} balance(s) → ${TARGET}`);
  for (const f of imported) {
    fs.renameSync(f, `${f}.imported-${ts}`);
    console.log(`[recover] renamed source → ${path.basename(f)}.imported-${ts}`);
  }
} catch (e) {
  console.error(`[recover] FAILED mid-write: ${e.message} — target may be incomplete;`);
  console.error('[recover] restore from the .bak-* file next to it if needed.');
  process.exit(1);
}

console.log('\n[recover] Done. Restart the bot — _loadPoints() will pick the file up.');
