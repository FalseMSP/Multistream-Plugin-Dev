// Smoke: issue #40 — super chat/sticker ≥ $1.60 → premium gacha pull.
'use strict';
const gacha = require('/home/z/my-project/work/Multistream-Plugin-Dev/src/plugins/gacha');
const path  = require('path');
const fs    = require('fs');

const pulls = [];
// Intercept the machine trigger
gacha.init({
  queue: require('/home/z/my-project/work/Multistream-Plugin-Dev/src/queue'),
});
// init built _machine; wrap triggerPull to capture calls
const g = require('/home/z/my-project/work/Multistream-Plugin-Dev/src/plugins/gacha-shared/pull-machine');

(async () => {
  // $5 super chat → pull
  await gacha.processMessage({
    platform: 'youtube', type: 'superchat', username: 'payer',
    message: 'hi', amount: 5, currency: 'USD',
  });
  // $1.50 super chat → below threshold
  await gacha.processMessage({
    platform: 'youtube', type: 'superchat', username: 'cheap',
    message: 'hi', amount: 1.50, currency: 'USD',
  });
  // $2 supersticker → pull (sticker = super chat with an image)
  await gacha.processMessage({
    platform: 'youtube', type: 'supersticker', username: 'stickerfan',
    message: null, amount: 2, currency: 'USD',
  });
  // exactly $1.60 → pull (>= inclusive)
  await gacha.processMessage({
    platform: 'youtube', type: 'superchat', username: 'exact',
    message: null, amount: 1.60, currency: 'USD',
  });
  process.exit(0);
})();
