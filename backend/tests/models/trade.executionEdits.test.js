jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: async () => 'America/Chicago' }));
const Trade = require('../../src/models/Trade');
const db = require('../../src/config/database');
const { computeTradePnl } = require('../../src/services/pnlEngine');
const { close_only_edit_cases } = require('../../../tests/fixtures/trading-calculation-contracts.json');

const fills = [
  { action: 'buy', price: 100, quantity: 10, datetime: '2026-01-01T12:00:00Z', commission: 1 },
  { action: 'sell', price: 110, quantity: 10, datetime: '2026-01-01T13:00:00Z', commission: 1 }
];
function stored(executions) {
  const result = computeTradePnl({ side: 'long', executions });
  return { ...result.aggregate, symbol: 'TEST', side: 'long', instrument_type: 'stock',
    stop_loss: 90, take_profit: 120, executions: result.annotatedExecutions };
}
beforeEach(() => {
  jest.spyOn(Trade, 'findById').mockResolvedValue(stored(fills));
  db.query.mockReset().mockResolvedValue({ rows: [stored(fills)] });
});
afterEach(() => jest.restoreAllMocks());

async function edit(changes) {
  db.query.mockClear();
  await Trade.update('id', 'user', changes, { skipApiCalls: true, skipAchievements: true });
  const [sql, params] = db.query.mock.calls.find(([query]) => query.includes('UPDATE trades'));
  const fields = Object.fromEntries([...sql.matchAll(/(\w+) = \$(\d+)/g)].map(([, field, index]) => [field, params[index - 1]]));
  return { ...fields, executions: JSON.parse(fields.executions) };
}

test.each([[{ exitPrice: 120 }, 198], [{ commission: 6 }, 94], [{ fees: 4 }, 94],
  [{ commission: 0 }, 100], [{ quantity: 5 }, 48]])('persists %j in both fills and aggregate', async (change, pnl) => {
  const result = await edit(change);
  expect(result.pnl).toBe(pnl);
  expect(result.executions[1].realized_pnl).toBe(pnl);
});
test('changing just the exit timestamp restamps the local reporting day', async () => {
  const result = await edit({ exitTime: '2026-01-03T01:00:00Z' });
  expect(result.executions[1].exit_date).toBe('2026-01-02');
});
test('partial close clears stale exit fields', async () => {
  expect(await edit({ executions: [fills[0], { ...fills[1], quantity: 5 }] }))
    .toMatchObject({ exit_price: null, exit_time: null, pnl: 48.5 });
});
test('an ambiguous multi-fill edit fails before writing', async () => {
  Trade.findById.mockResolvedValue(stored([fills[0], fills[0], fills[1]]));
  await expect(edit({ entryPrice: 105 })).rejects.toMatchObject({ statusCode: 400 });
});
test('missing trades return the controller’s not-found sentinel', async () => {
  Trade.findById.mockResolvedValue(undefined);
  expect(await Trade.update('missing', 'user', { fees: 2 })).toBeNull();
});
test('a worthless option still realizes net R', () => {
  expect(Trade.calculateRValue(2, 1, 0, 'long', { instrumentType: 'option', quantity: 1, fees: 2 })).toBeCloseTo(-2.02);
});
test('grouped zero-price exits survive edits and reopen cleanly', async () => {
  Trade.findById.mockResolvedValue(stored([{ side: 'long', entryPrice: 100, exitPrice: 110,
    entryTime: fills[0].datetime, exitTime: fills[1].datetime, quantity: 10 }]));
  expect(await edit({ exitPrice: 0 })).toMatchObject({ exit_price: 0, pnl: -1000, r_value: -10 });
  expect(await edit({ exitPrice: null })).toMatchObject({ exit_price: null, exit_time: null, pnl: null });
});
test('a genuinely open fractional lot stays open', () => {
  expect(stored([{ ...fills[0], quantity: 0.30000001 }, { ...fills[1], quantity: 0.3 }]).is_fully_closed).toBe(false);
});
test('a 0.3 entry can be closed by two fractional exits, but cannot be oversold', async () => {
  const current = stored([{ ...fills[0], quantity: 0.3 }, { ...fills[1], quantity: 0.1 }]);
  const exit = { ...fills[1], quantity: 0.2, datetime: '2026-01-01T14:00:00Z' };
  db.query.mockResolvedValueOnce({ rows: [current] });
  await expect(Trade.addFill('id', 'user', { ...exit, quantity: 0.20000001 })).rejects.toMatchObject({ status: 400 });
  db.query.mockResolvedValueOnce({ rows: [current] });
  await Trade.addFill('id', 'user', exit);
  expect(db.query.mock.calls.at(-1)[1][2]).toBe(110);
});
test('editing costs without a reconstructible opening fill cannot erase stored P&L', async () => {
  Trade.findById.mockResolvedValue({ ...stored(fills), entry_price: null, executions: [] });
  await expect(edit({ fees: 5 })).rejects.toMatchObject({ statusCode: 400 });
  expect(db.query.mock.calls.some(([sql]) => sql.includes('UPDATE trades'))).toBe(false);
});

test.each(close_only_edit_cases)('saving $id preserves its close without inventing entry P&L', async (fixture) => {
  const execution = {
    action: fixture.side === 'long' ? 'sell' : 'buy', type: 'exit',
    price: fixture.exit_price, quantity: fixture.quantity,
    datetime: fixture.exit_time, commission: fixture.commission
  };
  Trade.findById.mockResolvedValue({
    symbol: 'TEST', side: fixture.side, instrument_type: 'option', contract_size: 100,
    option_type: 'call', strike_price: 25, expiration_date: '2027-01-15', underlying_symbol: 'TEST',
    entry_price: null, entry_time: null, exit_price: fixture.exit_price,
    exit_time: fixture.exit_time, quantity: fixture.quantity,
    pnl: fixture.expected_pnl, commission: fixture.commission, fees: 0,
    executions: [execution]
  });
  const result = await edit({
    entryPrice: null, exitPrice: fixture.exit_price, exitTime: fixture.exit_time,
    quantity: fixture.quantity, strategy: 'spread',
    executions: [{ ...execution, take_profit_targets: [] }]
  });
  expect(result).toMatchObject({
    exit_price: fixture.exit_price, exit_time: fixture.exit_time,
    quantity: fixture.quantity, pnl: fixture.expected_pnl, commission: fixture.commission
  });
  expect(result.entry_price ?? null).toBeNull();
  expect(result.executions[0].realized_pnl).toBeNull();
});

describe('adding a fill to a trade stored as entry/exit legs', () => {
  const open_leg = { side: 'long', entryPrice: 100, entryTime: '2026-01-01T12:00:00Z', quantity: 10, commission: 2, fees: 0 };
  const closed_leg = { ...open_leg, exitPrice: 105, exitTime: '2026-01-01T13:00:00Z' };
  const add = async (executions, fill) => {
    db.query.mockReset().mockResolvedValue({ rows: [{}] });
    db.query.mockResolvedValueOnce({ rows: [stored(executions)] });
    await Trade.addFill('id', 'user', { commission: 0, fees: 0, datetime: '2026-01-01T14:00:00Z', ...fill });
    const params = db.query.mock.calls.find(([sql]) => /UPDATE trades/.test(sql))[1];
    const saved = JSON.parse(params.find(value => typeof value === 'string' && value.startsWith('[')));
    return computeTradePnl({ side: 'long', executions: saved }).aggregate;
  };

  test('an exit closes the open leg', async () => {
    expect(await add([open_leg], { action: 'sell', quantity: 10, price: 110, commission: 1 }))
      .toMatchObject({ is_fully_closed: true, quantity: 10, exit_price: 110, pnl: 97 });
  });
  test('a partial exit splits it and keeps every cost once', async () => {
    const result = await add([open_leg], { action: 'sell', quantity: 4, price: 110, commission: 1 });
    expect(result).toMatchObject({ is_fully_closed: false, quantity: 10 });
    expect(result.commission).toBeCloseTo(3, 8);
  });
  test('a new entry beside a closed leg leaves only that entry open', async () => {
    // The closed leg keeps its realized (105 - 100) * 10 - 2.
    expect(await add([closed_leg], { action: 'buy', quantity: 5, price: 101 }))
      .toMatchObject({ is_fully_closed: false, quantity: 15, pnl: 48 });
  });
  test('an exit cannot reopen or oversell the trade', async () => {
    await expect(add([closed_leg], { action: 'sell', quantity: 1, price: 110 })).rejects.toMatchObject({ status: 400 });
    await expect(add([open_leg], { action: 'sell', quantity: 11, price: 110 })).rejects.toMatchObject({ status: 400 });
  });
});
