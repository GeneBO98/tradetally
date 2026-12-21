const { fillDate, rescaleFill, rawFill, quantityOn, carrySplits, spans } = require('../../src/utils/splitFills');
const { computeTradePnl } = require('../../src/services/pnlEngine');
const { storedExecutionFills, isExecutionDuplicate } = require('../../src/utils/csv/dedup');
const { reconcile } = require('../../src/utils/stockPriceBasis');

const split = { date: '2026-06-10', ratio: 10 };
const buy = { action: 'buy', quantity: 10, price: 1000, datetime: '2026-05-01T14:30:00Z', commission: 1, stopLoss: 900 };
const sell = { action: 'sell', quantity: 100, price: 120, datetime: '2026-07-01T14:30:00Z', commission: 1 };

test('a position held through a split closes at the true profit', () => {
  const pnl = fills => computeTradePnl({ side: 'long', instrumentType: 'stock', executions: fills }).aggregate;
  expect(pnl([rescaleFill(buy, split), rescaleFill(sell, split)])).toMatchObject({
    quantity: 100, entry_price: 100, exit_price: 120, pnl: 1998, is_fully_closed: true
  });
});

test('restating is applied once and keeps the reported values through the engine', () => {
  const once = rescaleFill(buy, split);
  expect(once).toMatchObject({ quantity: 100, price: 100, stopLoss: 90, commission: 1 });
  expect(rescaleFill(once, split)).toBe(once);
  expect(rescaleFill(sell, split)).toBe(sell);
  const [annotated] = computeTradePnl({ side: 'long', instrumentType: 'stock', executions: [once, sell] }).annotatedExecutions;
  expect(rawFill(annotated)).toMatchObject({ quantity: 10, price: 1000, stopLoss: 900 });
});

test('reverse and repeated splits compound and stay exact', () => {
  const twice = [split, { date: '2026-08-01', ratio: 1 / 3 }].reduce(rescaleFill, { ...buy, quantity: 9 });
  expect(twice.quantity).toBeCloseTo(30, 10);
  expect(twice.price * twice.quantity).toBeCloseTo(9000, 8);
  expect(rawFill(twice)).toMatchObject({ quantity: 9, price: 1000 });
  expect(['2026-06-09', '2026-06-10', '2026-08-01'].map(date => Math.round(quantityOn(twice, date)))).toEqual([9, 90, 30]);
});

test('fills are dated by the US session, and date-only imports keep their date', () => {
  expect(fillDate('2026-12-10T00:30:00Z')).toBe('2026-12-09'); // 19:30 ET the evening before
  expect(fillDate('2026-12-10T00:00:00.000Z')).toBe('2026-12-10');
  expect(fillDate('2026-12-10')).toBe('2026-12-10');
  expect(spans({ entry_time: '2026-06-01', exit_time: '2026-06-20' }, split.date)).toBe(true);
});

test.each([['original', buy], ['restated', { ...buy, quantity: 100, price: 100 }]])(
  're-importing the %s fill is still a duplicate', (_, incoming) => {
    const context = { existingExecutions: { ACME: [rescaleFill(buy, split)] } };
    expect(isExecutionDuplicate(incoming, 'ACME', context)).toBe(true);
    expect(isExecutionDuplicate({ ...incoming, quantity: 7 }, 'ACME', context)).toBe(false);
  });

test('stored fills expose both readings only when a split was applied', () => {
  expect(storedExecutionFills(buy)).toHaveLength(1);
  expect(storedExecutionFills(rescaleFill(buy, split)).map(fill => fill.price)).toEqual([1000, 100]);
});

test('a longer re-import and a form edit both stay in post-split units', () => {
  const current = [rescaleFill(buy, split)];
  const imported = carrySplits(current, [buy, { ...buy, price: 1050, datetime: '2026-05-02T14:30:00Z' }, sell]);
  expect(imported.map(fill => [fill.quantity, fill.price])).toEqual([[100, 100], [100, 105], [100, 120]]);
  const [edited] = carrySplits(current, [{ action: 'buy', quantity: 100, price: 101, datetime: buy.datetime }]);
  expect(edited).toMatchObject({ quantity: 100, price: 101, split: { original: { quantity: 10, price: 1010 } } });
  const [merged] = carrySplits(current, [{ ...current[0], price: 102 }]);
  expect(rawFill(merged).price).toBe(1020);
});

test('candle alignment reads an adjusted position the same as its reported fills', () => {
  const bar = (date, close) => ({ time: Date.parse(date) / 1000, open: close, high: close + 1, low: close - 1, close });
  const bars = [bar('2026-05-01', 100), bar('2026-06-09', 110), bar('2026-06-10', 111), bar('2026-07-01', 120)];
  const trade = { symbol: 'ACME', side: 'long', split_adjusted: true, entry_price: 100, exit_price: 120, quantity: 100,
    entry_time: buy.datetime, exit_time: sell.datetime };
  const raw = reconcile({ ...trade, executions: [buy, sell] }, bars, [split]);
  const adjusted = reconcile({ ...trade, executions: [rescaleFill(buy, split), sell] }, bars, [split]);
  expect(adjusted.trade).toMatchObject({ entry_price: 100, quantity: 100 });
  expect(adjusted.fills).toEqual(raw.fills);
  expect(adjusted.bars).toEqual(raw.bars);
});
