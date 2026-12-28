// The shared importer schedules achievement checks after returning. Keep them out of fixture teardown.
jest.mock('../../src/services/achievementService', () => ({ checkAndAwardAchievements: jest.fn() }));
const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const BrokerConnection = require('../../src/models/BrokerConnection');
const registry = require('../../src/services/brokerSync/credentialBrokers');
const axios = require('axios');
const controller = require('../../src/controllers/brokerSync.controller');

afterAll(() => db.pool.end());

test('TradeZero reconnect rotates the encrypted credentials in place and replay preserves one trade', async () => {
  const userId = randomUUID();
  const account = 'EXAMPLE12345';
  const env = { ...process.env, ENABLE_TRADEZERO_PERSONAL_SYNC: 'true', BILLING_ENABLED: 'false', FEATURES_BILLING_ENABLED: 'false' };
  jest.replaceProperty(process, 'env', env);
  const provider = registry.getProvider('tradezero');
  const accounts = [{ account, accountType: 'Margin' }];
  const get = jest.spyOn(axios, 'get').mockImplementation(async url => {
    if (url === 'https://webapi.tradezero.com/v1/api/accounts') {
      return { data: { accounts } };
    }
    if (!url.includes('/orders-with-pagination/')) throw new Error('Unexpected request');
    const fill = { symbol: 'AAPL', securityType: 'Stock', qty: 5, currency: 'USD' };
    return { data: { tradingHistory: [
      { ...fill, tradeId: 1, side: 'Buy', tradeDate: '2024-01-03T15:00:00Z', price: 100 },
      { ...fill, tradeId: 2, side: 'Sell', tradeDate: '2024-01-03T16:00:00Z', price: 101 }
    ], pagination: { totalRecords: 2 } } };
  });
  const connect = async secretKey => {
    const apiCredentials = { keyId: 'synthetic-id', secretKey };
    const validation = await provider.validateCredentials(apiCredentials, 'live');
    expect(validation.valid).toBe(true);
    const saved = await BrokerConnection.create(userId, {
      brokerType: 'tradezero', brokerEnvironment: 'live', apiCredentials,
      externalAccountId: validation.accountId, syncStartDate: '2024-01-01'
    });
    expect(saved).not.toHaveProperty('apiCredentials');
    const { rows: [row] } = await db.query('SELECT api_credentials FROM broker_connections WHERE id = $1', [saved.id]);
    expect(row.api_credentials).not.toContain(secretKey);
    const connection = await BrokerConnection.findById(saved.id, true);
    expect(connection.apiCredentials).toEqual(apiCredentials);
    return connection;
  };

  try {
    await db.query("INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, 'test-only')",
      [userId, `tz-${userId}@example.com`, `tz_${userId.slice(0, 8)}`]);
    const first = await connect('synthetic-secret-1');
    const options = { startDate: first.syncStartDate };
    const initial = await provider.syncTrades(first, options);
    expect(initial.imported).toBe(1);
    const second = await connect('synthetic-secret-2');
    expect(second.id).toBe(first.id);

    // Account ID was optional at connect time. A newly visible account must
    // neither break Test Connection nor redirect the next scheduled sync.
    accounts.unshift({ account: 'OTHER12345', accountType: 'Margin' });
    const req = { user: { id: userId }, params: { id: second.id } };
    const res = { json: jest.fn() };
    const next = jest.fn();
    await controller.testConnection(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('synthetic-secret');
    expect((await BrokerConnection.findById(second.id)).connectionStatus).toBe('active');
    expect(await provider.syncTrades(second, options)).toMatchObject({ imported: 0, duplicates: 1 });
    expect(get).toHaveBeenLastCalledWith(expect.stringContaining('/orders-with-pagination/'),
      expect.objectContaining({ headers: expect.objectContaining({ 'TZ-API-SECRET-KEY': 'synthetic-secret-2' }) }));
    const { rows } = await db.query('SELECT pnl, executions FROM trades WHERE user_id = $1', [userId]);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].pnl)).toBe(5);
    expect(rows[0].executions).toHaveLength(2);

    // A replacement account on its own must not silently pass validation.
    accounts.pop();
    await controller.testConnection(req, res, next);
    expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ success: false }));
  } finally {
    jest.restoreAllMocks();
    await db.query('DELETE FROM users WHERE id = $1', [userId]);
  }
});

test('a short cannot close an orphaned long in another account with the same suffix', async () => {
  const userId = randomUUID();
  const first = 'FIRST1234';
  const second = 'SECOND1234';
  const provider = require('../../src/services/brokerSync/tradezeroService');
  jest.spyOn(axios, 'get').mockImplementation(async url => {
    if (url.endsWith('/v1/api/accounts')) {
      return { data: { accounts: [first, second].map(account => ({ account, accountType: 'Margin' })) } };
    }
    const buy = url.includes(`/accounts/${first}/`);
    return { data: { tradingHistory: [{
      symbol: 'AAPL', securityType: 'Stock', qty: 5, currency: 'USD', tradeId: 1,
      side: buy ? 'Buy' : 'SellShort', price: buy ? 100 : 110,
      tradeDate: buy ? '2024-01-03T15:00:00Z' : '2024-01-03T16:00:00Z'
    }] } };
  });
  const sync = async externalAccountId => {
    const saved = await BrokerConnection.create(userId, {
      brokerType: 'tradezero', brokerEnvironment: 'live', externalAccountId,
      apiCredentials: { keyId: 'test-key', secretKey: 'test-secret' }
    });
    const connection = await BrokerConnection.findById(saved.id, true);
    await provider.syncTrades(connection, { startDate: '2024-01-01' });
    return saved.id;
  };
  try {
    await db.query("INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, 'test-only')",
      [userId, `tz-${userId}@example.com`, `tz_${userId.slice(0, 8)}`]);
    const oldId = await sync(first);
    await BrokerConnection.delete(oldId);
    const newId = await sync(second);
    const { rows } = await db.query(`SELECT account_identifier, broker_connection_id, side, exit_time,
      jsonb_array_length(executions) AS fills FROM trades WHERE user_id = $1 ORDER BY entry_time`, [userId]);
    expect(rows).toEqual([
      { account_identifier: first, broker_connection_id: null, side: 'long', exit_time: null, fills: 1 },
      { account_identifier: second, broker_connection_id: newId, side: 'short', exit_time: null, fills: 1 }
    ]);
  } finally {
    jest.restoreAllMocks();
    await db.query('DELETE FROM users WHERE id = $1', [userId]);
  }
});

test('synthetic statement matches persisted fills, costs and net P&L across DST and replay', async () => {
  const statement = require('./fixtures/tradezero-synthetic-statement.json');
  const userId = randomUUID();
  const provider = require('../../src/services/brokerSync/tradezeroService');
  const account = 'EXAMPLE';
  // Independent API inputs in New York time. Gross cash flows are +16 and -5.
  const history = [
    ['SYNAA', 'Buy',        '2026-03-06', '09:30:01', 10, 100, 0.05],
    ['SYNAA', 'Sell',       '2026-03-09', '09:45:02',  4, 101, 0.08],
    ['SYNAA', 'Sell',       '2026-03-09', '10:00:03',  6, 102, 0.12],
    ['SYNBB', 'SellShort',  '2026-03-09', '11:00:04',  5,  50, 0.10],
    ['SYNBB', 'BuyToCover', '2026-03-09', '11:15:05',  5,  51, 0.05]
  ].map(([symbol, side, tradeDate, execTime, qty, price, totalFees], i) => ({
    tradeId: i + 1, symbol, side, tradeDate, execTime, qty, price, totalFees,
    // Fixed signed cash flows, deliberately independent of the importer's fee calculation.
    netProceeds: [-1000.55, 403.42, 611.38, 249.40, -255.55][i],
    commission: 0.50, securityType: 'Stock', currency: 'USD'
  }));
  jest.spyOn(axios, 'get').mockImplementation(async url => {
    if (url.endsWith('/v1/api/accounts')) return { data: { accounts: [{ account, accountType: 'Cash' }] } };
    if (!url.includes('/orders-with-pagination/')) throw new Error('Unexpected request');
    return { data: { tradingHistory: history, pagination: { totalRecords: history.length } } };
  });
  try {
    await db.query("INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, 'test-only')",
      [userId, `tz-${userId}@example.com`, `tz_${userId.slice(0, 8)}`]);
    const saved = await BrokerConnection.create(userId, {
      brokerType: 'tradezero', brokerEnvironment: 'live', externalAccountId: account,
      apiCredentials: { keyId: 'test-key', secretKey: 'test-secret' }
    });
    const connection = await BrokerConnection.findById(saved.id, true);
    const sync = () => provider.syncTrades(connection, { startDate: '2026-03-06' });
    expect(await sync()).toMatchObject({ imported: 2 });
    expect(await sync()).toMatchObject({ imported: 0, duplicates: 2 });
    const { rows } = await db.query(`SELECT symbol, side, commission, fees, pnl, executions
      FROM trades WHERE user_id = $1 ORDER BY symbol`, [userId]);
    expect(rows.map(t => ({
      symbol: t.symbol, side: t.side, commission: Number(t.commission), fees: Number(t.fees),
      netPnl: Number(t.pnl),
      executions: t.executions.map(e => [e.action, e.datetime, e.quantity, e.price, e.commission, e.fees])
    }))).toEqual(statement.trades);
    for (const trade of rows) {
      const netCash = history.filter(fill => fill.symbol === trade.symbol)
        .reduce((sum, fill) => sum + fill.netProceeds, 0);
      expect(Number(trade.pnl)).toBeCloseTo(netCash, 6);
    }
  } finally {
    jest.restoreAllMocks();
    await db.query('DELETE FROM users WHERE id = $1', [userId]);
  }
});
