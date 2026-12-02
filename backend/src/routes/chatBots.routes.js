// Session routes for the Telegram/Discord bot integration (Integrations page).
// Mount at /api/chat-bots in the normal position (after express.json and CSRF).
const express = require('express');
const { authenticate } = require('../middleware/auth');
const { sendProTierRequired } = require('../middleware/tierAuth');
const { createRateLimiter } = require('../utils/rateLimit');
const TierService = require('../services/tierService');
const { anyEnabled, isPlatformEnabled, telegramConfig, PLATFORMS } = require('../services/chatBots/config');
const linkService = require('../services/chatBots/linkService');
const discord = require('../services/chatBots/discord');
const notifications = require('../services/chatBots/notifications');

const router = express.Router();

const linkCodeLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => String(req.user.id),
  message: 'Too many link codes requested. Please try again later.'
});

function serializeLink(link) {
  if (!link) return null;
  return {
    username: link.external_username || null,
    linkedAt: link.linked_at,
    recapEnabled: Boolean(link.recap_enabled),
    recapTime: String(link.recap_time || '16:15').slice(0, 5),
    tradeAlertsEnabled: Boolean(link.trade_alerts_enabled),
    deliveryError: link.delivery_error || null
  };
}

function requirePlatform(req, res, next) {
  const { platform } = req.params;
  if (!PLATFORMS.includes(platform) || !isPlatformEnabled(platform)) {
    return res.status(404).json({ error: 'Not found' });
  }
  return next();
}

router.use(authenticate);
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

router.get('/status', async (req, res, next) => {
  try {
    if (!anyEnabled()) return res.json({ enabled: false });
    const [links, isPro] = await Promise.all([
      linkService.listLinks(req.user.id),
      TierService.isProUser(req.user.id)
    ]);
    const byPlatform = Object.fromEntries(links.map(l => [l.platform, l]));
    const platforms = {};
    if (isPlatformEnabled('telegram')) {
      platforms.telegram = {
        enabled: true,
        botUsername: telegramConfig().username,
        link: serializeLink(byPlatform.telegram)
      };
    }
    if (isPlatformEnabled('discord')) {
      platforms.discord = {
        enabled: true,
        installUrl: discord.installUrl(),
        link: serializeLink(byPlatform.discord)
      };
    }
    return res.json({ enabled: true, tradeAlertsAvailable: isPro, timezone: req.user.timezone || 'UTC', platforms });
  } catch (error) {
    return next(error);
  }
});

router.post('/:platform/link-code', requirePlatform, linkCodeLimiter, async (req, res, next) => {
  try {
    const { platform } = req.params;
    const { code, expiresAt } = await linkService.issueLinkCode(req.user.id, platform);
    const body = { expiresAt };
    if (platform === 'telegram') {
      body.deepLink = `https://t.me/${telegramConfig().username}?start=${code}`;
    } else {
      body.code = code;
      body.command = `/link code:${code}`;
      body.installUrl = discord.installUrl();
    }
    return res.status(201).json(body);
  } catch (error) {
    return next(error);
  }
});

router.put('/:platform/settings', requirePlatform, async (req, res, next) => {
  try {
    const { platform } = req.params;
    const { recapEnabled, recapTime, tradeAlertsEnabled } = req.body || {};
    if (recapEnabled !== undefined && typeof recapEnabled !== 'boolean') {
      return res.status(400).json({ error: 'recapEnabled must be a boolean' });
    }
    if (tradeAlertsEnabled !== undefined && typeof tradeAlertsEnabled !== 'boolean') {
      return res.status(400).json({ error: 'tradeAlertsEnabled must be a boolean' });
    }
    if (tradeAlertsEnabled === true && !(await TierService.isProUser(req.user.id))) {
      return sendProTierRequired(res, 'free', 'Trade-closed alerts require a Pro subscription');
    }
    const link = await linkService.updateSettings(req.user.id, platform, { recapEnabled, recapTime, tradeAlertsEnabled });
    if (!link) return res.status(404).json({ error: 'Not linked' });
    return res.json({ link: serializeLink(link) });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    return next(error);
  }
});

router.delete('/:platform', requirePlatform, async (req, res, next) => {
  try {
    const removed = await linkService.unlinkUser(req.user.id, req.params.platform);
    if (!removed) return res.status(404).json({ error: 'Not linked' });
    // Tell the chat it was disconnected (best effort, never blocks the response).
    notifications.deliver(removed, { text: 'This chat was disconnected from TradeTally from the app.' }).catch(() => {});
    return res.json({ success: true });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
