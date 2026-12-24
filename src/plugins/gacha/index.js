'use strict';

const log = require('../../logger');
const { normaliseRedeemTitle } = require('../../queue'); // shared [YT]-strip helper (review W3)
const commandsList = require('../commands-list');
const { registerSection, updateSection, addRoute, registerOverlayPage } = require('../../overlay-server');
const { createGachaMachine } = require('../gacha-shared/pull-machine');
const fs   = require('fs');
const path = require('path');

const GACHA_HTML = path.resolve(__dirname, 'overlay.html');

// Single source of truth for the pull price (review W3: the help text said
// 1000 points while the pinned Twitch reward actually costs 5000, and the
// commands registry carried a third figure). Help text derives from here.
const PULL_COST = 5000; // matches the pinned Twitch channel-point reward

// queue is injected via init(context) — see init() below.
// We keep a module-level reference so setTimeout callbacks (which fire
// long after init has run) can call pushRedeem to synthesise redeems.
let _queue = null;

// ─── Loot Table ─────────────────────────────────────────────────────────────
// Each entry: { id, label, rarity, icon (folder name under gachaicons/) }
// odds: standard pull weight  premiumOdds: premium pull weight

const LOOT_TABLE = [
  // Common
  // redeem: exact Twitch reward title to fire when this item is revealed.
  // null = no automatic redeem (handled manually, or not applicable).
  { id: 'play-gd-level',    label: 'Play your GD Level',            rarity: 'common',    icon: 'play-gd-level',    odds: 10.00, premiumOdds: 2.00, redeem: 'Play your GD Level'    },
  { id: 'read-your-name',   label: 'Read your name',                rarity: 'common',    icon: 'read-your-name',   odds: 10.00, premiumOdds: 0.00, redeem: 'Read your name'        },
  { id: 'vine-boom',        label: 'Vine Boom',                     rarity: 'common',    icon: 'vine-boom',        odds: 10.00, premiumOdds: 4.00, redeem: 'Vine Boom'             },
  { id: 'metal-pipe',       label: 'Metal Pipe',                    rarity: 'common',    icon: 'metal-pipe',       odds: 10.00, premiumOdds: 4.00, redeem: 'Metal Pipe'            },
  // Uncommon
  { id: 'fah',              label: 'Fahhhhh',                       rarity: 'uncommon',  icon: 'fah',              odds:  5.00, premiumOdds: 5.00, redeem: 'Fah'                   },
  { id: 'screaming-chicken',label: 'Screaming Chicken',             rarity: 'uncommon',  icon: 'screaming-chicken',odds:  5.00, premiumOdds: 5.00, redeem: 'Chicken Scream'        },
  { id: 'vip',              label: 'VIP',                           rarity: 'uncommon',  icon: 'vip',              odds:  5.00, premiumOdds: 9.00, redeem: 'Vip'                   },
  { id: 'pull-fragment',    label: 'Pull Fragment',                 rarity: 'uncommon',  icon: 'pull-fragment',    odds:  5.00, premiumOdds: 2.00, redeem: 'Pull Fragment', needsOwner: true },
  { id: '1000-points',      label: '1000 Channel Points',           rarity: 'uncommon',  icon: '1000-points',      odds:  5.00, premiumOdds: 0.00, redeem: '1000 Channel Points'   },
  // Rare
  { id: 'premium-roll',     label: '1x Premium Roll',               rarity: 'rare',      icon: 'premium-roll',     odds:  3.00, premiumOdds: 0.00, redeem: '1x Premium Roll'       },
  { id: '50pt-discount',    label: '50 Point Discount',             rarity: 'rare',      icon: '50pt-discount',    odds:  3.00, premiumOdds: 9.00, redeem: '50 Point Discount'     },
  // Epic
  { id: 'say-phrase',       label: 'Say a Phrase',                  rarity: 'epic',      icon: 'say-phrase',       odds:  3.00, premiumOdds: 9.00, redeem: 'Say a Phrase'          },
  { id: 'turn-model-180',   label: 'Turn Model 180°',               rarity: 'epic',      icon: 'turn-model-180',   odds:  2.00, premiumOdds: 9.00, redeem: 'Turn Model 180'        },
  { id: '1v1',              label: '1v1',                           rarity: 'epic',      icon: '1v1',              odds:  2.00, premiumOdds: 9.00, redeem: '1v1'                   },
  // Legendary
  { id: 'custom-sfx',       label: 'Add Custom SFX',                rarity: 'legendary',      icon: 'custom-sfx',       odds:  1.00, premiumOdds: 3.00, redeem: 'Add Custom SFX'        },
  { id: 'free-art',         label: 'Free Art',                      rarity: 'legendary', icon: 'free-art',         odds:  1.00, premiumOdds: 5.00, redeem: 'Free Art'              },
  { id: 'free-art-3d',      label: 'Free Art (3D)',                 rarity: 'legendary', icon: 'free-art-3d',      odds:  1.00, premiumOdds: 5.00, redeem: 'Free Art (3D)'         },
  { id: 'mod',              label: 'Mod',                           rarity: 'legendary', icon: 'mod',              odds:  1.00, premiumOdds: 5.00, redeem: 'Mod'                   },
  // Mythic
  { id: 'choose-game',      label: 'Choose Game to Stream Tomorrow',rarity: 'mythic', icon: 'choose-game',      odds:     0.10, premiumOdds: 1.00, redeem: 'Choose Game to Stream Tomorrow' },
  { id: 'custom-mc-mod',    label: 'Custom Minecraft Mod',          rarity: 'mythic',    icon: 'custom-mc-mod',    odds:  0.10, premiumOdds: 1.00, redeem: 'Custom Minecraft Mod'  },
  { id: 'shower-stream',    label: 'Shower Stream',                 rarity: 'mythic',    icon: 'shower-stream',    odds:  0.00001, premiumOdds: 0.0001, redeem: 'Shower Stream'         },
  // One of One
  { id: 'one-of-one',       label: 'Literally Nothing (Rare)',      rarity: 'oneofone',  icon: 'one-of-one',       odds:  0.1, premiumOdds: 0.1, redeem: 'Literally Nothing (Rare)'},
  // Dud (virtual — handled separately)
  { id: 'dud',              label: 'Dud',                           rarity: 'dud',       icon: null,               odds: 15.88, premiumOdds: 1.99, redeem: 'Dud'                   },
];

const DUD_COUNT = 2; // dud1.mp4, dud2.mp4

// Maximum number of cells in a single grid reveal. If a trigger asks for
// more than this (e.g. 500 bits = 5 pulls, fine — but 5000 bits = 50 pulls,
// too many for one grid), we split into multiple batches of MAX_GRID_SIZE
// each (last batch may be smaller) and queue them one after another via
// _pullQueue. Each batch plays out as its own ~14s grid reveal animation.
//
// 25 → 5×5 grid, fills the 1920×1080 stage nicely without cells getting
// too small to read.
const MAX_GRID_SIZE = 25;

// ─── Pull logic ──────────────────────────────────────────────────────────────

function roll(isPremium) {
  const weightKey = isPremium ? 'premiumOdds' : 'odds';
  const pool = LOOT_TABLE.filter(e => e[weightKey] > 0);
  const total = pool.reduce((s, e) => s + e[weightKey], 0);
  let r = Math.random() * total;
  for (const entry of pool) {
    r -= entry[weightKey];
    if (r <= 0) return entry;
  }
  return pool[pool.length - 1];
}

// ─── Overlay registration ─────────────────────────────────────────────────────

registerSection('gacha', {
  title: 'Gacha',
  order: 5,
  icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
    <circle cx="12" cy="12" r="10"/>
    <path d="M12 8v8M8 12h8"/>
  </svg>`,

  render: (function render(data, el, esc) {
    if (!data || !data.state || data.state === 'idle') {
      el.innerHTML = '';
      return;
    }
    if (data.state === 'pulling') {
      el.innerHTML = '<div style="color:var(--accent,#fff)">🎰 Pull in progress…</div>';
    } else if (data.state === 'grid') {
      el.innerHTML = '<div style="color:var(--accent,#fff)">🎰 Grid reveal: ' + esc(String((data.items || []).length)) + ' pulls for ' + esc(data.user || '') + '</div>';
    } else if (data.state === 'result') {
      const r = data.result;
      el.innerHTML =
        '<div style="display:flex;flex-direction:column;gap:4px">' +
          '<span style="font-size:0.75em;opacity:0.6;text-transform:uppercase">' + esc(r.rarity) + '</span>' +
          '<span style="font-weight:600">' + esc(r.label) + '</span>' +
          '<span style="font-size:0.75em;opacity:0.5">for ' + esc(r.user) + '</span>' +
        '</div>';
    }
  }).toString(),
});

// Issue #42 — declare the page for the dashboard's Overlays tab (top level,
// so it registers even before init() runs — same as registerSection above).
registerOverlayPage('/gacha', {
  title:       'Gacha Pulls',
  description: 'Animated gacha pull reveal — rolls on bits/sub/super-chat and channel-point redeems.',
  width:       1920,
  height:      1080,
  order:       40,
  sectionId:   'gacha',
  source:      'gacha',
});

// ─── State helpers ────────────────────────────────────────────────────────────

// The pull choreography runs on the shared, explicitly-modeled state machine
// (../gacha-shared/pull-machine.js): idle → pulling → result → idle with the
// legacy timings (reveal 8 s, idle 14 s, 1.5 s breath between queued pulls).
// This variant keeps its OWN animation identity: section id 'gacha',
// per-rarity videos, dud1/dud2, and the 25-cell grid mode.
let _machine = null; // built in init(); module-level for trigger access

// Monotonic id for results so the dashboard widget has stable keys.
// Seeded from Date.now() (review W2): the gacha-results widget keys rows on
// these ids and the persisted results array keeps old entries, so a counter
// restarting at 0 could collide with pre-restart ids in the
// unfulfilled-rewards view.
let _resultId = Date.now();

function pushState(state, extra = {}) {
  updateSection('gacha', { state, ...extra });
}

function _buildMachine() {
  return createGachaMachine({
    sectionId: 'gacha',
    lootTable: LOOT_TABLE,
    clock: require('../../fsm').REAL_CLOCK,
    // GACHA_FAST_TIMINGS=1 compresses the choreography ~10x for the
    // plugin-integration tests (they drive the REAL clock end-to-end;
    // legacy 8s/14s waits made them slow and flaky on timer slippage).
    // Unset (production) keeps the exact legacy cadence.
    // Live knob (fullscreen Plugin Map): compressed choreography toggle.
    // Read at machine construction; toggling applies to pulls after it.
    timings: _fastTimings
      ? { revealMs: 800, idleMs: 1400, betweenMs: 150 }
      : undefined,

    // ── VARIANT ANIMATION POLICY (this is what keeps gacha ≠ budgetgacha) ──
    // Per-rarity video; duds pick dud1/dud2 at random.
    videoFor: (item, rng) => {
      if (item.rarity === 'dud') {
        const dudNum = Math.floor(rng() * DUD_COUNT) + 1; // 1 or 2
        return `/gachavids/dud${dudNum}.mp4`;
      }
      return `/gachavids/${item.rarity}.mp4`;
    },
    dudCount: DUD_COUNT,
    grid: { enabled: true, maxGridSize: MAX_GRID_SIZE },

    // SSE frames go to the 'gacha' section — the overlay at /gacha filters
    // on exactly this id (unchanged from legacy).
    emit: (frame) => {
      const { state, ...rest } = frame;
      pushState(state, rest);
    },

    // Synthetic redeems go through the queue exactly as before.
    dispatchRedeem: (redeem) => {
      if (_queue) _queue.pushRedeem(redeem);
      else log.warn('[gacha] queue not available — synthetic redeem not dispatched');
    },

    // Pull results feed the gacha-results widget via the same listener API.
    results: {
      emit: _emitResult,
      nextId: () => ++_resultId,
    },

    onLog: (m) => log.info(m),
  });
}

// ─── Result listener registry ──────────────────────────────────────────────────
// Plugins can register a callback via gacha.onResult(cb) to be notified
// every time a pull completes (single OR grid). Each callback is called
// with one result object: { id, user, label, rarity, isDud, timestamp }.
// Used by the gacha-results dashboard widget to populate its list.
const _resultListeners = [];
function onResult(cb) {
  if (typeof cb === 'function') _resultListeners.push(cb);
}
function _emitResult(result) {
  for (const cb of _resultListeners) {
    try { cb(result); } catch (e) { log.error('[gacha] onResult listener threw:', e.message); }
  }
}

// ─── Gifted-sub batcher ────────────────────────────────────────────────────────
// Twitch sends each gifted-sub recipient as a separate `channel.subscribe`
// event with `is_gift: true`. Without batching, a 25-sub gift would
// queue 25 sequential 14s pulls = ~6 minutes. Instead, we collect all
// gifted subs that arrive within GIFT_BATCH_MS of the first one into a
// single batch, then triggerGridPull with the collected usernames so the
// overlay shows one grid reveal (auto-split into MAX_GRID_SIZE chunks
// if the batch is bigger than 25) instead of N sequential single pulls.
const GIFT_BATCH_MS = 2000;
let _giftBatch = { timer: null, users: [] };

function _flushGiftBatch() {
  _giftBatch.timer = null;
  const users = _giftBatch.users;
  _giftBatch.users = [];
  if (users.length === 0) return;
  log.info(`[gacha] Flushing gifted-sub batch of ${users.length} recipient(s): ${users.join(', ')}`);
  triggerGridPull({ users, isPremium: true });
}

function _queueGiftedSub(user) {
  _giftBatch.users.push(user);
  if (!_giftBatch.timer) {
    _giftBatch.timer = setTimeout(_flushGiftBatch, GIFT_BATCH_MS);
  }
}

// ─── Pull engine: shared state machine ───────────────────────────────────────
// The legacy _executePull/_executeGridPull/_startNextQueued code was replaced
// by ../gacha-shared/pull-machine.js — the identical choreography (timings,
// frame shapes, queueing, batching) expressed as an explicit FSM, asserted
// against the legacy contract by test/gacha-machine.test.js. The variant
// differences (section id, per-rarity videos, duds, grid mode) are passed
// in via the machine config above, so gacha and budgetgacha remain fully
// separate products with different URLs and animations while sharing the
// engine that was always secretly identical.

function triggerPull({ user, isPremium = false, anonymous = false }) {
  if (!_machine) {
    log.warn('[gacha] triggerPull before init — pull ignored');
    return;
  }
  // anonymous passthrough (see pull-machine.js): every current trigger here
  // has a real user, but the machine honours the flag uniformly (issue #23).
  _machine.triggerPull({ user, isPremium, anonymous });
}

function triggerGridPull({ user, count = 1, isPremium = false, users }) {
  if (!_machine) {
    log.warn('[gacha] triggerGridPull before init — pull ignored');
    return;
  }
  _machine.triggerGridPull({ user, count, isPremium, users });
}

// ─── Redeem / bits / sub titles ───────────────────────────────────────────────

// Channel Point reward title(s) that trigger a standard pull.
// Case-insensitive. Add alternates if you name it differently on YT.
//
// "first" → the FIRST reward (one redeem per stream, see
// src/plugins/create-reward/rewards.json). Twitch enforces the
// once-per-stream limit at the reward level (max_per_stream=1), so by
// the time the redeem reaches us it is genuinely the first and only
// redeem of the stream. We still fire a STANDARD pull — same odds as
// any other channel-point pull — so the viewer gets a real chance at
// the loot table.
const STANDARD_REDEEM_TITLES = ['gacha pull', 'gacha', 'first'];

// Channel Point reward title(s) that trigger a premium pull.
const PREMIUM_REDEEM_TITLES  = ['gacha premium pull', 'gacha premium'];

// (BITS_PER_PULL removed — plain bits cheers no longer trigger gacha pulls.
//  Use custom Power-ups like "Gacha Pull" or "Gacha Pull (x16)" instead.)

// YouTube Super Chat threshold for one premium pull (issue #40): NOT
// hardcoded — it mirrors the real Twitch "Gacha Pull" Power-up price.
// gacha-powerup-pull records every redemption's bits cost into
// gacha-shared/powerup-price (per-pull for counted variants) and
// thresholdUsd() converts it at the streamer's $0.01/bit payout rate.
// Until Twitch reports a price the documented 160-bit default applies →
// $1.60. Repricing the Power-up reprices the threshold on the next
// redemption. Super chats (and Super Stickers — Google: "a type of Super
// Chat message that displays an image") at or above the threshold trigger
// the same premium pull the Power-up would.
const { thresholdUsd: superchatThreshold } = require('../gacha-shared/powerup-price');

// GACHA_FAST_TIMINGS knob (fullscreen Plugin Map): mutable mirror of the
// env var — the machine reads it at construction, applyPersistedConfig()
// runs before init so a persisted 'true' is honoured at boot.
const config = require('../plugin-config');
let _fastTimings = process.env.GACHA_FAST_TIMINGS === '1';
config.register('gacha', 'fastTimings', {
  label: 'Fast animation timings (test mode)', type: 'boolean', env: 'GACHA_FAST_TIMINGS',
  get: () => _fastTimings, set: v => { _fastTimings = v; },
  describe: () => _fastTimings ? '~10x compressed choreography' : 'legacy cadence',
});

// ─── Chat / redeem integration ────────────────────────────────────────────────

let _chatReply = { twitch: null, youtube: null };

function onChatReady(chatReply) {
  _chatReply = chatReply;
  commandsList.registerCommand('!gacha', `Spend ${PULL_COST} channel points to pull from the gacha!`);
  log.info('[gacha] ready.');
}

function _normaliseTitle(raw) {
  // queue.normaliseRedeemTitle centralises the [YT] suffix strip that used to
  // be re-implemented here and in five other plugins (review W3).
  return normaliseRedeemTitle(raw);
}

function init(context) {
  const q = context.queue;
  _queue = q; // captured for the machine's dispatchRedeem callback

  // Build the pull machine now (it needs the queue for synthetic redeems
  // and the result listener registry). Triggers before init are refused
  // with a warning — same behaviour the legacy code had.
  if (!_machine) _machine = _buildMachine();

  // ── Channel Point redeems ────────────────────────────────────────────────
  if (typeof q?.onRedeem === 'function') {
    q.onRedeem(redeem => {
      // Power-up-sourced redeems (bits Power-ups, incl. custom ones like a
      // "Gacha Pull" power-up) are handled exclusively by the
      // gacha-powerup-pull plugin so they always give a premium pull —
      // don't also match them here as a channel-points standard pull.
      if (redeem.source === 'power_up') return;

      const raw = redeem.title ?? redeem.reward?.title;
      if (!raw) {
        log.warn('[gacha] Redeem missing title — skipping. Keys:', Object.keys(redeem).join(', '));
        return;
      }
      const title = _normaliseTitle(raw);
      const user  = redeem.user ?? redeem.username ?? 'someone';

      if (STANDARD_REDEEM_TITLES.includes(title)) {
        log.info(`[gacha] Standard pull via redeem for ${user}`);
        triggerPull({ user, isPremium: false });
      } else if (PREMIUM_REDEEM_TITLES.includes(title)) {
        log.info(`[gacha] Premium pull via redeem for ${user}`);
        triggerPull({ user, isPremium: true });
      }
    }, 'gacha');
  } else {
    log.warn('[gacha] context.queue.onRedeem not available — redeem triggers disabled');
  }

  // ── Subs via onDonation ──────────────────────────────────────────────────────────────
  // queue.js routes subs, resubs, and subgifts through onDonation.
  //
  // NOTE: Plain bits cheers NO LONGER trigger gacha pulls. Previously
  // 100 bits = 1 pull, 200+ bits = grid reveal. That's been removed —
  // bits are just bits now. Pulls come from:
  //   • Custom Power-ups ("Gacha Pull", "Gacha Pull (x16)", etc.)
  //     → gacha-powerup-pull plugin → premium-roll
  //   • Sub / resub           → 1 premium pull for the subscriber
  //   • Subgift               → 1 premium pull for the GIFTER (each
  //                           recipient gets their own pull via the
  //                           subsequent `channel.subscribe` event)
  //
  // type: 'sub' | 'resub'      → 1 premium pull for the subscriber
  // type: 'subgift'            → 1 premium pull for the GIFTER (regardless
  //                              of how many subs they gifted). Each
  //                              recipient gets their own pull via the
  //                              subsequent `channel.subscribe` event above
  //                              — so an N-sub gift = 1 gifter pull + N
  //                              recipient pulls = N+1 total.
  if (typeof q?.onDonation === 'function') {
    q.onDonation(event => {
      const type = event.type;

      if (type === 'sub' || type === 'resub') {
        const user = event.username ?? 'someone';
        // Gifted subs go through the batcher so a multi-sub gift reveals
        // all recipient pulls in one (or a few) grid(s) instead of N
        // sequential ~14s single pulls. Non-gifted subs and resubs
        // trigger immediately — there's only ever one of them per event.
        if (type === 'sub' && event.gifted === true) {
          log.info(`[gacha] Gifted sub from ${user} → queued for batched grid reveal`);
          _queueGiftedSub(user);
        } else {
          log.info(`[gacha] ${type} from ${user} → 1 premium pull`);
          triggerPull({ user, isPremium: true });
        }

      } else if (type === 'subgift') {
        // One pull for the gifter, regardless of how many subs they gifted.
        // Each recipient will get their OWN pull when their `channel.subscribe`
        // event fires (Twitch sends those separately, with `is_gift: true`),
        // and the `sub` branch above already triggers 1 pull per subscriber.
        //
        // So for a 1-sub gift: 1 pull (gifter, here) + 1 pull (recipient,
        // via the subsequent sub event) = 2 pulls total, correctly
        // attributed to each user.
        // For an N-sub gift: 1 pull (gifter, here) + N pulls (recipients,
        // via N subsequent sub events) = N+1 pulls total.
        const user  = event.username ?? 'someone'; // gifter
        const count = event.quantity ?? 1;
        log.info(
          `[gacha] ${user} gifted ${count} sub(s) → 1 premium pull for gifter ` +
          `(recipients get their own pulls via subsequent sub events)`
        );
        triggerPull({ user, isPremium: true });
      }
    }, 'gacha');
  } else {
    log.warn('[gacha] context.queue.onDonation not available — bits/sub triggers disabled');
  }

  // ── Gacha overlay route ──────────────────────────────────────────────────
  addRoute('/gacha', (req, res) => {
    try {
      const html = fs.readFileSync(GACHA_HTML, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch (e) {
      log.error('[gacha] Could not read overlay.html:', e.message);
      res.writeHead(500); res.end('Gacha overlay not found');
    }
  });


  log.info('[gacha] Plugin loaded. Standard redeems:', STANDARD_REDEEM_TITLES.join(', '));
  log.info('[gacha] Premium redeems:', PREMIUM_REDEEM_TITLES.join(', '));
  log.info('[gacha] Subs/resubs → 1 premium pull | Subgifts → 1 gifter pull + N recipient pulls');
}

async function processMessage(msg) {
  // ── YouTube Super Chat ≥ Power-up price → 1 premium pull (issue #40) ──────
  // YouTube's paid events flow through the chat pipeline as
  // type:'superchat'/'supersticker'/'gift' with a parsed { amount, currency }.
  // The threshold comes from gacha-shared/powerup-price: whatever the
  // Twitch "Gacha Pull" Power-up really costs (per-pull bits observed from
  // live redemptions × the $0.01/bit streamer payout; 160 bits → $1.60
  // until Twitch reports otherwise). A super chat at or above that pays
  // at least as much as the Power-up, so it earns the same premium pull.
  // Gifts (issue #63) arrive with Jewels already converted to USD by
  // youtube.js (2 Jewels = 1 Ruby = $0.01) — same threshold comparison.
  // Non-USD currencies compare on the amount as-is (one currency unit is
  // treated as one dollar — the bot's own XP math already makes that
  // simplification for super chats; EUR/GBP super chats sit within cents
  // of USD at these amounts).
  if (msg?.type === 'superchat' || msg?.type === 'supersticker' || msg?.type === 'gift') {
    const value = parseFloat(String(msg.amount ?? '').replace(/[^0-9.]/g, ''));
    // Evaluated per-event so a re-observed Power-up price takes effect
    // immediately, no restart.
    const threshold = superchatThreshold();
    if (Number.isFinite(value) && value >= threshold) {
      const user = msg.username ?? 'someone';
      log.info(`[gacha] ${msg.type} of ${msg.amount} ${msg.currency ?? ''} from ${user} `
             + `≥ $${threshold} (Twitch Gacha Pull Power-up price) → 1 premium pull`);
      triggerPull({ user, isPremium: true });
    } else if (Number.isFinite(value)) {
      log.info(`[gacha] ${msg.type} of ${msg.amount} ${msg.currency ?? ''} from `
             + `${msg.username ?? 'someone'} below the $${threshold} threshold — no pull`);
    }
    // Paid events are announcements, not chat — pass through untouched.
    return { message: msg };
  }

  // Manual mod trigger is intentionally disabled — but replying nothing
  // left mods typing !gacha with zero feedback (review W2). Answer with a
  // short explanation instead of silence.
  const manual = msg.text && msg.text.match(/^!gacha(\s|$)/i);
  if (manual) {
    if (_chatReply && _chatReply[msg.platform]) {
      _chatReply[msg.platform](
        'Manual !gacha pulls are disabled — use the channel-point redeem.',
        msg.username
      ).catch(() => {});
    }
    return { message: null };
  }
  return { message: msg };
}

module.exports = {
  id: 'gacha',
  init,
  onChatReady,
  processMessage,
  triggerPull,
  triggerGridPull,
  MAX_GRID_SIZE, // exported so premium-roll can compute batch counts
  onResult,     // exported so gacha-results widget can subscribe to pulls
  LOOT_TABLE,   // exported so regression tests can assert owner-award flags (issue #23)
  _machine: () => _machine, // test hook: the active pull machine (null before init)
};