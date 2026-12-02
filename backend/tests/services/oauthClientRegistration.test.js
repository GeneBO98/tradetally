jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/urlSecurity', () => ({
  // The real helper resolves DNS and blocks private ranges; here we only
  // check the options the service passes and hand back the fake response.
  fetchWithValidatedRedirects: jest.fn((url, fetchImpl, init, policy) => fetchImpl(url, init, policy))
}));

const db = require('../../src/config/database');
const { fetchWithValidatedRedirects } = require('../../src/utils/urlSecurity');
const registration = require('../../src/services/oauthClientRegistration.service');
const { redirectUriMatches, isAllowedPublicClientRedirectUri } = require('../../src/utils/oauthRedirectUri');

const CLAUDE_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';

function fakeFetch(body, { status = 200, cacheControl = null } = {}) {
  return jest.fn(async () => ({
    status,
    headers: { get: name => (name === 'cache-control' ? cacheControl : null) },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  }));
}

const claudeDoc = {
  client_id: CLAUDE_ID,
  client_name: 'Claude',
  client_uri: 'https://claude.ai/',
  redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none'
};

describe('redirect URI rules', () => {
  test.each([
    ['https://claude.ai/api/mcp/auth_callback', true],
    ['http://127.0.0.1:8787/callback', true],
    ['http://localhost/callback', true],
    ['http://[::1]:3000/cb', true],
    ['http://example.com/callback', false],
    ['https://user:pass@example.com/cb', false],
    ['https://example.com/cb#frag', false],
    ['javascript:alert(1)', false],
    ['myapp://callback', false]
  ])('%s allowed=%s', (uri, allowed) => {
    expect(isAllowedPublicClientRedirectUri(uri)).toBe(allowed);
  });

  test('loopback redirects match on any port, others match exactly', () => {
    expect(redirectUriMatches('http://127.0.0.1/callback', 'http://127.0.0.1:51234/callback')).toBe(true);
    expect(redirectUriMatches('http://127.0.0.1/callback', 'http://127.0.0.1:51234/other')).toBe(false);
    expect(redirectUriMatches('https://claude.ai/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback?x=1')).toBe(false);
    expect(redirectUriMatches('https://claude.ai/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback')).toBe(true);
  });
});

describe('client ID metadata documents', () => {
  beforeEach(() => jest.clearAllMocks());

  test.each([
    [CLAUDE_ID, true],
    ['https://chatgpt.com/oauth/client.json', true],
    ['http://claude.ai/oauth/metadata', false],
    ['https://claude.ai', false],
    ['https://claude.ai/', false],
    ['https://claude.ai/a/../b', false],
    ['https://claude.ai/x#y', false],
    [`https://claude.ai/${'a'.repeat(300)}`, false],
    ['mcp_abcdef', false]
  ])('isClientIdMetadataUrl(%s) = %s', (value, expected) => {
    expect(registration.isClientIdMetadataUrl(value)).toBe(expected);
  });

  test('fetches through the SSRF-safe helper with https only and no redirects', async () => {
    const fetchImpl = fakeFetch(claudeDoc, { cacheControl: 'max-age=7200' });
    const { doc, ttlMs } = await registration.fetchClientMetadataDocument(CLAUDE_ID, { fetchImpl });
    expect(doc.client_name).toBe('Claude');
    expect(ttlMs).toBe(7200 * 1000);
    expect(fetchWithValidatedRedirects).toHaveBeenCalledWith(
      CLAUDE_ID, fetchImpl, expect.objectContaining({ timeout: 5000, size: 10240 }), { protocols: ['https:'], maxRedirects: 0 }
    );
  });

  test('accepts a document that offers none alongside private_key_jwt (ChatGPT style)', async () => {
    const id = 'https://chatgpt.com/oauth/client.json';
    const fetchImpl = fakeFetch({
      client_id: id,
      client_name: 'ChatGPT',
      redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt']
    });
    await expect(registration.fetchClientMetadataDocument(id, { fetchImpl })).resolves.toBeTruthy();
  });

  test.each([
    ['a mismatched client_id', { ...claudeDoc, client_id: 'https://evil.example/doc' }, /does not match/],
    ['a missing client_name', { ...claudeDoc, client_name: '' }, /client_name/],
    ['a confidential-only client', { ...claudeDoc, token_endpoint_auth_method: 'client_secret_basic' }, /public clients/],
    ['an http redirect to a public host', { ...claudeDoc, redirect_uris: ['http://evil.example/cb'] }, /redirect/i],
    ['no code grant', { ...claudeDoc, grant_types: ['client_credentials'] }, /authorization_code/]
  ])('rejects %s', async (_label, doc, message) => {
    await expect(registration.fetchClientMetadataDocument(CLAUDE_ID, { fetchImpl: fakeFetch(doc) }))
      .rejects.toMatchObject({ error: 'invalid_client', description: expect.stringMatching(message) });
  });

  test('rejects non-200 and non-JSON responses', async () => {
    await expect(registration.fetchClientMetadataDocument(CLAUDE_ID, { fetchImpl: fakeFetch(claudeDoc, { status: 404 }) }))
      .rejects.toMatchObject({ error: 'invalid_client' });
    await expect(registration.fetchClientMetadataDocument(CLAUDE_ID, { fetchImpl: fakeFetch('<html>') }))
      .rejects.toMatchObject({ error: 'invalid_client' });
  });

  test('uses a cached row until it expires', async () => {
    const row = { client_id: CLAUDE_ID, registration_type: 'metadata_document', metadata_expires_at: new Date(Date.now() + 60000) };
    db.query.mockResolvedValueOnce({ rows: [row] });
    const fetchImpl = fakeFetch(claudeDoc);
    await expect(registration.resolveMetadataDocumentClient(CLAUDE_ID, { fetchImpl })).resolves.toBe(row);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('stores a public read-only client and never the logo', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: CLAUDE_ID }] });
    await registration.resolveMetadataDocumentClient(CLAUDE_ID, { fetchImpl: fakeFetch({ ...claudeDoc, logo_uri: 'https://tracker.example/x.png' }) });
    const [sql, values] = db.query.mock.calls[1];
    expect(sql).toMatch(/'none', 'metadata_document'/);
    expect(values).not.toContain('https://tracker.example/x.png');
    expect(values[3]).toEqual(registration.PUBLIC_CLIENT_SCOPES);
    expect(registration.PUBLIC_CLIENT_SCOPES.every(scope => scope.endsWith(':read'))).toBe(true);
  });

  test('a re-fetched document refreshes the cached client scopes', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ client_id: CLAUDE_ID, registration_type: 'metadata_document', metadata_expires_at: new Date(Date.now() - 1000), allowed_scopes: ['trades:read'] }] })
      .mockResolvedValueOnce({ rows: [{ client_id: CLAUDE_ID }] });
    await registration.resolveMetadataDocumentClient(CLAUDE_ID, { fetchImpl: fakeFetch(claudeDoc) });
    const [sql] = db.query.mock.calls[1];
    expect(sql).toMatch(/ON CONFLICT \(client_id\) DO UPDATE SET[\s\S]*allowed_scopes = EXCLUDED\.allowed_scopes/);
  });

  test('an admin-registered client with the same id wins', async () => {
    const admin = { client_id: CLAUDE_ID, registration_type: 'admin' };
    db.query.mockResolvedValueOnce({ rows: [admin] });
    await expect(registration.resolveMetadataDocumentClient(CLAUDE_ID, { fetchImpl: fakeFetch(claudeDoc) })).resolves.toBe(admin);
  });
});

describe('dynamic client registration', () => {
  beforeEach(() => jest.clearAllMocks());

  test('always registers a public client, even when a secret is requested', async () => {
    db.query.mockImplementation(async (sql, values) => ({
      rows: [{ client_id: values[0], name: values[1], redirect_uris: values[2], website_url: values[4], created_at: new Date('2026-12-01T00:00:00Z') }]
    }));
    const result = await registration.registerDynamicClient({
      client_name: 'Cursor',
      redirect_uris: ['http://localhost:8787/callback'],
      token_endpoint_auth_method: 'client_secret_basic',
      scope: 'trades:read trades:write openid'
    });
    expect(result.client_id).toMatch(/^mcp_[0-9a-f]{32}$/);
    expect(result.token_endpoint_auth_method).toBe('none');
    expect(result.client_secret).toBeUndefined();
    expect(result.scope).toBe('trades:read');
    const [sql, values] = db.query.mock.calls[0];
    expect(sql).toMatch(/NULL, \$2/);
    expect(values[3].some(scope => scope.endsWith(':write'))).toBe(false);
  });

  test.each([
    [{ redirect_uris: [] }, 'invalid_redirect_uri'],
    [{ redirect_uris: ['https://ok.example/cb', 'http://evil.example/cb'] }, 'invalid_redirect_uri'],
    [{ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://ok.example/${i}`) }, 'invalid_redirect_uri'],
    [{ redirect_uris: ['https://ok.example/cb'], grant_types: ['client_credentials'] }, 'invalid_client_metadata'],
    [{ redirect_uris: ['https://ok.example/cb'], response_types: ['token'] }, 'invalid_client_metadata']
  ])('rejects %j', async (body, error) => {
    await expect(registration.registerDynamicClient(body)).rejects.toMatchObject({ error });
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('stale self-registered client cleanup', () => {
  beforeEach(() => jest.clearAllMocks());

  test('keeps clients with a live access token, a pending code or a recent metadata fetch', async () => {
    db.query.mockResolvedValueOnce({ rowCount: 2 });
    await expect(registration.cleanupStaleSelfRegisteredClients(30)).resolves.toBe(2);
    const [sql, values] = db.query.mock.calls[0];
    expect(values).toEqual([30]);
    expect(sql).toMatch(/registration_type IN \('dynamic', 'metadata_document'\)/);
    expect(sql).toMatch(/oauth_refresh_tokens rt[\s\S]*rt\.revoked_at IS NULL AND rt\.expires_at > NOW\(\)/);
    expect(sql).toMatch(/oauth_access_tokens at[\s\S]*at\.revoked_at IS NULL AND at\.expires_at > NOW\(\)/);
    expect(sql).toMatch(/oauth_authorization_codes ac[\s\S]*ac\.used_at IS NULL AND ac\.expires_at > NOW\(\)/);
    expect(sql).toMatch(/COALESCE\(c\.metadata_expires_at, c\.created_at\)\) < NOW\(\) - \(\$1 \* INTERVAL '1 day'\)/);
    expect(sql).not.toMatch(/AND c\.created_at < NOW\(\)/);
  });
});
