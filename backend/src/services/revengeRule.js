// The one revenge-trading rule. Every surface that reports revenge trades
// (Behavioral page, dashboard Risk Signals, Session Wrap-Up, import insight,
// What-If simulator, AI context, live Add Trade check) gets its answer from
// detectRevengeEvents() below, keyed by the user's revenge sensitivity
// setting. Pure functions only: callers load positions (see
// revengeDetectionService) and persist or display the result.
//
// A revenge trade is a position opened after a significant loss:
//   - significant loss: at least minLossDollars, or at least
//     triggerLossPercent of the account size estimated from position sizes
//   - same symbol: entered within sameSymbolMinutes of the loss closing
//   - other symbol: entered within sameIndustryMinutes, and only when both
//     symbols share a Finnhub industry
// and the follow-up as a whole looks like a reaction rather than a plan:
//   - the largest re-entry is more than 20% bigger than the losing position, or
//   - two or more re-entries, one of them at least 1.3x the losing position, or
//   - a same-symbol re-entry after a loss above $200.
// Sizes are compared like with like: money at risk when both positions have it
// (a stop, a net debit or a defined maximum loss), else notional for both.

const { resolveMultiplier } = require('../utils/excursionMetrics');

// Stored events carry the version they were calculated with.
const REVENGE_CALCULATION_VERSION = '2026-12-comparable-size-v5';

const REVENGE_RULES = Object.freeze({
  low: Object.freeze({
    sensitivity: 'low',
    minLossDollars: 1000,
    triggerLossPercent: 5,
    sameSymbolMinutes: 90,
    sameIndustryMinutes: 30
  }),
  medium: Object.freeze({
    sensitivity: 'medium',
    minLossDollars: 500,
    triggerLossPercent: 3,
    sameSymbolMinutes: 120,
    sameIndustryMinutes: 60
  }),
  high: Object.freeze({
    sensitivity: 'high',
    minLossDollars: 250,
    triggerLossPercent: 1,
    sameSymbolMinutes: 180,
    sameIndustryMinutes: 90
  })
});

const SIZE_INCREASE_PERCENT = 20;
const SIZE_ESCALATION_RATIO = 1.3;
const SAME_SYMBOL_LOSS_DOLLARS = 200;
const MIN_POSITIONS_FOR_ACCOUNT_ESTIMATE = 5;

// Stored revenge_trading_events rows written by the historical analyzer always
// list their revenge positions. Rows with an empty list came from the retired
// live detector, which used a different rule; readers skip them.
function canonicalEventSql(alias = 'rte') {
  return `COALESCE(cardinality(${alias}.revenge_trades), 0) > 0`;
}

// Net P&L of the distinct revenge positions in the events matching `where`
// (alias rte). One position can follow two losses, so adding up the events'
// own totals would count it twice. Rows from before version 5 do not record
// the position P&L; those fall back to the P&L of the position's first trade.
function distinctRevengePnlSql(where) {
  return `(
    SELECT SUM(distinct_trades.pnl)
    FROM (
      SELECT DISTINCT ON (revenge_trade_id)
        COALESCE(
          (SELECT (recorded->>'pnl')::numeric
             FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(rte.risk_basis->'revenge') = 'array' THEN rte.risk_basis->'revenge' ELSE '[]'::jsonb END
             ) recorded
            WHERE recorded->>'id' = revenge_trade_id::text LIMIT 1),
          (SELECT revenge_trade.pnl FROM trades revenge_trade WHERE revenge_trade.id = revenge_trade_id)
        ) AS pnl
      FROM revenge_trading_events rte
      CROSS JOIN LATERAL unnest(rte.revenge_trades) AS revenge_trade_id
      WHERE ${where}
      ORDER BY revenge_trade_id, rte.analysis_run_at DESC NULLS LAST
    ) distinct_trades
  )`;
}

function normalizeSensitivity(sensitivity) {
  return Object.prototype.hasOwnProperty.call(REVENGE_RULES, sensitivity) ? sensitivity : 'medium';
}

function getRevengeRule(sensitivity = 'medium') {
  return REVENGE_RULES[normalizeSensitivity(sensitivity)];
}

function formatMinutes(minutes) {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  return `${minutes} minutes`;
}

function formatDollars(amount) {
  return `$${Number(amount).toLocaleString('en-US')}`;
}

// Plain-language rule for labels. `short` fits a tile subtitle; `full` adds
// the follow-up condition for tooltips and settings.
function describeRevengeRule(sensitivity = 'medium') {
  const rule = getRevengeRule(sensitivity);
  const trigger = `a loss of ${formatDollars(rule.minLossDollars)}+ or ${rule.triggerLossPercent}%+ of your estimated account`;
  const timing = `within ${formatMinutes(rule.sameSymbolMinutes)} in the same symbol or ${formatMinutes(rule.sameIndustryMinutes)} in the same industry`;
  const short = `Entries ${timing} after ${trigger}`;
  const full = `${short}, when you re-entered the same symbol after a loss over ${formatDollars(SAME_SYMBOL_LOSS_DOLLARS)} or sized up more than ${SIZE_INCREASE_PERCENT}%.`;
  return {
    sensitivity: rule.sensitivity,
    short,
    full,
    rule: { ...rule }
  };
}

function toNumber(value) {
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function toTime(value) {
  if (!value) return NaN;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : NaN;
}

function symbolOf(position) {
  return String(position?.underlying_symbol || position?.symbol || '').toUpperCase();
}

const NOTIONAL_BASES = new Set(['notional', 'undefined_risk_notional', 'position_size']);

function positiveNumber(value) {
  const number = parseFloat(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

// Money at risk from a stop, a net debit or a defined maximum loss. 0 when the
// position has none of them and its "risk" is only its notional.
function riskSize(position) {
  const risk = position?.position_risk;
  return !risk || NOTIONAL_BASES.has(risk.basis) ? 0 : positiveNumber(risk.amount);
}

function notionalSize(position) {
  const explicit = positiveNumber(position?.position_size);
  if (explicit) return explicit;

  const risk = position?.position_risk;
  if (risk) {
    const recorded = NOTIONAL_BASES.has(risk.basis) ? risk.amount : risk.details?.notional_amount;
    if (positiveNumber(recorded)) return positiveNumber(recorded);
  }

  // Contract-aware notional: options use contract size, futures their point
  // value. An unknown futures root has no size rather than a 1x guess.
  const quantity = parseFloat(position?.quantity);
  const entryPrice = parseFloat(position?.entry_price);
  if (!Number.isFinite(quantity) || !Number.isFinite(entryPrice)) return 0;
  const multiplier = resolveMultiplier(position || {});
  return multiplier == null ? 0 : Math.abs(quantity * entryPrice) * multiplier;
}

// Monetary size of one position: its risk when known, else its notional. Never
// compare two of these directly; use comparableSizes().
function positionSize(position) {
  return riskSize(position) || notionalSize(position);
}

// Sizes of several positions on one shared basis: risk when every position has
// a risk amount, else notional for all of them.
function comparableSizes(positions) {
  const risks = positions.map(riskSize);
  return risks.every(risk => risk > 0) ? risks : positions.map(notionalSize);
}

// Percent by which `candidate` is larger (positive) or smaller (negative) than
// `trigger`. 0 when either size is unknown.
function sizeChangePercent(trigger, candidate) {
  const [triggerSize, candidateSize] = comparableSizes([trigger, candidate]);
  if (!(triggerSize > 0) || !(candidateSize > 0)) return 0;
  return ((candidateSize - triggerSize) / triggerSize) * 100;
}

function riskBasisForPosition(position) {
  return position?.position_risk || {
    amount: positionSize(position),
    basis: 'position_size',
    confidence: 'low',
    is_estimated: true,
    is_approximate: true
  };
}

function canUseRiskForCrossSymbolEscalation(triggerRiskBasis, candidateRiskBasis) {
  return [triggerRiskBasis, candidateRiskBasis].every(risk => {
    if (!risk) return false;
    if (risk.is_approximate === true) return false;
    if (risk.confidence === 'low') return false;
    return Number.isFinite(parseFloat(risk.amount)) && parseFloat(risk.amount) > 0;
  });
}

// Conservative account estimate: the smaller of max position x 10 and
// average position x 50, by notional. Needs five positions.
function estimateAccountSize(positions) {
  if (!Array.isArray(positions) || positions.length < MIN_POSITIONS_FOR_ACCOUNT_ESTIMATE) {
    return null;
  }

  const sizes = positions.map(notionalSize).filter(size => size > 0);
  if (sizes.length < MIN_POSITIONS_FOR_ACCOUNT_ESTIMATE) return null;
  const maxSize = Math.max(...sizes);
  const avgSize = sizes.reduce((sum, size) => sum + size, 0) / sizes.length;
  return Math.min(maxSize * 10, avgSize * 50);
}

function isSignificantLoss(position, accountSize, rule) {
  const pnl = toNumber(position?.pnl);
  if (!(pnl < 0)) return false;
  const lossAmount = Math.abs(pnl);
  if (lossAmount >= rule.minLossDollars) return true;
  return Boolean(accountSize) && lossAmount >= (accountSize * rule.triggerLossPercent / 100);
}

// Whether the re-entries after one loss look like a reaction to it.
function followUpLooksReactive(trigger, revengeTrades) {
  const changes = revengeTrades.map(trade => trade.size_change_percent ?? sizeChangePercent(trigger, trade.position || trade));
  const triggerLoss = Math.abs(toNumber(trigger.pnl));

  const sizedUp = Math.max(...changes) > SIZE_INCREASE_PERCENT;
  const repeatedWithEscalation = revengeTrades.length >= 2 &&
    changes.some(change => change > (SIZE_ESCALATION_RATIO - 1) * 100);
  const sameSymbolAfterLargeLoss = triggerLoss > SAME_SYMBOL_LOSS_DOLLARS &&
    revengeTrades.some(trade => trade.is_same_symbol === true);

  return sizedUp || repeatedWithEscalation || sameSymbolAfterLargeLoss;
}

function sortByEntry(positions) {
  return positions
    .map((position, index) => ({ position, index, time: toTime(position?.entry_time) }))
    .sort((a, b) => {
      const aTime = Number.isFinite(a.time) ? a.time : 0;
      const bTime = Number.isFinite(b.time) ? b.time : 0;
      return (aTime - bTime) || (a.index - b.index);
    })
    .map(item => item.position);
}

/**
 * Find revenge events in completed positions.
 *
 * @param {Array} positions completed positions (BehavioralAnalysisPositionService shape)
 * @param {Object} options
 * @param {string} options.sensitivity user's revenge sensitivity (low|medium|high)
 * @param {Map} [options.industryMap] upper-case symbol -> Finnhub industry
 * @param {number|null} [options.accountSize] override the estimate from `positions`
 * @returns {Array} events, one per triggering loss, each with its revenge trades
 */
function detectRevengeEvents(positions, { sensitivity = 'medium', industryMap = new Map(), accountSize } = {}) {
  const rule = getRevengeRule(sensitivity);
  const ordered = sortByEntry(Array.isArray(positions) ? positions : []);
  const estimate = accountSize !== undefined ? accountSize : estimateAccountSize(ordered);
  const maxWindowMs = Math.max(rule.sameSymbolMinutes, rule.sameIndustryMinutes) * 60 * 1000;
  const events = [];

  for (let i = 0; i < ordered.length; i++) {
    const trigger = ordered[i];
    if (!isSignificantLoss(trigger, estimate, rule)) continue;

    const triggerExitMs = toTime(trigger.exit_time);
    if (!Number.isFinite(triggerExitMs)) continue;

    const triggerSymbol = symbolOf(trigger);
    const triggerIndustry = industryMap.get(triggerSymbol) || null;
    const triggerRiskBasis = riskBasisForPosition(trigger);
    const windowEndMs = triggerExitMs + maxWindowMs;
    const revengeTrades = [];
    let totalRevengePnl = 0;
    let maxPositionIncrease = 0;
    let earliestMs = null;
    let latestMs = null;

    for (let j = i + 1; j < ordered.length; j++) {
      const candidate = ordered[j];
      const entryMs = toTime(candidate.entry_time);
      if (entryMs > windowEndMs) break;
      if (!(entryMs > triggerExitMs)) continue;

      const candidateSymbol = symbolOf(candidate);
      const candidateIndustry = industryMap.get(candidateSymbol) || null;
      const minutesAfter = (entryMs - triggerExitMs) / (60 * 1000);
      const isSameSymbol = candidateSymbol === triggerSymbol;
      const isSameIndustry = Boolean(triggerIndustry && candidateIndustry && triggerIndustry === candidateIndustry);
      const crossSymbolQualifier = !isSameSymbol && isSameIndustry ? 'same_sector' : null;

      const admitted = isSameSymbol
        ? minutesAfter <= rule.sameSymbolMinutes
        : minutesAfter <= rule.sameIndustryMinutes && Boolean(crossSymbolQualifier);
      if (!admitted) continue;

      const changePercent = sizeChangePercent(trigger, candidate);
      const candidateRiskBasis = riskBasisForPosition(candidate);
      const riskEscalationEligible = canUseRiskForCrossSymbolEscalation(triggerRiskBasis, candidateRiskBasis);
      const pnl = parseFloat(candidate.pnl || 0);
      totalRevengePnl += pnl;

      revengeTrades.push({
        id: candidate.id,
        position: candidate,
        symbol: candidate.symbol,
        is_same_symbol: isSameSymbol,
        cross_symbol_qualifier: crossSymbolQualifier,
        trigger_industry: triggerIndustry,
        revenge_industry: candidateIndustry,
        window_minutes: isSameSymbol ? rule.sameSymbolMinutes : rule.sameIndustryMinutes,
        minutes_after_loss: minutesAfter,
        position_size: positionSize(candidate),
        size_change_percent: changePercent,
        position_risk: candidateRiskBasis,
        risk_escalation_eligible: riskEscalationEligible,
        risk_escalation_detected: riskEscalationEligible && 1 + changePercent / 100 >= SIZE_ESCALATION_RATIO,
        pnl,
        position_key: candidate.position_key,
        position_group_id: candidate.position_group_id,
        position_grouped: candidate.position_grouped,
        leg_count: candidate.leg_count,
        group_detected_strategy: candidate.group_detected_strategy,
        trade_ids: candidate.trade_ids
      });

      if (earliestMs === null || entryMs < earliestMs) earliestMs = entryMs;
      if (latestMs === null || entryMs > latestMs) latestMs = entryMs;

      // Sizing down is not an increase, so it leaves this at 0.
      maxPositionIncrease = Math.max(maxPositionIncrease, changePercent);
    }

    if (revengeTrades.length === 0 || earliestMs === null) continue;
    if (!followUpLooksReactive(trigger, revengeTrades)) continue;

    events.push({
      trigger,
      triggerLoss: Math.abs(toNumber(trigger.pnl)),
      triggerExitTime: new Date(triggerExitMs),
      triggerRiskBasis,
      revengeTrades,
      totalRevengePnl,
      maxPositionIncrease,
      earliestRevengeTime: new Date(earliestMs),
      latestRevengeTime: new Date(latestMs),
      timeWindowMinutes: Math.round((latestMs - triggerExitMs) / (60 * 1000))
    });
  }

  return events;
}

// Distinct revenge positions across events (one position can follow two
// losses). Keyed by position id.
function revengePositions(events) {
  const byId = new Map();
  for (const event of events || []) {
    for (const trade of event.revengeTrades) {
      const key = String(trade.id);
      const existing = byId.get(key);
      if (existing) {
        existing.triggerIds.push(event.trigger.id);
      } else {
        byId.set(key, { ...trade, triggerIds: [event.trigger.id] });
      }
    }
  }
  return byId;
}

function positionTradeIds(position) {
  const ids = Array.isArray(position?.trade_ids) && position.trade_ids.length > 0
    ? position.trade_ids
    : [position?.id];
  return ids.filter(Boolean).map(String);
}

/**
 * Check a trade being entered against earlier positions. Looks backward
 * only: positions entered after the draft are ignored.
 *
 * @param {Array} priorPositions completed positions for the user
 * @param {Object} draft position-shaped draft (id, symbol, entry_time, position_size, ...)
 * @returns {{isRevengeTrade:boolean, event:Object|null, entry:Object|null}}
 */
function checkDraftEntry(priorPositions, draft, options = {}) {
  const draftEntryMs = toTime(draft?.entry_time);
  if (!Number.isFinite(draftEntryMs)) {
    return { isRevengeTrade: false, event: null, entry: null };
  }

  const earlier = (priorPositions || []).filter(position => {
    const entryMs = toTime(position.entry_time);
    return Number.isFinite(entryMs) && entryMs <= draftEntryMs && String(position.id) !== String(draft.id);
  });
  const draftPosition = { ...draft, pnl: 0, exit_time: null };
  const events = detectRevengeEvents([...earlier, draftPosition], options);

  for (const event of events) {
    const entry = event.revengeTrades.find(trade => String(trade.id) === String(draft.id));
    if (entry) return { isRevengeTrade: true, event, entry };
  }
  return { isRevengeTrade: false, event: null, entry: null };
}

module.exports = {
  REVENGE_CALCULATION_VERSION,
  REVENGE_RULES,
  SIZE_INCREASE_PERCENT,
  SIZE_ESCALATION_RATIO,
  SAME_SYMBOL_LOSS_DOLLARS,
  canonicalEventSql,
  distinctRevengePnlSql,
  normalizeSensitivity,
  getRevengeRule,
  describeRevengeRule,
  positionSize,
  comparableSizes,
  sizeChangePercent,
  riskBasisForPosition,
  canUseRiskForCrossSymbolEscalation,
  estimateAccountSize,
  isSignificantLoss,
  followUpLooksReactive,
  detectRevengeEvents,
  revengePositions,
  positionTradeIds,
  checkDraftEntry
};
