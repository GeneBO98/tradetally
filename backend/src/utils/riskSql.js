// SQL for stop-derived dollar risk and for the R of a multi-leg position.
// See docs/R_VALUE_CALCULATIONS.md, "Whole-Trade Position Grouping".
const tradeMultiplierSql = require('./tradeMultiplierSql');

function riskPerUnitSql(alias) {
  return `CASE
    WHEN LOWER(${alias}.side) IN ('long', 'buy')
      AND ${alias}.entry_price IS NOT NULL
      AND ${alias}.stop_loss IS NOT NULL
      AND ${alias}.stop_loss < ${alias}.entry_price
      THEN ${alias}.entry_price - ${alias}.stop_loss
    WHEN LOWER(${alias}.side) IN ('short', 'sell')
      AND ${alias}.entry_price IS NOT NULL
      AND ${alias}.stop_loss IS NOT NULL
      AND ${alias}.stop_loss > ${alias}.entry_price
      THEN ${alias}.stop_loss - ${alias}.entry_price
    ELSE NULL
  END`;
}

function riskAmountSql(alias) {
  return `((${riskPerUnitSql(alias)}) * ${alias}.quantity * (${tradeMultiplierSql(alias)}))`;
}

// Aggregate: one position's R from its legs' P&L. Legs are combined in dollars
// over the position's total risk, so the R has the sign of the P&L. Adding up
// leg Rs lets a leg that risked a few dollars outweigh the rest.
// `dollarRisk` (a validated number, never raw input) is the user's default
// risk. It stands in for a stop that no longer defines risk, and is a single
// unit for the whole position when no leg has a usable stop. Legs without any
// stop are left out when another leg has a usable one.
function positionRSql(alias, dollarRisk = null) {
  const pnl = `${alias}.pnl`;
  const risk = `NULLIF(${riskAmountSql(alias)}, 0)`;
  if (!dollarRisk) {
    return `(SUM(${pnl}) FILTER (WHERE ${risk} IS NOT NULL) / SUM(${risk}) FILTER (WHERE ${pnl} IS NOT NULL))`;
  }
  const with_stop = `FILTER (WHERE ${alias}.stop_loss IS NOT NULL)`;
  return `CASE
    WHEN COUNT(${risk}) = 0 THEN SUM(${pnl}) / ${dollarRisk}
    ELSE SUM(${pnl}) ${with_stop} / SUM(COALESCE(${risk}, ${dollarRisk})) ${with_stop}
  END`;
}

// Aggregate: the same combination for stored leg R values. Falls back to the
// plain sum only when no leg has a stop-derived risk to weight by.
function weightedRSql(r, risk) {
  const known = `FILTER (WHERE ${r} IS NOT NULL AND ${risk} > 0)`;
  return `COALESCE(SUM(${r} * ${risk}) ${known} / SUM(${risk}) ${known}, SUM(${r}))`;
}

module.exports = { riskPerUnitSql, riskAmountSql, positionRSql, weightedRSql };
