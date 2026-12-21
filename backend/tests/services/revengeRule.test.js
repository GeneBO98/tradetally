const RevengeRule = require('../../src/services/revengeRule');

const BASE = Date.parse('2026-06-01T14:00:00.000Z');
const at = minutes => new Date(BASE + minutes * 60 * 1000).toISOString();

let seq = 0;
function position({ symbol = 'NVDA', entry, exit, pnl, size = 1000, id } = {}) {
  seq += 1;
  const positionId = id || `p${seq}`;
  return {
    id: positionId,
    trade_ids: [positionId],
    symbol,
    underlying_symbol: symbol,
    entry_time: at(entry),
    exit_time: at(exit ?? entry + 10),
    pnl,
    position_size: size,
    position_risk: { amount: size, basis: 'notional', confidence: 'medium', is_approximate: false }
  };
}

// A losing position closing at minute 10, then one re-entry `gap` minutes later.
function lossThenReentry({ loss = -600, gap, symbol = 'NVDA', reentrySymbol = symbol, reentrySize = 1000 }) {
  return [
    position({ symbol, entry: 0, exit: 10, pnl: loss, id: 'trigger' }),
    position({ symbol: reentrySymbol, entry: 10 + gap, exit: 10 + gap + 5, pnl: -50, size: reentrySize, id: 'reentry' })
  ];
}

const revengeIds = (positions, options) =>
  [...RevengeRule.revengePositions(RevengeRule.detectRevengeEvents(positions, options)).keys()];

describe('revenge rule table', () => {
  test('one table per sensitivity, falling back to medium', () => {
    expect(RevengeRule.getRevengeRule('low')).toMatchObject({ minLossDollars: 1000, triggerLossPercent: 5, sameSymbolMinutes: 90, sameIndustryMinutes: 30 });
    expect(RevengeRule.getRevengeRule('medium')).toMatchObject({ minLossDollars: 500, triggerLossPercent: 3, sameSymbolMinutes: 120, sameIndustryMinutes: 60 });
    expect(RevengeRule.getRevengeRule('high')).toMatchObject({ minLossDollars: 250, triggerLossPercent: 1, sameSymbolMinutes: 180, sameIndustryMinutes: 90 });
    expect(RevengeRule.getRevengeRule('bogus')).toBe(RevengeRule.getRevengeRule('medium'));
    expect(RevengeRule.normalizeSensitivity(undefined)).toBe('medium');
  });

  test('describes each level in plain words from the same table', () => {
    expect(RevengeRule.describeRevengeRule('medium').short).toBe(
      'Entries within 2 hours in the same symbol or 1 hour in the same industry after a loss of $500+ or 3%+ of your estimated account'
    );
    expect(RevengeRule.describeRevengeRule('low').short).toContain('within 90 minutes in the same symbol or 30 minutes in the same industry after a loss of $1,000+ or 5%+');
    expect(RevengeRule.describeRevengeRule('high').short).toContain('within 3 hours in the same symbol or 90 minutes in the same industry after a loss of $250+ or 1%+');
    expect(RevengeRule.describeRevengeRule('medium').full).toContain('loss over $200 or sized up more than 20%');
  });
});

describe('detectRevengeEvents across sensitivities', () => {
  test.each([
    // sensitivity, loss, gap (minutes), flagged
    ['low', -1200, 85, true],
    ['low', -1200, 95, false],
    ['low', -600, 10, false], // below $1,000 and no account estimate
    ['medium', -600, 115, true],
    ['medium', -600, 125, false],
    ['medium', -400, 10, false],
    ['high', -300, 175, true],
    ['high', -300, 185, false],
    ['high', -200, 10, false]
  ])('%s: %d loss, same-symbol re-entry after %d min -> %s', (sensitivity, loss, gap, flagged) => {
    const ids = revengeIds(lossThenReentry({ loss, gap }), { sensitivity });
    expect(ids).toEqual(flagged ? ['reentry'] : []);
  });

  test('an entry before the loss closes is never a revenge trade', () => {
    const positions = [
      position({ entry: 0, exit: 30, pnl: -800, id: 'trigger' }),
      position({ entry: 20, exit: 40, pnl: -50, size: 2000, id: 'overlap' })
    ];
    expect(revengeIds(positions, { sensitivity: 'high' })).toEqual([]);
  });

  test('another symbol needs the same industry and the shorter window', () => {
    const industryMap = new Map([['NVDA', 'Semiconductors'], ['AMD', 'Semiconductors'], ['XOM', 'Energy']]);
    // Same industry, sized up 50%: flagged within 60 minutes at medium
    expect(revengeIds(lossThenReentry({ gap: 45, reentrySymbol: 'AMD', reentrySize: 1500 }), { sensitivity: 'medium', industryMap }))
      .toEqual(['reentry']);
    // Outside the 60-minute industry window
    expect(revengeIds(lossThenReentry({ gap: 75, reentrySymbol: 'AMD', reentrySize: 1500 }), { sensitivity: 'medium', industryMap }))
      .toEqual([]);
    // Different industry
    expect(revengeIds(lossThenReentry({ gap: 10, reentrySymbol: 'XOM', reentrySize: 1500 }), { sensitivity: 'medium', industryMap }))
      .toEqual([]);
    // Same industry but not sized up and not the same symbol: follow-up does not look reactive
    expect(revengeIds(lossThenReentry({ gap: 10, reentrySymbol: 'AMD', reentrySize: 1000 }), { sensitivity: 'medium', industryMap }))
      .toEqual([]);
  });

  test('a loss under the dollar floor triggers through the account estimate', () => {
    // Five $1,000 positions -> account estimate min(1000*10, 1000*50) = $10,000; 3% = $300
    const filler = [100, 200, 300].map(start => position({ symbol: 'SPY', entry: start, pnl: 20 }));
    const positions = [
      ...filler,
      position({ symbol: 'TSLA', entry: 400, exit: 410, pnl: -350, id: 'trigger' }),
      position({ symbol: 'TSLA', entry: 420, exit: 430, pnl: -40, id: 'reentry' })
    ];
    expect(RevengeRule.estimateAccountSize(positions)).toBe(10000);
    expect(revengeIds(positions, { sensitivity: 'medium' })).toEqual(['reentry']);
    // Low sensitivity needs 5% ($500) of the same account
    expect(revengeIds(positions, { sensitivity: 'low' })).toEqual([]);
  });

  test('a trade after two losses is one revenge trade', () => {
    const positions = [
      position({ entry: 0, exit: 10, pnl: -700, id: 'loss-1' }),
      position({ entry: 12, exit: 20, pnl: -700, id: 'loss-2' }),
      position({ entry: 30, exit: 40, pnl: -100, id: 'reentry' })
    ];
    const events = RevengeRule.detectRevengeEvents(positions, { sensitivity: 'medium' });
    const distinct = RevengeRule.revengePositions(events);
    // loss-2 is itself a revenge trade after loss-1; reentry follows both losses
    expect(events.length).toBe(2);
    expect([...distinct.keys()].sort()).toEqual(['loss-2', 'reentry']);
    expect(distinct.get('reentry').triggerIds).toEqual(['loss-1', 'loss-2']);
  });
});

describe('position sizes are compared like with like', () => {
  const withStop = (options, stopRisk) => {
    const result = position(options);
    result.position_risk = { amount: stopRisk, basis: 'stop_loss', confidence: 'high', is_approximate: false, details: { notional_amount: result.position_size } };
    return result;
  };
  const industryMap = new Map([['NVDA', 'Semiconductors'], ['AMD', 'Semiconductors']]);

  test('halving a stopped position without a stop is not sizing up', () => {
    const trigger = withStop({ entry: 0, exit: 10, pnl: -600, size: 10000, id: 'trigger' }, 300);
    const other = position({ symbol: 'AMD', entry: 20, pnl: -50, size: 5000, id: 'reentry' });
    expect(revengeIds([trigger, other], { industryMap })).toEqual([]);

    // Same symbol still counts, with no size increase.
    const same = position({ entry: 20, pnl: -50, size: 5000, id: 'reentry' });
    const [event] = RevengeRule.detectRevengeEvents([trigger, same]);
    expect(event.maxPositionIncrease).toBe(0);
    expect(event.revengeTrades[0]).toMatchObject({ size_change_percent: -50, risk_escalation_detected: false });
  });

  test('uses money at risk when both positions have a stop', () => {
    const trigger = withStop({ entry: 0, exit: 10, pnl: -600, size: 10000, id: 'trigger' }, 300);
    const reentry = withStop({ entry: 20, pnl: -50, size: 10000, id: 'reentry' }, 600);
    const [event] = RevengeRule.detectRevengeEvents([trigger, reentry]);
    expect(event.maxPositionIncrease).toBe(100);
  });

  test('the account estimate uses notional, so stops do not shrink it', () => {
    const positions = [0, 100, 200, 300, 400].map(entry => withStop({ entry, pnl: 5, size: 10000 }, 50));
    expect(RevengeRule.estimateAccountSize(positions)).toBe(100000);
  });
});

describe('checkDraftEntry (Add Trade live check)', () => {
  const history = [
    position({ symbol: 'NVDA', entry: 0, exit: 10, pnl: -600, id: 'trigger' }),
    position({ symbol: 'NVDA', entry: 500, exit: 510, pnl: 40, id: 'later' })
  ];

  test('flags a draft the historical analysis would flag once saved', () => {
    const draft = { id: 'draft', trade_ids: ['draft'], symbol: 'NVDA', underlying_symbol: 'NVDA', entry_time: at(40), position_size: 1000 };
    const result = RevengeRule.checkDraftEntry(history, draft, { sensitivity: 'medium' });
    expect(result.isRevengeTrade).toBe(true);
    expect(result.event.trigger.id).toBe('trigger');
    expect(Math.round(result.entry.minutes_after_loss)).toBe(30);

    const saved = { ...draft, exit_time: at(50), pnl: -20 };
    expect(revengeIds([...history, saved], { sensitivity: 'medium' })).toContain('draft');
  });

  test('looks backward only and respects the sensitivity window', () => {
    const late = { id: 'draft', symbol: 'NVDA', entry_time: at(140), position_size: 1000 };
    expect(RevengeRule.checkDraftEntry(history, late, { sensitivity: 'medium' }).isRevengeTrade).toBe(false);
    expect(RevengeRule.checkDraftEntry(history, late, { sensitivity: 'high' }).isRevengeTrade).toBe(true);
    const beforeLoss = { id: 'draft', symbol: 'NVDA', entry_time: at(5), position_size: 1000 };
    expect(RevengeRule.checkDraftEntry(history, beforeLoss, { sensitivity: 'high' }).isRevengeTrade).toBe(false);
  });
});

test('canonicalEventSql skips rows without revenge trades', () => {
  expect(RevengeRule.canonicalEventSql('e')).toBe('COALESCE(cardinality(e.revenge_trades), 0) > 0');
});
