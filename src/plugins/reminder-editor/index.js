'use strict';

/**
 * reminder-editor plugin (issue #54)
 * ─────────────────────────────────────────────────────────────────────────────
 * "add a similar thing for onscreen text for the discord / other reminders"
 * — clarified: "make the widget exist for the reminder bot, not replace the
 * onscreen text thing", "would be optimal if it inherited the exact same
 * structure".
 *
 * A dashboard widget that manages the discord-reminder bot's message lists
 * — COMMON (both platforms) and YOUTUBE_ONLY — with the SAME interaction
 * model as the onscreen-text widget: rows with ✎ inline edit, 🚫 hide,
 * ✕ remove, up/down reorder, an Add form, and a live preview of what the
 * reminder bot will actually send ($fields resolve too). The reminder
 * bot's lists used to be hard-coded constants; this plugin makes them
 * persisted, editable state.
 *
 * Structure inherited from onscreen-text (same names, same behaviours):
 *   • persisted entry objects  { text, hidden?, platform: 'common'|'youtube' }
 *   • _entry/_loadState/_saveState/_addMessage/_removeMessage/_editMessage/
 *     _hideMessage — same shapes and validation
 *   • dashboard rows with resolved $field preview + hide/edit/remove
 *   • POST /dashboard/action actions (reminder-editor-add/-remove/-edit/
 *     -hide/-reorder), the same action protocol the onscreen-text widget uses
 *
 * Differences from onscreen-text (by design, the reminder bot is simpler):
 *   • no groups / drag-drop — two flat lists (up/down arrows reorder)
 *   • "hidden" here means "temporarily benched": the bot's picker skips it,
 *     the row keeps its place (same semantic as onscreen-text's hide)
 *   • the overlay is the CHAT the reminder posts into, not a browser page
 *
 * The discord-reminder plugin reads the lists from THIS module every time
 * it fires (getMessages()), so edits apply from the next reminder tick —
 * no restart needed. Its built-in COMMON/YOUTUBE_ONLY constants become the
 * first-boot defaults, seeded into the state file on first load.
 */

const fs        = require('fs');
const path      = require('path');
const log       = require('../../logger');
const dashboard = require('../../dashboard');
const replacementFields = require('../../replacement-fields');

const STATE_FILE = path.resolve(__dirname, 'messages.json');

// First-boot defaults: the reminder bot's original hard-coded lists. Once
// the state file exists these are ignored — the editable list is the truth.
// (Duplicated from discord-reminder rather than required from it, so this
// plugin stays loadable even if that one is disabled.)
const DEFAULT_COMMON = [
  'Join the Discord: https://discord.gg/jBSNayWUrX',
  'Gacha odds are public! https://docs.google.com/spreadsheets/d/1EG0E9UboCVIvHQ-oV3QAAf7gQqtSp5ikBLoeQHfD3rE/edit?usp=sharing',
  '!help will tell you all available commands',
  "these messages are pre-generated, i'm running out of things to say",
  'Hey there! Do you want to know about Twitch Prime? Oh! You may be asking, "What\'s Twitch Prime?" Let me tell ya! When you connect your Amazon account to your Twitch account, you can get 1 free sub to ANY streamer on Twitch, every month! Yup, and along with that, get yourself some Twitch loot! With Twitch loot, you can go ahead and get yourself some exclusive Twitch gear and your favorite games! So go ahead! Grab your Amazon account, grab a family or friend\'s Amazon Prime account, and link it to your Twitch account TODAY!',
  'does anyone actually read these?',
  "fun fact: redlife doens't actually see these in his dashboard",
  'im not sentient trust guys',
];
const DEFAULT_YOUTUBE_ONLY = [
  "if you're enjoying, like the stream please :)",
  'im also on twitch! twitch.tv/redlifemc',
  'Liking the stream gives a free budget gacha pull!',
  'do !points to see your channel points!',
  'you can spend your channel points by using !redeem',
  'do !rewards to see all rewards that are purchasable with channel points!',
  'if you want to put something in the queue, use !q',
  "if you wanna see more content from me, subscribe!",
];

const MAX_MESSAGES = 50;
const MAX_TEXT_LEN = 300;

// ── State ────────────────────────────────────────────────────────────────────

/**
 * Stored shape: { messages: Array<{ text, hidden?, platform }> }
 * platform: 'common' (both) | 'youtube' (YouTube-only). Same entry model
 * as onscreen-text minus groups/conditions (see header).
 * @type {{ messages: object[] }}
 */
let _state = { messages: [] };

function _entry(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.text !== 'string') return null;
  const e = { text: raw.text, platform: raw.platform === 'youtube' ? 'youtube' : 'common' };
  if (raw.hidden === true) e.hidden = true;
  return e;
}

function _loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (Array.isArray(raw?.messages)) _state.messages = raw.messages.map(_entry).filter(Boolean);
  } catch { /* absent or corrupt — seeded below */ }
  if (!_state.messages.length) {
    _state.messages = [
      ...DEFAULT_COMMON.map(text => ({ text, platform: 'common' })),
      ...DEFAULT_YOUTUBE_ONLY.map(text => ({ text, platform: 'youtube' })),
    ];
    _saveState();
    log.info(`[reminder-editor] Seeded ${_state.messages.length} default reminder message(s).`);
  }
}

function _saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(_state, null, 2));
  } catch (err) {
    log.warn('[reminder-editor] Could not persist messages:', err.message);
  }
}

// ── Mutations (dashboard actions) ─────────────────────────────────────────────

function _addMessage(text, platform) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'Message text required' };
  if (_state.messages.length >= MAX_MESSAGES) return { ok: false, error: `List is full (${MAX_MESSAGES} messages)` };
  _state.messages.push({
    text: text.trim().slice(0, MAX_TEXT_LEN),
    platform: platform === 'youtube' ? 'youtube' : 'common',
  });
  _saveState();
  _notify();
  return { ok: true, count: _state.messages.length };
}

function _removeMessage(i) {
  const idx = parseInt(i, 10);
  if (!Number.isInteger(idx) || idx < 0 || idx >= _state.messages.length) {
    return { ok: false, error: 'Invalid index' };
  }
  _state.messages.splice(idx, 1);
  _saveState();
  _notify();
  return { ok: true, count: _state.messages.length };
}

/** Edit message i in place (issue #53's model, applied to the reminder list). */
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
  if ('platform' in fields) {
    entry.platform = fields.platform === 'youtube' ? 'youtube' : 'common';
  }
  _saveState();
  _notify();
  return { ok: true, count: _state.messages.length };
}

/** Toggle (or explicitly set) the hidden flag — a benched reminder. */
function _hideMessage(i, hidden) {
  const idx = parseInt(i, 10);
  if (!Number.isInteger(idx) || idx < 0 || idx >= _state.messages.length) {
    return { ok: false, error: 'Invalid index' };
  }
  const entry  = _state.messages[idx];
  const target = typeof hidden === 'boolean' ? hidden : !entry.hidden;
  if (target) entry.hidden = true;
  else delete entry.hidden;
  _saveState();
  _notify();
  return { ok: true, count: _state.messages.length };
}

/** Move message i up/down one slot (same effect as onscreen-text's reorder). */
function _reorder(i, dir) {
  const idx = parseInt(i, 10);
  if (!Number.isInteger(idx) || idx < 0 || idx >= _state.messages.length) {
    return { ok: false, error: 'Invalid index' };
  }
  if (dir !== 'up' && dir !== 'after' && dir !== 'down' && dir !== 'before') {
    return { ok: false, error: 'Invalid direction' };
  }
  const to = dir === 'up' || dir === 'before' ? idx - 1 : idx + 1;
  if (to < 0 || to >= _state.messages.length) return { ok: true, count: _state.messages.length, changed: false };
  const [entry] = _state.messages.splice(idx, 1);
  _state.messages.splice(to, 0, entry);
  _saveState();
  _notify();
  return { ok: true, count: _state.messages.length };
}

// ── Public API (the reminder bot's data source) ──────────────────────────────

/**
 * The reminder bot's pick lists, hidden entries excluded.
 *   getMessages('common')  → both-platform messages only
 *   getMessages('youtube')→ the YouTube picker's pool (COMMON + YT_ONLY)
 *   getMessages()         → everything visible
 * @returns {Array<{ text, platform }>}
 */
function getMessages(platform) {
  const visible = _state.messages.filter(e => !e.hidden);
  if (!platform) return visible.map(e => ({ text: e.text, platform: e.platform }));
  if (platform === 'youtube') return visible.map(e => ({ text: e.text, platform: e.platform }));
  return visible.filter(e => e.platform === 'common').map(e => ({ text: e.text, platform: e.platform }));
}

/** Random visible message for a platform pool — what the bot sends next. */
function pickRandom(platform) {
  const pool = getMessages(platform);
  if (!pool.length) return null;
  return pool[Math.floor(Math.random() * pool.length)].text;
}

// ── Dashboard widget (same structure as onscreen-text's) ─────────────────────

function _payload() {
  return {
    messages: _state.messages.map(e => ({
      text:      e.text,
      platform:  e.platform,
      hidden:    !!e.hidden,
    })),
    resolvedPreview: _state.messages.map(e => replacementFields.applyFields(e.text)),
    count:     _state.messages.length,
    visibleCount: _state.messages.filter(e => !e.hidden).length,
    hiddenCount:  _state.messages.filter(e => e.hidden).length,
  };
}

function _notify() {
  dashboard.updateWidget('reminder-editor', _payload());
}

dashboard.registerWidget('reminder-editor', {
  title: 'Reminder Messages',
  order: 56,
  icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"
           stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
           stroke-linejoin="round">
           <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/>
           <path d="M13.7 21a2 2 0 0 1-3.4 0"/>
         </svg>`,

  // NOTE: serialised via .toString() and eval'd in the browser — fully
  // self-contained, no outer-scope references (same model as onscreen-text).
  render: (function render(data, el, esc, { badge }) {
    if (!data) {
      el.innerHTML = '<p style="color:var(--muted);font-size:12px">Loading…</p>';
      badge.textContent = '';
      return;
    }

    var list = data.messages || [];
    badge.textContent = list.length + ' msg' + (data.hiddenCount ? ' (' + data.hiddenCount + ' benched)' : '');

    function action(name, payload) {
      return fetch('/dashboard/action', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(Object.assign({ action: 'reminder-editor-' + name }, payload || {})),
      }).then(function (r) { return r.json(); });
    }

    var html =
      '<style>' +
        '.re-row{display:flex;align-items:center;gap:6px;padding:4px 6px;border:1px solid var(--border);border-radius:4px;font-size:12px}' +
        '.re-row.benched{opacity:.45}' +
        '.re-num{font-family:var(--mono);font-size:10px;color:var(--muted);min-width:14px}' +
        '.re-plat{font-size:9px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;border-radius:3px;padding:1px 4px;flex-shrink:0}' +
        '.re-plat.common{color:#b388ff;border:1px solid rgba(179,136,255,.45)}' +
        '.re-plat.youtube{color:#ff6b6b;border:1px solid rgba(255,107,107,.45)}' +
        '.re-text{flex:1;flex-direction:column;align-items:flex-start;gap:2px;overflow:hidden}' +
        '.re-btn{border:none;background:none;cursor:pointer;font-size:11px;color:var(--muted);padding:0 2px}' +
        '.re-btn:hover{color:var(--fg)}' +
        '.re-x{color:#ef4444}' +
        '.re-preview{font-size:10px;color:var(--accent);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--mono)}' +
        '.re-edit{display:flex;flex-direction:column;gap:4px;padding:4px 6px;border:1px dashed var(--accent);border-radius:4px;flex:1}' +
        '.re-edit input{padding:4px 6px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--fg);font-size:11px;font-family:var(--mono)}' +
        '.re-edit .re-edit-btns{display:flex;gap:4px}' +
        '.re-edit button{padding:3px 8px;border:none;border-radius:4px;cursor:pointer;font-size:11px;font-weight:600}' +
        '.re-hint{font-size:10px;color:var(--muted)}' +
      '</style>' +
      '<div style="display:flex;flex-direction:column;gap:8px">' +
        '<div style="font-size:11px;color:var(--muted)">' +
          esc(String(data.visibleCount || 0)) + ' active' +
          (data.hiddenCount ? ' · ' + esc(String(data.hiddenCount)) + ' benched' : '') +
          ' · the reminder bot picks from these every 5 min' +
        '</div>';

    function rowHtml(i) {
      var m = list[i] || {};
      var hid = !!m.hidden;
      var prev = (data.resolvedPreview && data.resolvedPreview[i]) || '';
      var prevHtml = (prev && prev !== m.text)
        ? '<div class="re-preview" title="what the reminder bot sends">↳ ' + esc(prev) + '</div>'
        : '';
      return '<div class="re-row' + (hid ? ' benched' : '') + '" data-row="' + i + '">' +
          '<span class="re-num">' + String(i + 1) + '</span>' +
          '<span class="re-plat ' + esc(m.platform || 'common') + '" title="' +
            (m.platform === 'youtube' ? 'YouTube only' : 'Both platforms') + '">' +
            (m.platform === 'youtube' ? 'YT' : 'BOTH') + '</span>' +
          '<span class="re-text" style="display:flex;flex-direction:column;align-items:flex-start;gap:2px;flex:1;min-width:0;overflow:hidden' + (hid ? ';text-decoration:line-through;' : '') + '">' +
            '<span style="max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.text) + '</span>' +
            prevHtml +
          '</span>' +
          '<button class="re-btn" data-up="' + i + '" title="Move up">↑</button>' +
          '<button class="re-btn" data-down="' + i + '" title="Move down">↓</button>' +
          '<button class="re-btn" data-edit="' + i + '" title="Edit text / platform">✎</button>' +
          '<button class="re-btn" data-hide="' + i + '" title="' + (hid ? 'Unbench' : 'Bench (skip, keep for later)') + '">' + (hid ? '👁' : '🚫') + '</button>' +
          '<button class="re-btn re-x" data-remove="' + i + '" title="Remove">✕</button>' +
        '</div>';
    }

    html += '<div style="display:flex;flex-direction:column;gap:4px">';
    if (list.length === 0) {
      html += '<p style="color:var(--muted);font-size:12px">No reminder messages — add one below.</p>';
    }
    for (var i = 0; i < list.length; i++) html += rowHtml(i);
    html += '</div>';

    html +=
      '<div style="display:flex;gap:6px;padding-top:4px">' +
        '<input id="reminder-editor-input" type="text" maxlength="300" placeholder="New reminder message… type $ for fields" ' +
          'style="flex:1;min-width:0;padding:6px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--fg);font-size:12px">' +
        '<select id="reminder-editor-plat" style="padding:6px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--fg);font-size:12px">' +
          '<option value="common">Both</option>' +
          '<option value="youtube">YouTube only</option>' +
        '</select>' +
        '<button id="reminder-editor-add-btn" style="padding:6px 10px;border:none;border-radius:4px;background:var(--accent);color:var(--bg);cursor:pointer;font-size:12px;font-weight:600">Add</button>' +
      '</div>' +
      '<div class="re-hint">✎ edits · 🚫 benches (temporarily skipped, kept for later) · ↑↓ reorder · the bot sends one random active message per reminder tick · type <b>$</b> for live replacement fields.</div>' +
      '</div>';

    el.innerHTML = html;

    // ── Wiring — bind once per element (re-renders recreate them) ───────
    function rowEl(i) { return el.querySelector('.re-row[data-row="' + i + '"]'); }

    // Inline edit (same interaction as onscreen-text's ✎)
    function startEdit(i) {
      var row = rowEl(i);
      if (!row || row.getAttribute('data-editing') === '1') return;
      var m = list[i] || {};
      row.setAttribute('data-editing', '1');
      var box = document.createElement('div');
      box.className = 're-edit';
      box.innerHTML =
        '<input type="text" maxlength="300" data-f="text" value="' + esc(m.text) + '" placeholder="Message text (type $ for fields)">' +
        '<div class="re-edit-btns">' +
          '<button data-save style="background:var(--accent);color:var(--bg)">✓ Save</button>' +
          '<button data-cancel style="background:var(--surface2);color:var(--muted);border:1px solid var(--border)">✕ Cancel</button>' +
        '</div>';
      var inner = row.querySelector('.re-text');
      var old = inner.innerHTML;
      inner.style.display = 'none';
      row.insertBefore(box, inner);
      var txt = box.querySelector('[data-f="text"]');
      txt.focus();
      txt.setSelectionRange(txt.value.length, txt.value.length);
      function done(commit) {
        if (!box.parentNode) return;
        var fields = commit ? { text: box.querySelector('[data-f="text"]').value } : null;
        box.remove();
        inner.style.display = '';
        row.removeAttribute('data-editing');
        if (commit) {
          action('edit', { index: i, fields: fields }).then(function (res) {
            if (res && !res.ok) { window.alert(res.error || 'Edit failed'); inner.innerHTML = old; }
          }).catch(function () {});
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
    el.querySelectorAll('[data-up]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function () {
        action('reorder', { index: parseInt(b.getAttribute('data-up'), 10), dir: 'up' }).catch(function () {});
      });
    });
    el.querySelectorAll('[data-down]').forEach(function (b) {
      if (b.__wired) return;
      b.__wired = true;
      b.addEventListener('click', function () {
        action('reorder', { index: parseInt(b.getAttribute('data-down'), 10), dir: 'down' }).catch(function () {});
      });
    });

    var addBtn  = document.getElementById('reminder-editor-add-btn');
    var input   = document.getElementById('reminder-editor-input');
    var platSel = document.getElementById('reminder-editor-plat');
    if (addBtn && !addBtn.__wired) {
      addBtn.__wired = true;
      addBtn.addEventListener('click', function () {
        var text = input ? input.value : '';
        if (!text.trim()) return;
        addBtn.disabled = true;
        action('add', { text: text, platform: platSel ? platSel.value : 'common' }).then(function (res) {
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
  }).toString(),
});

dashboard.registerAction('reminder-editor-add', async (body) => {
  try { return _addMessage(body && body.text, body && body.platform); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'reminder-editor');

dashboard.registerAction('reminder-editor-remove', async (body) => {
  try { return _removeMessage(body && body.index); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'reminder-editor');

dashboard.registerAction('reminder-editor-edit', async (body) => {
  try { return _editMessage(body && body.index, body && body.fields); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'reminder-editor');

dashboard.registerAction('reminder-editor-hide', async (body) => {
  try { return _hideMessage(body && body.index, body && body.hidden); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'reminder-editor');

dashboard.registerAction('reminder-editor-reorder', async (body) => {
  try { return _reorder(body && body.index, body && body.dir); }
  catch (err) { return { ok: false, error: err.message }; }
}, 'reminder-editor');

// ── Plugin lifecycle ──────────────────────────────────────────────────────────

function _init() {
  _loadState();
  _notify();
  log.info(`[reminder-editor] Loaded ${_state.messages.length} reminder message(s) — widget ready.`);
}

_init();

module.exports = {
  id: 'reminder-editor',
  init() {}, // state loads at require time (top-level registration model)
  async processMessage(msg) { return { message: msg }; },

  // Public API — the reminder bot consumes these
  getMessages,
  pickRandom,

  // Test-only hooks (not part of the plugin contract)
  _addMessage,
  _removeMessage,
  _editMessage,
  _hideMessage,
  _reorder,
  _payload,
  _resetForTest() {
    _state = { messages: [] };
    try { fs.unlinkSync(STATE_FILE); } catch {}
  },
  _setStateForTest(messages) { _state = { messages: messages.map(_entry).filter(Boolean) }; },
};
