'use strict';

/**
 * Live-editable plugin configuration registry (issue #39).
 *
 * Plugins declare tunable knobs (config.register) instead of one-shot
 * process.env reads; the Plugin Map edits them live (set-plugin-config
 * action), values persist to plugin-config.json and re-apply at boot
 * (applyPersisted — called before plugin init).
 *
 * Knob spec: { label, type: 'number'|'boolean'|'string', min?, max?, step?,
 *   options?, env?, describe?, get: fn, set: fn }. `env` documents the env
 *   var the knob supersedes; `describe()` feeds the live one-liner under the
 *   editor field. Specs hold closures and are never serialized — list()
 *   projects them into plain data for the graph payload.
 */

const fs   = require('fs');
const path = require('path');
const log  = require('../logger');

/** Single persisted store, next to the plugins dir. */
const CONFIG_FILE = path.join(__dirname, 'plugin-config.json');

/**
 * pluginId → Map(key → spec). Specs hold live get/set closures, so they are
 * NEVER serialized into graph payloads — list() projects them into plain data.
 */
const _knobs = new Map();

/** Plugin ids that failed validation at register() time (reported once). */
const _warned = new Set();

// ── persistence ─────────────────────────────────────────────────────────────

/** Read plugin-config.json → { pluginId: { key: value } } ({} when absent). */
function _readFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  } catch { return {}; } // absent or corrupt — treat as empty
}

/** Write the store back to plugin-config.json (best effort). */
function _writeFile(store) {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(store, null, 2));
  } catch (err) {
    log.warn('[plugin-config] Could not persist plugin-config.json:', err.message);
  }
}

// ── registration ────────────────────────────────────────────────────────────

/**
 * Declare an editable knob for a plugin.
 *
 * @param {string} pluginId plugin id (e.g. 'sfx')
 * @param {string} key      variable name (e.g. 'masterVolume')
 * @param {object} spec     { label, type, min?, max?, step?, options?, env?,
 *                           describe?, get, set }
 */
function register(pluginId, key, spec) {
  if (typeof pluginId !== 'string' || !pluginId) return _badSpec(pluginId, key, 'missing pluginId');
  if (typeof key !== 'string' || !key)           return _badSpec(pluginId, key, 'missing key');
  if (typeof spec?.get !== 'function')           return _badSpec(pluginId, key, 'spec.get must be a function');
  if (typeof spec?.set !== 'function')           return _badSpec(pluginId, key, 'spec.set must be a function');

  const type = spec.type ?? 'string';
  if (!['number', 'boolean', 'string'].includes(type)) return _badSpec(pluginId, key, `unknown type "${type}"`);

  if (!_knobs.has(pluginId)) _knobs.set(pluginId, new Map());
  _knobs.get(pluginId).set(key, { ...spec, type });
}

function _badSpec(pluginId, key, why) {
  const tag = `${pluginId}.${key}`;
  if (_warned.has(tag)) return;
  _warned.add(tag);
  log.warn(`[plugin-config] Ignoring invalid knob ${tag}: ${why}`);
}

// ── read / edit ─────────────────────────────────────────────────────────────

/** Which knob keys a plugin declared (empty array when none). */
function keysFor(pluginId) {
  return [...(_knobs.get(pluginId)?.keys() ?? [])];
}

/** Current effective value of one knob (undefined when unknown). */
function get(pluginId, key) {
  const spec = _knobs.get(pluginId)?.get(key);
  try { return spec ? spec.get() : undefined; }
  catch { return undefined; }
}

/**
 * Apply a new value through the plugin's live setter + persist.
 * Validation: type check, then min/max for numbers and options for enums.
 *
 * @returns {{ ok: boolean, error?: string, value?: any, applied?: any }}
 */
function set(pluginId, key, value) {
  const spec = _knobs.get(pluginId)?.get(key);
  if (!spec) return { ok: false, error: `Unknown config knob: ${pluginId}.${key}` };

  let v = value;
  if (spec.type === 'number') {
    v = Number(value);
    if (!Number.isFinite(v)) return { ok: false, error: `${key}: expected a number` };
    if (spec.min !== undefined && v < spec.min) return { ok: false, error: `${key}: min ${spec.min}` };
    if (spec.max !== undefined && v > spec.max) return { ok: false, error: `${key}: max ${spec.max}` };
  } else if (spec.type === 'boolean') {
    if (typeof value !== 'boolean') return { ok: false, error: `${key}: expected true/false` };
  } else {
    v = String(value);
    if (Array.isArray(spec.options) && spec.options.length > 0 && !spec.options.includes(v)) {
      return { ok: false, error: `${key}: must be one of ${spec.options.join(', ')}` };
    }
  }

  let applied;
  try { applied = spec.set(v); } catch (err) {
    return { ok: false, error: `${key}: setter failed — ${err.message}` };
  }

  // Persist even when a plugin keeps a private representation — the store
  // remembers the requested value; re-applied verbatim at next boot.
  const store = _readFile();
  if (!store[pluginId] || typeof store[pluginId] !== 'object') store[pluginId] = {};
  store[pluginId][key] = v;
  _writeFile(store);

  log.info(`[plugin-config] ${pluginId}.${key} → ${JSON.stringify(v)}`);
  return { ok: true, value: v, applied };
}

/** True when plugin-config.json holds a value for this knob (boot hint). */
function hasPersisted(pluginId, key) {
  const v = _readFile()[pluginId]?.[key];
  return v !== undefined;
}

/**
 * Re-apply every persisted value through its knob's live setter. Called at
 * boot (before any plugin init) and after re-enable in the Plugin Map so the
 * JSON store is the source of truth, not the last process's env.
 *
 * @returns {number} count of values applied
 */
function applyPersisted() {
  const store = _readFile();
  let count = 0;
  for (const [pluginId, kv] of Object.entries(store)) {
    if (!kv || typeof kv !== 'object') continue;
    for (const [key, value] of Object.entries(kv)) {
      const spec = _knobs.get(pluginId)?.get(key);
      if (!spec) continue; // plugin removed the knob or is itself removed
      try { spec.set(value); count++; }
      catch (err) { log.warn(`[plugin-config] Could not re-apply ${pluginId}.${key}:`, err.message); }
    }
  }
  if (count) log.info(`[plugin-config] Re-applied ${count} persisted value(s) from plugin-config.json`);
  return count;
}

/**
 * Serializable projection for the Plugin Map's graph data. Live closures are
 * stripped; each knob renders as plain data with its current value.
 */
function list() {
  const out = {};
  for (const [pluginId, kv] of _knobs) {
    out[pluginId] = [...kv.entries()].map(([key, spec]) => {
      let value;
      try { value = spec.get(); } catch { value = undefined; }
      let describe;
      try { describe = spec.describe?.() ?? null; } catch { describe = null; }
      return {
        key, value, describe,
        label:    spec.label    ?? key,
        type:     spec.type,
        min:      spec.min, max: spec.max, step: spec.step,
        options:  spec.options ?? undefined,
        env:      spec.env,     // the env var this knob supersedes, if any
        persisted: hasPersisted(pluginId, key),
      };
    });
  }
  return out;
}

/** Test hook: drop every registration + the persisted file. */
function _resetForTests() {
  _knobs.clear();
  _warned.clear();
  try { fs.rmSync(CONFIG_FILE, { force: true }); } catch {}
}

module.exports = {
  CONFIG_FILE,
  register,
  keysFor,
  get,
  set,
  hasPersisted,
  applyPersisted,
  list,
  _resetForTests,
};
