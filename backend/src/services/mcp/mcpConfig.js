const { getPublicBaseUrl } = require('../../utils/publicBaseUrl');

/**
 * Shared constants for the TradeTally remote MCP server.
 *
 * The MCP endpoint lives under /api so it passes through the bundled nginx
 * and the Vite dev proxy without new routing rules.
 */
const MCP_PATH = '/api/mcp';

// Scopes the read-only tools need. Advertised in the protected resource
// metadata and in the 401 challenge, and the default grant for MCP clients
// that do not ask for anything specific. accounts:read lets the model see
// account names so it can filter by account.
const MCP_SCOPES = Object.freeze(['trades:read', 'analytics:read', 'accounts:read']);

const SERVER_INFO = Object.freeze({
  name: 'tradetally',
  title: 'TradeTally',
  version: '1.0.0'
});

function isMcpEnabled() {
  return String(process.env.MCP_SERVER_ENABLED || '').toLowerCase() !== 'false';
}

function getMcpResourceUrl(req) {
  return `${getPublicBaseUrl(req)}${MCP_PATH}`;
}

function getProtectedResourceMetadataUrl(req) {
  return `${getPublicBaseUrl(req)}/.well-known/oauth-protected-resource${MCP_PATH}`;
}

/**
 * Normalize a resource identifier for comparison: lowercase scheme and host
 * (RFC 3986 6.2.2.1) and no trailing slash. Returns null for values that are
 * not absolute http(s) URIs or that carry a fragment.
 */
function canonicalizeResource(value) {
  if (typeof value !== 'string' || !value || value.length > 2000) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.hash || value.includes('#')) return null;
  if (url.username || url.password) return null;
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host.toLowerCase()}${path}${url.search}`;
}

function isMcpResource(req, value) {
  const candidate = canonicalizeResource(value);
  return Boolean(candidate && candidate === canonicalizeResource(getMcpResourceUrl(req)));
}

module.exports = {
  MCP_PATH,
  MCP_SCOPES,
  SERVER_INFO,
  canonicalizeResource,
  getMcpResourceUrl,
  getProtectedResourceMetadataUrl,
  isMcpEnabled,
  isMcpResource
};
