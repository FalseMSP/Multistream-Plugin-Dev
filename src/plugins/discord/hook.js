'use strict';

/**
 * discord.js resolution hook — issue #36
 * ─────────────────────────────────────────────────────────────────────────
 * When discord.js is NOT installed, `require('discord.js')` anywhere in the
 * process (23 plugin files do it at load time) would crash the boot. This
 * module installs a Node require hook that redirects the specifier to the
 * builder shim (src/plugins/discord/shim.js) in that case ONLY.
 *
 *   const hook = require('./src/plugins/discord/hook');
 *   hook.ensureDiscordShim();   // before ANY plugin is required
 *
 * If the real discord.js package is present, the hook does nothing and every
 * require resolves to the real package as before.
 *
 * Implementation: Node's `module._resolveFilename` is patched — when the
 * request is exactly 'discord.js' AND resolution would fail (package
 * missing), the request is rewritten to the absolute shim path. This is the
 * standard, dependency-free way to alias a package without touching
 * node_modules.
 */

const path = require('path');
const Module = require('module');

const SHIM_PATH = path.join(__dirname, 'shim.js');
const SPECIFIER = 'discord.js';

let _installed = false;

function ensureDiscordShim() {
  if (_installed) return;

  // Real package present? Then never intercept.
  try {
    Module.require.resolve(SPECIFIER);
    _installed = true;
    return;
  } catch {
    /* not installed — install the redirect below */
  }

  const originalResolve = Module._resolveFilename;
  Module._resolveFilename = function patchedResolve(request, ...args) {
    if (request === SPECIFIER) {
      // Only redirect when the real package truly can't be resolved. This
      // calls the ORIGINAL resolver: if some deploy has it scoped/aliased
      // in a way require.resolve above missed, the real one wins.
      try {
        return originalResolve.call(this, request, ...args);
      } catch {
        return SHIM_PATH;
      }
    }
    return originalResolve.call(this, request, ...args);
  };

  _installed = true;
}

module.exports = { ensureDiscordShim };

// Self-install on require. This module is loaded via `node --require` in
// run-tests.sh (and required first thing by index.js), so the redirect is
// in place before ANY plugin file executes its top-level
// require('discord.js'). Idempotent + no-op when the real package exists.
ensureDiscordShim();
