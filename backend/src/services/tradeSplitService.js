const db = require('../config/database');
const Trade = require('../models/Trade');
const AppError = require('../utils/AppError');
const { computeTradePnl, partitionClosedFills } = require('./pnlEngine');

// An exchange rate alone does not imply USD storage. Only import-converted
// positions carry the pre-conversion amounts. Rebuild them per matched lot.
function originalAmounts(trade, aggregate) {
  if (trade.original_entry_price_currency == null && trade.original_exit_price_currency == null &&
      trade.original_pnl_currency == null) return {};

  const rate = Number(trade.exchange_rate);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new AppError(400, { error: 'Cannot split a converted trade without a valid exchange rate' });
  }
  return {
    original_entry_price_currency: aggregate.entry_price / rate,
    original_exit_price_currency: aggregate.exit_price / rate,
    original_commission_currency: aggregate.commission / rate,
    original_fees_currency: aggregate.fees / rate,
    original_pnl_currency: aggregate.pnl / rate
  };
}

function splitPlan(trade, indices) {
  const executions = typeof trade.executions === 'string' ? JSON.parse(trade.executions) : trade.executions;
  if (!Array.isArray(executions) || executions.length < 2) {
    throw new AppError(400, { error: 'Trade must have 2 or more executions to split' });
  }
  if (trade.exit_price == null || !trade.exit_time) {
    throw new AppError(400, { error: 'Only closed trades with an exit price and time can be split' });
  }
  if (indices != null && !Array.isArray(indices)) {
    throw new AppError(400, { error: 'Execution indices must be an array' });
  }
  const parts = executions.every(Boolean) && partitionClosedFills(trade, executions);
  if (!parts) {
    throw new AppError(400, { error: 'Trade must have balanced entry and exit fills to split' });
  }
  const selected = new Set(indices?.length ? indices : parts.map(part => part.index));
  const split = parts.filter(part => selected.has(part.index));
  if (selected.size !== split.length) {
    throw new AppError(400, { error: 'Only entry fill indices can be split' });
  }
  const remaining = parts.filter(part => !selected.has(part.index)).flatMap(part => part.fills);
  return { split, remaining };
}

async function splitTrade(id, user_id, indices) {
  const after_commit = [];
  const result = await db.withTransaction(async client => {
    // Serialize competing splits and check ownership before reading any fills.
    const { rows: [trade] } = await client.query(`
      SELECT t.*, COALESCE(u.timezone, 'UTC') AS timezone
      FROM trades t JOIN users u ON u.id = t.user_id
      WHERE t.id = $1 AND t.user_id = $2 FOR UPDATE OF t
    `, [id, user_id]);
    if (!trade) throw new AppError(404, { error: 'Trade not found or access denied' });

    const { split, remaining } = splitPlan(trade, indices);
    const options = {
      client, after_commit, split_source: trade,
      skipAchievements: true, skipApiCalls: true, skipOptionGrouping: true
    };
    const summarize = executions => computeTradePnl({
      side: trade.side, executions, instrumentType: trade.instrument_type,
      contractSize: trade.contract_size, pointValue: trade.point_value, timezone: trade.timezone
    }).aggregate;
    const new_trade_ids = [];
    for (const { fills } of split) {
      const aggregate = summarize(fills);
      const created = await Trade.create(user_id, {
        symbol: trade.symbol,
        side: trade.side,
        broker: trade.broker,
        strategy: trade.strategy,
        setup: trade.setup,
        tags: trade.tags,
        instrumentType: trade.instrument_type || 'stock',
        strikePrice: trade.strike_price,
        expirationDate: trade.expiration_date,
        optionType: trade.option_type,
        contractSize: trade.contract_size,
        underlyingSymbol: trade.underlying_symbol,
        contractMonth: trade.contract_month,
        contractYear: trade.contract_year,
        tickSize: trade.tick_size,
        pointValue: trade.point_value,
        underlyingAsset: trade.underlying_asset,
        account_identifier: trade.account_identifier,
        conid: trade.conid,
        brokerConnectionId: trade.broker_connection_id,
        stopLoss: trade.stop_loss,
        takeProfit: trade.take_profit,
        original_currency: trade.original_currency,
        exchange_rate: trade.exchange_rate,
        ...originalAmounts(trade, aggregate),
        entryTime: aggregate.entry_time || trade.entry_time,
        exitTime: aggregate.exit_time || trade.exit_time,
        entryPrice: aggregate.entry_price,
        exitPrice: aggregate.exit_price,
        quantity: aggregate.quantity,
        commission: aggregate.commission,
        fees: aggregate.fees,
        executions: fills
      }, options);
      new_trade_ids.push(created.id);
    }

    // Matched fills already include their share of the charges. Do not apply
    // the full position's fees again when the retained lot has no charges.
    const original = remaining.length
      ? await Trade.update(id, user_id, {
        executions: remaining, fees: 0, commission: 0,
        ...originalAmounts(trade, summarize(remaining))
      }, options)
      : await Trade.delete(id, user_id, options);
    if (!original) throw new AppError(409, { error: 'Trade changed during split' });
    return { new_trade_ids, original_trade_updated: remaining.length > 0 };
  });

  for (const enrich of after_commit) await enrich();
  return result;
}

module.exports = splitTrade;
