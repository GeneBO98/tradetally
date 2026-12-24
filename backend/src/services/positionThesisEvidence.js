const finnhub = require('../utils/finnhub');
const FundamentalDataService = require('./fundamentalDataService');
const AIChatContext = require('./aiChatContext');

// The news and figures a position's stated reason is checked against. Every
// item gets an id the model has to cite, and the page shows the item from here
// rather than anything the model wrote about it.

const NEWS_DAYS = 30;
const MAX_NEWS = 30;
const MAX_NEWS_PER_DAY = 4;
const REQUEST_TIMEOUT_MS = 20000;

// News and fundamentals are looked up by company ticker. A coin, currency pair
// or futures root can share its ticker with an unrelated company.
const COMPANY_TYPES = new Set(['stock', 'etf', 'option']);

const COMPANY_NOISE = new Set(['the', 'inc', 'corp', 'corporation', 'company', 'co', 'ltd', 'plc', 'group', 'holdings', 'holding', 'limited', 'trust', 'class', 'international', 'technologies', 'american', 'first', 'united', 'general', 'national']);
const REASON_NOISE = new Set(['about', 'after', 'because', 'been', 'before', 'being', 'believe', 'bought', 'buying', 'could', 'have', 'into', 'just', 'like', 'long', 'more', 'most', 'over', 'should', 'some', 'stock', 'than', 'that', 'their', 'them', 'there', 'they', 'think', 'this', 'very', 'want', 'which', 'will', 'with', 'would', 'company', 'shares', 'price']);

const number = value => AIChatContext.toNumber(value);
const words = text => String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9'-]{2,}/g) || [];
const isoDay = date => date.toISOString().slice(0, 10);
const daysFromNow = days => isoDay(new Date(Date.now() + days * 86400000));
const pct = value => `${value.toFixed(1)}%`;
const compact = value => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(value);
const safeUrl = value => /^https?:\/\//i.test(String(value || '')) ? String(value).slice(0, 1000) : null;

function isCheckable(position) {
  const symbol = String(position.symbol || '');
  return COMPANY_TYPES.has(String(position.instrumentType || 'stock').toLowerCase())
    && /^[A-Z0-9.-]+$/i.test(symbol)
    && !finnhub.isCryptoSymbol(symbol);
}

/**
 * Pick the articles worth reading. A ticker feed is mostly market round-ups, so
 * articles that name the company or share words with the reason come first, with
 * a cap per day so one busy day does not crowd out the rest of the month.
 */
function selectNews(articles, { symbol, companyName = '', reason = '' }) {
  const names = new Set(words(companyName).filter(word => !COMPANY_NOISE.has(word)));
  const topics = new Set(words(reason).filter(word => word.length > 3 && !REASON_NOISE.has(word)));
  const ticker = new RegExp(`(^|[^A-Za-z0-9])${symbol.replace(/[.\\-]/g, '\\$&')}([^A-Za-z0-9]|$)`);
  const seen = new Set();
  const perDay = new Map();

  return (articles || [])
    .map(article => {
      const title = AIChatContext.stripHtml(article.headline, 240);
      const detail = AIChatContext.stripHtml(article.summary, 400);
      const titleWords = new Set(words(title));
      const allWords = new Set([...titleWords, ...words(detail)]);
      const named = list => [...names].some(name => list.has(name));
      const score = (ticker.test(title) || named(titleWords) ? 3 : 0)
        + (ticker.test(detail) || named(allWords) ? 1 : 0)
        + Math.min(3, [...topics].filter(topic => allWords.has(topic)).length);
      return { title, detail, score, time: Number(article.datetime) || 0, source: article.source, url: article.url };
    })
    .filter(article => article.title && article.time && article.score > 0)
    .sort((a, b) => b.score - a.score || b.time - a.time)
    .filter(article => {
      const key = article.title.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      const day = isoDay(new Date(article.time * 1000));
      perDay.set(day, (perDay.get(day) || 0) + 1);
      return perDay.get(day) <= MAX_NEWS_PER_DAY;
    })
    .slice(0, MAX_NEWS)
    .sort((a, b) => b.time - a.time)
    .map(article => ({
      kind: 'news',
      title: article.title,
      detail: article.detail && article.detail !== article.title ? article.detail : null,
      source: article.source ? String(article.source).slice(0, 80) : null,
      url: safeUrl(article.url),
      date: isoDay(new Date(article.time * 1000))
    }));
}

const figure = (title, extra = {}) => ({ kind: 'fundamental', title, detail: null, source: null, url: null, date: null, ...extra });

function earningsFacts(rows, symbol) {
  const today = isoDay(new Date());
  const own = (rows || [])
    .filter(row => String(row.symbol || '').toUpperCase() === symbol.toUpperCase() && row.date)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const reported = own.filter(row => number(row.epsActual) !== null).slice(0, 2).map(row => {
    const versus = (actual, estimate, format) => {
      const gap = estimate ? ` (${pct(Math.abs((actual - estimate) / estimate) * 100)} ${actual >= estimate ? 'above' : 'below'})` : '';
      return estimate === null ? format(actual) : `${format(actual)} against ${format(estimate)} expected${gap}`;
    };
    const parts = [`EPS ${versus(number(row.epsActual), number(row.epsEstimate), value => value.toFixed(2))}`];
    if (number(row.revenueActual) !== null) parts.push(`revenue ${versus(number(row.revenueActual), number(row.revenueEstimate), compact)}`);
    const period = row.quarter && row.year ? `Q${row.quarter} ${row.year} ` : '';
    return { ...figure(`${period}earnings: ${parts.join(', ')}`), kind: 'earnings', date: row.date };
  });
  const next = own.filter(row => number(row.epsActual) === null && row.date >= today).pop();
  if (next) reported.push({ ...figure(`Next earnings report is due ${next.date}`), kind: 'earnings', date: next.date });
  return reported;
}

/**
 * Latest filing against the same period a year earlier. Providers differ on
 * whether a quarterly row is one quarter or the year to date, so only the
 * change between matching periods is stated, never the amount.
 */
function filingFacts(periods) {
  const latest = (periods || [])[0];
  const quarter = latest?.fiscalQuarter ?? latest?.quarter;
  if (!latest || !quarter) return [];
  const year = latest.fiscalYear ?? latest.year;
  const prior = periods.find(row => (row.fiscalYear ?? row.year) === year - 1 && (row.fiscalQuarter ?? row.quarter) === quarter);
  if (!prior) return [];

  const filed = latest.filingDate ? new Date(latest.filingDate) : null;
  const date = filed && !Number.isNaN(filed.getTime()) ? isoDay(filed) : null;
  const label = `Q${quarter} ${year} filing, against the same period a year earlier`;
  const facts = [];
  // Zero stands for "not reported" in some filings, so it is not a baseline.
  const growth = (name, key) => {
    const now = number(latest[key]);
    const then = number(prior[key]);
    if (now === null || now === 0 || then === null || then <= 0) return;
    const change = ((now - then) / then) * 100;
    facts.push(figure(`${label}: ${name} ${change >= 0 ? 'up' : 'down'} ${pct(Math.abs(change))}`, { date }));
  };
  growth('revenue', 'revenue');
  growth('operating income', 'operatingIncome');
  growth('net income', 'netIncome');
  growth('total debt', 'totalDebt');

  const margin = row => number(row.revenue) > 0 && number(row.operatingIncome) !== null
    ? (number(row.operatingIncome) / number(row.revenue)) * 100 : null;
  if (margin(latest) !== null && margin(prior) !== null) {
    facts.push(figure(`${label}: operating margin ${pct(margin(latest))}, was ${pct(margin(prior))}`, { date }));
  }
  return facts;
}

function metricFacts(payload) {
  const metric = payload?.metric;
  if (!metric) return [];
  const facts = [];
  const value = key => number(metric[key]);
  const add = (key, text, extra) => {
    if (value(key) !== null) facts.push(figure(text(value(key)), extra));
  };
  const againstFiveYears = (name, now, average) => {
    if (value(now) === null) return;
    facts.push(figure(`${name}: ${pct(value(now))} over the last 12 months${value(average) === null ? '' : `, ${pct(value(average))} five-year average`}`));
  };
  const volatile = { volatile: true };

  add('revenueGrowthTTMYoy', v => `Revenue growth over the last 12 months, year over year: ${pct(v)}`);
  add('epsGrowthTTMYoy', v => `EPS growth over the last 12 months, year over year: ${pct(v)}`);
  add('revenueGrowth5Y', v => `Revenue growth per year over five years: ${pct(v)}`);
  againstFiveYears('Gross margin', 'grossMarginTTM', 'grossMargin5Y');
  againstFiveYears('Operating margin', 'operatingMarginTTM', 'operatingMargin5Y');
  againstFiveYears('Return on equity', 'roeTTM', 'roe5Y');
  add('totalDebt/totalEquityQuarterly', v => `Total debt to equity: ${v.toFixed(2)}`);
  add('currentRatioQuarterly', v => `Current ratio: ${v.toFixed(2)}`);
  add('payoutRatioTTM', v => `Share of earnings paid as dividends: ${pct(v)}`);
  add('dividendGrowthRate5Y', v => `Dividend growth per year over five years: ${pct(v)}`);
  add('currentDividendYieldTTM', v => `Dividend yield: ${pct(v)}`, volatile);
  add('peTTM', v => `Price to earnings over the last 12 months: ${v.toFixed(1)}`, volatile);
  add('psTTM', v => `Price to sales over the last 12 months: ${v.toFixed(1)}`, volatile);
  add('13WeekPriceReturnDaily', v => `Share price change over 13 weeks: ${pct(v)}`, volatile);
  add('52WeekPriceReturnDaily', v => `Share price change over 52 weeks: ${pct(v)}`, volatile);
  add('priceRelativeToS&P50052Week', v => `Share price change over 52 weeks compared with the S&P 500: ${pct(v)}`, volatile);
  return facts;
}

/**
 * @returns {{ items: Object[], company: string|null, news: string, fundamentals: string }}
 *   news/fundamentals are 'ok', 'empty', 'failed' or 'unsupported'.
 */
async function collectEvidence(position, reason, { userId, background = false } = {}) {
  if (!isCheckable(position) || !finnhub.isConfigured()) {
    return { items: [], company: null, news: 'unsupported', fundamentals: 'unsupported' };
  }
  const { symbol } = position;
  const options = { userId, background };
  const limit = promise => AIChatContext.withTimeout(promise, REQUEST_TIMEOUT_MS);
  const [profile, news, earnings, metrics, filings] = await Promise.allSettled([
    limit(finnhub.getCompanyProfile(symbol, options)),
    limit(finnhub.getCompanyNews(symbol, daysFromNow(-NEWS_DAYS), daysFromNow(0), options)),
    limit(finnhub.getEarningsCalendar(daysFromNow(-100), daysFromNow(60), symbol)),
    limit(finnhub.getBasicFinancials(symbol, options)),
    limit(FundamentalDataService.getFinancials(symbol, 8, false, 'quarterly'))
  ]);
  const got = result => result.status === 'fulfilled' ? result.value : null;
  const company = got(profile)?.name || null;

  const articles = selectNews(got(news), { symbol, companyName: company, reason });
  const figures = [...earningsFacts(got(earnings), symbol), ...filingFacts(got(filings)), ...metricFacts(got(metrics))];
  const state = (items, results) => items.length ? 'ok' : results.some(result => result.status === 'rejected') ? 'failed' : 'empty';

  return {
    items: [
      ...articles.map((item, index) => ({ id: `N${index + 1}`, ...item })),
      ...figures.map((item, index) => ({ id: `F${index + 1}`, ...item }))
    ],
    company,
    news: state(articles, [news]),
    fundamentals: state(figures, [earnings, metrics, filings])
  };
}

module.exports = { collectEvidence, selectNews, earningsFacts, filingFacts, metricFacts, isCheckable, NEWS_DAYS };
