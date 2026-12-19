import { describe, expect, it } from 'vitest'
import { CandleReward, candleFrame, cardDelay, choreography, emblem, hasUnlockPct, levelBarPercent, normalizeLevelData, ParticleBudget, rarityFor, staticXpUpdate } from './celebration'

describe('reward candles', () => {
  it('uses only positive XP and the destination level', () => {
    expect(CandleReward.experience(-1)).toBe(0)
    expect(CandleReward.experience(0)).toBe(0)
    expect(CandleReward.experience(140)).toBeCloseTo(.68)
    expect(CandleReward.level(0)).toBe(.42)
    expect(CandleReward.level(10)).toBeCloseTo(.71)
    for (const scale of [CandleReward.experience, CandleReward.level]) {
      const values = [1, 5, 25, 140, 1000, 100000].map(scale)
      expect(values.every((v, i) => v < 1 && (!i || v > values[i - 1]))).toBe(true)
    }
  })

  it('staggers nine beats and settles after a final overshoot and pulse', () => {
    const frame = progress => candleFrame(.8, progress)
    const visible = progress => frame(progress).candles.filter(c => c.height > 0).length
    expect([0, .04, .08, .54, .56].map(visible)).toEqual([0, 1, 2, 8, 9])
    const end = frame(1)
    expect(end.candles.map(c => c.rising)).toEqual([true,false,true,false,true,false,true,true,true])
    expect(frame(.83).pulse).toBeCloseTo(1)
    expect(frame(.83).candles[8].height).toBeGreaterThan(end.candles[8].height)
    expect(end.candles[8].y).toBeCloseTo(144 - 160 * .8 * .76)
    expect(end.pulse).toBe(0)
    expect(frame(2)).toEqual(end)
  })
})

describe('particle budget', () => {
  it('halves on consecutive late frames only and never rebounds', () => {
    const budget = new ParticleBudget()
    for (const ms of [29, 29, 28, 30, 30]) budget.record(ms)
    expect(budget.limit).toBe(180)
    budget.record(29)
    expect(budget.limit).toBe(90)
    for (const limit of [45, 36, 36]) {
      for (const ms of [16, 32, 32, 32, 16]) budget.record(ms)
      expect(budget.limit).toBe(limit)
    }
  })

  it.each([false, true])('leaves room for both mega waves (constrained %s)', constrained => {
    const budget = new ParticleBudget(constrained)
    expect(budget.limit).toBe(constrained ? 72 : 180)
    const impact = 2 + budget.allocate(49, 2)
    const first = budget.allocate(12, impact, 6) * 6
    const second = budget.allocate(8, impact + first, 6) * 6
    expect(second).toBeGreaterThan(0)
    expect(impact + first + second).toBeLessThanOrEqual(budget.limit)
    expect(budget.allocate(100, budget.limit)).toBe(0)
  })
})

describe('unlock presentation', () => {
  it.each([
    ['bronze', 15, 'common'], ['bronze', 1000, 'uncommon'], ['Silver', 500, 'rare'],
    ['gold', 1000, 'epic'], ['platinum', 25, 'legendary'], [undefined, 76, 'legendary']
  ])('uses difficulty %s before %i points', (difficulty, points, expected) => {
    expect(rarityFor({ difficulty, points })).toBe(expected)
  })

  it('hides temporary quest percentages and preserves ordinary zeroes', () => {
    expect(hasUnlockPct({ key: 'quest_weekly', unlock_percentage: 1 })).toBe(false)
    expect(hasUnlockPct({ key: 'risk_first', unlock_percentage: 0 })).toBe(true)
    expect(hasUnlockPct({})).toBe(false)
    expect(emblem('hidden_reset')).toBeTruthy()
    expect(emblem('season_winter')).not.toBe(emblem('season_summer'))
    expect(emblem('legacy')).toBeUndefined()
  })

  it('keeps single and leveling XP fills bounded', () => {
    expect(choreography(1)).toEqual({ cannon_delay: 400, xp_start: 780, xp_duration: 650 })
    expect(choreography(1, 1).xp_duration).toBe(1250)
    expect(choreography(3, 100).xp_duration).toBe(2300)
    expect(choreography(3).xp_start).toBe(920)
  })

  it('caps bulk cascades at twelve beats', () => {
    expect(cardDelay(1, 6)).toBe(50)
    expect(cardDelay(999, 1000)).toBe(550)
    expect(choreography(1000)).toEqual({ cannon_delay: 850, xp_start: 1250, xp_duration: 1100 })
  })
})

describe('xp_update payloads', () => {
  it('rejects the legacy current-state shape and incomplete or invalid values', () => {
    expect(normalizeLevelData({ currentXP: 300, currentLevel: 4, currentLevelMinXP: 250, nextLevelMinXP: 400 })).toBeNull()
    expect(normalizeLevelData(null)).toBeNull()
    const valid = staticXpUpdate({ xp: 300, level: 4, levelMinXP: 250, nextLevelMinXP: 400 })
    expect(normalizeLevelData({ ...valid, newLevel: undefined })).toBeNull()
    expect(normalizeLevelData({ ...valid, oldXP: NaN })).toBeNull()
    expect(normalizeLevelData({ ...valid, nextLevelMinXPBefore: 250 })).toBeNull()
    expect(normalizeLevelData({ ...valid, newXP: 200 })).toBeNull()
  })

  it('fills the bar from the start of the current level, not from zero', () => {
    const data = normalizeLevelData(staticXpUpdate({ xp: 300, level: 4, levelMinXP: 250, nextLevelMinXP: 400 }))
    expect(data).toMatchObject({ oldXP: 300, newXP: 300, oldLevel: 4, newLevel: 4, xpPerLevel: 150 })
    expect(levelBarPercent(data, 300)).toBeCloseTo(100 / 3)
    expect(levelBarPercent(data, 250)).toBe(0)
  })
})
