jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../../src/models/Trade', () => ({ create: jest.fn(), update: jest.fn() }));
jest.mock('../../src/models/BrokerConnection', () => ({ updateSyncLog: jest.fn() }));
jest.mock('../../src/services/analyticsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/utils/cache', () => ({ data: {}, del: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: jest.fn().mockResolvedValue('UTC') }));
jest.mock('../../src/services/achievementService', () => ({ checkAndAwardAchievements: jest.fn().mockResolvedValue() }));

const crypto = require('crypto');
const axios = require('axios');
const Trade = require('../../src/models/Trade');
const db = require('../../src/config/database');
const { computeTradePnl } = require('../../src/services/pnlEngine');
const coinbase = require('../../src/services/brokerSync/coinbaseService');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pem = privateKey.export({ type: 'sec1', format: 'pem' });
const keyName = 'organizations/org-1/apiKeys/key-1';
const bundle = { key_name: keyName, private_key: pem };
const connection = { id: 'conn', userId: 'user', apiCredentials: bundle, externalAccountId: 'abcdef12-3456-7890' };

const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString());
const cbFill = overrides => ({
  entry_id: 'e1', trade_id: 't1', order_id: 'o1', trade_time: '2026-10-01T10:00:00.123456Z', trade_type: 'FILL',
  price: '60000', size: '0.01', commission: '0.6', product_id: 'BTC-USD', side: 'BUY', size_in_quote: false,
  liquidity_indicator: 'TAKER', ...overrides
});

beforeEach(() => {
  jest.clearAllMocks();
  db.query.mockResolvedValue({ rows: [] });
  jest.spyOn(coinbase, 'sleep').mockResolvedValue();
});

describe('Coinbase JWT', () => {
  test('signs an ES256 JWT that verifies against the public key', () => {
    const token = coinbase.buildJwt(keyName, pem, 'GET', '/api/v3/brokerage/key_permissions', 1_790_000_000_000);
    const [header, claims, signature] = token.split('.');
    expect(decode(header)).toEqual(expect.objectContaining({ alg: 'ES256', kid: keyName, typ: 'JWT', nonce: expect.stringMatching(/^[0-9a-f]{32}$/) }));
    expect(decode(claims)).toEqual({
      iss: 'cdp', sub: keyName, nbf: 1_790_000_000, exp: 1_790_000_120,
      uri: 'GET api.coinbase.com/api/v3/brokerage/key_permissions'
    });
    const raw = Buffer.from(signature, 'base64url');
    expect(raw).toHaveLength(64);
    expect(crypto.verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, raw)).toBe(true);
  });

  test('accepts a PEM pasted with literal \\n and rejects Ed25519 keys', () => {
    expect(() => coinbase.parsePrivateKey(pem.replace(/\n/g, '\\n'))).not.toThrow();
    const ed = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
    expect(() => coinbase.parsePrivateKey(ed)).toThrow(/ECDSA/);
    expect(() => coinbase.parsePrivateKey('bm90IGEga2V5')).toThrow(/BEGIN/);
  });
});

describe('validateCredentials', () => {
  test('accepts a view key and reports the portfolio', async () => {
    axios.get.mockResolvedValue({ data: { can_view: true, can_trade: false, can_transfer: false, portfolio_uuid: 'pf-1', portfolio_type: 'DEFAULT' } });
    const result = await coinbase.validateCredentials(bundle);
    expect(result).toEqual(expect.objectContaining({ valid: true, accountId: 'pf-1' }));
    const [url, config] = axios.get.mock.calls[0];
    expect(url).toBe('https://api.coinbase.com/api/v3/brokerage/key_permissions');
    expect(config.headers.Authorization).toMatch(/^Bearer /);
    expect(config.maxRedirects).toBe(0);
  });

  test('flags keys that can trade', async () => {
    axios.get.mockResolvedValue({ data: { can_view: true, can_trade: true, portfolio_uuid: 'pf-1' } });
    expect((await coinbase.validateCredentials(bundle)).message).toMatch(/view-only key is recommended/);
  });

  test('reports a rejected key without leaking the token', async () => {
    axios.get.mockRejectedValue(Object.assign(new Error('401'), { response: { status: 401 }, config: { headers: { Authorization: 'Bearer secret' } } }));
    const result = await coinbase.validateCredentials(bundle);
    expect(result).toEqual({ valid: false, message: expect.stringMatching(/rejected the API key/) });
    expect(result.message).not.toMatch(/Bearer/);
  });

  test('retries transient failures and then reports them', async () => {
    axios.get.mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 503 } }));
    const result = await coinbase.validateCredentials(bundle);
    expect(result.valid).toBe(false);
    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  test('rejects a malformed key name before calling Coinbase', async () => {
    const result = await coinbase.validateCredentials({ ...bundle, key_name: 'abc' });
    expect(result.valid).toBe(false);
    expect(axios.get).not.toHaveBeenCalled();
  });
});

describe('sync', () => {
  test('pages with the cursor, keeps spot FILLs only, and builds a closed trade', async () => {
    axios.get
      .mockResolvedValueOnce({ data: { fills: [
        cbFill({ entry_id: 'e3', side: 'SELL', price: '62000', size: '0.01', commission: '0.62', trade_time: '2026-10-02T10:00:00Z', order_id: 'o3' }),
        cbFill({ entry_id: 'e2', trade_type: 'CORRECTION' })
      ], cursor: 'c1' } })
      .mockResolvedValueOnce({ data: { fills: [
        // $300 quote-sized market buy: size is in USD.
        cbFill({ entry_id: 'e1', size: '300', size_in_quote: true, price: '60000', commission: '1.8' }),
        cbFill({ entry_id: 'e0', product_id: 'ETH-BTC', side: 'BUY', price: '0.05', size: '1' })
      ], cursor: '' } });

    const result = await coinbase.syncTrades(connection, { startDate: '2026-09-01' });
    expect(axios.get).toHaveBeenCalledTimes(2);
    expect(axios.get.mock.calls[0][1].params).toEqual(expect.objectContaining({ limit: 100, product_types: ['SPOT'], start_sequence_timestamp: '2026-09-01T00:00:00.000Z' }));
    expect(axios.get.mock.calls[1][1].params.cursor).toBe('c1');

    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/ETH-BTC/)]));
    expect(Trade.create).toHaveBeenCalledTimes(1);
    const data = Trade.create.mock.calls[0][1];
    expect(data).toEqual(expect.objectContaining({ symbol: 'BTC', side: 'long', instrumentType: 'crypto', broker: 'coinbase', accountIdentifier: 'coinbase:abcdef12', broker_trade_id: 'coinbase:e1' }));
    // 0.005 BTC bought (300/60000), then 0.01 sold: only 0.005 closes, the rest had no buy.
    const aggregate = computeTradePnl({ side: 'long', executions: data.executionData }).aggregate;
    expect(aggregate.quantity).toBeCloseTo(0.005, 12);
    expect(aggregate.is_fully_closed).toBe(true);
    expect(aggregate.pnl).toBeCloseTo(0.005 * 2000 - 1.8 - 0.31, 8);
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/no matching buy/)]));
  });

  test('stops on a repeated cursor', async () => {
    axios.get.mockResolvedValue({ data: { fills: [cbFill({})], cursor: 'same' } });
    await expect(coinbase.syncTrades(connection, {})).rejects.toThrow(/repeated pagination cursor/);
  });

  test('explains EU proof-token requirement', async () => {
    axios.get.mockResolvedValue({ data: { fills: [], proof_token_required: true } });
    await expect(coinbase.syncTrades(connection, {})).rejects.toThrow(/verification/);
  });

  test('EUR pairs keep their native currency', () => {
    const fill = coinbase.mapFill(cbFill({ product_id: 'ETH-EUR', price: '2000', size: '1' }), connection);
    expect(fill).toEqual(expect.objectContaining({ symbol: 'ETH', currency: 'EUR', marketKey: 'ETH-EUR', quantity: 1, fees: 0.6 }));
    expect(coinbase.mapFill(cbFill({ product_id: 'BTC-USDC' }), connection).marketKey).toBe('BTC-USD');
  });
});

test('quantizes base-denominated fills before pairing', () => {
  expect(coinbase.mapFill(cbFill({ size: '0.000000005', size_in_quote: false }), connection).quantity).toBe(0.00000001);
  expect(coinbase.mapFill(cbFill({ size: '0.000000004', size_in_quote: false }), connection)).toBeNull();
});
