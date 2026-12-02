/**
 * Public trade-intake ingest: POST /api/trade-intake/in/:token
 *
 * Mount at /api/trade-intake/in BEFORE the global express.json() parser,
 * the global /api rate limiter and requireCsrf (see server.js):
 *   - it reads the raw body itself (express.text, 64 KB cap) so it accepts
 *     TradingView's text/plain bodies, returns {error, details} for bad JSON,
 *     and can verify HMAC signatures over the exact bytes;
 *   - TradingView sends every user's alerts from four shared IP addresses,
 *     so the global per-IP limiter would throttle all users together; this
 *     router limits per token instead, with a generous per-IP backstop;
 *   - callers have no cookies, so CSRF does not apply.
 *
 * The token in the path is redacted from req.originalUrl before anything
 * logs it (morgan reads originalUrl on finish).
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = rateLimit;
const { getClientIp } = require('../utils/clientIp');
const store = require('../services/tradeIntake/endpointStore');
const controller = require('../controllers/tradeIntake.controller');
const { MAX_BODY_BYTES } = require('../services/tradeIntake/payload');

const REDACTED_PATH = '/api/trade-intake/in/[redacted]';
const IP_BACKSTOP_PER_MINUTE = 300;

const router = express.Router();

function limiter({ max, keyGenerator, details, skip }) {
  return rateLimit({
    windowMs: 60 * 1000,
    max,
    keyGenerator,
    skip,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    handler: (req, res, _next, options) => {
      res.set('Retry-After', String(Math.ceil(options.windowMs / 1000)));
      res.status(429).json({ error: 'Too many requests', details });
    }
  });
}

// Backstop against floods before any database lookup. Generous because many
// users' TradingView alerts share the same source IPs.
const ipLimiter = limiter({
  max: IP_BACKSTOP_PER_MINUTE,
  keyGenerator: req => ipKeyGenerator(getClientIp(req)),
  skip: () => process.env.RATE_LIMIT_ENABLED === 'false',
  details: 'Too many requests from this address. Retry in a minute.'
});

// Per intake URL, keyed on the resolved endpoint id (not the raw path) so
// random token guesses cannot mint fresh buckets.
const tokenLimiter = limiter({
  max: controller.PER_TOKEN_PER_MINUTE,
  keyGenerator: req => `trade-intake:${req.intakeEndpoint.id}`,
  details: `This intake URL accepts at most ${controller.PER_TOKEN_PER_MINUTE} requests per minute. Batch items into one request (up to 50).`
});

function redactUrl(req, _res, next) {
  req.originalUrl = REDACTED_PATH;
  next();
}

async function resolveEndpoint(req, res, next) {
  try {
    const endpoint = await store.resolveToken(req.params.token);
    if (!endpoint) {
      return res.status(404).json({
        error: 'Not found',
        details: 'This trade intake URL is unknown or has been revoked.'
      });
    }
    req.intakeEndpoint = endpoint;
    // last_used_at is written by the controller once the delivery passes the
    // per-URL limit and signature check, not on every request.
    next();
  } catch (error) {
    console.error('[TRADE-INTAKE] Token lookup failed:', error.message);
    res.status(503).json({ error: 'Service unavailable', details: 'Retry later.' });
  }
}

// Read any content type as text: TradingView sends text/plain when the alert
// message is not valid JSON, and the handler parses it with clear errors.
const readBody = express.text({ type: () => true, limit: MAX_BODY_BYTES });

function bodyErrorHandler(error, req, res, next) {
  if (!req.intakeEndpoint || res.headersSent) return next(error);
  let status = 400;
  let message = 'Request body could not be read';
  let details = error.message;
  if (error.type === 'entity.too.large') {
    status = 413;
    message = 'Payload too large';
    details = `The body must be at most ${MAX_BODY_BYTES / 1024} KB. Split it into several requests.`;
  } else if (error.type === 'encoding.unsupported' || error.type === 'charset.unsupported') {
    status = 415;
    message = 'Unsupported encoding';
  }
  res.status(status).json({ error: message, details });
  store.recordDelivery(req.intakeEndpoint.user_id, { statusCode: status, errorMessage: message });
}

router.use(redactUrl);
router.post('/:token', ipLimiter, resolveEndpoint, tokenLimiter, readBody, controller.receive);
router.all('/:token', (req, res) => {
  res.set('Allow', 'POST');
  res.status(405).json({ error: 'Method not allowed', details: 'Send trades with POST.' });
});
router.use(bodyErrorHandler);

module.exports = router;
