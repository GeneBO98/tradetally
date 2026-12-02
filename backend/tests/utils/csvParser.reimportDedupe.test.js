/**
 * Re-importing a CSV that was already imported must not create trades.
 *
 * The stored side is built the way production builds it: the parser output is
 * run through computeTradePnl (what Trade.create persists in trades.executions),
 * JSON round-tripped like a JSONB column, and loaded back through the real
 * ibkrService.getExistingContext. Several parsers store closing fills as
 * { exitTime, exitPrice } with no datetime/price, so the duplicate check has to
 * recognise that shape or the re-imported exit opens a phantom position.
 */

jest.mock('../../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), logImport: jest.fn(), logWarn: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({}));
jest.mock('../../src/utils/cache', () => ({ get: jest.fn().mockReturnValue(null), set: jest.fn(), del: jest.fn(), data: {} }));
jest.mock('../../src/utils/cusipQueue', () => ({ addToQueue: jest.fn() }));
jest.mock('../../src/utils/currencyConverter', () => ({
  convertTradeToUSD: jest.fn(trade => trade),
  userHasProAccess: jest.fn().mockResolvedValue(false)
}));
jest.mock('../../src/models/BrokerConnection', () => ({ updateSyncLog: jest.fn(), updateStatus: jest.fn(), updateApiCredentials: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({ hasBrokerSyncBetaAccess: jest.fn(async () => false) }));
jest.mock('../../src/services/analyticsCache', () => ({ invalidateUserCache: jest.fn(), invalidate: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: jest.fn().mockResolvedValue('UTC') }));

const db = require('../../src/config/database');
const { parseCSV } = require('../../src/utils/csvParser');
const { computeTradePnl } = require('../../src/services/pnlEngine');
const ibkrService = require('../../src/services/brokerSync/ibkrService');
const { isExecutionDuplicate, isReversalSplitDuplicate, storedExecutionFills, openQuantityFromStoredExecutions } = require('../../src/utils/csv/dedup');
const { buildExistingTradeIndex, classifyImportTrade } = require('../../src/utils/importDuplicateDetection');

function buf(str) {
  return Buffer.from(str, 'utf-8');
}

/** The trades row Trade.create would insert for a parsed trade. */
function storedRow(trade, id) {
  const { annotatedExecutions, aggregate } = computeTradePnl({
    side: trade.side,
    instrumentType: trade.instrumentType || 'stock',
    contractSize: trade.contractSize || (trade.instrumentType === 'option' ? 100 : null),
    executions: trade.executionData || trade.executions,
    timezone: 'UTC'
  });
  const closed = trade.exitPrice != null;
  const iso = value => (value == null ? null : new Date(value).toISOString());
  return {
    id,
    symbol: trade.symbol,
    side: trade.side,
    quantity: String(aggregate.quantity > 0 ? aggregate.quantity : trade.quantity),
    entry_price: String(trade.entryPrice),
    exit_price: closed ? String(trade.exitPrice) : null,
    entry_time: iso(trade.entryTime),
    exit_time: closed ? iso(trade.exitTime) : null,
    trade_date: trade.tradeDate,
    commission: String(trade.commission || 0),
    broker: trade.broker,
    // JSONB round trip: Dates become ISO strings, undefined keys disappear.
    executions: JSON.parse(JSON.stringify(annotatedExecutions)),
    instrument_type: trade.instrumentType || 'stock',
    strike_price: trade.strikePrice != null ? String(trade.strikePrice) : null,
    expiration_date: trade.expirationDate || null,
    option_type: trade.optionType || null,
    conid: null,
    account_identifier: trade.accountIdentifier || null
  };
}

/** Load stored rows back through the real getExistingContext queries. */
async function contextFor(rows) {
  // Fresh copies per query, as the database would return.
  const fetch = predicate => ({ rows: JSON.parse(JSON.stringify(rows.filter(predicate))) });
  db.query.mockImplementation(async sql => {
    if (/exit_price IS NULL\s+AND exit_time IS NULL/.test(sql)) {
      return fetch(row => row.exit_price == null && row.exit_time == null);
    }
    if (/exit_price IS NOT NULL/.test(sql)) {
      return fetch(row => row.exit_price != null);
    }
    throw new Error(`Unexpected query ${sql}`);
  });
  return ibkrService.getExistingContext('user-1');
}

async function importThenReimport(csv, broker, reimportCsv = csv) {
  const first = await parseCSV(buf(csv), broker, {});
  const rows = first.trades.map((trade, index) => storedRow(trade, `trade-${index + 1}`));
  const context = await contextFor(rows);
  const second = await parseCSV(buf(reimportCsv), broker, context);
  return { first: first.trades, rows, second: second.trades };
}

/**
 * What the import controller would write for the re-imported trades: parser
 * updates that add fills, and new trades classifyImportTrade does not skip.
 */
function writesFor(second, rows) {
  const index = buildExistingTradeIndex(rows);
  return second.filter(trade => {
    if (trade.isUpdate && trade.existingTradeId) {
      const stored = rows.find(row => row.id === trade.existingTradeId);
      return !stored || trade.executions.length !== stored.executions.length;
    }
    return !classifyImportTrade(trade, index).is_duplicate;
  });
}

/** One closed long carrying the stored fills plus the new exit, routed to trade-1. */
function expectClosesStoredTrade(second, rows) {
  expect(second).toHaveLength(1);
  expect(second[0]).toMatchObject({ side: 'long', exitPrice: 155 });
  expect(second[0].executions).toHaveLength(3);
  // The parser marks only open positions isUpdate; the controller turns a
  // trade with more fills than the stored one into an update of it.
  const verdict = classifyImportTrade(second[0], buildExistingTradeIndex(rows));
  expect(verdict.is_duplicate).toBe(false);
  expect(verdict.update_target).toMatchObject({ id: 'trade-1' });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  console.log.mockRestore();
});

const TASTY_HEADER = 'Date,Type,Action,Symbol,Instrument Type,Description,Value,Quantity,Average Price,Commissions,Fees,Root Symbol,Underlying Symbol,Expiration Date,Strike Price,Call or Put';

describe('tastytrade CSV re-import', () => {
  test('a closed equity round trip imports nothing the second time', async () => {
    const csv = [
      TASTY_HEADER,
      '01/01/2025,Trade,Buy to Open,AAPL,Equity,AAPL Apple Inc,15000.00,100,150.00,-1.00,0.00,AAPL,AAPL,,,',
      '01/02/2025,Trade,Sell to Close,AAPL,Equity,AAPL Apple Inc,-15500.00,100,155.00,-1.00,0.00,AAPL,AAPL,,,'
    ].join('\n');

    const { first, rows, second } = await importThenReimport(csv, 'tastytrade');

    expect(first).toHaveLength(1);
    // The stored closing fill carries only exitTime/exitPrice.
    const storedExit = rows[0].executions.find(execution => execution.exitTime);
    expect(storedExit).toBeDefined();
    expect(storedExit.datetime).toBeUndefined();
    expect(storedExit.price).toBeUndefined();
    // Without exit-fill recognition the sell re-opens a phantom short.
    expect(second).toHaveLength(0);
  });

  test('a closed option round trip imports nothing the second time', async () => {
    const csv = [
      TASTY_HEADER,
      '01/02/2025,Trade,Sell to Open,SPY   250117P00500000,Equity Option,SPY put,325.00,1,325.00,-1.00,-0.14,SPY,SPY,1/17/25,500,PUT',
      '01/08/2025,Trade,Buy to Close,SPY   250117P00500000,Equity Option,SPY put,-110.00,1,-110.00,0.00,-0.14,SPY,SPY,1/17/25,500,PUT'
    ].join('\n');

    const { first, second } = await importThenReimport(csv, 'tastytrade');

    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ instrumentType: 'option', side: 'short' });
    expect(second).toHaveLength(0);
  });

  test('a partially closed open position is not given the same exit twice', async () => {
    const csv = [
      TASTY_HEADER,
      '01/01/2025,Trade,Buy to Open,AAPL,Equity,AAPL Apple Inc,15000.00,100,150.00,0.00,0.00,AAPL,AAPL,,,',
      '01/02/2025,Trade,Sell to Close,AAPL,Equity,AAPL Apple Inc,-7750.00,50,155.00,0.00,0.00,AAPL,AAPL,,,'
    ].join('\n');

    const { first, rows, second } = await importThenReimport(csv, 'tastytrade');

    // First import: one open long of 50. The exit-only fill used to sort to
    // the epoch ahead of its entry, so the reversal repair split this into a
    // phantom short plus a long.
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ side: 'long', quantity: 50 });
    expect(first[0].exitPrice).toBeFalsy();

    // Re-import: the stored position may be re-emitted, but it gains no fills
    // and no short appears. Before the fix the 50-share sell was replayed.
    const storedCount = rows[0].executions.length;
    for (const trade of second) {
      expect(trade.side).toBe('long');
      expect(trade.executions).toHaveLength(storedCount);
    }
    expect(writesFor(second, rows)).toEqual([]);
  });

  test('a later file that closes a partially closed position closes the stored trade', async () => {
    const opening = [
      TASTY_HEADER,
      '01/01/2025,Trade,Buy to Open,AAPL,Equity,AAPL Apple Inc,15000.00,100,150.00,0.00,0.00,AAPL,AAPL,,,',
      '01/02/2025,Trade,Sell to Close,AAPL,Equity,AAPL Apple Inc,-6080.00,40,152.00,0.00,0.00,AAPL,AAPL,,,'
    ];
    const later = [...opening, '01/03/2025,Trade,Sell to Close,AAPL,Equity,AAPL Apple Inc,-9300.00,60,155.00,0.00,0.00,AAPL,AAPL,,,'];

    const { rows, second } = await importThenReimport(opening.join('\n'), 'tastytrade', later.join('\n'));

    // trades.quantity holds the 100 entered, not the 60 still open. Seeding
    // the running position from it left 40 phantom shares open once the
    // stored exit was (correctly) skipped as a duplicate.
    expect(rows[0].quantity).toBe('100');
    expectClosesStoredTrade(second, rows);
  });

  test('a reversal does not grow the stored opposite position', async () => {
    const csv = [
      TASTY_HEADER,
      '01/01/2025,Trade,Buy to Open,AAPL,Equity,AAPL Apple Inc,15000.00,100,150.00,0.00,0.00,AAPL,AAPL,,,',
      '01/02/2025,Trade,Sell to Open,AAPL,Equity,AAPL Apple Inc,-31000.00,200,155.00,0.00,0.00,AAPL,AAPL,,,'
    ].join('\n');

    const { first, rows, second } = await importThenReimport(csv, 'tastytrade');

    expect(first.map(trade => [trade.side, trade.quantity])).toEqual([['long', 100], ['short', 100]]);
    // The 200-share sell is stored as a 100 exit on the long and a 100 entry
    // on the short; before the fix the re-import added it again (short 300).
    const openShort = rows.find(row => row.exit_price == null);
    for (const trade of second) {
      expect(trade).toMatchObject({ side: 'short', quantity: 100 });
      expect(trade.executions).toHaveLength(openShort.executions.length);
    }
    expect(writesFor(second, rows)).toEqual([]);
  });
});

describe('Questrade CSV re-import', () => {
  const header = 'Symbol,Action,Fill Qty,Fill Price,Exec Time,Commission';

  test('a closed round trip imports nothing the second time', async () => {
    const csv = [
      header,
      'AAPL,Buy,100,150.00,01/01/2025 09:30:00,4.95',
      'AAPL,Sell,100,155.00,01/02/2025 10:00:00,4.95'
    ].join('\n');

    const { first, second } = await importThenReimport(csv, 'questrade');

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });

  test('a partial close followed by a full close imports nothing the second time', async () => {
    const csv = [
      header,
      'AAPL,Buy,100,150.00,01/01/2025 09:30:00,0',
      'AAPL,Sell,40,152.00,01/02/2025 10:00:00,0',
      'AAPL,Sell,60,155.00,01/03/2025 10:00:00,0'
    ].join('\n');

    const { first, rows, second } = await importThenReimport(csv, 'questrade');

    expect(first).toHaveLength(1);
    // The partial-close fill stores the trade's entry beside its own exit.
    expect(rows[0].executions.some(execution => execution.entryTime && execution.exitTime)).toBe(true);
    expect(second).toHaveLength(0);
  });

  test('a later file that closes a partially closed position closes the stored trade', async () => {
    const opening = [header, 'AAPL,Buy,100,150.00,01/01/2025 09:30:00,0', 'AAPL,Sell,40,152.00,01/02/2025 10:00:00,0'];
    const later = [...opening, 'AAPL,Sell,60,155.00,01/03/2025 10:00:00,0'];

    const { rows, second } = await importThenReimport(opening.join('\n'), 'questrade', later.join('\n'));

    expectClosesStoredTrade(second, rows);
  });

  test('a reversal does not grow the stored opposite position', async () => {
    const csv = [
      header,
      'AAPL,Buy,100,150.00,01/01/2025 09:30:00,0',
      'AAPL,Sell,200,155.00,01/02/2025 10:00:00,0'
    ].join('\n');

    const { first, rows, second } = await importThenReimport(csv, 'questrade');

    expect(first.map(trade => [trade.side, trade.quantity])).toEqual([['long', 100], ['short', 100]]);
    const openShort = rows.find(row => row.exit_price == null);
    for (const trade of second) {
      expect(trade).toMatchObject({ side: 'short', quantity: 100 });
      expect(trade.executions).toHaveLength(openShort.executions.length);
    }
    expect(writesFor(second, rows)).toEqual([]);
  });
});

describe('openQuantityFromStoredExecutions', () => {
  test('nets entry and exit records against the position side', () => {
    expect(openQuantityFromStoredExecutions([
      { entryTime: 'T1', entryPrice: 150, quantity: 100, side: 'long' },
      { exitTime: 'T2', exitPrice: 152, quantity: 40, side: 'sell' }
    ], 'long')).toBe(60);
    expect(openQuantityFromStoredExecutions([
      { action: 'sell', datetime: 'T1', price: 10, quantity: 5 },
      { action: 'buy', datetime: 'T2', price: 9, quantity: 2 }
    ], 'short')).toBe(3);
  });

  test('a grouped round trip is flat and a Questrade partial close counts as its exit', () => {
    expect(openQuantityFromStoredExecutions([
      { entryTime: 'T1', entryPrice: 150, quantity: 100, side: 'long' },
      { entryTime: 'T1', entryPrice: 150, exitTime: 'T2', exitPrice: 152, quantity: 40, side: 'sell', action: 'sell' },
      { entryTime: 'T0', entryPrice: 1, exitTime: 'T0', exitPrice: 2, quantity: 7, side: 'long' }
    ], 'long')).toBe(60);
  });

  test('returns null when a fill cannot be read, so trades.quantity is kept', () => {
    expect(openQuantityFromStoredExecutions([{ datetime: 'T1', price: 1, quantity: 5, side: 'long' }], 'long')).toBeNull();
    expect(openQuantityFromStoredExecutions([], 'long')).toBeNull();
  });
});

describe('storedExecutionFills', () => {
  test('a fill-shaped execution is compared as itself', () => {
    const execution = { action: 'buy', datetime: '2025-01-01T10:00:00Z', price: 10, quantity: 1 };
    expect(storedExecutionFills(execution)).toEqual([execution]);
  });

  test('entry-only, exit-only and round-trip records expose each fill they hold', () => {
    expect(storedExecutionFills({ entryTime: 'T1', entryPrice: 1, quantity: 5 }))
      .toEqual([expect.objectContaining({ datetime: 'T1', price: 1, quantity: 5 })]);
    expect(storedExecutionFills({ exitTime: 'T2', exitPrice: 2, quantity: 5 }))
      .toEqual([expect.objectContaining({ datetime: 'T2', price: 2, quantity: 5 })]);
    expect(storedExecutionFills({ entry_time: 'T1', entry_price: 1, exit_time: 'T2', exit_price: 2, quantity: 5 }))
      .toEqual([
        expect.objectContaining({ datetime: 'T1', price: 1 }),
        expect.objectContaining({ datetime: 'T2', price: 2 })
      ]);
  });

  test('does not write onto the stored execution', () => {
    const stored = { exitTime: '2025-01-02T10:00:00Z', exitPrice: 2, quantity: 5 };
    const snapshot = { ...stored };
    const context = { existingExecutions: { AAPL: [stored] } };
    expect(isExecutionDuplicate({ datetime: '2025-01-02T10:00:00Z', price: 2, quantity: 5 }, 'AAPL', context)).toBe(true);
    expect(stored).toEqual(snapshot);
  });

  test('reversal legs only add up when they are in the incoming direction', () => {
    const context = { existingExecutions: { AAPL: [
      { exitTime: '2025-01-02T10:00:00Z', exitPrice: 155, quantity: 100, side: 'sell' },
      { entryTime: '2025-01-02T10:00:00Z', entryPrice: 155, quantity: 100, side: 'short' }
    ] } };
    const fill = { datetime: '2025-01-02T10:00:00Z', price: 155, quantity: 200 };
    expect(isReversalSplitDuplicate({ ...fill, action: 'sell' }, ['AAPL'], context)).toBe(true);
    expect(isReversalSplitDuplicate({ ...fill, action: 'buy' }, ['AAPL'], context)).toBe(false);
    expect(isReversalSplitDuplicate({ ...fill, action: 'sell', quantity: 150 }, ['AAPL'], context)).toBe(false);
  });

  test('reversal legs labelled long/short in action still map entry/exit to a direction', () => {
    const context = { existingExecutions: { AAPL: [
      { exitTime: '2025-01-02T10:00:00Z', exitPrice: 155, quantity: 100, action: 'long' },
      { entryTime: '2025-01-02T10:00:00Z', entryPrice: 155, quantity: 50, action: 'short' }
    ] } };
    const fill = { datetime: '2025-01-02T10:00:00Z', price: 155, quantity: 150 };
    expect(isReversalSplitDuplicate({ ...fill, action: 'sell' }, ['AAPL'], context)).toBe(true);
    expect(isReversalSplitDuplicate({ ...fill, action: 'buy' }, ['AAPL'], context)).toBe(false);
  });

  test('a stored record known only by its broker execution id still matches', () => {
    const context = { existingExecutions: { AAPL: [{ IBExecID: 'X1', quantity: 1 }] } };
    expect(isExecutionDuplicate({ datetime: '2025-01-02T10:00:00Z', IBExecID: 'X1', quantity: 1, price: 2 }, 'AAPL', context)).toBe(true);
    expect(isExecutionDuplicate({ datetime: '2025-01-02T10:00:00Z', IBExecID: 'X2', quantity: 1, price: 2 }, 'AAPL', context)).toBe(false);
  });

  test('an exit fill at a different price or quantity is still new', () => {
    const context = { existingExecutions: { AAPL: [{ exitTime: '2025-01-02T10:00:00Z', exitPrice: 2, quantity: 5 }] } };
    expect(isExecutionDuplicate({ datetime: '2025-01-02T10:00:00Z', price: 2.5, quantity: 5 }, 'AAPL', context)).toBe(false);
    expect(isExecutionDuplicate({ datetime: '2025-01-02T10:00:00Z', price: 2, quantity: 4 }, 'AAPL', context)).toBe(false);
  });
});
