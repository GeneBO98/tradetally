const wearables = require('../services/wearables');
const config = require('../services/wearables/config');
const logger = require('../utils/logger');

function sendWearableError(res, error, fallbackMessage) {
  if (error instanceof wearables.WearableError) {
    return res.status(error.status).json({ success: false, error: error.code, message: error.message });
  }
  logger.logError(fallbackMessage, error);
  return res.status(500).json({ success: false, error: 'internal_error', message: fallbackMessage });
}

// Unknown or unconfigured providers look like missing routes.
function requireConfiguredProvider(req, res, next) {
  const { provider } = req.params;
  if (!config.PROVIDER_IDS.includes(provider) || !config.isProviderConfigured(provider)) {
    return res.status(404).json({ success: false, error: 'provider_unavailable', message: 'Not found' });
  }
  return next();
}

const wearablesController = {
  requireConfiguredProvider,

  // GET /api/wearables/status
  async getStatus(req, res) {
    try {
      const status = await wearables.getStatus(req.user.id);
      return res.json(status);
    } catch (error) {
      return sendWearableError(res, error, 'Failed to load wearable connections');
    }
  },

  // POST /api/wearables/:provider/connect
  async connect(req, res) {
    try {
      const authUrl = await wearables.startAuthorization(req.user.id, req.params.provider);
      return res.json({ success: true, authUrl });
    } catch (error) {
      return sendWearableError(res, error, 'Failed to start wearable connection');
    }
  },

  // GET /api/wearables/:provider/callback (unauthenticated; state-bound)
  async callback(req, res) {
    const { provider } = req.params;
    try {
      const result = await wearables.completeAuthorization(provider, req.query || {});
      if (result.connectionId) {
        // Backfill the last 30 days in the background; the redirect does not wait.
        wearables.syncConnection(result.connectionId).catch((error) => {
          console.error(`[WEARABLES] Initial backfill failed: ${error.message}`);
        });
      }
      return res.redirect(result.redirectUrl);
    } catch (error) {
      logger.logError('Wearable OAuth callback failed', error);
      const base = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
      const query = new URLSearchParams({ wearable_error: 'callback_failed', provider: String(provider || '') });
      return res.redirect(`${base}/integrations?${query.toString()}`);
    }
  },

  // POST /api/wearables/:provider/sync
  async syncNow(req, res) {
    try {
      const result = await wearables.syncForUser(req.user.id, req.params.provider);
      if (result.status === 'busy') {
        return res.status(409).json({ success: false, error: 'sync_in_progress', message: 'A sync is already running' });
      }
      if (result.status === 'reauth_required') {
        return res.status(409).json({ success: false, error: 'reauth_required', message: 'Reconnect this wearable to resume syncing' });
      }
      if (result.status !== 'success') {
        return res.status(502).json({ success: false, error: 'sync_failed', message: 'The provider sync failed. Try again later.' });
      }
      return res.json({
        success: true,
        summary: {
          inserted: result.inserted,
          updated: result.updated,
          skipped: result.skipped,
          correlatedTrades: result.correlatedTrades
        }
      });
    } catch (error) {
      return sendWearableError(res, error, 'Failed to sync wearable');
    }
  },

  // DELETE /api/wearables/:provider
  async disconnect(req, res) {
    try {
      const result = await wearables.disconnect(req.user.id, req.params.provider);
      if (!result.removed) {
        return res.status(404).json({ success: false, error: 'not_connected', message: 'This wearable is not connected' });
      }
      return res.json({ success: true, revoked: result.revoked });
    } catch (error) {
      return sendWearableError(res, error, 'Failed to disconnect wearable');
    }
  }
};

module.exports = wearablesController;
