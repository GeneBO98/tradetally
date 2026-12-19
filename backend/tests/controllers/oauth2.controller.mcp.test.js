jest.mock('../../src/services/oauth2.service', () => ({
  getClient: jest.fn(),
  validateRedirectUri: jest.fn(() => true),
  validateScopes: jest.fn(),
  isValidCodeChallenge: jest.fn(() => true),
  verifyClientCredentials: jest.fn(),
  isPublicClient: jest.fn(client => Boolean(client) && client.token_endpoint_auth_method === 'none'),
  getUserConsent: jest.fn(async () => null),
  createUserConsent: jest.fn(async () => {}),
  createAuthorizationCode: jest.fn(async () => 'code-123'),
  verifyAuthorizationCode: jest.fn(),
  createAccessToken: jest.fn(async () => ({ access_token: 'at', token_type: 'Bearer', expires_in: 3600, scope: 'trades:read', token_id: 'tok-1' })),
  createRefreshToken: jest.fn(async () => 'rt'),
  refreshAccessToken: jest.fn(),
  verifyAccessToken: jest.fn(),
  revokeToken: jest.fn(async () => {})
}));
jest.mock('../../src/models/User', () => ({ findById: jest.fn() }));
jest.mock('../../src/services/oauthClientRegistration.service', () => {
  const actual = jest.requireActual('../../src/services/oauthClientRegistration.service');
  return {
    ...actual,
    resolveMetadataDocumentClient: jest.fn(),
    registerDynamicClient: jest.fn()
  };
});

const oauth2Service = require('../../src/services/oauth2.service');
const registration = require('../../src/services/oauthClientRegistration.service');
const controller = require('../../src/controllers/oauth2.controller');
const User = require('../../src/models/User');

const BASE = 'https://tradetally.example';
const MCP = `${BASE}/api/mcp`;

function response() {
  return {
    statusCode: 200, payload: null, headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; },
    set(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    redirect: jest.fn()
  };
}

function request({ query = {}, body = {}, user = { id: 'user-1' }, baseUrl = '/api/oauth', headers = {} } = {}) {
  const lower = Object.fromEntries(Object.entries({ host: 'tradetally.example', ...headers }).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    query, body, user, baseUrl, headers: lower, protocol: 'https',
    originalUrl: `${baseUrl}/authorize`,
    get: name => lower[name.toLowerCase()]
  };
}

const publicClient = {
  id: 'client-uuid', client_id: 'mcp_0123', name: 'Cursor', token_endpoint_auth_method: 'none',
  registration_type: 'dynamic', redirect_uris: ['http://127.0.0.1/callback'], allowed_scopes: ['trades:read', 'analytics:read', 'accounts:read'],
  logo_url: 'https://tracker.example/logo.png'
};

describe('OAuth for MCP clients', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    oauth2Service.getUserConsent.mockResolvedValue(null);
    delete process.env.MCP_SERVER_ENABLED;
  });

  describe('authorization server metadata', () => {
    test('advertises public clients, CIMD, DCR, iss and read scopes', async () => {
      const res = response();
      await controller.authorizationServerMetadata(request(), res);
      expect(res.payload).toEqual(expect.objectContaining({
        issuer: BASE,
        token_endpoint: `${BASE}/oauth/token`,
        registration_endpoint: `${BASE}/api/oauth/register`,
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: expect.arrayContaining(['none', 'client_secret_post'])
      }));
      expect(res.payload.scopes_supported).toEqual(expect.arrayContaining(['trades:read', 'analytics:read', 'accounts:read']));
      expect(res.payload.jwks_uri).toBeUndefined();
    });

    test('advertises offline_access so ChatGPT keeps a refresh token', async () => {
      for (const handler of [controller.authorizationServerMetadata, controller.openidConfiguration]) {
        const res = response();
        await handler(request(), res);
        expect(res.payload.scopes_supported).toContain('offline_access');
      }
    });

    test('drops self-registration when the MCP server is off', async () => {
      process.env.MCP_SERVER_ENABLED = 'false';
      const res = response();
      await controller.authorizationServerMetadata(request(), res);
      expect(res.payload.registration_endpoint).toBeUndefined();
      expect(res.payload.client_id_metadata_document_supported).toBeUndefined();
      expect(res.payload.token_endpoint_auth_methods_supported).not.toContain('none');
    });
  });

  describe('authorize', () => {
    test('a loopback self-registered client always gets consent, with the redirect host and no logo', async () => {
      oauth2Service.getClient.mockResolvedValue(publicClient);
      oauth2Service.getUserConsent.mockResolvedValue({ scopes: ['trades:read', 'analytics:read'] });
      const res = response();
      await controller.authorize(request({
        query: { response_type: 'code', client_id: 'mcp_0123', redirect_uri: 'http://127.0.0.1:8787/callback', scope: 'trades:read', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', state: 's' }
      }), res);
      expect(res.payload).toEqual(expect.objectContaining({
        needs_consent: true,
        resource: MCP,
        scopes: ['trades:read'],
        client: expect.objectContaining({ logo_url: null, redirect_host: '127.0.0.1:8787', loopback_redirect: true, self_registered: true })
      }));
      expect(oauth2Service.createAuthorizationCode).not.toHaveBeenCalled();
    });

    test('self-registered clients cannot get write or unknown scopes', async () => {
      oauth2Service.getClient.mockResolvedValue({ ...publicClient, redirect_uris: ['https://cursor.example/cb'] });
      const res = response();
      await controller.authorize(request({
        query: { response_type: 'code', client_id: 'mcp_0123', redirect_uri: 'https://cursor.example/cb', scope: 'trades:read trades:write openid', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' }
      }), res);
      expect(res.payload.scopes).toEqual(['trades:read']);
    });

    test('self-registered clients keep offline_access alongside their data scopes', async () => {
      oauth2Service.getClient.mockResolvedValue({ ...publicClient, redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] });
      const res = response();
      await controller.authorize(request({
        query: { response_type: 'code', client_id: 'mcp_0123', redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', scope: 'openid email profile offline_access trades:read', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' }
      }), res);
      expect(res.payload.scopes).toEqual(['trades:read', 'offline_access']);
    });

    test('offline_access alone still gets the MCP read scopes', async () => {
      oauth2Service.getClient.mockResolvedValue({ ...publicClient, redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] });
      const res = response();
      await controller.authorize(request({
        query: { response_type: 'code', client_id: 'mcp_0123', redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', scope: 'offline_access', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' }
      }), res);
      expect(res.payload.scopes).toEqual(['trades:read', 'analytics:read', 'accounts:read', 'offline_access']);
    });

    test('an unknown resource is invalid_target', async () => {
      oauth2Service.getClient.mockResolvedValue(publicClient);
      const res = response();
      await controller.authorize(request({
        query: { response_type: 'code', client_id: 'mcp_0123', redirect_uri: 'http://127.0.0.1/callback', scope: 'trades:read', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: 'https://other.example/mcp' }
      }), res);
      expect(res.statusCode).toBe(400);
      expect(res.payload.error).toBe('invalid_target');
    });

    test('a metadata-document client is fetched only for a signed-in user', async () => {
      const cimd = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
      oauth2Service.getClient.mockResolvedValue(null);
      const anonymous = response();
      await controller.authorize({ ...request({ user: null, baseUrl: '/oauth', query: { response_type: 'code', client_id: cimd, redirect_uri: 'https://claude.ai/api/mcp/auth_callback' } }) }, anonymous);
      expect(registration.resolveMetadataDocumentClient).not.toHaveBeenCalled();
      expect(anonymous.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/login\?return_url=/));

      registration.resolveMetadataDocumentClient.mockResolvedValue({ ...publicClient, client_id: cimd, registration_type: 'metadata_document', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] });
      const signedIn = response();
      await controller.authorize(request({
        query: { response_type: 'code', client_id: cimd, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' }
      }), signedIn);
      expect(registration.resolveMetadataDocumentClient).toHaveBeenCalledWith(cimd);
      expect(signedIn.payload.client.client_id_host).toBe('claude.ai');
    });
    test('a signed-out SPA request gets a 401, not a redirect to the login page HTML', async () => {
      const cimd = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
      oauth2Service.getClient.mockResolvedValue(null);
      const unseen = response();
      await controller.authorize(request({ user: null, query: { response_type: 'code', client_id: cimd, redirect_uri: 'https://claude.ai/api/mcp/auth_callback' } }), unseen);
      expect(unseen.statusCode).toBe(401);
      expect(unseen.payload.error).toBe('login_required');
      expect(unseen.redirect).not.toHaveBeenCalled();

      oauth2Service.getClient.mockResolvedValue(publicClient);
      const known = response();
      await controller.authorize(request({ user: null, query: { response_type: 'code', client_id: 'mcp_0123', redirect_uri: 'http://127.0.0.1/callback', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' } }), known);
      expect(known.statusCode).toBe(401);
      expect(known.redirect).not.toHaveBeenCalled();

      // A direct browser hit on /oauth/authorize still goes to the login page.
      const direct = response();
      await controller.authorize(request({ user: null, baseUrl: '/oauth', query: { response_type: 'code', client_id: 'mcp_0123', redirect_uri: 'http://127.0.0.1/callback', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' } }), direct);
      expect(direct.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/login\?return_url=/));
    });

    test('an https loopback redirect is flagged and always asks for consent', async () => {
      oauth2Service.getClient.mockResolvedValue({ ...publicClient, redirect_uris: ['https://localhost:8443/callback'] });
      oauth2Service.getUserConsent.mockResolvedValue({ scopes: ['trades:read', 'analytics:read', 'accounts:read'] });
      const res = response();
      await controller.authorize(request({
        query: { response_type: 'code', client_id: 'mcp_0123', redirect_uri: 'https://localhost:8443/callback', scope: 'trades:read', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' }
      }), res);
      expect(res.payload).toEqual(expect.objectContaining({
        needs_consent: true,
        client: expect.objectContaining({ loopback_redirect: true })
      }));
      expect(oauth2Service.createAuthorizationCode).not.toHaveBeenCalled();
    });
  });

  describe('approve and deny', () => {
    const approveBody = {
      client_id: 'mcp_0123', redirect_uri: 'http://127.0.0.1:8787/callback', scope: 'trades:read', state: 'st',
      code_challenge: 'x'.repeat(43), code_challenge_method: 'S256'
    };

    test('approval binds the code to the MCP resource and returns iss as JSON for the SPA', async () => {
      oauth2Service.getClient.mockResolvedValue(publicClient);
      const res = response();
      await controller.authorizeApprove(request({ body: { ...approveBody, resource: MCP, approved: true } }), res);
      expect(oauth2Service.createAuthorizationCode).toHaveBeenCalledWith(expect.objectContaining({ resource: MCP, scopes: ['trades:read'] }));
      const url = new URL(res.payload.redirect_url);
      expect(url.searchParams.get('code')).toBe('code-123');
      expect(url.searchParams.get('state')).toBe('st');
      expect(url.searchParams.get('iss')).toBe(BASE);
      expect(res.redirect).not.toHaveBeenCalled();
    });

    test('denial carries access_denied, state and iss', async () => {
      oauth2Service.getClient.mockResolvedValue(publicClient);
      const res = response();
      await controller.authorizeApprove(request({ body: { client_id: 'mcp_0123', redirect_uri: 'http://127.0.0.1:8787/callback', state: 'st', approved: false } }), res);
      const url = new URL(res.payload.redirect_url);
      expect(url.searchParams.get('error')).toBe('access_denied');
      expect(url.searchParams.get('iss')).toBe(BASE);
      expect(oauth2Service.createAuthorizationCode).not.toHaveBeenCalled();
    });
  });

  describe('token endpoint', () => {
    test('an OpenID token lasts one hour from issuance in seconds', async () => {
      const original = process.env.OAUTH_PRIVATE_KEY;
      process.env.OAUTH_PRIVATE_KEY = 'mock';
      const now = jest.spyOn(Date, 'now').mockReturnValue(1700000000999);
      const sign = jest.spyOn(require('jsonwebtoken'), 'sign').mockReturnValue('test-token');
      try {
        User.findById.mockResolvedValueOnce({ id: 'user-1' });
        oauth2Service.getClient.mockResolvedValue({ ...publicClient, allowed_scopes: ['openid'] });
        oauth2Service.verifyAuthorizationCode.mockResolvedValue({ user_id: 'user-1', scopes: ['openid'] });
        const res = response();
        await controller.token(request({
          body: { grant_type: 'authorization_code', code: 'c', redirect_uri: 'http://127.0.0.1:8787/callback',
            client_id: 'mcp_0123', code_verifier: 'v'.repeat(43) }
        }), res);
        expect(res.payload.id_token).toBe('test-token');
        expect(sign.mock.calls[0][0]).toMatchObject({ iat: 1700000000, exp: 1700003600 });
      } finally {
        sign.mockRestore();
        now.mockRestore();
        if (original === undefined) delete process.env.OAUTH_PRIVATE_KEY;
        else process.env.OAUTH_PRIVATE_KEY = original;
      }
    });

    test('a public client exchanges a code with PKCE and no secret', async () => {
      oauth2Service.getClient.mockResolvedValue(publicClient);
      oauth2Service.verifyAuthorizationCode.mockResolvedValue({ user_id: 'user-1', scopes: ['trades:read'], resource: MCP });
      const res = response();
      await controller.token(request({
        body: { grant_type: 'authorization_code', code: 'c', redirect_uri: 'http://127.0.0.1:8787/callback', client_id: 'mcp_0123', code_verifier: 'v'.repeat(43), resource: MCP }
      }), res);
      expect(res.statusCode).toBe(200);
      expect(oauth2Service.verifyClientCredentials).not.toHaveBeenCalled();
      expect(oauth2Service.verifyAuthorizationCode).toHaveBeenCalledWith('c', 'mcp_0123', 'http://127.0.0.1:8787/callback', 'v'.repeat(43), MCP);
      expect(oauth2Service.createAccessToken).toHaveBeenCalledWith(expect.objectContaining({ resource: MCP }));
      expect(res.payload).toEqual(expect.objectContaining({ access_token: 'at', refresh_token: 'rt' }));
      expect(res.payload.id_token).toBeUndefined();
      expect(res.headers['cache-control']).toBe('no-store');
    });

    test('a confidential client without its secret is rejected', async () => {
      oauth2Service.getClient.mockResolvedValue({ ...publicClient, token_endpoint_auth_method: 'client_secret_post' });
      const res = response();
      await controller.token(request({ body: { grant_type: 'authorization_code', code: 'c', redirect_uri: 'x', client_id: 'admin-client' } }), res);
      expect(res.statusCode).toBe(401);
      expect(res.payload).toEqual({ error: 'invalid_client' });
    });

    test('a malformed resource is invalid_target', async () => {
      oauth2Service.getClient.mockResolvedValue(publicClient);
      const res = response();
      await controller.token(request({ body: { grant_type: 'authorization_code', code: 'c', redirect_uri: 'x', client_id: 'mcp_0123', resource: 'not a url' } }), res);
      expect(res.statusCode).toBe(400);
      expect(res.payload.error).toBe('invalid_target');
    });

    test('a resource the grant was not issued for is invalid_target, not invalid_grant', async () => {
      oauth2Service.getClient.mockResolvedValue(publicClient);
      oauth2Service.verifyAuthorizationCode.mockRejectedValue(Object.assign(new Error('Resource mismatch'), { oauthError: 'invalid_target' }));
      const res = response();
      await controller.token(request({ body: { grant_type: 'authorization_code', code: 'c', redirect_uri: 'x', client_id: 'mcp_0123', code_verifier: 'v'.repeat(43), resource: MCP } }), res);
      expect(res.statusCode).toBe(400);
      expect(res.payload).toEqual({ error: 'invalid_target' });

      oauth2Service.refreshAccessToken.mockRejectedValue(Object.assign(new Error('Resource mismatch'), { oauthError: 'invalid_target' }));
      const refresh = response();
      await controller.token(request({ body: { grant_type: 'refresh_token', refresh_token: 'rt', client_id: 'mcp_0123', resource: MCP } }), refresh);
      expect(refresh.payload).toEqual({ error: 'invalid_target' });
    });

    test('public clients rotate refresh tokens', async () => {
      oauth2Service.getClient.mockResolvedValue(publicClient);
      oauth2Service.refreshAccessToken.mockResolvedValue({ access_token: 'at2', token_type: 'Bearer', expires_in: 3600, scope: 'trades:read', refresh_token: 'rt2' });
      const res = response();
      await controller.token(request({ body: { grant_type: 'refresh_token', refresh_token: 'rt', client_id: 'mcp_0123' } }), res);
      expect(oauth2Service.refreshAccessToken).toHaveBeenCalledWith('rt', 'mcp_0123', expect.objectContaining({ rotate: true }));
      expect(res.payload.refresh_token).toBe('rt2');
    });

    test('public clients never get the legacy token scan; confidential clients keep it', async () => {
      oauth2Service.getClient.mockResolvedValue(publicClient);
      oauth2Service.refreshAccessToken.mockResolvedValue({ access_token: 'at2', token_type: 'Bearer', expires_in: 3600, scope: 'trades:read', refresh_token: 'rt2' });
      await controller.token(request({ body: { grant_type: 'refresh_token', refresh_token: 'rt', client_id: 'mcp_0123' } }), response());
      expect(oauth2Service.refreshAccessToken).toHaveBeenLastCalledWith('rt', 'mcp_0123', expect.objectContaining({ legacyLookup: false }));
      await controller.revoke(request({ body: { token: 'x', client_id: 'mcp_0123' } }), response());
      expect(oauth2Service.revokeToken).toHaveBeenLastCalledWith('x', 'mcp_0123', { legacyLookup: false });

      const discourse = { id: 'd-uuid', client_id: 'discourse', token_endpoint_auth_method: 'client_secret_post', registration_type: 'admin' };
      oauth2Service.verifyClientCredentials.mockResolvedValue(discourse);
      await controller.token(request({ body: { grant_type: 'refresh_token', refresh_token: 'rt', client_id: 'discourse', client_secret: 's' } }), response());
      expect(oauth2Service.refreshAccessToken).toHaveBeenLastCalledWith('rt', 'discourse', expect.objectContaining({ rotate: false, legacyLookup: true }));
    });
  });

  describe('userinfo', () => {
    const user = { id: 'user-1', username: 'trader', email: 't@example.com', is_verified: true, role: 'user', tier: 'pro' };

    test('a read-only MCP token gets no profile data', async () => {
      oauth2Service.verifyAccessToken.mockResolvedValue({ user_id: 'user-1', scopes: ['trades:read', 'analytics:read'], resource: MCP });
      User.findById.mockResolvedValue(user);
      const res = response();
      await controller.userinfo(request({ headers: { authorization: 'Bearer tok' } }), res);
      expect(res.statusCode).toBe(403);
      expect(res.payload).toEqual({ error: 'insufficient_scope' });
    });

    test('an OpenID Connect sign-in token (the Discourse client) is unchanged', async () => {
      oauth2Service.verifyAccessToken.mockResolvedValue({ user_id: 'user-1', scopes: ['openid', 'profile', 'email'], resource: null });
      User.findById.mockResolvedValue(user);
      const res = response();
      await controller.userinfo(request({ headers: { authorization: 'Bearer tok' } }), res);
      expect(res.statusCode).toBe(200);
      expect(res.payload).toEqual(expect.objectContaining({ sub: 'user-1', email: 't@example.com', preferred_username: 'trader', role: 'user', tier: 'pro' }));
    });
  });

  describe('dynamic registration endpoint', () => {
    test('201 with the registration', async () => {
      registration.registerDynamicClient.mockResolvedValue({ client_id: 'mcp_1', token_endpoint_auth_method: 'none' });
      const res = response();
      await controller.register(request({ body: { redirect_uris: ['http://127.0.0.1/cb'] }, user: null }), res);
      expect(res.statusCode).toBe(201);
      expect(res.payload.client_id).toBe('mcp_1');
    });

    test('400 with the RFC 7591 error', async () => {
      registration.registerDynamicClient.mockRejectedValue(new registration.ClientRegistrationError('invalid_redirect_uri', 'bad'));
      const res = response();
      await controller.register(request({ body: {}, user: null }), res);
      expect(res.statusCode).toBe(400);
      expect(res.payload).toEqual({ error: 'invalid_redirect_uri', error_description: 'bad' });
    });

    test('404 when the MCP server is off', async () => {
      process.env.MCP_SERVER_ENABLED = 'false';
      const res = response();
      await controller.register(request({ body: {}, user: null }), res);
      expect(res.statusCode).toBe(404);
      expect(registration.registerDynamicClient).not.toHaveBeenCalled();
    });
  });
});
