/**
 * Coinbase Advanced Trade sync (spot fills) with a CDP API key.
 *
 * Built against Coinbase's docs, fetched 2026-12-01:
 *   Auth (CDP keys, ES256 JWT per request):
 *     https://docs.cdp.coinbase.com/coinbase-app/authentication-authorization/api-key-authentication
 *   REST base URL: https://docs.cdp.coinbase.com/coinbase-app/advanced-trade-apis/rest-api
 *   List fills: https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/orders/list-fills
 *   Key permissions: https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/data-api/get-api-key-permissions
 *
 * JWT: header { alg: ES256, kid: <key name>, nonce, typ: JWT }, claims
 * { iss: 'cdp', sub: <key name>, nbf, exp: nbf + 120, uri: 'GET api.coinbase.com/<path>' }
 * (no query string in `uri`). Coinbase App keys must be ECDSA; Ed25519 keys
 * are not accepted, so the form asks for an ECDSA key. Node's crypto signs
 * ES256 with dsaEncoding 'ieee-p1363' (raw r||s, as JWS requires).
 *
 * Only SPOT fills are synced (product_types=SPOT). US derivatives / INTX
 * perpetuals have contract sizes and funding that this mapping does not
 * model, and equities are out of scope. Fills with size_in_quote=true report
 * `size` in quote currency; base quantity = size / price (behaviour also used
 * by the nautilus-trader Coinbase adapter; not verified against a live key).
 * `commission` is in the quote currency.
 */
const { normalizePositionQuantity } = require('../../utils/tradeQuantity');
const axios = require('axios');
const crypto = require('crypto');
const { CryptoExchangeBase, normalizeAsset, settlementCurrency, safeError, toIso } = require('./cryptoExchangeBase');

const API_HOST = 'api.coinbase.com';
const API_BASE = `https://${API_HOST}`;
const FILLS_PATH = '/api/v3/brokerage/orders/historical/fills';
const PERMISSIONS_PATH = '/api/v3/brokerage/key_permissions';
const PAGE_SIZE = 100;
const MAX_PAGES = 2000;
const KEY_NAME_PATTERN = /^organizations\/[A-Za-z0-9-]+\/apiKeys\/[A-Za-z0-9-]+$/;

function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function parsePrivateKey(raw) {
  const pem = String(raw || '').replace(/\\n/g, '\n').trim();
  if (!pem.includes('-----BEGIN')) {
    throw safeError('Paste the full ECDSA private key, including the BEGIN and END lines. Ed25519 keys are not supported by Coinbase Advanced Trade.', { status: 400 });
  }
  let key;
  try {
    key = crypto.createPrivateKey(pem);
  } catch (_) {
    throw safeError('The Coinbase private key could not be read. Paste it exactly as downloaded.', { status: 400 });
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw safeError('Coinbase Advanced Trade needs an ECDSA (ES256) API key. Create the key with the ECDSA signature algorithm.', { status: 400 });
  }
  return key;
}

function buildJwt(keyName, privateKey, method, path, now = Date.now()) {
  const key = typeof privateKey === 'string' ? parsePrivateKey(privateKey) : privateKey;
  const issuedAt = Math.floor(now / 1000);
  const header = { alg: 'ES256', kid: keyName, nonce: crypto.randomBytes(16).toString('hex'), typ: 'JWT' };
  const claims = { iss: 'cdp', sub: keyName, nbf: issuedAt, exp: issuedAt + 120, uri: `${method} ${API_HOST}${path}` };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${base64url(signature)}`;
}

function splitProduct(productId) {
  const [base, quote, ...rest] = String(productId || '').toUpperCase().split('-');
  if (!base || !quote || rest.length) return null;
  return { base: normalizeAsset(base), quote };
}

class CoinbaseService extends CryptoExchangeBase {
  constructor() {
    super({ brokerType: 'coinbase', displayName: 'Coinbase', logPrefix: 'COINBASE' });
    this.descriptor = {
      brokerType: 'coinbase',
      displayName: 'Coinbase',
      category: 'crypto',
      abbrev: 'CB',
      tagline: 'Advanced Trade spot fills',
      docsUrl: 'https://portal.cdp.coinbase.com/projects/api-keys',
      credentialFields: [
        {
          key: 'key_name', label: 'API key name', type: 'text', required: true,
          help: 'Looks like organizations/…/apiKeys/…'
        },
        {
          key: 'private_key', label: 'Private key', type: 'textarea', required: true,
          help: 'The ECDSA private key, from -----BEGIN EC PRIVATE KEY----- to the END line.'
        }
      ],
      setupSteps: [
        'Open the Coinbase Developer Platform and create a Secret API key.',
        'Under advanced settings choose the ECDSA signature algorithm (Ed25519 keys do not work with Advanced Trade).',
        'Select the portfolio to sync and grant the View permission only. Leave Trade and Transfer off.',
        'Paste the key name and private key here. Spot fills are synced; futures and perpetuals are not.'
      ]
    };
  }

  credentials(bundle = {}) {
    const keyName = String(bundle.key_name || '').trim();
    if (!KEY_NAME_PATTERN.test(keyName)) {
      throw safeError('The Coinbase API key name should look like organizations/{org_id}/apiKeys/{key_id}.', { status: 400 });
    }
    return { keyName, privateKey: parsePrivateKey(bundle.private_key) };
  }

  async request(creds, path, params = {}, retries = 3) {
    const token = buildJwt(creds.keyName, creds.privateKey, 'GET', path);
    try {
      return await axios.get(`${API_BASE}${path}`, {
        params,
        // product_types and other array filters use repeated keys (explode).
        paramsSerializer: { indexes: null },
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        timeout: 30000,
        maxRedirects: 0
      });
    } catch (error) {
      const status = error.response?.status;
      const transient = !status || status === 408 || status === 429 || status >= 500;
      if (transient && retries > 0) {
        const retryAfter = Number(error.response?.headers?.['retry-after']);
        await this.sleep(Math.min(30000, Math.max(1000, (retryAfter || (4 - retries) * 2) * 1000)));
        return this.request(creds, path, params, retries - 1);
      }
      // Axios errors carry the request headers (the bearer JWT); surface a new error.
      if (status === 401) throw safeError('Coinbase rejected the API key. Check the key name and private key, or create a new key.', { status: 400 });
      if (status === 403) throw safeError('This Coinbase API key does not have the View permission.', { status: 400 });
      throw safeError(`Coinbase could not complete the request${status ? ` (HTTP ${status})` : ''}. Please try syncing again.`, { transient });
    }
  }

  async validateCredentials(bundle) {
    let creds;
    try {
      creds = this.credentials(bundle);
    } catch (error) {
      return { valid: false, message: error.message };
    }
    try {
      const { data } = await this.request(creds, PERMISSIONS_PATH, {}, 1);
      if (!data || data.can_view !== true) {
        return { valid: false, message: 'This Coinbase API key does not have the View permission.' };
      }
      const writable = data.can_trade || data.can_transfer;
      return {
        valid: true,
        message: writable
          ? 'Coinbase connection is valid. This key can also trade or transfer; a view-only key is recommended.'
          : 'Coinbase connection is valid',
        accountId: data.portfolio_uuid ? String(data.portfolio_uuid) : null,
        metadata: { portfolio_type: data.portfolio_type || null, can_trade: Boolean(data.can_trade), can_transfer: Boolean(data.can_transfer) }
      };
    } catch (error) {
      return { valid: false, message: error.message };
    }
  }

  accountIdentifier(connection) {
    const id = connection.externalAccountId;
    return id ? `coinbase:${String(id).slice(0, 8)}` : null;
  }

  async fetchFills(connection, { startDate } = {}) {
    const creds = this.credentials(connection.apiCredentials);
    const params = { limit: PAGE_SIZE, product_types: ['SPOT'] };
    if (startDate) params.start_sequence_timestamp = toIso(`${String(startDate).slice(0, 10)}T00:00:00Z`);

    const raw = new Map();
    const seenCursors = new Set();
    let cursor = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data } = await this.request(creds, FILLS_PATH, cursor ? { ...params, cursor } : params);
      if (data?.proof_token_required) {
        throw safeError('Coinbase requires an extra verification step (EU SCA) before it shares fill history with this key. Approve API history access in Coinbase, then sync again.');
      }
      const fills = Array.isArray(data?.fills) ? data.fills : [];
      for (const fill of fills) {
        const id = fill.entry_id || fill.trade_id;
        if (id && !raw.has(String(id))) raw.set(String(id), fill);
      }
      const next = data?.cursor ? String(data.cursor) : '';
      if (!next || fills.length === 0) {
        cursor = null;
        break;
      }
      if (seenCursors.has(next)) throw safeError('Coinbase returned a repeated pagination cursor');
      seenCursors.add(next);
      cursor = next;
    }
    if (cursor) throw safeError('Coinbase fill history exceeded the maximum supported page count');

    const skippedQuotes = new Set();
    const fills = [];
    let index = 0;
    // The API returns newest first; sequence keeps same-timestamp ties in
    // chronological order once the cycle builder sorts ascending.
    for (const fill of [...raw.values()].reverse()) {
      const mapped = this.mapFill(fill, connection, index++);
      if (mapped?.skippedQuote) skippedQuotes.add(mapped.skippedQuote);
      else if (mapped) fills.push(mapped);
    }
    const warnings = skippedQuotes.size
      ? [`Pairs quoted in another crypto asset are not synced: ${[...skippedQuotes].sort().join(', ')}.`]
      : [];
    return { fills, warnings };
  }

  mapFill(fill, connection, sequence = 0) {
    if (fill.trade_type && fill.trade_type !== 'FILL') return null;
    const product = splitProduct(fill.product_id);
    if (!product) return null;
    const currency = settlementCurrency(product.quote);
    if (!currency) return { skippedQuote: String(fill.product_id).toUpperCase() };

    const price = Number(fill.price);
    const size = Number(fill.size);
    const time = toIso(fill.trade_time);
    const action = String(fill.side || '').toLowerCase();
    if (!(price > 0) || !(size > 0) || !time || !['buy', 'sell'].includes(action)) return null;
    const quantity = normalizePositionQuantity(fill.size_in_quote === true ? size / price : size);
    if (!quantity) return null;
    const commission = Number(fill.commission ?? fill.commission_detail_total?.total_commission ?? 0);

    return {
      marketKey: `${product.base}-${currency}`,
      symbol: product.base,
      currency,
      action,
      quantity,
      price,
      time,
      fees: Number.isFinite(commission) ? commission : 0,
      executionId: String(fill.entry_id || fill.trade_id),
      orderId: fill.order_id || null,
      allowShort: false,
      sequence,
      extra: { product_id: String(fill.product_id).toUpperCase(), liquidity: fill.liquidity_indicator || null }
    };
  }
}

module.exports = new CoinbaseService();
module.exports.buildJwt = buildJwt;
module.exports.parsePrivateKey = parsePrivateKey;
module.exports.splitProduct = splitProduct;
