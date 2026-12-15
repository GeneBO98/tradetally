const axios = require('axios');
const { parse } = require('csv-parse/sync');

const directory_url = 'https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv';
let listings = [];
let refresh_at = 0;
let pending;

async function refresh() {
  try {
    const { data } = await axios.get(directory_url, {
      timeout: 3000,
      maxContentLength: 2000000,
      responseType: 'text',
      headers: { 'User-Agent': 'Mozilla/5.0 (TradeTally symbol directory)' }
    });
    const rows = parse(data, { columns: true, trim: true, bom: true, skip_empty_lines: true });
    const next = rows.filter(row => /^[A-Z0-9&.-]{1,17}$/.test(row.SYMBOL || '') && row['NAME OF COMPANY'])
      .map(row => ({
        symbol: row.SYMBOL + '.NS',
        company_name: row['NAME OF COMPANY'],
        exchange: 'NSE',
        logo: null,
        source: 'nse'
      }));
    // Reject truncated downloads and unexpected schemas before replacing good data.
    if (next.length < 1000) throw new Error('Incomplete NSE equity directory');
    listings = next;
    refresh_at = Date.now() + 86400000;
  } catch (error) {
    refresh_at = Date.now() + 300000;
    console.warn('[NSE] Directory refresh failed:', error.message);
  } finally {
    pending = null;
  }
}

async function search(query) {
  const term = query.replace(/^NSE:\s*/, '');
  if (term.length < 2) return [];
  if (Date.now() >= refresh_at) {
    pending ||= refresh();
    if (!listings.length) await pending;
  }

  const exact = [];
  const prefixes = [];
  const names = [];
  for (const item of listings) {
    if (item.symbol === term || item.symbol === term + '.NS') exact.push(item);
    else if (item.symbol.startsWith(term)) prefixes.push(item);
    else if (term.length >= 3 && item.company_name.toUpperCase().includes(term)) names.push(item);
  }
  return [...exact, ...prefixes, ...names].slice(0, 5);
}

module.exports = { search };
