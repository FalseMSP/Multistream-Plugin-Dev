'use strict';

/**
 * onscreen-text plugin (issue #33 + follow-ups)
 * ─────────────────────────────────
 * A centered rotating text overlay for OBS — "onscreen text".
 *
 *   • Observed via a standalone browser source: http://127.0.0.1:2999/onscreen-text
 *     (own route, transparent background, text centered both axes).
 *   • Rotates through the message list on a fixed cadence (default 10 s,
 *     ROTATE_SECONDS env). A fade swap keeps the change soft, matching the
 *     style of the other text elements (Inter font stack, white text with
 *     the same soft shadow the sub-counter/onscreen overlays use).
 *   • GROUPS: messages tagged with the same group name form one block in
 *     the list and ONE slot in the rotation — a → B → c → repeat. Each time
 *     the rotation reaches the group slot it shows the NEXT member of the
 *     group (round-robin: d, then e, then f, then d again). Groups are
 *     managed entirely by DRAG & DROP in the dashboard widget:
 *       – drag a row ONTO another row (middle band) → group them together
 *         (new auto-named group, or join the target's group)
 *       – drag to the top/bottom band of a row → place as an ungrouped
 *         single there (leaves any group)
 *       – drag a group's header → move the whole block
 *       – drop a block ON a row/group → merge them
 *       – double-click a group name (or ✎) → rename; × on the header →
 *         ungroup (members keep their places as singles)
 *     No arrow buttons, no prompt dialogs.
 *   • HIDE: any message (grouped or not) can be hidden from the rotation
 *     without deleting it — the Hide/Unhide toggle in the dashboard widget.
 *     Hidden entries keep their place in the list and survive restarts.
 *   • INVARIANT: entries sharing a group name are always contiguous in
 *     the list (mutations keep it; _normalize repairs hand-edited state
 *     files by renaming discontiguous runs). The widget renders blocks
 *     from contiguous runs.
 *   • The list persists in messages.json across restarts, together with
 *     the rotation pointer, so a bot restart mid-rotation resumes where it
 *     left off. A legacy plain-string list is migrated to entry objects
 *     on first load.
 *   • Empty list (or everything hidden) → overlay renders nothing
 *     (fully transparent, no artifacts).
 */

const fs        = require('fs');
const path      = require('path');
const log       = require('../../logger');
const dashboard = require('../../dashboard');
const overlay   = require('../../overlay-server');
const replacementFields = require('../../replacement-fields'); // issue #44

const OVERLAY_HTML = path.resolve(__dirname, 'overlay.html');
const STATE_FILE   = path.resolve(__dirname, 'messages.json');

// ── Config ──────────────────────────────────────────────────────────────────

// Live knob (fullscreen Plugin Map): rotation period in seconds, editable
// in the browser and persisted. Clamped exactly like the old env-only path
// (3–120 s); env var stays the boot default. ROTATE_MS becomes a live
// function so each rotation re-reads the current value.
const config = require('../plugin-config');
let _rotateSeconds = Math.min(120, Math.max(3,
  parseInt(process.env.ONSCREEN_TEXT_ROTATE_SECONDS ?? '10', 10) || 10));
const ROTATE_MS = () => _rotateSeconds * 1000;
config.register('onscreen-text', 'rotateSeconds', {
  label: 'Rotation period (s)', type: 'number', min: 3, max: 120, step: 1, env: 'ONSCREEN_TEXT_ROTATE_SECONDS',
  get: () => _rotateSeconds, set: v => { _rotateSeconds = v; },
  describe: () => _rotateSeconds + 's per message',
});

const MAX_MESSAGES  = 50;   // sanity cap — a rotation list, not a chat log
const MAX_TEXT_LEN  = 300;   // one line of onscreen text, not an essay
const MAX_GROUP_LEN = 40;    // a group tag, not a paragraph
const MAX_COND_LEN  = 200;   // a visibility rule, not a program

// Condition heartbeat cadence (second-wave fields follow-up): re-check
// conditions this often while any unhidden message has one. 5 s is well
// under the shortest rotation period (3 s is possible but 5 s keeps a
// gated message appearing promptly after a $poll / $queue / $timer change
// without a push storm; the heartbeat itself is a no-op when nothing
// changed — see _init).
const COND_HEARTBEAT_MS = 5000;

// Last [conditionOk, conditionExplain] per message, for the heartbeat's
// push-only-on-change check (stringified comparison).
let _lastCondSnapshot = null;

// ── State ────────────────────────────────────────────────────────────────────

/**
 * Stored shape (v2): { messages: Array<{ text, group?, hidden?, condition? }>, index: number }
 * `index` is the position in the SLOT sequence (see _buildSlots), not the
 * raw message list — the overlay walks slots, so that is the pointer that
 * must persist for restart-resume.
 *
 * Issue #55 — `condition` (optional): a visibility rule evaluated against
 * live stream state on every payload build. Grammar (clauses AND together):
 *   game = "VALORANT"      only while the live category is VALORANT
 *   game != "VALORANT"     never while playing VALORANT (the issue example:
 *                          "if game = VALORANT disable a certain message")
 *   live = true | live = false
 *   $recentDono != "no donations yet"
 *   $subs > 100
 *   $title ~ "level requests"     only while the stream title CONTAINS the
 *                                 phrase (case-insensitive) — the canonical
 *                                 contains use-case; !~ negates it.
 * Any registered replacement field ($game, $viewcount, $recentDono, $recentSub,
 * $title, $subs, plugin-registered ones…) can be the LEFT side of a clause,
 * compared with = / != (string, case-insensitive), ~ / !~ (contains /
 * not-contains, case-insensitive substring), or > / >= / < / <= (numeric —
 * non-numeric field values fail the comparison). Quoted or bare values;
 * unknown fields / malformed clauses are ignored (treated as always-true);
 * the raw rule string is kept verbatim in state and shown in the dashboard row.
 * @type {{ messages: object[], index: number }}
 */
let _state = { messages: [], index: 0 };

/** Normalise one persisted entry (or legacy plain string) to the v2 shape. */
function _entry(raw) {
  if (typeof raw === 'string') return { text: raw };   // legacy migration
  if (!raw || typeof raw !== 'object' || typeof raw.text !== 'string') return null;
  const e = { text: raw.text };
  if (typeof raw.group === 'string' && raw.group.trim()) e.group = raw.group.trim().slice(0, MAX_GROUP_LEN);
  if (raw.hidden === true) e.hidden = true;
  if (typeof raw.condition === 'string' && raw.condition.trim()) e.condition = raw.condition.trim().slice(0, MAX_COND_LEN);
  return e;
}

function _loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (Array.isArray(raw?.messages)) {
      _state.messages = raw.messages.map(_entry).filter(Boolean);
    }
    if (Number.isInteger(raw?.index)) _state.index = raw.index;
  } catch { /* absent or corrupt — start with an empty list */ }
  _normalize();
  _clampIndex();
}

function _saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(_state, null, 2));
  } catch (err) {
    log.warn('[onscreen-text] Could not persist messages:', err.message);
  }
}

function _clampIndex() {
  const slots = _buildSlots().length;
  if (slots === 0) _state.index = 0;
  else _state.index = Math.min(Math.max(0, _state.index), slots - 1);
}

/**
 * Repair the contiguity invariant: same-group entries must sit next to each
 * other (a group is one BLOCK in the list / one rotation slot). A hand-edited
 * or externally-written state file may violate it; later discontiguous runs
 * of a duplicated group name get renamed ("group name 2", …) so each block
 * is its own group. Mutations never need this — they keep the invariant by
 * construction — this is the load-time safety net.
 */
function _normalize() {
  const seen = new Set();
  let prev = null;
  for (const e of _state.messages) {
    if (!e.group) { prev = null; continue; }
    if (e.group !== prev && seen.has(e.group)) {
      // discontiguous duplicate run → rename it apart
      let n = 2;
      while (seen.has(`${e.group} ${n}`)) n++;
      e.group = `${e.group} ${n}`;
    }
    seen.add(e.group);
    prev = e.group;
  }
}

// ── Rotation model: slots ──────────────────────────────────────────────────
//
// One rotation slot per UNGROUPED visible message, plus one slot per distinct
// visible group (≈ contiguous block). A group slot rotates through its
// members round-robin: each time the rotation reaches it, it shows the NEXT
// member (memberIndex advances in the overlay, kept in sync by the payload's
// member cursors). That is the requested behaviour: the rotation goes
// a → B → c → repeat, and B shows d, then e, then f on successive laps.
//
// `src` fields carry the source list index so mutations can locate the slot
// holding a given entry (the overlay ignores them).
//
// Issue #55: "visible" now ALSO means "its condition passes right now" —
// a slot whose every member fails (single) or all of whose members fail
// (group) is left out of the sequence entirely, exactly like hidden
// entries. The overlay therefore skips it without a flicker.

/**
 * Current stream state for condition evaluation (#55), read lazily so the
 * module loads in plugin-order isolation (tests) without stream-info.
 * @returns {{ game: string|null, live: boolean }}
 */
function _streamState() {
  try {
    const si = require('../../stream-info');
    return { game: si.getActiveGame()?.name ?? null, live: !!si.isLive() };
  } catch {
    return { game: null, live: false };
  }
}

/**
 * Does this entry's condition pass against the current stream state?
 * Entries without a condition always pass. See the state-shape doc above
 * for the grammar; malformed clauses are ignored (never hide a message
 * because its rule has a typo — that would be unreadable AND invisible).
 *
 * Clause forms (AND together):
 *   game|live  (=|!=|>|>=|<|<=)  value     — stream state fields (#55)
 *   $field     (=|!=|>|>=|<|<=)  value     — any registered replacement
 *                                            field, resolved live; the
 *                                            comparison is string-based for
 *                                            = / != (case-insensitive) and
 *                                            numeric for the ordering ops.
 *   $field     ~  value                    — contains: the live field value
 *                                            CONTAINS value as a substring
 *                                            (case-insensitive). The canonical
 *                                            example: "$title ~ \"level requests\""
 *                                            — show a message only while the
 *                                            stream title has that phrase in it.
 *   $field     !~ value                    — does not contain (negation).
 *
 * @param {{ condition?: string }} entry
 * @param {{ game: string|null, live: boolean }} [state] current stream state
 */
function _conditionPasses(entry, state = _streamState()) {
  const rule = entry?.condition;
  if (typeof rule !== 'string' || !rule.trim()) return true;
  for (const verdict of _explainCondition(rule, state)) {
    if (verdict.pass === false) return false;
  }
  return true;
}

/**
 * Per-clause breakdown of one condition rule against the given stream
 * state — the dashboard's "why is it off right now?" view. Returns one
 * record per clause, in order:
 *   { raw, field, op, want, have, pass, malformed }
 * `malformed: true` marks a clause the grammar couldn't parse (treated as
 * always-true by _conditionPasses — surfaced here so a typo is VISIBLE in
 * the UI instead of silently passing). `have` is the live field value the
 * clause was evaluated against, `want` the (lowercased) literal.
 * @param {string} rule
 * @param {{ game: string|null, live: boolean }} [state]
 * @returns {Array<{raw: string, field: string, op: string, want: string, have: string, pass: boolean, malformed?: boolean}>}
 */
function _explainCondition(rule, state = _streamState()) {
  const out = [];
  if (typeof rule !== 'string' || !rule.trim()) return out;
  for (const clause of rule.split(/\s+(?=(?:game|live|\$)\b)/i)) {
    // !~ (not-contains) must be matched BEFORE the bare = / != alternation
    // — otherwise "!~" is never a valid operator token and the clause is
    // dropped as malformed, silently passing as always-true.
    const m = /^\s*(game|live|\$[A-Za-z0-9_]+)\s*(!~|~|!?=|!=|>=?|<=?)\s*"?([^"]*?)"?\s*$/i.exec(clause);
    if (!m) {
      out.push({ raw: clause.trim(), field: '', op: '', want: '', have: '', pass: true, malformed: true });
      continue;
    }
    const field = m[1].toLowerCase();
    const op    = m[2].toLowerCase();
    const want  = m[3].trim().toLowerCase();
    const have  = field.startsWith('$')
      ? replacementFields.applyFields(field) // resolve the live field value
      : field === 'game'
        ? String(state.game ?? '')
        : String(state.live);
    let pass = true;
    // Contains / not-contains — substring, case-insensitive, both #55
    // fields and $fields. Runs before the numeric branch: ~ is its own op.
    if (op === '~' || op === '!~') {
      const has = have.toLowerCase().includes(want);
      pass = op === '~' ? has : !has;
    } else if (field.startsWith('$') && (op === '>' || op === '>=' || op === '<' || op === '<=')) {
      // Numeric ordering ops for $fields ("$subs > 100"): both sides must
      // parse as numbers, else the clause fails (never half-match text).
      const a = Number(String(have).replace(/,/g, '').trim());
      const b = Number(want.replace(/,/g, '').trim());
      pass = Number.isFinite(a) && Number.isFinite(b) &&
        ((op === '>'  && a >  b) ||
         (op === '>=' && a >= b) ||
         (op === '<'  && a <  b) ||
         (op === '<=' && a <= b));
    } else {
      // = / !=: string comparison, case-insensitive (both #55 fields and $fields).
      pass = op.includes('!') ? have.toLowerCase() !== want : have.toLowerCase() === want;
    }
    out.push({ raw: clause.trim(), field, op, want, have, pass });
  }
  return out;
}

/**
 * Build the visible rotation sequence in list order. Returns slot objects:
 *   { kind: 'single', text, group: null, src }
 *   { kind: 'group',  group, members: [{text, mi, src}] }  — mi = member cursor
 */
function _buildSlots() {
  const slots = [];
  const byGroup = new Map();
  _state.messages.forEach((e, src) => {
    if (e.hidden) return;                        // hidden: not in rotation
    if (!_conditionPasses(e)) return;             // condition fails: skipped this cycle (#55)
    if (!e.group) {
      slots.push({ kind: 'single', text: e.text, group: null, src });
    } else {
      let s = byGroup.get(e.group);
      if (!s) {
        s = { kind: 'group', group: e.group, members: [] };
        byGroup.set(e.group, s);
        slots.push(s);                            // slot placed at the block's position
      }
      s.members.push({ text: e.text, mi: 0, src });
    }
  });
  return slots;
}

/** Slot index whose slot contains the entry at list index `idx`. */
function _slotOf(idx) {
  const slots = _buildSlots();
  for (let si = 0; si < slots.length; si++) {
    const s = slots[si];
    if (s.kind === 'single' && s.src === idx) return si;
    if (s.kind === 'group'  && s.members.some(m => m.src === idx)) return si;
  }
  return -1;
}

function _payload() {
  const slots  = _buildSlots();
  const visibleCount = _state.messages.filter(e => !e.hidden).length;
  const hiddenCount  = _state.messages.length - visibleCount;
  const state = _streamState();
  return {
    messages: _state.messages.map(e => ({
      text:  e.text,
      group: e.group ?? null,
      hidden: !!e.hidden,
      condition: e.condition ?? null,
      // Per-row live verdict (#55): the dashboard shows "off right now" for
      // entries whose condition currently fails.
      conditionOk: _conditionPasses(e, state),
      // Per-clause evaluation breakdown (contains-op follow-up): the
      // dashboard renders each clause as "field → current value → op →
      // verdict" so the operator sees WHY a rule is off right now (and
      // sees a typo'd clause instead of it silently passing).
      conditionExplain: e.condition ? _explainCondition(e.condition, state) : null,
    })),
    slots,
    index:   _state.index,
    rotateMs: ROTATE_MS(),
    count:   _state.messages.length,
    visibleCount,
    hiddenCount,
    // Live stream state for the condition UI (what "game" currently means).
    streamState: state,
    // Issue #44 — replacement-field support:
    //   resolved:        per-SLOT resolved text (overlay page consumes;
    //                   group slots carry member-aligned arrays)
    //   resolvedPreview: per-LIST-INDEX resolved text (dashboard rows use;
    //                   index-aligned with `messages`, hidden included so
    //                   unhiding shows the right preview)
    // (The `fields` registry list moved out of this payload: the global
    // dashboard autocomplete embeds it page-wide now, so the widget no
    // longer needs its own copy.)
    // The raw text stays authoritative in messages/slots; editing,
    // grouping and persistence all keep the $fields unexpanded.
    resolved: (function () {
      const out = [];
      for (const s of slots) {
        if (s.kind === 'single') out.push(replacementFields.applyFields(s.text));
        else out.push(s.members.map(m => replacementFields.applyFields(m.text)));
      }
      return out;
    })(),
    resolvedPreview: _state.messages.map(e => replacementFields.applyFields(e.text)),
  };
}

function _notify() {
  const data = _payload();
  dashboard.updateWidget('onscreen-text', data);
  overlay.updateSection('onscreen-text', data);
}

// ── Group helpers ────────────────────────────────────────────────────────────

/** Fresh, unused group name for "drop row on row to create a group". */
function _nextGroupName() {
  const used = new Set(_state.messages.filter(e => e.group).map(e => e.group));
  let n = 1;
  while (used.has(`group ${n}`)) n++;
  return `group ${n}`;
}

/**
 * [first, last] indices of `entry`'s contiguous group block inside `list`
 * (entry itself included), or null when the entry is ungrouped.
 */
function _blockBounds(list, entry) {
  if (!entry.group) return null;
  const g = list.indexOf(entry);
  if (g === -1) return null;
  let first = g;
  while (first > 0 && list[first - 1].group === entry.group) first--;
  let last = first;
  while (last + 1 < list.length && list[last + 1].group === entry.group) last++;
  return { first, last };
}

// ── List mutations (dashboard actions) ──────────────────────────────────────

function _addMessage(text, group) {
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, error: 'Message text required' };
  }
  if (_state.messages.length >= MAX_MESSAGES) {
    return { ok: false, error: `List is full (${MAX_MESSAGES} messages)` };
  }
  const entry = { text: text.trim().slice(0, MAX_TEXT_LEN) };
  const g = typeof group === 'string' ? group.trim().slice(0, MAX_GROUP_LEN) : '';
  if (g) entry.group = g;

  let insertAt = _state.messages.length;        // default: end of the list
  if (entry.group) {
    // joining an existing group → land inside its block (keep contiguity)
    const lastMember = _state.messages.filter(e => e.group === entry.group).pop();
    if (lastMember) insertAt = _state.messages.indexOf(lastMember) + 1;
  }
  _state.messages.splice(insertAt, 0, entry);
  const slotIdx = _slotOf(insertAt);
  if (slotIdx !== -1) _state.index = slotIdx;    // show the new one immediately
  _saveState();
  log.info(
    `[onscreen-text] Added message ${insertAt + 1}${entry.group ? ` (group "${entry.group}")` : ''}: ` +
    `"${entry.text.slice(0, 40)}${entry.text.length > 40 ? '…' : ''}"`
  );
  _notify();
  return { ok: true, count: _state.messages.length };
}

function _removeMessage(i) {
  const idx = parseInt(i, 10);
  if (!Number.isInteger(idx) || idx < 0 || idx >= _state.messages.length) {
    return { ok: false, error: 'Invalid index' };
  }
  const removed = _state.messages.splice(idx, 1);
  _clampIndex();
  _saveState();
  log.info(`[onscreen-text] Removed message ${idx + 1} ("${(removed[0]?.text ?? '').slice(0, 40)}")`);
  _notify();
  return { ok: true, count: _state.messages.length };
}

/**
 * Issue #53 — "Allow easier editing of the onscreen text widget / can't
 * currently modify existing text". Edit message i in place: text, group
 * and condition (issue #55) can all change. Any of them left undefined
 * (absent key) keeps its current value; pass null to CLEAR group or
 * condition. The entry stays at its list position, its rotation slot and
 * the current pointer are untouched.
 */
function _editMessage(i, fields = {}) {
  const idx = parseInt(i, 10);
  if (!Number.isInteger(idx) || idx < 0 || idx >= _state.messages.length) {
    return { ok: false, error: 'Invalid index' };
  }
  const entry = _state.messages[idx];

  if ('text' in fields) {
    const text = String(fields.text ?? '');
    if (!text.trim()) return { ok: false, error: 'Message text required' };
    entry.text = text.trim().slice(0, MAX_TEXT_LEN);
  }
  if ('group' in fields) {
    const g = fields.group == null ? '' : String(fields.group).trim().slice(0, MAX_GROUP_LEN);
    if (g) entry.group = g;
    else delete entry.group;
  }
  if ('condition' in fields) {
    const c = fields.condition == null ? '' : String(fields.condition).trim().slice(0, MAX_COND_LEN);
    if (c) entry.condition = c;
    else delete entry.condition;
  }

  // A group edit may break the contiguity invariant — repair it, then
  // keep the saved pointer inside the (possibly re-shaped) slot list.
  _normalize();
  _clampIndex();
  _saveState();
  log.info(
    `[onscreen-text] Edited message ${idx + 1}` +
    `${'text' in fields ? ' (text)' : ''}${'group' in fields ? ' (group)' : ''}${'condition' in fields ? ' (condition)' : ''}`
  );
  _notify();
  return { ok: true, count: _state.messages.length };
}

/**
 * Single-row drag & drop. `mode`:
 *   'before' | 'after' — place the dragged row immediately before/after the
 *       target row. If the target sits inside a group block, the insertion
 *       snaps to the block's outer edge so it never splits the group. An
 *       edge placement INSIDE the dragged row's own group reorders within
 *       the block (stays grouped); any other edge placement yields an
 *       ungrouped single (leaves any group).
 *   'group' — group the dragged row WITH the target row: joins the target's
 *       group, or absorbs the target into the dragged row's group, or
 *       creates a fresh auto-named group when both are ungrouped.
 */
function _reorder(from, to, mode) {
  const f = parseInt(from, 10);
  const t = parseInt(to, 10);
  if (!Number.isInteger(f) || f < 0 || f >= _state.messages.length) {
    return { ok: false, error: 'Invalid from' };
  }
  if (!Number.isInteger(t) || t < 0 || t >= _state.messages.length) {
    return { ok: false, error: 'Invalid to' };
  }
  if (mode !== 'before' && mode !== 'after' && mode !== 'group') {
    return { ok: false, error: 'Invalid mode' };
  }
  const entry  = _state.messages[f];
  const target = _state.messages[t];

  if (mode === 'group') {
    if (entry === target) return { ok: true, count: _state.messages.length, changed: false };
    // unify: prefer the target's group, else the entry's, else a fresh name
    const g = target.group || entry.group || _nextGroupName();
    target.group = g;
    entry.group  = g;
    _state.messages.splice(f, 1);
    const ti = _state.messages.indexOf(target);
    _state.messages.splice(ti + 1, 0, entry);    // land inside the block, right after the target
    log.info(`[onscreen-text] Grouped "${entry.text.slice(0, 24)}" with "${target.text.slice(0, 24)}" → "${g}"`);
  } else {
    if (entry === target) return { ok: true, count: _state.messages.length, changed: false };
    // Both in the same group AND the drop lands inside the block's span →
    // within-block reorder: keep the group, reposition among its members.
    // (Dropping a member at the block's OUTER edge — above the block's top
    // member or below its bottom member — leaves the group; that is the
    // ungroup gesture. Compare against the original indices so the removal
    // below does not shift the judgement.)
    const bounds0 = _blockBounds(_state.messages, entry);
    const within = bounds0 && entry.group === target.group
      && f >= bounds0.first && f <= bounds0.last
      && t >= bounds0.first && t <= bounds0.last;
    if (within) {
      _state.messages.splice(f, 1);
      const ti = _state.messages.indexOf(target);
      const at = mode === 'before' ? ti : ti + 1;
      _state.messages.splice(at, 0, entry);
      log.info(`[onscreen-text] Reordered "${entry.text.slice(0, 24)}" ${mode} "${target.text.slice(0, 24)}" (in "${entry.group}")`);
    } else {
      _state.messages.splice(f, 1);
      const bounds = _blockBounds(_state.messages, target);
      const at = bounds
        ? (mode === 'before' ? bounds.first : bounds.last + 1)  // snap outside the target's block
        : (mode === 'before' ? _state.messages.indexOf(target) : _state.messages.indexOf(target) + 1);
      delete entry.group;                         // edge placement elsewhere = ungrouped single
      _state.messages.splice(at, 0, entry);
      log.info(`[onscreen-text] Moved "${entry.text.slice(0, 24)}" ${mode} "${target.text.slice(0, 24)}"`);
    }
  }
  _clampIndex();
  _saveState();
  _notify();
  return { ok: true, count: _state.messages.length };
}

/**
 * Whole-group (block header) drag & drop. `mode`:
 *   'before' | 'after' — move the entire block before/after the target row
 *       (snapped outside the target's own group block). Members keep the group.
 *   'merge' — drop the block ON a row: merge with the target's group (or
 *       absorb an ungrouped target row into the block's group).
 */
function _reorderGroup(group, to, mode) {
  if (typeof group !== 'string' || !group.trim()) {
    return { ok: false, error: 'Group required' };
  }
  const g = group.trim();
  const t = parseInt(to, 10);
  if (!Number.isInteger(t) || t < 0 || t >= _state.messages.length) {
    return { ok: false, error: 'Invalid to' };
  }
  if (mode !== 'before' && mode !== 'after' && mode !== 'merge') {
    return { ok: false, error: 'Invalid mode' };
  }
  const block = _state.messages.filter(e => e.group === g);
  if (block.length === 0) return { ok: false, error: 'Unknown group' };
  const target = _state.messages[t];
  if (block.includes(target)) {
    return { ok: true, count: _state.messages.length, changed: false };  // dropped onto its own block
  }

  const rest = _state.messages.filter(e => e.group !== g);
  const ti   = rest.indexOf(target);

  if (mode === 'merge') {
    const th = target.group;
    if (th === g) return { ok: true, count: _state.messages.length, changed: false };
    if (th) {
      for (const e of block) e.group = th;       // block joins the target's group
    } else {
      target.group = g;                          // ungrouped target joins the block's group
    }
    rest.splice(ti, 0, ...block);                // land adjacent to the target
    log.info(`[onscreen-text] Merged group "${g}" ${th ? `into "${th}"` : 'with an ungrouped row'}`);
  } else {
    const bounds = _blockBounds(rest, target);
    const at = bounds
      ? (mode === 'before' ? bounds.first : bounds.last + 1)  // snap outside the target's block
      : (mode === 'before' ? ti : ti + 1);
    rest.splice(at, 0, ...block);
    log.info(`[onscreen-text] Moved group "${g}" (${block.length} messages) ${mode} "${target.text.slice(0, 24)}"`);
  }
  _state.messages = rest;
  _clampIndex();
  _saveState();
  _notify();
  return { ok: true, count: _state.messages.length };
}

/** Rename a group block. Rejects blank names and names already in use. */
function _renameGroup(group, name) {
  if (typeof group !== 'string' || !group.trim()) {
    return { ok: false, error: 'Group required' };
  }
  const g = group.trim();
  if (typeof name !== 'string' || !name.trim()) {
    return { ok: false, error: 'Group name required' };
  }
  const newName = name.trim().slice(0, MAX_GROUP_LEN);
  const members = _state.messages.filter(e => e.group === g);
  if (members.length === 0) return { ok: false, error: 'Unknown group' };
  const clash = _state.messages.some(e => e.group === newName && e.group !== g);
  if (clash) return { ok: false, error: `Group "${newName}" already exists` };
  for (const e of members) e.group = newName;
  _saveState();
  log.info(`[onscreen-text] Renamed group "${g}" → "${newName}"`);
  _notify();
  return { ok: true, count: _state.messages.length };
}

/** Dissolve a group: members keep their positions, become ungrouped singles. */
function _ungroup(group) {
  if (typeof group !== 'string' || !group.trim()) {
    return { ok: false, error: 'Group required' };
  }
  const g = group.trim();
  const members = _state.messages.filter(e => e.group === g);
  if (members.length === 0) return { ok: false, error: 'Unknown group' };
  for (const e of members) delete e.group;
  _clampIndex();
  _saveState();
  log.info(`[onscreen-text] Ungrouped "${g}" (${members.length} messages stay in place)`);
  _notify();
  return { ok: true, count: _state.messages.length };
}

/** Toggle (or explicitly set) the hidden flag on message i. */
function _hideMessage(i, hidden) {
  const idx = parseInt(i, 10);
  if (!Number.isInteger(idx) || idx < 0 || idx >= _state.messages.length) {
    return { ok: false, error: 'Invalid index' };
  }
  const entry  = _state.messages[idx];
  const target = typeof hidden === 'boolean' ? hidden : !entry.hidden;
  if (target === !!entry.hidden) {
    return { ok: true, count: _state.messages.length, changed: false };
  }
  if (target) entry.hidden = true;
  else delete entry.hidden;
  _clampIndex();
  _saveState();
  log.info(`[onscreen-text] Message ${idx + 1} ${target ? 'hidden' : 'unhidden'}`);
  _notify();
  return { ok: true, count: _state.messages.length, changed: true };
}

// ── Dashboard widget (drag & drop message manager) ──────────────────────────

dashboard.registerWidget('onscreen-text', {
  title: 'Onscreen Text',
  order: 55,
  icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"
           stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
           stroke-linejoin="round">
           <path d="M4 7V5h16v2"/>
           <path d="M12 5v14"/>
           <path d="M9 19h6"/>
         </svg>`,

  // NOTE: serialised via .toString() and eval'd in the browser — fully
  // self-contained, no outer-scope references.
  render: (function render(data, el, esc, { badge }) {
    if (!data) {
      el.innerHTML = '<p style="color:var(--muted);font-size:12px">Loading…</p>';
      badge.textContent = '';
      return;
    }

    var list = data.messages || [];
    badge.textContent = list.length + ' msg' + (data.hiddenCount ? ' (' + data.hiddenCount + ' hidden)' : '');

    function action(name, payload) {
      return fetch('/dashboard/action', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(Object.assign({ action: 'onscreen-text-' + name }, payload || {})),
      }).then(function (r) { return r.json(); });
    }

    // ── Contiguous runs of the same group = blocks ──────────────────────
    var blocks = [];
    for (var i = 0; i < list.length; i++) {
      var g = (list[i] && list[i].group) || null;
      var lastB = blocks[blocks.length - 1];
      if (g !== null && lastB && lastB.group === g) lastB.rows.push(i);
      else blocks.push({ group: g, rows: [i] });
    }
    // Slot ordinal per visible block (ungrouped row or group with ≥1 visible)
    var sn = 0;
    blocks.forEach(function (b) {
      b.visible = b.rows.some(function (r) { return !list[r].hidden; });
      if (b.visible) b.slot = ++sn;
    });

    var html =
      '<style>' +
        '.os-row,.os-head{display:flex;align-items:center;gap:6px;padding:4px 6px;border:1px solid var(--border);border-radius:4px;cursor:grab}' +
        '.os-row{font-size:12px}' +
        '.os-block{display:flex;flex-direction:column;gap:3px;border-left:2px solid transparent;padding-left:5px}' +
        '.os-block.cur{border-left-color:var(--accent)}' +
        '.os-block .os-row{margin-left:12px}' +
        '.os-head{background:var(--bg2,rgba(255,255,255,0.04));font-size:12px}' +
        '.os-num{font-family:var(--mono);font-size:10px;color:var(--muted);min-width:14px}' +
        '.os-gname{color:var(--accent);font-weight:600;font-size:11px;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
        '.os-gcount{font-family:var(--mono);font-size:10px;color:var(--muted)}' +
        '.os-text{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
        '.os-btn{border:none;background:none;cursor:pointer;font-size:11px;color:var(--muted);padding:0 2px}' +
        '.os-btn:hover{color:var(--fg)}' +
        '.os-x{color:#ef4444}' +
        '.os-drag{opacity:.35}' +
        '.dnd-before{box-shadow:inset 0 2px 0 0 var(--accent)}' +
        '.dnd-after{box-shadow:inset 0 -2px 0 0 var(--accent)}' +
        '.dnd-group{outline:2px dashed var(--accent);outline-offset:1px}' +
        '.os-hint{font-size:10px;color:var(--muted)}' +
        '.os-preview{font-size:10px;color:var(--accent);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--mono)}' +
        '.os-cond{font-size:10px;color:var(--accent);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--mono)}' +
        '.os-cond.off{color:#f59e0b}' +
        // Per-clause condition evaluation (contains-op follow-up): indented
        // mono rows under the chip — one per clause, live value included.
        '.os-evaluate{margin:1px 0 2px 14px;display:flex;flex-direction:column;gap:1px;max-width:100%}' +
        '.os-ev-clause{font-size:10px;font-family:var(--mono);color:var(--muted);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
        '.os-ev-clause .os-ev-field{color:var(--accent);font-weight:600}' +
        '.os-ev-clause .os-ev-val{color:var(--fg)}' +
        '.os-ev-clause .os-ev-verdict{font-weight:700;color:#4ade80}' +
        '.os-ev-clause.fail .os-ev-verdict{color:#f87171}' +
        '.os-ev-clause.fail{color:#f87171}' +
        '.os-ev-clause.malformed{color:#f59e0b}' +
        '.os-edit{display:flex;flex-direction:column;gap:4px;padding:4px 6px;border:1px dashed var(--accent);border-radius:4px}' +
        '.os-edit input{padding:4px 6px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--fg);font-size:11px;font-family:var(--mono)}' +
        '.os-edit .os-edit-btns{display:flex;gap:4px}' +
        '.os-edit button{padding:3px 8px;border:none;border-radius:4px;cursor:pointer;font-size:11px;font-weight:600}' +
      '</style>' +
      '<div style="display:flex;flex-direction:column;gap:8px">' +
        '<div style="font-size:11px;color:var(--muted)">Rotating every ' +
          ((data.rotateMs || 10000) / 1000) + 's · ' + esc(String(data.visibleCount || 0)) + ' visible' +
          (data.hiddenCount ? ' · ' + esc(String(data.hiddenCount)) + ' hidden' : '') +
        '</div>';

    function rowHtml(i) {
      var m = list[i] || {};
      var hid = !!m.hidden;
      // Issue #44 — resolved preview: the $field-expanded form of the text
      // as it will actually appear on the overlay, under the raw text.
      var prev = (data.resolvedPreview && data.resolvedPreview[i]) || '';
      var prevHtml = (prev && prev !== m.text)
        ? '<div class="os-preview" title="what the overlay shows right now">↳ ' + esc(prev) + '</div>'
        : '';
      // Issue #55 — condition chip: the raw rule + its live verdict. Rules
      // that currently fail read amber ("off right now") so the operator
      // can tell a hidden message from a gated one at a glance.
      //
      // Contains-op follow-up — per-clause evaluation: under the chip,
      // every clause renders as "field → live value → op → verdict" so the
      // operator sees WHY a rule is off (e.g. '$title ~ "level requests"'
      // with the live title shown next to it), and a clause the grammar
      // couldn't parse shows as a visible TYPO warning instead of
      // silently passing as always-true.
      var explainHtml = '';
      if (m.condition && Array.isArray(m.conditionExplain) && m.conditionExplain.length) {
        var rows = m.conditionExplain.map(function (c) {
          if (c.malformed) {
            return '<div class="os-ev-clause malformed">⚠ typo — not a valid clause (ignored): ' + esc(c.raw) + '</div>';
          }
          var opLabel = c.op === '~' ? 'contains' : c.op === '!~' ? 'does not contain' : c.op;
          return '<div class="os-ev-clause' + (c.pass ? '' : ' fail') + '">' +
              '<span class="os-ev-field">' + esc(c.field) + '</span> is ' +
              '<span class="os-ev-val">"' + esc(c.have) + '"</span> · ' +
              esc(opLabel) + ' "' + esc(c.want) + '" → ' +
              '<span class="os-ev-verdict">' + (c.pass ? 'pass' : 'fail') + '</span>' +
            '</div>';
        }).join('');
        explainHtml = '<div class="os-evaluate">' + rows + '</div>';
      }
      var condHtml = m.condition
        ? '<div class="os-cond' + (m.conditionOk === false ? ' off' : '') + '" title="' +
            (m.conditionOk === false
              ? 'condition currently fails — not in the rotation'
              : 'condition passes — in the rotation') +
            '">⏱ ' + esc(m.condition) + (m.conditionOk === false ? ' (off right now)' : '') + '</div>' +
          explainHtml
        : '';
      return '<div class="os-row" draggable="true" data-row="' + i + '" style="' + (hid ? 'opacity:.45;' : '') + '">' +
          '<span class="os-num">' + String(i + 1) + '</span>' +
          '<span class="os-text" style="flex-direction:column;align-items:flex-start;gap:2px' + (hid ? ';text-decoration:line-through;' : '') + '">' +
            '<span style="max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.text) + '</span>' +
            prevHtml +
            condHtml +
          '</span>' +
          '<button class="os-btn" data-edit="' + i + '" title="Edit text / group / condition">✎</button>' +
          '<button class="os-btn" data-hide="' + i + '" title="' + (hid ? 'Unhide' : 'Hide') + '">' + (hid ? '👁' : '🚫') + '</button>' +
          '<button class="os-btn os-x" data-remove="' + i + '" title="Remove">✕</button>' +
        '</div>';
    }

    html += '<div style="display:flex;flex-direction:column;gap:4px">';
    if (list.length === 0) {
      html += '<p style="color:var(--muted);font-size:12px">No messages yet — add one below.</p>';
    }
    for (var bi = 0; bi < blocks.length; bi++) {
      var b = blocks[bi];
      if (b.group !== null) {
        var cur = (data.index === b.slot - 1);
        html += '<div class="os-block' + (cur ? ' cur' : '') + '">' +
          '<div class="os-head" draggable="true" data-head="' + esc(b.group) + '">' +
            '<span class="os-num" title="Drag to move the whole group">⠿</span>' +
            '<span class="os-num">' + (cur ? '▶' : String(b.slot)) + '</span>' +
            '<span class="os-gname" data-gname="' + esc(b.group) + '" title="Double-click to rename">' + esc(b.group) + '</span>' +
            '<span class="os-gcount">' + b.rows.length + '×</span>' +
            '<button class="os-btn" data-rename="' + esc(b.group) + '" title="Rename group">✎</button>' +
            '<button class="os-btn os-x" data-ungroup="' + esc(b.group) + '" title="Ungroup (messages stay)">×</button>' +
          '</div>';
        for (var r = 0; r < b.rows.length; r++) html += rowHtml(b.rows[r]);
        html += '</div>';
      } else {
        html += rowHtml(b.rows[0]);
      }
    }
    html += '</div>';

    // ── Add form ────────────────────────────────────────────────────────
    html +=
      '<div style="display:flex;gap:6px;padding-top:4px;position:relative">' +
        '<input id="onscreen-text-input" type="text" maxlength="300" placeholder="New onscreen message… type $ for fields" ' +
          'style="flex:1;min-width:0;padding:6px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--fg);font-size:12px">' +
        '<input id="onscreen-text-group-input" type="text" maxlength="40" placeholder="Group (optional)" ' +
          'style="width:90px;padding:6px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--fg);font-size:12px">' +
        '<button id="onscreen-text-add-btn" style="padding:6px 10px;border:none;border-radius:4px;background:var(--accent);color:var(--bg);cursor:pointer;font-size:12px;font-weight:600">Add</button>' +
      '</div>' +
      '<div class="os-hint">Drag a row ONTO another to group them · top/bottom edge to place as a single (edge inside a group reorders within it) · drag a group header (⠿) to move the whole block · ✎ edits text / group / condition · double-click a group name to rename · conditions (#55) e.g. <b>game != "VALORANT"</b>, <b>live = true</b>, <b>$title ~ "level requests"</b> (contains), <b>$recentDono != "no donations yet"</b>, <b>$subs &gt; 100</b> · operators: = != ~ (contains) !~ &gt; &gt;= &lt; &lt;= · type <b>$</b> for live replacement fields ($viewcount, $title, $recentDono, …).</div>' +
      '</div>';

    el.innerHTML = html;

    // ── Wiring — bind once per element (re-renders recreate them) ───────
    function clearDnd() {
      el.querySelectorAll('.dnd-before,.dnd-after,.dnd-group').forEach(function (n) {
        n.classList.remove('dnd-before', 'dnd-after', 'dnd-group');
      });
    }
    function rowEl(i) { return el.querySelector('.os-row[data-row="' + i + '"]'); }
    function blockOfIdx(i) {
      for (var k = 0; k < blocks.length; k++) if (blocks[k].rows.indexOf(i) !== -1) return blocks[k];
      return null;
    }
    function headBlock(g) {
      for (var k = 0; k < blocks.length; k++) if (blocks[k].group === g) return blocks[k];
      return null;
    }

    el.querySelectorAll('.os-row,.os-head').forEach(function (t) {
      if (t.__wired) return;
      t.__wired = true;
      var isHead = t.classList.contains('os-head');
      var g      = t.getAttribute('data-head');
      var idx    = parseInt(t.getAttribute('data-row'), 10);

      // drag source
      t.addEventListener('dragstart', function (ev) {
        el.__drag = isHead ? { kind: 'block', group: g } : { kind: 'row', from: idx };
        try {
          ev.dataTransfer.setData('text/plain', isHead ? 'group ' + g : 'row ' + idx);
          ev.dataTransfer.effectAllowed = 'move';
        } catch (e) { /* synthetic DragEvent without dataTransfer */ }
        t.classList.add('os-drag');
      });
      t.addEventListener('dragend', function () {
        t.classList.remove('os-drag');
        clearDnd();
        el.__drag = null; el.__pend = null;
      });

      // drop target — thirds: top = place above, bottom = place below,
      // middle = group with this row / merge into this group.
      t.addEventListener('dragover', function (ev) {
        if (!el.__drag) return;
        ev.preventDefault();
        try { ev.dataTransfer.dropEffect = 'move'; } catch (e) {}
        var rect = t.getBoundingClientRect();
        var y    = (ev.clientY - rect.top) / (rect.height || 1);
        var mode = y < 1 / 3 ? 'before' : (y > 2 / 3 ? 'after' : 'group');
        clearDnd();
        el.__pend = null;
        if (isHead) {
          var blk = headBlock(g);
          if (!blk) return;
          if (mode === 'group') {                 // join this group / merge into it
            var ti = blk.rows[blk.rows.length - 1];
            t.classList.add('dnd-group');
            el.__pend = {
              kind: el.__drag.kind, from: el.__drag.from, group: el.__drag.group,
              to: ti, mode: el.__drag.kind === 'block' ? 'merge' : 'group',
            };
          } else {                                // land as single/block before/after the whole group
            var tj = mode === 'before' ? blk.rows[0] : blk.rows[blk.rows.length - 1];
            var edge = rowEl(tj);
            if (edge) edge.classList.add(mode === 'before' ? 'dnd-before' : 'dnd-after');
            el.__pend = { kind: el.__drag.kind, from: el.__drag.from, group: el.__drag.group, to: tj, mode: mode };
          }
        } else {
          if (mode === 'group') {
            t.classList.add('dnd-group');
          } else {
            var blk2 = blockOfIdx(idx);            // snap the marker to the target's block edge
            var edgeEl = (blk2 && blk2.group !== null)
              ? rowEl(mode === 'before' ? blk2.rows[0] : blk2.rows[blk2.rows.length - 1]) : t;
            if (edgeEl) edgeEl.classList.add(mode === 'before' ? 'dnd-before' : 'dnd-after');
          }
          el.__pend = { kind: el.__drag.kind, from: el.__drag.from, group: el.__drag.group, to: idx, mode: mode };
        }
      });

      t.addEventListener('drop', function (ev) {
        ev.preventDefault();
        if (!el.__drag || !el.__pend) return;
        var p = el.__pend;
        el.__drag = null; el.__pend = null;
        clearDnd();
        if (p.kind === 'row') action('reorder', { from: p.from, to: p.to, mode: p.mode });
        else                   action('reorder-group', { group: p.group, to: p.to, mode: p.mode });
      });
    });

    // ── Hide / remove buttons ────────────────────────────────────────────
    el.querySelectorAll('[data-hide]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function () {
        action('hide', { index: parseInt(b.getAttribute('data-hide'), 10) }).catch(function () {});
      });
    });
    el.querySelectorAll('[data-remove]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function () {
        action('remove', { index: parseInt(b.getAttribute('data-remove'), 10) }).catch(function () {});
      });
    });

    // ── Row edit (issue #53 — "can't currently modify existing text") ────
    // ✎ swaps the row for an inline editor: text (required), group and
    // condition (#55) fields; Enter/✓ saves, Escape/✕ cancels. The row
    // keeps its place in the list — only the edited fields change.
    function startEdit(i) {
      var row = rowEl(i);
      if (!row || row.getAttribute('data-editing') === '1') return;
      var m = list[i] || {};
      row.setAttribute('data-editing', '1');
      row.draggable = false;                     // typing shouldn't start a drag
      var inner = row.querySelector('.os-text');
      if (!inner) { row.removeAttribute('data-editing'); return; }
      var box = document.createElement('div');
      box.className = 'os-edit';
      box.style.flex = '1';
      box.innerHTML =
        '<input type="text" maxlength="300" data-f="text" value="' + esc(m.text) + '" placeholder="Message text (type $ for fields)">' +
        '<input type="text" maxlength="40" data-f="group" value="' + esc(m.group || '') + '" placeholder="Group (blank = ungrouped)">' +
        '<input type="text" maxlength="200" data-f="condition" value="' + esc(m.condition || '') + '" placeholder="Condition, e.g. $title ~ &quot;level requests&quot; or game != &quot;VALORANT&quot;">' +
        '<div class="os-edit-btns">' +
          '<button data-save style="background:var(--accent);color:var(--bg)">✓ Save</button>' +
          '<button data-cancel style="background:var(--surface2);color:var(--muted);border:1px solid var(--border)">✕ Cancel</button>' +
        '</div>';
      var old = inner.innerHTML;
      inner.style.display = 'none';
      row.insertBefore(box, inner);
      var txt = box.querySelector('[data-f="text"]');
      txt.focus();
      txt.setSelectionRange(txt.value.length, txt.value.length);

      function done(commit) {
        if (!box.parentNode) return;              // already finished
        var fields = {};
        if (commit) {
          fields.text      = box.querySelector('[data-f="text"]').value;
          fields.group     = box.querySelector('[data-f="group"]').value || null;
          fields.condition = box.querySelector('[data-f="condition"]').value || null;
        }
        box.remove();
        inner.style.display = '';
        row.removeAttribute('data-editing');
        row.draggable = true;
        if (commit) {
          action('edit', { index: i, fields: fields }).then(function (res) {
            if (res && !res.ok) { window.alert(res.error || 'Edit failed'); inner.innerHTML = old; }
          }).catch(function () { inner.innerHTML = old; });
        }
      }
      box.addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Enter') done(true);
        else if (e.key === 'Escape') done(false);
      });
      box.querySelector('[data-save]').addEventListener('click', function () { done(true); });
      box.querySelector('[data-cancel]').addEventListener('click', function () { done(false); });
    }
    el.querySelectorAll('[data-edit]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        startEdit(parseInt(b.getAttribute('data-edit'), 10));
      });
    });

    // ── Group rename (✎ button or double-click the name) ─────────────────
    function startRename(g) {
      var heads = el.querySelectorAll('.os-head');
      var head = null;
      for (var h = 0; h < heads.length; h++) {
        if (heads[h].getAttribute('data-head') === g) { head = heads[h]; break; }
      }
      if (!head || head.getAttribute('data-renaming') === '1') return;
      var nameSpan = head.querySelector('.os-gname');
      if (!nameSpan) return;
      head.setAttribute('data-renaming', '1');
      head.draggable = false;                     // typing shouldn't start a drag
      var inp = document.createElement('input');
      inp.type = 'text'; inp.maxLength = 40; inp.value = g;
      inp.style.cssText = 'flex:1;min-width:0;padding:2px 6px;border:1px solid var(--accent);border-radius:4px;background:var(--bg);color:var(--fg);font-size:11px';
      nameSpan.style.display = 'none';
      nameSpan.parentNode.insertBefore(inp, nameSpan.nextSibling);
      inp.focus(); inp.select();
      function done(commit) {
        if (!inp.parentNode) return;              // already finished
        var val = inp.value;
        inp.remove();
        nameSpan.style.display = '';
        head.removeAttribute('data-renaming');
        head.draggable = true;
        if (commit && val.trim() && val.trim() !== g) {
          action('rename-group', { group: g, name: val }).then(function (res) {
            if (res && !res.ok) window.alert(res.error || 'Rename failed');
          }).catch(function () {});
        }
      }
      inp.addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Enter') done(true);
        else if (e.key === 'Escape') done(false);
      });
      inp.addEventListener('blur', function () { done(true); });
    }
    el.querySelectorAll('[data-rename]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function (e) { e.stopPropagation(); startRename(b.getAttribute('data-rename')); });
    });
    el.querySelectorAll('.os-gname').forEach(function (sp) {
      if (sp.__wired) return;
      sp.__wired = true;
      sp.addEventListener('dblclick', function () { startRename(sp.getAttribute('data-gname')); });
    });

    // ── Ungroup buttons ──────────────────────────────────────────────────
    el.querySelectorAll('[data-ungroup]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function () {
        action('ungroup', { group: b.getAttribute('data-ungroup') }).catch(function () {});
      });
    });

    // ── Add form ─────────────────────────────────────────────────────────
    var addBtn  = document.getElementById('onscreen-text-add-btn');
    var input   = document.getElementById('onscreen-text-input');
    var groupIn = document.getElementById('onscreen-text-group-input');
    if (addBtn && !addBtn.__wired) {
      addBtn.__wired = true;
      addBtn.addEventListener('click', function () {
        var text = input ? input.value : '';
        if (!text.trim()) return;
        addBtn.disabled = true;
        action('add', { text: text, group: groupIn ? groupIn.value : '' }).then(function (res) {
          addBtn.disabled = false;
          if (res && res.ok && input) input.value = '';
        }).catch(function () { addBtn.disabled = false; });
      });
    }
    if (input && !input.__wired) {
      input.__wired = true;
      input.addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Enter') { if (addBtn) addBtn.click(); }
      });
    }
    if (groupIn && !groupIn.__wired) {
      groupIn.__wired = true;
      groupIn.addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Enter') { if (addBtn) addBtn.click(); }
      });
    }

    // Issue #44 follow-up: the $field autocomplete no longer lives here —
    // the dashboard now runs ONE global delegated autocomplete that serves
    // every text field on the page (including this Add input), sourced from
    // the same replacement-fields registry the server resolves with.
  }).toString(),
});

dashboard.registerAction('onscreen-text-add', async (body) => {
  try { return _addMessage(body && body.text, body && body.group); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'onscreen-text');

dashboard.registerAction('onscreen-text-remove', async (body) => {
  try { return _removeMessage(body && body.index); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'onscreen-text');

dashboard.registerAction('onscreen-text-edit', async (body) => {
  try { return _editMessage(body && body.index, body && body.fields); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'onscreen-text');

dashboard.registerAction('onscreen-text-reorder', async (body) => {
  try { return _reorder(body && body.from, body && body.to, body && body.mode); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'onscreen-text');

dashboard.registerAction('onscreen-text-reorder-group', async (body) => {
  try { return _reorderGroup(body && body.group, body && body.to, body && body.mode); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'onscreen-text');

dashboard.registerAction('onscreen-text-rename-group', async (body) => {
  try { return _renameGroup(body && body.group, body && body.name); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'onscreen-text');

dashboard.registerAction('onscreen-text-ungroup', async (body) => {
  try { return _ungroup(body && body.group); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'onscreen-text');

dashboard.registerAction('onscreen-text-hide', async (body) => {
  try { return _hideMessage(body && body.index, body && body.hidden); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'onscreen-text');

// ── OBS overlay: section + standalone page ─────────────────────────────────

overlay.registerSection('onscreen-text', {
  title: 'Onscreen Text',
  order: 55,
  render: (function render() {}).toString(), // standalone page has its own renderer
});

overlay.addRoute('/onscreen-text', (req, res) => {
  try {
    const html = fs.readFileSync(OVERLAY_HTML, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch (e) {
    log.error('[onscreen-text] Could not read overlay.html:', e.message);
    res.writeHead(500); res.end('Onscreen text overlay not found');
  }
});

// Issue #42 — declare the page for the dashboard's Overlays tab.
overlay.registerOverlayPage('/onscreen-text', {
  title:       'Onscreen Text',
  description: 'One centered message at a time, auto-fitted to fill the screen — $replacement fields supported.',
  width:       1920,
  height:      1080,
  order:       55,
  sectionId:   'onscreen-text',
  source:      'onscreen-text',
});

// ── Rotation loop ────────────────────────────────────────────────────────────

// The server does NOT advance the pointer on a timer — the overlay page
// owns the rotation clock (see overlay.html). It sends its position with
// each SSE update; on a restart the saved index resumes where it stopped.
// This avoids drift between the server clock and the browser source and
// keeps idle bots from spinning a timer for a display-only concern.

function _init() {
  _loadState();
  _notify();
  // Issue #55 — conditions reference live stream state ("game"), so every
  // stream event (live/offline/game-change/update) must re-evaluate the
  // slot list and push it: a message gated on `game != "VALORANT"`
  // disappears/appears at the moment the category actually changes, not
  // on the next manual edit.
  try {
    require('../../stream-info').onStreamEvent(() => _notify());
  } catch { /* stream-info unavailable in isolated plugin tests */ }
  // Condition heartbeat (second-wave fields): $timer / $queue / $poll /
  // $stopwatch values move on their own plugins' chat commands and dashboard
  // actions — no shared event bus exists to hook (gd-queue alone has a dozen
  // separate _notify sites). Rather than wiring listeners into every
  // producer, ONE light heartbeat re-evaluates conditions while any message
  // actually HAS a condition, same pattern the timer plugin uses for its
  // overlay. It skips the rebuild entirely when no condition exists (the
  // common case) and only pushes when the verdict actually flipped or a
  // $field value inside a condition changed, so idle rotations stay quiet.
  setInterval(() => {
    if (!_state.messages.some(e => e.condition && !e.hidden)) return;
    const data = _payload();
    if (JSON.stringify(data.messages.map(m => [m.conditionOk, m.conditionExplain])) !==
        JSON.stringify(_lastCondSnapshot)) {
      _lastCondSnapshot = data.messages.map(m => [m.conditionOk, m.conditionExplain]);
      _notify();
    }
  }, COND_HEARTBEAT_MS).unref?.();
  log.info(
    `[onscreen-text] Loaded ${_state.messages.length} message(s), slot ${_state.index + 1} ` +
    `— rotating every ${ROTATE_MS() / 1000}s (obs: http://127.0.0.1:2999/onscreen-text)`
  );
}

/**
 * Re-notify when a donation event lands. Conditions can reference the live
 * replacement fields (`$recentDono != "no donations yet"` is the canonical
 * example), and those fields update via noteDonation() in index.js's
 * core-owned queue.onDonation wiring — which runs BEFORE plugin init, so
 * by the time we register here, a dono that arrived earlier is already
 * reflected. From now on every dono re-evaluates the slot list and pushes
 * it, so a "thanks for the dono!" message appears the moment the donation
 * does, not on the next manual edit. Sub-type events (subs) land in the
 * $recentSub slot via noteDonation's classification — same push covers
 * both. Owner-tagged 'onscreen-text' so the plugin map shows the edge.
 * @param {object} [queue] injected queue module (tests pass a stub)
 */
function _watchDonations(queue) {
  const q = queue ?? (() => { try { return require('../../queue'); } catch { return null; } })();
  if (!q?.onDonation) return;
  q.onDonation(() => _notify(), 'onscreen-text');
}

_init();

// ── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  id: 'onscreen-text',
  init(context) {
    // Donation-driven conditions ($recentDono…) need a push when a dono
    // lands — wire the listener at init (queue is in the context the
    // loader hands every plugin), owner-tagged for the plugin map.
    try { _watchDonations(context?.queue); } catch { /* no queue in isolated tests */ }
  },
  async processMessage(msg) { return { message: msg }; },

  // Test-only hooks (not part of the plugin contract).
  _addMessage,
  _removeMessage,
  _editMessage,
  _reorder,
  _reorderGroup,
  _renameGroup,
  _ungroup,
  _hideMessage,
  _buildSlots,
  _payload,
  _conditionPasses,
  _explainCondition,
  _resetForTest() {
    _state = { messages: [], index: 0 };
    try { fs.unlinkSync(STATE_FILE); } catch {}
  },
  _setStateForTest(messages, index = 0) {
    _state = { messages: messages.slice(), index };
    _normalize();
    _clampIndex();
  },
  _reloadForTest() { _loadState(); return _payload(); },
};
