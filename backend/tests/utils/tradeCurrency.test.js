jest.mock('../../src/utils/finnhub', () => ({
  apiKey: 'test',
  getForexRate: jest.fn(async currency => ({ EUR: 1.17, GBP: 1.3 })[currency])
}));
jest.mock('../../src/services/manualFxService', () => ({ getRateMap: jest.fn().mockResolvedValue({}) }));

const currencyConverter = require('../../src/utils/currencyConverter');
const { parseCSV } = require('../../src/utils/csvParser');
const { computeTradePnl } = require('../../src/services/pnlEngine');
const { convertImportedTrades, markConvertedExecutions } = require('../../src/utils/csv/tradeCurrency');

const HEADER = 'Symbol,Date,Side,Quantity,Price,Currency';
const FULL_HEADER = 'Symbol,Entry Date,Exit Date,Side,Quantity,Entry Price,Exit Price,Currency';

/** What the import controller does between parsing and saving. */
async function run(lines, broker = 'generic', context = {}) {
  const import_context = { ...context };
  const { trades } = await parseCSV(Buffer.from(lines.join('\n')), broker, import_context);
  const warnings = [];
  const converted = await convertImportedTrades(trades, import_context, { warnings });
  return { trades: converted, warnings };
}
const pnl = trade => computeTradePnl({
  side: trade.side, instrumentType: trade.instrumentType, fallbackCommission: trade.commission, fallbackFees: trade.fees,
  executions: trade.executions || trade.executionData || [
    { action: 'buy', quantity: trade.quantity, price: trade.entryPrice, datetime: trade.entryTime },
    { action: 'sell', quantity: trade.quantity, price: trade.exitPrice, datetime: trade.exitTime }
  ]
}).aggregate.pnl;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(currencyConverter, 'userHasProAccess').mockResolvedValue(true);
});
afterEach(() => jest.restoreAllMocks());

test.each([
  ['round-trip rows', [FULL_HEADER, 'SAP,2026-02-02 10:00:00,2026-02-03 10:00:00,Buy,10,100,200,EUR']],
  ['fill rows', [HEADER, 'SAP,2026-02-02 10:00:00,Buy,10,100,EUR', 'SAP,2026-02-03 10:00:00,Sell,10,200,EUR']]
])('%s in another currency are converted once', async (name, lines) => {
  const { trades } = await run(lines, 'generic', { userId: 'user-1' });
  expect(trades).toHaveLength(1);
  expect(trades[0]).toMatchObject({ originalCurrency: 'EUR', exchangeRate: 1.17 });
  expect(pnl(trades[0])).toBeCloseTo(1170, 6);
});

test('each trade gets the currency of its own rows', async () => {
  const { trades, warnings } = await run([
    HEADER,
    'SAP,2026-02-02 10:00:00,Buy,10,100,EUR',
    'SAP,2026-02-02 11:00:00,Sell,10,101,EUR',
    'AAPL,2026-02-02 12:00:00,Buy,10,100,USD',
    'AAPL,2026-02-02 13:00:00,Sell,10,101,USD',
    'VOD,2026-02-02 14:00:00,Buy,10,100,GBP',
    'VOD,2026-02-02 15:00:00,Sell,10,101,GBP'
  ], 'generic', { userId: 'user-1' });
  expect(Object.fromEntries(trades.map(trade => [trade.symbol, Number(pnl(trade).toFixed(6))]))).toEqual({ SAP: 11.7, AAPL: 10, VOD: 13 });
  expect(warnings).toEqual([]);
});

test('a missing rate keeps the amounts and says which currency they are in', async () => {
  jest.spyOn(currencyConverter, 'convertTradeToUSD').mockRejectedValue(new Error('no rate'));
  const warnings = [];
  const [trade] = await convertImportedTrades([{ symbol: 'X', entryPrice: 1, tradeDate: '2026-02-02', currency: 'SEK' }],
    { hasCurrencyColumn: true, currencyRecords: [] }, { warnings });
  expect(trade).toMatchObject({ entryPrice: 1, originalCurrency: 'SEK' });
  expect(warnings).toEqual([expect.stringMatching(/SEK/)]);
});

test('an ambiguous currency is reported instead of guessed', async () => {
  const warnings = [];
  const records = [{ Symbol: 'X', Currency: 'EUR' }, { Symbol: 'X', Currency: 'GBP' }];
  const trade = { symbol: 'X', entryPrice: 1, tradeDate: '2026-02-02' };
  expect(await convertImportedTrades([trade], { hasCurrencyColumn: true, currencyRecords: records }, { warnings })).toEqual([trade]);
  expect(warnings).toHaveLength(1);
});

describe('a position first imported and converted in an earlier file', () => {
  const buy = 'SAP,2026-02-02 10:00:00,Buy,10,100,EUR';
  async function reimport(lines) {
    const { trades: [open] } = await run([HEADER, buy], 'generic', { userId: 'user-1' });
    // Rows saved before converted fills were flagged only have the row-level column.
    const executions = markConvertedExecutions({ original_entry_price_currency: 100 },
      (open.executions || open.executionData).map(({ converted_to_usd, ...execution }) => execution));
    const position = {
      id: 't1', symbol: 'SAP', side: 'long', quantity: 10, entryPrice: open.entryPrice, entryTime: open.entryTime,
      tradeDate: open.tradeDate, commission: 0, broker: 'generic', executions, instrumentType: 'stock'
    };
    return run(lines, 'generic', {
      userId: 'user-1', existingPositions: { SAP: position }, existingExecutions: { SAP: executions }
    });
  }

  test('gains no fills when the same file is imported again', async () => {
    const { trades } = await reimport([HEADER, buy]);
    expect(trades.flatMap(trade => trade.executions)).toHaveLength(trades.length);
    expect(trades.every(trade => trade.existingTradeId === 't1')).toBe(true);
  });

  test('only converts the new fill when it closes', async () => {
    const { trades } = await reimport([HEADER, 'SAP,2026-02-03 10:00:00,Sell,10,200,EUR']);
    expect(trades).toHaveLength(1);
    expect(trades[0].existingTradeId).toBe('t1');
    expect(pnl(trades[0])).toBeCloseTo(1170, 6);
  });
});
