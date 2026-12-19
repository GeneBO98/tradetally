// The patterns in a What-If simulator result that passed the evidence check
// (see insightEvidence.js), as plain statements of what the trades show.
// These are the only facts the AI summary is given, so an ungraded comparison
// can never reach the model. The conditions mirror the notes the simulator
// page writes for itself in disciplineDiagnostics.js.

// Where each pattern can be taken next. Most point at the rule or table on
// the simulator page that replays the trader's own history, so a tip sends
// them to a test instead of general advice. The rest name the comparison that
// would explain the pattern. The AI summary bases its tips on these.
const NEXT_STEPS = {
  after_losses: 'Daily Loss Lockout, a rule on this page, replays the history with trading stopped for the day after a set number of losses.',
  same_ticker_reentry: 'Skip Same Ticker After Loss, a rule on this page, replays the history without those re-entries.',
  time_of_day: 'Entry Cutoff, a rule on this page, replays the history without entries after a chosen time of day. Skip Worst Hour drops the weakest entry hour, but that hour is picked with hindsight from the same trades.',
  later_trades: 'Max Trades Per Day, a rule on this page, replays the history with a cap on the number of trades in a day.',
  after_big_win: 'Stop After a Big Win, a rule on this page, replays the history with trading stopped for the day after a large win.',
  first_trade_result: 'No rule on this page tests this. The useful comparison is whether the later trades on those days were setups from the trading plan.',
  sizing_after_loss: 'No rule on this page tests position size. The useful comparison is each sized-up entry against the size the trading plan called for.',
  holding_losers: 'Max Loss Per Trade, a rule on this page, caps each loss, and the Compare stop sizes section shows several cap sizes side by side.',
  profit_given_back: 'Profit-taking exits, a table on this page, tests a fixed target, a breakeven stop, a partial scale-out and a trailing profit floor against the recorded exits.',
  exits_before_the_move: 'Profit-taking exits, a table on this page, tests a partial scale-out and a trailing profit floor against the recorded exits.',
  options_expiry: 'No rule on this page tests expiration. Bought premium and sold credit behave differently close to expiration, so the two are worth reviewing separately.',
  options_overnight: 'No rule on this page tests overnight holds. The useful comparison is whether those holds were planned and how close the contracts were to expiration.',
  notes_on_winners_and_losers: 'Notes on winning trades show what to repeat and notes on losing trades show what to change, so the side with fewer notes is the one to fill in.'
};

const graded = strength => strength === 'weak' || strength === 'strong';
const count = (n, noun) => `${n} ${n === 1 ? noun : noun.replace(/y$/, 'ie') + 's'}`;

function moneyFormats(currency) {
  let format;
  try {
    format = new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD' });
  } catch {
    format = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  }
  const money = value => format.format(Math.abs(Number(value) || 0));
  const signed = value => `${Number(value) < 0 ? '-' : '+'}${money(value)}`;
  return { money, signed };
}

/**
 * @param {Object} diagnostics - simulator diagnostics, already in the display currency
 * @param {Object} [options] - { currency, profile }
 * @returns {Array<{ key: string, title: string, strength: 'weak'|'strong', statement: string, next_step: string|null }>}
 */
function supportedFindings(diagnostics, { currency = 'USD', profile = null } = {}) {
  if (!diagnostics) return [];
  const { money, signed } = moneyFormats(currency);
  const found = [];
  const add = (key, title, strength, statement) => {
    if (graded(strength)) found.push({ key, title, strength, statement, next_step: NEXT_STEPS[key] || null });
  };

  const tilt = diagnostics.tilt_spiral;
  const streak = tilt?.after_two_plus_losses;
  if (streak?.trades) {
    const reference = tilt.comparison?.reference === 'after_win' ? 'after_win' : 'fresh_day';
    add('after_losses', 'After two or more losses', tilt.comparison?.evidence,
      `Win rate on trades entered after 2+ consecutive losses was ${streak.win_rate}% across ${count(streak.trades, 'trade')}, against ${tilt[reference].win_rate}% ${reference === 'after_win' ? 'on trades entered after a win' : 'on the first trade of the day'}.`);
  }

  const reentry = diagnostics.post_loss_reentry;
  if (reentry?.same_symbol?.trades && reentry?.different_symbol?.trades) {
    const same = reentry.same_symbol, switched = reentry.different_symbol;
    add('same_ticker_reentry', 'Re-entering the same ticker after a loss', reentry.evidence,
      `Same-ticker re-entries after a loss averaged ${signed(same.avg_pnl)} across ${count(same.trades, 'trade')}, ${same.avg_pnl < switched.avg_pnl ? 'below' : 'above'} ${signed(switched.avg_pnl)} across ${count(switched.trades, 'trade')} that switched tickers.`);
  }

  const session = diagnostics.session_windows;
  const window = session?.worst_window || session?.best_window;
  if (window) {
    const weakest = window === session.worst_window;
    add('time_of_day', 'Time of day', window.evidence,
      `Entry window ${window.label} totaled ${signed(window.total_pnl)} across ${count(window.trades, 'trade')}, ${weakest ? 'below' : 'above'} the rest of the day.`);
  }

  const cliff = diagnostics.trade_fatigue?.cliff_bucket;
  if (cliff) {
    add('later_trades', 'Later trades in a day', cliff.evidence,
      `${cliff.label} of the day averaged ${signed(cliff.avg_pnl)} each across ${count(cliff.trades, 'trade')}, below the trades entered earlier in the day.`);
  }

  const wins = diagnostics.big_win_giveback;
  const big = wins?.after_big_win;
  if (big?.trades && wins.big_win_threshold != null) {
    add('after_big_win', 'Entries after a big win', wins.big_win_evidence,
      `Entries after wins of ${money(wins.big_win_threshold)} or more averaged ${signed(big.avg_pnl)} across ${count(big.trades, 'trade')}, against ${signed(wins.after_normal_win?.avg_pnl ?? 0)} after a normal win.`);
  }
  if (wins) {
    add('first_trade_result', 'After the first trade of the day', wins.start_evidence,
      `Later entries averaged ${signed(wins.after_green_start?.avg_pnl ?? 0)} on days that started with a winning trade and ${signed(wins.after_red_start?.avg_pnl ?? 0)} on days that started with a losing trade.`);
  }

  const sizing = diagnostics.post_loss_sizing;
  if (sizing?.sized_up?.trades) {
    const same = sizing.same_size;
    add('sizing_after_loss', 'Sizing up after a loss', sizing.sized_up_evidence,
      `${count(sizing.sized_up.trades, 'entry')} sized up 1.5× or more after a loss averaged ${signed(sizing.sized_up.avg_pnl)} each, against ${signed(same?.avg_pnl ?? 0)} for ${count(same?.trades ?? 0, 'same-size entry')}: a ${sizing.sized_up_vs_same === 'lower' ? 'lower' : 'higher'} return per dollar of position.`);
  }

  const hold = diagnostics.hold_asymmetry;
  const optionSeller = profile?.primary_instrument === 'option' && hold?.is_option_seller;
  if (hold && !optionSeller && (hold.available || hold.mfe_capture_winners >= 3 || hold.post_exit_winners >= 5)) {
    if (hold.loss_to_win_ratio > 1) {
      add('holding_losers', 'Holding losers longer than winners', hold.hold_evidence,
        `The median losing trade was held ${hold.loss_to_win_ratio}× as long as the median winning trade.`);
    }
    const capture = hold.median_mfe_capture_pct;
    if (capture != null && capture < 50) {
      add('profit_given_back', 'Open profit given back', hold.capture_evidence,
        `Most of the ${hold.mfe_capture_winners} measured winners gave back over half of their peak open profit before the exit. The median winner kept ${capture}% of its peak.`);
    }
    if (hold.post_exit_winners > 0 && hold.ran_2x_after_exit_pct != null) {
      add('exits_before_the_move', 'Winners that kept running', hold.runner_evidence,
        `${hold.ran_2x_after_exit_pct}% of ${count(hold.post_exit_winners, 'winner')} went on to exceed their in-trade peak by at least the amount earned on the trade.`);
    }
  }

  const options = diagnostics.options_breakdown;
  if (options?.available) {
    const weakest = (options.by_dte || [])
      .filter(row => graded(row.evidence) && row.vs_rest === 'lower' && row.total_pnl < 0)
      .sort((a, b) => a.total_pnl - b.total_pnl)[0];
    const overnight = options.by_hold?.overnight;
    if (weakest) {
      add('options_expiry', 'Options by days to expiration', weakest.evidence,
        `Options trades in the ${weakest.label} group (days to expiration at entry) totaled ${signed(weakest.total_pnl)} across ${count(weakest.trades, 'trade')}, below the other options trades.`);
    } else if (overnight && overnight.total_pnl < 0) {
      add('options_overnight', 'Options held overnight', options.overnight_evidence,
        `Options held overnight totaled ${signed(overnight.total_pnl)} across ${count(overnight.trades, 'trade')}, below options closed the same day.`);
    }
  }

  const notes = diagnostics.journaling_balance;
  if (notes) {
    add('notes_on_winners_and_losers', 'Which trades get a note', notes.note_gap_evidence,
      `${notes.losers_noted_pct}% of losing trades have a note (${notes.losers_noted} of ${notes.losing_trades}) and ${notes.winners_noted_pct}% of winning trades do (${notes.winners_noted} of ${notes.winning_trades}).`);
  }

  return found;
}

module.exports = { supportedFindings, NEXT_STEPS };
