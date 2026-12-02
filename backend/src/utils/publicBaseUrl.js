/**
 * Public origin of this instance as seen by the caller, e.g.
 * "https://tradetally.io".
 *
 * Used for every identifier that OAuth and MCP clients compare by string:
 * the authorization server issuer, the RFC 9207 `iss` response parameter,
 * the protected resource URL and the token audience check. They must all
 * come from this one function or clients reject the metadata.
 *
 * Behind the bundled nginx the Host header is the public host and
 * X-Forwarded-Proto carries the scheme. Any non-local host is assumed to be
 * served over https (same rule the OpenID discovery document always used).
 *
 * Both headers can be sent by the caller (nginx passes a client-supplied
 * X-Forwarded-Proto through), so the scheme is limited to http/https and the
 * host to a plain hostname or IP with an optional port. Never throws: the
 * result is interpolated into response headers.
 */

// Hosts that may stay on plain http: local development and the Docker
// gateway IP used by a co-located Discourse container. Compared exactly on
// the hostname, so "localhost.example.com" is not local.
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '172.27.0.1']);

// hostname (underscores allowed for Docker service names), IPv4 or
// bracketed IPv6, optional port. Nothing else (no userinfo, path, whitespace
// or control characters).
const HOST_PATTERN = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;

function hostnameOf(host) {
  return host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
}

function fallbackHost() {
  try {
    return process.env.FRONTEND_URL ? new URL(process.env.FRONTEND_URL).host.toLowerCase() : '';
  } catch {
    return '';
  }
}

function getPublicBaseUrl(req) {
  let host = String(req.get('host') || '').trim().toLowerCase();
  if (host && (host.length > 260 || !HOST_PATTERN.test(host))) {
    host = fallbackHost();
  }

  const forwardedProto = String(req.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  let protocol = forwardedProto || String(req.protocol || '').toLowerCase();
  if (protocol !== 'http' && protocol !== 'https') {
    protocol = 'http';
  }

  const isLocal = !host || LOCAL_HOSTNAMES.has(hostnameOf(host));
  if (!isLocal && protocol === 'http') {
    protocol = 'https';
  }

  return `${protocol}://${host}`;
}

module.exports = { getPublicBaseUrl };
