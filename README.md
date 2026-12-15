# chat-mirror

Mirrors Twitch + YouTube Live chat to Discord with rich embeds, channel point redeem tracking, and Discord slash commands for moderation.

## Features

| Feature | Detail |
|---|---|
| Twitch chat | Purple embed → `#chat-feed` |
| YouTube chat | Red embed → `#chat-feed` |
| Twitch redeems | Gold embed → `#redeem-feed` **and** `#chat-feed` |
| `/ban <user> [reason] [platform]` | Bans on Twitch and/or YouTube |
| `/vip <user> [platform]` | Grants VIP (Twitch) / Moderator (YouTube) |
| `/unvip <user> [platform]` | Removes VIP/Mod |
| YouTube ingest | WebSub primary, masterchat polling fallback |
| Plugin Support | Look at src/plugins for how to make stuff |

Current inbuilt plugins:
- Minecraft Link -> hides a regex and moves it to #plugin-chat
- GD Level Requests -> exactly what it sounds like
- Stream Stats -> live Twitch viewcount widget (graph over time, freezes when the stream ends, CSV export); exposes the active game + viewer state to every plugin via `context.streamInfo`

---

## Setup

### 1. Install dependencies

```bash
npm install
```

Requires Node.js 18+. discord.js is an **optional** dependency (issue #36):
the bot runs fine without it — overlays, dashboard, chat pipelines and
dashboard-dispatched moderation all work; only Discord embeds and slash
commands need it. If `npm install` skipped it (e.g. platform mismatch) and
you want Discord mirroring, `npm install discord.js` and restart.

### 2. Configure environment

```bash
cp .env.example .env
```

Fill in `.env` — see the comments in `.env.example` for each value.

### 3. Create a Discord bot

1. Go to https://discord.com/developers/applications → **New Application**
2. **Bot** tab → **Reset Token** → copy token into `DISCORD_BOT_TOKEN`
3. Copy the **Application ID** into `DISCORD_CLIENT_ID`
4. **OAuth2 → URL Generator**: scopes = `bot` + `applications.commands`, permissions = `Send Messages`
5. Visit the generated URL to invite the bot to your server
6. Right-click your Discord server → **Copy Server ID** → `DISCORD_GUILD_ID`

### 4. Create Discord webhooks

For each channel (`#chat-feed` and `#redeem-feed`):

1. Channel Settings → Integrations → Webhooks → **New Webhook**
2. Copy URL into `DISCORD_CHAT_WEBHOOK_URL` / `DISCORD_REDEEM_WEBHOOK_URL`

### 5. Twitch credentials

- Bot OAuth token: https://twitchapps.com/tmi/ (log in as the bot account)
- App credentials: https://dev.twitch.tv/console/apps → **Register Your Application**
- The bot account must be a **moderator** in the channel to execute `/ban` and `/vip`

### 6. YouTube credentials

- API key: https://console.cloud.google.com/ → **APIs & Services → Credentials → Create Credentials → API Key**
- Enable the **YouTube Data API v3** in your project

### 7. WebSub (optional but recommended)

Set `WEBSUB_PUBLIC_URL` to your server's public HTTPS URL (e.g. `https://yourdomain.com`). The bot will receive push notifications when your channel goes live instead of polling.

If you don't have a public URL, leave it blank — the bot will fall back to polling every `YT_POLL_INTERVAL` seconds.

### 8. Run

```bash
npm start
```

Or with auto-restart on file changes (Node 18+):

```bash
npm run dev
```

---

## YouTube moderation limitation

YouTube's moderation API (ban user, add moderator) requires **OAuth 2.0** with the channel owner's credentials — an API key alone is not enough. The current implementation will return a clear error message when you try `/ban` or `/vip` on YouTube.

To enable YouTube mod actions, you would need to:

1. Set up OAuth 2.0 in your Google Cloud project
2. Add `https://www.googleapis.com/auth/youtube.force-ssl` scope
3. Implement the token refresh flow and store the refresh token

This is a planned improvement. Twitch mod actions work fully out of the box.

---

## Architecture

```
Twitch IRC (tmi.js)
  └─ chat messages ──────────────────┐
  └─ channel point redeems ──────────┤
                                     │
YouTube (masterchat)                 ▼
  └─ WebSub trigger ──► queue ──► Discord webhooks   (optional — plugin)
  └─ polling fallback ─┘        • chat-feed   (purple/red/gold embeds)
                                 • redeem-feed (gold embeds)

Discord bot (discord.js — OPTIONAL, see "Discord as a plugin" below)
  └─ /ban /vip /unvip ──► Twitch Helix API
                      └──► YouTube Data API (OAuth required)

src/plugins/                                   Overlays (port 2999)
  └─ discord: all Discord handling             • /sub-wheel — scrolling wheel
     (bot client, webhooks, slash                of every current sub/member
      commands) — activates only when              (t2 red, t3 rainbow)
      discord.js is installed                     • /onscreen-text, /yt_chat, …
```

### Discord as a plugin (issue #36)

All Discord handling lives in `src/plugins/discord/` — a standard plugin,
exactly like the rest of the architecture. The core has **zero** dependency
on discord.js: `src/discord.js` is a dependency-free façade, and the discord
plugin attaches its api (webhooks, bot client, slash-command registration) to
that façade during the normal `initPlugins()` boot pass — but only when
discord.js is installed. Without it the bot runs everything else: overlays,
dashboard, chat pipelines, and even dashboard-dispatched moderation
(`/ban` etc. act on Twitch/YouTube directly, no Discord involved). Plugins
that build slash commands at load time keep working too:
`src/plugins/discord/hook.js` redirects `require('discord.js')` to a
builder-accurate shim (`shim.js`) when the real package is missing —
verified byte-identical `toJSON()` across every plugin command. Install
discord.js and restart to bring embeds and slash commands back.

### Fullscreen plugin map, toggles + live config knobs (issue #39)

The dashboard header has a **Plugin Map** button (a toggle — click to open,
click again to close) that pulls up a fullscreen D3-force graph of every
plugin (a header button, not a widget — open it, mess around, close it).
The graph is built from real wiring (queue listeners, message-pipeline
order, the points bridge, slash-command ownership) and it shows both *how
many things* relate and *which way the data flows*:

- node size scales with a plugin's relationship count; parallel
  relationships bundle into one edge whose width and ×N label count the
  ways, and hovering lists the breakdown;
- **node fill color tells you which plugins are tunable**: plugins that
  registered config knobs are **red**, plugins without any tunable config
  are **orange** (core nodes stay hollow, disabled ones stay outlined) —
  the legend documents all four;
- edges are **colored by data-flow category** — chat pipeline (blue),
  redeem/donation events (orange), the points bridge (green), slash-command
  ownership (purple), the Discord mirror (pink) — with a legend, and small
  **particles ride each edge in the direction the data moves**, so the
  map reads as a flow diagram rather than a wiring list;
- zooming is cursor-anchored and smooth (d3.zoom — the point under your
  mouse stays under your mouse); drag nodes to rearrange, drag the
  background to pan, wheel to zoom, **Reset view** returns to the default;
- clicking empty canvas deselects the highlighted node; typing in the
  filter box dims non-matches without re-running the layout.

The header stays visible and clickable above the map (the button toggles
it, and Escape closes it), and if the D3 CDN is unreachable the map falls
back to a radial layout, so it always works.

Clicking a node opens its details panel with:
- the plugin's relationship list and slash commands;
- an enable/disable toggle — persisted to `src/plugins/plugins.json`,
  effective immediately (bypassed by the pipeline, command dispatch and
  the metadata catalogs; re-enabling replays init);
- **config knobs**: the plugin's inner variables (SFX volume/cooldown,
  go-live ping cooldown/message, minecraft-link enabled, onscreen-text
  rotation, regex-command cooldown, the filtered YouTube bot, gd-queue
  active games, gacha fast timings, like-pulls, the SFX batch window, poll
  result webhook). Editing one applies it live and persists to
  `src/plugins/plugin-config.json`, which is re-applied at boot — the env
  vars remain the first-boot defaults. Fresh graph data streams to every
  open dashboard over SSE whenever a plugin toggles or a knob saves.

### Command discovery (issue #38)

Nothing requires memorizing commands anymore. The dashboard's `/ Commands`
panel has a **Browse** button opening a catalog of every slash command
(grouped by plugin, with usage like `/ban <user> [reason] [platform]`)
**and every `!` chat command** with its response text. The inline hint
under the input shows live usage for the selected command and offers
"did you mean …?" suggestions for near-misses; pressing `/` anywhere
focuses the panel.

### Super chats pull gacha (issue #40)

A YouTube Super Chat (or Super Sticker) at or above the Twitch **"Gacha
Pull" Power-up price** triggers one premium gacha pull — below it, no pull.
The threshold is not hardcoded: every real Power-up redemption reports its
bits cost through Twitch EventSub, the bot remembers the per-pull price
(counted variants like "Gacha Pull (x16)" divide down), and the super-chat
threshold is that price at the $0.01/bit streamer payout. Reprice the
Power-up and the next redemption moves the threshold — no restart needed
(the price also persists across restarts). Until Twitch reports a price the
documented 160-bit default applies, i.e. **$1.60**.

### Live viewers, split by platform (issue #41)

The Live Viewers widget now tracks **Twitch and YouTube independently**
instead of only the combined number: the header shows one row per platform
(purple = Twitch, red = YouTube) with the combined total beside it, the
chart draws all three series (two platform lines over the combined area
fill), the hover tooltip carries the per-sample split, and TW/YT peak
chips join the summary row. Session samples grew from `[t, viewers, game]`
to `[t, viewers, game, twitchViewers, ytViewers]` — old session files keep
loading and simply render the combined view until new samples exist. CSV
exports (current session + all sessions) carry the two new
`twitch_viewers` / `yt_viewers` columns, empty for pre-#41 rows.

### Overlays tab (issue #42)

The dashboard header has an **Overlays** button (next to Plugin Map) that
opens a fullscreen tab listing every registered OBS browser-source page —
what the overlay is, a **live scaled-down preview** of the actual page, and
its route. Clicking any card opens a menu with the **recommended OBS
canvas size (width × height)**, a prefilled **link with one-click copy**,
and an open-in-tab button. Plugins declare their pages with
`overlay.registerOverlayPage(route, { title, description, width, height,
… })`; all 14 shipped pages are declared (sub wheel, onscreen text, sub
counter, both gachas, GD queue + now-playing, event feed, stopwatch,
timer, TNT, and the three chat mirrors).

### Command autofill from live chat (issue #43)

Slash-command options that name a user (`user`, `username`, `target`,
`viewer`, … — so `/ban`, `/vip`, `/unvip`, `/timeout`, `/xpshow`, …) now
**autocomplete to people currently in chat**: the input shows a dropdown of
everyone who sent a message in the last 10 minutes, filtered as you type,
keyboard-navigable. The presence feed is one core-owned
`queue.onMessage → chatters.noteChatter` wire (`src/chatters.js`), exposed
to the browser via `GET /dashboard/chatters?q=`.

### Replacement fields (issue #44)

`$viewcount`, `$subs`, `$game`, `$recentDono` and `$recentSub` resolve
live wherever the bot prints text: canned `!command` responses (prefix and
regex both), onscreen-text rotation messages, the go-live Discord ping
template, poll/prediction questions + options, and stream titles pushed to
Twitch/YouTube. Fields are resolved at display/reply time, never stored
expanded. **Plugins can register their own** via
`replacementFields.registerField('$myfield', () => value)` — see
`src/replacement-fields.js` (also the `$recentDono`/`$recentSub` data
feed: `noteDonation`/`noteSub`, wired from the queue's donation stream in
`index.js`).

**Follow-up — `$` autocompletes in EVERY text field.** Typing `$` anywhere
in the dashboard (the command box, onscreen-text Add box, stream-title
fields, any input or textarea a widget renders, even ones created after
page load) pops a suggestion list of every registered field with its
description; what you type after the `$` filters by prefix, arrows +
Enter/Tab complete the full `$name ` at the caret, and clicking works too.
One document-level engine serves all fields (no per-field wiring), it
wins key priority even over widget handlers that stop key events, and the
suggestions always match what the server actually resolves — same registry
both sides.

### Quieter Discord channel renames (issue #45)

The sub-counter's voice-channel renames were hitting Discord's rate limit
(~2 renames / 10 min / channel): the drift wobble plus real subs could
legitimately fire three renames in a window. Renames now happen **at most
once every 10 minutes per channel** (half the allowance — headroom instead
of exactly-full), and a rename is skipped entirely when the formatted
channel name wouldn't change, so wobbles refresh the overlay without
touching Discord.

### Sub wheel, top-down (issue #46)

The sub wheel now scrolls **vertically, top-down** (names enter at the top
and travel downward) instead of the horizontal marquee. The Twitch/YouTube
emoji indicators are gone — the platform shows through the tier-1 name
colour itself (purple / red), while t2 keeps red and t3 keeps the rainbow,
now rebuilt from **fully saturated HSL stops** with a white glow so it
reads vivid on stream instead of the old muted pastel gradient. Follow-up:
no `·` separators between names — the members stack as one **compact block**
(tight gap, smaller font, tight leading), so a long sub list stays a single
tidy column on the overlay.

**Follow-up — the loop no longer jumps.** Two fixes make the wrap invisible.
(1) *Seam math*: the two duplicated copies are wrapped in `.copy` elements
that carry the row gap AND an identical trailing pad, while the animated
strip itself carries no padding or gap — so `translateY(-50%)` moves by
exactly one copy's height and the wrap position is pixel-identical to the
start (previously the strip's own padding made the wrap overshoot by
~0.8vh with a visible blank pause). (2) *No more periodic restarts*: the
overlay's re-render guard used to hash `updatedAt` into its signature, so
the 30 s safety-net re-push (always a fresh `Date.now()`) rebuilt the strip
and restarted the CSS animation from the top — a mid-scroll jump even with
an unchanged member list. The signature is now the member list alone, and
across genuine membership changes the wheel reads its live `translateY`
from the computed transform matrix and starts the new strip at the same
visual position (the loop is periodic with one copy height), so names on
screen stay put when someone subs mid-scroll.


