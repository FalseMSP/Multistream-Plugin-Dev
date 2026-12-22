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
- Clip -> `!clip` on Twitch or YouTube creates a Twitch clip of the live moment and posts the link back to that chat (issue #57)
- TTS -> qualifying paid support queues up and is read aloud on stream only when you choose: Twitch bits (default 100+) and YouTube Super Chats / Super Stickers over the threshold (default $1) land in a hold queue you release from the dashboard widget (Read next / Read all / drop / Clear / Hold-Auto) or /tts queue — browser speech engine in an OBS overlay page, with a dashboard Test button (issue #59)
- Account Link -> `/link start` in Discord replies privately (ephemeral) with a one-time code; `!link <code>` in Twitch/YouTube chat ties that chat identity to the issuing Discord account: linked names share ONE leveling XP pool, and Discord members gain roles for their level tier (issue #62)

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
- **node labels carry role glyphs** — `▸` sits in the message pipeline,
  `⌘N` owns N slash commands, `⚙` has config knobs, `✕` is disabled — so
  the panel data is readable without opening any panel;
- **node fill color tells you which plugins are tunable**: plugins that
  registered config knobs are **red**, plugins without any tunable config
  are **orange** (core nodes stay hollow, disabled ones stay outlined) —
  the legend documents all four;
- edges are **colored by data-flow category** — chat pipeline (blue),
  redeem/donation events (orange), the points bridge (green), slash-command
  ownership (purple), the Discord mirror (pink), declared data deps
  (teal), OBS surfaces (light blue) and dashboard actions (coral) — with a
  legend, and small **particles ride each edge in the direction the data
  moves**, so the map reads as a flow diagram rather than a wiring list;
- zooming is cursor-anchored and smooth (d3.zoom — the point under your
  mouse stays under your mouse); drag nodes to rearrange, drag the
  background to pan, wheel to zoom, **Reset view** returns to the default;
- clicking empty canvas deselects the highlighted node; typing in the
  filter box dims non-matches without re-running the layout.

The header subtitle doubles as a live summary — `42/48 on · 38-stage
pipeline · 214 relations` plus one colored chip per flow category — so the
counts are readable at a glance without hovering anything. The header stays
visible and clickable above the map (the button toggles it, and Escape
closes it), and if the D3 CDN is unreachable the map falls back to a radial
layout, so it always works.

Besides chat/pipeline/queue, two **surface hub nodes** collect the wiring
the old map couldn't see: **overlay** (every OBS page and dashboard mosaic
section, owner-tagged) and **dashboard** (every widget action handler).
Clicking a hub lists its full inventory — every OBS page/section or widget
action with its owning plugin — so "what renders on screen?" and "which
buttons exist?" are one click each.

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

**Follow-up 2 — the list's tail no longer "pops out of existence" at the
wrap.** The seam fix made the wrap position-continuous, but seamless
wrapping also requires each copy to be at least as tall as the overlay
viewport. A short list (few members) produced a copy shorter than the
viewport, leaving a blank band below the strip — at the wrap the tail of
the list slid into that band and the end visibly vanished. Each `.copy`
now carries `k = ceil(viewport / copyHeight)` repetitions of the list
(k ≥ 1), so a copy always fills the frame and every phase of the loop
shows names everywhere in the overlay. Repetition lives inside each copy,
so the `translateY(-50%)` seam math is untouched; the scroll duration
scales with the padded row count (same ~1.6 s per row), and a resize of
the OBS browser source (or a late webfont swap) re-measures and re-pads
debounced, without waiting for the next data push.

**Follow-up — `/sendchat` speaks `$fields` natively in Discord.** The
`$`-autocomplete popup is a dashboard feature, but `/sendchat`'s message is
a Discord *option*, so it needed Discord's own autocomplete: the message
option is now `setAutocomplete(true)` and typing `$game` mid-message pops
the registered fields as native suggestions (prefix preserved, capped at
Discord's 25). The interaction router previously dropped every
`isAutocomplete()` interaction before plugins could answer — it now
routes them to the owning plugin's `handleAutocomplete()`, answering an
empty list when nobody claims one so Discord's UI never hangs. And the
sent text now runs through `applyFields()` on the way out: `/sendchat
message:now playing $game` delivers *"now playing \<live game name\>"* to
Twitch/YouTube chat, with the raw template echoed back to the moderator
alongside the expanded text that went out.



---

## Issues #47–#55

### Command handling moved into core (issue #47)

Command **ownership** left the Discord plugin: `src/commands.js` is a new
core module that owns the merged command list (`buildCommandList()` — core
/ban /vip /unvip plus every loaded plugin's declared commands) and the one
interaction dispatcher (`dispatchInteraction()`) that routes chat-input and
autocomplete interactions to the owning plugin, falling back to the core
mod commands. The `src/plugins/discord` plugin is now purely the Discord
**transport**: its bot client forwards `interactionCreate` to the core
dispatcher, and REST registration ships the core-built list. The
`src/discord.js` façade keeps its public shape but forwards every command
concern to the core module. Disabling the Discord plugin now only drops the
Discord transport: chat `!`-commands, the dashboard command panel,
moderation modals and XP admin all keep working through the core
dispatcher, exactly as the issue asked ("disabling discord wouldn't cause
any issues" while "discord / commands still work").

### Gradient name colors (broadcaster-granted)

Ten new **animated gradient name colors** — `sunset`, `aurora`, `candy`,
`lagoon`, `ember`, `galaxy`, `neon`, `royal`, `toxic`, `frost` — join the
solid palette as **streamer-gifted perks**. They are deliberately absent
from the public `!color` list: the only way a viewer gets one is the
**plugin map's user-colors panel** (fullscreen map → click the
`user-colors` node → *Gradient colors*), where the streamer types a
username, picks a gradient and gifts it — or revokes it with one click.
`!color <gradient-name>` answers "only the streamer can gift it!", so chat
learns the perk exists but can't self-serve.

Under the hood they reuse the proven `rainbow` sentinel model: a stored
color of the form `grad:<name>` (source `'granted'`, persisted in
`colors.json`) renders on every surface — OBS chat overlay pages + mosaic
sections, dashboard chat column, and the moderation modal's color chip —
through a shared `background-clip:text` + 300% slide treatment with
per-gradient stop lists. Every stop was contrast-checked against the OBS
dark background (all ≥4.3:1, past AA large-text). Grants outrank
Twitch-native colors exactly like `!color` picks, survive restarts, and a
grant naming a since-renamed gradient degrades to a fresh default instead
of rendering the literal string.

### Color granting with a menu entry (issue #60)

Granting a color now means more than forcing it onto someone — the grant
**lands in the recipient's own `!color` listing**, and it works for custom
**solid hex colors** too, not just gradients. Grants are managed with the
**`/grantcolor` slash command** (since #60b — works as a real Discord
command AND in the dashboard's `/` command panel, moderator-gated like
`/xp-add`):

- `/grantcolor add <user> <gradient | #hex>` — gift a color. **Unlimited
  grants per viewer**: every value is kept on the viewer's `colors.json`
  entry as a `grants` array (`grad:sunset`, `#50C878`, …), so one fan can
  hold sunset, aurora and a custom hex all at once. Re-gifting a value they
  hold simply re-applies it as their active color.
- `/grantcolor remove <user> [color]` — revoke one grant surgically, or all
  of them when the color is omitted.
- `/grantcolor list [user]` — who holds what.

In the dashboard's `/` command panel the **color field autofills** the ten
gradient names as you type (a native browser datalist — click or arrow-keys
to fill), and its placeholder reminds you that a custom `#RRGGBB` can still
be typed by hand; the **user** field autocompletes live chatters like every
username option.

A holder's bare `!color` (or the `!colors` alias) shows the usual palette
line plus a `🎁 Your granted colors:` line naming every gift with the exact
spelling to type; `!color sunset` / `!color #50C878` / `!color 50c878` wears
it, keeping source `'granted'` so the gift still outranks the Twitch-native
default and stays on the plugin map's granted list. A plain palette pick no
longer erases the grants — the viewer can switch back to any gift any time.
The fullscreen map's `user-colors` panel shows the grantable catalog, the
live granted list (one row per grant; custom hex renders as a solid colored
chip) and a per-row ✕ that revokes exactly that grant; a palette pick the
viewer made on their own survives any revoke. Older files migrate
transparently on load — the first #60 revision's single-`grant` string and
the pre-#60 `{ color: 'grad:sunset', source: 'granted' }` entries both gain
their `grants` array automatically.

### Twitch-native default colors (issue #48)

Twitch viewers now **default to the color they set on Twitch**: the first
time a Twitch message carries a native IRC color tag, it is persisted as
that viewer's sticky default (source `'native'`) and refreshed if Twitch's
value changes — previously a random default assigned earlier (from a
YouTube sighting, or from before Twitch sent a color) masked the viewer's
real color forever. `!color` still overrides everything (the documented
override), and viewers who already set a custom color — including the
tier-3 **rainbow** sentinel — keep their colors untouched.

### Better click info (issue #49)

The moderation modal gains a **"ℹ View info"** button that expands a full
viewer dossier inside the modal, served by the new `click-info` plugin:
prior names, XP + level, watch streak, chat color + badges (level color,
supporter tier), first seen / last seen (with a "before this stream" marker
when they were last active before the current session started), punishment
history (#50) and — when the Discord bot client is up — the viewer's
recent message history from the mirrored chat channel. Every section
degrades independently, so the dossier always renders even when a store is
empty or its plugin is disabled.

### Punishment tracker (issue #50)

The new `punishment-tracker` plugin records every punishment that flows
through the banned-users registry (dashboard buttons, Discord /ban, Twitch
UI mods, the YouTube ban watcher): **how many times** a person was
punished, the **reasons** (when the platform reports one), and the total
time they **actually** spent banned. The actual-time semantics are the
point of the issue: a timeout that gets lifted after 30 seconds credits 30
seconds — not the sentenced 10 hours — and a permanent ban's clock runs
until an unban (or the registry's chat self-heal, when a Twitch-UI unban
lets them chat again) closes the record. Expired timeouts close lazily on
the next summary. Data persists to `punishments.json` and feeds the
click-info dossier's Punishments section.

### Prior names on Twitch + first seen (issues #51 + #52)

The new `viewer-registry` plugin extends the prior-name tracking
yt-identity already did for YouTube to **Twitch**: every chat message
carries the stable platform id (Twitch IRC `user-id` since this patch,
YouTube `channelId` as before), the registry keys on it, and remembers
every display name a person was ever seen under — a rename appends to the
list instead of forking a new identity, and fires a rename-migration
signal so keyed stores (XP, streaks, points, tiers) can re-key their rows
(Twitch renames fire it; YouTube renames stay yt-identity's job to avoid
double migration). Issue #52's **first seen** is the same registry: each
row stamps `firstSeen` on the viewer's first-ever message (never
overwritten) and refreshes `lastSeen` on every message — both surface in
the click-info dossier.

### Editable onscreen text (issue #53)

Onscreen-text entries can now be **edited in place**: every row in the
dashboard widget has a ✎ button that swaps it for an inline editor
(text / group / condition), Enter or ✓ saves, Escape or ✕ cancels, and the
entry keeps its list position and rotation slot. The new
`onscreen-text-edit` action performs the same validation as add (blank
text rejected), repairs group contiguity after a group edit, and
persists through restarts like every other mutation.

### Reminder messages widget (issue #54)

The reminder bot's hard-coded message lists became a **dashboard widget**
with the exact same structure as the onscreen-text widget: rows with ✎
inline edit, 🚫 bench (temporarily skipped, kept for later), ✕ remove,
↑↓ reorder, an Add form (Both / YouTube-only), and a live `$field`-expanded
preview of what the bot will send. The new `reminder-editor` plugin owns
the persisted state (`messages.json`, seeded on first boot from the
previous constants) and exposes `getMessages()`/`pickRandom()`, which the
`discord-reminder` bot now reads on every reminder tick — edits apply from
the next tick with no restart. The bot falls back to its built-in
constants when the editor plugin is disabled, so it never goes silent.

### Conditional onscreen text (issue #55)

Onscreen-text entries can carry a **visibility condition** evaluated
against live stream state: `game = "VALORANT"` (only while playing that
game) or, per the issue's example, `game != "VALORANT"` (disabled while
playing it), plus `live = true|false`. Clauses are case-insensitive,
accept quoted or bare values, and AND together. Entries whose condition
currently fails leave the rotation entirely — the same slot treatment as
hidden — and the widget shows the raw rule with a live verdict ("off right
now" in amber when it fails). Conditions re-evaluate on every stream event
(live / offline / game-change), so a message gated on the category
disappears the moment the game actually changes; malformed clauses never
hide a message.

### Sub wheel — pixel-pinned seam (follow-up 3)

The residual pop-out had one more source: `translateY(-50%)` is a
percentage of the **strip's** height, and browsers round vh units + flex
gaps sub-pixel — so the strip's real height was 2 copies ± a fraction,
every lap drifted by that error, and the tail visibly jumped at the seam.
The keyframe now translates by the **measured copy height in pixels**
(`calc(-1 * var(--copy-h, 50%))`, pinned by `render()` right after the
strip is built), and the membership-change position-carry reduces the old
translateY modulo the same measured value. The `-50%` remains only as the
pre-measurement fallback, so the first frame is still correct.

## Issue #57 — !clip command

### Chat-triggered clips with a Nightbot-style cooldown

`!clip` is now a real chat command on **both platforms**: any viewer typing
it on Twitch or YouTube creates a Twitch clip of the live moment (Helix
`POST /clips` — there is no public YouTube clip API, so the capture is
always Twitch-side, matching how the ClipCurator tooling works) and the
finished clip's link is posted back **to the chat the command came from**,
crediting the caller:

- **Twitch:** `🎬 Clip saved for @viewer → https://clips.twitch.tv/Slug`
- **YouTube:** `🎬 Clip saved for viewer → https://clips.twitch.tv/Slug`
  (posted to the live stream the command was typed in, not broadcast to
  every session)

The cooldown is the Nightbot approach: **one shared global window**
(default 30 s, live-editable in the Plugin Map), not a per-user timer —
the goal is protecting Twitch's clip pipeline from chat spam, not rationing
individual viewers. Everyone typing `!clip` inside the window gets
`@earlier-viewer already clipped 12s ago — try again in 18s.` instead of a
second capture, and the refused message is still suppressed from the
Discord mirror. Broadcaster / mod / VIP badges bypass the gate so the
streamer can always grab a moment mid-hype.

The link is delivered **immediately** — Helix returns the clip id the
moment capture starts, and that id **is** the URL slug
(`https://clips.twitch.tv/<id>`), so the reply lands in chat within a
second of the command (Nightbot does the same). The earlier design polled
`GET /clips` until Twitch finished encoding before posting anything; if
that confirmation path failed, chat never saw the link even though the
clip existed — that was the "never returns the link" bug. There is no
publish polling anymore. When clips genuinely can't be created, the
failure reply **names the actual cause** — the broadcaster never logged
in, the token lacks `clips:edit`, or the stream is offline — instead of
one generic line. Offline streams are refused with a chat line before any
Helix call is spent, `!clip` with trailing words (`!clip plz`) still
triggers, and ordinary chat containing the word "clip" is untouched.

### Setup

`!clip` needs the broadcaster's OAuth token to carry the new
**`clips:edit`** scope (added to `twitch_auth.js`). Existing setups must
re-run `node twitch_auth.js` once; the token refresh keeps the grant after
that. `/clip` (Discord, mods only) creates a clip straight from Discord for
testing the scope. The plugin's knobs — cooldown seconds, clip length —
are registered in the Plugin Map config system and persist across
restarts like every other knob.

## Issue #59 — TTS for paid support

### Bits and Super Chats, queued and read aloud when YOU choose

The classic "text-to-speech donation" feature, built on what the browser
already ships — plus the follow-up ask: paid TTS must not interrupt the
stream the moment it arrives. A Twitch cheer of **100 bits or more** (the
issue's ask) or a YouTube **Super Chat / Super Sticker over $1** now lands
in a server-side **queue** instead of speaking straight away. Nothing is
read aloud until the operator releases the queue — from the **TTS
dashboard widget** or the `/tts queue` command. Speech itself is the
**Web Speech API** on the standalone `/tts` overlay page — no external
TTS service, no API keys, no per-use cost. Load it as an OBS browser
source (1920×1080, transparent); it appears in the dashboard's
**Overlays** tab like every registered page, with a live preview.

**HOLD** is the default mode: every qualifying event queues, and you
decide when it gets used. **AUTO** restores the original
speak-on-arrival behaviour for the old-school feel. The widget is the
cockpit:

- **Read next** — speaks the oldest queued message and takes it off the
  queue.
- **Read all** — drains the whole queue, oldest first.
- **✕ per item** — drop a single queued message without reading it.
- **Clear** — drop everything waiting.
- **Hold / Auto toggle** — flip the mode mid-stream (also a Plugin Map
  knob, `TTS_QUEUE_MODE`).
- **Test** — speaks a line right now through the same pipeline,
  bypassing the queue (it is a wiring check, not a donation).

The badge sums up the state at a glance: `HOLD · 3 waiting` (accent red
when something is waiting), `HOLD` (amber, empty), `AUTO` (green) or
`MUTED` (kill switch). The queue is capped (default 50,
`TTS_QUEUE_MAX`) — past the cap the oldest queued message is dropped,
and the cap also bounds the overlay's pending-utterance stack so a raid
cannot stack minutes of unread speech.

The overlay is deliberate about stream-safety: every RELEASED event
carries a monotonic `seq` (stamped at release time, so reconnect replays
never re-speak something still waiting server-side) and an SSE reconnect
never double-speaks a `seq` the page already saw. Utterances queue
through the browser's own speech queue (a "Read all" reads in order, not
on top of each other), and messages are truncated to a configurable cap
(default 300 characters) at enqueue time. While a message is spoken, a
small caption card (bottom-left, event-feed styling) shows who paid and
what they said, fading out after the speech ends.

Every knob is live-editable from the Plugin Map (no restart): the bits
threshold, the Super Chat threshold in dollars, volume, speech rate, the
voice (substring match against the browser's installed voices, e.g.
`Google UK English Female`), the character cap, the queue mode, the
queue cap, and a **kill switch** that silences everything mid-stream
(while muted, events neither queue nor speak; a release attempt keeps
the message queued). Subs, follows and plain chat never trigger TTS —
only the paid events the issue names, and paid events always pass
through the pipeline untouched so gacha and the event feed still see
them.

### /tts — debugging the overlay and working the queue

The TTS pipeline is debuggable from the moderation side without waiting
for a paid event: **`/tts`** works as a real Discord slash command and in
the dashboard's **"/" command panel** (the same surface as `/grantcolor`),
moderator-gated because it speaks on stream.

- **`/tts say text:<words>`** — speaks RIGHT NOW through the exact same
  speech pipeline as a released cheer: the kill switch, character cap
  and every volume/rate/voice knob applies, and the reply reports the
  `seq` the utterance was stamped under (plus a note when the text was
  cut to the cap). It deliberately bypasses the pending queue — it is
  a debug tool — and the reply says so. If the overlay stayed silent,
  the reply points at the OBS browser source.
- **`/tts queue action:<next|all|clear|hold|auto>`** — the moderation
  mirror of the widget: `next` reads the head of the queue, `all`
  drains it, `clear` drops it without reading, `hold`/`auto` flip the
  mode. Without an action it just peeks: mode, depth and the first five
  waiting lines.
- **`/tts status`** — dumps the whole state: enabled/kill-switch, both
  thresholds, queue mode and depth, volume, rate, cap, voice, the last
  `seq`, and the recent spoken lines (who, why, what).
- **`/tts stop`** — cuts current speech and flushes the overlay queue: a
  `stop` frame rides the same seq-stamped SSE channel as speech, so the
  browser source cancels pending utterances and hides the caption. Your
  server-side pending queue is untouched — it is a one-shot flush of
  what is currently speaking, not a mute; new events keep queueing per
  the mode unless the "TTS enabled" knob is off.

### Setup

Nothing to set up beyond loading the overlay: thresholds default to the
issue's numbers (100 bits, $1) and the queue starts in HOLD mode.
Environment variables (`TTS_ENABLED`, `TTS_BITS_THRESHOLD`,
`TTS_SUPERCHAT_THRESHOLD_USD`, `TTS_VOLUME`, `TTS_RATE`, `TTS_MAX_CHARS`,
`TTS_VOICE`, `TTS_QUEUE_MODE`, `TTS_QUEUE_MAX`) act as boot-time defaults
and are documented in `.env.example`; the Plugin Map values persist
across restarts. Anonymous/empty cheers still get a spoken thank-you,
and the pending queue lives in memory — a restart mid-stream drops what
was still waiting, so read the queue before restarting the bot.

## Issue #62 — account linking + level roles

### /link start in Discord, !link <code> in chat

One viewer, three identities, one profile. The handshake is the private
issue → chat claim: a member runs **`/link start`** in the Discord server
and gets a **one-time 6-character code in an ephemeral reply** — only
they ever see it, nothing is posted to a channel. They then type
**`!link ABC123`** on Twitch or YouTube chat, and that chat identity —
keyed by the stable platform id (`twitch:<user-id>` /
`youtube:<channelId>`, the same keys viewer-registry uses) so renames
don't break it — is linked to the issuing Discord account. A Discord
account can hold several chat identities (their Twitch AND YouTube
names, one code per platform — `/link start` again for the second),
managed with **`/link status`**, **`/link unlink`**, and the chat-side
**`!unlink`**, which removes just the sender's identity. Claiming with a
code whose identity already sits on another Discord account moves it —
codes are one-time and single-purpose, and an identity already linked to
the same account is told so *without* burning the code (it stays live
for the member's other platform). Links persist in `account-link.json`.
Bare **`!link`** in chat points at the flow instead of issuing anything
— codes only ever come from the private `/link start` reply.

**XP unification** — the payoff: leveling gained a canonical-name hook
(`setCanonicalNameResolver`) that account-link feeds. Every linked chat
name resolves to one canonical username, so XP earned chatting on Twitch
lands in the same pool as YouTube, `!level`/the leaderboard show one
number regardless of which linked name is asked about, and admin
`xp-add`/`xp-set` hit the shared pool from any linked name. On claim,
existing per-name XP is merged onto the highest-XP name (max — the same
merge the rename migrators use, since it's one person, not two). With no
links, leveling behaves exactly as before.

**Level roles** — the Discord half of the ask: each tier of the level
ladder (1 / 10 / 25 / 50 / 75 / 100 — the LEVEL_BADGE_TIERS thresholds)
can be given a Discord role ID in the Plugin Map (`Level 10 role ID`,
etc.; a tier without a role ID is simply disabled). A linked member
gets the role for EVERY tier they've reached — when they claim, on
every level-up, and via the mod-only **`/link sync`**, which re-applies
everyone's roles in one pass. Tier roles are cumulative: crossing a
tier adds the new role and KEEPS the earlier ones, so nobody drops a
badge they earned. Assignment does a single-member REST fetch — no
privileged gateway intent, just Manage Roles for the bot. With no roles
configured, linking and XP still work untouched.

### Setup

Set the six role IDs in the Plugin Map (or `DISCORD_LEVEL_ROLE_1` …
`DISCORD_LEVEL_ROLE_100` as boot defaults) once the Discord roles exist;
nothing else is required — codes are issued on demand, and the bot needs
the Manage Roles permission to assign them.
