const tradeMultiplierSql = require('./tradeMultiplierSql');
const { hasOwnQuoteSql } = require('./ownQuote');

// Keep this in sync with pnlEngine.remaining_quantity. Aggregate fills once per
// open long so a closed lot cannot cancel another lot in the same symbol.
function openLongTradesSql(account_filter = '') {
  return openTradesSql(account_filter, false);
}

function openTradesSql(account_filter = '', include_shorts = true) {
  return `WITH trade_executions AS (
    SELECT t.symbol, t.quantity AS trade_quantity, t.entry_price, t.entry_time,
      t.account_identifier, t.broker, t.instrument_type, t.contract_size,
      t.side, t.stop_loss, t.strategy, t.original_currency, t.exchange_rate, t.original_entry_price_currency,
      ${tradeMultiplierSql('t')} AS cost_multiplier,
      ${hasOwnQuoteSql('t')} AS has_own_quote,
      CASE WHEN fills.has_entry THEN GREATEST(fills.balance, 0)
           ELSE ABS(t.quantity) END AS net_position,
      COALESCE(fills.volume, ABS(t.quantity)) AS shares_traded
    FROM trades t
    LEFT JOIN LATERAL (
      SELECT BOOL_OR(direction >= 0) AS has_entry, SUM(direction * size) AS balance,
             SUM(size) AS volume
      FROM (
        SELECT size, CASE
          WHEN action ~ '\\m(buy|bot)\\M' THEN CASE WHEN t.side = 'short' THEN -1 ELSE 1 END
          WHEN action ~ '\\m(sell|sold|sld)\\M' THEN CASE WHEN t.side = 'short' THEN 1 ELSE -1 END
          WHEN leg = 'entry' THEN 1
          WHEN leg = 'exit' THEN -1
          WHEN has_start THEN CASE WHEN has_end THEN 0 ELSE 1 END
          WHEN action IN ('long','short') THEN CASE WHEN action = t.side THEN 1 ELSE -1 END
          WHEN action = 'cover' OR has_end THEN -1
        END AS direction
        FROM (
          SELECT CASE WHEN TRIM(e->>'quantity') ~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$'
            THEN ROUND(ABS((e->>'quantity')::numeric), 8) END AS size,
            TRANSLATE(LOWER(TRIM(COALESCE(NULLIF(e->>'action',''), e->>'side', ''))), '_-', '  ') AS action,
            LOWER(e->>'type') AS leg,
            COALESCE(e->>'entry_price', e->>'entryPrice', e->>'entry_time', e->>'entryTime') IS NOT NULL AS has_start,
            NULLIF(COALESCE(e->>'exit_price', e->>'exitPrice', e->>'exit_time', e->>'exitTime'), '') IS NOT NULL AS has_end
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.executions) = 'array'
            THEN t.executions ELSE '[]'::jsonb END) e
        ) legs WHERE size > 0
      ) quantities
    ) fills ON TRUE
    WHERE t.user_id = $1 AND ${include_shorts ? "t.side IN ('long','short')" : "t.side = 'long'"} AND t.entry_price IS NOT NULL
      AND t.exit_price IS NULL AND t.exit_time IS NULL ${account_filter}
  )`;
}

module.exports = openLongTradesSql;
module.exports.openTradesSql = openTradesSql;
