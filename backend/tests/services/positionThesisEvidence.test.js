jest.mock('../../src/utils/finnhub', () => ({
  isConfigured: jest.fn(() => true),
  isCryptoSymbol: jest.fn(symbol => symbol === 'BTC'),
  getCompanyProfile: jest.fn(), getCompanyNews: jest.fn(), getEarningsCalendar: jest.fn(), getBasicFinancials: jest.fn()
}));
jest.mock('../../src/services/fundamentalDataService', () => ({ getFinancials: jest.fn() }));

const finnhub = require('../../src/utils/finnhub');
const FundamentalDataService = require('../../src/services/fundamentalDataService');
const { collectEvidence, selectNews, earningsFacts, filingFacts, metricFacts, isCheckable } = require('../../src/services/positionThesisEvidence');

const day = 86400;
const now = Math.floor(Date.now() / 1000);
const article = (headline, extra = {}) => ({ headline, summary: '', source: 'Wire', url: 'https://example.com/a', datetime: now, ...extra });

beforeEach(() => {
  jest.clearAllMocks();
  finnhub.isConfigured.mockReturnValue(true);
  finnhub.isCryptoSymbol.mockImplementation(symbol => symbol === 'BTC');
  finnhub.getCompanyProfile.mockResolvedValue({ name: 'Acme Corp' });
  finnhub.getCompanyNews.mockResolvedValue([article('Acme wins a contract')]);
  finnhub.getEarningsCalendar.mockResolvedValue([]);
  finnhub.getBasicFinancials.mockResolvedValue({ metric: { payoutRatioTTM: 82.61 } });
  FundamentalDataService.getFinancials.mockResolvedValue([]);
});

describe('news selection', () => {
  const pick = (articles, extra) => selectNews(articles, { symbol: 'ACME', companyName: 'Acme Corp', ...extra }).map(item => item.title);

  test('drops round-ups that do not mention the company, and repeats', () => {
    expect(pick([article('Five stocks to watch'), article('Acme beats'), article('Acme beats')])).toEqual(['Acme beats']);
  });

  test('puts articles about the stated reason ahead of other company news', () => {
    const busy = Array.from({ length: 40 }, (_, i) => article(`Acme story ${i}`, { datetime: now - i * day }));
    const titles = pick([...busy, article('Acme dividend cut', { datetime: now - 29 * day })], { reason: 'A safe dividend' });
    expect(titles).toHaveLength(30);
    expect(titles).toContain('Acme dividend cut');
  });

  test('caps one busy day and refuses links that are not http', () => {
    const many = Array.from({ length: 9 }, (_, i) => article(`Acme update ${i}`, { url: 'javascript:alert(1)' }));
    const items = selectNews(many, { symbol: 'ACME', companyName: 'Acme Corp' });
    expect(items).toHaveLength(4);
    expect(items.every(item => item.url === null)).toBe(true);
  });
});

describe('company figures', () => {
  test('states a reported quarter against its estimate and the next report', () => {
    const past = new Date((now - 20 * day) * 1000).toISOString().slice(0, 10);
    const next = new Date((now + 20 * day) * 1000).toISOString().slice(0, 10);
    const facts = earningsFacts([
      { symbol: 'ACME', date: past, quarter: 3, year: 2026, epsActual: 0.9, epsEstimate: 1, revenueActual: 2e9, revenueEstimate: 2.5e9 },
      { symbol: 'ACME', date: next, epsActual: null }, { symbol: 'OTHER', date: past, epsActual: 5 }
    ], 'ACME').map(fact => fact.title);
    expect(facts).toEqual([
      'Q3 2026 earnings: EPS 0.90 against 1.00 expected (10.0% below), revenue 2B against 2.5B expected (20.0% below)',
      `Next earnings report is due ${next}`
    ]);
  });

  test('compares only matching periods, because quarterly rows can be year to date', () => {
    const facts = filingFacts([
      { fiscalYear: 2026, fiscalQuarter: 3, revenue: 300, operatingIncome: 30, netIncome: 0, filingDate: '2026-10-30' },
      { fiscalYear: 2026, fiscalQuarter: 2, revenue: 200 },
      { fiscalYear: 2025, fiscalQuarter: 3, revenue: 400, operatingIncome: 80, netIncome: 50 }
    ]).map(fact => fact.title.split(': ')[1]);
    // Net income of 0 means it was not reported, so it is left out.
    expect(facts).toEqual(['revenue down 25.0%', 'operating income down 62.5%', 'operating margin 10.0%, was 20.0%']);
    expect(filingFacts([{ fiscalYear: 2026, fiscalQuarter: 3, revenue: 300 }])).toEqual([]);
  });

  test('marks figures that move with the share price', () => {
    const facts = metricFacts({ metric: { peTTM: 20, payoutRatioTTM: 82.61 } });
    expect(facts.find(fact => /Price to earnings/.test(fact.title)).volatile).toBe(true);
    expect(facts.find(fact => /dividends/.test(fact.title)).volatile).toBeUndefined();
  });
});

describe('collecting evidence', () => {
  test('numbers every item so it can be cited', async () => {
    const evidence = await collectEvidence({ symbol: 'ACME' }, 'dividend');
    expect(evidence.items.map(item => item.id)).toEqual(['N1', 'F1']);
    expect(evidence).toMatchObject({ company: 'Acme Corp', news: 'ok', fundamentals: 'ok' });
  });

  test('never looks up a coin, future or currency pair as a company', async () => {
    for (const position of [{ symbol: 'BTC' }, { symbol: 'ES', instrumentType: 'future' }, { symbol: 'EURUSD', instrumentType: 'forex' }, { symbol: 'TVC:GOLD' }]) {
      expect(isCheckable(position)).toBe(false);
      expect((await collectEvidence(position, 'x')).items).toEqual([]);
    }
    expect(finnhub.getCompanyNews).not.toHaveBeenCalled();
    expect(isCheckable({ symbol: 'ACME', instrumentType: 'option' })).toBe(true);
  });

  test('tells a failed source from an empty one', async () => {
    finnhub.getCompanyNews.mockRejectedValue(new Error('down'));
    finnhub.getBasicFinancials.mockResolvedValue(null);
    expect(await collectEvidence({ symbol: 'ACME' }, 'x')).toMatchObject({ items: [], news: 'failed', fundamentals: 'empty' });
  });
});
