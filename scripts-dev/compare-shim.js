// Compare every plugin command's toJSON between the real discord.js and
// the shim. Run: node scripts-dev/compare-shim.js   (uses a temp cache hack)
'use strict';
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');

// 1) Serialise command metadata WITH the real discord.js.
delete require.cache[require.resolve('discord.js', { paths: [ROOT] })];
process.env.SKIP_DISCORD_SHIM = '1';
const realD = require(require.resolve('discord.js', { paths: [ROOT] }));
const pluginsReal = require(path.join(ROOT, 'src/plugins/index'));
pluginsReal.loadPlugins();
const realMeta = pluginsReal.getPluginCommands();
const realJson = realMeta.map(c => c.toJSON ? c.toJSON() : c);

// 2) Serialise WITH the shim in a child process (hooks are global).
//    Plugin logging goes to stderr — pipe both, but only parse stdout.
const { spawnSync } = require('child_process');
const child = spawnSync(process.execPath, ['-e', `
  require(${JSON.stringify(path.join(ROOT, 'src/plugins/discord/hook'))}).ensureDiscordShim();
  const p = require(${JSON.stringify(path.join(ROOT, 'src/plugins/index'))});
  p.loadPlugins();
  console.log('@@' + JSON.stringify(p.getPluginCommands().map(c => c.toJSON ? c.toJSON() : c)) + '@@');
  process.exit(0); // plugin top-level timers would otherwise keep the child alive
`], { cwd: ROOT, timeout: 30000, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });

if (child.status !== 0) {
  console.error('child failed:', child.status, (child.stderr || '').split('\n').slice(-5).join('\n'));
  process.exit(1);
}
const m = /@@(.+)@@/s.exec(child.stdout || '');
if (!m) {
  console.error('child produced no JSON payload', (child.stdout || '').slice(-300));
  process.exit(1);
}
const shimJson = JSON.parse(m[1]);

// 3) Deep-compare ignoring key order (JSON.stringify with sorted keys).
function normalise(v) {
  if (Array.isArray(v)) return v.map(normalise);
  if (v && typeof v === 'object' && !(typeof v.toJSON === 'function')) {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = normalise(v[k]);
    return o;
  }
  return v;
}

let mismatches = 0;
if (realJson.length !== shimJson.length) {
  console.error(`COUNT MISMATCH: real=${realJson.length} shim=${shimJson.length}`);
  mismatches++;
}
for (let i = 0; i < Math.min(realJson.length, shimJson.length); i++) {
  const a = JSON.stringify(normalise(realJson[i]));
  const b = JSON.stringify(normalise(shimJson[i]));
  if (a !== b) {
    mismatches++;
    console.error(`MISMATCH ${realJson[i].name}:\n  real: ${a.slice(0, 400)}\n  shim: ${b.slice(0, 400)}`);
  }
}
console.log(mismatches === 0
  ? `SHIM FIDELITY OK — ${realJson.length} commands identical`
  : `${mismatches} mismatch(es)`);
process.exit(mismatches ? 1 : 0);
