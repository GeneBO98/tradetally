/**
 * Wearable health data connections (Oura, WHOOP).
 * Mount at /api/wearables. Pro-only, matching /api/health.
 * Every provider is dark (404) unless its OAUTH env vars are configured.
 */
const express = require('express');
const router = express.Router();
const wearablesController = require('../controllers/wearables.controller');
const { authenticate } = require('../middleware/auth');
const { requiresTier } = require('../middleware/tierAuth');
const { createRateLimiter } = require('../utils/rateLimit');

const callbackLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many wearable connection attempts. Please try again later.'
});

const actionLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many wearable requests. Please try again later.',
  keyGenerator: (req) => `wearables:${req.user?.id || 'anonymous'}`
});

const { requireConfiguredProvider } = wearablesController;

router.get('/status', authenticate, wearablesController.getStatus);

// Provider redirect target. No session: the server-side state row identifies the user.
router.get('/:provider/callback', callbackLimiter, requireConfiguredProvider, wearablesController.callback);

router.post('/:provider/connect', authenticate, requiresTier('pro'), requireConfiguredProvider, actionLimiter, wearablesController.connect);
router.post('/:provider/sync', authenticate, requiresTier('pro'), requireConfiguredProvider, actionLimiter, wearablesController.syncNow);
router.delete('/:provider', authenticate, requireConfiguredProvider, actionLimiter, wearablesController.disconnect);

module.exports = router;
