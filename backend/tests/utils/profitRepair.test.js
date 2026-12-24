const { planFromCash, planContract, planUnknownCost, planJoined, unprovenProfit } = require('../../src/utils/profitRepair');

const fill = (action, quantity, price, datetime, more = {}) => ({ action, quantity, price, datetime, commission: 0, fees: 0, ...more });
const leg = (entryPrice, exitPrice, pnl, more = {}) => ({ side: 'long', quantity: 1, entryPrice, exitPrice, pnl, entryTime: '2026-05-20T09:59:00', exitTime: null, ...more });
const trade = values => ({ id: 't', symbol: 'ACME', side: 'long', quantity: '10', entry_price: '10', exit_price: '12', pnl: '20',
  commission: '0', fees: '0', instrument_type: 'stock', exit_time: '2026-05-01T15:00:00Z', ...values });

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

describe('planFromCash', () => {
  const executions = [fill('sell', 10, 12, '2026-05-01T14:00:00Z'), fill('buy', 10, 10, '2026-05-01T15:00:00Z')];
  const swapped = { side: 'short', entry_price: '10', exit_price: '12', pnl: '-21', commission: '1', executions };

  test('a short with its prices swapped takes the result of its fills', () => {
    expect(planFromCash(trade(swapped))).toMatchObject({ entry_price: 12, exit_price: 10, pnl: 19 });
    // Even when costs are larger than the move.
    expect(planFromCash(trade({ ...swapped, commission: '30', pnl: '-50' }))).toMatchObject({ entry_price: 12, pnl: -10 });
  });

  test('a short that turned long and back is valued by the cash that changed hands', () => {
    const flips = [fill('sell', 10, 30, '2026-05-01T14:00:00Z'), fill('buy', 30, 32, '2026-05-01T15:00:00Z'), fill('sell', 20, 31, '2026-05-01T16:00:00Z')];
    expect(planFromCash(trade({ side: 'short', quantity: '30', entry_price: '32', exit_price: '30.666667', pnl: '40', executions: flips })).pnl).toBeCloseTo(-40);
  });

  test.each([
    ['the result is already right', { entry_price: '12', exit_price: '10', pnl: '19' }],
    ['only a cost differs', { entry_price: '12', exit_price: '10', pnl: '20' }],
    ['some fills are missing', { executions: executions.slice(0, 1) }],
    ['the fills are for another size', { quantity: '20' }],
    ['the result is in another currency', { exchange_rate: '1.36' }],
    ['a fill has no price', { executions: [executions[0], { ...executions[1], price: null }] }]
  ])('leaves the trade when %s', (_, change) => {
    expect(planFromCash(trade({ ...swapped, ...change }))).toBeNull();
  });
});

describe('planContract', () => {
  const symbol = 'E-MINI S&P 500 JUN 26';

  test('a future saved as shares takes the result its file gave', () => {
    const values = planContract(trade({ symbol, quantity: '2', pnl: '6', executions: [leg(6000, 6004, 196), leg(6001, 6003, 96)] }));
    expect(values).toMatchObject({ instrument_type: 'future', point_value: 50, underlying_asset: 'ES', contract_month: '06', contract_year: 2026, fees: 0 });
    expect(values.pnl).toBeCloseTo(292);
    expect(values.commission).toBeCloseTo(8);
  });

  test('a cost saved as both commission and fee is counted once', () => {
    const values = planContract(trade({ symbol: 'NQ JUN26', side: 'short', quantity: '1', pnl: '6', commission: '2', fees: '2',
      executions: [leg(20010, 20000, 198, { side: 'short', commission: 2, fees: 2 })] }));
    expect(values.pnl).toBeCloseTo(198);
    expect(values.commission).toBeCloseTo(2);
  });

  test('a short row read as a long keeps the sign from the file', () => {
    const values = planContract(trade({ symbol: 'NQ JUN26', quantity: '1', pnl: '-5', executions: [leg(20005, 20000, 96)] }));
    expect(values.pnl).toBeCloseTo(96);
    expect(values.executions[0].side).toBe('short');
  });

  test('without a file result, the profit has to be exactly one dollar a point', () => {
    const executions = [fill('buy', 2, 5000, '2026-05-01T14:00:00Z'), fill('sell', 2, 5010, '2026-05-01T15:00:00Z')];
    const plain = { symbol: 'MESM26', quantity: '2', entry_price: '5000', exit_price: '5010', pnl: '20', executions };
    expect(planContract(trade(plain))).toMatchObject({ point_value: 5, pnl: 100 });
    expect(planContract(trade({ ...plain, executions: [] }))).toMatchObject({ point_value: 5, pnl: 100, executions: [] });
    expect(planContract(trade({ ...plain, pnl: '100' }))).toBeNull();
  });

  test.each([
    ['MGCG6', '-250', -50, { instrument_type: 'future', point_value: 10, underlying_asset: 'MGC' }],
    ['MCLH6', '250', 500, { instrument_type: 'future', point_value: 100 }],
    ['ENQU26', '250', 100, { instrument_type: 'future', point_value: 20 }],
    ['BLACKBULL:NAS100', '250', 5, { instrument_type: 'cfd', point_value: null, underlying_asset: null }],
    ['PAH3', '250', 5, { instrument_type: 'stock', point_value: null }]
  ])('%s imported at the old $50 default takes its real value', (symbol, pnl, expected, values) => {
    const exit = pnl.startsWith('-') ? 95 : 105;
    // The result on the row was worked out with the same $50, so it proves nothing.
    const row = trade({ symbol, instrument_type: 'future', point_value: '50.00', import_id: 'i', quantity: '1', entry_price: '100', exit_price: String(exit), pnl,
      executions: [leg(100, exit, Number(pnl))] });
    const plan = planContract(row);
    expect(plan).toMatchObject({ pnl: expected, commission: 0, ...values });
    expect(plan.executions[0]).toMatchObject({ pnl: expected, realized_pnl: expected });
    for (const change of [{ import_id: null }, { point_value: '20' }, { pnl: '77' }]) expect(planContract({ ...row, ...change })).toBeNull();
  });

  test('the total cost stays under the headings the trade had', () => {
    const row = trade({ symbol: 'MGCG6', instrument_type: 'future', point_value: '50', import_id: 'i', quantity: '1', entry_price: '100', exit_price: '105', pnl: '247',
      commission: '1', fees: '2', executions: [leg(100, 105, 250, { commission: 3 })] });
    expect(planContract(row)).toMatchObject({ pnl: 47, commission: 1, fees: 2 });
  });

  test.each(['ESZ6', 'VN30F1M', 'FX:GER30'])('%s at $50 is left alone', symbol => {
    expect(planContract(trade({ symbol, instrument_type: 'future', point_value: '50', import_id: 'i', quantity: '1', entry_price: '100', exit_price: '105', pnl: '250',
      executions: [leg(100, 105, 250)] }))).toBeNull();
  });

  test('an open position is restored with no profit', () => {
    expect(planContract(trade({ symbol: 'MESM26', quantity: '2', exit_price: null, exit_time: null, pnl: null,
      executions: [fill('buy', 2, 5000, '2026-05-01T14:00:00Z')] }))).toMatchObject({ instrument_type: 'future', pnl: null, exit_price: null });
  });

  test.each([
    ['shares', { symbol: 'ACME', executions: [leg(10, 12, 2)] }],
    ['a file result that fits no direction', { symbol, executions: [leg(6000, 6004, 900)] }],
    ['two contracts under one symbol', { symbol: 'CME_MINI:ES1!', quantity: '1', pnl: '-14000',
      executions: [fill('buy', 1, 20000, '2026-05-01T14:00:00Z'), fill('sell', 1, 6000, '2026-05-01T15:00:00Z')] }]
  ])('leaves %s', (_, change) => {
    expect(planContract(trade({ quantity: '1', ...change }))).toBeNull();
  });
});

test('proceeds of a sale without a purchase are not profit', () => {
  const sale = { entry_price: null, pnl: '120', executions: [fill('sell', 10, 12, '2026-05-01T15:00:00Z', { type: 'exit', realized_pnl: 120 })] };
  expect(planUnknownCost(trade(sale))).toMatchObject({ side: 'long', pnl: null, entry_price: null, executions: [{ realized_pnl: null }] });
  expect(planUnknownCost(trade({ ...sale, executions: [fill('buy', 10, 12, '2026-05-01T15:00:00Z', { type: 'exit' })] })).side).toBe('short');
  expect(planUnknownCost(trade({ ...sale, pnl: null }))).toBeNull();
  // Shares can really cost nothing, such as a spin-off.
  expect(planUnknownCost(trade({ ...sale, entry_price: '0' }))).toBeNull();
});

describe('planJoined', () => {
  const short = trade({ id: 'a', side: 'short', quantity: '30', executions: [
    fill('sell', 30, 20, '2026-05-01T17:00:00Z', { orderId: '1' }), fill('buy', 10, 19, '2026-05-01T18:00:00Z', { orderId: '2' })] });
  // Its fills carry a date and no time, so they sort before the sale they close.
  const cover = trade({ id: 'b', entry_price: null, commission: '1', exit_time: '2026-05-01T04:00:00Z', executions: [
    fill('buy', 15, 18, '2026-05-01T04:00:00Z', { orderId: '3' }), fill('buy', 5, 18, '2026-05-01T04:00:00Z', { orderId: '3' })] });

  test('fills that cancel out are one position valued by its cash', () => {
    expect(planJoined([short, cover])).toMatchObject({ side: 'short', quantity: 30, entry_price: 20, pnl: 49, commission: 1, exit_time: '2026-05-01T15:00:00.000Z' });
  });
  test('leftover shares and a fill saved in both trades stay apart', () => {
    expect(planJoined([short, { ...cover, executions: cover.executions.slice(1) }])).toBeNull();
    const repeated = fill('buy', 10, 19, '2026-05-01T18:00:00Z', { orderId: '2' });
    expect(planJoined([short, { ...cover, executions: [repeated, { ...repeated, orderId: '4' }] }])).toBeNull();
  });
});

describe('unprovenProfit', () => {
  const bought = fill('buy', 10, 10, '2026-05-01T14:00:00Z');
  test.each([
    ['fills that add up', { executions: [bought, fill('sell', 10, 12, '2026-05-01T15:00:00Z')] }, null],
    ['missing fills', { executions: [bought, fill('sell', 6, 12, '2026-05-01T15:00:00Z')] }, { problem: 'fills', bought: 10, sold: 6 }],
    ['a cleared profit', { entry_price: null, pnl: null, executions: [fill('sell', 10, 12, '2026-05-01T15:00:00Z')] }, { problem: 'no_opening' }],
    ['prices that give another profit', { quantity: '1', executions: [{ side: 'long', quantity: 1, entryPrice: 10, exitPrice: 12, exitTime: '2026-05-01T15:00:00Z' }] }, { problem: 'prices' }],
    ['a spread leg with no exit time', { pnl: '30', quantity: '2', executions: [
      { side: 'long', quantity: 1, entryPrice: 10, exitPrice: 12, exitTime: '2026-05-01T15:00:00Z', realized_pnl: 2, exit_date: '2026-05-01' },
      { side: 'short', quantity: 1, entryPrice: 40, exitPrice: 12, exitTime: null, realized_pnl: 28, exit_date: null }] }, null],
    ['a contract saved as shares', { symbol: 'MESM26', executions: [bought, fill('sell', 6, 12, '2026-05-01T15:00:00Z')] }, { problem: 'contract', kind: 'futures contract' }]
  ])('%s', (_, change, expected) => {
    expect(unprovenProfit(trade(change), 'UTC')).toEqual(expected);
  });
});

test('a point value entered by hand that does not fit the contract is asked about', () => {
  const row = trade({ symbol: 'MNQ1!', instrument_type: 'future', point_value: '50', quantity: '1', pnl: '100', executions: [leg(10, 12, 100)] });
  expect(unprovenProfit(row)).toEqual({ problem: 'point_value', known: 2 });
  expect(unprovenProfit({ ...row, point_value: '2', pnl: '4', executions: [leg(10, 12, 4)] })).toBeNull();
  // Brokers that quote corn in dollars instead of cents.
  expect(unprovenProfit({ ...row, symbol: 'ZCH6', point_value: '5000', pnl: '10000', executions: [leg(10, 12, 10000)] })).toBeNull();
});
