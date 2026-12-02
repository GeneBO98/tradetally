'use strict';

// Maps Zapier input to the POST /api/v1/trades body. The backend validator
// (schemas.createTrade in backend/src/middleware/validation.js) rejects
// unknown keys, so only schema fields are sent and empty values are dropped.

const NUMBER_FIELDS = [
  'quantity', 'entryPrice', 'exitPrice', 'commission', 'fees', 'stopLoss', 'takeProfit',
  'strikePrice', 'contractSize', 'contractYear', 'tickSize', 'pointValue', 'confidence'
];
const INTEGER_FIELDS = new Set(['contractSize', 'contractYear', 'confidence']);
const STRING_FIELDS = [
  'symbol', 'side', 'entryTime', 'exitTime', 'instrumentType', 'notes', 'broker',
  'account_identifier', 'strategy', 'setup', 'chartUrl', 'originalCurrency',
  'underlyingSymbol', 'optionType', 'expirationDate', 'underlyingAsset', 'contractMonth'
];

const isBlank = (value) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

function toDateOnly(value) {
  const text = String(value).trim();
  const match = text.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : text;
}

function buildTradeBody(inputData = {}) {
  const body = {};

  for (const key of STRING_FIELDS) {
    if (!isBlank(inputData[key])) body[key] = String(inputData[key]).trim();
  }
  for (const key of NUMBER_FIELDS) {
    if (isBlank(inputData[key])) continue;
    const parsed = Number(inputData[key]);
    if (!Number.isFinite(parsed)) {
      throw new Error(`"${key}" must be a number (got "${inputData[key]}")`);
    }
    body[key] = INTEGER_FIELDS.has(key) ? Math.trunc(parsed) : parsed;
  }

  if (body.symbol) body.symbol = body.symbol.toUpperCase();
  if (body.instrumentType) body.instrumentType = body.instrumentType.toLowerCase();
  if (body.side) body.side = body.side.toLowerCase();
  if (body.optionType) body.optionType = body.optionType.toLowerCase();
  if (body.contractMonth) body.contractMonth = body.contractMonth.toUpperCase();
  if (body.originalCurrency) body.originalCurrency = body.originalCurrency.toUpperCase();
  if (body.expirationDate) body.expirationDate = toDateOnly(body.expirationDate);

  const tags = Array.isArray(inputData.tags)
    ? inputData.tags
    : (isBlank(inputData.tags) ? [] : String(inputData.tags).split(','));
  // Empty list items arrive as null/undefined; String() would save "null".
  const cleanTags = tags.filter((tag) => !isBlank(tag)).map((tag) => String(tag).trim()).filter(Boolean);
  if (cleanTags.length > 0) body.tags = [...new Set(cleanTags)];

  // Option- and futures-only fields are ignored for other instrument types.
  const type = body.instrumentType || 'stock';
  if (type !== 'option') {
    for (const key of ['underlyingSymbol', 'optionType', 'strikePrice', 'expirationDate', 'contractSize']) delete body[key];
  }
  if (type !== 'future') {
    for (const key of ['underlyingAsset', 'contractMonth', 'contractYear', 'tickSize', 'pointValue']) delete body[key];
  }

  return body;
}

module.exports = { buildTradeBody };
