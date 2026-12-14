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

### Plugin map + one-click toggles (issue #39)

The dashboard's **Plugin Map** widget shows every plugin and how it
interacts with the rest — a live pipeline graph built from real wiring
(queue listeners, message-pipeline order, the points bridge, slash-command
ownership) — and every node carries an enable/disable button. Toggling
persists to `src/plugins/plugins.json` and takes effect immediately:
disabled plugins are bypassed by the message pipeline, slash-command
dispatch and the metadata catalogs; re-enabling replays their init.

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

