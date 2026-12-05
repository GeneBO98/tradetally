/**
 * Year Wrapped performance grading.
 *
 * Turns the Year Wrapped payload into per-metric verdicts so the slides can
 * celebrate what went well and coach on what did not. All thresholds live in
 * THRESHOLDS below; change them there rather than in the slides.
 *
 * Levels:
 *   elite   - exceptional; celebrated loudly (badge + confetti on its slide)
 *   strong  - good; celebrated (badge)
 *   neutral - unremarkable or not enough data; no badge, optional note
 *   focus   - weak; "Focus area" badge plus one actionable tip
 *
 * Grading uses standard trading benchmarks plus the trader's prior year when
 * it exists. Under SMALL_SAMPLE_TRADES closed trades, weaknesses are softened
 * to neutral (strengths still show) because the numbers are too noisy to judge.
 */

export const SMALL_SAMPLE_TRADES = 20

export const THRESHOLDS = {
  profitFactor: { elite: 2, strong: 1.5, breakeven: 1 },
  winRate: { elite: 70, strong: 60, low: 40 },
  payoffRatio: { elite: 2, strong: 1.5, weak: 1 },
  // Net profit divided by the deepest peak-to-trough drawdown
  recoveryFactor: { elite: 5, strong: 3, weak: 1.5 },
  // Commissions and fees as a share of gross profit
  costShare: { high: 0.2 },
  // Worst single loss compared with the average loss
  outsizedLossMultiple: 3,
  avgR: { elite: 0.5, strong: 0.2 },
  winStreak: { elite: 10, strong: 5 },
  lossStreak: { long: 8 },
  greenMonthShare: { elite: 0.75, strong: 0.6, weak: 0.4 },
  stopLossUsage: { elite: 95, strong: 80, weak: 50 },
  planFollowed: { strong: 80, weak: 60, minSessions: 5 },
  journalShare: { strong: 0.5, weak: 0.15, minTradingDays: 10 },
  topGradeRate: { strong: 60, weak: 30, minGraded: 10 },
  yoyPnLDrop: -25,
  yoyWinRatePts: 5,
  minSideTrades: 5,
  minInstrumentTrades: 5,
  minMonthsForConsistency: 3
}

// Lower number = shown first in the summary lists
const PRIORITY = {
  totalPnL: 1,
  profitFactor: 2,
  concentration: 3,
  drawdown: 4,
  payoffRatio: 5,
  winRate: 6,
  outsizedLoss: 7,
  sides: 8,
  rMultiple: 9,
  consistency: 10,
  stopLoss: 11,
  qualityGrades: 12,
  instruments: 13,
  lossStreak: 14,
  costs: 15,
  yoyPnL: 16,
  yoyWinRate: 17,
  winStreak: 18,
  planFollowed: 19,
  journaling: 20
}

const LEVEL_RANK = { elite: 0, strong: 1, neutral: 2, focus: 3 }

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function pct(value, digits = 0) {
  return `${Number(value).toFixed(digits)}%`
}

function capitalize(text) {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text
}

function verdict(key, level, title, note, tip = null) {
  return { key, level, title, note, tip, priority: PRIORITY[key] ?? 99 }
}

/**
 * @param {object} data  Year Wrapped payload (already in display currency)
 * @param {object} [opts]
 * @param {(value:number)=>string} [opts.money] formats a signed money amount
 * @returns {{ byKey: Record<string, object>, strengths: object[], focusAreas: object[], smallSample: boolean }}
 */
export function assessYearWrapped(data, opts = {}) {
  const money = opts.money || (v => `${v < 0 ? '-' : '+'}$${Math.abs(Math.round(v)).toLocaleString()}`)
  const moneyAbs = v => money(Math.abs(v)).replace(/^\+/, '')
  const T = THRESHOLDS
  const list = []
  const add = v => { if (v) list.push(v) }

  const totalTrades = num(data?.totalTrades) || 0
  const smallSample = totalTrades > 0 && totalTrades < SMALL_SAMPLE_TRADES
  if (!data || totalTrades === 0) {
    return { byKey: {}, strengths: [], focusAreas: [], smallSample: false }
  }

  const totalPnL = num(data.totalPnL) ?? 0
  const winRate = num(data.winRate) ?? 0
  const payoff = num(data.payoffRatio)
  const avgWin = num(data.avgWin) ?? 0
  const avgLoss = num(data.avgLoss) ?? 0
  const grossProfit = avgWin * (num(data.winningTrades) || 0)

  // Net P&L
  if (totalPnL > 0) {
    add(verdict('totalPnL', 'strong', 'Profitable year', `You finished ${data.year} up ${money(totalPnL)}.`))
  } else if (totalPnL < 0) {
    add(verdict('totalPnL', 'focus', 'Net loss', `You finished ${data.year} down ${moneyAbs(totalPnL)}.`,
      'Review your five biggest losses. Losing years usually come down to a handful of trades, not the average one.'))
  }

  // Profit factor (null from the API means no losing trades)
  if (data.profitFactor === null && (num(data.winningTrades) || 0) > 0) {
    add(verdict('profitFactor', 'elite', 'Profit factor', 'No losing trades all year.'))
  } else {
    const pf = num(data.profitFactor)
    if (pf !== null) {
      if (pf >= T.profitFactor.elite) {
        add(verdict('profitFactor', 'elite', 'Profit factor', `You made ${pf.toFixed(2)}x as much as you lost.`))
      } else if (pf >= T.profitFactor.strong) {
        add(verdict('profitFactor', 'strong', 'Profit factor', `You made ${pf.toFixed(2)}x as much as you lost.`))
      } else if (pf >= T.profitFactor.breakeven) {
        add(verdict('profitFactor', 'neutral', 'Profit factor', `Profitable, but making only ${pf.toFixed(2)}x what you lost leaves a thin margin.`))
      } else {
        add(verdict('profitFactor', 'focus', 'Profit factor', `You lost more than you made: ${pf.toFixed(2)}x is below breakeven.`,
          'Cut losers at your planned stop. Shrinking average losses is the fastest way to lift profit factor.'))
      }
    }
  }

  // Win rate, read together with payoff ratio
  if (winRate >= T.winRate.elite) {
    add(verdict('winRate', 'elite', 'Win rate', `You won ${pct(winRate)} of your trades.`))
  } else if (winRate >= T.winRate.strong) {
    add(verdict('winRate', 'strong', 'Win rate', `You won ${pct(winRate)} of your trades.`))
  } else if (winRate < T.winRate.low) {
    if (payoff !== null && payoff >= T.payoffRatio.elite) {
      add(verdict('winRate', 'neutral', 'Win rate', `A ${pct(winRate)} hit rate works because your winners are ${payoff.toFixed(1)}x your losers.`))
    } else {
      add(verdict('winRate', 'focus', 'Win rate', `You won ${pct(winRate)} of trades without big enough winners to make up for it.`,
        'Be pickier on entries: trade only your best setups until the hit rate or the size of your winners improves.'))
    }
  } else {
    add(verdict('winRate', 'neutral', 'Win rate', `You won ${pct(winRate)} of your trades.`))
  }

  // Payoff ratio (average win / average loss)
  if (payoff !== null && payoff > 0) {
    if (payoff >= T.payoffRatio.elite) {
      add(verdict('payoffRatio', 'elite', 'Win size', `Your average win was ${payoff.toFixed(1)}x your average loss.`))
    } else if (payoff >= T.payoffRatio.strong) {
      add(verdict('payoffRatio', 'strong', 'Win size', `Your average win was ${payoff.toFixed(1)}x your average loss.`))
    } else if (payoff < T.payoffRatio.weak) {
      if (winRate >= T.winRate.strong) {
        add(verdict('payoffRatio', 'neutral', 'Win size', 'Your losses run bigger than your wins, but a high win rate covers it.'))
      } else {
        add(verdict('payoffRatio', 'focus', 'Win size', `Your average loss (${moneyAbs(avgLoss)}) was bigger than your average win (${moneyAbs(avgWin)}).`,
          'Let winners reach their target and keep losers to your planned stop.'))
      }
    } else {
      add(verdict('payoffRatio', 'neutral', 'Win size', `Your average win was ${payoff.toFixed(2)}x your average loss.`))
    }
  }

  // Drawdown relative to the year's net profit
  const maxDD = num(data.maxDrawdown) ?? 0
  if (totalPnL > 0) {
    if (maxDD <= 0) {
      add(verdict('drawdown', 'elite', 'Drawdown', 'Your equity never fell from a peak.'))
    } else {
      const recovery = totalPnL / maxDD
      if (recovery >= T.recoveryFactor.elite) {
        add(verdict('drawdown', 'elite', 'Drawdown', `Your net profit was ${recovery.toFixed(1)}x your deepest drawdown.`))
      } else if (recovery >= T.recoveryFactor.strong) {
        add(verdict('drawdown', 'strong', 'Drawdown', `Your net profit was ${recovery.toFixed(1)}x your deepest drawdown.`))
      } else if (recovery < T.recoveryFactor.weak) {
        add(verdict('drawdown', 'focus', 'Drawdown', `Your deepest drawdown (${moneyAbs(maxDD)}) equalled ${pct((maxDD / totalPnL) * 100)} of your net profit.`,
          'Set a daily and weekly max-loss limit, and stop trading for the day when you hit it.'))
      } else {
        add(verdict('drawdown', 'neutral', 'Drawdown', `Your net profit was ${recovery.toFixed(1)}x your deepest drawdown.`))
      }
    }
  }

  // Fees
  const costs = num(data.totalCosts) ?? 0
  if (costs > 0 && grossProfit > 0 && costs / grossProfit >= T.costShare.high) {
    add(verdict('costs', 'focus', 'Fees', `Commissions and fees took ${pct((costs / grossProfit) * 100)} of your gross profit.`,
      'Trade less often, or compare broker pricing. Fees add up quickly on small, frequent trades.'))
  }

  // Profit concentrated in one trade
  const best = num(data.bestTrade?.pnl)
  if (best !== null && best > 0 && totalPnL > 0 && totalTrades >= 10) {
    if (best >= totalPnL) {
      add(verdict('concentration', 'focus', 'One big winner', `Your best trade (${money(best)}) was bigger than your whole year's net profit. Without it you would be down.`,
        'Look for an edge you can repeat. Review what made that trade work and whether you can find it again.'))
    }
  }

  // One loss doing outsized damage
  const worst = num(data.worstTrade?.pnl)
  if (worst !== null && worst < 0 && avgLoss < 0) {
    const multiple = Math.abs(worst) / Math.abs(avgLoss)
    if (multiple >= T.outsizedLossMultiple) {
      add(verdict('outsizedLoss', 'focus', 'Biggest loss', `Your worst trade (${moneyAbs(worst)}) was ${multiple.toFixed(1)}x your average loss.`,
        'Put a hard stop on every trade and size so that one loss stays near your average.'))
    }
  }

  // Long vs short
  const sides = data.breakdown?.sides || {}
  const sideEntries = ['long', 'short']
    .map(name => ({ name, ...(sides[name] || {}) }))
    .filter(s => (s.trades || 0) >= T.minSideTrades)
  const losingSide = sideEntries.find(s => s.totalPnL < 0)
  const winningSide = sideEntries.find(s => s.totalPnL > 0 && s.winRate >= T.winRate.strong)
  if (losingSide && sideEntries.some(s => s.totalPnL > 0)) {
    const label = losingSide.name === 'long' ? 'Long trades' : 'Short trades'
    add(verdict('sides', 'focus', label,
      `${label} won ${pct(losingSide.winRate)} of the time but lost ${moneyAbs(losingSide.totalPnL)} overall.`,
      `Your ${losingSide.name} losers run bigger than your ${losingSide.name} winners. Tighten stops on that side or trade it smaller.`))
  } else if (winningSide) {
    add(verdict('sides', 'strong', `${capitalize(winningSide.name)} trades`, `Your ${winningSide.name} trades won ${pct(winningSide.winRate)} for ${money(winningSide.totalPnL)}.`))
  }

  // Instrument types that lost money
  const instruments = (data.breakdown?.instruments || []).filter(i => (i.trades || 0) >= T.minInstrumentTrades)
  const losingInstrument = instruments.filter(i => i.totalPnL < 0).sort((a, b) => a.totalPnL - b.totalPnL)[0]
  if (losingInstrument && instruments.some(i => i.totalPnL > 0)) {
    add(verdict('instruments', 'focus', `${capitalize(losingInstrument.type)} trades`,
      `${capitalize(losingInstrument.type)} trades lost ${moneyAbs(losingInstrument.totalPnL)} across ${losingInstrument.trades} trades.`,
      `Consider pausing ${losingInstrument.type} trades or sizing them down until you have a clear edge there.`))
  }

  // R-multiples
  const r = data.rMetrics
  if (r && (r.tradesWithR || 0) > 0 && r.avgR !== null && r.avgR !== undefined) {
    const avgR = Number(r.avgR)
    const totalR = Number(r.totalR)
    if (totalPnL > 0 && totalR < 0) {
      add(verdict('rMultiple', 'focus', 'R tracking', `Your P&L is positive but your R total is ${totalR.toFixed(1)}R, so the two disagree.`,
        'Check the stop-loss prices on your trades. R depends on them, and missing or wrong stops distort it.'))
    } else if (avgR >= T.avgR.elite) {
      add(verdict('rMultiple', 'elite', 'R-multiple', `You averaged +${avgR.toFixed(2)}R per trade.`))
    } else if (avgR >= T.avgR.strong) {
      add(verdict('rMultiple', 'strong', 'R-multiple', `You averaged +${avgR.toFixed(2)}R per trade.`))
    } else if (avgR < 0) {
      add(verdict('rMultiple', 'focus', 'R-multiple', `You averaged ${avgR.toFixed(2)}R per trade.`,
        'Aim to risk 1R and let winners run to at least 1.5R before taking profit.'))
    }
  }

  // Streaks
  const winStreak = data.streaks?.longestWinStreak || 0
  const lossStreak = data.streaks?.longestLossStreak || 0
  if (winStreak >= T.winStreak.elite) {
    add(verdict('winStreak', 'elite', 'Win streak', `${winStreak} wins in a row.`))
  } else if (winStreak >= T.winStreak.strong) {
    add(verdict('winStreak', 'strong', 'Win streak', `${winStreak} wins in a row.`))
  }
  if (lossStreak >= T.lossStreak.long) {
    add(verdict('lossStreak', 'focus', 'Loss streak', `Your longest losing run was ${lossStreak} trades.`,
      'Set a rule to stop for the day after three losses in a row.'))
  }

  // Month-to-month consistency
  const months = (data.monthlyBreakdown || []).filter(m => (m.trades || 0) > 0)
  if (months.length >= T.minMonthsForConsistency) {
    const green = months.filter(m => m.pnl > 0).length
    const share = green / months.length
    const note = `${green} of ${months.length} active months were green.`
    if (share >= T.greenMonthShare.elite) add(verdict('consistency', 'elite', 'Consistency', note))
    else if (share >= T.greenMonthShare.strong) add(verdict('consistency', 'strong', 'Consistency', note))
    else if (share < T.greenMonthShare.weak) {
      add(verdict('consistency', 'focus', 'Consistency', note,
        'Shrink your size after a red week. Protecting the downside months smooths the whole year.'))
    } else add(verdict('consistency', 'neutral', 'Consistency', note))
  }

  // Discipline
  const d = data.discipline || {}
  const stopUsage = num(d.stopLossUsagePercent ?? data.stopLossUsagePercent)
  if (stopUsage !== null) {
    if (stopUsage >= T.stopLossUsage.elite) add(verdict('stopLoss', 'elite', 'Stop losses', `${pct(stopUsage)} of your trades had a defined stop.`))
    else if (stopUsage >= T.stopLossUsage.strong) add(verdict('stopLoss', 'strong', 'Stop losses', `${pct(stopUsage)} of your trades had a defined stop.`))
    else if (stopUsage < T.stopLossUsage.weak) {
      add(verdict('stopLoss', 'focus', 'Stop losses', `Only ${pct(stopUsage)} of your trades had a defined stop.`,
        'Enter a stop on every trade before you take it. It caps the damage and makes your R stats meaningful.'))
    }
  }

  if ((d.planTrackedCount || 0) >= T.planFollowed.minSessions && d.planFollowedRate !== null && d.planFollowedRate !== undefined) {
    const rate = Number(d.planFollowedRate)
    if (rate >= T.planFollowed.strong) add(verdict('planFollowed', 'strong', 'Plan followed', `You stuck to your plan in ${pct(rate)} of reviewed sessions.`))
    else if (rate < T.planFollowed.weak) {
      add(verdict('planFollowed', 'focus', 'Plan followed', `You followed your plan in ${pct(rate)} of reviewed sessions.`,
        'Write your plan before the open and note in your journal each time you break it.'))
    }
  }

  const tradingDays = num(data.tradingDays) || 0
  if (tradingDays >= T.journalShare.minTradingDays) {
    const journaled = d.daysJournaled || 0
    const share = journaled / tradingDays
    if (share >= T.journalShare.strong) {
      add(verdict('journaling', 'strong', 'Journaling', `You journaled on ${journaled} of ${tradingDays} trading days.`))
    } else if (share < T.journalShare.weak) {
      add(verdict('journaling', 'focus', 'Journaling', `You journaled on ${journaled} of ${tradingDays} trading days.`,
        'Write two lines after each session: what you did well and what you would change.'))
    }
  }

  const grades = d.qualityGrades || {}
  if ((grades.gradedTrades || 0) >= T.topGradeRate.minGraded && grades.topGradeRate !== null && grades.topGradeRate !== undefined) {
    const rate = Number(grades.topGradeRate)
    if (rate >= T.topGradeRate.strong) {
      add(verdict('qualityGrades', 'strong', 'Setup quality', `${pct(rate)} of your graded trades were A or B setups.`))
    } else if (rate < T.topGradeRate.weak) {
      add(verdict('qualityGrades', 'focus', 'Setup quality', `Only ${pct(rate)} of your graded trades were A or B setups.`,
        'Skip C and D setups. Fewer, better trades usually beat more trades.'))
    }
  }

  // Year over year
  const c = data.comparison
  if (c?.hasPreviousYear) {
    const prevYear = data.year - 1
    const growth = num(c.pnlGrowthPercent)
    if (c.currentYearPnL > c.previousYearPnL && c.currentYearPnL > 0) {
      add(verdict('yoyPnL', 'strong', `vs. ${prevYear}`, `Your P&L improved by ${money(c.currentYearPnL - c.previousYearPnL)} on ${prevYear}.`))
    } else if (growth !== null && growth <= T.yoyPnLDrop && c.previousYearPnL > 0) {
      add(verdict('yoyPnL', 'focus', `vs. ${prevYear}`, `Your P&L was ${pct(Math.abs(growth))} lower than in ${prevYear}.`,
        `Compare your ${prevYear} setups with this year's to see what changed.`))
    }
    const wrChange = num(c.winRateChange)
    if (wrChange !== null) {
      if (wrChange >= T.yoyWinRatePts) {
        add(verdict('yoyWinRate', 'strong', 'Win rate trend', `Your win rate rose ${wrChange.toFixed(1)} points on ${prevYear}.`))
      } else if (wrChange <= -T.yoyWinRatePts) {
        add(verdict('yoyWinRate', 'focus', 'Win rate trend', `Your win rate fell ${Math.abs(wrChange).toFixed(1)} points from ${prevYear}.`,
          `Look at the setups you traded in ${prevYear} and drop any new ones that are not working.`))
      }
    }
  }

  // Small samples: keep strengths, soften weaknesses
  const graded = list.map(v => (smallSample && v.level === 'focus') ? { ...v, level: 'neutral', tip: null, softened: true } : v)

  const byKey = Object.fromEntries(graded.map(v => [v.key, v]))
  const byImportance = (a, b) => (LEVEL_RANK[a.level] - LEVEL_RANK[b.level]) || (a.priority - b.priority)
  const strengths = graded.filter(v => v.level === 'elite' || v.level === 'strong').sort(byImportance)
  const focusAreas = graded.filter(v => v.level === 'focus').sort((a, b) => a.priority - b.priority)

  return { byKey, strengths, focusAreas, smallSample }
}

/** True when a verdict deserves a badge (anything except neutral). */
export function isGraded(v) {
  return !!v && v.level !== 'neutral'
}
