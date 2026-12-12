const express = require('express');
const router = express.Router();
const notificationsController = require('../controllers/notifications.controller');
const { authenticate } = require('../middleware/auth');
const { sseAuthenticate } = require('../middleware/sseAuth');
const { requiresTier } = require('../middleware/tierAuth');

// SSE endpoint for real-time notifications (uses special auth for EventSource)
router.get('/stream', sseAuthenticate, requiresTier('pro'), notificationsController.subscribeToNotifications);

// All other routes require standard authentication
router.use(authenticate);

// A foreground import already shows a results modal. Acknowledge it before
// the background completion scan so a second notification isn't necessary.
router.post('/imports/:id/seen', async (req, res, next) => {
  try {
    await require('../config/database').query(`
      UPDATE import_logs SET result_seen_at=now()
      WHERE id=$1 AND user_id=$2 AND status='completed' AND result_seen_at IS NULL
    `, [req.params.id, req.user.id]);
    res.sendStatus(204);
  } catch (err) { next(err); }
});

// Basic notification routes — available to all tiers so free users can still
// see, read, and dismiss in-app notifications (achievements, comments, etc.)
router.get('/', notificationsController.getUserNotifications);
router.get('/unread-count', notificationsController.getUnreadCount);
router.post('/mark-read', notificationsController.markNotificationsAsRead);
router.post('/mark-all-read', notificationsController.markAllNotificationsAsRead);
router.delete('/', notificationsController.deleteNotifications);

// Pro-only routes (real-time SSE management and test sends)
router.get('/status', requiresTier('pro'), notificationsController.getConnectionStatus);
router.post('/test', requiresTier('pro'), notificationsController.sendTestNotification);

router.delete('/all', notificationsController.clearAllNotifications);

// Mobile push notification routes (remove pro tier requirement for basic functionality)
const mobileRouter = express.Router();
mobileRouter.use(authenticate);

// Device token management
mobileRouter.post('/device-token', notificationsController.registerDeviceToken);
mobileRouter.delete('/device-token', notificationsController.unregisterDeviceToken);

// Notification preferences
mobileRouter.get('/preferences', notificationsController.getNotificationPreferences);
mobileRouter.put('/preferences', notificationsController.updateNotificationPreferences);

// Test push notification
mobileRouter.post('/test-push', notificationsController.testPushNotification);

// Mount mobile routes
router.use('/', mobileRouter);

module.exports = router;
