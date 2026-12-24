// Symbol -> the type it is imported and relabelled as. Read by the unit test
// (parser) and the integration test (migration 968), so the two cannot drift.
module.exports = {
  types: {
    forex: ['OANDA:EURUSD', 'FX_IDC:XAUUSD', 'FOREXCOM:XAGUSD', 'BLACKBULL:NZDUSD', 'KRAKEN:EURUSD', 'AUDUSD'],
    crypto: ['CRYPTO:BTCUSD', 'BITSTAMP:ETHUSD', 'COINBASE:SOLUSD', 'BINANCE:TAOUSDT', 'BITUNIX:DOGEUSDT.P', 'CRYPTOCOM:ABCXUSD.P',
      'OANDA:BTCUSD', 'BTCUSD', 'ETHUSDT.P', 'KRAKEN:WIFEUR'],
    cfd: ['TVC:GOLD', 'TVC:DXY', 'TVC:USOIL', 'TVC:US10Y', 'OANDA:NAS100USD', 'PEPPERSTONE:US30', 'BLACKBULL:NAS100', 'FX:GER30',
      'IG:NASDAQ', 'EASYMARKETS:OILUSD', 'CMCMARKETS:SILVERZ2026', 'FXPRO:EUR50H2026', 'DERIV:VOLATILITY_75_INDEX'],
    // Shares, contracts, and names shaped like a contract.
    stock: ['AAPL', 'IDX:BREN', 'LSE:VOD', 'XETR:SAP', 'GOLD', 'COINBASE:GOLZ2026', 'BINANCE:BTCUSDH2026', 'BLACKBULL:HK50', 'BLACKBULL:SPX500',
      'FX:UK100', 'PEPPERSTONE:JPN225', 'USDT', 'EURUSD.SIM']
  },
  // Forex, but relabelling a stored trade would also mean converting its amounts.
  otherQuotePairs: ['OANDA:USDJPY', 'OANDA:EURPLN', 'FX:USDTHB', 'OANDA:XAUEUR', 'KRAKEN:EURGBP']
};
