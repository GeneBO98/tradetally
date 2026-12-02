'use strict';

const { apiBase } = require('../lib/config');
const { tradeOutputFields, tradeSample } = require('../lib/trades');
const { buildTradeBody } = require('../lib/tradeBody');

// POST /api/v1/trades (backend/src/routes/v1/trade.routes.js, validated by
// schemas.createTrade in backend/src/middleware/validation.js).
// The validator rejects unknown keys, so only schema fields are sent and empty
// values are dropped. A trade that matches an existing one comes back with
// duplicate: true and the existing trade; that is a success, not an error.

const perform = async (z, bundle) => {
  let body;
  try {
    body = buildTradeBody(bundle.inputData);
  } catch (error) {
    throw new z.errors.Error(error.message, 'InvalidInput', 400);
  }

  const response = await z.request({
    url: `${apiBase(bundle)}/trades`,
    method: 'POST',
    body
  });

  // POST /api/v1/trades answers { trade, duplicate? }. Anything else (for
  // example a proxy page from a misconfigured server URL) is not a success.
  const trade = response.data && response.data.trade;
  if (!trade || typeof trade !== 'object' || !trade.id) {
    throw new z.errors.Error(
      'TradeTally did not return the created trade. Check the Server URL on your TradeTally connection.',
      'UnexpectedResponse',
      response.status
    );
  }
  return { ...trade, duplicate: Boolean(response.data.duplicate) };
};

const optionFields = [
  { key: 'underlyingSymbol', label: 'Underlying symbol', helpText: 'For options: the underlying ticker, for example AAPL.' },
  { key: 'optionType', label: 'Option type', choices: { call: 'Call', put: 'Put' }, helpText: 'Call or put.' },
  { key: 'strikePrice', label: 'Strike price', type: 'number', helpText: 'Strike price of the contract, for example 150.' },
  { key: 'expirationDate', label: 'Expiration date', type: 'string', helpText: 'YYYY-MM-DD. A full date-time is cut to its date.' },
  { key: 'contractSize', label: 'Contract size', type: 'integer', helpText: 'Shares per contract. TradeTally assumes 100 when blank.' }
];

const futureFields = [
  { key: 'underlyingAsset', label: 'Underlying asset', helpText: 'For futures: the root, for example ES or NQ.' },
  {
    key: 'contractMonth',
    label: 'Contract month',
    choices: ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
    helpText: 'Expiry month of the futures contract.'
  },
  { key: 'contractYear', label: 'Contract year', type: 'integer', helpText: 'Expiry year of the futures contract, for example 2027.' },
  { key: 'tickSize', label: 'Tick size', type: 'number', helpText: 'Smallest price increment, for example 0.25 for ES.' },
  { key: 'pointValue', label: 'Point value', type: 'number', helpText: 'Dollar value of one full point, for example 50 for ES.' }
];

// Shows the option or futures fields only when that instrument type is picked.
const instrumentSpecificFields = (z, bundle) => {
  const raw = bundle.inputData && bundle.inputData.instrumentType;
  const type = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (type === 'option') return optionFields;
  if (type === 'future') return futureFields;
  return [];
};

module.exports = {
  key: 'create_trade',
  noun: 'Trade',
  display: {
    label: 'Create Trade',
    description: 'Adds a trade to your TradeTally journal. If the same trade already exists, the existing trade is returned instead of a copy.'
  },
  operation: {
    inputFields: [
      { key: 'symbol', label: 'Symbol', required: true, helpText: 'Ticker or contract symbol, for example AAPL, ES, or BTCUSD (max 20 characters).' },
      { key: 'side', label: 'Side', required: true, choices: { long: 'Long', short: 'Short' }, helpText: 'Long if you bought to open, short if you sold to open.' },
      { key: 'quantity', label: 'Quantity', type: 'number', required: true, helpText: 'Shares, contracts, or units. Must be greater than 0.' },
      { key: 'entryPrice', label: 'Entry price', type: 'number', required: true, helpText: 'Average entry price per share or contract.' },
      { key: 'entryTime', label: 'Entry time', type: 'datetime', required: true, helpText: 'When the position was opened.' },
      { key: 'exitPrice', label: 'Exit price', type: 'number', helpText: 'Leave blank for an open trade.' },
      { key: 'exitTime', label: 'Exit time', type: 'datetime', helpText: 'When the position was closed. Leave blank for an open trade.' },
      {
        key: 'instrumentType',
        label: 'Instrument type',
        choices: { stock: 'Stock', option: 'Option', future: 'Future', crypto: 'Crypto', forex: 'Forex', cfd: 'CFD' },
        default: 'stock',
        altersDynamicFields: true,
        helpText: 'Options and futures show extra contract fields.'
      },
      instrumentSpecificFields,
      { key: 'commission', label: 'Commission', type: 'number', helpText: 'Total commission. Negative values are rebates.' },
      { key: 'fees', label: 'Fees', type: 'number', helpText: 'Other fees. Negative values are rebates.' },
      { key: 'stopLoss', label: 'Stop loss', type: 'number', helpText: 'Planned stop price. Used for R multiples.' },
      { key: 'takeProfit', label: 'Take profit', type: 'number', helpText: 'Planned target price.' },
      { key: 'strategy', label: 'Strategy', helpText: 'Max 100 characters.' },
      { key: 'setup', label: 'Setup', helpText: 'Max 100 characters.' },
      { key: 'tags', label: 'Tags', list: true, helpText: 'One tag per line, max 50 characters each.' },
      { key: 'notes', label: 'Notes', type: 'text', helpText: 'Free-text notes saved on the trade.' },
      { key: 'broker', label: 'Broker', helpText: 'Max 50 characters.' },
      { key: 'account_identifier', label: 'Account', helpText: 'Account name or number as it appears in TradeTally (max 50 characters).' },
      { key: 'originalCurrency', label: 'Currency', helpText: 'Three-letter code such as USD or EUR. Defaults to USD.' },
      { key: 'confidence', label: 'Confidence (1-10)', type: 'integer', helpText: 'How confident you were in the trade, from 1 to 10.' },
      { key: 'chartUrl', label: 'Chart URL', helpText: 'Link to a chart, for example a TradingView snapshot.' }
    ],
    perform,
    sample: { ...tradeSample, duplicate: false },
    outputFields: [...tradeOutputFields, { key: 'duplicate', label: 'Already existed', type: 'boolean' }]
  }
};
