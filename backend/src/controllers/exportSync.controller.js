/**
 * Export sync (Google Sheets, Notion) HTTP handlers.
 */

const config = require('../services/exportSync/config');
const exportSyncService = require('../services/exportSync/exportSyncService');
const { ExportSyncError, describeError } = require('../services/exportSync/http');
const logger = require('../utils/logger');

const NOTION_ID_PATTERN = /^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/;

const ERROR_STATUS = {
  not_configured: 404,
  not_connected: 404,
  not_active: 409,
  already_setup: 409,
  busy: 409,
  reauth_required: 409,
  invalid_page: 400,
  needs_setup: 400
};

function sendError(res, error, fallbackMessage) {
  if (error instanceof ExportSyncError && ERROR_STATUS[error.code]) {
    return res.status(ERROR_STATUS[error.code]).json({ success: false, error: error.message, code: error.code });
  }
  // describeError keeps request config (and its Authorization header) out of logs.
  logger.logError(`[EXPORT-SYNC] ${fallbackMessage}: ${describeError(error)}`);
  return res.status(502).json({ success: false, error: fallbackMessage });
}

function readProvider(req, res) {
  const { provider } = req.params;
  if (!config.PROVIDER_IDS.includes(provider) || !config.isProviderConfigured(provider)) {
    res.status(404).json({ success: false, error: 'Integration not found' });
    return null;
  }
  return provider;
}

const exportSyncController = {
  async getStatus(req, res, next) {
    try {
      res.json(await exportSyncService.getStatus(req.user.id));
    } catch (error) {
      next(error);
    }
  },

  async connect(req, res) {
    const provider = readProvider(req, res);
    if (!provider) return undefined;
    try {
      const { authUrl } = await exportSyncService.startConnect(req.user.id, provider);
      return res.json({ success: true, authUrl });
    } catch (error) {
      return sendError(res, error, 'Could not start the connection');
    }
  },

  // Public: the provider redirects the browser here. No session is assumed;
  // the stored state row identifies the user.
  async callback(req, res) {
    const { provider } = req.params;
    try {
      const { code, state, error } = req.query || {};
      const url = await exportSyncService.handleCallback(provider, {
        code: typeof code === 'string' ? code : undefined,
        state: typeof state === 'string' ? state : undefined,
        error: typeof error === 'string' ? error : undefined
      });
      return res.redirect(url);
    } catch (error) {
      logger.logError(`[EXPORT-SYNC] Callback failed: ${describeError(error)}`);
      return res.redirect(config.buildIntegrationsRedirect({ provider: config.PROVIDER_IDS.includes(provider) ? provider : undefined, error: 'oauth_failed' }));
    }
  },

  async syncNow(req, res) {
    const provider = readProvider(req, res);
    if (!provider) return undefined;
    try {
      await exportSyncService.requestSync(req.user.id, provider);
      return res.status(202).json({ success: true, queued: true });
    } catch (error) {
      return sendError(res, error, 'Could not start the sync');
    }
  },

  async disconnect(req, res) {
    const { provider } = req.params;
    if (!config.PROVIDER_IDS.includes(provider)) {
      return res.status(404).json({ success: false, error: 'Integration not found' });
    }
    try {
      const result = await exportSyncService.disconnect(req.user.id, provider);
      return res.json({ success: true, ...result });
    } catch (error) {
      return sendError(res, error, 'Could not disconnect');
    }
  },

  async listNotionPages(req, res) {
    if (!config.isProviderConfigured('notion')) {
      return res.status(404).json({ success: false, error: 'Integration not found' });
    }
    try {
      const pages = await exportSyncService.listNotionPages(req.user.id);
      return res.json({ success: true, pages });
    } catch (error) {
      return sendError(res, error, 'Could not load Notion pages');
    }
  },

  async setupNotion(req, res) {
    if (!config.isProviderConfigured('notion')) {
      return res.status(404).json({ success: false, error: 'Integration not found' });
    }
    const pageId = req.body?.pageId;
    if (typeof pageId !== 'string' || !NOTION_ID_PATTERN.test(pageId)) {
      return res.status(400).json({ success: false, error: 'pageId must be a Notion page id' });
    }
    try {
      const target = await exportSyncService.setupNotion(req.user.id, pageId);
      return res.json({ success: true, targetUrl: target?.targetUrl || null });
    } catch (error) {
      return sendError(res, error, 'Could not create the Notion database');
    }
  }
};

module.exports = exportSyncController;
