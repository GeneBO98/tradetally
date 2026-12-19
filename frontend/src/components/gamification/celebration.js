import {
  mdiCreation, mdiBookOpenVariant, mdiTimerSand, mdiShield, mdiShieldCheck,
  mdiRestore, mdiSchool, mdiEye, mdiCheckDecagram, mdiFire, mdiSnowflake,
  mdiTarget, mdiCrown, mdiWhiteBalanceSunny, mdiLeaf, mdiTree
} from '@mdi/js'

export const CandleReward = {
  experience(xp) {
    return xp > 0 ? 0.36 + 0.64 * xp / (xp + 140) : 0
  },
  level(level) {
    const rank = Math.max(0, level - 1)
    return 0.42 + 0.58 * rank / (rank + 9)
  }
}

// Normalized reward illustration. Each close is the next candle's open.
const steps = [0, .075, .026, .155, .084, .235, .13, .29, .495, .76]
const delays = [0, .045, .085, .165, .21, .30, .35, .44, .55]
const clamp = value => Math.max(0, Math.min(1, value))

export function candleFrame(strength, progress) {
  const finish = clamp((progress - .66) / (1 - .66))
  const pulse = finish >= 1 ? 0 : Math.sin(Math.PI * finish)
  const candles = delays.map((delay, i) => {
    const last = i === delays.length - 1
    const duration = last ? 1 - delay : i < 2 ? .16 : .24
    const phase = clamp((progress - delay) / duration)
    const u = phase - 1
    const growth = 1 + 2.75 * u ** 3 + 1.75 * u ** 2
    const delta = steps[i + 1] - steps[i]
    const open = 144 - 160 * strength * steps[i]
    const close = open - 160 * strength * delta * growth
    const height = Math.max(2 * growth, Math.abs(close - open))
    const y = Math.min(open, close)
    const flick = 7.2 * Math.max(0, 1 - Math.abs(phase - .34) / .34) ** 2
    const wick = (last ? .067 : .026 + i % 3 * .009) * 160 * growth
    return {
      x: 32 * (i + 1), y, height, rising: delta > 0,
      high: y - wick - (delta > 0 ? flick : 0),
      low: y + height + wick * .8 + (delta < 0 ? flick : 0),
      opacity: Math.min(1, growth) * (.56 + .44 * (i + 1) / delays.length)
    }
  })
  return { candles, pulse, radius: 25 * (.25 + 1.1 * finish) }
}

export function rarityFor({ difficulty, points }) {
  switch (difficulty?.toLowerCase()) {
    case 'bronze': return points > 15 ? 'uncommon' : 'common'
    case 'silver': return 'rare'
    case 'gold': return 'epic'
    case 'platinum': return 'legendary'
  }
  if (points >= 76) return 'legendary'
  if (points >= 51) return 'epic'
  if (points >= 31) return 'rare'
  return points >= 16 ? 'uncommon' : 'common'
}

const emblems = {
  dear_diary: mdiBookOpenVariant, journaled: mdiBookOpenVariant, patience_pays: mdiTimerSand,
  capital_protector: mdiShield, risk_defined: mdiShield, risk_first: mdiShieldCheck,
  bounce_back: mdiRestore, student_game: mdiSchool, self_aware: mdiEye,
  process_profit: mdiCheckDecagram, consistency_key: mdiFire, ice_cold: mdiSnowflake,
  know_edge: mdiTarget, discipline_100: mdiCrown, season_winter: mdiSnowflake,
  season_summer: mdiWhiteBalanceSunny, season_spring: mdiLeaf, season_fall: mdiTree,
  all_four_seasons: mdiCreation
}

export function emblem(key) {
  if (key?.startsWith('hidden_')) return mdiCreation
  return Object.hasOwn(emblems, key) ? emblems[key] : undefined
}

export function hasUnlockPct(achievement) {
  return Number.isFinite(achievement?.unlock_percentage) && !achievement.key?.startsWith('quest_')
}

export function cardDelay(index, count) {
  return Math.min(index, 11) * (count >= 6 ? 50 : 110)
}

// Milliseconds, shared by the card transitions, sounds and XP counter.
export function choreography(count, levels = 0) {
  const cannon_delay = count === 1 ? 400 : count >= 6 ? 850 : count >= 3 ? 500 : 250
  const xp_start = count === 1 ? 780 : Math.max(cardDelay(count - 1, count) + 700, cannon_delay + 200)
  const xp_duration = levels > 0 ? 900 + Math.min(4, levels) * 350
    : count >= 6 ? 1100 : count >= 3 ? 850 : 650
  return { cannon_delay, xp_start, xp_duration }
}

export class ParticleBudget {
  constructor(constrained = false) {
    this.limit = constrained ? 72 : 180
    this.late = 0
  }

  record(ms) {
    if (ms <= 0) return
    this.late = ms > 28 ? this.late + 1 : 0
    if (this.late === 3) {
      this.limit = Math.max(36, Math.floor(this.limit / 2))
      this.late = 0
    }
  }

  allocate(count, active, groups = 1) {
    const available = Math.floor((this.limit - active) / groups)
    return Math.max(0, Math.min(available, Math.max(1, Math.floor(count * this.limit / 180))))
  }
}

const finiteNumber = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Validate an xp_update payload before the overlay draws a level bar from it.
 * Returns null for anything incomplete so the modal falls back to the plain
 * "Total earned" display instead of rendering "Level undefined" or "+NaN XP".
 */
export function normalizeLevelData(payload) {
  if (!payload || typeof payload !== 'object') return null
  const oldXP = finiteNumber(payload.oldXP)
  const newXP = finiteNumber(payload.newXP)
  const oldLevel = finiteNumber(payload.oldLevel)
  const newLevel = finiteNumber(payload.newLevel)
  const levelMin = finiteNumber(payload.currentLevelMinXPBefore)
  const levelMax = finiteNumber(payload.nextLevelMinXPBefore)
  if ([oldXP, newXP, oldLevel, newLevel, levelMin, levelMax].includes(null)) return null
  if (oldLevel < 1 || newLevel < oldLevel || newXP < oldXP || levelMax <= levelMin) return null
  return {
    ...payload,
    oldXP,
    newXP,
    oldLevel,
    newLevel,
    currentLevelMinXPBefore: levelMin,
    nextLevelMinXPBefore: levelMax,
    xpPerLevel: levelMax - levelMin
  }
}

/** Percent of the current level's range filled at `xp` (0-100). */
export function levelBarPercent(levelData, xp) {
  const range = levelData.xpPerLevel
  const within = (((xp - levelData.currentLevelMinXPBefore) % range) + range) % range
  return Math.min(100, (within / range) * 100)
}

/**
 * xp_update payload for a celebration that shows the user's current level
 * without animating a gain (e.g. achievements earned while away).
 */
export function staticXpUpdate({ xp, level, levelMinXP, nextLevelMinXP }) {
  return {
    oldXP: xp,
    newXP: xp,
    deltaXP: 0,
    oldLevel: level,
    newLevel: level,
    currentLevelMinXPBefore: levelMinXP,
    nextLevelMinXPBefore: nextLevelMinXP,
    currentLevelMinXPAfter: levelMinXP,
    nextLevelMinXPAfter: nextLevelMinXP
  }
}
