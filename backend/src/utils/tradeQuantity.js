const Decimal = require('decimal.js');

// trades.quantity is NUMERIC(20, 8). Quantize fills before matching and
// add in decimal space so a large round trip cannot leave a phantom fill.
const SCALE = 8;

function normalizePositionQuantity(value) {
  const quantity = Number(value);
  if (!Number.isFinite(quantity) || quantity === 0) return 0;
  if (Number.isInteger(quantity)) return quantity;
  return new Decimal(quantity).toDecimalPlaces(SCALE, Decimal.ROUND_HALF_UP).toNumber() || 0;
}

function addQuantity(balance, delta) {
  if (Number.isInteger(balance) && Number.isInteger(delta)) return balance + delta;
  const result = new Decimal(normalizePositionQuantity(balance)).plus(normalizePositionQuantity(delta));
  const quantity = result.toNumber();
  // Existing trade objects carry Numbers. Never silently erase a small fill
  // when a large balance cannot round-trip through that interface.
  if (!result.equals(quantity)) {
    throw new RangeError('Trade balance exceeds supported numeric precision');
  }
  return quantity || 0;
}

function quantitiesMatch(left, right) {
  const quantity = normalizePositionQuantity(left);
  return quantity !== 0 && quantity === normalizePositionQuantity(right);
}

module.exports = { normalizePositionQuantity, addQuantity, quantitiesMatch };
