jest.mock('axios', () => {
  const fn = jest.fn();
  fn.post = jest.fn();
  fn.get = jest.fn();
  return fn;
});
jest.mock('../../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../../src/utils/logger', () => ({ info: jest.fn(), logError: jest.fn(), warn: jest.fn() }));

const axios = require('axios');
const notionClient = require('../../../src/services/exportSync/notionClient');
const notionSync = require('../../../src/services/exportSync/notionSync');
const { createRateLimitedQueue } = require('../../../src/services/exportSync/http');

function httpError(status, data = {}, headers = {}) {
  const error = new Error(`Request failed with status code ${status}`);
  error.response = { status, data, headers };
  return error;
}

function record(overrides = {}) {
  return {
    tradeId: 'trade-1',
    date: '2026-11-30',
    symbol: 'AAPL',
    side: 'long',
    quantity: 10,
    entryPrice: 100,
    exitPrice: 110,
    pnl: 98.5,
    commission: 1,
    fees: 0.5,
    rMultiple: null,
    tags: ['gap, go', 'a+'],
    strategy: 'momentum',
    notes: 'n'.repeat(2500),
    link: 'https://app.example.com/trades/trade-1',
    sourceVersion: 'v1',
    externalId: null,
    ...overrides
  };
}

const noSleep = () => Promise.resolve();

beforeEach(() => {
  jest.clearAllMocks();
  axios.mockReset();
  process.env.NOTION_CLIENT_ID = 'nid';
  process.env.NOTION_CLIENT_SECRET = 'nsecret';
  process.env.NOTION_REDIRECT_URI = 'https://api.example.com/api/export-sync/notion/callback';
});

describe('export currency (astra #1)', () => {
  test('the database has a Currency select and each page fills it', () => {
    expect(notionSync.databaseSchema().Currency).toEqual({ type: 'select', select: { options: [] } });
    expect(notionSync.recordToProperties(record({ currency: 'EUR' })).Currency).toEqual({ select: { name: 'EUR' } });
  });
});

describe('Notion OAuth', () => {
  test('authorization URL carries owner=user and the state', () => {
    const url = new URL(notionClient.getAuthorizationUrl('s-1'));
    expect(url.origin + url.pathname).toBe('https://api.notion.com/v1/oauth/authorize');
    expect(url.searchParams.get('owner')).toBe('user');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('state')).toBe('s-1');
  });

  test('token exchange uses HTTP Basic client credentials and JSON body', async () => {
    axios.post.mockResolvedValueOnce({ data: { access_token: 'ntn_a', refresh_token: 'ntn_r', workspace_name: 'Desk', workspace_id: 'w1', bot_id: 'b' } });
    const tokens = await notionClient.exchangeCode('code-1');
    const [url, body, options] = axios.post.mock.calls[0];
    expect(url).toBe('https://api.notion.com/v1/oauth/token');
    expect(body).toEqual({ grant_type: 'authorization_code', code: 'code-1', redirect_uri: process.env.NOTION_REDIRECT_URI });
    expect(options.headers.Authorization).toBe(`Basic ${Buffer.from('nid:nsecret').toString('base64')}`);
    expect(options.headers['Notion-Version']).toBe(notionClient.NOTION_VERSION);
    expect(tokens).toMatchObject({ accessToken: 'ntn_a', refreshToken: 'ntn_r', workspaceName: 'Desk', expiresAt: null });
  });

  test('refresh returns the rotated refresh token', async () => {
    axios.post.mockResolvedValueOnce({ data: { access_token: 'a2', refresh_token: 'r2' } });
    const tokens = await notionClient.refreshAccessToken('r1');
    expect(axios.post.mock.calls[0][1]).toEqual({ grant_type: 'refresh_token', refresh_token: 'r1' });
    expect(tokens).toMatchObject({ accessToken: 'a2', refreshToken: 'r2' });
  });

  test('a rejected refresh means reconnect', async () => {
    axios.post.mockRejectedValueOnce(httpError(400, { code: 'invalid_grant' }));
    await expect(notionClient.refreshAccessToken('r1')).rejects.toMatchObject({ code: 'reauth_required' });
  });

  test('revoke posts the token with Basic auth', async () => {
    axios.post.mockResolvedValueOnce({ data: { request_id: 'x' } });
    await notionClient.revokeToken('ntn_a');
    const [url, body, options] = axios.post.mock.calls[0];
    expect(url).toBe('https://api.notion.com/v1/oauth/revoke');
    expect(body).toEqual({ token: 'ntn_a' });
    expect(options.headers.Authorization).toMatch(/^Basic /);
  });
});

describe('Notion property mapping', () => {
  test('typed properties, comma-free options, rich text capped at 2000', () => {
    const properties = notionSync.recordToProperties(record());
    expect(properties.Symbol.title[0].text.content).toBe('AAPL');
    expect(properties.Date).toEqual({ date: { start: '2026-11-30' } });
    expect(properties.Side).toEqual({ select: { name: 'long' } });
    expect(properties['P&L']).toEqual({ number: 98.5 });
    expect(properties['R-multiple']).toEqual({ number: null });
    expect(properties.Tags.multi_select).toEqual([{ name: 'gap go' }, { name: 'a+' }]);
    expect(properties.Notes.rich_text[0].text.content).toHaveLength(2000);
    expect(properties['Trade ID'].rich_text[0].text.content).toBe('trade-1');
    expect(properties.Link).toEqual({ url: 'https://app.example.com/trades/trade-1' });
  });

  test('database schema declares every written property', () => {
    const schema = notionSync.databaseSchema();
    expect(Object.keys(schema).sort()).toEqual(Object.keys(notionSync.recordToProperties(record())).sort());
    expect(schema.Symbol.type).toBe('title');
  });
});

describe('Notion rate limiting', () => {
  test('429 waits Retry-After seconds then retries', async () => {
    const sleep = jest.fn().mockResolvedValue();
    const api = notionClient.createApi({ sleep, minIntervalMs: 0 });
    axios
      .mockRejectedValueOnce(httpError(429, { code: 'rate_limited' }, { 'retry-after': '2' }))
      .mockResolvedValueOnce({ data: { id: 'db', data_sources: [] } });
    await expect(api.getDatabase('tok', 'db')).resolves.toEqual({ id: 'db', data_sources: [] });
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(axios).toHaveBeenCalledTimes(2);
    expect(axios.mock.calls[0][0].headers['Notion-Version']).toBe(notionClient.NOTION_VERSION);
  });

  test('a 5xx on a page create (non-idempotent) is not retried', async () => {
    const api = notionClient.createApi({ sleep: noSleep, minIntervalMs: 0 });
    axios.mockRejectedValueOnce(httpError(503));
    await expect(api.createPage('tok', {})).rejects.toThrow('503');
    expect(axios).toHaveBeenCalledTimes(1);
  });

  test('queue spaces request starts by the minimum interval', async () => {
    let clock = 0;
    const sleeps = [];
    const sleep = jest.fn(async ms => { sleeps.push(ms); clock += ms; });
    const schedule = createRateLimitedQueue({ minIntervalMs: 350, sleep, now: () => clock });
    const starts = [];
    await Promise.all([1, 2, 3].map(() => schedule(async () => { starts.push(clock); })));
    expect(starts).toEqual([0, 350, 700]);
  });
});

describe('Notion syncBatch', () => {
  const connection = { targetId: 'db-1', targetSubId: 'ds-1' };
  const call = fn => fn('tok');

  function routeRequests(handlers) {
    axios.mockImplementation(async request => {
      for (const [match, handler] of handlers) {
        if (match(request)) return { data: await handler(request) };
      }
      throw new Error(`unexpected ${request.method} ${request.url}`);
    });
  }

  const isGetDb = r => r.method === 'get' && r.url.endsWith('/databases/db-1');
  const isQuery = r => r.method === 'post' && r.url.endsWith('/data_sources/ds-1/query');
  const isCreate = r => r.method === 'post' && r.url.endsWith('/pages');
  const isPatch = r => r.method === 'patch' && r.url.includes('/pages/');

  test('looks up unmapped trades by Trade ID (100 per query), updates found pages, creates the rest', async () => {
    const records = Array.from({ length: 150 }, (_, i) => record({ tradeId: `t-${i}` }));
    let created = 0;
    routeRequests([
      [isGetDb, () => ({ id: 'db-1', data_sources: [{ id: 'ds-1' }] })],
      [isQuery, request => {
        const ids = (request.data.filter.or || [request.data.filter]).map(f => f.rich_text.equals);
        expect(request.params).toEqual({ filter_properties: ['Trade ID'] });
        return {
          results: ids.filter(id => id === 't-3' || id === 't-120').map(id => ({
            id: `page-${id}`,
            properties: { 'Trade ID': { rich_text: [{ plain_text: id }] } }
          })),
          has_more: false
        };
      }],
      [isPatch, () => ({})],
      [isCreate, () => ({ id: `new-${created++}` })]
    ]);

    const api = notionClient.createApi({ sleep: noSleep, minIntervalMs: 0 });
    const result = await notionSync.syncBatch({ call, api, connection, records, removed: [] });

    const queries = axios.mock.calls.filter(([r]) => isQuery(r));
    expect(queries.map(([r]) => r.data.filter.or.length)).toEqual([100, 50]);
    expect(axios.mock.calls.filter(([r]) => isPatch(r)).map(([r]) => r.url)).toEqual([
      'https://api.notion.com/v1/pages/page-t-3',
      'https://api.notion.com/v1/pages/page-t-120'
    ]);
    expect(created).toBe(148);
    const createBody = axios.mock.calls.find(([r]) => isCreate(r))[0].data;
    expect(createBody.parent).toEqual({ type: 'data_source_id', data_source_id: 'ds-1' });
    expect(result.items).toHaveLength(150);
    expect(result.items.find(item => item.tradeId === 't-3').externalId).toBe('page-t-3');
  });

  test('recreates a page the user deleted and trashes pages of removed trades', async () => {
    routeRequests([
      [isGetDb, () => ({ id: 'db-1', data_sources: [{ id: 'ds-1' }] })],
      [r => isPatch(r) && r.url.endsWith('/pages/gone'), () => { throw httpError(404, { code: 'object_not_found' }); }],
      [r => isPatch(r) && r.url.endsWith('/pages/old-page'), () => ({})],
      [isQuery, () => ({ results: [], has_more: false })],
      [isCreate, () => ({ id: 'fresh' })]
    ]);
    const api = notionClient.createApi({ sleep: noSleep, minIntervalMs: 0 });
    const result = await notionSync.syncBatch({
      call,
      api,
      connection,
      records: [record({ tradeId: 't-1', externalId: 'gone' })],
      removed: [{ tradeId: 't-del', externalId: 'old-page' }]
    });
    const trash = axios.mock.calls.find(([r]) => r.url.endsWith('/pages/old-page'))[0];
    expect(trash.data).toEqual({ in_trash: true });
    expect(result.items).toEqual([{ tradeId: 't-1', externalId: 'fresh', sourceVersion: 'v1' }]);
    expect(result.removedTradeIds).toEqual(['t-del']);
  });

  test('a deleted page whose replacement already exists is updated, not created again (astra #3)', async () => {
    // A previous run created "replacement" and failed before recording it.
    routeRequests([
      [isGetDb, () => ({ id: 'db-1', data_sources: [{ id: 'ds-1' }] })],
      [r => isPatch(r) && r.url.endsWith('/pages/gone'), () => { throw httpError(404, { code: 'object_not_found' }); }],
      [r => isPatch(r) && r.url.endsWith('/pages/replacement'), () => ({})],
      [isQuery, () => ({ results: [{ id: 'replacement', properties: { 'Trade ID': { rich_text: [{ plain_text: 't-1' }] } } }], has_more: false })],
      [isCreate, () => ({ id: 'duplicate' })]
    ]);
    const api = notionClient.createApi({ sleep: noSleep, minIntervalMs: 0 });
    const result = await notionSync.syncBatch({
      call,
      api,
      connection,
      records: [record({ tradeId: 't-1', externalId: 'gone' })],
      removed: []
    });
    expect(axios.mock.calls.some(([r]) => isCreate(r))).toBe(false);
    expect(result.items).toEqual([{ tradeId: 't-1', externalId: 'replacement', sourceVersion: 'v1' }]);
  });

  test('keeps written pages on failure and skips a trade Notion rejects', async () => {
    let creates = 0;
    routeRequests([
      [isGetDb, () => ({ id: 'db-1', data_sources: [{ id: 'ds-1' }] })],
      [isQuery, () => ({ results: [], has_more: false })],
      [isCreate, request => {
        creates += 1;
        if (request.data.properties['Trade ID'].rich_text[0].text.content === 't-bad') {
          throw httpError(400, { code: 'validation_error', message: 'body.properties.Date.date.start should be a valid ISO 8601 date string' });
        }
        if (request.data.properties['Trade ID'].rich_text[0].text.content === 't-down') {
          throw httpError(503, { code: 'service_unavailable' });
        }
        return { id: `p-${creates}` };
      }]
    ]);
    const api = notionClient.createApi({ sleep: noSleep, minIntervalMs: 0 });
    const error = await notionSync.syncBatch({
      call,
      api,
      connection,
      records: [record({ tradeId: 't-ok' }), record({ tradeId: 't-bad' }), record({ tradeId: 't-down' }), record({ tradeId: 't-never' })],
      removed: []
    }).catch(e => e);

    expect(error.response.status).toBe(503);
    expect(error.partial.items.map(item => item.tradeId)).toEqual(['t-ok', 't-bad']);
    expect(error.partial.rejected).toEqual([{ tradeId: 't-bad', message: expect.stringContaining('ISO 8601') }]);
  });

  test('a missing property marks the database layout as changed', async () => {
    routeRequests([
      [isGetDb, () => ({ id: 'db-1', data_sources: [{ id: 'ds-1' }] })],
      [isPatch, () => { throw httpError(400, { code: 'validation_error', message: 'Trade ID is not a property that exists.' }); }]
    ]);
    const api = notionClient.createApi({ sleep: noSleep, minIntervalMs: 0 });
    await expect(notionSync.syncBatch({ call, api, connection, records: [record({ externalId: 'p1' })], removed: [] }))
      .rejects.toMatchObject({ code: 'layout_changed' });
  });

  test('a trashed database is reported as target_missing', async () => {
    routeRequests([[isGetDb, () => ({ id: 'db-1', in_trash: true, data_sources: [{ id: 'ds-1' }] })]]);
    const api = notionClient.createApi({ sleep: noSleep, minIntervalMs: 0 });
    await expect(notionSync.syncBatch({ call, api, connection, records: [record()], removed: [] }))
      .rejects.toMatchObject({ code: 'target_missing' });
  });

  test('provision falls back to GET database when create returns the partial shape', async () => {
    routeRequests([
      [r => r.method === 'post' && r.url.endsWith('/databases'), () => ({ object: 'database', id: 'db-9' })],
      [r => r.method === 'get' && r.url.endsWith('/databases/db-9'), () => ({ id: 'db-9', url: 'https://www.notion.so/db9', data_sources: [{ id: 'ds-9' }] })]
    ]);
    const api = notionClient.createApi({ sleep: noSleep, minIntervalMs: 0 });
    const target = await notionSync.provision(call, api, 'page-1');
    expect(target).toEqual({ targetId: 'db-9', targetSubId: 'ds-9', targetUrl: 'https://www.notion.so/db9' });
    const body = axios.mock.calls[0][0].data;
    expect(body.parent).toEqual({ type: 'page_id', page_id: 'page-1' });
    expect(body.title[0].text.content).toBe('TradeTally trades');
    expect(Object.keys(body.initial_data_source.properties)).toContain('Trade ID');
  });

  test('candidate pages are the tops of the shared trees', async () => {
    routeRequests([[r => r.url.endsWith('/search'), () => ({
      results: [
        { object: 'page', id: 'p1', parent: { type: 'workspace', workspace: true }, properties: { title: { type: 'title', title: [{ plain_text: 'Journal' }] } } },
        { object: 'page', id: 'p2', parent: { type: 'page_id', page_id: 'p1' }, properties: {} },
        { object: 'page', id: 'p3', parent: { type: 'page_id', page_id: 'unshared' }, properties: { Name: { type: 'title', title: [{ plain_text: 'Trading' }] } } }
      ],
      has_more: false
    })]]);
    const api = notionClient.createApi({ sleep: noSleep, minIntervalMs: 0 });
    const pages = await notionSync.listCandidatePages(call, api);
    expect(pages.map(page => [page.id, page.title])).toEqual([['p1', 'Journal'], ['p3', 'Trading']]);
  });
  test('keeps searching past busy database rows until a shared page turns up (review #10)', async () => {
    let request = 0;
    routeRequests([[r => r.url.endsWith('/search'), () => {
      request += 1;
      const rows = Array.from({ length: 100 }, (_, i) => ({
        object: 'page', id: `row-${request}-${i}`, parent: { type: 'data_source_id', data_source_id: 'ds-busy' }, properties: {}
      }));
      // The shared page is older than 500 recently edited database rows.
      if (request === 6) rows.push({ object: 'page', id: 'shared', parent: { type: 'workspace', workspace: true }, properties: { title: { type: 'title', title: [{ plain_text: 'Trading' }] } } });
      return { results: rows, has_more: true, next_cursor: `c${request}` };
    }]]);
    const api = notionClient.createApi({ sleep: noSleep, minIntervalMs: 0 });
    const pages = await notionSync.listCandidatePages(call, api);
    expect(pages.map(page => page.id)).toEqual(['shared']);
    expect(request).toBe(6);
  });

  test('stops after the first pages once a candidate exists', async () => {
    let request = 0;
    routeRequests([[r => r.url.endsWith('/search'), () => {
      request += 1;
      return { results: [{ object: 'page', id: `p${request}`, parent: { type: 'workspace', workspace: true }, properties: {} }], has_more: true, next_cursor: `c${request}` };
    }]]);
    const api = notionClient.createApi({ sleep: noSleep, minIntervalMs: 0 });
    await notionSync.listCandidatePages(call, api);
    expect(request).toBe(3);
  });
});
