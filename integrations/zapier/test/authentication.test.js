'use strict';

const nock = require('nock');
const zapier = require('zapier-platform-core');
const App = require('../index');
const { normalizeServerUrl } = require('../lib/config');
const { KEY, api, authData, parseAppError, v1Error } = require('./helpers');

const appTester = zapier.createAppTester(App);

describe('authentication', () => {
  it('tests the key against /api/v1/trades/recent with X-API-Key', async () => {
    api()
      .get('/api/v1/trades/recent')
      .query({ limit: 1 })
      .reply(200, { data: [], pagination: { limit: 1, offset: 0, total: 0, hasMore: false } });

    const result = await appTester(App.authentication.test, { authData: authData() });
    expect(result.data).toEqual([]);
  });

  it('uses a self-hosted server URL when one is given', async () => {
    nock('https://journal.example.com')
      .matchHeader('x-api-key', KEY)
      .get('/api/v1/trades/recent')
      .query({ limit: 1 })
      .reply(200, { data: [] });

    await appTester(App.authentication.test, {
      authData: authData({ server_url: 'journal.example.com/api/v1/' })
    });
  });

  it('rejects a server URL that answers with a web page instead of the API', async () => {
    nock('https://journal.example.com')
      .get('/api/v1/trades/recent')
      .query({ limit: 1 })
      .reply(200, '<!doctype html><html><body>TradeTally</body></html>', { 'Content-Type': 'text/html' });

    const error = await appTester(App.authentication.test, {
      authData: authData({ server_url: 'https://journal.example.com' })
    }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({ code: 'UnexpectedResponse' });
    expect(parseAppError(error).message).toMatch(/Server URL/);
  });

  it('rejects JSON that is not the trades envelope', async () => {
    api().get('/api/v1/trades/recent').query({ limit: 1 }).reply(200, { status: 'ok' });

    const error = await appTester(App.authentication.test, { authData: authData() }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({ code: 'UnexpectedResponse' });
  });

  it('asks the user to reconnect when the key is revoked', async () => {
    api().get('/api/v1/trades/recent').query(true).reply(401, v1Error('API_KEY_INACTIVE', 'API key is inactive'));

    const error = await appTester(App.authentication.test, { authData: authData() }).catch((e) => e);
    expect(error.name).toBe('ExpiredAuthError');
    expect(error.message).toMatch(/API key is inactive/);
  });

  it('does not expire the connection on a generic 401', async () => {
    api().get('/api/v1/trades/recent').query(true).reply(401, v1Error('UNAUTHORIZED', 'Please authenticate'));

    const error = await appTester(App.authentication.test, { authData: authData() }).catch((e) => e);
    expect(error.name).toBe('AppError');
    expect(parseAppError(error)).toMatchObject({ code: 'UNAUTHORIZED', status: 401 });
  });

  it('explains when Pro is required', async () => {
    api().get('/api/v1/trades/recent').query(true).reply(403, v1Error('PRO_TIER_REQUIRED', 'API access requires a Pro subscription'));

    const error = await appTester(App.authentication.test, { authData: authData() }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({
      message: 'API access requires a Pro subscription',
      code: 'PRO_TIER_REQUIRED',
      status: 403
    });
  });

  it('never reaches the real network from tests', async () => {
    const error = await appTester(App.authentication.test, { authData: authData() }).catch((e) => e);
    expect(String(error.message)).toMatch(/Nock: Disallowed net connect/);
  });

  it('labels the connection with the server host and nothing from the key', async () => {
    const label = await appTester(App.authentication.connectionLabel, { authData: authData(), inputData: {} });
    expect(label).toBe('tradetally.io');
    const selfHosted = await appTester(App.authentication.connectionLabel, {
      authData: authData({ server_url: 'https://journal.example.com' }),
      inputData: {}
    });
    expect(selfHosted).toBe('journal.example.com');
  });
});

describe('normalizeServerUrl', () => {
  it.each([
    [undefined, 'https://tradetally.io'],
    ['', 'https://tradetally.io'],
    ['https://tradetally.example.com/', 'https://tradetally.example.com'],
    ['tradetally.example.com', 'https://tradetally.example.com'],
    ['https://10.0.0.5:3000/api', 'https://10.0.0.5:3000'],
    ['https://example.com/journal/api/v1', 'https://example.com/journal']
  ])('%p -> %p', (input, expected) => {
    expect(normalizeServerUrl(input)).toBe(expected);
  });

  it('rejects plain http, other schemes, and garbage', () => {
    expect(() => normalizeServerUrl('http://example.com')).toThrow(/must use https/);
    expect(() => normalizeServerUrl('ftp://example.com')).toThrow(/must use https/);
    expect(() => normalizeServerUrl('https://exa mple.com')).toThrow(/not a valid server URL/);
  });
});
