const db = require('../../src/config/database');
const { insertCandles } = require('../../src/utils/historicalPriceCache');

const symbol = 'CACHEFIXTURE';
const today = Math.floor(Date.now() / 86400000) * 86400;
const bar = { time: today - 86400, open: 100, low: 99, high: 107, close: 105, volume: 2400 };

afterAll(async () => {
  await db.query('DELETE FROM historical_prices WHERE symbol=$1', [symbol]);
  await db.pool.end();
});

test('only completed daily bars can replace a provisional price monitor snapshot', async () => {
  const snapshot = { ...bar, close: 101, volume: 0 };
  await insertCandles(symbol, [snapshot, { ...snapshot, time: today }], 'price_monitor');
  const read = async () => (await db.query(
    'SELECT close::float8,volume::int,data_source FROM historical_prices WHERE symbol=$1 ORDER BY price_date',
    [symbol]
  )).rows;
  const before = await read();
  await insertCandles(symbol, [{ ...bar, high: 102 }, { ...bar, time: today }], 'fmp');
  await insertCandles(symbol, [{ ...bar, volume: 0 }], 'fmp');
  await insertCandles(symbol, [bar], 'unknown');
  expect(await read()).toEqual(before);

  await insertCandles(symbol, [bar, { ...bar, time: bar.time + 60, close: 104 }], 'fmp');
  await insertCandles(symbol, [{ ...bar, close: 106 }], 'finnhub');
  expect(await read()).toEqual([
    { close: 105, volume: 2400, data_source: 'fmp' },
    { close: 101, volume: 0, data_source: 'price_monitor' }
  ]);
});
