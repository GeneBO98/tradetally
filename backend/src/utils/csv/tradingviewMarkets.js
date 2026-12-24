// What a TradingView symbol is when it is not a listed share, a currency pair
// or an exchange future. Migration 968 applies the same patterns to stored
// trades; tradingviewMarkets.int.test.js holds the two together.
const COINS = 'BTC|ETH|SOL|XRP|DOGE|ADA|LTC|BCH|BNB|AVAX|LINK|DOT|TRX|XLM|SHIB|SUI|HYPE';
const COIN_PAIR = new RegExp(`^(?:[A-Z0-9_]+:)?(?:(?:${COINS})USD|[A-Z0-9]{2,15}(?:USDT|USDC))(?:\\.P)?$`);
const CRYPTO_VENUE = /^(?:BINANCE|BINANCEUS|BINGX|BITFINEX|BITGET|BITMEX|BITSTAMP|BITUNIX|BYBIT|COINBASE|COINEX|CRYPTO|CRYPTOCOM|DERIBIT|GATEIO|GEMINI|HTX|HUOBI|HYPERLIQUID|KRAKEN|KUCOIN|MEXC|OKX|PHEMEX|POLONIEX|UPBIT|WHITEBIT|WOONETWORK):/;
// Brokers whose own symbols are all CFDs, plus TradingView's index and
// commodity feed (TVC), which is not a listing either.
const CFD_VENUE = /^(?:ACTIVTRADES|BLACKBULL|BLUEBERRY|CAPITALCOM|CITYINDEX|CMCMARKETS|DARWINEX|DERIV|EASYMARKETS|EIGHTCAP|FOREXCOM|FPMARKETS|FUSIONMARKETS|FX|FX_IDC|FXCM|FXOPEN|FXPRO|ICMARKETS|IG|OANDA|PEPPERSTONE|SKILLING|SPREADEX|THINKMARKETS|TICKMILL|TRADENATION|TVC|VANTAGE|VELOCITY):/;
// HK50 and UK100 read as contracts elsewhere (H, month K, year 50), and dated
// or continuous contracts need a point value, so none of these is reclassified.
const CONTRACT_SHAPE = /^(?:[A-Z0-9_]+:)?[A-Z0-9]{1,4}(?:[FGHJKMNQUVXZ]\d{1,4}|\d+!)$/;
const DATED_CONTRACT = /[FGHJKMNQUVXZ]\d{2,4}$/;

/** 'crypto', 'cfd', or null when the symbol does not settle it. */
function tradingViewMarket(symbol) {
  const name = String(symbol || '').trim().toUpperCase();
  if (CONTRACT_SHAPE.test(name)) return null;
  if (COIN_PAIR.test(name)) return 'crypto';
  if (CRYPTO_VENUE.test(name)) return DATED_CONTRACT.test(name) ? null : 'crypto';
  return CFD_VENUE.test(name) ? 'cfd' : null;
}

module.exports = { tradingViewMarket };
