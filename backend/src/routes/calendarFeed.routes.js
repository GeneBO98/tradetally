/**
 * Calendar feed routes. Mount at /api/calendar-feed.
 *
 *   GET    /                 session: feed status and settings
 *   POST   /token            session: create or rotate the secret URL (returned once)
 *   DELETE /token            session: revoke the secret URL
 *   PUT    /settings         session: update feed settings
 *   GET    /:token.ics       public: the .ics feed (no cookies, no CSRF)
 *
 * The public route is declared without authenticate; never add a
 * router-level authenticate above it.
 */
const express = require('express');
const { authenticate } = require('../middleware/auth');
const { createRateLimiter } = require('../utils/rateLimit');
const calendarFeedController = require('../controllers/calendarFeed.controller');

const router = express.Router();
const REDACTED_FEED_PATH = '/api/calendar-feed/[redacted].ics';

// Calendar services (Google Calendar, Outlook) fetch every user's feed from
// a small pool of shared IPs, so the real limit is per feed. It is keyed on
// the feed the token resolved to (resolveFeed runs first), so unknown and
// malformed tokens get the plain 404 without creating a limiter entry.
const feedLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => `calendar-feed:${req.calendarFeed.user_id}`,
  message: 'Too many calendar feed requests. Please try again later.'
});

// Abuse backstop only (the per-feed limit is primary). Generous because one
// calendar-service IP can carry many users' feeds; 5000 per 15 minutes is
// about 5.5 requests a second, far above legitimate refresh traffic for a
// shared fetcher yet still caps a single-IP token-guessing flood.
// RATE_LIMIT_ENABLED=false turns it off like the global limiter.
const FEED_IP_BACKSTOP_PER_WINDOW = 5000;
const feedIpLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: FEED_IP_BACKSTOP_PER_WINDOW,
  skip: () => process.env.RATE_LIMIT_ENABLED === 'false',
  message: 'Too many calendar feed requests. Please try again later.'
});

const tokenWriteLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => `calendar-feed-token:${req.user.id}`,
  message: 'Too many calendar feed link changes. Please try again later.'
});

router.get('/', authenticate, calendarFeedController.getStatus);
router.post('/token', authenticate, tokenWriteLimiter, calendarFeedController.rotateToken);
router.delete('/token', authenticate, calendarFeedController.revokeToken);
router.put('/settings', authenticate, calendarFeedController.updateSettings);

// The path is the secret. Redact it from req.originalUrl before anything
// logs it (morgan reads originalUrl on finish); the
// raw URL may be percent-encoded, which pattern-based redaction can miss.
function redactFeedUrl(req, _res, next) {
  req.originalUrl = REDACTED_FEED_PATH;
  next();
}

router.get(
  '/:file',
  redactFeedUrl,
  feedIpLimiter,
  calendarFeedController.resolveFeed,
  feedLimiter,
  calendarFeedController.serveFeed
);

module.exports = router;
module.exports.FEED_IP_BACKSTOP_PER_WINDOW = FEED_IP_BACKSTOP_PER_WINDOW;
