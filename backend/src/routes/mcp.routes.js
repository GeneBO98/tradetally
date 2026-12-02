/**
 * Remote MCP server (Streamable HTTP) at /api/mcp.
 *
 * Mount BEFORE the global express.json(), skipRateLimit and requireCsrf
 * middleware in server.js (next to the support webhook routers):
 *
 *   app.use('/api/mcp', require('./routes/mcp.routes'));
 *
 * This router parses its own JSON (so malformed bodies become JSON-RPC parse
 * errors), ignores cookies on the MCP endpoint, and rate limits per
 * credential instead of per IP: AI providers call from shared egress ranges.
 */
const express = require('express');
const { authenticate: sessionAuthenticate } = require('../middleware/auth');
const { createRateLimiter } = require('../utils/rateLimit');
const { getClientIp } = require('../utils/clientIp');
const mcpController = require('../controllers/mcp.controller');

const router = express.Router();

const positiveInt = (value, fallback) => {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

// Coarse per-IP guard ahead of credential checks (each check may cost a
// bcrypt comparison). Generous because many users share a provider's egress.
const ipLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: positiveInt(process.env.MCP_IP_RATE_LIMIT_MAX, 600),
  message: 'Too many MCP requests from this address, please slow down.',
  keyGenerator: req => `mcp-ip:${getClientIp(req)}`
});

// Per-credential limit once the caller is known.
const callerLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: positiveInt(process.env.MCP_RATE_LIMIT_MAX, 120),
  message: 'Too many MCP requests, please slow down.',
  keyGenerator: req => {
    const identity = req.mcpIdentity || {};
    return `mcp-user:${identity.user?.id || identity.credentialId || getClientIp(req)}`;
  }
});

const jsonBody = express.json({ limit: '256kb' });

// Card data for the settings page (normal session auth). This router sits
// ahead of the global /api limiter, so it needs its own.
router.get('/info', ipLimiter, sessionAuthenticate, mcpController.info);

router.post(
  '/',
  mcpController.disabled,
  mcpController.validateOrigin,
  ipLimiter,
  mcpController.authenticate,
  callerLimiter,
  jsonBody,
  mcpController.post
);

// Modern Streamable HTTP has no GET stream and no sessions.
router.get('/', mcpController.disabled, mcpController.methodNotAllowed);
router.delete('/', mcpController.disabled, mcpController.methodNotAllowed);

router.use(mcpController.bodyErrorHandler);

module.exports = router;
