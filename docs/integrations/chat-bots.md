# Telegram and Discord bots

Users link a Telegram or Discord account to TradeTally and talk to a bot in a private chat:

| Command | What it does |
| --- | --- |
| `/pnl [today\|week\|month]` | P&L summary from the same analytics the dashboard uses (`TradeQueries.getAnalytics`), in the user's profile timezone and display currency. Week starts Monday. |
| `/trades` | Last 5 closed trades (ordered by entry time, like the trade list). |
| `/note <text>` | Appends a paragraph to today's journal entry (creates it if needed), through the `Diary` model. Max 2,000 characters. |
| `/card` | Share card image for the trade with the latest exit today in the user's timezone (`renderTradeCardPng`). On Discord, `/card share:True` posts it publicly in the current channel; everything else is private. |
| `/help`, `/unlink` | Command list; disconnect from the chat side. |

Optional pushes, set per linked account on the Integrations page:

- **Daily recap** (free): sent once per local day after the chosen time (default 16:15, user's profile timezone), only on days with closed trades.
- **Trade-closed alerts** (Pro): a message per newly closed trade; more than three at once (imports, broker sync) become one summary.

Code lives in `backend/src/services/chatBots/`, routes in `backend/src/routes/chatBots.routes.js` (session) and `backend/src/routes/chatBotsWebhook.routes.js` (public webhooks), UI in `frontend/src/components/integrations/ChatBotsCard.vue`, schema in `backend/migrations/927_chat_bots.sql`.

## Privacy model

- Every account-data command runs for the TradeTally user linked to the **verified sender** (Telegram `from.id`, Discord `user.id` / `member.user.id`). Unlinked senders get a "not linked" reply and nothing else.
- **Telegram:** data commands work only in private chats. In groups the bot ignores everything except commands explicitly addressed to it (`/pnl@YourBot`), and answers those with a pointer to the private chat, never with data. Linking (`/start <code>`) works only in private chats.
- **Discord:** every reply is ephemeral (only the invoking user sees it), decided before any lookup. `/card share:True` also defers ephemerally; only once a card has rendered is it posted as a separate public followup, so "not linked", "no trades" and error replies never reach the channel. Recaps and alerts go to the user's DM with the bot. Replies never ping anyone (`allowed_mentions: { parse: [] }`).
- **Deactivated accounts:** a link whose TradeTally user is inactive resolves to nothing (the chat gets the "not linked" reply), gets no recaps or alerts, and its unused link codes no longer work. `/unlink` still removes it, so the chat account can be linked to another user.

## Linking

1. The user clicks **Connect Telegram** / **Connect Discord** in TradeTally. The backend issues a one-time code: `crypto.randomBytes(32)` as base64url (43 characters), stored only as a SHA-256 hash, valid for 10 minutes, single use. A new code replaces any unused earlier one.
2. **Telegram:** the card shows `https://t.me/<bot>?start=<code>`; pressing Start sends `/start <code>` to the bot, which links the account.
3. **Discord:** the card shows the app's user-install link and the command `/link code:<code>` to run in a DM with the app. (A code plus slash command was chosen over Discord OAuth2: no client secret, redirect URI or stored OAuth tokens, and the same flow as Telegram.)
4. A chat account can be linked to only one TradeTally user. Re-linking the same TradeTally user to a different chat account replaces the old link.
5. Unlink from either side: `/unlink` in the chat, or **Disconnect** in TradeTally (the chat gets a short notice).

Link attempts are limited to 10 per sender per 15 minutes; issuing codes to 10 per user per 15 minutes.

## Operator setup

Each platform is independent and stays completely off (status `{ enabled: false }`, webhook endpoints 404, no scheduler, card hidden) until all of its variables are set.

### Telegram

1. In Telegram, talk to [@BotFather](https://t.me/BotFather): `/newbot`, choose a name and a username ending in `bot`. Copy the token.
2. Optional, in BotFather: `/setdescription`, `/setuserpic`. Leave group privacy mode **on** (the default).
3. Set env vars:

   | Variable | Example | Purpose |
   | --- | --- | --- |
   | `TELEGRAM_BOT_TOKEN` | `123456:ABC-DEF...` | Bot API token from BotFather |
   | `TELEGRAM_BOT_USERNAME` | `TradeTallyBot` | Bot username, used for deep links and group addressing |
   | `TELEGRAM_WEBHOOK_SECRET` | `openssl rand -hex 32` | Sent by Telegram in `X-Telegram-Bot-Api-Secret-Token`; 1-256 chars of `A-Z a-z 0-9 _ -` |

4. Restart the backend, then register the webhook and command menu (safe to re-run, e.g. after rotating the secret):

   ```bash
   cd backend
   node scripts/telegram-set-webhook.js                 # uses FRONTEND_URL + /api/chat-bots/webhooks/telegram
   node scripts/telegram-set-webhook.js --url https://your.host/api/chat-bots/webhooks/telegram
   node scripts/telegram-set-webhook.js --info          # show delivery status / last error
   ```

### Discord

1. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application.
2. **General Information:** copy the Application ID and Public Key. Set **Interactions Endpoint URL** to `https://your.host/api/chat-bots/webhooks/discord` after the backend is running with the env vars below (Discord sends a signed PING and also invalid signatures to test it; the endpoint must answer both correctly).
3. **Installation:** enable both **User Install** (scope `applications.commands`) and **Guild Install** (scopes `applications.commands` and `bot`, no extra permissions needed). User install lets people use the bot in its DM without sharing a server.
4. **Bot:** reset and copy the token. No privileged gateway intents are needed (the bot never connects to the gateway).
5. Set env vars:

   | Variable | Example | Purpose |
   | --- | --- | --- |
   | `DISCORD_BOT_APPLICATION_ID` | `123456789012345678` | Application ID; also checked on every interaction |
   | `DISCORD_BOT_PUBLIC_KEY` | 64 hex chars | Verifies `X-Signature-Ed25519` over timestamp + raw body |
   | `DISCORD_BOT_TOKEN` | `MTIz...` | Bot token for registering commands and sending recap DMs |

6. Register the global slash commands (idempotent bulk overwrite; global commands can take a few minutes to appear):

   ```bash
   cd backend
   node scripts/discord-register-commands.js
   node scripts/discord-register-commands.js --print    # show definitions only
   ```

These variables are separate from the support-ticket bot (`SUPPORT_DISCORD_*`); use a different Discord application.

### Recap scheduler

`backend/src/services/chatBots/recapScheduler.js` runs every 5 minutes (`CHAT_BOT_RECAP_CRON` to override) and does nothing when neither bot is configured. It also prunes expired link codes and old dedupe rows. Trade-closed alerts are driven by the in-process domain events `trade.created`, `trade.updated`, `import.completed` and `broker_sync.completed` (debounced 5 s per user).

## Security notes

- Telegram: secret header compared in constant time before the body is parsed; updates are deduplicated by `update_id` so a redelivery cannot run `/note` twice. The bot token is part of every Bot API URL, so errors are logged with status and description only.
- Discord: Ed25519 signature checked with Node's `crypto` against the raw body; timestamps older or newer than 5 minutes are rejected, and interaction ids are deduplicated.
- Both webhook endpoints read the raw body and must be mounted before the JSON parser and CSRF middleware. They need no cookies.

## Known limits

- Discord's docs do not say whether a bot may open a DM with a user who installed the app only to their account (no shared server). If Discord refuses, the link shows a delivery problem in the UI; commands still work.
- `/card` uses the existing trade share card, which formats prices in USD.
- Trade-closed alerts cover trades whose exit is within the last 24 hours and that were created or changed after alerts were turned on.
