#!/usr/bin/env node

// Register (or re-register) the TradeTally Telegram bot webhook and its
// command menu. Safe to run repeatedly: setWebhook and setMyCommands replace
// the current values, so a re-run after rotating TELEGRAM_WEBHOOK_SECRET or
// changing the URL just updates them.
//
// Usage:
//   node scripts/telegram-set-webhook.js                  # URL from FRONTEND_URL
//   node scripts/telegram-set-webhook.js --url https://example.com/api/chat-bots/webhooks/telegram
//   node scripts/telegram-set-webhook.js --info           # show current webhook only
//   node scripts/telegram-set-webhook.js --delete         # remove the webhook
//
// Env: TELEGRAM_BOT_TOKEN, TELEGRAM_BOT_USERNAME, TELEGRAM_WEBHOOK_SECRET,
//      FRONTEND_URL (or CHAT_BOT_WEBHOOK_BASE_URL) when --url is not given.
// Docs: https://core.telegram.org/bots/api#setwebhook

require('dotenv').config();
const { telegramConfig } = require('../src/services/chatBots/config');
const telegram = require('../src/services/chatBots/telegram');

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function webhookUrl() {
  const explicit = argValue('--url');
  if (explicit) return explicit;
  const base = (process.env.CHAT_BOT_WEBHOOK_BASE_URL || process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  if (!base) return null;
  return `${base}/api/chat-bots/webhooks/telegram`;
}

function printInfo(info) {
  console.log('Webhook URL:          ', info?.url || '(none)');
  console.log('Pending updates:      ', info?.pending_update_count ?? 0);
  console.log('Allowed updates:      ', (info?.allowed_updates || []).join(', ') || '(default)');
  if (info?.last_error_message) console.log('Last delivery error:  ', info.last_error_message);
}

async function main() {
  const cfg = telegramConfig();
  if (!cfg.enabled) {
    console.error('Telegram bot is not configured. Set TELEGRAM_BOT_TOKEN, TELEGRAM_BOT_USERNAME and TELEGRAM_WEBHOOK_SECRET (1-256 chars of A-Z a-z 0-9 _ -).');
    process.exit(1);
  }

  if (process.argv.includes('--info')) {
    printInfo(await telegram.callApi('getWebhookInfo', {}));
    return;
  }

  if (process.argv.includes('--delete')) {
    await telegram.callApi('deleteWebhook', { drop_pending_updates: false });
    console.log('Webhook removed.');
    return;
  }

  const url = webhookUrl();
  if (!url || !/^https:\/\//.test(url)) {
    console.error('A public HTTPS webhook URL is required (pass --url or set FRONTEND_URL).');
    process.exit(1);
  }

  await telegram.callApi('setWebhook', {
    url,
    secret_token: cfg.secret,
    allowed_updates: ['message'],
    max_connections: 20
  });
  await telegram.callApi('setMyCommands', {
    commands: telegram.BOT_COMMANDS,
    scope: { type: 'all_private_chats' }
  });
  console.log('Webhook and commands registered.');
  printInfo(await telegram.callApi('getWebhookInfo', {}));
}

main().then(() => process.exit(0)).catch((error) => {
  // Error messages never include the request URL (it contains the bot token).
  console.error('Failed:', error.message);
  process.exit(1);
});
