// Smoke test: the discord plugin loads + attaches inside the standard
// plugin pipeline (issue #36 rework). Exits when done.
'use strict';
process.env.DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || '';
require('/home/z/my-project/work/Multistream-Plugin-Dev/src/plugins/discord/hook').ensureDiscordShim();
const plugins = require('/home/z/my-project/work/Multistream-Plugin-Dev/src/plugins/index');
const d = require('/home/z/my-project/work/Multistream-Plugin-Dev/src/discord');

plugins.loadPlugins();
console.log('PIPELINE_HAS_DISCORD=' + (require('/home/z/my-project/work/Multistream-Plugin-Dev/src/plugins/discord').id === 'discord'));

d.startDiscordBot().then(api => {
  plugins.initPlugins({ discord: api, queue: require('/home/z/my-project/work/Multistream-Plugin-Dev/src/queue') });
  console.log('EXT_STATUS=' + d.extensionStatus());
  console.log('PLUGIN_CMDS=' + plugins.getPluginCommandsMeta().length);
  process.exit(0);
});
