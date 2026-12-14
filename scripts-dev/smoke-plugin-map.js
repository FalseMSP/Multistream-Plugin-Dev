// Smoke test: issue #39 plugin map — list, toggle, graph, persistence.
'use strict';
require('/home/z/my-project/work/Multistream-Plugin-Dev/src/plugins/discord/hook').ensureDiscordShim();
const fs   = require('fs');
const path = require('path');
const ROOT = '/home/z/my-project/work/Multistream-Plugin-Dev';
const plugins = require(ROOT + '/src/plugins/index');
const queue    = require(ROOT + '/src/queue');

const PLUGINS_JSON = path.join(ROOT, 'src/plugins/plugins.json');
const wasThere = fs.existsSync(PLUGINS_JSON);
const backup = wasThere ? fs.readFileSync(PLUGINS_JSON, 'utf8') : null;
try {
  plugins.loadPlugins();
  plugins.initPlugins({ discord: { }, queue });
  plugins.setChatReply({ twitch: () => {}, youtube: () => {}, youtubeSession: () => {} });

  const list = plugins.listPlugins();
  console.log('LIST_COUNT=' + list.length);
  console.log('SAMPLE=' + JSON.stringify(list.find(p => p.id === 'gacha')));
  console.log('HANDLERS=' + JSON.stringify(queue.listHandlers().redeem.filter(h => h.owner)).slice(0, 120));

  // Toggle a plugin off → disabled everywhere + persisted
  const r1 = plugins.setPluginEnabled('poll', false);
  console.log('TOGGLE_OFF=' + JSON.stringify(r1));
  console.log('IS_DISABLED=' + plugins.isPluginDisabled('poll'));
  console.log('PERSISTED=' + fs.readFileSync(PLUGINS_JSON, 'utf8').includes('"poll"'));
  console.log('META_EXCLUDES_GACHA=' + (!plugins.getPluginCommandsMeta().some(m => m.pluginId === 'poll')));

  // Pipeline bypasses disabled
  (async () => {
    const { finalMsg } = await plugins.runPipeline({ platform: 'twitch', username: 'x', message: '!points' });
    console.log('PIPELINE_MSG_PASSES=' + (finalMsg?.message === '!points'));

    // Toggle back on → re-init runs, state restored
    const r2 = plugins.setPluginEnabled('poll', true);
    console.log('TOGGLE_ON=' + JSON.stringify(r2));
    console.log('RE_ENABLED=' + !plugins.isPluginDisabled('poll'));
    console.log('META_INCLUDES_GACHA=' + (plugins.getPluginCommandsMeta().some(m => m.pluginId === 'poll')));

    // Unknown id → null
    console.log('UNKNOWN=' + (plugins.setPluginEnabled('nope', true) === null));

    process.exit(0);
  })();
} finally {
  // Restore plugins.json state (remove what we wrote, or restore original)
  if (backup !== null) fs.writeFileSync(PLUGINS_JSON, backup);
  else fs.rmSync(PLUGINS_JSON, { force: true });
}
