// Discord adapter: HTTP interactions endpoint (no gateway).
//
// Docs (verified Dec 2026):
// - Interactions overview / endpoint security (X-Signature-Ed25519,
//   X-Signature-Timestamp over timestamp + raw body, 401 on failure, PING):
//   https://docs.discord.com/developers/interactions/overview
// - Receiving and responding (types, callback types 1/4/5, EPHEMERAL = 1 << 6,
//   3 s initial deadline, 15 min token, PATCH /webhooks/{app}/{token}/messages/@original,
//   `member` in guilds vs `user` in DMs, `context` 0 GUILD / 1 BOT_DM / 2 PRIVATE_CHANNEL):
//   https://docs.discord.com/developers/interactions/receiving-and-responding
// - Application commands (PUT /applications/{id}/commands, integration_types,
//   contexts, option types): https://docs.discord.com/developers/interactions/application-commands
// - Integration types GUILD_INSTALL 0 / USER_INSTALL 1:
//   https://docs.discord.com/developers/resources/application
// - Create DM (POST /users/@me/channels {recipient_id}): https://docs.discord.com/developers/resources/user
// - Uploading files (multipart, files[n] + payload_json.attachments[].id = n),
//   User-Agent "DiscordBot ($url, $version)": https://docs.discord.com/developers/reference
//
// Privacy: every interaction response is ephemeral (flags 64). `/card
// share:True` (the user posting a card on purpose) still defers ephemerally;
// only once a card has rendered is it posted as a separate public followup
// (POST /webhooks/{app}/{token}), so not-linked, no-trade and error replies
// can never land in the channel. A followup sent "directly after" a deferred
// response edits the deferred message instead (and keeps its ephemeral flag),
// so the original is edited first.

const crypto = require('crypto');
const { discordConfig, appUrl } = require('./config');
const linkService = require('./linkService');
const commands = require('./commands');

const API = 'https://discord.com/api/v10';
const EPHEMERAL = 64;
const CONTENT_LIMIT = 2000;
const SIGNATURE_WINDOW_SECONDS = 300;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const INTERACTION = { PING: 1, APPLICATION_COMMAND: 2 };
// The webhook calls for an interaction can reach Discord before it has
// processed our HTTP deferred response, which answers 404 (Unknown Message /
// Unknown Webhook). Retry those a couple of times.
const timing = { webhookRetryDelaysMs: [250, 750] };
const CALLBACK = { PONG: 1, MESSAGE: 4, DEFERRED_MESSAGE: 5 };

function verifySignature(rawBody, signature, timestamp, publicKey = discordConfig().publicKey, nowSeconds = Date.now() / 1000) {
  if (!Buffer.isBuffer(rawBody)) return false;
  if (!/^[0-9a-f]{128}$/i.test(signature || '')) return false;
  if (!/^[0-9a-f]{64}$/i.test(publicKey || '')) return false;
  if (!/^\d{1,12}$/.test(timestamp || '')) return false;
  // Replay window: Discord signs the timestamp, so an old captured request
  // fails here even though its signature is valid.
  if (Math.abs(nowSeconds - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS) return false;
  try {
    const key = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, 'hex')]),
      format: 'der',
      type: 'spki'
    });
    return crypto.verify(null, Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]), key, Buffer.from(signature, 'hex'));
  } catch (_) {
    return false;
  }
}

async function rest(path, { method = 'GET', body, files, auth = true } = {}) {
  const { token } = discordConfig();
  const headers = { 'User-Agent': `DiscordBot (${appUrl()}, 1.0)` };
  if (auth) headers.Authorization = `Bot ${token}`;
  let payload;
  if (files && files.length > 0) {
    const form = new FormData();
    form.append('payload_json', JSON.stringify({
      ...body,
      attachments: files.map((file, index) => ({ id: index, filename: file.filename }))
    }));
    files.forEach((file, index) => {
      form.append(`files[${index}]`, new Blob([file.buffer], { type: file.contentType || 'image/png' }), file.filename);
    });
    payload = form;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${API}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(15000) });
  if (!response.ok) {
    let code = null;
    let retryAfter = null;
    try {
      const data = await response.json();
      code = data?.code ?? null;
      retryAfter = Number(data?.retry_after);
    } catch (_) { /* no body */ }
    const error = new Error(`discord_request_failed: ${response.status}${code ? ` code ${code}` : ''}`);
    error.status = response.status;
    error.code = code;
    if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000;
    // 50007: Cannot send messages to this user; 403 in general means the DM is not allowed.
    error.blocked = response.status === 403 || code === 50007;
    throw error;
  }
  return response.status === 204 ? null : response.json();
}

function escapeMarkdown(text) {
  return String(text || '').replace(/([\\*_~`|>])/g, '\\$1');
}

function messageBody(text) {
  const content = escapeMarkdown(text);
  return {
    content: content.length > CONTENT_LIMIT ? `${content.slice(0, CONTENT_LIMIT - 1)}…` : content,
    allowed_mentions: { parse: [] }
  };
}

function files(result) {
  return result.image ? [{ buffer: result.image.buffer, filename: result.image.filename }] : undefined;
}

async function interactionWebhook(path, options) {
  const delays = timing.webhookRetryDelaysMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rest(path, { ...options, auth: false });
    } catch (error) {
      if (error.status !== 404 || attempt >= delays.length) throw error;
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }
}

async function editOriginal(interactionToken, result) {
  const { applicationId } = discordConfig();
  return interactionWebhook(`/webhooks/${applicationId}/${interactionToken}/messages/@original`, {
    method: 'PATCH',
    body: messageBody(result.text),
    files: files(result)
  });
}

// Public followup message (no EPHEMERAL flag). Only valid after the original
// deferred response has been edited.
async function createFollowup(interactionToken, result) {
  const { applicationId } = discordConfig();
  return interactionWebhook(`/webhooks/${applicationId}/${interactionToken}`, {
    method: 'POST',
    body: messageBody(result.text),
    files: files(result)
  });
}

function interactionUser(payload) {
  return payload?.user || payload?.member?.user || null;
}

function optionValue(payload, name) {
  const option = (payload?.data?.options || []).find(o => o.name === name);
  return option ? option.value : undefined;
}

function ephemeral(text) {
  return { type: CALLBACK.MESSAGE, data: { ...messageBody(text), flags: EPHEMERAL } };
}

const LINK_FAILURES = {
  invalid_code: 'That link code is invalid or has expired. Generate a new one from TradeTally Integrations.',
  rate_limited: 'Too many link attempts. Wait a few minutes and try again.',
  linked_elsewhere: 'This Discord account is already linked to a different TradeTally account. Run /unlink first, then use the new code.'
};

const DATA_COMMANDS = new Set(['pnl', 'trades', 'note', 'card', 'unlink']);

/**
 * Handle a verified interaction payload.
 * Returns { response, followUp } where response is sent as the HTTP body
 * (within Discord's 3 s deadline) and followUp, when present, is an async
 * function to run after the response has been sent.
 */
async function handleInteraction(payload) {
  const cfg = discordConfig();
  if (payload?.type === INTERACTION.PING) return { response: { type: CALLBACK.PONG } };
  if (!cfg.enabled || String(payload?.application_id) !== cfg.applicationId) {
    return { response: ephemeral('This command is unavailable.') };
  }
  if (payload.type !== INTERACTION.APPLICATION_COMMAND) {
    return { response: ephemeral('Unsupported interaction.') };
  }

  const user = interactionUser(payload);
  const name = String(payload.data?.name || '').toLowerCase();
  if (!user?.id || user.bot) return { response: ephemeral('Unsupported interaction.') };

  if (name === 'help') {
    return { response: ephemeral(commands.helpText('discord')) };
  }

  if (name === 'link') {
    const outcome = await linkService.consumeLinkCode({
      platform: 'discord',
      code: optionValue(payload, 'code'),
      externalUserId: user.id,
      // In the bot DM, the channel is the DM channel used for recaps.
      externalChatId: payload.context === 1 ? payload.channel_id : null,
      externalUsername: user.username || null
    });
    if (!outcome.ok) return { response: ephemeral(LINK_FAILURES[outcome.reason] || LINK_FAILURES.invalid_code) };
    return { response: ephemeral(`Linked to TradeTally. ${commands.helpText('discord')}`) };
  }

  if (!DATA_COMMANDS.has(name)) {
    return { response: ephemeral(`Unknown command. ${commands.helpText('discord')}`) };
  }

  // The deferred response is always ephemeral. Only a rendered card for an
  // explicit `/card share:True` is posted publicly, as a separate followup.
  const isPublicShare = name === 'card' && optionValue(payload, 'share') === true;
  const response = { type: CALLBACK.DEFERRED_MESSAGE, data: { flags: EPHEMERAL } };

  const followUp = async () => {
    let result;
    try {
      const link = await linkService.findLinkByExternal('discord', user.id);
      if (!link) {
        // A deactivated account's link does not resolve but can be removed.
        const removed = name === 'unlink' && await linkService.unlinkExternal('discord', user.id);
        result = { text: removed ? commands.UNLINKED_TEXT : commands.notLinkedText('discord') };
      } else {
        let args = '';
        if (name === 'pnl') args = optionValue(payload, 'period') || '';
        if (name === 'note') args = optionValue(payload, 'text') || '';
        if (name === 'card') args = isPublicShare ? 'share' : '';
        result = await commands.executeCommand(link, name, args, 'discord');
      }
    } catch (error) {
      console.error('[CHAT-BOTS] Discord command failed:', name, error.message);
      result = { text: 'Something went wrong running that command. Try again in a minute.' };
    }
    try {
      if (isPublicShare && result.image && result.public) {
        await editOriginal(payload.token, { text: 'Posting your card in this channel.' });
        try {
          await createFollowup(payload.token, result);
        } catch (error) {
          console.error('[CHAT-BOTS] Discord card post failed:', error.message);
          await editOriginal(payload.token, { text: 'Could not post the card in this channel. Try again in a minute.' });
        }
      } else {
        await editOriginal(payload.token, result);
      }
    } catch (error) {
      console.error('[CHAT-BOTS] Discord follow-up failed:', error.message);
    }
  };

  return { response, followUp };
}

async function ensureDmChannel(link) {
  if (link.external_chat_id) return link.external_chat_id;
  const channel = await rest('/users/@me/channels', { method: 'POST', body: { recipient_id: String(link.external_user_id) } });
  // The link may have been moved to another Discord account while the DM was
  // opening; then this channel belongs to the old account and must not be
  // stored or used.
  if (!(await linkService.setChatId(link.id, channel.id, link.external_user_id))) {
    throw new Error('discord_link_changed');
  }
  return channel.id;
}

async function sendDirect(link, result) {
  const channelId = await ensureDmChannel(link);
  return rest(`/channels/${channelId}/messages`, { method: 'POST', body: messageBody(result.text), files: files(result) });
}

// Global slash commands. Installable to servers and to user accounts, usable
// in servers, the bot DM and other DMs (user installs).
const COMMAND_CONTEXTS = [0, 1, 2];
const INTEGRATION_TYPES = [0, 1];

function commandDefinitions() {
  const base = { type: 1, integration_types: INTEGRATION_TYPES, contexts: COMMAND_CONTEXTS };
  return [
    {
      ...base,
      name: 'link',
      description: 'Link this Discord account to TradeTally',
      options: [{ type: 3, name: 'code', description: 'Code from TradeTally Integrations', required: true, min_length: 43, max_length: 43 }]
    },
    {
      ...base,
      name: 'pnl',
      description: 'Your P&L summary (only you can see it)',
      options: [{
        type: 3,
        name: 'period',
        description: 'Period',
        required: false,
        choices: [
          { name: 'today', value: 'today' },
          { name: 'week', value: 'week' },
          { name: 'month', value: 'month' }
        ]
      }]
    },
    { ...base, name: 'trades', description: 'Your last 5 closed trades (only you can see them)' },
    {
      ...base,
      name: 'note',
      description: "Add text to today's journal entry",
      options: [{ type: 3, name: 'text', description: 'Note text', required: true, max_length: commands.NOTE_MAX_LENGTH }]
    },
    {
      ...base,
      name: 'card',
      description: "Today's share card (only you see it unless you choose share)",
      options: [{ type: 5, name: 'share', description: 'Post the card in this channel for everyone to see', required: false }]
    },
    { ...base, name: 'help', description: 'List TradeTally commands' },
    { ...base, name: 'unlink', description: 'Disconnect this Discord account from TradeTally' }
  ];
}

function installUrl() {
  const { applicationId } = discordConfig();
  if (!applicationId) return null;
  return `https://discord.com/oauth2/authorize?client_id=${applicationId}&integration_type=1&scope=applications.commands`;
}

module.exports = {
  verifySignature,
  handleInteraction,
  rest,
  editOriginal,
  createFollowup,
  sendDirect,
  commandDefinitions,
  installUrl,
  escapeMarkdown,
  EPHEMERAL,
  SIGNATURE_WINDOW_SECONDS,
  timing
};
