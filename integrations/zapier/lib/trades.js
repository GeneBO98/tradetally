'use strict';

const { apiBase } = require('./config');
const { throwResponseError } = require('./middleware');

// Trades come back from /api/v1 in snake_case (see the Trade schema in
// backend/src/config/openapi/v1.js). Hook deliveries carry the same row in
// data.trade, except some trade.updated events (bulk edits, splits, tag
// changes) that only carry data.tradeId; those are fetched.

// Same check as GET /api/v1/trades/:id (backend trade.controller.js getTrade),
// which answers 400 for anything else.
const TRADE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isTradeId = (value) => typeof value === 'string' && TRADE_ID_PATTERN.test(value);

// null only when the trade does not exist (404); every other failure throws
// through the shared error mapping.
async function fetchTrade(z, bundle, tradeId) {
  const response = await z.request({
    url: `${apiBase(bundle)}/trades/${encodeURIComponent(tradeId)}`,
    skipThrowForStatus: true
  });
  if (response.status === 404) return null;
  throwResponseError(response, z);
  return (response.data && response.data.trade) || null;
}

async function listRecentTrades(z, bundle, limit = 10) {
  const response = await z.request({
    url: `${apiBase(bundle)}/trades/recent`,
    params: { limit: Math.max(1, Math.min(limit || 10, 50)) }
  });
  return Array.isArray(response.data && response.data.data) ? response.data.data : [];
}

// Hook output for trade events: the trade row plus event identifiers.
function withEvent(trade, event) {
  return {
    ...trade,
    event_id: event ? event.id || null : null,
    event_created_at: event ? event.createdAt || null : null
  };
}

const tradeOutputFields = [
  { key: 'id', label: 'Trade ID' },
  { key: 'symbol', label: 'Symbol' },
  { key: 'side', label: 'Side' },
  { key: 'quantity', label: 'Quantity', type: 'number' },
  { key: 'entry_price', label: 'Entry price', type: 'number' },
  { key: 'exit_price', label: 'Exit price', type: 'number' },
  { key: 'entry_time', label: 'Entry time', type: 'datetime' },
  { key: 'exit_time', label: 'Exit time', type: 'datetime' },
  { key: 'trade_date', label: 'Trade date' },
  { key: 'pnl', label: 'P&L', type: 'number' },
  { key: 'pnl_percent', label: 'P&L %', type: 'number' },
  { key: 'commission', label: 'Commission', type: 'number' },
  { key: 'fees', label: 'Fees', type: 'number' },
  { key: 'instrument_type', label: 'Instrument type' },
  { key: 'broker', label: 'Broker' },
  { key: 'account_identifier', label: 'Account' },
  { key: 'strategy', label: 'Strategy' },
  { key: 'setup', label: 'Setup' },
  { key: 'tags[]', label: 'Tags' },
  { key: 'notes', label: 'Notes' },
  { key: 'stop_loss', label: 'Stop loss', type: 'number' },
  { key: 'take_profit', label: 'Take profit', type: 'number' },
  { key: 'r_value', label: 'R multiple', type: 'number' }
];

const tradeSample = {
  id: '3f6f1c52-8d1e-4c3b-9a65-2b7c1e0d4a11',
  symbol: 'AAPL',
  side: 'long',
  quantity: 100,
  entry_price: 150.25,
  exit_price: 155.75,
  entry_time: '2026-11-20T14:35:00.000Z',
  exit_time: '2026-11-20T19:10:00.000Z',
  trade_date: '2026-11-20',
  pnl: 548.5,
  pnl_percent: 3.65,
  commission: 1,
  fees: 0.5,
  instrument_type: 'stock',
  broker: 'Example Broker',
  account_identifier: 'Main',
  strategy: 'Breakout',
  setup: 'Opening range',
  tags: ['momentum'],
  notes: 'Example trade',
  stop_loss: 148,
  take_profit: 156,
  r_value: 2.44
};

module.exports = {
  fetchTrade,
  isTradeId,
  listRecentTrades,
  tradeOutputFields,
  tradeSample,
  withEvent
};
