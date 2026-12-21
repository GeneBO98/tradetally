const currencyConverter = require('../currencyConverter');

const CURRENCY_FIELDS = ['currency', 'curr', 'ccy'];
const SYMBOL_FIELDS = new Set(['symbol', 'ticker', 'stock', 'underlying symbol', 'underlyingsymbol', 'instrument', 'contract']);

function normalizeCurrency(value) {
  const code = String(value ?? '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/** Currency named on one CSV row, or null. */
function readRecordCurrency(record) {
  for (const field of Object.keys(record || {})) {
    const name = field.toLowerCase().trim();
    if (!CURRENCY_FIELDS.some(pattern => name.includes(pattern))) continue;
    const currency = normalizeCurrency(record[field]);
    if (currency) return currency;
  }
  return null;
}

/**
 * Currency of trades whose parser did not carry it over from the row. A trade
 * can span several rows, so its position in the list says nothing about which
 * row it came from: match on symbol, or use the only currency in the file.
 */
function createCurrencyLookup(records = []) {
  const by_symbol = new Map();
  const all = new Set();
  for (const record of records) {
    const currency = readRecordCurrency(record);
    if (!currency) continue;
    all.add(currency);
    for (const field of Object.keys(record)) {
      if (!SYMBOL_FIELDS.has(field.toLowerCase().trim())) continue;
      const symbol = String(record[field] || '').trim().toUpperCase();
      if (!symbol) continue;
      if (!by_symbol.has(symbol)) by_symbol.set(symbol, new Set());
      by_symbol.get(symbol).add(currency);
    }
  }
  return trade => {
    const candidates = by_symbol.get(String(trade.symbol || '').toUpperCase()) || all;
    return candidates.size === 1 ? [...candidates][0] : null;
  };
}

/**
 * Convert parsed trades to USD, each one once. Rows the row-by-row parser has
 * already converted carry an exchangeRate and are left alone.
 */
async function convertImportedTrades(trades, context = {}, { logger = null, warnings = [] } = {}) {
  const convert_file = Boolean(context.hasCurrencyColumn && context.currencyRecords);
  const needs_conversion = trade => trade.currencyConversionRequired &&
    (trade.originalCurrency || trade.original_currency);
  if (!convert_file && !trades.some(needs_conversion)) return trades;

  const lookup = createCurrencyLookup(convert_file ? context.currencyRecords : []);
  const converted = [];
  for (const trade of trades) {
    if ((trade.exchangeRate ?? trade.exchange_rate) != null) {
      converted.push(trade);
      continue;
    }

    const inferred = needs_conversion(trade) || null;
    const currency = normalizeCurrency(inferred) || (convert_file
      ? normalizeCurrency(trade.originalCurrency || trade.original_currency || trade.currency) || lookup(trade)
      : 'USD');
    if (!currency) {
      warnings.push(`The currency of ${trade.symbol} could not be matched to a row, so it was imported without conversion.`);
    }
    if (!currency || currency === 'USD') {
      converted.push(trade);
      continue;
    }

    try {
      // Forex P&L becomes real on the exit, so cross-currency P&L uses that
      // day's rate. Explicit CSV currencies keep the trade-date rate.
      const entry_date = trade.tradeDate || trade.entryTime?.split('T')[0];
      const date = inferred ? (trade.exitTime?.split('T')[0] || entry_date) : entry_date;
      const result = await currencyConverter.convertTradeToUSD(trade, currency, date);
      converted.push(result);
      logger?.logImport?.(`[CURRENCY] Converted ${trade.symbol}: ${currency} to USD (rate: ${result.exchangeRate})`);
    } catch (error) {
      logger?.logImport?.(`[CURRENCY] Failed to convert ${trade.symbol}: ${error.message}`);
      warnings.push(`${trade.symbol} was imported in ${currency} because no exchange rate was available.`);
      // Say which currency the amounts are in, so they are not read as dollars.
      converted.push({ ...trade, originalCurrency: currency });
    }
  }
  return converted;
}

/**
 * Flag the fills of a trade whose amounts an earlier import converted to USD.
 * New fills added to it are still in the file's currency.
 */
function markConvertedExecutions(row, executions) {
  if (row.original_entry_price_currency == null || !Array.isArray(executions)) return executions;
  return executions.map(execution => (execution ? { ...execution, converted_to_usd: true } : execution));
}

module.exports = { convertImportedTrades, markConvertedExecutions, createCurrencyLookup, normalizeCurrency, readRecordCurrency };
