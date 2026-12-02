'use strict';

const { apiBase } = require('../lib/config');
const { fetchTrade, isTradeId, tradeOutputFields, tradeSample } = require('../lib/trades');

// By ID:            GET /api/v1/trades/:id
// By symbol/date:   GET /api/v1/trades?symbol=&symbolExact=true&startDate=&endDate=
// The list endpoint matches symbols by prefix unless symbolExact=true, and
// returns newest trades first. Zapier uses the first result.

// Mapped values can be numbers or other non-strings (cleanInputData is off).
const text = (value) => (value === undefined || value === null ? '' : String(value).trim());

function toDateOnly(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const match = String(value).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  if (!match) {
    throw new Error(`"${value}" is not a date. Use YYYY-MM-DD.`);
  }
  return match[1];
}

const perform = async (z, bundle) => {
  const input = bundle.inputData || {};
  const tradeId = text(input.trade_id);

  if (tradeId) {
    // Something that is not a TradeTally trade ID can't match any trade.
    if (!isTradeId(tradeId)) return [];
    const trade = await fetchTrade(z, bundle, tradeId);
    return trade ? [trade] : [];
  }

  const symbol = text(input.symbol).toUpperCase();
  let date;
  try {
    date = toDateOnly(input.trade_date);
  } catch (error) {
    throw new z.errors.Error(error.message, 'InvalidInput', 400);
  }

  if (!symbol && !date) {
    throw new z.errors.Error('Enter a trade ID, a symbol, or a trade date to search by.', 'InvalidInput', 400);
  }

  const params = { limit: 10 };
  if (symbol) {
    params.symbol = symbol;
    params.symbolExact = 'true';
  }
  if (date) {
    params.startDate = date;
    params.endDate = date;
  }
  // The backend matches side exactly ('long' / 'short').
  const side = text(input.side).toLowerCase();
  if (side) params.side = side;

  const response = await z.request({ url: `${apiBase(bundle)}/trades`, params });
  return Array.isArray(response.data && response.data.data) ? response.data.data : [];
};

module.exports = {
  key: 'find_trade',
  noun: 'Trade',
  display: {
    label: 'Find Trade',
    description: 'Finds a trade by its ID, or the most recent trade matching a symbol and/or trade date.'
  },
  operation: {
    inputFields: [
      {
        key: 'trade_id',
        label: 'Trade',
        required: false,
        dynamic: 'trade_list.id.label',
        helpText: 'Pick a recent trade or map a TradeTally trade ID (a UUID). When set, the other fields are ignored.'
      },
      {
        key: 'symbol',
        label: 'Symbol',
        required: false,
        helpText: 'Exact symbol, for example AAPL. Combine with a trade date to narrow it down.'
      },
      {
        key: 'trade_date',
        label: 'Trade date',
        type: 'string',
        required: false,
        helpText: 'The day the trade was entered (YYYY-MM-DD). Only the date part is used.'
      },
      {
        key: 'side',
        label: 'Side',
        required: false,
        choices: { long: 'Long', short: 'Short' },
        helpText: 'Only match trades on this side. Ignored when searching by trade ID.'
      }
    ],
    perform,
    sample: tradeSample,
    outputFields: tradeOutputFields
  }
};
