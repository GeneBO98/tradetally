'use strict';

const { apiBase } = require('../lib/config');

// Hidden polling trigger that powers the "Trade ID" dynamic dropdown in
// Find Trade. Newest trades first, 50 per page (GET /api/v1/trades).
const PAGE_SIZE = 50;

function dropdownLabel(trade) {
  const parts = [trade.symbol, trade.side, trade.trade_date || (trade.entry_time || '').slice(0, 10)];
  if (trade.quantity !== undefined && trade.quantity !== null) parts.push(`qty ${trade.quantity}`);
  return parts.filter(Boolean).join(' ');
}

const perform = async (z, bundle) => {
  const page = bundle.meta && Number.isInteger(bundle.meta.page) ? bundle.meta.page : 0;
  const response = await z.request({
    url: `${apiBase(bundle)}/trades`,
    params: { limit: PAGE_SIZE, offset: page * PAGE_SIZE }
  });
  const trades = Array.isArray(response.data && response.data.data) ? response.data.data : [];
  return trades.map((trade) => ({
    id: trade.id,
    label: dropdownLabel(trade),
    symbol: trade.symbol,
    side: trade.side,
    trade_date: trade.trade_date || null
  }));
};

module.exports = {
  key: 'trade_list',
  noun: 'Trade',
  display: {
    label: 'List Trades',
    description: 'Lists recent trades for dropdowns.',
    hidden: true
  },
  operation: {
    perform,
    canPaginate: true,
    sample: {
      id: '3f6f1c52-8d1e-4c3b-9a65-2b7c1e0d4a11',
      label: 'AAPL long 2026-11-20 qty 100',
      symbol: 'AAPL',
      side: 'long',
      trade_date: '2026-11-20'
    },
    outputFields: [
      { key: 'id', label: 'Trade ID' },
      { key: 'label', label: 'Label' },
      { key: 'symbol', label: 'Symbol' },
      { key: 'side', label: 'Side' },
      { key: 'trade_date', label: 'Trade date' }
    ]
  }
};

