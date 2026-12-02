/**
 * Wearable provider configuration. A provider is enabled only when its OAuth
 * client id, secret and redirect URI are set and token encryption is
 * available (BROKER_ENCRYPTION_KEY). Otherwise it is completely dark.
 *
 * Garmin is intentionally absent: the Garmin Connect Developer Program
 * requires an approved business application for multi-user access, and its
 * self-serve Starter tier is push-only with no historical data.
 * https://developer.garmin.com/gc-developer-program/overview/
 */

const PROVIDERS = {
  oura: {
    id: 'oura',
    name: 'Oura',
    envPrefix: 'OURA'
  },
  whoop: {
    id: 'whoop',
    name: 'WHOOP',
    envPrefix: 'WHOOP'
  }
};

const PROVIDER_IDS = Object.keys(PROVIDERS);

function getProviderCredentials(providerId) {
  const provider = PROVIDERS[providerId];
  if (!provider) return null;
  const prefix = provider.envPrefix;
  return {
    clientId: process.env[`${prefix}_CLIENT_ID`] || '',
    clientSecret: process.env[`${prefix}_CLIENT_SECRET`] || '',
    redirectUri: process.env[`${prefix}_REDIRECT_URI`] || ''
  };
}

function encryptionAvailable() {
  const key = process.env.BROKER_ENCRYPTION_KEY || '';
  return key.length >= 32;
}

function isProviderConfigured(providerId) {
  const creds = getProviderCredentials(providerId);
  if (!creds) return false;
  return Boolean(creds.clientId && creds.clientSecret && creds.redirectUri && encryptionAvailable());
}

function getConfiguredProviders() {
  return PROVIDER_IDS.filter(isProviderConfigured);
}

function isAnyProviderConfigured() {
  return getConfiguredProviders().length > 0;
}

module.exports = {
  PROVIDERS,
  PROVIDER_IDS,
  getProviderCredentials,
  isProviderConfigured,
  getConfiguredProviders,
  isAnyProviderConfigured
};
