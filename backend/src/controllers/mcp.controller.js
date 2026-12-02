/**
 * HTTP layer for the TradeTally remote MCP server.
 *
 * Specs:
 *   https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
 *   https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
 *   https://www.rfc-editor.org/rfc/rfc9728 (OAuth 2.0 Protected Resource Metadata)
 *   https://www.rfc-editor.org/rfc/rfc6750#section-3 (WWW-Authenticate for Bearer)
 */
const TierService = require('../services/tierService');
const { authenticateMcpRequest } = require('../services/mcp/mcpAuth');
const { handleMessage, rpcError, ERROR } = require('../services/mcp/mcpProtocol');
const mcpTools = require('../services/mcp/mcpTools');
const {
  MCP_SCOPES,
  getMcpResourceUrl,
  getProtectedResourceMetadataUrl,
  isMcpEnabled
} = require('../services/mcp/mcpConfig');
const { getPublicBaseUrl } = require('../utils/publicBaseUrl');

function quoteParam(value) {
  // Header values may not carry control characters; res.set would throw.
  return `"${String(value).replace(/["\\\u0000-\u001f\u007f]/g, '')}"`;
}

function bearerChallenge(req, { error, description, scope } = {}) {
  const params = [];
  if (error) params.push(`error=${quoteParam(error)}`);
  if (description) params.push(`error_description=${quoteParam(description)}`);
  params.push(`scope=${quoteParam(scope || MCP_SCOPES.join(' '))}`);
  params.push(`resource_metadata=${quoteParam(getProtectedResourceMetadataUrl(req))}`);
  return `Bearer ${params.join(', ')}`;
}

function allowedOrigins() {
  const origins = new Set();
  const add = value => {
    if (!value) return;
    try {
      origins.add(new URL(value.trim()).origin);
    } catch {
      // ignore malformed entries
    }
  };
  add(process.env.FRONTEND_URL);
  (process.env.CORS_ORIGINS || '').split(',').forEach(add);
  return origins;
}

/**
 * DNS-rebinding guard (Streamable HTTP "Security & Endpoint"): a present but
 * unknown Origin gets 403. Server-side MCP clients send no Origin at all.
 */
function validateOrigin(req, res, next) {
  const origin = req.get('origin');
  if (!origin || allowedOrigins().has(origin)) return next();
  return res.status(403).json(rpcError(null, ERROR.INVALID_REQUEST, 'Origin not allowed'));
}

function disabled(req, res, next) {
  if (isMcpEnabled()) return next();
  return res.status(404).json({ error: 'not_found' });
}

/** Bearer auth. Attaches req.mcpIdentity or answers 401/503. */
async function authenticate(req, res, next) {
  const auth = await authenticateMcpRequest(req);
  if (auth.ok) {
    req.mcpIdentity = auth.identity;
    return next();
  }
  if (auth.status === 503) {
    res.set('Retry-After', '5');
    return res.status(503).json(rpcError(null, ERROR.INTERNAL, auth.description));
  }
  res.set('WWW-Authenticate', bearerChallenge(req, {
    error: auth.error || undefined,
    description: auth.error ? auth.description : undefined
  }));
  return res.status(401).json(rpcError(null, ERROR.INVALID_REQUEST, auth.description || 'Authentication required'));
}

async function post(req, res) {
  const getHeader = name => {
    const value = req.get(name);
    return typeof value === 'string' ? value.trim() : undefined;
  };

  let outcome;
  try {
    outcome = await handleMessage({
      message: req.body,
      getHeader,
      identity: req.mcpIdentity
    });
  } catch (error) {
    console.error('[MCP] Request handling failed:', error.message);
    const id = req.body && (typeof req.body.id === 'string' || Number.isInteger(req.body.id)) ? req.body.id : null;
    return res.status(500).json(rpcError(id, ERROR.INTERNAL, 'Internal error'));
  }

  res.set('Cache-Control', 'no-store');
  if (outcome.insufficientScope) {
    // Ask for the full MCP scope set so a step-up re-authorization never
    // narrows what the client already had.
    res.set('WWW-Authenticate', bearerChallenge(req, {
      error: 'insufficient_scope',
      description: `This tool needs the ${outcome.insufficientScope} scope`
    }));
  }
  if (outcome.body === null) {
    return res.status(outcome.status).end();
  }
  return res.status(outcome.status).json(outcome.body);
}

function methodNotAllowed(req, res) {
  res.set('Allow', 'POST');
  return res.status(405).json(rpcError(null, ERROR.INVALID_REQUEST, 'Method not allowed. Send JSON-RPC messages with POST.'));
}

/** express.json errors inside this router become JSON-RPC parse errors. */
// eslint-disable-next-line no-unused-vars
function bodyErrorHandler(err, req, res, next) {
  if (err.type === 'entity.too.large') {
    return res.status(413).json(rpcError(null, ERROR.INVALID_REQUEST, 'Request body too large'));
  }
  if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json(rpcError(null, ERROR.PARSE, 'Parse error'));
  }
  console.error('[MCP] Request failed:', err.message);
  return res.status(500).json(rpcError(null, ERROR.INTERNAL, 'Internal error'));
}

/**
 * GET /.well-known/oauth-protected-resource[/api/mcp]
 * RFC 9728 metadata for the MCP endpoint.
 */
function protectedResourceMetadata(req, res) {
  if (!isMcpEnabled()) {
    return res.status(404).json({ error: 'not_found' });
  }
  const base = getPublicBaseUrl(req);
  // The URLs come from the Host and X-Forwarded-Proto request headers, so a
  // shared cache must never serve one caller's copy to another.
  res.set('Cache-Control', 'private, max-age=3600');
  res.vary('Host');
  res.vary('X-Forwarded-Proto');
  return res.json({
    resource: getMcpResourceUrl(req),
    authorization_servers: [base],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'TradeTally',
    resource_documentation: `${base}/integrations`
  });
}

/**
 * GET /api/mcp/info (session auth) — data for the settings card.
 */
async function info(req, res) {
  if (!isMcpEnabled()) {
    return res.json({ enabled: false });
  }
  let tier = 'free';
  try {
    tier = await TierService.getUserTier(req.user.id);
  } catch (error) {
    console.warn('[MCP] Tier lookup failed for info card:', error.message);
  }
  return res.json({
    enabled: true,
    serverUrl: getMcpResourceUrl(req),
    requiredTier: 'pro',
    tierOk: tier === 'pro',
    scopes: [...MCP_SCOPES],
    tools: mcpTools.TOOLS.map(tool => ({ name: tool.name, title: tool.title, description: tool.description }))
  });
}

module.exports = {
  authenticate,
  bearerChallenge,
  bodyErrorHandler,
  disabled,
  info,
  methodNotAllowed,
  post,
  protectedResourceMetadata,
  validateOrigin
};
