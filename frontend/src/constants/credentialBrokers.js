// Display names for key-based brokers/exchanges (backend registry:
// backend/src/services/brokerSync/credentialBrokers.js). The connect form
// itself is driven by descriptors from GET /broker-sync/providers; this map
// only labels existing connections when a provider is later disabled.
export const CREDENTIAL_BROKER_NAMES = Object.freeze({
  projectx: 'ProjectX',
  tradelocker: 'TradeLocker',
  coinbase: 'Coinbase',
  kraken: 'Kraken',
  hyperliquid: 'Hyperliquid',
  tastytrade: 'tastytrade',
  etrade: 'E*TRADE',
  tradezero: 'TradeZero'
})
