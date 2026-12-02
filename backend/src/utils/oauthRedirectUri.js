/**
 * Redirect URI rules for the OAuth authorization server.
 *
 * - Registered URIs are compared exactly (OAuth 2.1 section 2.3.1), except
 *   that a loopback http redirect matches on any port (RFC 8252 section 7.3).
 *   Native clients such as Claude Code and Cursor listen on an ephemeral
 *   port, and Claude Code registers both http://localhost/callback and
 *   http://127.0.0.1/callback (https://claude.com/docs/connectors/building/authentication).
 * - Self-registered (public) clients may only use https redirect URIs or
 *   loopback http ones, as the MCP authorization spec requires
 *   (https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations).
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const MAX_REDIRECT_URI_LENGTH = 2000;

function parseUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REDIRECT_URI_LENGTH) {
    return null;
  }
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || '').toLowerCase());
}

function isLoopbackHttpUri(value) {
  const url = parseUrl(value);
  return Boolean(url && url.protocol === 'http:' && isLoopbackHost(url.hostname));
}

/**
 * Loopback redirect over http or https. Any local program can listen there,
 * so the consent screen warns and consent is always asked. Port-agnostic
 * matching stays limited to http (isLoopbackHttpUri), as in RFC 8252.
 */
function isLoopbackUri(value) {
  const url = parseUrl(value);
  return Boolean(url && ['http:', 'https:'].includes(url.protocol) && isLoopbackHost(url.hostname));
}

/**
 * Whether a redirect URI is acceptable for a self-registered public client:
 * https (any host) or http on a loopback host, no fragment, no credentials.
 */
function isAllowedPublicClientRedirectUri(value) {
  const url = parseUrl(value);
  if (!url) return false;
  if (url.hash || value.includes('#')) return false;
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return Boolean(url.hostname);
  if (url.protocol === 'http:') return isLoopbackHost(url.hostname);
  return false;
}

/**
 * Exact string match, or for loopback http URIs a match on everything except
 * the port.
 */
function redirectUriMatches(registered, requested) {
  if (typeof registered !== 'string' || typeof requested !== 'string') return false;
  if (registered === requested) return true;

  if (!isLoopbackHttpUri(registered) || !isLoopbackHttpUri(requested)) return false;
  const a = new URL(registered);
  const b = new URL(requested);
  return a.protocol === b.protocol &&
    a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
    a.pathname === b.pathname &&
    a.search === b.search &&
    !b.hash;
}

function hostLabel(value) {
  const url = parseUrl(value);
  return url ? url.host : null;
}

module.exports = {
  MAX_REDIRECT_URI_LENGTH,
  hostLabel,
  isAllowedPublicClientRedirectUri,
  isLoopbackHost,
  isLoopbackHttpUri,
  isLoopbackUri,
  redirectUriMatches
};
