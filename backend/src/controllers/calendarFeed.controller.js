const calendarFeedService = require('../services/calendarFeedService');
const calendarFeedEarningsScheduler = require('../services/calendarFeedEarningsScheduler');

const LOG_PREFIX = '[CALENDAR-FEED]';
const FEED_FILE_PATTERN = /^([a-f0-9]{64})\.ics$/;
// Calendar apps refresh on their own schedule (REFRESH-INTERVAL is 6h);
// a short private cache only absorbs bursts from one client.
const FEED_CACHE_SECONDS = 15 * 60;

// One response for malformed, unknown and revoked tokens so the endpoint
// cannot be used to tell them apart.
function sendNotFound(res) {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  return res.status(404).type('text/plain').send('Not found');
}

const calendarFeedController = {
  async getStatus(req, res, next) {
    try {
      res.json(await calendarFeedService.getStatus(req.user.id));
    } catch (error) {
      next(error);
    }
  },

  async rotateToken(req, res, next) {
    try {
      const result = await calendarFeedService.rotateToken(req.user.id);
      // First feed on this instance: fill the earnings window now rather
      // than at the next 12-hour run. Not awaited.
      calendarFeedEarningsScheduler.ensureFresh().catch(error => {
        console.warn(`${LOG_PREFIX} Earnings refresh check failed: ${error.message}`);
      });
      res.set('Cache-Control', 'no-store');
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  },

  async revokeToken(req, res, next) {
    try {
      res.json(await calendarFeedService.revokeToken(req.user.id));
    } catch (error) {
      next(error);
    }
  },

  async updateSettings(req, res, next) {
    try {
      const { status, error } = await calendarFeedService.updateSettings(req.user.id, req.body);
      if (error) {
        return res.status(400).json({ error });
      }
      res.json(status);
    } catch (error) {
      next(error);
    }
  },

  // Public, step 1: resolve <token>.ics to its feed (by token hash) before
  // the per-feed limiter, so the limit is keyed on a real feed and unknown or
  // malformed tokens never create limiter entries. Sets req.calendarFeed.
  async resolveFeed(req, res, next) {
    const match = FEED_FILE_PATTERN.exec(String(req.params.file || ''));
    if (!match) {
      return sendNotFound(res);
    }

    let row;
    try {
      row = await calendarFeedService.findFeedByToken(match[1]);
    } catch (error) {
      console.error(`${LOG_PREFIX} Token lookup failed: ${error.message}`);
      res.set('Retry-After', '300');
      return res.status(503).type('text/plain').send('Temporarily unavailable');
    }
    if (!row) {
      return sendNotFound(res);
    }
    req.calendarFeed = row;
    return next();
  },

  // Public, step 2: GET /api/calendar-feed/<token>.ics. No cookies, no session.
  async serveFeed(req, res) {
    const row = req.calendarFeed;
    if (!row) {
      return sendNotFound(res);
    }

    try {
      const body = await calendarFeedService.renderFeed(row);
      calendarFeedService.touchLastAccessed(row.user_id);
      res.set('Content-Type', 'text/calendar; charset=utf-8');
      res.set('Content-Disposition', 'inline; filename="tradetally.ics"');
      res.set('Cache-Control', `private, max-age=${FEED_CACHE_SECONDS}`);
      res.set('X-Robots-Tag', 'noindex, nofollow');
      res.set('Referrer-Policy', 'no-referrer');
      return res.status(200).send(body);
    } catch (error) {
      // 503 (not an empty calendar) so clients keep their last good copy.
      console.error(`${LOG_PREFIX} Feed render failed for user ${row.user_id}: ${error.message}`);
      res.set('Retry-After', '300');
      return res.status(503).type('text/plain').send('Temporarily unavailable');
    }
  }
};

module.exports = calendarFeedController;
