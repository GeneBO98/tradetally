const { parseQuantity, cleanString, parseNumeric, parseDate } = require('../shared');
const { isNewestFirst } = require('../rowOrder');

function buildOccOptionSymbol(underlying, expiry, optionType, strike) {
  const cleanUnderlying = cleanString(underlying).replace(/[^A-Z0-9.]/gi, '').toUpperCase();
  const cleanExpiry = cleanString(expiry).replace(/\D/g, '');
  const typeCode = cleanString(optionType).toUpperCase().startsWith('C') ? 'C' : 'P';
  const strikeValue = parseNumeric(strike, NaN);

  if (!cleanUnderlying || cleanExpiry.length !== 6 || !Number.isFinite(strikeValue)) {
    return null;
  }

  const strikeCode = String(Math.round(strikeValue * 1000)).padStart(8, '0');
  return `${cleanUnderlying}${cleanExpiry}${typeCode}${strikeCode}`;
}

function normalizeEtradeSymbol(record) {
  const description = cleanString(record.Description || record.description);
  const optionMatch = description.match(
    /^(PUT|CALL)\s+([A-Z0-9.]+)\s+(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+([\d.]+)/i
  );

  if (!optionMatch) {
    return cleanString(record.Symbol || record.symbol);
  }

  const [, optionType, underlying, month, day, rawYear, strike] = optionMatch;
  const year = rawYear.length === 2 ? rawYear : rawYear.slice(-2);
  const expiry = `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}`;
  return buildOccOptionSymbol(underlying, expiry, optionType, strike) || underlying;
}

function normalizeFidelitySymbol(record) {
  const rawSymbol = cleanString(record.Symbol || record.symbol).replace(/^[-+\s]+/, '');
  const compactOptionMatch = rawSymbol.match(/^([A-Z0-9.]+)(\d{6})([CP])(\d+(?:\.\d+)?)$/i);

  if (!compactOptionMatch) {
    return rawSymbol;
  }

  const [, underlying, expiry, optionType, strike] = compactOptionMatch;
  return buildOccOptionSymbol(underlying, expiry, optionType, strike) || rawSymbol;
}

function normalizeFidelityRunDate(value) {
  const rawDate = cleanString(value);
  const usDateMatch = rawDate.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (!usDateMatch) return rawDate;

  const [, month, day, year] = usDateMatch;
  return `${month.padStart(2, '0')}/${day.padStart(2, '0')}/${year}`;
}

function normalizeEtradeRecord(record) {
  const activityType = cleanString(
    record['Activity Type'] || record['Transaction Type'] || record.action || record.Action
  );
  const rawQuantity = parseQuantity(record['Quantity #'] ?? record.Quantity ?? record.quantity);
  const activityLower = activityType.toLowerCase();
  let side = null;

  if (activityLower.includes('bought') || activityLower.includes('buy')) {
    side = 'Buy';
  } else if (activityLower.includes('sold') || activityLower.includes('sell')) {
    side = 'Sell';
  } else if (activityLower.includes('expired')) {
    side = rawQuantity < 0 ? 'Sell' : 'Buy';
  }

  if (!side) return null;

  const isExpiration = activityLower.includes('expired');
  return {
    Symbol: normalizeEtradeSymbol(record),
    'Trade Date': record['Activity/Trade Date'] || record['Transaction Date'],
    Side: side,
    Quantity: Math.abs(rawQuantity),
    Price: parseNumeric(record['Price $'] ?? record.Price ?? record.price, 0),
    Commission: Math.abs(parseNumeric(record.Commission, 0)),
    Fees: Math.abs(parseNumeric(record.Fees, 0)),
    Description: record.Description || activityType,
    Broker: 'etrade',
    _allow_zero_price: isExpiration
  };
}

// This edited account-history layout was captured in September import
// diagnostics. Keep its ambiguous headers and US dates scoped to this format.
function hasEditedOptionTransactionHeaders(headers = []) {
  return ['Date', 'Ticker Action', 'Companu', 'Description', 'Quantity', 'Price', 'Comm', 'Total Amt']
    .every(header => headers.includes(header));
}

function normalizeEditedOptionTransactionRecord(record) {
  const action = cleanString(record['Ticker Action']);
  if (!/^(buy|sell)(?: to (open|close))?$/i.test(action)) return null;

  const rawSymbol = cleanString(record.Companu);
  const option = rawSymbol.match(/^([A-Z0-9.]+)\s+(\d{2})\/(\d{2})\/(\d{4})\s+(\d+(?:\.\d+)?)\s+([CP])$/i);
  const symbol = option
    ? buildOccOptionSymbol(option[1], `${option[4].slice(-2)}${option[2]}${option[3]}`, option[6], option[5])
    : rawSymbol;
  const date = cleanString(record.Date).replace(/^(\d{2})-(\d{2})-(\d{2})$/, '20$3-$1-$2');
  return { ...record, Symbol: symbol, Action: action, 'Trade Date': date, Commission: record.Comm };
}

function normalizeFidelityRecord(record) {
  const action = cleanString(record.Action || record.action);
  const actionLower = action.toLowerCase();
  const side = actionLower.includes('you bought') || actionLower.includes('bought')
    ? 'Buy'
    : actionLower.includes('you sold') || actionLower.includes('sold')
      ? 'Sell'
      : null;

  if (!side) return null;

  return {
    Symbol: normalizeFidelitySymbol(record),
    'Trade Date': normalizeFidelityRunDate(record['Run Date']),
    Side: side,
    Quantity: Math.abs(parseQuantity(record.Quantity)),
    Price: parseNumeric(record['Price ($)'] ?? record.Price, 0),
    Commission: Math.abs(parseNumeric(record['Commission ($)'] ?? record.Commission, 0)),
    Fees: Math.abs(parseNumeric(record['Fees ($)'] ?? record.Fees, 0)),
    Description: record.Description || action,
    Account: record['Account Number'] || record.Account,
    Broker: 'fidelity'
  };
}

function normalizeProjectXOrderRecord(record) {
  const isOrderHistoryExport = record.ContractName !== undefined || record.ExecutePrice !== undefined;
  const status = cleanString(record.Status).toLowerCase();

  if (isOrderHistoryExport && status !== 'filled') return null;

  const rawQuantity = parseQuantity(isOrderHistoryExport ? record.Size : record.qty_done);
  const price = parseNumeric(isOrderHistoryExport ? record.ExecutePrice : record.price_done, NaN);
  const rawSymbol = cleanString(
    isOrderHistoryExport ? record.ContractName : (record.trading_symbol || record.symbol)
  );
  const filledAt = isOrderHistoryExport
    ? record.FilledAt
    : (record.last_time || record.order_date || record.formattedDate);
  const rawSide = cleanString(record.Side).toLowerCase();
  const side = isOrderHistoryExport
    ? (rawSide === 'bid' || rawSide === 'buy'
        ? 'Buy'
        : rawSide === 'ask' || rawSide === 'sell'
          ? 'Sell'
          : null)
    : (rawQuantity < 0 ? 'Sell' : 'Buy');

  if (!rawQuantity || !Number.isFinite(price) || price <= 0 || !rawSymbol || !filledAt || !side) {
    return null;
  }

  const symbol = rawSymbol.includes('.') ? rawSymbol.split('.').pop() : rawSymbol;

  return {
    Symbol: symbol,
    'Trade Date': filledAt,
    Side: side,
    Quantity: Math.abs(rawQuantity),
    Price: price,
    Account: isOrderHistoryExport ? record.AccountName : (record.account || record.account_id),
    'Order ID': isOrderHistoryExport
      ? (record.PlatformOrderId || record.ExchangeOrderId || record.Id)
      : record.order_id,
    Description: isOrderHistoryExport
      ? [record.PositionDisposition, record.Type].filter(Boolean).join(' ')
      : '',
    Broker: 'projectx',
    _position_disposition: isOrderHistoryExport ? record.PositionDisposition : null
  };
}

function getIgnoredProjectXOrderReason(record) {
  const status = cleanString(record.Status).toLowerCase();
  if (!status) return 'Non-trade or unfilled account activity row';
  if (status === 'rejected') return 'Rejected order';
  if (status === 'cancelled' || status === 'canceled') return 'Cancelled order (not executed)';
  if (status !== 'filled') return `Order not filled (status: ${record.Status})`;
  return 'Missing executed symbol, side, quantity, price, or fill time';
}

// Wealthsimple activities export. `direction` is the position direction
// (LONG/SHORT), not the fill side; the fill side lives in activity_sub_type.
// Option unit_price is quoted per contract, so convert it to per-share.
function normalizeWealthsimpleRecord(record) {
  const activityType = cleanString(record.activity_type).toLowerCase();
  if (activityType !== 'trade') return null;

  const subType = cleanString(record.activity_sub_type).toUpperCase();
  const side = subType.startsWith('BUY') ? 'Buy' : subType.startsWith('SELL') ? 'Sell' : null;
  if (!side) return null;

  const rawSymbol = cleanString(record.symbol);
  const occMatch = rawSymbol.replace(/\s+/g, ' ').match(/^([A-Z0-9.]+)\s*(\d{6})([CP])(\d{8})$/i);
  const isOption = Boolean(occMatch);
  const symbol = isOption
    ? `${occMatch[1].toUpperCase()}${occMatch[2]}${occMatch[3].toUpperCase()}${occMatch[4]}`
    : rawSymbol;
  const unitPrice = parseNumeric(record.unit_price, 0);
  const date = cleanString(record.effective_date || record.transaction_date);
  const time = cleanString(record.effective_time);

  return {
    Symbol: symbol,
    'Trade Date': time ? `${date} ${time}` : date,
    Side: side,
    Quantity: Math.abs(parseQuantity(record.quantity)),
    Price: isOption ? unitPrice / 100 : unitPrice,
    Commission: Math.abs(parseNumeric(record.commission, 0)),
    Fees: 0,
    Currency: cleanString(record.currency) || 'USD',
    Description: record.description || '',
    Broker: 'wealthsimple'
  };
}

// These account histories carry dates without times.
const DATE_ONLY_BROKERS = new Set(['etrade', 'fidelity']);

function positionEffect(row, action) {
  if (/opening|to open|short sale|sold short/.test(action)) return 'open';
  if (/closing|to close|cover/.test(action)) return 'close';
  return row.Side === 'Buy' ? 'open' : 'close';
}

function normalizeSupportedBrokerRows(records, broker) {
  const normalizers = {
    etrade: normalizeEtradeRecord,
    fidelity: normalizeFidelityRecord,
    wealthsimple: normalizeWealthsimpleRecord,
    projectx_orders: normalizeProjectXOrderRecord
  };
  const normalizer = normalizers[broker];
  if (!normalizer) return { records, ignored: [] };

  const normalized = [];
  const actions = new Map();
  const ignored = [];
  records.forEach((record, index) => {
    const row = normalizer(record);
    if (row && row.Symbol && row.Quantity > 0) {
      normalized.push(row);
      actions.set(row, cleanString(record.Action || record.action || record['Activity Type'] || record['Transaction Type']).toLowerCase());
    } else {
      const reason = broker === 'projectx_orders'
        ? getIgnoredProjectXOrderReason(record)
        : 'Non-trade or unfilled account activity row';
      ignored.push({ row: index + 1, reason });
    }
  });

  if (DATE_ONLY_BROKERS.has(broker) && isNewestFirst(normalized.map(row => ({
    date: parseDate(row['Trade Date']),
    key: `${row.Account || ''}|${row.Symbol}`,
    effect: positionEffect(row, actions.get(row))
  })))) {
    normalized.reverse();
  }

  return { records: normalized, ignored };
}

module.exports = {
  buildOccOptionSymbol,
  hasEditedOptionTransactionHeaders,
  normalizeEditedOptionTransactionRecord,
  normalizeEtradeRecord,
  normalizeFidelityRecord,
  normalizeFidelityRunDate,
  normalizeProjectXOrderRecord,
  normalizeSupportedBrokerRows,
  normalizeWealthsimpleRecord
};
