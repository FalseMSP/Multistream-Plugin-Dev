'use strict';

/**
 * Named dashboard action registry.
 *
 * Plugins that want their own dashboard buttons (e.g. the stream-title
 * plugin's "Apply" button) register an action handler here via
 * registerAction(name, handler, owner). The dashboard's POST /dashboard/action
 * route dispatches the action by name.
 *
 * Handler signature: async (body) => object
 * The returned object is JSON-serialised and sent back to the browser.
 */

const log = require('../logger');

/** name → { handler, owner } — owner tags the registering plugin for the map. */
const _actionHandlers = new Map();

/**
 * Register a handler for a named action dispatched from a dashboard widget.
 *
 * @param {string}   name     Action name (e.g. 'set-stream-info')
 * @param {Function} handler  async (body) => object
 * @param {string}   [owner]  plugin id registering the action (for the map)
 */
function registerAction(name, handler, owner) {
  _actionHandlers.set(name, { handler, owner: owner ?? null });
  log.info(`[dashboard] Action registered: ${name}${owner ? ` (by ${owner})` : ''}`);
}

/** Every registered action as [{ name, owner }] — the plugin map's dashboard edges. */
function listActions() {
  return [..._actionHandlers.entries()].map(([name, a]) => ({ name, owner: a.owner }));
}

/**
 * HTTP route handler for POST /dashboard/action.
 * Expects JSON body: { action: string, ...payload }
 * Looks up the registered handler by `action` name and invokes it with
 * the full body. Returns the handler's result object as JSON.
 */
async function handleAction(req, res) {
  const { _readJsonBody } = require('./http-helpers');
  const body = await _readJsonBody(req);

  const { action } = body;
  let result;

  if (!action) {
    result = { ok: false, error: 'Missing required field: action' };
  } else {
    const entry = _actionHandlers.get(action);
    if (!entry?.handler) {
      result = { ok: false, error: `No handler registered for action: ${action}` };
      log.warn(`[dashboard] /action — unknown action: ${action}`);
    } else {
      try {
        result = await entry.handler(body);
        log.info(`[dashboard] /action "${action}" → ok`);
      } catch (err) {
        result = { ok: false, error: err.message };
        log.error(`[dashboard] /action "${action}" threw:`, err.message);
      }
    }
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(result ?? { ok: true }));
}

/** Introspection for tests: the live action-name → handler map. */
function _handlers() {
  const out = new Map();
  for (const [name, a] of _actionHandlers) out.set(name, a.handler);
  return out;
}

module.exports = {
  _handlers,
  registerAction,
  handleAction,
  listActions,
};
