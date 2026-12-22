// Decides whether an option that is still open after its expiration date
// really expired worthless. Only the underlying's price that day can say so.
const yahooFinance = require('../utils/yahooFinance');
const { resolveFuturesRoot } = require('../utils/futuresUtils');

const DAY = 86400;

// Weekly index roots share the index's price; the standard index roots settle
// on the opening print of expiration day rather than the close.
const INDEX_ROOTS = { SPXW: 'SPX', SPXPM: 'SPX', NDXP: 'NDX', RUTW: 'RUT', VIXW: 'VIX', XSPW: 'XSP' };
const INDEXES = new Set(['SPX', 'NDX', 'RUT', 'VIX', 'XSP', 'DJX', 'OEX', 'XEO']);
const OPENING_SETTLEMENT = new Set(['SPX', 'NDX', 'RUT', 'VIX', 'VIXW', 'DJX']);

const day = value => (typeof value === 'string' ? value : new Date(value).toISOString()).slice(0, 10);

async function dailyBars(symbol, from, to) {
  if (!INDEXES.has(symbol)) {
    const feed = require('../utils/finnhub');
    if (feed.apiKey) {
      try {
        const bars = await feed.getStockCandles(symbol, 'D', from, to);
        if (bars?.length) return bars;
      } catch (error) {
        console.warn(`[OPTIONS] No provider price for ${symbol}, trying Yahoo: ${error.message}`);
      }
    }
  }
  // DJX is a hundredth of the Dow, and Yahoo only lists the Dow.
  const bars = await yahooFinance.getCandlesInWindow(symbol, from, to, 'D');
  return symbol === 'DJX' ? bars.map(bar => ({ ...bar, open: bar.open / 100, close: bar.close / 100 })) : bars;
}

// Index options pay the difference in cash instead of delivering shares.
const settlesInCash = symbol => {
  const root = String(symbol || '').trim().toUpperCase().split(/[\s_]/)[0];
  return INDEXES.has(INDEX_ROOTS[root] || root);
};

// Prices of the underlying that decide exercise, in the units it traded in on
// expiration day. Null when that cannot be established.
async function settlementPrices(trade) {
  const root = String(trade.underlying_symbol || trade.symbol || '').trim().toUpperCase().split(/[\s_]/)[0];
  // An unusual multiplier can mean an option on a future (ES, CL), whose
  // underlying is not the stock with that ticker.
  const standard = Number(trade.contract_size || 100) === 100;
  if (!root || (!standard && resolveFuturesRoot(root))) return null;
  const symbol = INDEX_ROOTS[root] || root;
  const expiry = day(trade.expiration_date);
  const at = Date.parse(expiry) / 1000;

  const bars = await dailyBars(symbol, at - 5 * DAY, at + 2 * DAY);
  // Expirations dated on a Saturday or holiday settle on the last session.
  const sessions = bars.filter(bar => day(bar.time * 1000) <= expiry).sort((a, b) => a.time - b.time);
  const bar = sessions.at(-1);
  if (!(bar?.close > 0)) return null;
  const distance = Number(trade.strike_price) / bar.close;
  if (!standard && !(distance > 1 / 3 && distance < 3)) return null;

  let scale = 1;
  if (!INDEXES.has(symbol)) {
    const { history } = require('./splitHistory');
    const held = { symbol, entry_time: trade.entry_time };
    const splits = await history(held, undefined, { complete: true }).catch(error => {
      if (error.retry) throw error;
      // Without a source of splits, a price far from the strike may be in
      // different units.
      return distance > 1 / 3 && distance < 3 ? history(held) : null;
    });
    if (!splits) return null;
    for (const split of splits) {
      // The strike is as traded at entry, so a split during the hold leaves it
      // in units the later price cannot be compared with.
      if (split.date > day(trade.entry_time) && split.date <= expiry) return null;
      if (split.date > expiry) scale *= split.ratio;
    }
  }
  const prices = [bar.close];
  if (OPENING_SETTLEMENT.has(root) && bar.open > 0) prices.push(bar.open);
  return prices.map(price => Math.round(price * scale * 100) / 100);
}

// 'worthless', 'in_the_money' or 'unknown'
async function expirationOutcome(trade) {
  const strike = Number(trade.strike_price);
  const type = String(trade.option_type || '').toLowerCase();
  if (!(strike > 0) || !['call', 'put'].includes(type)) return 'unknown';
  let prices;
  try {
    prices = await settlementPrices(trade);
  } catch (error) {
    console.warn(`[OPTIONS] No expiration price for trade ${trade.id}: ${error.message}`);
  }
  if (!prices) return 'unknown';
  return prices.some(price => type === 'call' ? price > strike : price < strike) ? 'in_the_money' : 'worthless';
}

module.exports = { expirationOutcome, settlementPrices, settlesInCash };
