jest.mock('../../src/services/mcp/mcpAuth', () => ({
  authenticateMcpRequest: jest.fn()
}));
jest.mock('../../src/services/mcp/mcpTools', () => {
  const actual = jest.requireActual('../../src/services/mcp/mcpTools');
  return {
    ...actual,
    buildToolContext: jest.fn(async (user, scopes) => ({ userId: user.id, scopes })),
    runTool: jest.fn()
  };
});
jest.mock('../../src/middleware/auth', () => ({
  authenticate: (req, res, next) => {
    req.user = { id: 'session-user' };
    next();
  }
}));
jest.mock('../../src/services/tierService', () => ({
  getUserTier: jest.fn(async () => 'pro')
}));

const express = require('express');
const request = require('supertest');
const { authenticateMcpRequest } = require('../../src/services/mcp/mcpAuth');
const mcpTools = require('../../src/services/mcp/mcpTools');
const mcpRoutes = require('../../src/routes/mcp.routes');
const wellKnownRoutes = require('../../src/routes/well-known.routes');

const ALL_SCOPES = ['trades:read', 'analytics:read', 'accounts:read'];
const MODERN = '2026-07-28';
const META = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientCapabilities': {}
};

function buildApp() {
  const app = express();
  app.use('/api/mcp', mcpRoutes);
  app.use('/.well-known', wellKnownRoutes);
  return app;
}

function signedIn(scopes = ALL_SCOPES, extra = {}) {
  authenticateMcpRequest.mockResolvedValue({
    ok: true,
    identity: { user: { id: 'user-1', timezone: 'UTC' }, method: 'oauth', scopes, tierBlocked: false, credentialId: 'tok-1', ...extra }
  });
}

function rpc(app, body, headers = {}) {
  let req = request(app).post('/api/mcp').set('Host', 'tradetally.example').set('Authorization', 'Bearer test-token');
  for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
  return req.send(body);
}

function modernHeaders(method, name) {
  const headers = { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': method };
  if (name) headers['Mcp-Name'] = name;
  return headers;
}

describe('MCP endpoint', () => {
  let app;
  const env = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...env, FRONTEND_URL: 'https://app.tradetally.example', MCP_SERVER_ENABLED: 'true' };
    app = buildApp();
  });

  afterAll(() => {
    process.env = env;
  });

  describe('authentication', () => {
    test('401 without a token carries the resource metadata challenge', async () => {
      authenticateMcpRequest.mockResolvedValue({ ok: false, status: 401, error: null, description: 'Authentication required' });
      const res = await request(app).post('/api/mcp').set('Host', 'tradetally.example')
        .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe(
        'Bearer scope="trades:read analytics:read accounts:read", resource_metadata="https://tradetally.example/.well-known/oauth-protected-resource/api/mcp"'
      );
      expect(res.body.error.code).toBe(-32600);
    });

    test('the challenge never carries control characters', () => {
      const { bearerChallenge } = require('../../src/controllers/mcp.controller');
      const fakeReq = { protocol: 'https', get: name => ({ host: 'tradetally.example' })[name.toLowerCase()] };
      const header = bearerChallenge(fakeReq, { error: 'invalid_token', description: 'bad\r\nSet-Cookie: x=1\u0000' });
      expect(header).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(header).toContain('error_description="badSet-Cookie: x=1"');
    });

    test('401 for a bad token names invalid_token', async () => {
      authenticateMcpRequest.mockResolvedValue({ ok: false, status: 401, error: 'invalid_token', description: 'Invalid or expired access token' });
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'ping' });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toMatch(/^Bearer error="invalid_token", error_description="Invalid or expired access token", scope="[^"]+", resource_metadata="https:\/\/tradetally\.example\/\.well-known\/oauth-protected-resource\/api\/mcp"$/);
    });

    test('503 when the credential store is unavailable, without a challenge', async () => {
      authenticateMcpRequest.mockResolvedValue({ ok: false, status: 503, error: 'temporarily_unavailable', description: 'Authentication temporarily unavailable' });
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'ping' });
      expect(res.status).toBe(503);
      expect(res.headers['www-authenticate']).toBeUndefined();
      expect(res.headers['retry-after']).toBe('5');
    });

    test('rejects an unknown Origin with 403 before authenticating', async () => {
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' });
      expect(res.status).toBe(403);
      expect(authenticateMcpRequest).not.toHaveBeenCalled();
    });

    test('accepts the app Origin', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://app.tradetally.example' });
      expect(res.status).toBe(200);
    });
  });

  describe('transport', () => {
    test('GET and DELETE are 405 with Allow: POST', async () => {
      const get = await request(app).get('/api/mcp');
      expect(get.status).toBe(405);
      expect(get.headers.allow).toBe('POST');
      const del = await request(app).delete('/api/mcp');
      expect(del.status).toBe(405);
    });

    test('malformed JSON is a -32700 parse error', async () => {
      signedIn();
      const res = await request(app).post('/api/mcp').set('Authorization', 'Bearer t')
        .set('Content-Type', 'application/json').send('{bad');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(-32700);
    });

    test('notifications get 202 with no body', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(res.status).toBe(202);
      expect(res.text).toBe('');
    });

    test('batches are rejected', async () => {
      signedIn();
      const res = await rpc(app, [{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(-32600);
    });

    test('404 when the server is switched off', async () => {
      process.env.MCP_SERVER_ENABLED = 'false';
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'ping' });
      expect(res.status).toBe(404);
      expect(authenticateMcpRequest).not.toHaveBeenCalled();
    });
  });

  describe('legacy clients (initialize handshake)', () => {
    test('initialize echoes a supported version', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      expect(res.status).toBe(200);
      expect(res.body.result.protocolVersion).toBe('2025-06-18');
      expect(res.body.result.capabilities).toEqual({ tools: { listChanged: false } });
      expect(res.body.result.serverInfo.name).toBe('tradetally');
      expect(res.body.result.resultType).toBeUndefined();
    });

    test('initialize with an unknown version gets the latest legacy version', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
      expect(res.body.result.protocolVersion).toBe('2025-11-25');
    });

    test('tools/list returns read-only tools filtered by scope', async () => {
      signedIn(['trades:read']);
      const res = await rpc(app, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-06-18' });
      expect(res.status).toBe(200);
      const names = res.body.result.tools.map(tool => tool.name);
      expect(names).toContain('list_trades');
      expect(names).not.toContain('get_performance_summary');
      for (const tool of res.body.result.tools) {
        expect(tool.annotations).toEqual(expect.objectContaining({ readOnlyHint: true, destructiveHint: false }));
      }
      expect(res.body.result.ttlMs).toBeUndefined();
    });

    test('unknown methods are a JSON-RPC error with HTTP 200', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 3, method: 'resources/list' });
      expect(res.status).toBe(200);
      expect(res.body.error.code).toBe(-32601);
    });

    test('an unsupported MCP-Protocol-Version header is rejected', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'MCP-Protocol-Version': '1900-01-01' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(-32022);
    });
  });

  describe('modern clients (per-request _meta)', () => {
    test('server/discover returns versions, capabilities and cache hints', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 'd', method: 'server/discover', params: { _meta: META } }, modernHeaders('server/discover'));
      expect(res.status).toBe(200);
      expect(res.body.result).toEqual(expect.objectContaining({
        resultType: 'complete',
        supportedVersions: expect.arrayContaining([MODERN, '2025-11-25']),
        capabilities: { tools: { listChanged: false } },
        ttlMs: expect.any(Number),
        cacheScope: 'public'
      }));
      expect(res.body.result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('tradetally');
    });

    test('tools/list is private-cacheable and complete', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } }, modernHeaders('tools/list'));
      expect(res.body.result.resultType).toBe('complete');
      expect(res.body.result.cacheScope).toBe('private');
      expect(res.body.result.tools).toHaveLength(mcpTools.TOOLS.length);
    });

    test('unsupported _meta version is 400 / -32022 with the supported list', async () => {
      signedIn();
      const meta = { ...META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' };
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'ping', params: { _meta: meta } }, { 'MCP-Protocol-Version': '1900-01-01', 'Mcp-Method': 'ping' });
      expect(res.status).toBe(400);
      expect(res.body.error).toEqual({
        code: -32022,
        message: 'Unsupported protocol version',
        data: { supported: expect.arrayContaining([MODERN]), requested: '1900-01-01' }
      });
    });

    test('missing client capabilities is invalid params', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'ping', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } } }, modernHeaders('ping'));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(-32602);
    });

    test('Mcp-Method mismatch is 400 / -32020', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } }, modernHeaders('ping'));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(-32020);
    });

    test('missing MCP-Protocol-Version header is 400 / -32020', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'ping', params: { _meta: META } }, { 'Mcp-Method': 'ping' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(-32020);
    });

    test('tools/call requires a matching Mcp-Name (base64 sentinel accepted)', async () => {
      signedIn();
      mcpTools.runTool.mockResolvedValue({ text: 'ok', structured: { ok: true } });
      const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_trades', arguments: {}, _meta: META } };

      const wrong = await rpc(app, body, modernHeaders('tools/call', 'get_trade'));
      expect(wrong.status).toBe(400);
      expect(wrong.body.error.code).toBe(-32020);

      const encoded = `=?base64?${Buffer.from('list_trades').toString('base64')}?=`;
      const good = await rpc(app, body, modernHeaders('tools/call', encoded));
      expect(good.status).toBe(200);
      expect(good.body.result.resultType).toBe('complete');
    });

    test('unknown methods are HTTP 404 / -32601', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'prompts/list', params: { _meta: META } }, modernHeaders('prompts/list'));
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe(-32601);
    });
  });

  describe('tools/call', () => {
    test('returns text, serialized JSON and structuredContent', async () => {
      signedIn();
      mcpTools.runTool.mockResolvedValue({ text: 'Summary', structured: { closed_trades: 3 } });
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_performance_summary', arguments: { symbol: 'AAPL' } } });
      expect(res.status).toBe(200);
      expect(res.body.result).toEqual({
        content: [{ type: 'text', text: 'Summary' }, { type: 'text', text: '{"closed_trades":3}' }],
        structuredContent: { closed_trades: 3 },
        isError: false
      });
      expect(mcpTools.buildToolContext).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), ALL_SCOPES);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    test('wrong scope is 403 insufficient_scope with the full scope set', async () => {
      signedIn(['trades:read']);
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_performance_summary', arguments: {} } });
      expect(res.status).toBe(403);
      expect(res.headers['www-authenticate']).toMatch(/^Bearer error="insufficient_scope", .*scope="trades:read analytics:read accounts:read", resource_metadata="[^"]+"$/);
      expect(mcpTools.runTool).not.toHaveBeenCalled();
    });

    test('unknown tool is a -32602 protocol error', async () => {
      signedIn();
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delete_everything' } });
      expect(res.status).toBe(200);
      expect(res.body.error.code).toBe(-32602);
    });

    test('input errors come back as isError results', async () => {
      signedIn();
      mcpTools.runTool.mockRejectedValue(new mcpTools.ToolInputError('start_date is not a valid date'));
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_calendar_pnl', arguments: { start_date: '2026-02-31' } } });
      expect(res.body.result).toEqual({ content: [{ type: 'text', text: 'start_date is not a valid date' }], isError: true });
    });

    test('unexpected failures do not leak details', async () => {
      signedIn();
      mcpTools.runTool.mockRejectedValue(new Error('relation "trades" does not exist'));
      const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_trades', arguments: {} } });
      expect(res.body.result.isError).toBe(true);
      expect(res.body.result.content[0].text).not.toMatch(/relation/);
    });

    test('a caller below Pro can list tools but each call explains the plan', async () => {
      authenticateMcpRequest.mockResolvedValue({
        ok: true,
        identity: { user: null, method: 'api_key', scopes: [], tierBlocked: true, currentTier: 'free' }
      });
      const list = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(list.body.result.tools.length).toBe(mcpTools.TOOLS.length);
      const call = await rpc(app, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_trades', arguments: {} } });
      expect(call.status).toBe(200);
      expect(call.body.result.isError).toBe(true);
      expect(call.body.result.content[0].text).toMatch(/Pro plan/);
      expect(mcpTools.runTool).not.toHaveBeenCalled();
    });
  });

  describe('discovery documents', () => {
    test('protected resource metadata is served at the root and path-suffixed locations', async () => {
      for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp']) {
        const res = await request(app).get(path).set('Host', 'tradetally.example');
        expect(res.status).toBe(200);
        expect(res.body).toEqual(expect.objectContaining({
          resource: 'https://tradetally.example/api/mcp',
          authorization_servers: ['https://tradetally.example'],
          scopes_supported: ALL_SCOPES,
          bearer_methods_supported: ['header']
        }));
      }
    });

    test('protected resource metadata is never stored by shared caches', async () => {
      const res = await request(app).get('/.well-known/oauth-protected-resource').set('Host', 'tradetally.example').set('X-Forwarded-Proto', 'evil');
      expect(res.status).toBe(200);
      expect(res.body.resource).toBe('https://tradetally.example/api/mcp');
      expect(res.headers['cache-control']).toBe('private, max-age=3600');
      expect(res.headers.vary).toMatch(/Host/);
      expect(res.headers.vary).toMatch(/X-Forwarded-Proto/);
    });

    test('authorization server metadata advertises what MCP clients need', async () => {
      const res = await request(app).get('/.well-known/oauth-authorization-server').set('Host', 'tradetally.example');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({
        issuer: 'https://tradetally.example',
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: expect.arrayContaining(['none']),
        registration_endpoint: 'https://tradetally.example/api/oauth/register',
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
        scopes_supported: expect.arrayContaining(ALL_SCOPES)
      }));
    });
  });

  describe('settings card info', () => {
    test('returns the server URL and tools', async () => {
      const res = await request(app).get('/api/mcp/info').set('Host', 'tradetally.example');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({
        enabled: true,
        serverUrl: 'https://tradetally.example/api/mcp',
        requiredTier: 'pro',
        tierOk: true
      }));
      expect(res.body.tools.map(tool => tool.name)).toContain('get_trade');
    });

    test('is rate limited (the router sits ahead of the global /api limiter)', async () => {
      let limitedApp;
      jest.isolateModules(() => {
        process.env.MCP_IP_RATE_LIMIT_MAX = '1';
        limitedApp = express().use('/api/mcp', require('../../src/routes/mcp.routes'));
      });
      expect((await request(limitedApp).get('/api/mcp/info')).status).toBe(200);
      expect((await request(limitedApp).get('/api/mcp/info')).status).toBe(429);
    });

    test('reports disabled when switched off', async () => {
      process.env.MCP_SERVER_ENABLED = 'false';
      const res = await request(app).get('/api/mcp/info');
      expect(res.body).toEqual({ enabled: false });
    });
  });
});
