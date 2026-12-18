const { realTrades, queryRealTrades } = require('../utils/realTradeQuery');
const { fxUsd } = require('../utils/tradeFx');
const { getUserTimezone } = require('../utils/timezone');

function round2(value) {
  const num = parseFloat(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

function round1(value) {
  const num = parseFloat(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 10) / 10;
}

function formatMoney(value) {
  const num = Math.abs(round2(value));
  return `$${num.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
}

function formatHourLabel(hour) {
  const h = parseInt(hour, 10);
  if (!Number.isFinite(h)) return 'unknown';
  const suffix = h >= 12 ? 'PM' : 'AM';
  const display = h % 12 === 0 ? 12 : h % 12;
  return `${display}:00 ${suffix}`;
}

/**
 * First diagnosis shown after an import: the single biggest net leak (or, when
 * there is none, the strongest edge) in the user's own real closed trades.
 * Scoped to the import when it has at least 5 closed trades, otherwise to the
 * whole account. Aggregates only; no individual trades are returned.
 */
class ImportInsightService {
  static async getImportInsight(userId, { importId = null } = {}) {
    let scope = 'account';
    let scopedImportId = null;

    const realClosed = `t.exit_price IS NOT NULL AND t.pnl IS NOT NULL
      AND ${realTrades}`;
    if (importId) {
      const importCountRes = await queryRealTrades(`
        SELECT COUNT(*)::int AS count
        FROM trades t
        WHERE t.user_id = $1
          AND t.import_id = $2
          AND ${realClosed}
      `, [userId, importId]);
      const importClosedCount = parseInt(importCountRes.rows[0]?.count, 10) || 0;
      if (importClosedCount >= 5) {
        scope = 'import';
        scopedImportId = importId;
      }
    }

    const userTimezone = (await getUserTimezone(userId)) || 'UTC';
    const scopeWhere = `WHERE t.user_id = $1 ${scopedImportId ? 'AND t.import_id = $2' : ''} AND ${realClosed}`;
    const params = scopedImportId ? [userId, scopedImportId] : [userId];
    const tzParamIndex = params.length + 1;
    const hourParams = [...params, userTimezone];

    const [statsRes, revengeRes, symbolRes, hourRes] = await Promise.all([
      queryRealTrades(`
        WITH closed AS (
          SELECT t.id, t.entry_time, t.exit_time, t.instrument_type, t.quantity,
            ${fxUsd('pnl', 't')} AS pnl,
            ${fxUsd('entry_price', 't')} AS entry_price,
            ${fxUsd('mae', 't')} AS mae,
            COALESCE(t.trade_date, (t.entry_time AT TIME ZONE $${tzParamIndex})::date) AS session_date
          FROM trades t
          ${scopeWhere}
        ), ranked_losses AS (
          SELECT *, ROW_NUMBER() OVER (PARTITION BY session_date ORDER BY exit_time, entry_time, id) AS loss_number
          FROM closed WHERE pnl < 0 AND exit_time IS NOT NULL
        ), followups AS (
          SELECT c.session_date, c.pnl
          FROM closed c JOIN ranked_losses l USING (session_date)
          WHERE l.loss_number = 2 AND c.entry_time >= l.exit_time
            AND (c.entry_time, c.exit_time, c.id) > (COALESCE(l.entry_time, l.exit_time), l.exit_time, l.id)
        ), thresholds AS (
          SELECT 3 * percentile_cont(0.5) WITHIN GROUP (ORDER BY -pnl) AS cap
          FROM closed WHERE pnl < 0
        )
        SELECT
          COUNT(*)::int AS trade_count,
          COUNT(*) FILTER (WHERE pnl > 0)::int AS wins,
          COUNT(*) FILTER (WHERE pnl < 0)::int AS losses,
          AVG(pnl) FILTER (WHERE pnl > 0) AS avg_win,
          AVG(-pnl) FILTER (WHERE pnl < 0) AS avg_loss,
          SUM(-pnl) FILTER (WHERE pnl < 0) AS total_losses,
          SUM(pnl) AS net_pnl,
          COUNT(*) FILTER (WHERE -pnl > cap)::int AS outlier_count,
          SUM(-pnl - cap) FILTER (WHERE -pnl > cap) AS cap_savings,
          COUNT(*) FILTER (
            WHERE pnl >= 0 AND instrument_type = 'stock' AND mae IS NOT NULL AND mae >= 0
              AND entry_price > 0 AND quantity > 0 AND mae <= entry_price * quantity * 3 AND mae > cap
          )::int AS mae_stopped_winners,
          COALESCE(SUM(pnl + cap) FILTER (
            WHERE pnl >= 0 AND instrument_type = 'stock' AND mae IS NOT NULL AND mae >= 0
              AND entry_price > 0 AND quantity > 0 AND mae <= entry_price * quantity * 3 AND mae > cap
          ), 0) AS mae_winner_cost,
          (SELECT COUNT(*) FROM followups) AS followup_trades,
          (SELECT COUNT(DISTINCT session_date) FROM followups) AS followup_sessions,
          (SELECT SUM(pnl) FROM followups) AS followup_pnl,
          AVG(EXTRACT(EPOCH FROM (exit_time - entry_time)) / 60.0)
            FILTER (WHERE pnl > 0 AND exit_time > entry_time) AS avg_winner_hold,
          AVG(EXTRACT(EPOCH FROM (exit_time - entry_time)) / 60.0)
            FILTER (WHERE pnl < 0 AND exit_time > entry_time) AS avg_loser_hold
        FROM closed CROSS JOIN thresholds
      `, hourParams),
      queryRealTrades(`
        WITH closed AS (
          SELECT t.id, t.entry_time, t.exit_time, ${fxUsd('pnl', 't')} AS pnl
          FROM trades t
          ${scopeWhere}
            AND t.entry_time IS NOT NULL
            AND t.exit_time IS NOT NULL
        ),
        events AS (
          SELECT id, exit_time AS ev_time, 0 AS ev_kind, NULL::numeric AS pnl, 0 AS self_overlap
          FROM closed
          WHERE pnl < 0
          UNION ALL
          SELECT
            id,
            entry_time AS ev_time,
            1 AS ev_kind,
            pnl,
            CASE
              WHEN pnl < 0 AND exit_time <= entry_time AND exit_time >= entry_time - INTERVAL '30 minutes'
              THEN 1 ELSE 0
            END AS self_overlap
          FROM closed
        ),
        swept AS (
          SELECT
            id,
            ev_kind,
            pnl,
            self_overlap,
            COUNT(*) FILTER (WHERE ev_kind = 0) OVER (
              ORDER BY ev_time ASC
              RANGE BETWEEN INTERVAL '30 minutes' PRECEDING AND CURRENT ROW
            ) AS losses_in_window
          FROM events
        ),
        post_loss AS (
          SELECT id, pnl
          FROM swept
          WHERE ev_kind = 1
            AND losses_in_window > self_overlap
        )
        SELECT
          COUNT(*) FILTER (WHERE pnl < 0)::int AS losing_hits,
          COUNT(*)::int AS total_hits,
          COALESCE(SUM(pnl), 0)::numeric AS net_pnl,
          COALESCE(SUM(ABS(pnl)) FILTER (WHERE pnl < 0), 0)::numeric AS loss_cost
        FROM post_loss
      `, params),
      queryRealTrades(`
        SELECT
          t.symbol AS name,
          COUNT(*)::int AS trades,
          COUNT(*) FILTER (WHERE t.pnl > 0)::int AS wins,
          COALESCE(SUM(${fxUsd('pnl', 't')}), 0)::numeric AS total_pnl
        FROM trades t
        ${scopeWhere}
        GROUP BY t.symbol
      `, params),
      queryRealTrades(`
        SELECT
          EXTRACT(HOUR FROM (t.entry_time AT TIME ZONE $${tzParamIndex}))::int AS hour_num,
          COUNT(*)::int AS trades,
          COUNT(*) FILTER (WHERE t.pnl > 0)::int AS wins,
          COALESCE(SUM(${fxUsd('pnl', 't')}), 0)::numeric AS total_pnl
        FROM trades t
        ${scopeWhere}
          AND t.entry_time IS NOT NULL
        GROUP BY 1
        HAVING COUNT(*) >= 2
      `, hourParams)
    ]);

    const stats = statsRes.rows[0] || {};
    const tradeCount = parseInt(stats.trade_count, 10) || 0;
    if (tradeCount < 3) {
      return { ready: false, scope, trade_count: tradeCount, insight: null };
    }

    const scopeLabel = scope === 'import'
      ? `this import (${tradeCount} closed trades)`
      : `your account history (${tradeCount} closed trades)`;
    const candidates = [];

    const simulator = '/metrics/behavioral?tab=simulator';
    const lockoutSavings = -round2(stats.followup_pnl);
    if (stats.followup_trades >= 2 && lockoutSavings > 0) {
      candidates.push({
        priority: 1, impact: lockoutSavings, kind: 'daily_loss_lockout', tone: 'danger',
        headline: `Stopping after 2 losses/day would have saved ${formatMoney(lockoutSavings)}`,
        detail: `${stats.followup_trades} trades followed a second loss in ${stats.followup_sessions} session${Number(stats.followup_sessions) === 1 ? '' : 's'} across ${scopeLabel}.`,
        impact_amount: -lockoutSavings, cta_label: 'Run What-If Simulator', cta_route: simulator
      });
    }

    const rawCapSavings = round2(stats.cap_savings);
    const maeWinnerCost = round2(stats.mae_winner_cost);
    const maeStoppedWinners = parseInt(stats.mae_stopped_winners, 10) || 0;
    const capSavings = round2(rawCapSavings - maeWinnerCost);
    if (stats.losses >= 5 && stats.outlier_count >= 2 && capSavings > 0) {
      const net = round2(stats.net_pnl);
      const flipped = net <= 0 && net + capSavings > 0;
      const maeNote = maeStoppedWinners > 0
        ? ` (after accounting for ${maeStoppedWinners} winner${maeStoppedWinners === 1 ? '' : 's'} that dipped past that cap intraday)`
        : '';
      candidates.push({
        priority: 2, impact: capSavings, kind: 'tail_blowup_cap', tone: 'warning',
        headline: `Capping max loss at 3x your normal loss would have saved ${formatMoney(capSavings)}`,
        detail: `A per-trade cap at three times your median loss would have limited ${stats.outlier_count} large losses across ${scopeLabel}${maeNote}${flipped ? ' and flipped you green' : ''}.`,
        impact_amount: -capSavings, cta_label: 'Simulate Loss Caps', cta_route: simulator
      });
    }

    const symbols = symbolRes.rows || [];
    const oneOffs = symbols.filter(row => row.trades <= 2);
    const oneOffTrades = oneOffs.reduce((sum, row) => sum + Number(row.trades), 0);
    const repeatTrades = symbols.reduce((sum, row) => sum + (row.trades >= 3 ? Number(row.trades) : 0), 0);
    const tickerCost = -round2(oneOffs.reduce((sum, row) => sum + Number(row.total_pnl), 0));
    if (oneOffTrades >= 5 && repeatTrades >= 5 && tickerCost > 0) {
      candidates.push({
        priority: 3, impact: tickerCost, kind: 'one_off_ticker_leak', tone: 'danger',
        headline: `One-off tickers cost you ${formatMoney(tickerCost)}`,
        detail: `${oneOffTrades} trades were on ${oneOffs.length} symbols you traded only once or twice in ${scopeLabel}. You made ${repeatTrades} trades on repeat symbols.`,
        impact_amount: -tickerCost, cta_label: 'See Ticker Focus Breakdown', cta_route: simulator
      });
    }

    // 1. Post-loss chasing / revenge re-entries (net effect across wins & losses)
    const revenge = revengeRes.rows[0] || {};
    const revengeLosingHits = parseInt(revenge.losing_hits, 10) || 0;
    const revengeTotalHits = parseInt(revenge.total_hits, 10) || 0;
    const hasNetPnl = revenge.net_pnl !== undefined && revenge.net_pnl !== null;
    const revengeNetPnl = parseFloat(revenge.net_pnl);
    const revengeCost = hasNetPnl
      ? (revengeNetPnl < 0 ? round2(Math.abs(revengeNetPnl)) : 0)
      : round2(revenge.loss_cost);

    if (revengeLosingHits >= 2 && revengeCost > 0) {
      candidates.push({
        priority: 4,
        impact: revengeCost,
        kind: 'revenge_proxy',
        tone: 'danger',
        headline: `Post-loss re-entries cost you ${formatMoney(revengeCost)} net`,
        detail: `${revengeTotalHits} trade${revengeTotalHits === 1 ? '' : 's'} opened within 30 minutes of a loss (${revengeLosingHits} lost) across ${scopeLabel}. A 15-minute cooling-off rule targets this leak directly.`,
        impact_amount: -revengeCost,
        cta_label: 'Inspect in Behavioral Analytics',
        cta_route: '/metrics/behavioral'
      });
    }

    // 2. Oversized losers vs winners
    const losses = parseInt(stats.losses, 10) || 0;
    const avgWin = round2(stats.avg_win);
    const avgLoss = round2(stats.avg_loss);
    const totalLosses = round2(stats.total_losses);
    const avgWinnerHold = parseFloat(stats.avg_winner_hold);
    const avgLoserHold = parseFloat(stats.avg_loser_hold);
    const holdRatio = (Number.isFinite(avgWinnerHold) && avgWinnerHold > 0 && Number.isFinite(avgLoserHold))
      ? round1(avgLoserHold / avgWinnerHold)
      : null;

    if (losses >= 3 && avgWin > 0 && avgLoss > avgWin * 1.5) {
      const ratio = round1(avgLoss / avgWin);
      const excessCost = round2((avgLoss - avgWin) * losses);
      candidates.push({
        priority: 5,
        impact: excessCost > 0 ? excessCost : totalLosses,
        kind: 'oversized_losses',
        tone: 'warning',
        headline: `Your average loss is ${ratio}x your average win`,
        detail: `Avg loss of ${formatMoney(avgLoss)} vs avg win of ${formatMoney(avgWin)} across ${losses} losing trades in ${scopeLabel}${holdRatio && holdRatio > 1.3 ? ` (and you hold losers ${holdRatio}x longer)` : ''}.`,
        impact_amount: -excessCost,
        cta_label: 'Inspect Loss Patterns',
        cta_route: '/metrics/behavioral'
      });
    }

    // 3. Biggest single symbol leak
    const establishedSymbols = symbols.filter(row => row.trades >= 2);
    const losingSymbols = establishedSymbols
      .map(r => ({
        name: String(r.name),
        trades: parseInt(r.trades, 10) || 0,
        wins: parseInt(r.wins, 10) || 0,
        total_pnl: round2(r.total_pnl)
      }))
      .filter(r => r.total_pnl < 0)
      .sort((a, b) => a.total_pnl - b.total_pnl);

    if (losingSymbols.length > 0) {
      const worst = losingSymbols[0];
      const winRate = worst.trades > 0 ? Math.round((worst.wins / worst.trades) * 100) : 0;
      const lossAmt = Math.abs(worst.total_pnl);
      candidates.push({
        priority: 6,
        impact: lossAmt,
        kind: 'symbol_leak',
        tone: 'danger',
        headline: `${worst.name} is your biggest leak at -${formatMoney(lossAmt)}`,
        detail: `${worst.trades} trades in ${worst.name} (${winRate}% win rate) across ${scopeLabel}. Cutting or sizing down this ticker immediately protects your equity curve.`,
        impact_amount: -lossAmt,
        cta_label: 'See Full Edge Report',
        cta_route: '/metrics/edge-report'
      });
    }

    // 4. Weakest entry hour (in user's configured timezone)
    const losingHours = (hourRes.rows || [])
      .map(r => ({
        hour: parseInt(r.hour_num, 10),
        trades: parseInt(r.trades, 10) || 0,
        wins: parseInt(r.wins, 10) || 0,
        total_pnl: round2(r.total_pnl)
      }))
      .filter(r => Number.isFinite(r.hour) && r.total_pnl < 0)
      .sort((a, b) => a.total_pnl - b.total_pnl);

    if (losingHours.length > 0) {
      const worstHour = losingHours[0];
      const winRate = worstHour.trades > 0 ? Math.round((worstHour.wins / worstHour.trades) * 100) : 0;
      const lossAmt = Math.abs(worstHour.total_pnl);
      candidates.push({
        priority: 7,
        impact: lossAmt,
        kind: 'hour_leak',
        tone: 'warning',
        headline: `Entries around ${formatHourLabel(worstHour.hour)} cost you ${formatMoney(lossAmt)}`,
        detail: `${worstHour.trades} trades opened during the ${formatHourLabel(worstHour.hour)} hour (${winRate}% win rate) in ${scopeLabel}.`,
        impact_amount: -lossAmt,
        cta_label: 'Open Weekly Edge Report',
        cta_route: '/metrics/edge-report'
      });
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => (b.impact - a.impact) || (a.priority - b.priority));
      const { priority, impact, ...chosen } = candidates[0];
      return { ready: true, scope, trade_count: tradeCount, insight: chosen };
    }

    // Positive fallback: highlight their strongest edge if there are no net leaks
    const winningSymbols = establishedSymbols
      .map(r => ({
        name: String(r.name),
        trades: parseInt(r.trades, 10) || 0,
        wins: parseInt(r.wins, 10) || 0,
        total_pnl: round2(r.total_pnl)
      }))
      .filter(r => r.total_pnl > 0)
      .sort((a, b) => b.total_pnl - a.total_pnl);

    if (winningSymbols.length > 0) {
      const best = winningSymbols[0];
      const winRate = best.trades > 0 ? Math.round((best.wins / best.trades) * 100) : 0;
      return {
        ready: true,
        scope,
        trade_count: tradeCount,
        insight: {
          kind: 'top_edge',
          tone: 'success',
          headline: `${best.name} is your clearest edge at +${formatMoney(best.total_pnl)}`,
          detail: `${best.trades} trades with a ${winRate}% win rate across ${scopeLabel}. Track this setup as a Playbook to scale what works.`,
          impact_amount: best.total_pnl,
          cta_label: 'Build a Playbook',
          cta_route: '/playbooks'
        }
      };
    }

    return { ready: false, scope, trade_count: tradeCount, insight: null };
  }
}

module.exports = ImportInsightService;
