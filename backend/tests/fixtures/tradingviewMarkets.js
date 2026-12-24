// Symbol -> the type it is imported and relabelled as. Read by the unit test
// (parser) and the integration test (migrations), so they cannot drift.
module.exports = {
  types: {
    forex: ['OANDA:EURUSD', 'FX_IDC:XAUUSD', 'FOREXCOM:XAGUSD', 'BLACKBULL:NZDUSD', 'KRAKEN:EURUSD', 'AUDUSD'],
    crypto: ['CRYPTO:BTCUSD', 'BITSTAMP:ETHUSD', 'COINBASE:SOLUSD', 'BINANCE:TAOUSDT', 'BITUNIX:DOGEUSDT.P', 'CRYPTOCOM:ABCXUSD.P',
      'OANDA:BTCUSD', 'BTCUSD', 'ETHUSDT.P', 'KRAKEN:WIFEUR'],
    cfd: ['TVC:GOLD', 'TVC:DXY', 'TVC:USOIL', 'TVC:US10Y', 'OANDA:NAS100USD', 'PEPPERSTONE:US30', 'BLACKBULL:NAS100', 'TRIVE:SP500',
      'IG:NASDAQ', 'EASYMARKETS:OILUSD', 'CMCMARKETS:SILVERZ2026', 'CMCMARKETS:GOLDG2026', 'DERIV:VOLATILITY_75_INDEX',
      'BLACKBULL:SPX500', 'SPREADEX:NIKKEI', 'US30', 'NAS100', 'SPX500', 'HK50', 'UK100', 'JPN225'],
    // Shares and contracts.
    stock: ['AAPL', 'DAX', 'IDX:BREN', 'LSE:VOD', 'XETR:SAP', 'GOLD', 'COINBASE:GOLZ2026', 'BINANCE:BTCUSDH2026', 'USDT', 'EURUSD.SIM']
  },
  // Priced in another currency, so TradingView results also need converting.
  priced: {
    'OANDA:USDJPY': ['forex', 'JPY'], 'OANDA:EURPLN': ['forex', 'PLN'], 'FX:USDTHB': ['forex', 'THB'], 'KRAKEN:EURGBP': ['forex', 'GBP'],
    'FX:GER30': ['cfd', 'EUR'], 'PEPPERSTONE:GER40': ['cfd', 'EUR'], 'ACTIVTRADES:EURO50': ['cfd', 'EUR'], 'FXPRO:EUR50H2026': ['cfd', 'EUR'],
    'OANDA:DE30EUR': ['cfd', 'EUR'], 'TVC:DEU40': ['cfd', 'EUR'], 'IG:DAX': ['cfd', 'EUR'], 'FX:UK100': ['cfd', 'GBP'], 'TVC:UKX': ['cfd', 'GBP'],
    'BLACKBULL:HK50': ['cfd', 'HKD'], 'OANDA:HK33HKD': ['cfd', 'HKD'], 'PEPPERSTONE:JPN225': ['cfd', 'JPY'], 'OANDA:JP225YJPY': ['cfd', 'JPY'],
    'PEPPERSTONE:AUS200': ['cfd', 'AUD'], 'PEPPERSTONE:SWI20': ['cfd', 'CHF']
  }
};
