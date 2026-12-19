// Client-side broker detection for the Import page. It decides what the
// pre-import check shows and whether the column mapper opens before upload,
// so it must agree with the backend's detectBrokerFormat
// (backend/src/utils/csv/detect.js). When it cannot tell, ImportView asks the
// backend, which has the final say.

export function detectBrokerFromHeaders(headers) {
  if (!headers || headers.length === 0) return false

  const lowerHeaders = headers.map(h => h.toLowerCase())
  const headersStr = lowerHeaders.join(',')

  if (headersStr.includes('activitytype') && headersStr.includes('datetime') &&
      headersStr.includes('transdatetime') && headersStr.includes('fillprice') &&
      headersStr.includes('filledquantity') && headersStr.includes('fillexecutionserviceid') &&
      headersStr.includes('positionquantity')) {
    return 'sierrachart'
  }

  // ThinkorSwim detection
  if (headersStr.includes('date') && headersStr.includes('time') && headersStr.includes('type') &&
      headersStr.includes('ref #') && headersStr.includes('description')) {
    return 'thinkorswim'
  }

  // AvaTrade detection (German-language order export)
  if (headersStr.includes('seite') && headersStr.includes('erfüllungsmenge') &&
      headersStr.includes('order-nummer') && headersStr.includes('platzierungszeit')) {
    return 'avatrade'
  }

  // TradingView detection
  if (headersStr.includes('symbol') && headersStr.includes('side') &&
      headersStr.includes('fill price') && headersStr.includes('status') &&
      headersStr.includes('order id') && headersStr.includes('leverage')) {
    return 'tradingview'
  }

  // Lightspeed detection
  if ((headersStr.includes('trade number') || headersStr.includes('sequence number')) &&
      (headersStr.includes('execution time') || headersStr.includes('raw exec')) &&
      (headersStr.includes('commission amount') || headersStr.includes('feesec'))) {
    return 'lightspeed'
  }

  // PaperMoney detection
  if (headersStr.includes('exec time') && headersStr.includes('pos effect') &&
      headersStr.includes('spread')) {
    return 'papermoney'
  }

  // Schwab detection (two formats)
  if ((headersStr.includes('opened date') && headersStr.includes('closed date') && headersStr.includes('gain/loss')) ||
      (headersStr.includes('symbol') && headersStr.includes('quantity') && headersStr.includes('cost per share') && headersStr.includes('proceeds per share'))) {
    return 'schwab'
  }
  if (headersStr.includes('action') && headersStr.includes('fees & comm') &&
      (headersStr.includes('date') && headersStr.includes('symbol') && headersStr.includes('description'))) {
    return 'schwab'
  }

  // IBKR detection (three formats)
  if (headersStr.includes('underlyingsymbol') && headersStr.includes('strike') &&
      headersStr.includes('expiry') && headersStr.includes('put/call') &&
      headersStr.includes('multiplier') && headersStr.includes('buy/sell')) {
    return 'ibkr'
  }
  if (headersStr.includes('symbol') &&
      (headersStr.includes('date/time') || headersStr.includes('datetime')) &&
      headersStr.includes('quantity') && headersStr.includes('price') &&
      !headersStr.includes('action')) {
    return 'ibkr'
  }
  if (headersStr.includes('clientaccountid') && headersStr.includes('symbol') &&
      headersStr.includes('buy/sell') && headersStr.includes('quantity') &&
      headersStr.includes('price') && headersStr.includes('tradedate') &&
      headersStr.includes('currencyprimary') && headersStr.includes('assetclass')) {
    return 'ibkr'
  }

  // E*TRADE detection
  if (headersStr.includes('transaction date') && headersStr.includes('transaction type') &&
      (headersStr.includes('buy') || headersStr.includes('sell'))) {
    return 'etrade'
  }

  // Firstrade detection
  if (headersStr.includes('tradedate') && headersStr.includes('settleddate') &&
      headersStr.includes('recordtype') && headersStr.includes('description') &&
      headersStr.includes('cusip')) {
    return 'firstrade'
  }

  // ProjectX order-history detection (ProjectX-powered platforms)
  if (headersStr.includes('contractname') && headersStr.includes('status') &&
      headersStr.includes('size') && headersStr.includes('side') &&
      headersStr.includes('filledat') && headersStr.includes('executeprice') &&
      headersStr.includes('positiondisposition')) {
    return 'projectx'
  }

  // ProjectX completed-trades detection
  if (headersStr.includes('contractname') && headersStr.includes('enteredat') &&
      headersStr.includes('exitedat') && headersStr.includes('pnl') &&
      headersStr.includes('tradeduration')) {
    return 'projectx'
  }

  // Tradervue detection
  if (headersStr.includes('open datetime') && headersStr.includes('close datetime') &&
      headersStr.includes('symbol') && headersStr.includes('side') &&
      headersStr.includes('volume') && headersStr.includes('entry price') &&
      headersStr.includes('exit price') && headersStr.includes('gross p&l')) {
    return 'tradervue'
  }

  // Tradovate: fills export, orders export, and the paired trades
  // ("Position History") export. Mirrors the backend's three signatures.
  if (hasTradovateFillHeaders(lowerHeaders)) {
    return 'tradovate'
  }
  if (headersStr.includes('b/s') && headersStr.includes('contract') &&
      headersStr.includes('product') && headersStr.includes('fill time') &&
      (headersStr.includes('avgprice') || headersStr.includes('avg fill price')) &&
      (headersStr.includes('filledqty') || headersStr.includes('filled qty'))) {
    return 'tradovate'
  }
  if (headersStr.includes('contract') &&
      (headersStr.includes('paired qty') || headersStr.includes('pairedqty') || headersStr.includes('qty')) &&
      headersStr.includes('buy price') && headersStr.includes('sell price') &&
      headersStr.includes('bought timestamp') && headersStr.includes('sold timestamp')) {
    return 'tradovate'
  }

  // ProjectX snake_case completed-orders export used by several prop firms.
  if (headersStr.includes('order_id') && headersStr.includes('account_id') &&
      headersStr.includes('qty_done') && headersStr.includes('price_done') &&
      headersStr.includes('trading_symbol')) {
    return 'projectx'
  }

  // Wealthsimple activities export.
  if (headersStr.includes('activity_type') && headersStr.includes('activity_sub_type') &&
      headersStr.includes('unit_price') && headersStr.includes('net_cash_amount') &&
      (headersStr.includes('transaction_date') || headersStr.includes('effective_date'))) {
    return 'wealthsimple'
  }

  // Exports the backend recognizes and routes to its generic parser.
  // MetaTrader 4/5 history export.
  if (headersStr.includes('ticket') && headersStr.includes('opening_time_utc') &&
      headersStr.includes('closing_time_utc') &&
      (headersStr.includes('lots') || headersStr.includes('original_position_size')) &&
      headersStr.includes('symbol')) {
    return 'generic'
  }
  // Robinhood account history.
  if (headersStr.includes('activity date') && headersStr.includes('process date') &&
      headersStr.includes('settle date') && headersStr.includes('instrument') &&
      headersStr.includes('trans code')) {
    return 'generic'
  }

  // NinjaTrader execution and Trade Performance grid exports
  const isNinjaTraderExecutionGrid =
    headersStr.includes('instrument') &&
    headersStr.includes('action') &&
    headersStr.includes('quantity') &&
    headersStr.includes('price') &&
    (headersStr.includes('e/x') || headersStr.includes('order id'))
  const isNinjaTraderTradePerformanceGrid =
    headersStr.includes('trade number') &&
    headersStr.includes('instrument') &&
    headersStr.includes('market pos.') &&
    headersStr.includes('qty') &&
    headersStr.includes('entry price') &&
    headersStr.includes('exit price') &&
    headersStr.includes('entry time') &&
    headersStr.includes('exit time') &&
    headersStr.includes('profit')

  if (isNinjaTraderExecutionGrid || isNinjaTraderTradePerformanceGrid) {
    return 'ninjatrader'
  }

  // Questrade detection. Some exports omit Option/Strategy when there are no
  // option trades, so key on the core transaction columns like the backend.
  if (headersStr.includes('fill qty') && headersStr.includes('fill price') &&
      headersStr.includes('exec time') && headersStr.includes('action') &&
      headersStr.includes('symbol')) {
    return 'questrade'
  }

  // TradeStation detection
  if (headersStr.includes('account') && headersStr.includes('t/d') &&
      headersStr.includes('s/d') && headersStr.includes('exec time') &&
      (headersStr.includes('gross proceeds') || headersStr.includes('net proceeds'))) {
    return 'tradestation'
  }

  // TradingView Performance detection
  if (headersStr.includes('buyfillid') && headersStr.includes('sellfillid') &&
      headersStr.includes('boughttimestamp') && headersStr.includes('soldtimestamp') &&
      headersStr.includes('pnl')) {
    return 'tradingview_performance'
  }

  // Generic CSV detection - check if it has basic required fields
  // Include common non-English equivalents for broader detection
  const hasSymbol = lowerHeaders.some(h =>
    h.includes('symbol') || h.includes('ticker') || h.includes('stock') || h === 'instrument'
  )
  const hasSide = lowerHeaders.some(h => h.includes('side') || h.includes('direction') || h.includes('type') || h.includes('action') ||
    h.includes('seite') || h.includes('côté') || h.includes('lado'))
  const hasQuantity = lowerHeaders.some(h => h.includes('quantity') || h.includes('qty') || h.includes('shares') || h.includes('size') ||
    h.includes('anzahl') || h.includes('menge') || h.includes('anz.') || h.includes('quantité') || h.includes('cantidad'))
  const hasPrice = lowerHeaders.some(h => h.includes('price') || h.includes('fill') ||
    h.includes('preis') || h.includes('prix') || h.includes('precio'))

  // If it has these basic fields, consider it a generic format
  if (hasSymbol && hasSide && hasQuantity && hasPrice) {
    return 'generic'
  }

  // No known format detected
  return ''
}

// Same rule as the backend's hasTradovateFillHeaders: exact column names, so
// "Fill ID" inside "Buy Fill ID" does not count.
function hasTradovateFillHeaders(lowerHeaders) {
  const fields = new Set(lowerHeaders.map(header => String(header).trim()))
  return ['contract', 'b/s', 'quantity', 'price', 'timestamp', 'order id'].every(field => fields.has(field)) &&
    (fields.has('fill id') || fields.has('_id'))
}
