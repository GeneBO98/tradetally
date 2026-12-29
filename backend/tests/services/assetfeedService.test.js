jest.mock('axios');
jest.mock('../../src/utils/logger', () => ({ warn: jest.fn(), info: jest.fn(), logError: jest.fn() }));

const axios = require('axios');
const service = require('../../src/services/assetfeedService');

// Seven invented days which end the day before yesterday
const DATES = [8, 7, 6, 5, 4, 3, 2].map(back => new Date(Date.now() - back * 86400000).toISOString().slice(0, 10));
const reply = values => ({
  data: { success: true, data: { series: DATES.map((date, i) => ({ date, value: values[i] })) } }
});
const MENTIONS = [10, 20, 30, 40, 50, 60, 70];
const SENTIMENT = [41, 42, null, 44, 45, 46, null];
const failure = status => Object.assign(new Error('raw'), { response: { status } });
const answer = () => axios.get.mockImplementation(async (url, { params }) =>
  reply(params.kind === 'mentions' ? MENTIONS : SENTIMENT));

describe('assetfeedService', () => {
  beforeEach(() => {
    axios.get.mockReset();
    service.clearCache();
    process.env.ASSETFEED_API_KEY = 'test-key';
    delete process.env.ASSETFEED_DAYS;
  });

  afterAll(() => {
    delete process.env.ASSETFEED_API_KEY;
    delete process.env.ASSETFEED_DAYS;
  });

  test('makes no request without a key', async () => {
    delete process.env.ASSETFEED_API_KEY;

    await expect(service.getCrowdMentions('AAPL')).resolves.toEqual({ configured: false });
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('asks for 7 days and returns the newest day first, keeping null as null', async () => {
    answer();

    const result = await service.getCrowdMentions('aapl');

    expect(result.symbol).toBe('AAPL');
    expect(result.days).toHaveLength(7);
    expect(result.days[0]).toEqual({ date: DATES[6], mentions: 70, sentiment: null });
    expect(result.days[1]).toEqual({ date: DATES[5], mentions: 60, sentiment: 46 });
    expect(axios.get.mock.calls.map(([, options]) => options.params)).toEqual([
      { class: 'stock', identifier: 'AAPL', kind: 'mentions', days: 7 },
      { class: 'stock', identifier: 'AAPL', kind: 'index', days: 7 }
    ]);
    expect(axios.get.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer test-key' });
  });

  test('tries the ETF class when there is no stock with that ticker', async () => {
    axios.get.mockImplementation(async (url, { params }) => {
      if (params.class === 'stock') throw failure(422);
      return reply(MENTIONS);
    });

    const result = await service.getCrowdMentions('SPY');

    expect(result.days).toHaveLength(7);
    expect(axios.get.mock.calls.map(([, o]) => o.params.class)).toEqual(['stock', 'etf', 'etf']);
  });

  test('returns no days for a ticker without data', async () => {
    axios.get.mockRejectedValue(failure(422));

    await expect(service.getCrowdMentions('ZZZZ')).resolves.toEqual({ configured: true, symbol: 'ZZZZ', days: [] });
  });

  test('sends no request for text that is not a ticker', async () => {
    const result = await service.getCrowdMentions('AAPL 260116C00200000');

    expect(result.days).toEqual([]);
    expect(axios.get).not.toHaveBeenCalled();
  });

  test.each([
    [401, 'rejected the key'],
    [402, 'request limit of the key is reached'],
    [403, 'does not allow 7 days of history'],
    [429, 'request limit of the key is reached'],
    [500, 'could not be loaded']
  ])('explains HTTP %i', async (status, message) => {
    axios.get.mockRejectedValue(failure(status));

    const result = await service.getCrowdMentions('AAPL');

    expect(result.error).toContain(message);
    expect(result.error).not.toContain('test-key');
  });

  test('reuses an answer instead of asking again', async () => {
    answer();

    await service.getCrowdMentions('AAPL');
    await service.getCrowdMentions('AAPL');

    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  test('asks for more days only when told to, and only for supported ones', async () => {
    answer();
    process.env.ASSETFEED_DAYS = '30';
    await service.getCrowdMentions('AAPL');
    expect(axios.get.mock.calls[0][1].params.days).toBe(30);

    axios.get.mockClear();
    process.env.ASSETFEED_DAYS = '10';
    const result = await service.getCrowdMentions('MSFT');
    expect(result.error).toContain('ASSETFEED_DAYS must be one of 3, 7, 14');
    expect(axios.get).not.toHaveBeenCalled();
  });
});
