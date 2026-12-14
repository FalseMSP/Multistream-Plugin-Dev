// Smoke: build the dashboard page HTML and verify issue #38 additions.
'use strict';
const { buildDashboardPage } = require('/home/z/my-project/work/Multistream-Plugin-Dev/src/dashboard/views/dashboard-page');
const html = buildDashboardPage();
console.log('HTML_LEN=' + html.length);
console.log('HAS_CATALOG=' + html.includes('cmd-catalog'));
console.log('HAS_BROWSE=' + html.includes('cmd-browse'));
console.log('HAS_HINT=' + html.includes('cmd-hint'));
console.log('HAS_DID_YOU_MEAN=' + html.includes('did you mean'));
console.log('CHAT_CMDS_JSON=' + /const CHAT_COMMANDS = \[[{]/.test(html));
console.log('PLUGIN_MAP_WIDGET=' + html.includes('Plugin Map'));
process.exit(0);
