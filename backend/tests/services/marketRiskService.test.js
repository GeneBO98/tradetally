jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
const risk = require('../../src/services/marketRiskService');
const db = require('../../src/config/database');
const observation = (value, date = '2025-01-01') => ({ value, date });
const mockSeries = series => jest.spyOn(risk, 'fetchFredSeries').mockImplementation(async id => series[id]);

afterEach(() => jest.restoreAllMocks());

test('quarterly ratios compare the same quarter, including conversion from millions to billions', async () => {
  mockSeries({
    NCBEILQ027S: [observation(30000000), observation(35000000, '2025-04-01')],
    GDP: [observation(20000), observation(22500, '2025-07-01')],
    TNWMVBSNNCB: [observation(25000000)]
  });
  expect(await risk.getBuffettIndicator()).toMatchObject({ value: 150, as_of: '2025-01-01', status: 'red' });
  expect(await risk.getTobinsQ()).toMatchObject({ value: 1.2, as_of: '2025-01-01' });
});

test('zero and unmatched denominators only disable affected indicators', async () => {
  mockSeries({ NCBEILQ027S: [observation(10)], GDP: [observation(0)],
    TNWMVBSNNCB: [observation(10, '2024-01-01')], SP500: [observation(1)], M2SL: [observation(0)],
    VIXCLS: [observation(20)], BAMLH0A0HYM2: [observation(5)], T10Y2Y: [observation(-0.1)] });
  jest.spyOn(risk, 'fetchText').mockResolvedValue('Current Shiller PE Ratio is 25.50');
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  db.query.mockResolvedValue({ rows: [] });
  const { indicators, summary } = await risk.getIndicators();
  expect(indicators.filter(i => i.value === null).map(i => i.key)).toEqual(['buffett_indicator', 'tobins_q', 'sp500_m2']);
  expect(summary).toMatchObject({ green: 2, red: 1, amber: 1, level: 'mixed' });
});

test('S&P uses only money supply observations available on or before each date', async () => {
  mockSeries({ SP500: [observation(300), observation(400, '2025-02-05')],
    M2SL: [observation(1000), observation(2000, '2025-02-01'), observation(4000, '2025-03-01')] });
  expect(await risk.getSp500ToM2()).toMatchObject({ value: 0.2, detail: expect.stringContaining('50th') });
});

test.each([[11, 'red'], [12, 'amber'], [17, 'green'], [25, 'amber'], [35, 'red']])('VIX at %s', async (value, status) => {
  mockSeries({ VIXCLS: [observation(value)] });
  expect((await risk.getVix()).status).toBe(status);
});
test.each([[2, 'red'], [3, 'amber'], [4, 'green'], [7, 'green'], [10, 'amber'], [11, 'red']])('credit spread at %s', async (value, status) => {
  mockSeries({ BAMLH0A0HYM2: [observation(value)] });
  expect((await risk.getHighYieldSpread()).status).toBe(status);
});
test.each([['2024-04-01', 'amber'], ['2021-04-01', 'green']])('yield curve inversion on %s', async (date, status) => {
  mockSeries({ T10Y2Y: [observation(-0.1, date), observation(0.2)] });
  expect((await risk.getYieldCurve()).status).toBe(status);
});
test('missing FRED observations are skipped and true zeros are retained', async () => {
  jest.spyOn(risk, 'fetchText').mockResolvedValueOnce('date,x\n2025-01-01,.\n2025-01-02,0\n').mockResolvedValueOnce('date,x\n');
  expect(await risk.fetchFredSeries('x')).toEqual([observation(0, '2025-01-02')]);
  await expect(risk.fetchFredSeries('x')).rejects.toThrow('no data');
});
test.each([[4, 0, 'elevated'], [2, 0, 'caution'], [0, 4, 'caution'], [0, 2, 'mixed'], [0, 1, 'normal']])('risk levels with %i red and %i amber', (red, amber, level) => {
  expect(risk.buildSummary([...Array(red).fill({ status: 'red' }), ...Array(amber).fill({ status: 'amber' })]).level).toBe(level);
});

test('Shiller CAPE falls back to monthly data when multpl.com is down, skipping months without a ratio', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  const month = offset => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - offset); return d.toISOString().slice(0, 10); };
  const serve = csv => jest.spyOn(risk, 'fetchText').mockImplementation(async url => {
    if (url.includes('multpl')) throw new Error('ECONNREFUSED');
    return csv;
  });
  serve(`Date,SP500,PE10\n${month(1)},7390.2,38.37\n${month(0)},7405.9,\n`);
  expect(await risk.getShillerCape()).toMatchObject({ value: 38.37, as_of: month(1), status: 'red' });
  serve('Date,SP500,PE10\n2020-01-01,3278.2,30.99\n');
  await expect(risk.getShillerCape()).rejects.toThrow('no recent CAPE');
});
