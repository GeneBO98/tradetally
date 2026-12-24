const { parseForexPair } = require('../forexSymbols');

// What a TradingView symbol is when it is not a listed share or an exchange
// future. Migrations 968 and 969 apply the same patterns to stored trades;
// tradingviewMarkets.int.test.js holds them together.
const COINS = 'BTC|ETH|SOL|XRP|DOGE|ADA|LTC|BCH|BNB|AVAX|LINK|DOT|TRX|XLM|SHIB|SUI|HYPE';
const COIN_PAIR = new RegExp(`^(?:[A-Z0-9_]+:)?(?:(?:${COINS})USD|[A-Z0-9]{2,15}(?:USDT|USDC))(?:\\.P)?$`);
const CRYPTO_VENUE = /^(?:BINANCE|BINANCEUS|BINGX|BITFINEX|BITGET|BITMEX|BITSTAMP|BITUNIX|BYBIT|COINBASE|COINEX|CRYPTO|CRYPTOCAP|CRYPTOCOM|DERIBIT|GATEIO|GEMINI|HTX|HUOBI|HYPERLIQUID|KRAKEN|KUCOIN|MEXC|OKX|PHEMEX|POLONIEX|UPBIT|WHITEBIT|WOONETWORK):/;
// Brokers whose own symbols are all CFDs, plus TradingView's index and
// commodity feed (TVC), which is not a listing either.
const CFD_VENUE = /^(?:ACTIVTRADES|BLACKBULL|BLUEBERRY|CAPITALCOM|CITYINDEX|CMCMARKETS|DARWINEX|DERIV|EASYMARKETS|EIGHTCAP|FOREXCOM|FPMARKETS|FUSIONMARKETS|FX|FX_IDC|FXCM|FXOPEN|FXPRO|ICMARKETS|IG|OANDA|PEPPERSTONE|SAXO|SKILLING|SPREADEX|THINKMARKETS|TICKMILL|TRADENATION|TRIVE|TVC|VANTAGE|VELOCITY):/;
// Crypto exchanges also list contracts, whose point value is not known here.
const CONTRACT = /(?:[FGHJKMNQUVXZ]\d{2,4}|\d!)$/;

// Brokers name index CFDs after the country and the number of companies. None
// of these is a listed ticker, so they need no venue.
const INDEX_CURRENCIES = {
  USD: 'NAS100|US30|US100|US500|US2000|SPX500|SP500',
  EUR: 'GER[34]0|DEU?[34]0|EURO50|EUR50|EU50|EUSTX50|FRA40|FR40|ESP35|ES35|NL25|NETH25|IT40|ITA40',
  GBP: 'UK100', JPY: 'JPN225|JP225|J225|NI225', HKD: 'HK50|HK33', AUD: 'AUS200|AU200', CHF: 'SWI20|CH20'
};
const INDEX = new RegExp(`^(?:${Object.values(INDEX_CURRENCIES).join('|')})$`);
// The same indexes under names that a share or fund could also have.
const VENUE_INDEX = { DAX: 'EUR', SX5E: 'EUR', UKX: 'GBP', FTSE: 'GBP', FTSE100: 'GBP', NIKKEI: 'JPY', NIKKEI225: 'JPY', HSI: 'HKD' };

/** 'crypto', 'cfd', or null when the symbol does not settle it. */
function tradingViewMarket(symbol) {
  const name = String(symbol || '').trim().toUpperCase();
  if (COIN_PAIR.test(name)) return 'crypto';
  if (CRYPTO_VENUE.test(name)) return CONTRACT.test(name) ? null : 'crypto';
  return CFD_VENUE.test(name) || INDEX.test(name) ? 'cfd' : null;
}

const isCryptoVenue = symbol => CRYPTO_VENUE.test(String(symbol || '').trim().toUpperCase());

/** The type a symbol settles by itself, or null. A pair not quoted in dollars needs converting first. */
function settledInstrumentType(symbol) {
  try {
    return parseForexPair(symbol).quote === 'USD' ? 'forex' : null;
  } catch {
    return tradingViewMarket(symbol);
  }
}

/** The currency a CFD broker or TVC quotes an index in: GER40 in euros, OANDA:JP225USD in dollars. */
function cfdQuoteCurrency(symbol) {
  const name = String(symbol || '').trim().toUpperCase();
  // Spread bets are priced per point in the account's own currency.
  if (!CFD_VENUE.test(name) || name.startsWith('SPREADEX:')) return 'USD';
  const ticker = name.slice(name.indexOf(':') + 1).replace(/[FGHJKMNQUVXZ]\d{4}$/, '');
  const stated = ticker.match(/\d[A-Z]?(USD|EUR|GBP|JPY|HKD|AUD|CHF)$/);
  if (stated) return stated[1];
  return VENUE_INDEX[ticker] || Object.keys(INDEX_CURRENCIES)
    .find(currency => new RegExp(`^(?:${INDEX_CURRENCIES[currency]})$`).test(ticker)) || 'USD';
}

module.exports = { tradingViewMarket, isCryptoVenue, settledInstrumentType, cfdQuoteCurrency };
