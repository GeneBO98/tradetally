/**
 * Registry of "credential" brokers: providers that connect with API keys or
 * other user-entered secrets rather than a redirect OAuth flow, and store
 * them as one encrypted JSON bundle in broker_connections.api_credentials
 * (migration 923).
 *
 * Adding a provider:
 *   1. Write services/brokerSync/<provider>Service.js exporting an instance
 *      that extends OAuthBrokerBase (syncFillHistory imports fills as
 *      position cycles; see positionCycles.js) and
 *      implements the contract below.
 *   2. Add its broker_type to the CHECK constraint (new migration) and to
 *      PROVIDER_MODULES here.
 *
 * Provider contract:
 *   descriptor: {
 *     brokerType, displayName, category: 'futures'|'forex'|'crypto'|'stocks',
 *     abbrev?,                       // two-letter tile label, e.g. 'PX'
 *     tagline?,                      // one line under the name, e.g. 'TopstepX and other ProjectX firms'
 *     docsUrl,                       // where users create their key
 *     credentialFields: [{ key, label, type: 'text'|'password'|'textarea'|'select',
 *                          required, help?, options?: [{ value, label }] }],
 *     environments?: [{ value, label }],   // omit when the provider has one
 *     setupSteps?: [string],               // short how-to shown in the form
 *   }
 *   isEnabled(): boolean            // false hides the provider (e.g. missing
 *                                   // server env such as a partner key)
 *   validateCredentials(credentials, environment) ->
 *     { valid, message, accountId?, accountLabel?, metadata?, credentials? }
 *     `credentials`, when returned, replaces what gets stored (e.g. to add a
 *     session/refresh token obtained during validation).
 *   syncTrades(connection, { startDate, endDate, syncLogId, importLimit })
 *     connection.apiCredentials holds the decrypted bundle. Providers that
 *     rotate tokens call BrokerConnection.updateApiCredentials(id, bundle).
 */

const PROVIDER_MODULES = {
  projectx: './projectxService',
  tradelocker: './tradelockerService',
  coinbase: './coinbaseService',
  kraken: './krakenService',
  hyperliquid: './hyperliquidService',
  tastytrade: './tastytradeService',
  etrade: './etradeService',
  tradezero: './tradezeroService'
};

const loaded = new Map();

function loadProvider(brokerType) {
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_MODULES, brokerType)) return null;
  if (loaded.has(brokerType)) return loaded.get(brokerType);
  let provider = null;
  try {
    provider = require(PROVIDER_MODULES[brokerType]);
  } catch (error) {
    // A provider that was researched but not built has no module yet.
    if (error.code !== 'MODULE_NOT_FOUND' || !String(error.message).includes(PROVIDER_MODULES[brokerType].slice(2))) {
      throw error;
    }
    provider = null;
  }
  loaded.set(brokerType, provider);
  return provider;
}

function isCredentialBroker(brokerType) {
  return Object.prototype.hasOwnProperty.call(PROVIDER_MODULES, brokerType);
}

function getProvider(brokerType) {
  const provider = loadProvider(brokerType);
  if (!provider) return null;
  if (typeof provider.isEnabled === 'function' && !provider.isEnabled()) return null;
  return provider;
}

// Providers whose descriptor names a custom `connectFlow` (e.g. E*TRADE's
// OAuth 1.0a verifier flow) cannot be connected through the generic
// credential form; they stay unlisted until that flow has its own UI.
function usesGenericForm(provider) {
  return !provider.descriptor?.connectFlow;
}

function listEnabledDescriptors() {
  return Object.keys(PROVIDER_MODULES)
    .map(getProvider)
    .filter(provider => provider && usesGenericForm(provider))
    .map(provider => provider.descriptor);
}

/**
 * Keep only the declared credential fields, trimmed, and report missing
 * required ones. Unknown keys are dropped so the stored bundle never holds
 * arbitrary client input.
 */
function sanitizeCredentials(descriptor, input = {}) {
  const credentials = {};
  const missing = [];
  for (const field of descriptor.credentialFields || []) {
    const raw = input[field.key];
    const value = typeof raw === 'string' ? raw.trim() : raw;
    if (value === undefined || value === null || value === '') {
      if (field.required) missing.push(field.label || field.key);
      continue;
    }
    if (typeof value !== 'string' || value.length > 8192) {
      missing.push(field.label || field.key);
      continue;
    }
    if (field.type === 'select' && Array.isArray(field.options)
      && !field.options.some(option => option.value === value)) {
      missing.push(field.label || field.key);
      continue;
    }
    credentials[field.key] = value;
  }
  return { credentials, missing };
}

module.exports = {
  PROVIDER_MODULES,
  usesGenericForm,
  isCredentialBroker,
  getProvider,
  listEnabledDescriptors,
  sanitizeCredentials
};
