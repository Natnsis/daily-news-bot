# Daily News Bot

A Telegram bot that posts **💻 Technology** and **🌍 World** news to channels you manage, on a schedule you control — either fixed times or randomized times per day. Built with [Telegraf](https://telegraf.js.org/), [Prisma](https://www.prisma.io/), and a [Neon](https://neon.tech/) Postgres database, deployable as a single web service (e.g. on Render).

## Features

- **Self-serve channel onboarding** — forward any message from your channel to the bot, or send its `@username`; the bot verifies it has admin rights before accepting it.
- **Scoped to Technology + World news** via [NewsAPI.org](https://newsapi.org/) — no unrelated categories to wade through.
- **Flexible scheduling** — pick specific times of day, or let the bot pick N random times per day. Checked every minute by a cron job.
- **No duplicate posts** — the last 200 posted article URLs per channel are remembered and skipped.
- **DB-free live preview** — `/test` fetches a sample of current Technology + World articles and replies right in the chat, with zero dependency on saved channels or the database. Use it to sanity-check the NewsAPI key any time.
- **"Post Now" per channel** — from `/config`, force an immediate real post to a specific saved channel (updates its dedup history, unlike `/test`).
- **Pause/resume** — toggle a channel's posting on or off without deleting its config.
- **Status dashboard** — `/status` shows next scheduled post time, last post time, and active/paused state for all your channels.
- **Resilient** — a global error handler keeps one bad update from crashing the whole bot process.

## Commands

| Command | Description |
|---|---|
| `/start`, `/help` | Show the welcome message and command list |
| `/setup` | Register a new channel |
| `/config` | Manage existing channels (categories, timing, pause/resume, post now, delete) |
| `/test` | Live preview of Technology + World news — doesn't touch the DB or any saved channel |
| `/status` | Overview of all your channels: next post time, last post time, active state |
| `/cancel` | Cancel an in-progress `/setup` flow |

## Adding a channel

1. Add the bot to your Telegram channel and promote it to **administrator**.
2. Message the bot privately with `/setup`.
3. Forward any message from the channel (or send its public `@username`).
4. Choose categories (Technology and/or World) and a posting schedule.

The scheduler checks every minute and posts automatically — no manual step needed after setup.

## Local development

```bash
npm install
cp .env.template .env   # fill in your own values
npm run prisma:sync     # push the schema to your DB and generate the client
npm run dev              # tsx watch mode
```

### Environment variables

| Variable | Description |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Bot token from [@BotFather](https://t.me/BotFather) |
| `NEWS_API_KEY` | API key from [newsapi.org](https://newsapi.org/) |
| `DATABASE_URL` | Pooled Neon Postgres connection string |
| `DATABASE_URL_UNPOOLED` | Direct (non-pooled) connection string — only needed for Prisma migrations on some setups |
| `DEFAULT_TIMEZONE` | IANA timezone used for new channels (default `UTC`) |
| `CHANNEL_WATERMARKS` | Optional JSON of channel ID to text added at the end of its posts, e.g. `{"-1001234567890":"@mychannel"}` |
| `PORT` | HTTP port for the health-check server (default `3000`) |

**Never commit `.env`.** It's already covered by `.gitignore`. If a token or key is ever pasted somewhere public (chat, issue, etc.), rotate it — regenerate the bot token via @BotFather's `/revoke`, and roll the NewsAPI key from your NewsAPI dashboard.

## Production build

```bash
npm run build   # compiles TypeScript to dist/
npm start       # runs dist/index.js
```

`postinstall` runs `prisma:generate` + `build` automatically, so a plain `npm install` on a fresh host (e.g. Render) is enough to prepare the app — just make sure `npm run prisma:sync` has been run at least once against the target database beforehand (or run it as part of your deploy step) so the schema is in place.

## Deploying on Render

`render.yaml` is already set up as a `web` service:

```yaml
services:
  - type: web
    name: daily-news-bot
    env: node
    buildCommand: npm install && npm run build
    startCommand: npm start
```

Set `TELEGRAM_BOT_TOKEN`, `NEWS_API_KEY`, `DATABASE_URL`, and `DEFAULT_TIMEZONE` as environment variables in the Render dashboard (not in the repo). The app binds to `PORT` and exposes `/` and `/health` for Render's health checks.
