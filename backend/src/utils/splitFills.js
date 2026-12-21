// Restate stored fills in post-split share units.
//
// Brokers report a fill in the units that applied when it happened. FIFO needs
// every fill of a position in one unit, so fills made before a split are
// restated here. Each restated record keeps what the broker reported under
// `split`, so duplicate detection and candle alignment can still see it:
//   split: { events: [{ date, ratio }], original: { price, quantity, ... } }
const PRICE_FIELDS = ['price', 'entryPrice', 'entry_price', 'exitPrice', 'exit_price',
  'stopLoss', 'stop_loss', 'takeProfit', 'take_profit'];
const QUANTITY_FIELDS = ['quantity', 'takeProfitQty', 'take_profit_qty'];
const TARGET_FIELDS = ['takeProfitTargets', 'take_profit_targets'];

const marketDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
});

// Splits take effect at the start of a US session. An evening fill is already
// the next day in UTC, so compare exchange dates. Date-only imports are stored
// at midnight UTC and must keep the date they were given.
function fillDate(value) {
  if (!value) return null;
  const text = value instanceof Date ? value.toISOString() : String(value).trim().replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const time = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/.test(text) ? text : `${text}Z`);
  if (Number.isNaN(time.getTime())) return null;
  return time.getTime() % 86400000 === 0 ? time.toISOString().slice(0, 10) : marketDate.format(time);
}

const entryTime = fill => fill.datetime ?? fill.entryTime ?? fill.entry_time ?? fill.time;
const exitTime = fill => fill.exitTime ?? fill.exit_time;
const present = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
const tidy = value => Number(value.toPrecision(15));

function scaleTargets(targets, ratio) {
  if (!Array.isArray(targets)) return targets;
  return targets.map(target => {
    if (!target || typeof target !== 'object') return target;
    const result = { ...target };
    for (const field of ['price', 'hit_price']) if (present(result[field])) result[field] = tidy(Number(result[field]) / ratio);
    for (const field of ['shares', 'quantity']) if (present(result[field])) result[field] = tidy(Number(result[field]) * ratio);
    return result;
  });
}

// A round-trip record has one quantity for two fills. It can only be restated
// when both legs are on the same side of the split.
function spans(fill, date) {
  const opened = fillDate(entryTime(fill));
  const closed = fillDate(exitTime(fill));
  return Boolean(opened && closed && opened < date && closed >= date);
}

function isBefore(fill, date) {
  const made = fillDate(entryTime(fill) ?? exitTime(fill));
  return Boolean(made && made < date);
}

const hasEvent = (fill, date) => Boolean(fill?.split?.events?.some(event => event.date === date));

function rescaleFill(fill, { date, ratio }) {
  if (!isBefore(fill, date) || hasEvent(fill, date)) return fill;
  const result = { ...fill };
  const original = { ...fill.split?.original };
  const keep = field => { if (!(field in original)) original[field] = fill[field]; };
  for (const field of PRICE_FIELDS) {
    if (present(fill[field])) { keep(field); result[field] = tidy(Number(fill[field]) / ratio); }
  }
  for (const field of QUANTITY_FIELDS) {
    if (present(fill[field])) { keep(field); result[field] = tidy(Number(fill[field]) * ratio); }
  }
  for (const field of TARGET_FIELDS) {
    if (Array.isArray(fill[field])) { keep(field); result[field] = scaleTargets(fill[field], ratio); }
  }
  result.split = {
    events: [...(fill.split?.events || []), { date, ratio }].sort((a, b) => a.date.localeCompare(b.date)),
    original
  };
  return result;
}

// What the broker reported, before any restatement.
function rawFill(fill) {
  if (!fill?.split?.original) return fill;
  const { split, ...rest } = fill;
  return { ...rest, ...split.original };
}

// Shares this fill represented on a given date.
function quantityOn(fill, date) {
  if (!fill?.split?.original) return Number(fill?.quantity);
  return fill.split.events.reduce((quantity, event) => event.date <= date ? quantity * event.ratio : quantity,
    Number(fill.split.original.quantity));
}

const seconds = value => {
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : Math.floor(time / 1000);
};
const firstPrice = fill => Number(fill.price ?? fill.entryPrice ?? fill.entry_price ?? fill.exitPrice ?? fill.exit_price);
const nearer = (value, a, b) => Math.abs(Math.log(value / a)) <= Math.abs(Math.log(value / b));

function originalFrom(fill, events) {
  const ratio = events.reduce((product, event) => product * event.ratio, 1);
  const original = {};
  for (const field of PRICE_FIELDS) if (present(fill[field])) original[field] = tidy(Number(fill[field]) * ratio);
  for (const field of QUANTITY_FIELDS) if (present(fill[field])) original[field] = tidy(Number(fill[field]) / ratio);
  for (const field of TARGET_FIELDS) if (Array.isArray(fill[field])) original[field] = scaleTargets(fill[field], 1 / ratio);
  return original;
}

// Editors and re-imports submit plain fills. Restore the restatement so a
// position that was already adjusted does not fall back to mixed units.
function carrySplits(current, incoming) {
  if (!Array.isArray(current) || !Array.isArray(incoming)) return incoming;
  const known = current.filter(fill => fill?.split?.original);
  if (!known.length) return incoming;
  return incoming.map(fill => {
    if (!fill || typeof fill !== 'object') return fill;
    if (fill.split) {
      // The record was edited in place: keep the reported values in step.
      const { events, original } = fill.split;
      const expected = originalFrom(fill, events);
      const same = Object.keys(expected).every(field => TARGET_FIELDS.includes(field) ||
        Math.abs(expected[field] - Number(original[field])) <= Math.abs(expected[field]) * 1e-9);
      return same ? fill : { ...fill, split: { events, original: expected } };
    }
    const time = seconds(entryTime(fill) ?? exitTime(fill));
    const price = firstPrice(fill);
    if (time === null || !(price > 0)) return fill;
    const reference = known.reduce((best, item) => {
      const gap = Math.abs(seconds(entryTime(item) ?? exitTime(item)) - time);
      return !best || gap < best.gap ? { item, gap } : best;
    }, null).item;
    const events = reference.split.events.filter(event => isBefore(fill, event.date));
    if (!events.length) return fill;
    if (nearer(price, firstPrice(rawFill(reference)), firstPrice(reference))) return events.reduce(rescaleFill, fill);
    // Already restated, for example an edit made in the form.
    return { ...fill, split: { events, original: originalFrom(fill, events) } };
  });
}

module.exports = { fillDate, rescaleFill, rawFill, quantityOn, carrySplits, scaleTargets, spans, isBefore, hasEvent, nearer };
