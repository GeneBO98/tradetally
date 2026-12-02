'use strict';

const zapier = require('zapier-platform-core');
const App = require('../index');
const { api, authData, parseAppError, v1Error } = require('./helpers');

const appTester = zapier.createAppTester(App);
const perform = App.searches.find_trade.operation.perform;

const trade = { id: '3f6f1c52-8d1e-4c3b-9a65-2b7c1e0d4a11', symbol: 'AAPL', side: 'long', trade_date: '2026-11-20' };

describe('Find Trade', () => {
  it('finds a trade by id', async () => {
    api().get(`/api/v1/trades/${trade.id}`).reply(200, { trade });

    const results = await appTester(perform, { authData: authData(), inputData: { trade_id: ` ${trade.id} `, symbol: 'IGNORED' } });
    expect(results).toEqual([trade]);
  });

  it('returns no results for an unknown id', async () => {
    const unknown = '9f6f1c52-8d1e-4c3b-9a65-2b7c1e0d4a11';
    api().get(`/api/v1/trades/${unknown}`).reply(404, v1Error('NOT_FOUND', 'Trade not found'));

    const results = await appTester(perform, { authData: authData(), inputData: { trade_id: unknown } });
    expect(results).toEqual([]);
  });

  it('returns no results for an id that is not a trade ID, without calling the API', async () => {
    const results = await appTester(perform, { authData: authData(), inputData: { trade_id: 'nope' } });
    expect(results).toEqual([]);
  });

  it('asks to reconnect when the key is revoked during an id lookup', async () => {
    api().get(`/api/v1/trades/${trade.id}`).reply(401, v1Error('API_KEY_EXPIRED', 'API key has expired'));

    const error = await appTester(perform, { authData: authData(), inputData: { trade_id: trade.id } }).catch((e) => e);
    expect(error.name).toBe('ExpiredAuthError');
  });

  it('keeps the friendly scope message during an id lookup', async () => {
    api()
      .get(`/api/v1/trades/${trade.id}`)
      .reply(403, v1Error('INSUFFICIENT_SCOPE', 'Missing required scope: trades:read', { requiredScope: 'trades:read' }));

    const error = await appTester(perform, { authData: authData(), inputData: { trade_id: trade.id } }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({ code: 'INSUFFICIENT_SCOPE', status: 403 });
  });

  it('normalizes side and ignores a blank one (cleanInputData is off)', async () => {
    api().get('/api/v1/trades').query({ limit: 10, symbol: 'AAPL', symbolExact: 'true', side: 'short' }).reply(200, { data: [] });
    api().get('/api/v1/trades').query({ limit: 10, symbol: 'AAPL', symbolExact: 'true' }).reply(200, { data: [] });

    await appTester(perform, { authData: authData(), inputData: { symbol: 'AAPL', side: ' SHORT ' } });
    await appTester(perform, { authData: authData(), inputData: { symbol: 'AAPL', side: ' ' } });
  });

  it('accepts a numeric mapped symbol', async () => {
    api().get('/api/v1/trades').query({ limit: 10, symbol: '700', symbolExact: 'true' }).reply(200, { data: [] });

    const results = await appTester(perform, { authData: authData(), inputData: { symbol: 700 } });
    expect(results).toEqual([]);
  });

  it('searches by exact symbol and trade date', async () => {
    api()
      .get('/api/v1/trades')
      .query({ limit: 10, symbol: 'AAPL', symbolExact: 'true', startDate: '2026-11-20', endDate: '2026-11-20', side: 'long' })
      .reply(200, { data: [trade], pagination: { total: 1 } });

    const results = await appTester(perform, {
      authData: authData(),
      inputData: { trade_id: '', symbol: 'aapl', trade_date: '2026-11-20T09:30:00-05:00', side: 'long' }
    });
    expect(results).toEqual([trade]);
  });

  it('searches by symbol alone', async () => {
    api().get('/api/v1/trades').query({ limit: 10, symbol: 'ES', symbolExact: 'true' }).reply(200, { data: [] });

    const results = await appTester(perform, { authData: authData(), inputData: { symbol: 'es' } });
    expect(results).toEqual([]);
  });

  it('requires at least one search value', async () => {
    const error = await appTester(perform, { authData: authData(), inputData: { trade_id: '', symbol: ' ' } }).catch((e) => e);
    expect(parseAppError(error).message).toMatch(/trade ID, a symbol, or a trade date/);
  });

  it('rejects a malformed date', async () => {
    const error = await appTester(perform, { authData: authData(), inputData: { trade_date: 'yesterday' } }).catch((e) => e);
    expect(parseAppError(error).message).toMatch(/Use YYYY-MM-DD/);
  });
});

describe('Trade dropdown (hidden trigger)', () => {
  it('pages through trades with readable labels', async () => {
    api()
      .get('/api/v1/trades')
      .query({ limit: 50, offset: 50 })
      .reply(200, { data: [{ ...trade, quantity: 100, entry_time: '2026-11-20T14:35:00.000Z' }] });

    const results = await appTester(App.triggers.trade_list.operation.perform, {
      authData: authData(),
      meta: { page: 1 }
    });
    expect(results).toEqual([{
      id: trade.id,
      label: 'AAPL long 2026-11-20 qty 100',
      symbol: 'AAPL',
      side: 'long',
      trade_date: '2026-11-20'
    }]);
  });

  it('powers the Trade field in Find Trade', () => {
    const field = App.searches.find_trade.operation.inputFields.find((f) => f.key === 'trade_id');
    expect(field.dynamic).toBe('trade_list.id.label');
  });
});
