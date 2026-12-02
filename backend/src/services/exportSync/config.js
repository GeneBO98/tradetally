/**
 * Export sync configuration (Google Sheets, Notion).
 *
 * Every provider is dark unless its three env vars are set AND the token
 * encryption key is usable: without BROKER_ENCRYPTION_KEY the OAuth callback
 * could not store tokens, so we never start a flow we cannot finish.
 */

const PROVIDERS = Object.freeze({
  google_sheets: {
    id: 'google_sheets',
    displayName: 'Google Sheets',
    // oauth_pending_states.provider is VARCHAR(32)
    stateProvider: 'export_google_sheets',
    env: {
      clientId: 'GOOGLE_SHEETS_CLIENT_ID',
      clientSecret: 'GOOGLE_SHEETS_CLIENT_SECRET',
      redirectUri: 'GOOGLE_SHEETS_REDIRECT_URI'
    }
  },
  notion: {
    id: 'notion',
    displayName: 'Notion',
    stateProvider: 'export_notion',
    env: {
      clientId: 'NOTION_CLIENT_ID',
      clientSecret: 'NOTION_CLIENT_SECRET',
      redirectUri: 'NOTION_REDIRECT_URI'
    }
  }
});

const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));

function encryptionReady() {
  const key = process.env.BROKER_ENCRYPTION_KEY;
  return Boolean(key && key.length >= 32);
}

function getProviderCredentials(provider) {
  const definition = PROVIDERS[provider];
  if (!definition) return null;
  return {
    clientId: process.env[definition.env.clientId] || '',
    clientSecret: process.env[definition.env.clientSecret] || '',
    redirectUri: process.env[definition.env.redirectUri] || ''
  };
}

function isProviderConfigured(provider) {
  const credentials = getProviderCredentials(provider);
  if (!credentials) return false;
  return Boolean(credentials.clientId && credentials.clientSecret && credentials.redirectUri && encryptionReady());
}

function configuredProviders() {
  return PROVIDER_IDS.filter(isProviderConfigured);
}

function isAnyProviderConfigured() {
  return configuredProviders().length > 0;
}

function getFrontendUrl() {
  return (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
}

function buildTradeUrl(tradeId) {
  const base = getFrontendUrl();
  return base ? `${base}/trades/${tradeId}` : null;
}

function buildIntegrationsRedirect(params = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  }
  const suffix = query.toString() ? `?${query.toString()}` : '';
  return `${getFrontendUrl()}/integrations${suffix}`;
}

function syncIntervalMinutes() {
  const value = Number(process.env.EXPORT_SYNC_INTERVAL_MINUTES);
  return Number.isFinite(value) && value >= 15 ? Math.floor(value) : 60;
}

module.exports = {
  PROVIDERS,
  PROVIDER_IDS,
  encryptionReady,
  getProviderCredentials,
  isProviderConfigured,
  configuredProviders,
  isAnyProviderConfigured,
  buildTradeUrl,
  buildIntegrationsRedirect,
  syncIntervalMinutes
};
