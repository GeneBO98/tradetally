jest.mock('../../../src/services/oauth2.service', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../../../src/services/tierService', () => ({ getUserTier: jest.fn() }));
jest.mock('../../../src/middleware/auth', () => ({ findActiveUserForAuth: jest.fn() }));
jest.mock('../../../src/middleware/apiKeyAuth', () => ({ resolveApiKeyIdentity: jest.fn() }));

const oauth2Service = require('../../../src/services/oauth2.service');
const TierService = require('../../../src/services/tierService');
const { findActiveUserForAuth } = require('../../../src/middleware/auth');
const { resolveApiKeyIdentity } = require('../../../src/middleware/apiKeyAuth');
const { authenticateMcpRequest } = require('../../../src/services/mcp/mcpAuth');

const OAUTH_TOKEN = `0f8fad5b-d9cb-469f-a165-70867728950e.${'a'.repeat(64)}`;
const API_KEY = 'tt_live_abcdefghijklmnopqrstuvwxyz012345';

function req(headers = {}) {
  const lower = Object.fromEntries(Object.entries({ host: 'tradetally.example', ...headers }).map(([k, v]) => [k.toLowerCase(), v]));
  return { headers: lower, protocol: 'https', cookies: { token: 'session-jwt' }, get: name => lower[name.toLowerCase()] };
}

describe('MCP bearer authentication', () => {
  beforeEach(() => jest.clearAllMocks());

  test('no credentials is a 401 without an error code (cookies are ignored)', async () => {
    const result = await authenticateMcpRequest(req());
    expect(result).toEqual({ ok: false, status: 401, error: null, description: 'Authentication required' });
  });

  test('session JWTs and other token shapes are rejected without a lookup', async () => {
    const result = await authenticateMcpRequest(req({ Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjEifQ.sig' }));
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 401, error: 'invalid_token' }));
    expect(oauth2Service.verifyAccessToken).not.toHaveBeenCalled();
    expect(resolveApiKeyIdentity).not.toHaveBeenCalled();
  });

  test('an OAuth token for this resource and a Pro user is accepted with its scopes', async () => {
    oauth2Service.verifyAccessToken.mockResolvedValue({ id: 'tok', user_id: 'u1', scopes: ['trades:read'], resource: 'https://TradeTally.example/api/mcp/' });
    findActiveUserForAuth.mockResolvedValue({ id: 'u1', is_active: true });
    TierService.getUserTier.mockResolvedValue('pro');
    const result = await authenticateMcpRequest(req({ Authorization: `Bearer ${OAUTH_TOKEN}` }));
    expect(result).toEqual({ ok: true, identity: expect.objectContaining({ user: { id: 'u1', is_active: true }, method: 'oauth', scopes: ['trades:read'], tierBlocked: false }) });
  });

  test('an OAuth token issued for another audience is rejected', async () => {
    oauth2Service.verifyAccessToken.mockResolvedValue({ id: 'tok', user_id: 'u1', scopes: ['trades:read'], resource: null });
    const result = await authenticateMcpRequest(req({ Authorization: `Bearer ${OAUTH_TOKEN}` }));
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 401, error: 'invalid_token' }));
    expect(findActiveUserForAuth).not.toHaveBeenCalled();
  });

  test('a free user with a valid OAuth token is tier-blocked, not unauthenticated', async () => {
    oauth2Service.verifyAccessToken.mockResolvedValue({ id: 'tok', user_id: 'u1', scopes: ['trades:read'], resource: 'https://tradetally.example/api/mcp' });
    findActiveUserForAuth.mockResolvedValue({ id: 'u1', is_active: true });
    TierService.getUserTier.mockResolvedValue('free');
    const result = await authenticateMcpRequest(req({ Authorization: `Bearer ${OAUTH_TOKEN}` }));
    expect(result.ok).toBe(true);
    expect(result.identity).toEqual(expect.objectContaining({ user: null, tierBlocked: true }));
  });

  test('API keys are accepted from Authorization or X-API-Key with their effective scopes', async () => {
    resolveApiKeyIdentity.mockResolvedValue({ user: { id: 'u2' }, apiKey: { id: 'key-1', effectiveScopes: ['trades:read', 'analytics:read'] } });
    for (const headers of [{ Authorization: `Bearer ${API_KEY}` }, { 'X-API-Key': API_KEY }]) {
      const result = await authenticateMcpRequest(req(headers));
      expect(result.identity).toEqual(expect.objectContaining({ user: { id: 'u2' }, method: 'api_key', scopes: ['trades:read', 'analytics:read'], credentialId: 'key-1' }));
    }
  });

  test('an API key whose owner dropped below Pro is tier-blocked', async () => {
    resolveApiKeyIdentity.mockResolvedValue({ error: 'API_KEY_TIER_REQUIRED', currentTier: 'free', apiKeyId: 'key-9' });
    const result = await authenticateMcpRequest(req({ Authorization: `Bearer ${API_KEY}` }));
    // credentialId keeps the per-key rate limit instead of the shared egress IP.
    expect(result.identity).toEqual(expect.objectContaining({ user: null, tierBlocked: true, credentialId: 'key-9' }));
  });

  test('a database failure is a 503, not a 401', async () => {
    oauth2Service.verifyAccessToken.mockRejectedValue(new Error('connection refused'));
    const result = await authenticateMcpRequest(req({ Authorization: `Bearer ${OAUTH_TOKEN}` }));
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 503 }));
  });
});
