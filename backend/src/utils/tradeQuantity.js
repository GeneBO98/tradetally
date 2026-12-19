const Decimal = require('decimal.js').clone({ precision: 24 });

// trades.quantity is NUMERIC(20, 8). Quantize fills before matching and
// add in decimal space so a large round trip cannot leave a phantom fill.
const SCALE = 8;
const LIMIT = 1e12; // NUMERIC(20, 8) has twelve integer digits.

function checkRange(quantity) {
  if (Math.abs(quantity) >= LIMIT) throw new RangeError('Trade quantity exceeds storage range');
  return quantity || 0;
}

// Call with the validated decimal token, before any lossy Number conversion.
function parseExactQuantity(value) {
  const rounded = new Decimal(value).toDecimalPlaces(SCALE, Decimal.ROUND_HALF_UP);
  if (rounded.abs().gte(LIMIT)) throw new RangeError('Trade quantity exceeds storage range');
  const quantity = rounded.toNumber();
  if (!rounded.equals(quantity)) throw new RangeError('Trade quantity exceeds supported numeric precision');
  return quantity;
}

function normalizePositionQuantity(value) {
  const quantity = Number(value);
  if (!Number.isFinite(quantity) || quantity === 0) return 0;
  if (Number.isInteger(quantity)) return checkRange(quantity);
  return checkRange(new Decimal(quantity).toDecimalPlaces(SCALE, Decimal.ROUND_HALF_UP).toNumber());
}

function addQuantity(balance, delta) {
  if (Number.isSafeInteger(balance) && Number.isSafeInteger(delta)) {
    return checkRange(checkRange(balance) + checkRange(delta));
  }
  const result = new Decimal(normalizePositionQuantity(balance)).plus(normalizePositionQuantity(delta));
  const quantity = checkRange(result.toNumber());
  // Existing trade objects carry Numbers. Never silently erase a small fill
  // when a large balance cannot round-trip through that interface.
  if (!result.equals(quantity)) {
    throw new RangeError('Trade balance exceeds supported numeric precision');
  }
  return quantity;
}

function quantitiesMatch(left, right) {
  const quantity = normalizePositionQuantity(left);
  return quantity !== 0 && quantity === normalizePositionQuantity(right);
}

module.exports = { parseExactQuantity, normalizePositionQuantity, addQuantity, quantitiesMatch };
