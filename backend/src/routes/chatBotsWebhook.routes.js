// Public webhook endpoints for the Telegram and Discord bots.
//
// MOUNT BEFORE the global express.json() parser and before requireCsrf
// (see server.js):
//   app.use('/api/chat-bots/webhooks', require('./routes/chatBotsWebhook.routes'));
// Both handlers need the raw request body (Discord signs timestamp + raw body)
// and parse it themselves. No cookies or session auth are involved.
const express = require('express');
const { createRateLimiter } = require('../utils/rateLimit');
const { telegramConfig, discordConfig } = require('../services/chatBots/config');
const telegram = require('../services/chatBots/telegram');
const discord = require('../services/chatBots/discord');
const linkService = require('../services/chatBots/linkService');

function defaultDefer(task) {
  setImmediate(() => {
    Promise.resolve().then(task).catch((error) => {
      console.error('[CHAT-BOTS] Deferred task failed:', error.message);
    });
  });
}

function createRouter({ defer = defaultDefer } = {}) {
  const router = express.Router();

  // Provider IPs are shared by every sender, so this only caps floods; the
  // per-sender link-code limiter lives in linkService.
  const webhookLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 600,
    message: 'Too many webhook requests.'
  });

  router.post('/telegram',
    (req, res, next) => (telegramConfig().enabled ? next() : res.status(404).json({ error: 'Not found' })),
    webhookLimiter,
    (req, res, next) => {
      // Check the secret before reading or parsing the body.
      if (!telegram.verifySecretHeader(req.get('x-telegram-bot-api-secret-token'))) {
        return res.status(401).json({ error: 'invalid_secret' });
      }
      return next();
    },
    express.raw({ type: () => true, limit: '1mb' }),
    async (req, res) => {
      let update;
      try {
        update = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '');
      } catch (_) {
        return res.status(400).json({ error: 'invalid_json' });
      }
      if (!update || !Number.isInteger(update.update_id)) return res.sendStatus(200);
      try {
        // Telegram redelivers on any non-2xx; drop repeats so /note runs once.
        if (!(await linkService.markProcessed('telegram', update.update_id))) return res.sendStatus(200);
      } catch (error) {
        console.error('[CHAT-BOTS] Telegram dedupe failed:', error.message);
        return res.status(503).json({ error: 'unavailable' });
      }
      res.sendStatus(200);
      defer(() => telegram.handleUpdate(update));
      return undefined;
    });

  router.post('/discord',
    (req, res, next) => (discordConfig().enabled ? next() : res.status(404).json({ error: 'Not found' })),
    webhookLimiter,
    express.raw({ type: () => true, limit: '64kb' }),
    async (req, res) => {
      if (!discord.verifySignature(req.body, req.get('x-signature-ed25519'), req.get('x-signature-timestamp'))) {
        return res.status(401).json({ error: 'invalid_signature' });
      }
      let payload;
      try {
        payload = JSON.parse(req.body.toString('utf8'));
      } catch (_) {
        return res.status(400).json({ error: 'invalid_json' });
      }
      try {
        if (payload?.type === 2 && payload.id) {
          // A captured request replayed inside the signature window must not
          // run a command (such as /note) twice.
          if (!(await linkService.markProcessed('discord', payload.id))) {
            return res.json({ type: 4, data: { flags: discord.EPHEMERAL, content: 'Already handled.' } });
          }
        }
        const { response, followUp } = await discord.handleInteraction(payload);
        if (followUp) {
          // Start the followup only once the deferred response has been
          // written out ('close' covers an aborted connection).
          let started = false;
          const start = () => {
            if (started) return;
            started = true;
            defer(followUp);
          };
          res.once('finish', start);
          res.once('close', start);
        }
        res.json(response);
        return undefined;
      } catch (error) {
        console.error('[CHAT-BOTS] Discord interaction failed:', error.message);
        return res.json({ type: 4, data: { flags: discord.EPHEMERAL, content: 'Something went wrong. Try again in a minute.' } });
      }
    });

  return router;
}

const router = createRouter();
router.createRouter = createRouter;
module.exports = router;
