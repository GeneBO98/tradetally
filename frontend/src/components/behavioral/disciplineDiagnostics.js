const instruments = { stock: 'Stock', option: 'Options', future: 'Futures', forex: 'Forex', crypto: 'Crypto', cfd: 'CFDs', mixed: 'Mixed' }
const styles = { scalper: 'Scalper', intraday: 'Intraday', day_swing: 'Day Swing', multi_day_swing: 'Multi-day Swing' }

function duration(minutes) {
  if (minutes == null) return '—'
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  return minutes < 1440 ? `${Math.round(minutes / 6) / 10}h` : `${Math.round(minutes / 144) / 10}d`
}

export function profileLabel(profile) {
  const instrument = instruments[profile.primary_instrument] || 'Mixed'
  const seller = profile.primary_instrument === 'option' && profile.is_option_seller ? ' (Seller)' : ''
  const style = styles[profile.hold_style]
  const median = profile.median_hold_minutes == null ? '' : ` (${duration(profile.median_hold_minutes)} med)`
  return `${instrument}${seller}${style ? ' · ' + style : ''}${median}`
}

// Every interpretive sentence follows the evidence grade the backend gives it
// (see insightEvidence.js). No grade: no sentence. Weak: the numbers plus a
// caution. Strong: the numbers stated plainly. Sentences describe what the
// trades show; they do not guess at the reason.
export const CAUTION = 'The evidence for this is limited, so it could be chance.'
export function worded(strength, plain) {
  if (strength === 'strong') return plain
  return strength === 'weak' ? `${plain} ${CAUTION}` : ''
}
const count = (n, noun) => `${n} ${n === 1 ? noun : noun.replace(/y$/, 'ie') + 's'}`

function labeledRows(stats, labels) {
  return Object.entries(labels).filter(([key]) => stats?.[key]).map(([key, label]) => ({ label, ...stats[key] }))
}

function sessionCard(session, fatigue, signed) {
  const groups = []
  const notes = []
  const best = session?.best_window
  const worst = session?.worst_window
  const cliff = fatigue?.cliff_bucket
  if (session) {
    groups.push({
      title: 'Time of day', label: 'Entry window',
      rows: session.windows.map(row => ({
        ...row, highlight: row.key === best?.key ? 'Best' : row.key === worst?.key ? 'Worst' : null
      }))
    })
    if (session.has_tied_entries) notes.push('Some entries share a timestamp. If your import only recorded dates, the time bands and trade order may be unreliable.')
    if (worst) notes.push(worded(worst.evidence, `${worst.label} was your weakest window: ${signed(worst.total_pnl)} across ${count(worst.trades, 'trade')}, below the rest of your day.`))
    else if (best) notes.push(worded(best.evidence, `${best.label} was your strongest window: ${signed(best.total_pnl)} across ${count(best.trades, 'trade')}, above the rest of your day.`))
  }
  if (fatigue) {
    groups.push({
      title: 'Trade-number fatigue', label: 'Entry order',
      rows: fatigue.buckets.map(row => ({ ...row, highlight: row.key === cliff?.key ? 'Cliff' : null }))
    })
    if (cliff) notes.push(worded(cliff.evidence, `${cliff.label} averaged ${signed(cliff.avg_pnl)} each across ${count(cliff.trades, 'trade')}, below your earlier trades of the day.`))
  }
  return {
    title: 'Session edge and trade fatigue', groups,
    subtitle: session?.timezone ? `Times shown in ${session.timezone}` : null,
    note: notes.filter(Boolean).join(' ') || 'No time window or later trade group stands apart from the rest by more than chance.'
  }
}

function behaviorCard(wins, sizing, money, signed) {
  const groups = []
  if (wins) {
    const big = wins.after_big_win, normal = wins.after_normal_win
    const notes = []
    if (big?.trades && wins.big_win_threshold != null) {
      const after = `after wins of ${money(wins.big_win_threshold)} or more`
      const found = worded(wins.big_win_evidence, `Entries ${after} averaged ${signed(big.avg_pnl)} across ${count(big.trades, 'trade')}, against ${signed(normal?.avg_pnl ?? 0)} after a normal win.`)
      notes.push(found || `${count(big.trades, 'entry')} ${after}: no clear difference from entries after a normal win.`)
      if (found && big.total_pnl < 0 && big.avg_pnl < (normal?.avg_pnl ?? 0)) {
        notes.push('Stop After a Big Win at 2× shows how ending the session there would have changed your result.')
      }
    } else {
      notes.push('No entries followed a big win in this period.')
    }
    notes.push(worded(wins.start_evidence, `Later entries averaged ${signed(wins.after_green_start?.avg_pnl ?? 0)} after a green start and ${signed(wins.after_red_start?.avg_pnl ?? 0)} after a red start.`))
    groups.push({
      title: 'Big-win giveback and first-trade start', label: 'When you entered', note: notes.filter(Boolean).join(' '),
      rows: labeledRows(wins, {
        after_normal_win: 'After a normal win', after_big_win: 'After a big win (≥2×)',
        after_green_start: 'Rest of day after green start', after_red_start: 'Rest of day after red start'
      })
    })
  }
  if (sizing) {
    const up = sizing.sized_up
    let note = 'No comparable entries increased in size by 1.5× or more after a loss.'
    if (up?.trades) {
      // Graded on return per dollar of position, since a larger position moves P&L by itself.
      const entries = `${count(up.trades, 'entry')} sized up 1.5× or more after a loss`
      const same = sizing.same_size
      const lower = sizing.sized_up_vs_same === 'lower'
      note = worded(sizing.sized_up_evidence, `${entries} averaged ${signed(up.avg_pnl)} each, against ${signed(same?.avg_pnl ?? 0)} for ${count(same?.trades ?? 0, 'same-size entry')}: a ${lower ? 'lower' : 'higher'} return on position size.`) ||
        `${entries}: no clear difference in return on position size from same-size entries.`
      if (sizing.sized_up_evidence === 'strong' && lower) note += ' Check those entries against your sizing plan.'
    }
    groups.push({
      title: 'Position sizing after a loss', label: 'Entry value', note,
      rows: labeledRows(sizing, { sized_up: 'Sized up ≥1.5×', same_size: 'Same size', sized_down: 'Sized down ≤0.67×' })
    })
  }
  return { title: 'Wins and position sizing', groups }
}

function holdCard(hold, profile) {
  const capture = hold.median_mfe_capture_pct
  const runners = hold.post_exit_winners > 0 ? hold.ran_2x_after_exit_pct : null
  const metrics = [
    { label: 'Median winner hold', value: duration(hold.median_win_minutes) },
    { label: 'Median loser hold', value: duration(hold.median_loss_minutes) }
  ]
  if (hold.loss_to_win_ratio != null) metrics.push({ label: 'Loss-to-win hold ratio', value: `${hold.loss_to_win_ratio}×` })
  if (capture != null) metrics.push({
    label: 'Median share of peak profit kept', value: `${capture}%`, detail: `Share of peak open profit across ${hold.mfe_capture_winners} winners`
  })
  if (runners != null) metrics.push({
    label: 'Ran another +100% after exit', value: `${runners}%`,
    detail: `${hold.ran_2x_after_exit_count} of ${hold.post_exit_winners} winners exceeded their in-trade peak by at least the amount you earned`
  })
  const notes = []
  if (profile?.primary_instrument === 'option' && hold.is_option_seller) {
    notes.push('For an option seller, credit selling and rolling can extend losing holds. Review each roll against your original risk limit and the combined result across legs.')
  } else {
    if (hold.loss_to_win_ratio > 1) {
      notes.push(worded(hold.hold_evidence, `Your median losing hold was ${hold.loss_to_win_ratio}× your median winning hold.`))
    }
    if (capture != null && capture < 50) {
      notes.push(worded(hold.capture_evidence, `Most of your ${hold.mfe_capture_winners} measured winners gave back over half of their peak open profit before the exit.`))
    }
    if (runners != null) {
      notes.push(worded(hold.runner_evidence, `${runners}% of ${count(hold.post_exit_winners, 'winner')} kept running well past your exit. The exits table above tests scaling out and trailing stops.`))
    }
  }
  return {
    title: 'Holding time and exits', metrics,
    note: notes.filter(Boolean).join(' ') || 'Compare holds within the same setup to see whether your exit timing matches your plan.'
  }
}

function optionsCard(options, signed) {
  const dte = options.by_dte || []
  const graded = row => row.evidence === 'weak' || row.evidence === 'strong'
  const weakest = dte.filter(row => graded(row) && row.vs_rest === 'lower' && row.total_pnl < 0).sort((a, b) => a.total_pnl - b.total_pnl)[0]
  const overnight = options.by_hold?.overnight
  let note = 'Compare long and short options with similar days to expiration (DTE). Check rolled trades together before judging a single leg.'
  if (weakest) {
    note = worded(weakest.evidence, `Your ${weakest.label} contracts totaled ${signed(weakest.total_pnl)} across ${count(weakest.trades, 'trade')}, below your other options trades.`) +
      ' Separate premium purchases from credit sales when reviewing these trades.'
  } else if (overnight && overnight.total_pnl < 0 && graded({ evidence: options.overnight_evidence })) {
    note = worded(options.overnight_evidence, `Overnight options totaled ${signed(overnight.total_pnl)} across ${count(overnight.trades, 'trade')}, below your intraday options.`) +
      ' Check whether those holds were planned and how close the contracts were to expiration.'
  }
  return {
    title: 'Options breakdown: direction, DTE and overnight', note,
    groups: [
      { title: 'Direction', label: 'Position', rows: labeledRows(options.by_direction, { long: 'Long Options', short: 'Short Options' }) },
      { title: 'Days to expiration', label: 'DTE at entry', rows: dte },
      { title: 'Intraday vs. overnight', label: 'Hold', rows: labeledRows(options.by_hold, { intraday: 'Intraday', overnight: 'Overnight' }) }
    ]
  }
}

export function diagnosticCards(diagnostics, money, signed, profile) {
  const { session_windows: session, trade_fatigue: fatigue, big_win_giveback: wins,
    post_loss_sizing: sizing, hold_asymmetry: hold, options_breakdown: options } = diagnostics
  const cards = []
  if (session || fatigue) cards.push(sessionCard(session, fatigue, signed))
  if (wins || sizing) cards.push(behaviorCard(wins, sizing, money, signed))
  if (hold?.available || hold?.mfe_capture_winners >= 3 || hold?.post_exit_winners >= 5) cards.push(holdCard(hold, profile))
  if (options?.available) cards.push(optionsCard(options, signed))
  for (const card of cards) {
    if (card.groups) card.groups = card.groups.filter(group => group.rows.some(row => row.trades > 0))
    if (card.metrics) card.metrics = card.metrics.filter(metric => metric.value !== '—')
  }
  return cards.filter(card => card.groups?.length || card.metrics?.length)
}
