/**
 * Export sync routes (Google Sheets, Notion). Mount at /api/export-sync.
 *
 * - GET  /status                      session; { enabled: false } when unconfigured
 * - POST /:provider/connect           session + Pro; returns the provider auth URL
 * - GET  /:provider/callback          public (provider redirect); state identifies the user
 * - POST /:provider/sync              session + Pro; 202, runs in the background
 * - DELETE /:provider                 session; any tier, so lapsed users can revoke
 * - GET  /notion/pages                session + Pro; pages shared during auth
 * - POST /notion/setup { pageId }     session + Pro; create the database under a page
 */

const express = require('express');
const router = express.Router();
const exportSyncController = require('../controllers/exportSync.controller');
const { authenticate } = require('../middleware/auth');
const { requiresTier } = require('../middleware/tierAuth');
const { createRateLimiter } = require('../utils/rateLimit');

const exportSyncLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many export sync requests. Please try again later.'
});

const callbackLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many requests. Please try again later.'
});

// Express 5 has no inline regex params; the controller validates :provider.
router.get('/:provider/callback', callbackLimiter, exportSyncController.callback);

router.use(authenticate);

router.get('/status', exportSyncController.getStatus);
router.get('/notion/pages', requiresTier('pro'), exportSyncLimiter, exportSyncController.listNotionPages);
router.post('/notion/setup', requiresTier('pro'), exportSyncLimiter, exportSyncController.setupNotion);
router.post('/:provider/connect', requiresTier('pro'), exportSyncLimiter, exportSyncController.connect);
router.post('/:provider/sync', requiresTier('pro'), exportSyncLimiter, exportSyncController.syncNow);
router.delete('/:provider', exportSyncController.disconnect);

module.exports = router;
