'use strict';

/**
 * issues-followup-0015.test.js — regression suite for the two follow-ups.
 *
 *   sub-wheel: no "·" separator between names + compact list spacing
 *   plugin map: nodes red when the plugin has tunable config, orange when not
 *
 * Run: node test/issues-followup-0015.test.js
 */

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
async function run() {
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log('  ok  ' + t.name);
    } catch (err) {
      failed++;
      console.log('  FAIL ' + t.name);
      console.log('       ' + (err.message ?? err));
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

// discord.js is optional: the shim lets builder plugins load without it.
require('../src/plugins/discord/hook').ensureDiscordShim();

const OVERLAY_HTML = path.resolve(__dirname, '..', 'src/plugins/sub-wheel/overlay.html');

console.log('── sub-wheel follow-up: no separators, compact list ──');

test('no "·" separator is rendered between members', () => {
  const src = fs.readFileSync(OVERLAY_HTML, 'utf8');
  // The join is empty — the join('<span…>·</span>') construction is gone
  // from BOTH the member list and the duplicated strip.
  assert.ok(src.includes("}).join('');"), 'renderMembers joins with empty string');
  assert.ok(!src.includes('>·</span>'), 'no separator span anywhere');
  assert.ok(!/join\('<span class="member t1">/.test(src), 'no separator join remains');
});

test('the list is compact: tight gap, smaller font, tight leading', () => {
  const src = fs.readFileSync(OVERLAY_HTML, 'utf8');
  // gap shrunk from 2.2vh to a fraction of that
  const gap = /gap:\s*([\d.]+)vh/.exec(src);
  assert.ok(gap, 'strip gap defined');
  assert.ok(parseFloat(gap[1]) < 1, `gap is compact (${gap[1]}vh, was 2.2vh)`);
  // font shrunk from 3.4vh
  const font = /font-size:\s*([\d.]+)vh/.exec(src);
  assert.ok(font, 'member font defined in vh');
  assert.ok(parseFloat(font[1]) < 3.4, `font is compact (${font[1]}vh, was 3.4vh)`);
  // line-height set — names stack tight, not floaty
  assert.ok(/line-height:\s*1\.1/.test(src), 'tight line-height');
});

test('scroll duration re-tuned for the compact rows', () => {
  const src = fs.readFileSync(OVERLAY_HTML, 'utf8');
  // ~1.6s per row (compact rows pass quicker than the old 3.5s). The
  // viewport-fill follow-up pads each copy with k repetitions, so the
  // formula is now (members × k) × 1.6 — same per-row pace, applied to the
  // padded row count so the wheel doesn't speed up when the list is short.
  assert.ok(src.includes('payload.members.length * k'), 'row count scales with the pad k');
  assert.ok(src.includes('rowsTotal * 1.6'), 'per-row duration is 1.6s');
  assert.ok(!src.includes('payload.members.length * 3.5'), 'old 3.5s duration gone');
});

test('strip HTML never contains separator spans after render (jsdom-free check)', () => {
  // Execute the page's renderMembers through the browser contract: extract
  // the function from the page script and run it in a vm with an esc stub.
  const src = fs.readFileSync(OVERLAY_HTML, 'utf8');
  const m = /function renderMembers\(members\) \{[\s\S]*?\n  \}/.exec(src);
  assert.ok(m, 'renderMembers found in page source');
  const ctx = {
    esc: s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
  };
  vm.createContext(ctx);
  const fn = new vm.Script(`(${m[0]})`).runInContext(ctx);
  const out = fn([
    { username: 'alpha', tier: 1, platform: 'twitch' },
    { username: 'beta', tier: 3, platform: 'youtube' },
  ]);
  assert.ok(!out.includes('·'), 'no separator in rendered output');
  assert.ok(out.includes('alpha') && out.includes('beta'), 'members present');
  // members directly adjacent — one span ends, the next begins
  assert.ok(/<\/span><span/.test(out), 'spans are adjacent with nothing between');
});

console.log('── plugin map follow-up: red = tunable config, orange = none ──');

test('graph payload carries a knobCount per plugin', () => {
  require('../src/plugins/index').loadPlugins();
  const pluginMap = require('../src/plugins/plugin-map');
  const g = pluginMap._buildGraph();
  assert.ok(Array.isArray(g.plugins) && g.plugins.length > 0);
  for (const p of g.plugins) {
    assert.ok(Number.isFinite(p.knobCount), `${p.id} has a numeric knobCount`);
    assert.strictEqual(p.knobCount, (g.knobs[p.id] ?? []).length,
      `${p.id} knobCount matches the knobs registry`);
  }
  // at least one plugin of each colour exists in the shipped set
  const withKnobs    = g.plugins.filter(p => p.knobCount > 0);
  const withoutKnobs = g.plugins.filter(p => p.knobCount === 0);
  assert.ok(withKnobs.length > 0, 'some plugins have knobs (red)');
  assert.ok(withoutKnobs.length > 0, 'some plugins have none (orange)');
});

test('client colors: red fill for has-knobs, orange for no-knobs', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'src/dashboard/views/dashboard-page.js'), 'utf8');
  // fill decision in pmBuildDom
  assert.ok(src.includes("n.hasKnobs ? 'var(--accent)' : '#fb8c00'"),
    'red (accent) when knobs exist, orange when not');
  assert.ok(src.includes('has-knobs'), 'class marker for CSS/tests');
  assert.ok(src.includes('no-knobs'), 'class marker for CSS/tests');
  // the payload field is consumed
  assert.ok(src.includes('p.knobCount'), 'client reads knobCount');
});

test('legend documents the two node colours', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'src/dashboard/views/dashboard-page.js'), 'utf8');
  assert.ok(src.includes('pmfs-dot-plugin-noknobs'), 'orange legend dot exists');
  assert.ok(src.includes('> w/ config'), 'legend labels the red dot');
  assert.ok(src.includes('> w/o config'), 'legend labels the orange dot');
  assert.ok(src.includes('▸ pipeline · ⌘ commands · ⚙ knobs · ✕ off'), 'legend documents the node glyphs');
});

test('node coloring matches the plugin-config registry end-to-end', () => {
  // The honest end-to-end contract: for every shipped plugin, the knobCount
  // the payload reports equals the number of config.register() calls the
  // plugin made (plugin-config is the single source of truth).
  const pluginCfg = require('../src/plugins/plugin-config');
  const pluginMap = require('../src/plugins/plugin-map');
  const registry = pluginCfg.list();
  const g = pluginMap._buildGraph();
  for (const p of g.plugins) {
    assert.strictEqual(p.knobCount, (registry[p.id] ?? []).length, `${p.id} consistent with registry`);
  }
});

run();
