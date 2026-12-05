import { describe, it, expect } from 'vitest'
import { assessYearWrapped, SMALL_SAMPLE_TRADES } from './yearWrappedAssessment'

// Shape mirrors the real /api/year-wrapped payload
function payload(overrides = {}) {
  return {
    year: 2026,
    totalTrades: 26,
    winningTrades: 16,
    losingTrades: 10,
    totalPnL: 2940.79,
    winRate: 61.54,
    avgWin: 409.81,
    avgLoss: -361.62,
    profitFactor: 1.81,
    payoffRatio: 1.13,
    maxDrawdown: 2384.68,
    totalCosts: 61.05,
    tradingDays: 14,
    rMetrics: { tradesWithR: 23, totalR: -4.2, avgR: -0.18, bestR: 0.7 },
    bestTrade: { symbol: 'EURUSD', pnl: 3071.8 },
    worstTrade: { symbol: 'EURAUD', pnl: -1452.95 },
    breakdown: {
      sides: {
        long: { trades: 19, wins: 11, winRate: 57.89, totalPnL: 3423.94 },
        short: { trades: 7, wins: 5, winRate: 71.43, totalPnL: -483.15 }
      },
      instruments: [{ type: 'stock', trades: 19, totalPnL: 2611.9 }]
    },
    streaks: { longestWinStreak: 4, longestLossStreak: 3 },
    discipline: {
      daysJournaled: 2,
      planTrackedCount: 1,
      planFollowedRate: 100,
      stopLossUsagePercent: 100,
      qualityGrades: { gradedTrades: 16, topGradeRate: 18.75 }
    },
    comparison: {
      hasPreviousYear: true,
      previousYearPnL: 29608.1,
      currentYearPnL: 2940.79,
      pnlGrowthPercent: -90.07,
      winRateChange: -9.68
    },
    monthlyBreakdown: [],
    ...overrides
  }
}

describe('assessYearWrapped', () => {
  it('grades a profitable year that leans on one big winner', () => {
    const { byKey, strengths, focusAreas, smallSample } = assessYearWrapped(payload())
    expect(smallSample).toBe(false)

    expect(byKey.totalPnL.level).toBe('strong')
    expect(byKey.profitFactor.level).toBe('strong')
    expect(byKey.winRate.level).toBe('strong')
    expect(byKey.stopLoss.level).toBe('elite')

    expect(byKey.concentration.level).toBe('focus')
    expect(byKey.drawdown.level).toBe('focus')
    expect(byKey.sides.level).toBe('focus')
    expect(byKey.sides.note).toContain('Short trades')
    expect(byKey.outsizedLoss.level).toBe('focus')
    expect(byKey.rMultiple.level).toBe('focus')
    expect(byKey.rMultiple.title).toBe('R tracking')
    expect(byKey.qualityGrades.level).toBe('focus')
    expect(byKey.yoyPnL.level).toBe('focus')
    expect(byKey.yoyWinRate.level).toBe('focus')

    // Payoff 1.13 with a 61% win rate is fine but unremarkable
    expect(byKey.payoffRatio.level).toBe('neutral')
    // Plan adherence needs 5+ reviewed sessions before it is graded
    expect(byKey.planFollowed).toBeUndefined()

    // Strengths lead with elite, focus areas lead with the most important
    expect(strengths[0].level).toBe('elite')
    expect(focusAreas[0].key).toBe('concentration')
    expect(focusAreas.every(v => v.tip)).toBe(true)
  })

  it('celebrates an elite year', () => {
    const { byKey } = assessYearWrapped(payload({
      totalPnL: 50000,
      winRate: 72,
      profitFactor: 2.6,
      payoffRatio: 2.2,
      maxDrawdown: 4000,
      rMetrics: { tradesWithR: 100, totalR: 60, avgR: 0.6 },
      bestTrade: { pnl: 3000 },
      worstTrade: { pnl: -500 },
      streaks: { longestWinStreak: 12, longestLossStreak: 2 },
      comparison: { hasPreviousYear: true, previousYearPnL: 20000, currentYearPnL: 50000, pnlGrowthPercent: 150, winRateChange: 6 }
    }))
    for (const key of ['profitFactor', 'winRate', 'payoffRatio', 'drawdown', 'rMultiple', 'winStreak']) {
      expect(byKey[key].level, key).toBe('elite')
    }
    expect(byKey.yoyPnL.level).toBe('strong')
    expect(byKey.concentration).toBeUndefined()
    expect(byKey.outsizedLoss).toBeUndefined()
  })

  it('coaches a losing year', () => {
    const { byKey, focusAreas } = assessYearWrapped(payload({
      totalPnL: -4200,
      winRate: 35,
      profitFactor: 0.7,
      payoffRatio: 0.8,
      stopLossUsagePercent: 30,
      discipline: { stopLossUsagePercent: 30 },
      rMetrics: { tradesWithR: 40, totalR: -12, avgR: -0.3 },
      streaks: { longestWinStreak: 2, longestLossStreak: 9 }
    }))
    expect(byKey.totalPnL.level).toBe('focus')
    expect(byKey.profitFactor.level).toBe('focus')
    expect(byKey.winRate.level).toBe('focus')
    expect(byKey.payoffRatio.level).toBe('focus')
    expect(byKey.stopLoss.level).toBe('focus')
    expect(byKey.rMultiple.title).toBe('R-multiple')
    expect(byKey.lossStreak.level).toBe('focus')
    // No drawdown verdict when the year is negative (the P&L verdict covers it)
    expect(byKey.drawdown).toBeUndefined()
    expect(focusAreas[0].key).toBe('totalPnL')
  })

  it('does not flag a low win rate when winners are much bigger than losers', () => {
    const { byKey } = assessYearWrapped(payload({ winRate: 35, payoffRatio: 2.5 }))
    expect(byKey.winRate.level).toBe('neutral')
  })

  it('keeps strengths but softens weaknesses for small samples', () => {
    const { byKey, focusAreas, strengths, smallSample } = assessYearWrapped(payload({ totalTrades: SMALL_SAMPLE_TRADES - 1 }))
    expect(smallSample).toBe(true)
    expect(focusAreas).toEqual([])
    expect(byKey.drawdown.level).toBe('neutral')
    expect(byKey.drawdown.softened).toBe(true)
    expect(byKey.drawdown.tip).toBeNull()
    expect(strengths.length).toBeGreaterThan(0)
  })

  it('treats a missing profit factor with winners as no losing trades', () => {
    const { byKey } = assessYearWrapped(payload({ profitFactor: null, losingTrades: 0 }))
    expect(byKey.profitFactor.level).toBe('elite')
  })

  it('returns nothing for an empty year', () => {
    expect(assessYearWrapped(payload({ totalTrades: 0 }))).toEqual({ byKey: {}, strengths: [], focusAreas: [], smallSample: false })
  })

  it('formats money with the supplied formatter', () => {
    const { byKey } = assessYearWrapped(payload(), { money: v => `EUR ${v.toFixed(0)}` })
    expect(byKey.totalPnL.note).toContain('EUR 2941')
    expect(byKey.totalPnL.note).not.toContain('$')
  })
})
