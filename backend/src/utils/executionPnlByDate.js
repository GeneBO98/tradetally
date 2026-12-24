const { getFuturesPointValue, resolveFuturesRoot } = require('./futuresUtils');
const { computeTradePnl, dateInTimezone } = require('../services/pnlEngine');

function parseNumericValue(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// Returns YYYY-MM-DD for a timestamp candidate, interpreted in the given timezone.
// Used for the legacy fallback when a trade has no annotated executions.
function getExecutionDateString(timezone, ...candidates) {
  for (const candidate of candidates) {
    const date = dateInTimezone(candidate, timezone);
    if (date) return date;
  }

  return null;
}

function getTradeValueMultiplier(trade) {
  if (trade.instrument_type === 'future') {
    const pointValue = parseNumericValue(trade.point_value);
    return pointValue > 0 ? pointValue : getFuturesPointValue(
      resolveFuturesRoot(trade.underlying_asset) || resolveFuturesRoot(trade.symbol)
    );
  }

  if (trade.instrument_type === 'option') {
    const contractSize = parseNumericValue(trade.contract_size);
    return contractSize != null && contractSize > 0 ? contractSize : 100;
  }

  return 1;
}

function legacyExitEventFromExecution(execution, trade, timezone) {
  const exitPrice = parseNumericValue(execution.exitPrice ?? execution.exit_price);
  const entryPrice = parseNumericValue(execution.entryPrice ?? execution.entry_price);
  const quantity = Math.abs(parseNumericValue(execution.quantity) || 0);
  const commission = parseNumericValue(execution.commission) || 0;
  const fees = parseNumericValue(execution.fees ?? execution.fee) || 0;
  const stored = parseNumericValue(execution.pnl ?? execution.p_l ?? execution.profit_loss);
  const hasPrices = exitPrice != null && entryPrice != null && quantity > 0;
  // Opening fills usually have a timestamp but no realized P&L to attribute.
  if (stored == null && !hasPrices) return null;

  const date = getExecutionDateString(
    timezone,
    execution.exitTime,
    execution.exit_time,
    execution.datetime
  );
  if (!date) return null;

  let grossPnl = null;
  if (hasPrices) {
    const multiplier = getTradeValueMultiplier(trade);
    if (multiplier == null) return stored == null ? null : { date, pnl: stored, gross_pnl: stored + commission + fees };
    const side = execution.side || trade.side;
    grossPnl = side === 'short'
      ? (entryPrice - exitPrice) * quantity * multiplier
      : (exitPrice - entryPrice) * quantity * multiplier;
  }

  if (stored != null) {
    return {
      date,
      pnl: stored,
      gross_pnl: grossPnl ?? stored + commission + fees
    };
  }
  if (grossPnl == null) return null;

  return { date, pnl: grossPnl - commission - fees, gross_pnl: grossPnl };
}

function getExitEventFromExecution(execution, trade, timezone, computedExecution = null) {
  // The engine marks opening fills with null. A profit left on one by the
  // original file is not another exit.
  if (execution.realized_pnl === null) return null;
  const realized = parseNumericValue(execution.realized_pnl);
  if (realized != null) {
    const date = execution.exit_date
      ? execution.exit_date
      : getExecutionDateString(
          timezone,
          execution.exitTime,
          execution.exit_time,
          execution.datetime
        );
    if (date) {
      const computedGross = parseNumericValue(computedExecution?.gross_realized_pnl);
      const storedGross = parseNumericValue(execution.gross_realized_pnl);
      const commission = parseNumericValue(execution.commission) || 0;
      const fees = parseNumericValue(execution.fees ?? execution.fee) || 0;
      return {
        date,
        pnl: realized,
        gross_pnl: storedGross ?? computedGross ?? realized + commission + fees
      };
    }
  }

  return legacyExitEventFromExecution(execution, trade, timezone);
}

// Returns one realized-P&L event per closing execution. The trade's own P&L is
// the figure every other page shows, so when the fills of a closed trade are
// incomplete or do not add up to it, the last exit carries the difference.
function tradeExitEvents(trade, timezone) {
  const events = fillExitEvents(trade, timezone);
  const gap = fillPnlGap(trade, events);
  if (Math.abs(gap) < 0.005) return events;
  const last = events.reduce((latest, event) => (event.date >= latest.date ? event : latest));
  return events.map(event => (event === last
    ? { ...event, pnl: event.pnl + gap, gross_pnl: (event.gross_pnl ?? event.pnl) + gap } : event));
}

// How far the stored P&L of a closed trade is from the sum of its exits.
function fillPnlGap(trade, events) {
  const stored = parseNumericValue(trade.pnl);
  if (stored == null || !events.length || (trade.exit_price == null && !trade.exit_time)) return 0;
  const gap = stored - events.reduce((sum, event) => sum + event.pnl, 0);
  // Some older rows store the profit before costs. The fills have it after them.
  const costs = (parseNumericValue(trade.commission) || 0) + (parseNumericValue(trade.fees) || 0);
  return costs && Math.abs(gap - costs) < 0.02 ? 0 : gap;
}

// Engine-stamped realized_pnl/exit_date values are authoritative; legacy rows are
// reconstructed with the canonical P&L engine until every installation has
// completed backfill.
function fillExitEvents(trade, timezone) {
  const executions = Array.isArray(trade.executions) ? trade.executions.filter(Boolean) : [];
  if (executions.length === 0) return [];

  const hasStamped = executions.some((execution) =>
    execution && parseNumericValue(execution.realized_pnl) != null
  );
  const multiplier = getTradeValueMultiplier(trade);
  // Unknown legacy futures can still report stamped amounts or the stored
  // aggregate. Never price their movement using a guessed point value.
  if (multiplier == null || (hasStamped && executions.every(e =>
    e.realized_pnl == null || e.gross_realized_pnl != null))) {
    return executions.map(e => getExitEventFromExecution(e, trade, timezone)).filter(Boolean);
  }

  const engineResult = computeTradePnl({
    side: trade.side,
    instrumentType: trade.instrument_type || 'stock',
    contractSize: trade.contract_size,
    pointValue: multiplier,
    fallbackCommission: trade.commission != null ? parseNumericValue(trade.commission) : null,
    fallbackFees: trade.fees != null ? parseNumericValue(trade.fees) : null,
    executions,
    timezone,
    tradeId: trade.trade_id || trade.id
  });

  if (hasStamped) {
    return executions.map((execution, index) => getExitEventFromExecution(
      execution, trade, timezone, engineResult.annotatedExecutions[index]
    )).filter(Boolean);
  }

  return engineResult.annotatedExecutions
    .filter((execution) =>
      parseNumericValue(execution.realized_pnl) != null && execution.exit_date
    )
    .map((execution) => ({
      date: execution.exit_date,
      pnl: parseNumericValue(execution.realized_pnl),
      gross_pnl: parseNumericValue(execution.gross_realized_pnl)
        ?? parseNumericValue(execution.realized_pnl)
    }));
}

function realizedEventsForTrade(trade, timezone) {
  const exitEvents = tradeExitEvents(trade, timezone);
  if (exitEvents.length > 0) return exitEvents;

  const exactPnl = parseNumericValue(trade.pnl);
  const date = getExecutionDateString(timezone, trade.exit_time, trade.exit_price != null ? trade.trade_date : null);
  const commission = parseNumericValue(trade.commission) || 0;
  const fees = parseNumericValue(trade.fees) || 0;
  return exactPnl != null && date
    ? [{ date, pnl: exactPnl, gross_pnl: exactPnl + commission + fees }]
    : [];
}

// R earned on each local exit day. Whole-trade P&L can be zero even when the
// individual exits are not, so divide each exit by the risk when it is known.
// Otherwise split the stored R in proportion to the P&L.
function realizedRByDate(trade, timezone, riskAmount, storedR) {
  const byDate = new Map();
  const events = realizedEventsForTrade(trade, timezone);
  const total = events.reduce((sum, event) => sum + event.pnl, 0);
  for (const event of events) {
    let r = null;
    if (riskAmount > 0) r = event.pnl / riskAmount;
    else if (storedR != null && total !== 0) r = storedR * (event.pnl / total);
    if (r != null) byDate.set(event.date, (byDate.get(event.date) || 0) + r);
  }
  return byDate;
}

// Combined risk of each position with at least one usable stop, the same unit
// as positionRSql (utils/riskSql.js). Dividing every leg's P&L by it keeps the
// position's R on the same side of zero as its P&L. A position without a usable
// stop has no entry: its legs all use the single dollar default, if there is one.
function positionRiskUnits(trades) {
  const units = new Map();
  const usable = new Set();
  for (const trade of trades) {
    const key = trade.position_key || trade.trade_id;
    if (parseNumericValue(trade.stop_risk_amount) > 0) usable.add(key);
    if (trade.stop_loss != null) {
      units.set(key, (units.get(key) || 0) + (parseNumericValue(trade.risk_amount) || 0));
    }
  }
  for (const key of units.keys()) if (!usable.has(key)) units.delete(key);
  return units;
}

function buildCalendarOverviewRows(trades, startDateStr, endDateStr, timezone) {
  const byDate = new Map();

  const add = (tradeId, date, pnl, grossPnl) => {
    if (!date || pnl == null) return;
    let day = byDate.get(date);
    if (!day) {
      day = { tradeIds: new Set(), dailyPnl: 0, dailyGrossPnl: 0 };
      byDate.set(date, day);
    }
    day.tradeIds.add(tradeId);
    day.dailyPnl += pnl;
    day.dailyGrossPnl += grossPnl ?? pnl;
  };

  trades.forEach((trade) => {
    realizedEventsForTrade(trade, timezone).forEach((event) => {
      if (event.date >= startDateStr && event.date <= endDateStr) {
        add(trade.trade_id, event.date, event.pnl, event.gross_pnl);
      }
    });
  });

  return Array.from(byDate.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, data]) => ({
      trade_date: date,
      trades: data.tradeIds.size,
      daily_pnl: data.dailyPnl,
      daily_gross_pnl: data.dailyGrossPnl
    }));
}

// Build the Dashboard's daily series from the same exit-execution events as the
// full Calendar. A multi-day position therefore contributes only the P&L
// realized on each day instead of assigning the entire position to trade_date.
//
// `bucket` maps each local exit date to the period it is reported under
// (identity for daily; Monday / first-of-month for weekly / monthly), so
// Reports > Performance can roll the same events up without re-deriving them.
// trade_count and r_trade_count count each trade (or position) once per
// period even when it has several exits inside it.
function buildExecutionDailyPnlRows(
  trades,
  timezone,
  { startDate, endDate, groupByPosition = false, bucket = null } = {}
) {
  const byDate = new Map();
  const units = groupByPosition ? positionRiskUnits(trades) : null;

  for (const trade of trades) {
    const events = realizedEventsForTrade(trade, timezone);
    if (events.length === 0) continue;

    const eventTotalPnl = events.reduce((sum, event) => sum + event.pnl, 0);
    const derivedRValue = parseNumericValue(trade.derived_r_value);
    const countKey = groupByPosition
      ? (trade.position_key || trade.trade_id)
      : trade.trade_id;
    const position_risk = units?.get(countKey);
    const risk_amount = position_risk ?? parseNumericValue(trade.risk_amount);
    const has_r = position_risk === undefined || (trade.stop_loss != null && trade.risk_amount != null);

    for (const event of events) {
      if (startDate && event.date < startDate) continue;
      if (endDate && event.date > endDate) continue;

      const key = bucket ? bucket(event.date) : event.date;
      let day = byDate.get(key);
      if (!day) {
        day = {
          dailyPnl: 0,
          daily_gross_pnl: 0,
          dailyRValue: 0,
          countKeys: new Set(),
          rCountKeys: new Set()
        };
        byDate.set(key, day);
      }

      day.dailyPnl += event.pnl;
      day.daily_gross_pnl += event.gross_pnl ?? event.pnl;
      day.countKeys.add(countKey);

      // Whole-trade P&L can be zero even when individual exits are not.
      // Legacy callers may only have the previously derived R ratio.
      if (!has_r) continue;
      if (risk_amount > 0) {
        day.dailyRValue += event.pnl / risk_amount;
        day.rCountKeys.add(countKey);
      } else if (derivedRValue != null && eventTotalPnl !== 0) {
        day.dailyRValue += derivedRValue * (event.pnl / eventTotalPnl);
        day.rCountKeys.add(countKey);
      }
    }
  }

  let cumulativePnl = 0;
  let cumulativeRValue = 0;
  return Array.from(byDate.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, day]) => {
      cumulativePnl += day.dailyPnl;
      cumulativeRValue += day.dailyRValue;
      return {
        trade_date: date,
        daily_pnl: day.dailyPnl,
        daily_gross_pnl: day.daily_gross_pnl,
        cumulative_pnl: cumulativePnl,
        r_value: day.dailyRValue,
        cumulative_r_value: cumulativeRValue,
        trade_count: day.countKeys.size,
        r_trade_count: day.rCountKeys.size
      };
    });
}

module.exports = {
  buildCalendarOverviewRows,
  buildExecutionDailyPnlRows,
  fillExitEvents,
  fillPnlGap,
  getExecutionDateString,
  parseNumericValue,
  realizedRByDate,
  tradeExitEvents
};
