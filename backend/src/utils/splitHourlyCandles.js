const feed = require('./finnhub');
const { history } = require('../services/splitHistory');
const DAY = 86400;

// Daily bars on a split symbol may have an additional undocumented
// adjustment. Prefer finer bars that also exclude out-of-position hours.
// Bound provider load to one request. For longer positions only reuse
// complete, previously cached 20-day chunks.
async function hourlyWindow(trade, from, to, userId = null) {
  if (!feed.getStoredCandles || !(to - from >= 3600) || to - from > 400 * DAY) return null;
  const events = await history(trade);
  if (!events.some(e => Date.parse(e.date) > from * 1000)) return null;
  let bars = [];
  if (to - from <= 28 * DAY) {
    bars = await feed.getStockCandles(trade.symbol, '60', from, to, userId);
  } else {
    for (let start = from; start < to; start += 20 * DAY) {
      const c = await feed.getStoredCandles(trade.symbol, '60', start, Math.min(to, start + 20 * DAY));
      if (!c?.t?.length) return null;
      for (let i = 0; i < c.t.length; i++) {
        if (bars.at(-1)?.time === c.t[i]) continue;
        bars.push({ time: c.t[i], open: c.o[i], high: c.h[i], low: c.l[i], close: c.c[i], volume: c.v?.[i] });
      }
    }
  }
  if (!Array.isArray(bars) || !bars.length || bars[0].time > from + 4 * DAY ||
      bars.at(-1).time < to - 4 * DAY || bars.some((b, i) =>
        !(b.time >= from && b.time <= to && b.low > 0 && b.high >= b.low) ||
        (i && b.time - bars[i - 1].time > 4 * DAY))) return null;
  return bars;
}

module.exports = { hourlyWindow };
