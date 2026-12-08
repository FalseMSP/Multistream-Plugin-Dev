'use strict';

/**
 * onscreen-text plugin (issue #33)
 * ─────────────────────────────────
 * A centered rotating text overlay for OBS — "onscreen text".
 *
 *   • Observed via a standalone browser source: http://127.0.0.1:2999/onscreen-text
 *     (own route, transparent background, text centered both axes).
 *   • Rotates through a list of messages on a fixed cadence (default 10 s,
 *     ROTATE_SECONDS env). A fade swap keeps the change soft, matching the
 *     style of the other text elements (Inter font stack, white text with
 *     the same soft shadow the sub-counter/onscreen overlays use).
 *   • The dashboard widget manages the message list: add / remove / reorder
 *     via 'onscreen-text-add', 'onscreen-text-remove', 'onscreen-text-move'
 *     actions; the overlay sees changes instantly over SSE.
 *   • The list persists in messages.json across restarts, together with the
 *     rotation pointer, so a bot restart mid-rotation resumes where it left
 *     off instead of restarting from message 0.
 *   • Empty list → overlay renders nothing (fully transparent, no artifacts).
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

// ── State ────────────────────────────────────────────────────────────────────

/** @type {{ messages: string[], index: number }} */
let _state = { messages: [], index: 0 };

function _loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (Array.isArray(raw?.messages)) {
      _state.messages = raw.messages.filter(m => typeof m === 'string');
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
  if (_state.messages.length === 0) _state.index = 0;
  else _state.index = Math.min(Math.max(0, _state.index), _state.messages.length - 1);
}

function _payload() {
  const messages = _state.messages;
  const current  = messages.length ? messages[_state.index] : null;
  return {
    messages,
    index:   _state.index,
    current,
    rotateMs: ROTATE_MS,
    count:   messages.length,
  };
}

function _notify() {
  const data = _payload();
  dashboard.updateWidget('onscreen-text', data);
  overlay.updateSection('onscreen-text', data);
}

// ── List mutations (dashboard actions) ──────────────────────────────────────

function _addMessage(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, error: 'Message text required' };
  }
  const trimmed = text.trim().slice(0, MAX_TEXT_LEN);
  if (_state.messages.length >= MAX_MESSAGES) {
    return { ok: false, error: `List is full (${MAX_MESSAGES} messages)` };
  }
  _state.messages.push(trimmed);
  _state.index = _state.messages.length - 1; // show the new one immediately
  _saveState();
  log.info(`[onscreen-text] Added message ${_state.messages.length}: "${trimmed.slice(0, 40)}${trimmed.length > 40 ? '…' : ''}"`);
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
  log.info(`[onscreen-text] Removed message ${idx + 1} ("${(removed[0] ?? '').slice(0, 40)}")`);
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
  if (_state.index === idx)       _state.index = target;       // pointer follows its message
  else if (_state.index === target) _state.index = idx;       // pointer swaps with the mover
  _saveState();
  log.info(`[onscreen-text] Moved message ${idx + 1} ${d > 0 ? 'down' : 'up'}`);
  _notify();
  return { ok: true, count: _state.messages.length };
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
    badge.textContent = list.length + ' msg';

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
          ((data.rotateMs || 10000) / 1000) + 's · ' + esc(String(data.count || 0)) + ' message' +
          (list.length === 1 ? '' : 's') +
        '</div>';

    // ── Message rows (current one highlighted) ─────────────────────────
    html += '<div style="display:flex;flex-direction:column;gap:4px">';
    if (list.length === 0) {
      html += '<p style="color:var(--muted);font-size:12px">No messages yet — add one below.</p>';
    }
    for (var i = 0; i < list.length; i++) {
      var isCur = (data.index === i);
      html +=
        '<div style="display:flex;align-items:center;gap:6px;padding:4px 6px;border:1px solid var(--border);border-radius:4px;' +
          (isCur ? 'border-color:var(--accent);' : '') + '">' +
          '<span style="font-family:var(--mono);font-size:10px;color:var(--muted);min-width:14px">' +
            (isCur ? '▶' : String(i + 1)) +
          '</span>' +
          '<span style="flex:1;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
            esc(list[i]) +
          '</span>' +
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
        '<button id="onscreen-text-add-btn" style="padding:6px 10px;border:none;border-radius:4px;background:var(--accent);color:var(--bg);cursor:pointer;font-size:12px;font-weight:600">Add</button>' +
      '</div>' +
      '</div>';

    el.innerHTML = html;

    // ── Wiring — bind exactly once per element (heartbeat re-renders) ───
    var addBtn = document.getElementById('onscreen-text-add-btn');
    var input  = document.getElementById('onscreen-text-input');
    if (addBtn && !addBtn.__wired) {
      addBtn.__wired = true;
      addBtn.addEventListener('click', function () {
        var text = input ? input.value : '';
        if (!text.trim()) return;
        addBtn.disabled = true;
        action('add', { text: text }).then(function (res) {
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
  }).toString(),
});

dashboard.registerAction('onscreen-text-add', async (body) => {
  try { return _addMessage(body && body.text); }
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
    `[onscreen-text] Loaded ${_state.messages.length} message(s), showing #${_state.index + 1} ` +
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
