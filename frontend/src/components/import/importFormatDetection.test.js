import { describe, expect, it } from 'vitest'
import { detectBrokerFromHeaders } from './importFormatDetection'

// Header row of Tradovate's "Position History" / paired trades export
// (backend/tests/fixtures/tradovate-paired-trades-sample.csv).
const TRADOVATE_PAIRED_HEADERS = [
  'Position ID', 'Timestamp', 'Trade Date', 'Net Pos', 'Net Price', 'Bought', 'Avg. Buy', 'Sold',
  'Avg. Sell', 'Account', 'Contract', 'Product', 'Product Description', '_priceFormat',
  '_priceFormatType', '_tickSize', 'Pair ID', 'Buy Fill ID', 'Sell Fill ID', 'Paired Qty',
  'Buy Price', 'Sell Price', 'P/L', 'Currency', 'Bought Timestamp', 'Sold Timestamp'
]

describe('detectBrokerFromHeaders', () => {
  it('recognizes the Tradovate paired trades (Position History) export', () => {
    expect(detectBrokerFromHeaders(TRADOVATE_PAIRED_HEADERS)).toBe('tradovate')
  })

  it('recognizes the Tradovate fills export', () => {
    expect(detectBrokerFromHeaders(['_id', 'Order ID', 'Contract', 'B/S', 'Quantity', 'Price', 'Timestamp'])).toBe('tradovate')
  })

  it('recognizes the Tradovate orders export', () => {
    expect(detectBrokerFromHeaders(['orderId', 'B/S', 'Contract', 'Product', 'Fill Time', 'avgPrice', 'filledQty'])).toBe('tradovate')
  })

  it.each([
    ['ProjectX completed orders', ['order_id', 'account_id', 'trading_symbol', 'qty_done', 'price_done'], 'projectx'],
    ['Wealthsimple activities', ['transaction_date', 'activity_type', 'activity_sub_type', 'symbol', 'unit_price', 'net_cash_amount'], 'wealthsimple'],
    ['MetaTrader history', ['ticket', 'opening_time_utc', 'closing_time_utc', 'type', 'lots', 'symbol'], 'generic'],
    ['Robinhood account history', ['Activity Date', 'Process Date', 'Settle Date', 'Instrument', 'Description', 'Trans Code', 'Quantity', 'Price', 'Amount'], 'generic'],
    ['Questrade without option columns', ['Symbol', 'Action', 'Fill Qty', 'Fill Price', 'Exec Time', 'Commission'], 'questrade']
  ])('agrees with the backend on %s', (_label, headers, expected) => {
    expect(detectBrokerFromHeaders(headers)).toBe(expected)
  })

  it('still reports unknown headers as unrecognized', () => {
    expect(detectBrokerFromHeaders(['Foo', 'Bar'])).toBe('')
  })
})
