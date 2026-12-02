// Telegram Bot API adapter (webhook mode).
//
// Docs (verified Dec 2026):
// - Bot API reference: https://core.telegram.org/bots/api
//   setWebhook (url, secret_token 1-256 chars [A-Za-z0-9_-], allowed_updates,
//   drop_pending_updates), header X-Telegram-Bot-Api-Secret-Token, non-2xx
//   responses are retried, sendMessage text 1-4096 chars, sendPhoto photo via
//   multipart/form-data (max 10 MB, caption 0-1024 chars), Chat.type values
//   private/group/supergroup/channel, setMyCommands + BotCommandScopeAllPrivateChats.
// - Deep linking: https://core.telegram.org/bots/features#deep-linking
//   https://t.me/<bot>?start=<param>, param up to 64 chars of A-Z a-z 0-9 _ -,
//   delivered to the bot as "/start <param>".
//
// Privacy: data commands answer only in private chats and only to the linked
// sender. In groups the bot answers commands explicitly addressed to it
// (/cmd@bot) with a pointer to the private chat and never with account data.

const crypto = require('crypto');
const axios = require('axios');
const { telegramConfig } = require('./config');
const linkService = require('./linkService');
const commands = require('./commands');

const API_BASE = 'https://api.telegram.org';
const MESSAGE_LIMIT = 4096;
const CAPTION_LIMIT = 1024;
const COMMAND_PATTERN = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/;

function verifySecretHeader(headerValue, secret = telegramConfig().secret) {
  if (!secret || typeof headerValue !== 'string' || headerValue.length === 0) return false;
  // Hash both sides so the comparison is constant time regardless of length.
  const a = crypto.createHash('sha256').update(headerValue, 'utf8').digest();
  const b = crypto.createHash('sha256').update(secret, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

// Errors never carry the request URL or config: the bot token is in the path.
function apiError(method, error) {
  const status = error?.response?.status || null;
  const description = typeof error?.response?.data?.description === 'string'
    ? error.response.data.description.slice(0, 200)
    : (error?.code || 'request_failed');
  const wrapped = new Error(`telegram_${method}_failed: ${status || ''} ${description}`.trim());
  wrapped.status = status;
  wrapped.description = description;
  wrapped.blocked = status === 403;
  const retryAfter = Number(error?.response?.data?.parameters?.retry_after);
  if (Number.isFinite(retryAfter) && retryAfter > 0) wrapped.retryAfterMs = retryAfter * 1000;
  return wrapped;
}

async function callApi(method, body, { multipart = false } = {}) {
  const { token } = telegramConfig();
  if (!token) throw new Error('telegram_not_configured');
  try {
    const response = await axios.post(`${API_BASE}/bot${token}/${method}`, body, {
      timeout: 15000,
      headers: multipart ? undefined : { 'Content-Type': 'application/json' }
    });
    return response.data?.result;
  } catch (error) {
    throw apiError(method, error);
  }
}

function clip(text, limit) {
  const value = String(text || '');
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

// Plain text (no parse_mode) so user and symbol text can never inject markup.
async function sendMessage(chatId, text) {
  return callApi('sendMessage', {
    chat_id: chatId,
    text: clip(text, MESSAGE_LIMIT) || ' ',
    link_preview_options: { is_disabled: true }
  });
}

async function sendPhoto(chatId, buffer, filename, caption) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', clip(caption, CAPTION_LIMIT));
  form.append('photo', new Blob([buffer], { type: 'image/png' }), filename || 'card.png');
  return callApi('sendPhoto', form, { multipart: true });
}

async function sendResult(chatId, result) {
  if (result.image) return sendPhoto(chatId, result.image.buffer, result.image.filename, result.text);
  return sendMessage(chatId, result.text);
}

function parseCommand(text) {
  const match = COMMAND_PATTERN.exec(String(text || '').trim());
  if (!match) return null;
  return { command: match[1].toLowerCase(), mention: match[2] || null, args: (match[3] || '').trim() };
}

const LINK_FAILURES = {
  invalid_code: 'That link code is invalid or has expired. Generate a new one from TradeTally Integrations.',
  rate_limited: 'Too many link attempts. Wait a few minutes and try again.',
  linked_elsewhere: 'This Telegram account is already linked to a different TradeTally account. Send /unlink first, then use the new link.'
};

async function linkFromChat(code, message) {
  const outcome = await linkService.consumeLinkCode({
    platform: 'telegram',
    code,
    externalUserId: message.from.id,
    externalChatId: message.chat.id,
    externalUsername: message.from.username || null
  });
  if (!outcome.ok) return LINK_FAILURES[outcome.reason] || LINK_FAILURES.invalid_code;
  return `Linked to TradeTally. ${commands.helpText('telegram')}`;
}

/**
 * Handle one verified update. Returns a short outcome string for logs/tests.
 */
async function handleUpdate(update) {
  const cfg = telegramConfig();
  if (!cfg.enabled) return 'disabled';
  const message = update?.message;
  if (!message || typeof message.text !== 'string' || !message.chat || !message.from) return 'ignored';
  if (message.from.is_bot) return 'ignored';

  const parsed = parseCommand(message.text);
  const chatType = message.chat.type;

  if (chatType !== 'private') {
    // Groups: only commands explicitly addressed to this bot by a linked user
    // get a reply, and that reply never contains account data.
    if (!parsed || !parsed.mention || parsed.mention.toLowerCase() !== cfg.username.toLowerCase()) return 'ignored';
    if (chatType === 'channel') return 'ignored';
    if (!(await linkService.findLinkByExternal('telegram', message.from.id))) return 'ignored';
    await sendMessage(message.chat.id, `For privacy I only answer in a private chat: https://t.me/${cfg.username}`);
    return 'group_redirect';
  }

  // Private chat: the chat id equals the sender id. Anything else is ignored.
  if (String(message.chat.id) !== String(message.from.id)) return 'ignored';
  if (parsed && parsed.mention && parsed.mention.toLowerCase() !== cfg.username.toLowerCase()) return 'ignored';

  if (parsed && (parsed.command === 'start' || parsed.command === 'link') && parsed.args) {
    await sendMessage(message.chat.id, await linkFromChat(parsed.args.split(/\s+/)[0], message));
    return 'link_attempt';
  }

  const link = await linkService.findLinkByExternal('telegram', message.from.id);
  if (!link) {
    // A link whose account was deactivated does not resolve, but the chat
    // must still be able to /unlink it to link another account.
    if (parsed && parsed.command === 'unlink' && await linkService.unlinkExternal('telegram', message.from.id)) {
      await sendMessage(message.chat.id, commands.UNLINKED_TEXT);
      return 'command:unlink';
    }
    await sendMessage(message.chat.id, commands.notLinkedText('telegram'));
    return 'not_linked';
  }

  if (!parsed) {
    await sendMessage(message.chat.id, 'Send /help to see what I can do.');
    await clearDeliveryError(link);
    return 'hint';
  }

  let result;
  try {
    result = await commands.executeCommand(link, parsed.command, parsed.args, 'telegram');
  } catch (error) {
    console.error('[CHAT-BOTS] Telegram command failed:', parsed.command, error.message);
    result = { text: 'Something went wrong running that command. Try again in a minute.' };
  }
  await sendResult(message.chat.id, result);
  await clearDeliveryError(link);
  return `command:${parsed.command}`;
}

// A reply just reached the linked private chat (the same chat recaps and
// alerts use), so the bot is no longer blocked there.
async function clearDeliveryError(link) {
  if (!link.delivery_error) return;
  try {
    await linkService.setDeliveryError(link.id, null);
  } catch (error) {
    console.warn('[CHAT-BOTS] Could not clear Telegram delivery error:', error.message);
  }
}

// Commands shown in Telegram's menu (private chats only).
const BOT_COMMANDS = [
  { command: 'pnl', description: 'P&L summary: /pnl today, week or month' },
  { command: 'trades', description: 'Your last 5 closed trades' },
  { command: 'note', description: "Add text to today's journal entry" },
  { command: 'card', description: "Today's share card" },
  { command: 'help', description: 'List commands' },
  { command: 'unlink', description: 'Disconnect this chat from TradeTally' }
];

module.exports = {
  verifySecretHeader,
  callApi,
  sendMessage,
  sendPhoto,
  sendResult,
  parseCommand,
  handleUpdate,
  BOT_COMMANDS
};
