const instruments = { stock: 'Stock', option: 'Options', future: 'Futures', forex: 'Forex', crypto: 'Crypto', mixed: 'Mixed' }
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
    if (worst) notes.push(`${worst.label} was your weakest window at ${signed(worst.total_pnl)} across ${worst.trades} trades.`)
    else if (best) notes.push(`${best.label} was your strongest window at ${signed(best.total_pnl)}.`)
  }
  if (fatigue) {
    groups.push({
      title: 'Trade-number fatigue', label: 'Entry order',
      rows: fatigue.buckets.map(row => ({ ...row, highlight: row.key === cliff?.key ? 'Cliff' : null }))
    })
    if (cliff) notes.push(`${cliff.label} averaged ${signed(cliff.avg_pnl)} each. Review those entries for changes in setup quality.`)
  }
  return {
    title: 'Session edge and trade fatigue', groups,
    subtitle: session?.timezone ? `Times shown in ${session.timezone}` : null,
    note: notes.join(' ') || 'No losing window or later trade group stands out with at least three trades.'
  }
}

function behaviorCard(wins, sizing, money, signed) {
  const groups = []
  if (wins) {
    const big = wins.after_big_win
    const notes = []
    if (big?.trades && wins.big_win_threshold != null) {
      notes.push(`Entries after wins of ${money(wins.big_win_threshold)} or more averaged ${signed(big.avg_pnl)}.`)
      if (big.total_pnl < 0) notes.push('Try Stop After a Big Win at 2× to see how ending the session there would have changed your result.')
    } else {
      notes.push('No entries followed a big win in this period.')
    }
    if (wins.after_green_start?.trades && wins.after_red_start?.trades) {
      notes.push(`Later entries averaged ${signed(wins.after_green_start.avg_pnl)} after a green start and ${signed(wins.after_red_start.avg_pnl)} after a red start.`)
    }
    groups.push({
      title: 'Big-win giveback and first-trade start', label: 'When you entered', note: notes.join(' '),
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
      note = up.total_pnl < 0
        ? `Sized-up entries after losses lost ${money(-up.total_pnl)} in total. Check whether you increased size to recover a loss.`
        : `Larger entries after losses averaged ${signed(up.avg_pnl)} each. Check whether they followed your sizing plan.`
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
    if (hold.loss_to_win_ratio > 1.25) {
      notes.push(`You held losers ${hold.loss_to_win_ratio}× as long as winners. Check where you stayed past your planned exit.`)
    }
    if (capture != null && capture < 50) {
      notes.push('On a typical measured winner, you gave back over half of your open profit before exiting.')
    }
    if (hold.post_exit_winners >= 5 && runners >= 60) {
      notes.push('Winners frequently kept running well past your exit. Consider scaling out or using a trailing stop.')
    }
  }
  return {
    title: 'Holding time and exits', metrics,
    note: notes.join(' ') || 'Compare holds within the same setup to see whether your exit timing matches your plan.'
  }
}

function optionsCard(options, signed) {
  const dte = options.by_dte || []
  const weakest = dte.filter(row => row.trades >= 3 && row.total_pnl < 0).sort((a, b) => a.total_pnl - b.total_pnl)[0]
  const overnight = options.by_hold?.overnight
  let note = 'Compare long and short options with similar days to expiration (DTE). Check rolled trades together before judging a single leg.'
  if (weakest) note = `Your ${weakest.label} contracts totaled ${signed(weakest.total_pnl)}. Separate premium purchases from credit sales when reviewing these trades.`
  else if (overnight?.trades >= 3 && overnight.total_pnl < 0) {
    note = `Overnight options totaled ${signed(overnight.total_pnl)}. Check whether those holds were planned and how close the contracts were to expiration.`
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
