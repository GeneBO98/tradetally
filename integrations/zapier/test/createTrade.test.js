'use strict';

const zapier = require('zapier-platform-core');
const App = require('../index');
const { buildTradeBody } = require('../lib/tradeBody');
const { api, authData, parseAppError, v1Error } = require('./helpers');

const appTester = zapier.createAppTester(App);
const perform = App.creates.create_trade.operation.perform;

const created = {
  id: '11111111-2222-4333-8444-555555555555',
  symbol: 'AAPL',
  side: 'long',
  quantity: 100,
  entry_price: 150.25,
  exit_price: null,
  trade_date: '2026-11-20'
};

describe('buildTradeBody', () => {
  it('sends only schema fields, drops blanks, and coerces types', () => {
    const body = buildTradeBody({
      symbol: ' aapl ',
      side: 'LONG',
      quantity: '100',
      entryPrice: '150.25',
      entryTime: '2026-11-20T14:35:00Z',
      exitPrice: '',
      exitTime: null,
      commission: '-0.35',
      tags: ['momentum', ' gap ', '', 'momentum'],
      notes: '',
      confidence: '7.6',
      somethingElse: 'ignored'
    });

    expect(body).toEqual({
      symbol: 'AAPL',
      side: 'long',
      quantity: 100,
      entryPrice: 150.25,
      entryTime: '2026-11-20T14:35:00Z',
      commission: -0.35,
      tags: ['momentum', 'gap'],
      confidence: 7
    });
  });

  it('keeps option fields only for options and trims the expiration to a date', () => {
    const base = {
      symbol: 'AAPL250117C00150000',
      side: 'long',
      quantity: 1,
      entryPrice: 2.5,
      entryTime: '2026-11-20T14:35:00Z',
      underlyingSymbol: 'AAPL',
      optionType: 'CALL',
      strikePrice: '150',
      expirationDate: '2027-01-17T00:00:00-05:00',
      contractYear: 2027
    };

    expect(buildTradeBody({ ...base, instrumentType: 'option' })).toMatchObject({
      instrumentType: 'option',
      underlyingSymbol: 'AAPL',
      optionType: 'call',
      strikePrice: 150,
      expirationDate: '2027-01-17'
    });
    expect(buildTradeBody({ ...base, instrumentType: 'option' }).contractYear).toBeUndefined();

    const stock = buildTradeBody(base);
    expect(stock.underlyingSymbol).toBeUndefined();
    expect(stock.strikePrice).toBeUndefined();
  });

  it('accepts comma-separated tags from a mapped text field', () => {
    expect(buildTradeBody({ tags: 'a, b,,c' }).tags).toEqual(['a', 'b', 'c']);
  });

  it('normalizes a mapped instrument type before keeping contract fields', () => {
    const body = buildTradeBody({
      symbol: 'ESZ6',
      side: 'long',
      instrumentType: ' FUTURE ',
      underlyingAsset: 'ES',
      contractMonth: 'dec',
      contractYear: '2026',
      pointValue: '50'
    });
    expect(body).toMatchObject({
      instrumentType: 'future',
      underlyingAsset: 'ES',
      contractMonth: 'DEC',
      contractYear: 2026,
      pointValue: 50
    });
    expect(buildTradeBody({ instrumentType: 'Option', strikePrice: '150' })).toMatchObject({
      instrumentType: 'option',
      strikePrice: 150
    });
  });

  it('drops empty list items instead of saving "null" tags', () => {
    expect(buildTradeBody({ tags: [null, 'a', undefined, ' ', 'b'] }).tags).toEqual(['a', 'b']);
    expect(buildTradeBody({ tags: [null, undefined] }).tags).toBeUndefined();
  });

  it('rejects non-numeric numbers', () => {
    expect(() => buildTradeBody({ quantity: 'ten' })).toThrow(/"quantity" must be a number/);
  });
});

describe('Create Trade', () => {
  const inputData = {
    symbol: 'aapl',
    side: 'long',
    quantity: 100,
    entryPrice: 150.25,
    entryTime: '2026-11-20T14:35:00Z',
    instrumentType: 'stock'
  };

  it('posts to /api/v1/trades and returns the trade', async () => {
    api()
      .post('/api/v1/trades', {
        symbol: 'AAPL',
        side: 'long',
        quantity: 100,
        entryPrice: 150.25,
        entryTime: '2026-11-20T14:35:00Z',
        instrumentType: 'stock'
      })
      .reply(201, { trade: created });

    const result = await appTester(perform, { authData: authData(), inputData });
    expect(result).toEqual({ ...created, duplicate: false });
  });

  it('treats a duplicate as success and flags it', async () => {
    api().post('/api/v1/trades').reply(200, { trade: created, duplicate: true });

    const result = await appTester(perform, { authData: authData(), inputData });
    expect(result.duplicate).toBe(true);
    expect(result.id).toBe(created.id);
  });

  it('shows the validation message from TradeTally', async () => {
    api()
      .post('/api/v1/trades')
      .reply(400, v1Error('VALIDATION_ERROR', 'entryPrice: "entryPrice" must be a positive number'));

    const error = await appTester(perform, { authData: authData(), inputData: { ...inputData, entryPrice: -1 } }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({
      message: 'entryPrice: "entryPrice" must be a positive number',
      status: 400
    });
  });

  it('explains a missing write scope', async () => {
    api()
      .post('/api/v1/trades')
      .reply(403, v1Error('INSUFFICIENT_SCOPE', 'Missing required scope: trades:write', { requiredScope: 'trades:write' }));

    const error = await appTester(perform, { authData: authData(), inputData }).catch((e) => e);
    expect(parseAppError(error).message).toMatch(/missing a permission \(trades:write\)/);
  });

  it('fails when TradeTally does not return the created trade', async () => {
    api().post('/api/v1/trades').reply(200, '<!doctype html><html></html>', { 'Content-Type': 'text/html' });

    const error = await appTester(perform, { authData: authData(), inputData }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({ code: 'UnexpectedResponse' });
  });

  it('fails when the trade has no id', async () => {
    api().post('/api/v1/trades').reply(201, { trade: null });

    const error = await appTester(perform, { authData: authData(), inputData }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({ code: 'UnexpectedResponse' });
  });

  it('reports bad numeric input before calling the API', async () => {
    const error = await appTester(perform, { authData: authData(), inputData: { ...inputData, quantity: 'lots' } }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({ code: 'InvalidInput' });
  });

  it('adds option fields to the form only for options', async () => {
    const fields = App.creates.create_trade.operation.inputFields;
    const dynamic = fields.find((field) => typeof field === 'function');
    const keys = (data) => dynamic(null, { inputData: data }).map((f) => f.key);

    expect(keys({ instrumentType: 'option' })).toContain('strikePrice');
    expect(keys({ instrumentType: 'future' })).toContain('pointValue');
    expect(keys({ instrumentType: 'stock' })).toEqual([]);
    expect(keys({ instrumentType: 'Option' })).toContain('strikePrice');
  });
});
