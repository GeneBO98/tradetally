/**
 * Sector valuations: forward and trailing P/E for each GICS sector and for the
 * S&P 500, the index's sector weights, and which sector each S&P 500 company
 * belongs to.
 *
 * Source: State Street's public pages and daily holdings files for the Select
 * Sector SPDR funds, which split the S&P 500 into its 11 sectors, and SPY. No
 * API key is needed.
 *
 * Everything lives in one market_risk_cache row. Requests never wait for the
 * download: stale or missing data triggers a background refresh. A source that
 * fails keeps its last good reading, which carries its own date.
 */

const axios = require('axios');
const cheerio = require('cheerio');
const db = require('../config/database');
const xlsxRows = require('../utils/xlsxRows');
const { SECTORS, toGicsSector, normalizeTicker } = require('../utils/gicsSectors');

const LOG_PREFIX = '[SECTOR-VALUATION]';
const CACHE_KEY = 'sector_valuations';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PARTIAL_MAX_AGE_MS = 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
// A reading older than this no longer describes the market, so it is hidden.
const EXPIRES_MS = 45 * 24 * 60 * 60 * 1000;
const CONCURRENCY = 4;

const PAGE_URL = 'https://www.ssga.com/us/en/intermediary/etfs/';
const HOLDINGS_URL = 'https://www.ssga.com/us/en/intermediary/library-content/products/fund-data/etfs/us/holdings-daily-us-en-';
const MARKET_PAGE = 'state-street-spdr-sp-500-etf-trust-spy';
const SECTOR_FUND_PAGES = {
  'Communication Services': ['xlc', 'communication-services'],
  'Consumer Discretionary': ['xly', 'consumer-discretionary'],
  'Consumer Staples': ['xlp', 'consumer-staples'],
  Energy: ['xle', 'energy'],
  Financials: ['xlf', 'financial'],
  'Health Care': ['xlv', 'health-care'],
  Industrials: ['xli', 'industrial'],
  'Information Technology': ['xlk', 'technology'],
  Materials: ['xlb', 'materials'],
  'Real Estate': ['xlre', 'real-estate'],
  Utilities: ['xlu', 'utilities']
};

const clean = text => String(text || '').replace(/\s+/g, ' ').trim();

function toIsoDate(text) {
  const match = clean(text).match(/as of ([A-Z][a-z]{2}) (\d{1,2}) (\d{4})/i);
  if (!match) return null;
  const date = new Date(`${match[1]} ${match[2]}, ${match[3]} UTC`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

/** P/E of a fund's index, plus its sector weights when the page lists them. */
function parseFundPage(html) {
  const $ = cheerio.load(html);
  const reading = { forward_pe: null, trailing_pe: null, as_of: null };

  $('tr').each((_, row) => {
    const label = $(row).find('.label').first().clone();
    label.find('.info').remove();
    const name = clean(label.text());
    if (name !== 'Price/Earnings Ratio FY1' && name !== 'Price/Earnings') return;
    const heading = clean($(row).closest('.section-content').prev().text());
    if (!heading.startsWith('Index Characteristics')) return;
    const ratio = Number(clean($(row).find('td.data').first().text()).replace(/,/g, ''));
    if (!(ratio > 0 && ratio < 500)) return;
    reading[name === 'Price/Earnings' ? 'trailing_pe' : 'forward_pe'] = ratio;
    reading.as_of = toIsoDate(heading);
  });

  const weights = {};
  $('h3').filter((_, heading) => clean($(heading).text()).startsWith('Index Sector Breakdown'))
    .first().parent().find('tbody tr').each((_, row) => {
      const sector = toGicsSector(clean($(row).find('td').eq(0).text()));
      const weight = parseFloat($(row).find('td').eq(1).text());
      if (sector && weight >= 0) weights[sector] = weight;
    });

  return { reading, weights };
}

/** Tickers held by a sector fund. */
function parseHoldings(buffer) {
  const rows = xlsxRows(buffer);
  const header = rows.findIndex(row => row.A === 'Name' && row.B === 'Ticker');
  if (header < 0) throw new Error('Holdings file has no ticker column');
  // Cash and index futures have no SEDOL ("-"); footnotes have no ticker.
  return rows.slice(header + 1)
    .filter(row => row.B && row.D && row.D !== '-')
    .map(row => normalizeTicker(row.B));
}

async function download(url, responseType) {
  const { data } = await axios.get(url, {
    timeout: 20000,
    responseType,
    maxContentLength: 10 * 1024 * 1024,
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; market-data-client/1.0)' }
  });
  return data;
}

class SectorValuationService {
  constructor() {
    this.refreshing = null;
    this.lastFailedAt = 0;
  }

  /**
   * Cached valuations, or null while the first download runs.
   * @returns {Promise<{ data: object|null, refreshing: boolean }>}
   */
  async getValuations() {
    let row = null;
    try {
      const result = await db.query(
        'SELECT payload, fetched_at FROM market_risk_cache WHERE cache_key = $1', [CACHE_KEY]
      );
      row = result.rows[0] || null;
    } catch (error) {
      console.error(`${LOG_PREFIX} Failed to read cache:`, error.message);
    }

    const age = row ? Date.now() - new Date(row.fetched_at).getTime() : Infinity;
    if (age > (row?.payload.complete ? MAX_AGE_MS : PARTIAL_MAX_AGE_MS)) {
      this.refreshInBackground(row?.payload);
    }
    return { data: row ? this.withoutExpired(row.payload) : null, refreshing: Boolean(this.refreshing) };
  }

  withoutExpired(payload) {
    const current = item => Boolean(item?.as_of) && Date.now() - Date.parse(item.as_of) < EXPIRES_MS;
    return {
      market: current(payload.market) ? payload.market : null,
      sectors: Object.fromEntries(Object.entries(payload.sectors || {}).filter(([, item]) => current(item))),
      // Weights and membership drift slowly, so an old copy still beats none.
      weights: payload.weights || {},
      members: payload.members || {}
    };
  }

  refreshInBackground(previous) {
    if (this.refreshing || Date.now() - this.lastFailedAt < RETRY_MS) return;
    this.refreshing = this.refresh(previous)
      .catch(error => {
        this.lastFailedAt = Date.now();
        console.error(`${LOG_PREFIX} Refresh failed:`, error.message);
      })
      .finally(() => { this.refreshing = null; });
  }

  async refresh(previous = {}) {
    const payload = {
      market: previous.market || null,
      weights: previous.weights || {},
      sectors: { ...previous.sectors },
      members: { ...previous.members }
    };

    const jobs = [async () => {
      const { reading, weights } = parseFundPage(await download(PAGE_URL + MARKET_PAGE, 'text'));
      const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0);
      if (Object.keys(weights).length === SECTORS.length && Math.abs(total - 100) < 2) payload.weights = weights;
      else throw new Error('S&P 500 sector weights are incomplete');
      if (!reading.forward_pe) throw new Error('S&P 500 P/E not found');
      payload.market = reading;
    }];
    for (const [sector, [ticker, slug]] of Object.entries(SECTOR_FUND_PAGES)) {
      jobs.push(async () => {
        const url = `${PAGE_URL}state-street-${slug}-select-sector-spdr-etf-${ticker}`;
        const { reading } = parseFundPage(await download(url, 'text'));
        if (!reading.forward_pe) throw new Error(`${sector} P/E not found`);
        payload.sectors[sector] = reading;
      }, async () => {
        const members = parseHoldings(Buffer.from(await download(`${HOLDINGS_URL}${ticker}.xlsx`, 'arraybuffer')));
        if (members.length < 10) throw new Error(`${sector} holdings are incomplete`);
        payload.members[sector] = members;
      });
    }

    let failures = 0;
    const queue = [...jobs];
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length) {
        try {
          await queue.shift()();
        } catch (error) {
          failures++;
          console.warn(`${LOG_PREFIX} Source failed: ${error.message}`);
        }
      }
    }));
    if (failures === jobs.length) throw new Error('All sector valuation sources failed');

    payload.complete = failures === 0;
    await db.query(
      `INSERT INTO market_risk_cache (cache_key, payload, fetched_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (cache_key) DO UPDATE SET payload = $2, fetched_at = NOW()`,
      [CACHE_KEY, JSON.stringify(payload)]
    );
    console.log(`${LOG_PREFIX} Refreshed ${jobs.length - failures}/${jobs.length} sources`);
    return payload;
  }
}

module.exports = new SectorValuationService();
module.exports.parseFundPage = parseFundPage;
module.exports.parseHoldings = parseHoldings;
