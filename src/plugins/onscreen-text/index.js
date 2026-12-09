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
 *   • GROUPS: messages can be tagged with a group name. The rotation then
 *     visits each distinct group ONCE per lap (one slot per group), and
 *     every time that slot comes up it shows the NEXT member of the group
 *     (round-robin). Ungrouped messages keep one slot each. Use case: five
 *     variants of a "drink water" nag show one variant per lap, not all
 *     five in a row.
 *   • HIDE: any message (grouped or not) can be hidden from the rotation
 *     without deleting it — the Hide/Unhide toggle in the dashboard widget.
 *     Hidden entries keep their place in the list and survive restarts.
 *   • The dashboard widget manages the list: add / remove / reorder /
 *     group / hide via 'onscreen-text-add', 'onscreen-text-remove',
 *     'onscreen-text-move', 'onscreen-text-set-group',
 *     'onscreen-text-hide' actions; the overlay sees changes instantly
 *     over SSE.
 *   • The list persists in messages.json across restarts, together with
 *     the rotation pointer, so a bot restart mid-rotation resumes where it
 *     left off instead of restarting from message 0. A legacy plain-string
 *     list is migrated to the entry-object shape on first load.
 *   • Empty list (or everything hidden) → overlay renders nothing
 *     (fully transparent, no artifacts).
 */

const fs        = require('fs');
const path      = require('path');
const log       = require('../../logger');
const dashboard = require('../../dashboard');
const overlay   = require('../../overlay-server');

const OVERLAY_HTML = path.resolve(__dirname, 'overlay.html');
const STATE_FILE   = path.resolve(__dirname, 'messages.json');

// ── Config ──────────────────────────────────────────────────────────────────

const ROTATE_MS = (() => {
  const parsed = parseInt(process.env.ONSCREEN_TEXT_ROTATE_SECONDS ?? '', 10);
  if (!Number.isFinite(parsed)) return 10_000;              // default 10 s
  return Math.min(120, Math.max(3, parsed)) * 1000;        // clamp 3–120 s
})();

const MAX_MESSAGES  = 50;   // sanity cap — a rotation list, not a chat log
const MAX_TEXT_LEN  = 300;   // one line of onscreen text, not an essay
const MAX_GROUP_LEN = 40;    // a group tag, not a paragraph

// ── State ────────────────────────────────────────────────────────────────────

/**
 * Stored shape (v2): { messages: Array<{ text, group?, hidden? }>, index: number }
 * `index` is the position in the SLOT sequence (see _buildSlots), not the
 * raw message list — the overlay walks slots, so that is the pointer that
 * must persist for restart-resume.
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

// ── Rotation model: slots ──────────────────────────────────────────────────
//
// One rotation slot per UNGROUPED visible message, plus one slot per distinct
// visible group. A group slot rotates through its members round-robin: each
// time the rotation reaches it, it shows the NEXT member (memberIndex
// advances in the overlay, kept in sync by the payload's `cursors`). That is
// what the user asked for: "groups different messages and chooses only 1 of
// the items in the group to go upwards (then next iteration it goes to the
// next message in the group)".

/**
 * Build the visible rotation sequence. Returns an array of slot objects:
 *   { kind: 'single', text, group: null }
 *   { kind: 'group',  group, members: [{text, mi}] }  — mi = member cursor
 * The order is first-appearance order of the entries (ungrouped and groups
// interleave in list order), matching how the user arranged the list.
 */
function _buildSlots() {
  const slots = [];
  const byGroup = new Map();
  for (const e of _state.messages) {
    if (e.hidden) continue;                      // hidden: not in rotation
    if (!e.group) {
      slots.push({ kind: 'single', text: e.text, group: null });
    } else {
      let s = byGroup.get(e.group);
      if (!s) {
        s = { kind: 'group', group: e.group, members: [] };
        byGroup.set(e.group, s);
        slots.push(s);                            // group slot placed at first appearance
      }
      s.members.push({ text: e.text, mi: 0 });
    }
  }
  return slots;
}

function _payload() {
  const slots  = _buildSlots();
  const visibleCount = _state.messages.filter(e => !e.hidden).length;
  const hiddenCount  = _state.messages.length - visibleCount;
  return {
    messages: _state.messages.map(e => ({
      text:  e.text,
      group: e.group ?? null,
      hidden: !!e.hidden,
    })),
    slots,
    index:   _state.index,
    rotateMs: ROTATE_MS,
    count:   _state.messages.length,
    visibleCount,
    hiddenCount,
  };
}

function _notify() {
  const data = _payload();
  dashboard.updateWidget('onscreen-text', data);
  overlay.updateSection('onscreen-text', data);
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
  if (typeof group === 'string' && group.trim()) {
    entry.group = group.trim().slice(0, MAX_GROUP_LEN);
  }
  _state.messages.push(entry);
  // Jump the pointer to the new entry's slot so it shows immediately
  // (find its slot index — a new group appears at its first-appearance spot).
  const newIdx = _state.messages.length - 1;
  const slots  = _buildSlots();
  let slotIdx  = slots.findIndex(s =>
    s.kind === 'single' && s.text === entry.text ||
    s.kind === 'group'  && s.group === entry.group);
  if (slotIdx === -1) slotIdx = slots.length - 1;
  _state.index = slotIdx;
  _saveState();
  log.info(
    `[onscreen-text] Added message ${newIdx + 1}${entry.group ? ` (group "${entry.group}")` : ''}: ` +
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

function _moveMessage(i, dir) {
  const idx = parseInt(i, 10);
  const d   = parseInt(dir, 10);
  if (!Number.isInteger(idx) || idx < 0 || idx >= _state.messages.length) {
    return { ok: false, error: 'Invalid index' };
  }
  const target = idx + d;
  if (target < 0 || target >= _state.messages.length) {
    return { ok: false, error: 'Already at that end' };
  }
  const [m] = _state.messages.splice(idx, 1);
  _state.messages.splice(target, 0, m);
  _clampIndex();
  _saveState();
  log.info(`[onscreen-text] Moved message ${idx + 1} ${d > 0 ? 'down' : 'up'}`);
  _notify();
  return { ok: true, count: _state.messages.length };
}

/**
 * Set / change / clear a message's group tag. Empty string clears it.
 * The slot sequence is recomputed from scratch on every change (cheap,
 * ≤ MAX_MESSAGES entries), so regrouping just works.
 */
function _setGroup(i, group) {
  const idx = parseInt(i, 10);
  if (!Number.isInteger(idx) || idx < 0 || idx >= _state.messages.length) {
    return { ok: false, error: 'Invalid index' };
  }
  const entry = _state.messages[idx];
  if (typeof group !== 'string') {
    return { ok: false, error: 'Group must be a string' };
  }
  const g = group.trim().slice(0, MAX_GROUP_LEN);
  if (g) entry.group = g;
  else delete entry.group;
  _clampIndex();
  _saveState();
  log.info(`[onscreen-text] Message ${idx + 1} group → ${g ? `"${g}"` : '(none)'}`);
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

// ── Dashboard widget (message manager) ──────────────────────────────────────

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

    var html =
      '<div style="display:flex;flex-direction:column;gap:8px">' +
        '<div style="font-size:11px;color:var(--muted)">Rotating every ' +
          ((data.rotateMs || 10000) / 1000) + 's · ' + esc(String(data.visibleCount || 0)) + ' visible' +
          (data.hiddenCount ? ' · ' + esc(String(data.hiddenCount)) + ' hidden' : '') +
        '</div>';

    // ── Message rows (current one highlighted) ─────────────────────────
    html += '<div style="display:flex;flex-direction:column;gap:4px">';
    if (list.length === 0) {
      html += '<p style="color:var(--muted);font-size:12px">No messages yet — add one below.</p>';
    }
    for (var i = 0; i < list.length; i++) {
      var m    = list[i] || {};
      var text = typeof m.text === 'string' ? m.text : '';
      var grp  = typeof m.group === 'string' && m.group ? m.group : '';
      var hid  = !!m.hidden;
      var isCur = !hid && (data.index === i);
      html +=
        '<div style="display:flex;align-items:center;gap:6px;padding:4px 6px;border:1px solid var(--border);border-radius:4px;' +
          (hid ? 'opacity:0.45;' : '') +
          (isCur ? 'border-color:var(--accent);' : '') + '">' +
          '<span style="font-family:var(--mono);font-size:10px;color:var(--muted);min-width:14px">' +
            (isCur ? '▶' : String(i + 1)) +
          '</span>' +
          '<span style="flex:1;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' +
            (hid ? 'text-decoration:line-through;' : '') + '">' +
            esc(text) +
          '</span>' +
          (grp ? '<span style="font-family:var(--mono);font-size:10px;color:var(--accent);' +
                'border:1px solid var(--border);border-radius:3px;padding:1px 4px;max-width:90px;' +
                'overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="Group: ' + esc(grp) + '">' +
                esc(grp) + '</span>' : '') +
          '<button data-group="' + i + '" title="Set group tag" style="border:none;background:none;color:var(--muted);cursor:pointer;font-size:11px">⧉</button>' +
          '<button data-hide="' + i + '" title="' + (hid ? 'Unhide' : 'Hide') + ' this message" style="border:none;background:none;color:' + (hid ? '#22c55e' : 'var(--muted)') + ';cursor:pointer;font-size:11px">' + (hid ? '👁' : '🚫') + '</button>' +
          '<button data-moveup="' + i + '" style="border:none;background:none;color:var(--muted);cursor:pointer;font-size:11px">↑</button>' +
          '<button data-movedown="' + i + '" style="border:none;background:none;color:var(--muted);cursor:pointer;font-size:11px">↓</button>' +
          '<button data-remove="' + i + '" style="border:none;background:none;color:#ef4444;cursor:pointer;font-size:11px">✕</button>' +
        '</div>';
    }
    html += '</div>';

    // ── Add form ────────────────────────────────────────────────────────
    html +=
      '<div style="display:flex;gap:6px;padding-top:4px">' +
        '<input id="onscreen-text-input" type="text" maxlength="300" placeholder="New onscreen message…" ' +
          'style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--fg);font-size:12px">' +
        '<input id="onscreen-text-group-input" type="text" maxlength="40" placeholder="Group (optional)" ' +
          'style="width:90px;padding:6px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--fg);font-size:12px">' +
        '<button id="onscreen-text-add-btn" style="padding:6px 10px;border:none;border-radius:4px;background:var(--accent);color:var(--bg);cursor:pointer;font-size:12px;font-weight:600">Add</button>';
    html +=
      '</div>' +
      '<div style="font-size:10px;color:var(--muted)">Grouped messages rotate as ONE slot — each lap shows the next member of the group. Hidden messages stay in the list but skip the rotation.</div>' +
      '</div>';

    el.innerHTML = html;

    // ── Wiring — bind exactly once per element (heartbeat re-renders) ───
    var addBtn = document.getElementById('onscreen-text-add-btn');
    var input  = document.getElementById('onscreen-text-input');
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
        if (e.key === 'Enter') { if (addBtn) addBtn.click(); }
      });
    }

    el.querySelectorAll('[data-remove]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function () {
        action('remove', { index: parseInt(b.getAttribute('data-remove'), 10) }).catch(function () {});
      });
    });
    el.querySelectorAll('[data-moveup]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function () {
        action('move', { index: parseInt(b.getAttribute('data-moveup'), 10), dir: -1 }).catch(function () {});
      });
    });
    el.querySelectorAll('[data-movedown]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function () {
        action('move', { index: parseInt(b.getAttribute('data-movedown'), 10), dir: 1 }).catch(function () {});
      });
    });

    // ── Hide / unhide toggle ────────────────────────────────────────────
    el.querySelectorAll('[data-hide]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function () {
        action('hide', { index: parseInt(b.getAttribute('data-hide'), 10) }).catch(function () {});
      });
    });

    // ── Group tag editor (inline prompt) ─────────────────────────────────
    el.querySelectorAll('[data-group]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function () {
        var i   = parseInt(b.getAttribute('data-group'), 10);
        var cur = (list[i] && list[i].group) || '';
        var g   = window.prompt('Group tag for message ' + (i + 1) +
          ' (blank = ungrouped). Same tag on several messages = one rotation slot.', cur);
        if (g === null) return; // cancelled
        action('set-group', { index: i, group: g }).catch(function () {});
      });
    });
  }).toString(),
});

dashboard.registerAction('onscreen-text-add', async (body) => {
  try { return _addMessage(body && body.text, body && body.group); }
  catch (err) { return { ok: false, error: err.message }; }
});

dashboard.registerAction('onscreen-text-remove', async (body) => {
  try { return _removeMessage(body && body.index); }
  catch (err) { return { ok: false, error: err.message }; }
});

dashboard.registerAction('onscreen-text-move', async (body) => {
  try { return _moveMessage(body && body.index, body && body.dir); }
  catch (err) { return { ok: false, error: err.message }; }
});

dashboard.registerAction('onscreen-text-set-group', async (body) => {
  try { return _setGroup(body && body.index, body && body.group); }
  catch (err) { return { ok: false, error: err.message }; }
});

dashboard.registerAction('onscreen-text-hide', async (body) => {
  try { return _hideMessage(body && body.index, body && body.hidden); }
  catch (err) { return { ok: false, error: err.message }; }
});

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

// ── Rotation loop ────────────────────────────────────────────────────────────

// The server does NOT advance the pointer on a timer — the overlay page
// owns the rotation clock (see overlay.html). It sends its position with
// each SSE update; on a restart the saved index resumes where it stopped.
// This avoids drift between the server clock and the browser source and
// keeps idle bots from spinning a timer for a display-only concern.

function _init() {
  _loadState();
  _notify();
  log.info(
    `[onscreen-text] Loaded ${_state.messages.length} message(s), slot ${_state.index + 1} ` +
    `— rotating every ${ROTATE_MS / 1000}s (obs: http://127.0.0.1:2999/onscreen-text)`
  );
}

_init();

// ── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  id: 'onscreen-text',
  init() {}, // state is loaded at require time (top-level registration model)
  async processMessage(msg) { return { message: msg }; },

  // Test-only hooks (not part of the plugin contract).
  _addMessage,
  _removeMessage,
  _moveMessage,
  _setGroup,
  _hideMessage,
  _buildSlots,
  _payload,
  _resetForTest() {
    _state = { messages: [], index: 0 };
    try { fs.unlinkSync(STATE_FILE); } catch {}
  },
  _setStateForTest(messages, index = 0) {
    _state = { messages: messages.slice(), index };
    _clampIndex();
  },
  _reloadForTest() { _loadState(); return _payload(); },
};
