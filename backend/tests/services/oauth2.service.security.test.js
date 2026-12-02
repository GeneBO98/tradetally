jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
  withTransaction: jest.fn()
}));

const db = require('../../src/config/database');
const oauth2Service = require('../../src/services/oauth2.service');
const originalVerifyToken = oauth2Service.verifyToken.bind(oauth2Service);
const originalHashToken = oauth2Service.hashToken.bind(oauth2Service);
const originalCreateAccessToken = oauth2Service.createAccessToken.bind(oauth2Service);

describe('oauth2 service security', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    oauth2Service.verifyToken = originalVerifyToken;
    oauth2Service.hashToken = originalHashToken;
    oauth2Service.createAccessToken = originalCreateAccessToken;
  });

  test('revokeToken only revokes the matching access token and linked refresh tokens', async () => {
    const tokenId = '6d5d2c2c-8b1f-4f12-8c50-0f2975c66ddb';

    db.query
      .mockResolvedValueOnce({ rows: [{ id: tokenId, token_hash: 'hashed-access-token' }] })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    oauth2Service.verifyToken = jest.fn().mockResolvedValue(true);

    const result = await oauth2Service.revokeToken(`${tokenId}.secret`, 'client-123');

    expect(result).toBe(true);
    expect(db.query).toHaveBeenNthCalledWith(1, expect.stringContaining('FROM oauth_access_tokens'), [tokenId, 'client-123']);
    expect(db.query).toHaveBeenNthCalledWith(2, expect.stringContaining('UPDATE oauth_access_tokens SET revoked_at = NOW()'), [tokenId]);
    expect(db.query).toHaveBeenNthCalledWith(3, expect.stringContaining('UPDATE oauth_refresh_tokens SET revoked_at = NOW()'), [tokenId]);
  });

  test('creates a refresh token from the inserted row id', async () => {
    const refreshId = '6d5d2c2c-8b1f-4f12-8c50-0f2975c66ddb';
    db.query.mockResolvedValueOnce({ rows: [{ id: refreshId }] });
    oauth2Service.hashToken = jest.fn().mockResolvedValue('hashed-refresh-token');
    const token = await oauth2Service.createRefreshToken({
      accessTokenId: 'access-id', clientId: 'client-uuid', userId: 'user-id', scopes: ['openid']
    });
    expect(token).toMatch(new RegExp(`^${refreshId}\\.`));
  });

  test('refreshes an opaque token with the internal client UUID', async () => {
    const refreshId = '6d5d2c2c-8b1f-4f12-8c50-0f2975c66ddb';
    db.query.mockResolvedValueOnce({ rows: [{
      id: refreshId, token_hash: 'hashed-refresh-token', client_id: 'internal-client-uuid',
      public_client_id: 'public-client-id', user_id: 'user-id', scopes: ['openid']
    }] }).mockResolvedValueOnce({});
    oauth2Service.verifyToken = jest.fn().mockResolvedValue(true);
    oauth2Service.createAccessToken = jest.fn().mockResolvedValue({ access_token: 'access-token', token_id: 'new-access-id' });

    await oauth2Service.refreshAccessToken(`${refreshId}.secret`, 'public-client-id');

    expect(db.query.mock.calls[0][0]).toContain('c.client_id AS public_client_id');
    expect(oauth2Service.createAccessToken).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'internal-client-uuid' }));
  });

  test('requires S256 PKCE when creating and consuming authorization codes', async () => {
    const verifier = 'a'.repeat(43);
    const challenge = oauth2Service.generateCodeChallenge(verifier);
    await expect(oauth2Service.createAuthorizationCode({
      clientId: 'client-id', userId: 'user-id', redirectUri: 'https://client.example/callback', scopes: ['openid']
    })).rejects.toThrow('PKCE S256');

    db.query.mockResolvedValueOnce({ rows: [{
      id: 'code-id', redirect_uri: 'https://client.example/callback',
      expires_at: new Date(Date.now() + 60_000), used_at: null,
      code_challenge: challenge, code_challenge_method: 'S256'
    }] }).mockResolvedValueOnce({ rows: [{ id: 'code-id' }] });

    await expect(oauth2Service.verifyAuthorizationCode(
      'code', 'client-id', 'https://client.example/callback', verifier
    )).resolves.toEqual(expect.objectContaining({ id: 'code-id' }));
  });

  test('rejects legacy authorization codes without PKCE', async () => {
    db.query.mockResolvedValueOnce({ rows: [{
      id: 'legacy-code', redirect_uri: 'https://client.example/callback',
      expires_at: new Date(Date.now() + 60_000), used_at: null,
      code_challenge: null, code_challenge_method: null
    }] });

    await expect(oauth2Service.verifyAuthorizationCode(
      'code', 'client-id', 'https://client.example/callback', 'a'.repeat(43)
    )).rejects.toThrow('Invalid authorization code');
  });

  describe('authorization code redemption', () => {
    const verifier = 'b'.repeat(43);
    const codeRow = (extra = {}) => ({
      id: 'code-id', redirect_uri: 'https://client.example/callback',
      expires_at: new Date(Date.now() + 60_000), used_at: null,
      code_challenge: oauth2Service.generateCodeChallenge(verifier), code_challenge_method: 'S256',
      resource: null,
      ...extra
    });

    test('only one of two concurrent exchanges of the same code succeeds', async () => {
      // Both requests read the code before either marks it used; the second
      // UPDATE finds used_at already set and returns no row.
      db.query.mockResolvedValueOnce({ rows: [codeRow()] }).mockResolvedValueOnce({ rows: [] });
      await expect(oauth2Service.verifyAuthorizationCode('code', 'client-id', 'https://client.example/callback', verifier))
        .rejects.toThrow('Authorization code already used');
      expect(db.query.mock.calls[1][0]).toMatch(/WHERE id = \$1 AND used_at IS NULL RETURNING id/);
    });

    test('a resource the code was not issued for is invalid_target and leaves the code unused', async () => {
      db.query.mockResolvedValueOnce({ rows: [codeRow({ resource: null })] });
      await expect(oauth2Service.verifyAuthorizationCode('code', 'client-id', 'https://client.example/callback', verifier, 'https://tradetally.example/api/mcp'))
        .rejects.toMatchObject({ oauthError: 'invalid_target' });

      db.query.mockResolvedValueOnce({ rows: [codeRow({ resource: 'https://tradetally.example/api/mcp' })] });
      await expect(oauth2Service.verifyAuthorizationCode('code', 'client-id', 'https://client.example/callback', verifier, 'https://other.example/api'))
        .rejects.toMatchObject({ oauthError: 'invalid_target' });
      expect(db.query).toHaveBeenCalledTimes(2);
    });
  });

  describe('refresh token rotation', () => {
    const row = { id: 'rt-1', client_id: 'client-uuid', user_id: 'user-1', scopes: ['trades:read'], resource: 'https://tradetally.example/api/mcp' };
    let client;

    beforeEach(() => {
      oauth2Service.hashToken = jest.fn(async () => 'hash');
      client = { query: jest.fn() };
      db.withTransaction.mockImplementation(async fn => fn(client));
    });

    test('revokes the old token first, then issues both tokens in the same transaction', async () => {
      client.query
        .mockResolvedValueOnce({ rows: [{ id: 'rt-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'at-2', expires_at: new Date() }] })
        .mockResolvedValueOnce({ rows: [{ id: 'rt-2' }] });
      const result = await oauth2Service.issueFromRefreshRow(row, { rotate: true });
      expect(client.query.mock.calls.map(call => call[0].trim().split(/\s+/).slice(0, 3).join(' '))).toEqual([
        'UPDATE oauth_refresh_tokens SET',
        'INSERT INTO oauth_access_tokens',
        'INSERT INTO oauth_refresh_tokens'
      ]);
      expect(db.query).not.toHaveBeenCalled();
      expect(result.refresh_token).toMatch(/^rt-2\./);
    });

    test('a failure after the revocation propagates so the transaction rolls it back', async () => {
      client.query
        .mockResolvedValueOnce({ rows: [{ id: 'rt-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'at-2', expires_at: new Date() }] })
        .mockRejectedValueOnce(new Error('connection reset'));
      await expect(oauth2Service.issueFromRefreshRow(row, { rotate: true })).rejects.toThrow('connection reset');
      expect(db.withTransaction).toHaveBeenCalledTimes(1);
      expect(db.query).not.toHaveBeenCalled();
    });

    test('a replayed refresh token gets nothing and creates nothing', async () => {
      client.query.mockResolvedValueOnce({ rows: [] });
      await expect(oauth2Service.issueFromRefreshRow(row, { rotate: true })).rejects.toThrow('Invalid refresh token');
      expect(client.query).toHaveBeenCalledTimes(1);
      expect(db.query).not.toHaveBeenCalled();
    });

    test('a resource the refresh token was not issued for is invalid_target', async () => {
      await expect(oauth2Service.issueFromRefreshRow({ ...row, resource: null }, { rotate: true, resource: 'https://tradetally.example/api/mcp' }))
        .rejects.toMatchObject({ oauthError: 'invalid_target' });
      expect(db.withTransaction).not.toHaveBeenCalled();
    });

    test('confidential clients (Discourse) keep the non-rotating path outside a transaction', async () => {
      db.query
        .mockResolvedValueOnce({ rows: [{ id: 'at-3', expires_at: new Date() }] })
        .mockResolvedValueOnce({ rows: [] });
      const result = await oauth2Service.issueFromRefreshRow({ ...row, resource: null }, { rotate: false });
      expect(result.refresh_token).toBeUndefined();
      expect(db.withTransaction).not.toHaveBeenCalled();
      expect(db.query.mock.calls[1][0]).toContain('UPDATE oauth_refresh_tokens SET access_token_id');
    });
  });

  describe('refresh token reuse and legacy lookup', () => {
    const MCP = 'https://tradetally.example/api/mcp';
    const r1 = '11111111-1111-4111-8111-111111111111';
    const r2 = '22222222-2222-4222-8222-222222222222';

    test('a rotated-away token presented again revokes the whole grant', async () => {
      const secret = 'a'.repeat(64);
      db.query
        .mockResolvedValueOnce({ rows: [{ id: r2, family_id: r1, client_id: 'client-uuid', revoked_at: new Date(), token_hash: await originalHashToken(secret), resource: MCP }] })
        .mockResolvedValueOnce({ rows: [] });
      await expect(oauth2Service.refreshAccessToken(`${r2}.${secret}`, 'mcp_0123', { rotate: true }))
        .rejects.toThrow('Refresh token reuse detected');
      const [sql, values] = db.query.mock.calls[1];
      expect(sql).toMatch(/UPDATE oauth_refresh_tokens[\s\S]*WHERE \(id = \$1 OR family_id = \$1\) AND client_id = \$2[\s\S]*UPDATE oauth_access_tokens SET revoked_at = NOW\(\)/);
      // The family is the grant's first token, so its successor (the
      // attacker's token) is revoked too.
      expect(values).toEqual([r1, 'client-uuid']);
      expect(db.withTransaction).not.toHaveBeenCalled();
    });

    test('a replayed first token of a grant uses its own id as the family', async () => {
      const secret = 'b'.repeat(64);
      db.query
        .mockResolvedValueOnce({ rows: [{ id: r1, family_id: null, client_id: 'client-uuid', revoked_at: new Date(), token_hash: await originalHashToken(secret) }] })
        .mockResolvedValueOnce({ rows: [] });
      await expect(oauth2Service.refreshAccessToken(`${r1}.${secret}`, 'mcp_0123', { rotate: true })).rejects.toThrow('reuse');
      expect(db.query.mock.calls[1][1]).toEqual([r1, 'client-uuid']);
    });

    test('a wrong secret for a revoked token does not revoke anything', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: r1, family_id: null, client_id: 'client-uuid', revoked_at: new Date(), token_hash: await originalHashToken('c'.repeat(64)) }] });
      await expect(oauth2Service.refreshAccessToken(`${r1}.${'d'.repeat(64)}`, 'mcp_0123', { rotate: true })).rejects.toThrow('Invalid refresh token');
      expect(db.query).toHaveBeenCalledTimes(1);
    });

    test('without rotation (Discourse) a revoked token is just invalid, with no hash check', async () => {
      oauth2Service.verifyToken = jest.fn();
      db.query.mockResolvedValueOnce({ rows: [{ id: r1, family_id: null, client_id: 'client-uuid', revoked_at: new Date(), token_hash: 'h' }] });
      await expect(oauth2Service.refreshAccessToken(`${r1}.${'e'.repeat(64)}`, 'discourse', {})).rejects.toThrow('Invalid refresh token');
      expect(oauth2Service.verifyToken).not.toHaveBeenCalled();
      expect(db.query).toHaveBeenCalledTimes(1);
    });

    test('rotation records the family on the new refresh token', async () => {
      oauth2Service.hashToken = jest.fn(async () => 'hash');
      const client = { query: jest.fn() };
      db.withTransaction.mockImplementation(async fn => fn(client));
      client.query
        .mockResolvedValueOnce({ rows: [{ id: r2 }] })
        .mockResolvedValueOnce({ rows: [{ id: 'at-3', expires_at: new Date() }] })
        .mockResolvedValueOnce({ rows: [{ id: 'rt-3' }] });
      await oauth2Service.issueFromRefreshRow({ id: r2, family_id: r1, client_id: 'client-uuid', user_id: 'u', scopes: ['trades:read'], resource: MCP }, { rotate: true });
      const [sql, values] = client.query.mock.calls[2];
      expect(sql).toContain('family_id');
      expect(values[7]).toBe(r1);
    });

    test('public clients get no legacy token scan on refresh or revoke', async () => {
      await expect(oauth2Service.refreshAccessToken('not-a-dotted-token', 'mcp_0123', { rotate: true, legacyLookup: false }))
        .rejects.toThrow('Invalid refresh token');
      await expect(oauth2Service.revokeToken('not-a-dotted-token', 'mcp_0123', { legacyLookup: false })).resolves.toBe(false);
      expect(db.query).not.toHaveBeenCalled();
    });
  });

  test('cleanup keeps expired access tokens that a refresh token still points at', async () => {
    db.query.mockResolvedValue({ rowCount: 0 });
    await oauth2Service.cleanupExpired();
    const statements = db.query.mock.calls.map(call => call[0].replace(/\s+/g, ' '));
    const refreshIndex = statements.findIndex(sql => sql.startsWith('DELETE FROM oauth_refresh_tokens'));
    const accessIndex = statements.findIndex(sql => sql.startsWith('DELETE FROM oauth_access_tokens'));
    expect(refreshIndex).toBeGreaterThanOrEqual(0);
    expect(accessIndex).toBeGreaterThan(refreshIndex);
    expect(statements[accessIndex]).toMatch(/NOT EXISTS \(SELECT 1 FROM oauth_refresh_tokens rt WHERE rt\.access_token_id = at\.id\)/);
    // Rotation leaves revoked rows; they go once expired.
    expect(statements[refreshIndex]).toBe('DELETE FROM oauth_refresh_tokens WHERE expires_at < NOW()');
  });
});
