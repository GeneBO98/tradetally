// The worked example in docs/R_VALUE_CALCULATIONS.md.
const Service = require('../../src/services/targetHitAnalysisService');

const trade = {
  entry_price: 6902.75, exit_price: 6887.63, stop_loss: 6909, take_profit: 6885.5,
  take_profit_targets: [{ price: 6885.5, shares: 7, status: 'hit' }, { price: 6822.25, shares: 1 }],
  quantity: 8, side: 'short'
};

test('Management R and Weighted Target R match the documented values', () => {
  expect(Service.calculateWeightedTargetR(trade, 6.25)).toBeCloseTo(4.025, 3);
  expect(Service.calculateManagementR({ ...trade, manual_target_hit_first: 'stop_loss' })).toBe(0.13);
  expect(Service.calculateManagementR({ ...trade, manual_target_hit_first: 'take_profit' })).toBe(-1.61);
});

test('a stop trailed past entry has no R unless a dollar default supplies the risk', () => {
  const trailed = {
    ...trade, stop_loss: 6902.5, manual_target_hit_first: 'stop_loss',
    risk_level_history: [{ type: 'stop_loss', old_value: 6909, new_value: 6902.5 }]
  };
  expect(Service.calculateManagementR(trailed)).toBeNull();
  expect(Service.calculateManagementR(trailed, { dollarRisk: 50 })).not.toBeNull();
});
