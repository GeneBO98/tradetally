const TargetHitAnalysisService = require('../../src/services/targetHitAnalysisService');

const at = minutes => new Date(Date.parse('2026-03-02T15:00:00Z') + minutes * 60000);
const candle = (minutes, low, high) => ({ time: at(minutes).toISOString(), open: low, high, low, close: high });
const target = { id: 'tp_1', label: 'TP1', price: 120, quantity: null };

const analyze = options => TargetHitAnalysisService.analyzeCandles({
  entryTime: at(0), exitTime: at(60), entryPrice: 100, takeProfitTargets: [target], isLong: true, ...options
});

describe('a stop trailed into profit', () => {
  const candles = [candle(0, 99, 101), candle(5, 101, 112), candle(10, 111, 121), candle(15, 104, 118)];

  test('is not hit at entry, before price moved past it', () => {
    const result = analyze({ candles, stopLoss: 105, exitPrice: 105 });
    expect(result.first_target_hit).toBe('tp_1');
    expect(result.stop_loss_analysis.first_crossed_at).toBe(at(15).toISOString());
  });

  test('works the same way for a short', () => {
    const result = analyze({
      candles: [candle(0, 99, 101), candle(5, 88, 99), candle(10, 79, 89), candle(15, 82, 96)],
      stopLoss: 95, exitPrice: 95, isLong: false, takeProfitTargets: [{ ...target, price: 80 }]
    });
    expect(result.first_target_hit).toBe('tp_1');
    expect(result.stop_loss_analysis.first_crossed_at).toBe(at(15).toISOString());
  });

  test('uses the time of a move recorded while the trade was open', () => {
    const trade = {
      entry_time: at(0), exit_time: at(60),
      risk_level_history: [{ type: 'stop_loss', old_value: 90, new_value: 100, timestamp: at(12).toISOString() }]
    };
    const stopMovedAt = TargetHitAnalysisService.stopMovedDuringTrade(trade);
    const result = analyze({ candles: [candle(0, 99, 101), candle(5, 99, 112), candle(15, 98, 118)], stopLoss: 100, stopMovedAt });
    expect(result.stop_loss_analysis.first_crossed_at).toBe(at(15).toISOString());

    // An edit made after the exit says nothing about the trade.
    trade.risk_level_history[0].timestamp = at(600).toISOString();
    expect(TargetHitAnalysisService.stopMovedDuringTrade(trade)).toBeNull();
  });

  test('a normal stop is still hit on the first candle that reaches it', () => {
    const result = analyze({ candles: [candle(0, 94, 101)], stopLoss: 95, exitPrice: 95 });
    expect(result.first_target_hit).toBe('stop_loss');
  });
});
