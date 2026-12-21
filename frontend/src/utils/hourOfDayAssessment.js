// Turns the /analytics/hours/assessment response into the Avoid and Focus views.
// The statistics themselves (20% trimmed mean, bootstrap, Benjamini-Hochberg,
// split-half stability) are computed on the backend; this file only groups the
// verdicts and writes the plain-English reasons. Pure functions.

const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))

/** Pick the P&L or R block of each row and flatten it. Rows without that block are dropped. */
export function normalizeAssessment(data, { rValueMode = false } = {}) {
  const B = num(data?.meta?.B) ?? 5000
  const minSample = num(data?.meta?.minSample) ?? 10
  const hours = []
  for (const row of Array.isArray(data?.hours) ? data.hours : []) {
    const block = rValueMode ? row?.r : row?.money
    const a = block?.dollars || block?.values
    const hour = parseInt(row?.hour)
    if (!block || !a || !Number.isInteger(hour)) continue
    const ci = Array.isArray(a.ci90) && a.ci90.length === 2 ? [num(a.ci90[0]), num(a.ci90[1])] : null
    hours.push({
      hour,
      n: num(block.n) ?? 0,
      winners: num(block.winners) ?? 0,
      losers: num(block.losers) ?? 0,
      total: num(a.total) ?? 0,
      mean: num(a.mean),
      trimmedMean: num(a.trimmedMean),
      median: num(a.median),
      best: num(a.best),
      worst: num(a.worst),
      ci90: ci && ci[0] != null && ci[1] != null ? ci : null,
      firstHalfTotal: num(a.firstHalfTotal),
      secondHalfTotal: num(a.secondHalfTotal),
      pLossTrimmed: num(block.pLossTrimmed),
      pLossMean: num(block.pLossMean),
      pWinTrimmed: num(block.pWinTrimmed),
      pWinMean: num(block.pWinMean),
      p: num(block.p),
      pPos: num(block.pPos),
      significant: Boolean(block.significant),
      significantPos: Boolean(block.significantPos),
      stable: Boolean(block.stable),
      stablePos: Boolean(block.stablePos),
      verdict: block.verdict || 'notEnoughData',
      focusVerdict: block.focusVerdict || 'notEnoughData'
    })
  }
  return { hours, B, minSample }
}

function makeFormatters(format, rValueMode) {
  const signed = v => { const f = String(format(v)); return v > 0 && !f.startsWith('+') ? `+${f}` : f }
  const mag = v => String(format(Math.abs(v))).replace(/^\+/, '')
  const pct = p => `${Math.round(p * 100)}%`
  return { signed, mag, pct, unit: rValueMode ? 'R' : 'P&L' }
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`

function ciLine(h, signed) {
  return h.ci90 ? `Average result likely between ${signed(h.ci90[0])} and ${signed(h.ci90[1])} per trade` : null
}

function lossReasons(h, ctx) {
  const { signed, mag, pct, B, isBiggest } = ctx
  const reasons = [
    `Lost ${mag(h.total)} in total${isBiggest ? ' — your biggest-losing hour' : ''}`,
    `${h.losers} of ${plural(h.n, 'trade')} lost${h.median != null ? ` · typical trade ${signed(h.median)}` : ''}`
  ]
  if (h.pLossTrimmed != null) {
    reasons.push(`In ${pct(h.pLossTrimmed)} of ${B.toLocaleString('en-US')} reshuffles of these trades, the typical trade still lost money`)
  }
  const ci = ciLine(h, signed)
  if (ci) reasons.push(ci)
  if (h.stable) reasons.push('Lost money in both the first and second half of the period')
  else if (h.firstHalfTotal != null && h.secondHalfTotal != null) {
    reasons.push(h.firstHalfTotal < 0
      ? 'Only lost in the first half — may have been a rough patch'
      : 'Only lost in the second half — a more recent problem')
  }
  if (h.verdict === 'caution' && !h.significant) reasons.push('Likely a loser, but not strong enough yet to rule out bad luck')
  if (h.verdict === 'unclear') reasons.push('Could easily be bad luck — not enough evidence yet')
  return reasons
}

function winReasons(h, ctx) {
  const { signed, mag, pct, B, isBiggest } = ctx
  const reasons = [
    `Made ${mag(h.total)} in total${isBiggest ? ' — your best hour' : ''}`,
    `${h.winners} of ${plural(h.n, 'trade')} won${h.median != null ? ` · typical trade ${signed(h.median)}` : ''}`
  ]
  if (h.pWinTrimmed != null) {
    reasons.push(`In ${pct(h.pWinTrimmed)} of ${B.toLocaleString('en-US')} reshuffles, the typical trade still made money`)
  }
  const ci = ciLine(h, signed)
  if (ci) reasons.push(ci)
  if (h.stablePos) reasons.push('Made money in both the first and second half of the period')
  else if (h.firstHalfTotal != null && h.secondHalfTotal != null) {
    reasons.push(h.firstHalfTotal > 0
      ? 'Only made money in the first half'
      : 'Only made money in the second half')
  }
  if (h.trimmedMean != null && h.trimmedMean < 0) {
    reasons.push('Profit comes from a few big winners; the typical trade here lost money')
  }
  if (h.focusVerdict === 'unclear') reasons.push('Made money, but it could be a few lucky trades')
  if (h.focusVerdict === 'promising' && !h.significantPos) reasons.push('Looks good, but not strong enough yet to rule out luck')
  return reasons
}

const byTotalAsc = (a, b) => a.total - b.total || a.hour - b.hour
const byTotalDesc = (a, b) => b.total - a.total || a.hour - b.hour

function baseOf(data, opts) {
  const { hours, B, minSample } = normalizeAssessment(data, opts)
  const fmts = makeFormatters(opts.format || (v => v.toFixed(2)), opts.rValueMode)
  const overallTotal = hours.reduce((s, h) => s + h.total, 0)
  return { hours, B, minSample, fmts, overallTotal }
}

/** Hours to avoid: avoid > caution > unclear, most money lost first. */
export function assessAvoid(data, opts = {}) {
  const { hours, B, minSample, fmts, overallTotal } = baseOf(data, opts)
  const judged = hours.filter(h => h.verdict !== 'notEnoughData')
  const minTotal = judged.length ? Math.min(...judged.map(h => h.total)) : 0
  const biggest = minTotal < 0 && judged.filter(h => h.total === minTotal).length === 1 ? judged.find(h => h.total === minTotal).hour : null
  const withReasons = hours.map(h => ({
    ...h,
    reasons: h.verdict === 'notEnoughData' || h.verdict === 'ok'
      ? []
      : lossReasons(h, { ...fmts, B, isBiggest: h.hour === biggest })
  }))
  const of = v => withReasons.filter(h => h.verdict === v).sort(byTotalAsc)
  const avoid = of('avoid')
  const caution = of('caution')
  const unclear = of('unclear')
  const avoidTotal = avoid.reduce((s, h) => s + h.total, 0)
  const notEnoughData = withReasons.filter(h => h.verdict === 'notEnoughData').sort((a, b) => a.hour - b.hour)
  return {
    hours: [...withReasons].sort(byTotalAsc),
    avoid, caution, unclear, notEnoughData,
    summary: { avoidCount: avoid.length, avoidTotal, netTotal: overallTotal, netWithoutAvoid: overallTotal - avoidTotal },
    B, minSample, unit: fmts.unit
  }
}

/** Hours to focus on: focus > promising > unclear, most money made first. */
export function assessFocus(data, opts = {}) {
  const { hours, B, minSample, fmts, overallTotal } = baseOf(data, opts)
  const candidates = hours.filter(h => h.focusVerdict !== 'notEnoughData')
  const maxTotal = candidates.length ? Math.max(...candidates.map(h => h.total)) : 0
  const best = maxTotal > 0 && candidates.filter(h => h.total === maxTotal).length === 1 ? candidates.find(h => h.total === maxTotal).hour : null
  const withReasons = hours.map(h => ({
    ...h,
    reasons: ['focus', 'promising', 'unclear'].includes(h.focusVerdict)
      ? winReasons(h, { ...fmts, B, isBiggest: h.hour === best })
      : []
  }))
  const of = v => withReasons.filter(h => h.focusVerdict === v).sort(byTotalDesc)
  const focus = of('focus')
  const promising = of('promising')
  const unclear = of('unclear')
  const focusTotal = focus.reduce((s, h) => s + h.total, 0)
  const notEnoughData = withReasons.filter(h => h.focusVerdict === 'notEnoughData').sort((a, b) => a.hour - b.hour)
  return {
    hours: [...withReasons].sort(byTotalDesc),
    focus, promising, unclear, notEnoughData,
    summary: { focusCount: focus.length, focusTotal, netTotal: overallTotal },
    B, minSample, unit: fmts.unit
  }
}
