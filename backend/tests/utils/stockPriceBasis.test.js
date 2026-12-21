jest.mock('../../src/utils/finnhub', () => ({ getStockCandles: jest.fn(), providerName: 'finnhub', apiKey: 'test', getStockSplits: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/yahooFinance', () => ({ isEnabled: () => false }));
jest.mock('../../src/utils/databento', () => ({}));
const { reconcile, excursions } = require('../../src/utils/stockPriceBasis');
const { validate, history } = require('../../src/services/splitHistory');
const db = require('../../src/config/database');
const provider = require('../../src/utils/finnhub');
const estimator = require('../../src/utils/maeEstimator');
const time = d => Date.parse(d) / 1000;
const trade = { symbol: 'TEST', entry_price: 100, exit_price: 110, quantity: 10, side: 'long',
  entry_time: '2020-01-02T14:30:00Z', exit_time: '2020-01-14T16:30:00Z' };
const candles = (start, finish) => [start, finish].map((price, i) => ({
  time: time(i ? '2020-01-14' : '2020-01-02'), open: price, close: price,
  high: price * 1.1, low: price * 0.9, volume: 1000
}));
const events = [{ date: '2021-01-05', ratio: 2 }, { date: '2022-01-05', ratio: 0.1 }];
const inside = [{ date: '2020-01-10', ratio: 2 }];
const spanning = { ...trade, exit_price: 55, executions: [
  { datetime: trade.exit_time, price: 55, quantity: 20, side: 'short' },
  { datetime: trade.entry_time, price: 100, quantity: 10, side: 'long' }
] };

test.each([1, 2, 0.2])('raw, partially and fully adjusted candles (%s)', factor => {
  const bars = candles(100/factor, 110/factor);
  const snapshot = structuredClone(bars);
  const result = reconcile(trade, bars, events);
  expect(result.bars[0].open).toBeCloseTo(100);
  expect(result.bars[1].high).toBeCloseTo(121);
  expect(result.bars[1].volume).toBeCloseTo(1000/factor);
  expect(bars).toEqual(snapshot);
});

test.each([50, 100])('reconciles a split across actual fills (%s)', opening => {
  const result = reconcile(spanning, candles(opening, 55), inside);
  expect(result.bars.map(b => b.close)).toEqual([100, 110]);
  expect(result.fills.map(f => f.quantity)).toEqual([10, 10]);
  expect(result.trade.exit_price).toBe(110);
  expect(spanning.exit_price).toBe(55);
  expect(excursions(result,true).mfe).toBeCloseTo(210);
  expect(excursions(result,true).mae).toBeCloseTo(100);
});

test('partial exits and short positions preserve cash from realized shares', () => {
  const short = { ...spanning, side: 'short', executions: [
    { datetime: trade.entry_time, action:'sell', price:100, quantity:10 },
    { datetime:'2020-01-06', action:'buy', price:95, quantity:5 },
    { datetime:trade.exit_time, action:'buy', price:55, quantity:10 }
  ] };
  const bars = candles(100,55);
  bars.splice(1,0,{time:time('2020-01-06'),open:95,low:94,high:96,close:95});
  const result = reconcile(short,bars,inside);
  expect(excursions(result,true).mae).toBeCloseTo(100);
  expect(excursions(result,true).mfe).toBeCloseTo(100);
});

test('does not normalize twice on the ex-date', () => {
  expect(reconcile(trade, candles(100,110), [{ date:'2020-01-02',ratio:2 }]).scale).toBe(1);
});

test('rejects unknown scales and unbalanced fills', () => {
  expect(() => reconcile(trade, candles(3000,4000), events)).toThrow(/match/);
  expect(() => reconcile(trade, candles(50,55), inside)).toThrow(/without executions/);
  const bad = structuredClone(spanning);
  bad.executions[0].quantity = 10;
  expect(() => reconcile(bad, candles(50,55), inside)).toThrow(/Unbalanced/);
});

test('deduplicates actions and rejects invalid or conflicting ratios', () => {
  const split = {date:'2021-03-01',fromFactor:10,toFactor:1};
  const parse = rows => validate('TEST', rows,'2020-01-01','2022-01-01');
  expect(parse([split,split])).toEqual([{ date:split.date,ratio:0.1 }]);
  expect(() => parse([split,{...split,toFactor:2}])).toThrow(/Conflicting/);
  expect(() => parse([{...split,fromFactor:0}])).toThrow(/Invalid/);
});

test('extends coverage on older imports without involving the position processor', async () => {
  db.query.mockResolvedValueOnce({rows:[{start:'2022-01-01',finish:'2024-01-01',events:[]}]});
  provider.getStockSplits.mockResolvedValueOnce([{date:'2021-03-01',fromFactor:1,toFactor:2}]);
  await expect(history(trade)).resolves.toEqual([{date:'2021-03-01',ratio:2}]);
  expect(provider.getStockSplits).toHaveBeenCalledWith('TEST','2020-01-02',expect.any(String),expect.any(Object));
  expect(db.query.mock.calls.at(-1)[0]).toMatch(/INSERT INTO stock_split_history/);
});

test('estimator and post-exit use the same fills and honor the window', async () => {
  db.query.mockResolvedValue({rows:[{start:'2019-12-01',finish:'2099-01-01',events:inside}]});
  const bars = candles(50,55);
  bars.push({ time: time('2020-01-15'), open:55, high:70, low:55, close:60 });
  provider.getStockCandles.mockResolvedValue(bars);
  const result = await estimator.calculateFromCandleData(spanning);
  // Sold at 11:30 for 55 (110 before the split); the day's later high was not held.
  expect(result.mfe).toBeCloseTo(100);
  const post = await estimator.calculatePostExitFromCandleData(spanning,'2020-01-15T17:00:00Z');
  // The window closes at noon on the 15th, so that day's 70 high is outside it.
  // The best held-through price is the 14th's 60.5 (121 before the split).
  expect(post.post_exit_mfe).toBeCloseTo(210);
});

test('share consolidation and fractional split ratios preserve exposure', () => {
  const stock = { ...trade, exit_price: 1100, executions: [
    {datetime:trade.entry_time,price:100,quantity:10,action:'buy'},
    {datetime:trade.exit_time,price:1100,quantity:1,action:'sell'}
  ] };
  const result = reconcile(stock, candles(1000,1100), [{ date:'2020-01-10',ratio:0.1 }]);
  expect(result.fills[1].price).toBeCloseTo(110);
  expect(result.fills[1].quantity).toBeCloseTo(10);
  expect(excursions(result,true).mfe).toBeCloseTo(210);
  const fractional = reconcile(trade, candles(100/1.5,110/1.5), [{date:'2021-01-10',ratio:1.5}]);
  expect(fractional.bars[0].open).toBeCloseTo(100);
});

test('open position already adjusted by corporate actions uses its current share units', () => {
  const position = { ...spanning, exit_time:null, exit_price:null, entry_price:50,
    quantity:20, split_adjusted:true, executions: [spanning.executions[1]] };
  const result = reconcile(position, candles(100,55), inside);
  expect(result.bars[0].open).toBe(50);
  expect(result.fills[0].quantity).toBe(20);
});

test('known split after exit applies to post-exit candles only on a raw feed', () => {
  const bars = candles(100,110);
  bars.push({time:time('2021-01-06'), open:56,high:60,low:54,close:58});
  expect(reconcile(trade,bars,[events[0]]).bars.map(b => b.close)).toEqual([100,110,116]);
});

test('broker-restated fills must balance and match both ends without another adjustment', () => {
  const restated = { ...spanning, entry_price: 50, executions: [
    {datetime:trade.entry_time,price:50,quantity:20,action:'buy'},
    {datetime:trade.exit_time,price:55,quantity:20,action:'sell'}
  ] };
  const result = reconcile(restated,candles(100,55),inside);
  expect(result.bars.map(b => b.open)).toEqual([50,55]);
  expect(result.fills.map(f => f.quantity)).toEqual([20,20]);
  expect(excursions(result,true).mfe).toBeCloseTo(210);
});

test('split swing prefers complete hourly history and falls back on gaps', async () => {
  db.query.mockResolvedValue({rows:[{start:'2019-12-01',finish:'2099-01-01',events}]});
  provider.getStoredCandles = jest.fn();
  const hourly = [0,3,6,9,12].map(d => ({ time:time(trade.entry_time)+d*86400,
    open:100,high:112,low:96,close:110 }));
  provider.getStockCandles.mockReset().mockResolvedValueOnce(hourly);
  const result = await estimator.calculateFromCandleData(trade);
  expect(provider.getStockCandles.mock.calls[0][1]).toBe('60');
  expect(result).toEqual({mae:40,mfe:120});
  provider.getStockCandles.mockResolvedValueOnce([hourly[0],hourly.at(-1)]).mockResolvedValueOnce(candles(50,55));
  // Daily bars cannot prove the exit day's high was held at 11:30.
  expect((await estimator.calculateFromCandleData(trade)).mfe).toBeCloseTo(100);
  expect(provider.getStockCandles.mock.calls.at(-1)[1]).toBe('D');
  delete provider.getStoredCandles;
});
