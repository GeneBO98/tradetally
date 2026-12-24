jest.mock('../../src/config/database', () => ({
  query: jest.fn()
}));

jest.mock('../../src/utils/timezone', () => ({
  getUserTimezone: jest.fn().mockResolvedValue('America/New_York'),
  getUserLocalDate: jest.fn()
,
  getDateInTimezone: jest.requireActual('../../src/utils/timezone').getDateInTimezone
}));

jest.mock('../../src/services/achievementService', () => ({
  checkAndAwardAchievements: jest.fn().mockResolvedValue([]),
  updateTradingStreak: jest.fn().mockResolvedValue(null)
}));

const db = require('../../src/config/database');
const Trade = require('../../src/models/Trade');
const User = require('../../src/models/User');

describe('Trade.create', () => {
  afterEach(() => jest.restoreAllMocks());
  beforeEach(() => {
    jest.clearAllMocks();
    db.query.mockResolvedValue({
      rows: [{
        id: 'trade-1',
        symbol: 'AAPL',
        trade_date: '2026-06-01',
        entry_time: new Date('2026-06-01T14:30:00.000Z'),
        exit_time: null
      }]
    });
  });

  it('derives trade_date when entryTime is a Date object', async () => {
    await Trade.create('user-1', {
      symbol: 'AAPL',
      side: 'long',
      quantity: 10,
      entryPrice: 100,
      entryTime: new Date('2026-06-01T14:30:00.000Z')
    }, { skipApiCalls: true });

    const insertCall = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO trades'));
    expect(insertCall).toBeDefined();
    expect(insertCall[1][2]).toBe('2026-06-01');
  });

  it('dates an evening trade on the user\'s local day, not the next UTC day', async () => {
    const { getUserTimezone } = require('../../src/utils/timezone');
    getUserTimezone.mockResolvedValueOnce('America/Chicago');
    await Trade.create('user-1', {
      symbol: 'AAPL',
      side: 'long',
      quantity: 10,
      entryPrice: 100,
      // 19:30 in Chicago on Jan 15 is 01:30Z on Jan 16
      entryTime: '2026-01-16T01:30:00.000Z'
    }, { skipApiCalls: true });

    const insertCall = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO trades'));
    expect(insertCall[1][2]).toBe('2026-01-15');
  });

  it('stores an unrated trade with no confidence instead of 5', async () => {
    for (const confidence of [undefined, 7]) {
      await Trade.create('user-1', {
        symbol: 'AAPL', side: 'long', quantity: 10, entryPrice: 100,
        entryTime: '2026-06-01T14:30:00Z', confidence
      }, { skipApiCalls: true });
    }

    const inserts = db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO trades'));
    const columns = inserts[0][0].match(/INSERT INTO trades\s*\(([^)]*)\)/)[1].split(',').map(c => c.trim());
    const index = columns.indexOf('confidence');
    expect(index).toBeGreaterThan(-1);
    expect(inserts.map(([, params]) => params[index])).toEqual([null, 7]);
  });

  it('keeps an explicit tradeDate and splits naive local timestamps as-is', async () => {
    await Trade.create('user-1', {
      symbol: 'AAPL', side: 'long', quantity: 10, entryPrice: 100,
      entryTime: '2026-01-15T23:30:00'
    }, { skipApiCalls: true });
    await Trade.create('user-1', {
      symbol: 'AAPL', side: 'long', quantity: 10, entryPrice: 100,
      entryTime: '2026-01-16T01:30:00Z', tradeDate: '2026-01-14'
    }, { skipApiCalls: true });

    const inserts = db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO trades'));
    expect(inserts.map(([, params]) => params[2])).toEqual(['2026-01-15', '2026-01-14']);
  });

  it('settles the type of a trade from its symbol, unless a broker sync stated it', async () => {
    const base = { symbol: 'BTCUSD', side: 'long', quantity: 1, entryPrice: 100, entryTime: '2026-06-01T14:30:00Z', instrumentType: 'stock' };
    await Trade.create('user-1', base, { skipApiCalls: true });
    await Trade.create('user-1', { ...base, brokerConnectionId: 'connection-1' }, { skipApiCalls: true });
    const types = db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO trades')).map(([sql, params]) =>
      params[sql.match(/INSERT INTO trades\s*\(([\s\S]*?)\)/)[1].split(',').map(column => column.trim()).indexOf('instrument_type')]);
    expect(types).toEqual(['crypto', 'stock']);
  });

  it('reads a stop or target of zero as none, except the target of a short option', async () => {
    jest.spyOn(User, 'getSettings').mockResolvedValue(null);
    const base = { quantity: 1, entryPrice: 100, entryTime: '2026-06-01T14:30:00Z', stopLoss: 0, takeProfit: '0' };
    await Trade.create('user-1', { ...base, symbol: 'AAPL', side: 'long' }, { skipApiCalls: true });
    await Trade.create('user-1', { ...base, symbol: 'AAPL', side: 'short', instrumentType: 'option', strikePrice: 100,
      expirationDate: '2026-07-17', optionType: 'put', underlyingSymbol: 'AAPL', stopLoss: 120 }, { skipApiCalls: true });
    const saved = db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO trades')).map(([sql, params]) => {
      const columns = sql.match(/INSERT INTO trades\s*\(([\s\S]*?)\)/)[1].split(',').map(column => column.trim());
      return ['stop_loss', 'take_profit'].map(name => params[columns.indexOf(name)]);
    });
    expect(saved).toEqual([[null, null], [120, 0]]);
  });

  it('applies the instrument point default on creation while preserving explicit stops', async () => {
    jest.spyOn(User, 'getSettings').mockResolvedValue({
      default_stop_loss_type: 'points', default_stop_loss_points: 2,
      default_stop_loss_points_by_underlying: { ES: 1.5 }
    });
    for (const stop_loss of [undefined, 5995]) {
      await Trade.create('user-1', {
        symbol: 'ESZ6', instrumentType: 'future', side: 'long', quantity: 3,
        entryPrice: 6000, entryTime: '2026-10-15T14:00:00Z', stopLoss: stop_loss
      }, { skipApiCalls: true, skipStrategyClassification: true });
    }
    const inserts = db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO trades'));
    for (const [index, [sql, params]] of inserts.entries()) {
      const columns = sql.match(/INSERT INTO trades\s*\(([\s\S]*?)\)/)[1].split(',').map(column => column.trim());
      expect(params[columns.indexOf('stop_loss')]).toBe(index === 0 ? 5998.5 : 5995);
    }
  });

  it('leaves strategy blank when automatic import classification is disabled', async () => {
    const classifySpy = jest.spyOn(Trade, 'classifyTradeBasic');

    await Trade.create('user-1', {
      symbol: 'MESU6',
      side: 'long',
      quantity: 1,
      entryPrice: 6800,
      entryTime: new Date('2026-06-01T14:30:00.000Z')
    }, { skipApiCalls: true, skipStrategyClassification: true });

    const insertCall = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO trades'));
    expect(insertCall[1][18]).toBe('');
    expect(insertCall[1][26]).toBe('none');
    expect(classifySpy).not.toHaveBeenCalled();
    classifySpy.mockRestore();
  });
});

describe('Trade.create option field validation (check_options_fields)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.query.mockResolvedValue({ rows: [{ id: 'trade-opt', symbol: 'AAPL', trade_date: '2026-06-01', entry_time: new Date('2026-06-01T14:30:00.000Z'), exit_time: null }] });
  });

  it('rejects an option without strike/expiration/type/underlying with a 400 AppError', async () => {
    await expect(Trade.create('user-1', {
      symbol: 'AAPL',
      side: 'long',
      quantity: 1,
      entryPrice: 2.5,
      entryTime: new Date('2026-06-01T14:30:00.000Z'),
      instrumentType: 'option'
    })).rejects.toMatchObject({
      isAppError: true,
      statusCode: 400,
      body: { missing_fields: ['strikePrice', 'expirationDate', 'optionType', 'underlyingSymbol'] }
    });
    expect(db.query.mock.calls.some(([sql]) => /INSERT INTO trades/.test(sql))).toBe(false);
  });

  it('fills missing option fields from an OCC symbol', async () => {
    await Trade.create('user-1', {
      symbol: 'AAPL  260117C00200000',
      side: 'long',
      quantity: 1,
      entryPrice: 2.5,
      entryTime: new Date('2026-06-01T14:30:00.000Z'),
      instrumentType: 'option'
    });
    const insert = db.query.mock.calls.find(([sql]) => /INSERT INTO trades/.test(sql));
    expect(insert).toBeDefined();
    const values = insert[1];
    expect(values).toEqual(expect.arrayContaining([200, '2026-01-17', 'call', 'AAPL']));
  });
});
