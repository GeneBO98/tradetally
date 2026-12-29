/**
 * Optional crowd data from AssetFeed: how often a ticker was mentioned on each
 * day and a sentiment index from 0 (very bearish) to 100 (very bullish).
 * https://assetfeed.com/market-data/api?utm_source=github&utm_medium=pr&utm_campaign=integrations&utm_content=tradetally
 *
 * Off unless ASSETFEED_API_KEY is set. The data contains no prices, arrives with
 * a delay and is not a trading signal.
 */
const axios = require('axios');
const logger = require('../utils/logger');

const API_URL = 'https://api.assetfeed.com/api/v2/get_chart_data';
const ALLOWED_DAYS = [3, 7, 14, 30, 90, 180, 365];
const TICKER = /^[A-Z][A-Z0-9.-]{0,9}$/;
const CACHE_MS = 12 * 60 * 60 * 1000; // the data is daily
const ERROR_CACHE_MS = 15 * 60 * 1000;
const MAX_CACHED = 500;

const cache = new Map();

function explain(status, days) {
  if (status === 401) return 'AssetFeed rejected the key. Check ASSETFEED_API_KEY.';
  if (status === 403) return `The key does not allow ${days} days of history. Lower ASSETFEED_DAYS.`;
  if (status === 402 || status === 429) return 'The request limit of the key is reached (AssetFeed).';
  return 'AssetFeed data could not be loaded.';
}

async function fetchSeries(assetClass, symbol, kind, days, apiKey) {
  const { data } = await axios.get(API_URL, {
    params: { class: assetClass, identifier: symbol, kind, days },
    headers: { Authorization: `Bearer ${apiKey}` },
    timeout: 10000,
    maxRedirects: 0 // never resend the key to another address
  });
  return data.data.series;
}

// 422 means AssetFeed has no such series
const orEmpty = error => {
  if (error.response?.status === 422) return [];
  throw error;
};

async function loadDays(symbol, days, apiKey) {
  for (const assetClass of ['stock', 'etf']) {
    let mentions;
    try {
      mentions = await fetchSeries(assetClass, symbol, 'mentions', days, apiKey);
    } catch (error) {
      if (error.response?.status === 422) continue;
      throw error;
    }
    const sentiment = await fetchSeries(assetClass, symbol, 'index', days, apiKey).catch(orEmpty);

    const byDate = new Map();
    for (const { date, value } of mentions) byDate.set(date, { date, mentions: value, sentiment: null });
    for (const { date, value } of sentiment) {
      byDate.set(date, { mentions: null, ...byDate.get(date), date, sentiment: value });
    }
    return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
  }
  return [];
}

async function getCrowdMentions(rawSymbol) {
  const apiKey = (process.env.ASSETFEED_API_KEY || '').trim();
  if (!apiKey) return { configured: false };

  const symbol = String(rawSymbol || '').trim().toUpperCase();
  if (!TICKER.test(symbol)) return { configured: true, symbol, days: [] };

  const days = Number(process.env.ASSETFEED_DAYS || 7);
  if (!ALLOWED_DAYS.includes(days)) {
    return { configured: true, symbol, error: `ASSETFEED_DAYS must be one of ${ALLOWED_DAYS.join(', ')}.` };
  }

  const cacheKey = `${symbol}:${days}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.result;

  let result;
  let lifetime = CACHE_MS;
  try {
    result = { configured: true, symbol, days: await loadDays(symbol, days, apiKey) };
  } catch (error) {
    const status = error.response?.status;
    logger.warn(`[ASSETFEED] ${symbol}: ${status ? `HTTP ${status}` : error.message}`);
    result = { configured: true, symbol, error: explain(status, days) };
    lifetime = ERROR_CACHE_MS;
  }

  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
  cache.set(cacheKey, { result, expires: Date.now() + lifetime });
  return result;
}

module.exports = { getCrowdMentions, clearCache: () => cache.clear() };
