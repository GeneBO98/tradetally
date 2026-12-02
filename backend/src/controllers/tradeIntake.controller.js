/**
 * Trade-intake webhook: session management endpoints and the public ingest
 * handler. See docs/integrations/trade-intake-webhook.md.
 */
const TierService = require('../services/tierService');
const store = require('../services/tradeIntake/endpointStore');
const { processDelivery } = require('../services/tradeIntake/processor');
const {
  MAX_ITEMS,
  MAX_BODY_BYTES,
  IntakeValidationError,
  normalizeDelivery,
  parseBody
} = require('../services/tradeIntake/payload');

const INGEST_PATH = '/trade-intake/in/';
const PER_TOKEN_PER_MINUTE = 60;

function sendError(res, status, error, details) {
  return res.status(status).json(details === undefined ? { error } : { error, details });
}

async function userHasAccess(userId) {
  // getUserTier returns 'pro' for every user when billing is disabled (self-hosted).
  return (await TierService.getUserTier(userId)) === 'pro';
}

const tradeIntakeController = {
  async getStatus(req, res, next) {
    try {
      const [endpoint, tierAllowed] = await Promise.all([
        store.getEndpoint(req.user.id),
        userHasAccess(req.user.id)
      ]);
      res.json({
        enabled: true,
        tier_allowed: tierAllowed,
        endpoint: store.publicEndpoint(endpoint),
        ingest_path: INGEST_PATH,
        limits: {
          max_body_bytes: MAX_BODY_BYTES,
          max_items: MAX_ITEMS,
          requests_per_minute: PER_TOKEN_PER_MINUTE
        }
      });
    } catch (error) {
      next(error);
    }
  },

  /** Create or rotate the intake URL. The token is returned only here. */
  async createEndpoint(req, res, next) {
    try {
      const { token, endpoint } = await store.createOrRotate(req.user.id);
      console.log(`[TRADE-INTAKE] Intake URL ${endpoint.rotated_at ? 'rotated' : 'created'} for user ${req.user.id}`);
      res.status(201).json({
        token,
        path: `${INGEST_PATH}${token}`,
        endpoint: store.publicEndpoint(endpoint)
      });
    } catch (error) {
      next(error);
    }
  },

  async revokeEndpoint(req, res, next) {
    try {
      const revoked = await store.revoke(req.user.id);
      if (!revoked) return sendError(res, 404, 'Not found', 'No intake URL to revoke');
      console.log(`[TRADE-INTAKE] Intake URL revoked for user ${req.user.id}`);
      res.json({ revoked: true });
    } catch (error) {
      next(error);
    }
  },

  /** Create or replace the optional HMAC signing secret. Returned only here. */
  async createSigningSecret(req, res, next) {
    try {
      let secret;
      try {
        secret = await store.setSigningSecret(req.user.id);
      } catch (error) {
        if (/key|encrypt/i.test(error.message)) {
          console.error('[TRADE-INTAKE] Signing secret unavailable:', error.message);
          return sendError(res, 503, 'Signing secrets are unavailable', 'This server has no credential encryption key configured');
        }
        throw error;
      }
      if (!secret) return sendError(res, 404, 'Not found', 'Create an intake URL first');
      res.status(201).json({ secret });
    } catch (error) {
      next(error);
    }
  },

  async deleteSigningSecret(req, res, next) {
    try {
      const cleared = await store.clearSigningSecret(req.user.id);
      if (!cleared) return sendError(res, 404, 'Not found', 'No intake URL exists');
      res.json({ signing_enabled: false });
    } catch (error) {
      next(error);
    }
  },

  async listDeliveries(req, res, next) {
    try {
      const deliveries = await store.listDeliveries(req.user.id, req.query?.limit);
      res.json({ deliveries });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Public ingest. req.intakeEndpoint is set by the route's token resolver
   * and req.body is the raw text body (express.text, 64 KB cap).
   */
  async receive(req, res) {
    const startedAt = Date.now();
    const endpoint = req.intakeEndpoint;
    const userId = endpoint.user_id;
    const finish = (statusCode, body, delivery = {}) => {
      res.status(statusCode).json(body);
      store.recordDelivery(userId, {
        statusCode,
        durationMs: Date.now() - startedAt,
        ...delivery
      });
    };

    try {
      // Signature first: a caller without the signing secret learns nothing
      // about the account (such as its tier) and costs no tier lookup.
      const rawBody = typeof req.body === 'string' ? req.body : '';
      const signature = store.verifySignature(endpoint, req.headers, rawBody);
      if (!signature.ok) {
        return finish(401, { error: 'Invalid signature', details: signature.message }, { errorMessage: signature.message });
      }

      // "Last received" only moves for authenticated deliveries.
      store.touchEndpoint(endpoint.id).catch(error => {
        console.warn('[TRADE-INTAKE] Failed to update last_used_at:', error.message);
      });

      if (!(await userHasAccess(userId))) {
        const details = 'Trade intake requires a Pro subscription. Upgrade, or revoke this URL in TradeTally.';
        return finish(403, { error: 'Pro tier required', details }, { errorMessage: details });
      }

      let items;
      try {
        items = normalizeDelivery(parseBody(rawBody), { receivedAt: new Date(startedAt).toISOString() });
      } catch (error) {
        if (error instanceof IntakeValidationError) {
          return finish(400, { error: error.message, details: error.details }, { errorMessage: error.message });
        }
        throw error;
      }

      const outcome = await processDelivery(userId, items, { requestId: req.requestId || null });
      const allFailed = outcome.failed === items.length;
      const statusCode = allFailed ? 422 : 200;
      const body = {
        received: items.length,
        created: outcome.created,
        updated: outcome.updated,
        duplicates: outcome.duplicates,
        failed: outcome.failed,
        results: outcome.results
      };
      if (allFailed) {
        body.error = items.length === 1 ? outcome.results[0].error : 'No items could be saved';
        body.details = outcome.results.map(result => ({ index: result.index, message: result.error }));
      }
      return finish(statusCode, body, {
        itemCount: items.length,
        created: outcome.created,
        updated: outcome.updated,
        duplicates: outcome.duplicates,
        failed: outcome.failed,
        results: outcome.results,
        errorMessage: allFailed ? body.error : null
      });
    } catch (error) {
      console.error('[TRADE-INTAKE] Delivery failed:', error.message);
      const lockTimedOut = /lock timeout/i.test(error.message || '');
      const details = lockTimedOut
        ? 'Another delivery for this account is still being processed. Retry shortly.'
        : 'An unexpected error occurred. Retry later.';
      return finish(lockTimedOut ? 503 : 500, { error: 'Delivery not processed', details }, { errorMessage: details });
    }
  }
};

module.exports = tradeIntakeController;
module.exports.INGEST_PATH = INGEST_PATH;
module.exports.PER_TOKEN_PER_MINUTE = PER_TOKEN_PER_MINUTE;
