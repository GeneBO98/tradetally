const fs = require('fs');
const path = require('path');
const { supportedFindings, NEXT_STEPS } = require('../../src/services/simulatorFindings');

const bucket = (trades, avg_pnl = 0, extra = {}) => ({ trades, avg_pnl, total_pnl: avg_pnl * trades, win_rate: 50, ...extra });

function diagnostics(overrides = {}) {
  return {
    tilt_spiral: {
      after_two_plus_losses: bucket(40, -20, { win_rate: 30 }), after_win: bucket(120, 15, { win_rate: 55 }),
      fresh_day: bucket(60, 5, { win_rate: 50 }), comparison: { reference: 'after_win', evidence: 'none' }
    },
    post_loss_reentry: { same_symbol: bucket(35, -42.5), different_symbol: bucket(50, 12), evidence: 'none' },
    session_windows: { windows: [], best_window: null, worst_window: null },
    trade_fatigue: { buckets: [], cliff_bucket: null },
    big_win_giveback: {
      big_win_threshold: 400, after_big_win: bucket(20, -30), after_normal_win: bucket(80, 10),
      after_green_start: bucket(90, 8), after_red_start: bucket(70, -6), big_win_evidence: 'none', start_evidence: 'none'
    },
    post_loss_sizing: { sized_up: bucket(18, -55), same_size: bucket(60, 4), sized_up_evidence: 'none', sized_up_vs_same: 'lower' },
    hold_asymmetry: {
      available: true, loss_to_win_ratio: 2.4, hold_evidence: 'none', median_mfe_capture_pct: 38, mfe_capture_winners: 120,
      capture_evidence: 'none', post_exit_winners: 80, ran_2x_after_exit_pct: 22, runner_evidence: 'none'
    },
    options_breakdown: { available: false },
    journaling_balance: {
      winning_trades: 200, winners_noted: 60, winners_noted_pct: 30, losing_trades: 150, losers_noted: 90, losers_noted_pct: 60,
      note_gap_evidence: 'none'
    },
    ...overrides
  };
}

describe('supportedFindings', () => {
  it('returns nothing when no comparison passed the evidence check', () => {
    expect(supportedFindings(diagnostics())).toEqual([]);
    expect(supportedFindings(null)).toEqual([]);
  });

  it('passes on only the graded comparisons, with their numbers and strength', () => {
    const data = diagnostics();
    data.tilt_spiral.comparison.evidence = 'strong';
    data.post_loss_reentry.evidence = 'weak';
    const found = supportedFindings(data);
    expect(found.map(f => [f.key, f.strength])).toEqual([['after_losses', 'strong'], ['same_ticker_reentry', 'weak']]);
    // The rule on the page that replays this pattern, for the tip to point at.
    expect(found[0].next_step).toContain('Daily Loss Lockout');
    expect(found[1].next_step).toContain('Skip Same Ticker After Loss');
    expect(found[0].statement).toBe('Win rate on trades entered after 2+ consecutive losses was 30% across 40 trades, against 55% on trades entered after a win.');
    expect(found[1].statement).toBe('Same-ticker re-entries after a loss averaged -$42.50 across 35 trades, below +$12.00 across 50 trades that switched tickers.');
  });

  it('writes amounts in the display currency', () => {
    const data = diagnostics();
    data.post_loss_reentry.evidence = 'strong';
    expect(supportedFindings(data, { currency: 'EUR' })[0].statement).toContain('-€42.50');
    // An unknown code must not break the summary.
    expect(supportedFindings(data, { currency: 'not-a-code' })[0].statement).toContain('-$42.50');
  });

  it('names the weakest window before the strongest, and the trade group that falls away', () => {
    const data = diagnostics({
      session_windows: {
        windows: [],
        best_window: { key: 'h09_11', label: '09:00–11:00', trades: 90, total_pnl: 2400, evidence: 'strong' },
        worst_window: { key: 'h1330_16', label: '13:30–16:00', trades: 70, total_pnl: -1810.4, evidence: 'weak' }
      },
      trade_fatigue: { buckets: [], cliff_bucket: { key: 'trades_6_10', label: 'Trades 6–10', trades: 44, avg_pnl: -31, evidence: 'strong' } }
    });
    const found = supportedFindings(data);
    expect(found.map(f => f.key)).toEqual(['time_of_day', 'later_trades']);
    expect(found.map(f => f.next_step && f.next_step.slice(0, 26))).toEqual(['Entry Cutoff, a rule on th', 'Max Trades Per Day, a rule']);
    expect(found[0]).toMatchObject({ strength: 'weak', statement: 'Entry window 13:30–16:00 totaled -$1,810.40 across 70 trades, below the rest of the day.' });
    expect(found[1].statement).toBe('Trades 6–10 of the day averaged -$31.00 each across 44 trades, below the trades entered earlier in the day.');
  });

  it('covers wins, sizing, holds and notes when each is graded', () => {
    const data = diagnostics();
    data.big_win_giveback.big_win_evidence = 'strong';
    data.big_win_giveback.start_evidence = 'weak';
    data.post_loss_sizing.sized_up_evidence = 'strong';
    Object.assign(data.hold_asymmetry, { hold_evidence: 'strong', capture_evidence: 'strong', runner_evidence: 'weak' });
    data.journaling_balance.note_gap_evidence = 'strong';
    const found = Object.fromEntries(supportedFindings(data).map(f => [f.key, f.statement]));
    expect(Object.keys(found)).toEqual(['after_big_win', 'first_trade_result', 'sizing_after_loss', 'holding_losers',
      'profit_given_back', 'exits_before_the_move', 'notes_on_winners_and_losers']);
    expect(found.after_big_win).toBe('Entries after wins of $400.00 or more averaged -$30.00 across 20 trades, against +$10.00 after a normal win.');
    expect(found.sizing_after_loss).toBe('18 entries sized up 1.5× or more after a loss averaged -$55.00 each, against +$4.00 for 60 same-size entries: a lower return per dollar of position.');
    expect(found.profit_given_back).toBe('Most of the 120 measured winners gave back over half of their peak open profit before the exit. The median winner kept 38% of its peak.');
    expect(found.notes_on_winners_and_losers).toBe('60% of losing trades have a note (90 of 150) and 30% of winning trades do (60 of 200).');
  });

  it('leaves holding time out for an option seller, where rolling extends losing holds', () => {
    const data = diagnostics();
    Object.assign(data.hold_asymmetry, { hold_evidence: 'strong', capture_evidence: 'strong', is_option_seller: true });
    expect(supportedFindings(data, { profile: { primary_instrument: 'option' } })).toEqual([]);
  });

  it('reports the weakest expiration group, or overnight holds when no group stands apart', () => {
    const options = {
      available: true,
      by_dte: [
        { key: 'dte_0', label: '0DTE', trades: 60, total_pnl: -900, evidence: 'strong', vs_rest: 'lower' },
        { key: 'dte_1_7', label: '1–7 DTE', trades: 40, total_pnl: -200, evidence: 'weak', vs_rest: 'lower' },
        { key: 'dte_8_30', label: '8–30 DTE', trades: 30, total_pnl: -5000, evidence: 'none', vs_rest: 'lower' }
      ],
      by_hold: { intraday: bucket(100, 5), overnight: { trades: 30, total_pnl: -640, avg_pnl: -21.33 } },
      overnight_evidence: 'weak'
    };
    expect(supportedFindings(diagnostics({ options_breakdown: options })).map(f => [f.key, f.statement])).toEqual([
      ['options_expiry', 'Options trades in the 0DTE group (days to expiration at entry) totaled -$900.00 across 60 trades, below the other options trades.']
    ]);
    options.by_dte.forEach(row => { row.evidence = 'none'; });
    expect(supportedFindings(diagnostics({ options_breakdown: options })).map(f => [f.key, f.strength])).toEqual([['options_overnight', 'weak']]);
  });

  it('only points tips at rules and tables the simulator page really has', () => {
    const page = path.join(__dirname, '../../../frontend/src/components/behavioral/DisciplineSimulator.vue');
    if (!fs.existsSync(page)) return;
    const source = fs.readFileSync(page, 'utf8');
    const names = ['Daily Loss Lockout', 'Skip Same Ticker After Loss', 'Max Trades Per Day', 'Stop After a Big Win',
      'Max Loss Per Trade', 'Compare stop sizes', 'Profit-taking exits', 'Entry Cutoff', 'Skip Worst Hour'];
    for (const name of names) expect(source).toContain(name);
    // Every step either names something on the page or says there is no rule for it.
    for (const step of Object.values(NEXT_STEPS)) {
      expect(names.some(name => step.includes(name)) || /^No rule on this page|^Notes on/.test(step)).toBe(true);
      expect(step).not.toMatch(/\d/);
    }
  });
});
