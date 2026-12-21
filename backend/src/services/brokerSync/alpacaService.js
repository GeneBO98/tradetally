const axios = require('axios');
const OAuthBrokerBase = require('./oauthBrokerBase');

// GET /v2/orders: 500 is the documented maximum page size. The cap bounds a
// runaway loop (100,000 orders per sync) and is reported, never silent.
const ORDER_PAGE_LIMIT = 500;
const ORDER_PAGE_CAP = 200;

function getApiBase(environment) {
  return environment === 'paper'
    ? 'https://paper-api.alpaca.markets'
    : 'https://api.alpaca.markets';
}

const ALPACA_ASSET_CLASSES = { us_equity: 'stock', us_option: 'option', crypto: 'crypto' };

// Crypto pairs are "BTC/USD", formerly "BTCUSD"; US tickers have at most five letters.
const CRYPTO_PAIR = /\/|^[A-Z]{3,}USD[CT]?$/;

function alpacaInstrumentType(assetClass, symbol) {
  return ALPACA_ASSET_CLASSES[String(assetClass || '').toLowerCase()]
    || (CRYPTO_PAIR.test(String(symbol)) ? 'crypto' : OAuthBrokerBase.instrumentTypeFromSymbol(symbol));
}

class AlpacaService extends OAuthBrokerBase {
  constructor() {
    super({
      brokerType: 'alpaca',
      displayName: 'Alpaca',
      logPrefix: 'ALPACA',
      clientId: process.env.ALPACA_CLIENT_ID,
      clientSecret: process.env.ALPACA_CLIENT_SECRET,
      redirectUri: process.env.ALPACA_REDIRECT_URI,
      authorizationUrl: 'https://app.alpaca.markets/oauth/authorize',
      tokenUrl: 'https://api.alpaca.markets/oauth/token',
      // /v2/orders returns one record per order (filled_qty grows while it
      // fills), so the order id is the fill identity.
      orderIdIsFillId: true
    });
  }

  // Alpaca's parameter is `env` (live or paper). Without it the consent
  // screen asks the user to authorize a live and a paper account together,
  // so each card names the one it is for.
  applyAuthorizationParams(url, options = {}) {
    url.searchParams.set('env', options.environment === 'paper' ? 'paper' : 'live');
  }

  async fetchConnectionProfile(accessToken, options = {}) {
    const environment = options.environment || 'live';
    const account = await this.getAccount(accessToken, environment);
    return {
      externalAccountId: account.id || account.account_number || null,
      accountLabel: `Alpaca ${environment}`,
      environment,
      metadata: {
        accountNumber: account.account_number || null,
        status: account.status || null
      }
    };
  }

  async getAccount(accessToken, environment = 'live') {
    const response = await axios.get(`${getApiBase(environment)}/v2/account`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    return response.data || {};
  }

  /**
   * Every order submitted in the window. /v2/orders returns at most 500 per
   * call; `after`/`until` filter on submission time and are exclusive, and
   * direction=asc sorts by it. Each next page starts one millisecond before
   * the last order's submission time (Alpaca times carry microseconds), so
   * orders sharing that instant are not skipped; the overlap is dropped by
   * order id. (after_order_id cannot be combined with until.) Stops at
   * maxOrderPages with a warning rather than truncating silently.
   *
   * Returns { executions, warnings }.
   */
  async fetchExecutions(accessToken, connection, { startDate, endDate } = {}) {
    const environment = connection.brokerEnvironment || 'live';
    const maxPages = this.maxOrderPages || ORDER_PAGE_CAP;
    const orders = [];
    const seen = new Set();
    const warnings = [];
    let after = startDate || undefined;

    for (let page = 0; ; page++) {
      if (page >= maxPages) {
        warnings.push(`Alpaca returned more than ${maxPages * ORDER_PAGE_LIMIT} orders for this sync; orders submitted after ${after} were not fetched. Sync again from a later start date to import them.`);
        break;
      }
      const response = await axios.get(`${getApiBase(environment)}/v2/orders`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        params: {
          status: 'all',
          limit: ORDER_PAGE_LIMIT,
          after,
          until: endDate,
          direction: 'asc',
          nested: true
        }
      });
      const batch = Array.isArray(response.data) ? response.data : [];
      let added = 0;
      for (const order of batch) {
        const id = order?.id != null ? String(order.id) : null;
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        orders.push(order);
        added++;
      }
      if (batch.length < ORDER_PAGE_LIMIT) break;

      const lastMs = Date.parse(batch[batch.length - 1]?.submitted_at);
      if (!Number.isFinite(lastMs)) {
        warnings.push('Alpaca returned an order without a submission time, so later orders could not be paged; sync again from a later start date to import them.');
        break;
      }
      if (added === 0) {
        // A full page submitted within one millisecond: step past it.
        warnings.push(`More than ${ORDER_PAGE_LIMIT} Alpaca orders were submitted at the same moment (${new Date(lastMs).toISOString()}); some of them may not have been imported.`);
        after = new Date(lastMs + 1).toISOString();
      } else {
        after = new Date(lastMs - 1).toISOString();
      }
    }

    const executions = orders.flatMap(order => {
      if (Array.isArray(order.fills) && order.fills.length) {
        return order.fills.map(fill => ({ ...fill, _order: order }));
      }
      // nested=true rolls bracket/OCO/OTO children up under `legs`. Each leg
      // is an order of its own that fills (or is canceled) independently of
      // the parent, which is itself the entry, so all of them are records.
      const legs = Array.isArray(order.legs) ? order.legs : [];
      return [order, ...legs];
    });
    return { executions, warnings };
  }

  storedInstrumentType(row) {
    return row.instrument_type === 'stock' ? alpacaInstrumentType(null, row.symbol) : row.instrument_type;
  }

  mapExecutionToFill(execution) {
    // Two shapes: an order (own filled_qty / filled_avg_price / filled_at)
    // or a fill record nested under one (_order). An order's figures are its
    // own; a canceled bracket leg must not borrow its parent's price or time.
    const order = execution._order || execution;
    const isFill = Boolean(execution._order);
    const symbol = execution.symbol || order.symbol;
    const quantity = Math.abs(Number((isFill ? execution.qty : (execution.filled_qty ?? execution.qty)) || 0));
    const price = Number(execution.price || execution.filled_avg_price || 0);
    const time = execution.transaction_time || execution.filled_at || (isFill ? order.filled_at : execution.submitted_at);

    if (!symbol || !quantity || !price || !time) return null;

    const action = String(execution.side || order.side || '').toLowerCase() === 'sell' ? 'sell' : 'buy';
    const orderId = isFill ? (execution.order_id || order.id) : (execution.order_id || execution.id);

    return {
      symbol,
      action,
      quantity,
      price,
      time,
      commission: 0,
      fees: 0,
      instrumentType: alpacaInstrumentType(execution.asset_class || order.asset_class, symbol),
      accountIdentifier: order.account_id ? `****${String(order.account_id).slice(-4)}` : null,
      orderId: orderId ? String(orderId) : null,
      // A nested fill record's own id identifies the fill.
      ...(isFill && execution.id ? { executionId: String(execution.id) } : {})
    };
  }
}

module.exports = new AlpacaService();
