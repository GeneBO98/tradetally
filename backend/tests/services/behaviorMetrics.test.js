jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({}));
const Detector = require('../../src/services/revengeTradeDetector');
const RevengeRule = require('../../src/services/revengeRule');
const Positions = require('../../src/services/behavioralAnalysisPositionService');
const { open_futures_multipliers } = require('../../../tests/fixtures/trading-calculation-contracts.json');

test.each(open_futures_multipliers)('contract sizing for $symbol with value $point_value', row => {
  const trade = { ...row, instrument_type: 'future', quantity: 2, entry_price: 100, stop_loss: 99, side: 'long' };
  // Unknown futures roots get no size rather than a 1x guess.
  expect(RevengeRule.positionSize(trade)).toBe(row.expected == null ? 0 : 200 * row.expected);
  expect(Detector.toDraftPosition(trade).position_size).toBe(row.expected == null ? 0 : 200 * row.expected);
  expect(Positions.tradeStopRisk(trade)).toBe(2 * (row.expected ?? 0));
});
test('the Add Trade draft and stored option trades are sized by contract', () => {
  expect(Detector.toDraftPosition({ quantity: 2, entryPrice: 1.5, instrumentType: 'option' }).position_size).toBe(300);
  expect(RevengeRule.positionSize({ quantity: 2, entry_price: 1.5, instrument_type: 'option', contract_size: 10 })).toBe(30);
  // A position with no usable size does not drag the account estimate down.
  const positions = [100, 100, 100, 0, 200].map(position_size => ({ position_size }));
  expect(RevengeRule.estimateAccountSize(positions)).toBeNull();
  expect(RevengeRule.estimateAccountSize([...positions, { position_size: 100 }])).toBe(2000);
});

const V2 = require('../../src/services/behavioralAnalyticsServiceV2');
afterEach(() => jest.restoreAllMocks());

test('V2 sizing and loss checks delegate to the shared revenge rule', async () => {
  const trades = Array.from({ length: 6 }, (_, id) => ({ id, quantity: 1, entry_price: id === 5 ? 200 : 100 }));
  expect(V2.estimateAccountSizeFromTrades(trades)).toBe(2000);
  expect(await V2.isSignificantLoss('u', { pnl: -60 }, trades, 'medium')).toBe(true);
  expect(await V2.isSignificantLoss('u', { pnl: 60 }, trades, 'medium')).toBe(false);
  expect(V2.calculateMonetaryPositionSize({ instrument_type: 'option', quantity: 2, entry_price: 4 })).toBe(800);
});
