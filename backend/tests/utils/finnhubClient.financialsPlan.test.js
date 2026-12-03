describe('finnhub client standardized financials without plan access', () => {
  let originalApiKey;
  let axios;
  let client;

  beforeEach(() => {
    jest.resetModules();
    originalApiKey = process.env.FINNHUB_API_KEY;
    process.env.FINNHUB_API_KEY = 'test-key';

    jest.doMock('../../src/utils/cache', () => ({
      get: jest.fn(async () => null),
      set: jest.fn(async () => true),
      getStats: jest.fn(async () => ({}))
    }));
    jest.doMock('../../src/utils/finnhubCandleStore', () => ({
      get: jest.fn(async () => null),
      set: jest.fn(async () => undefined),
      getResponse: jest.fn(async () => null),
      setResponse: jest.fn(async () => undefined)
    }));
    jest.doMock('../../src/services/finnhubUsageRecorder', () => ({
      recordMinuteMetric: jest.fn(async () => undefined)
    }));
    jest.doMock('axios', () => ({ get: jest.fn() }));
    jest.doMock('../../src/services/apiUsageService', () => ({}));
    jest.doMock('../../src/services/tierService', () => ({}));
    jest.doMock('../../src/utils/aiService', () => ({}));
    jest.doMock('../../src/utils/historicalPriceCache', () => ({}));

    axios = require('axios');
    client = require('../../src/utils/finnhubClient');
  });

  afterEach(() => {
    if (originalApiKey === undefined) delete process.env.FINNHUB_API_KEY;
    else process.env.FINNHUB_API_KEY = originalApiKey;
    jest.resetModules();
  });

  function planDenied() {
    const error = new Error('Request failed with status code 403');
    error.response = { status: 403, data: { error: "You don't have access to this resource." } };
    return error;
  }

  test('a 403 on a US ticker skips the endpoint for later calls', async () => {
    axios.get.mockRejectedValue(planDenied());

    await expect(client.getFinancialStatements('AAPL')).rejects.toMatchObject({ code: 'FINNHUB_PLAN_NO_ACCESS' });
    await expect(client.getFinancialStatements('MSFT', 'quarterly')).rejects.toMatchObject({ code: 'FINNHUB_PLAN_NO_ACCESS' });

    expect(axios.get).toHaveBeenCalledTimes(1);
  });

  test('a 403 on a foreign listing does not block the endpoint', async () => {
    axios.get
      .mockRejectedValueOnce(planDenied())
      .mockResolvedValueOnce({ data: { financials: [{ year: 2025 }] } });

    await expect(client.getFinancialStatements('SHOP.TO')).rejects.toThrow('403');
    await expect(client.getFinancialStatements('AAPL')).resolves.toEqual({ financials: [{ year: 2025 }] });

    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  test('the endpoint is retried once the skip window has passed', async () => {
    axios.get
      .mockRejectedValueOnce(planDenied())
      .mockResolvedValueOnce({ data: { financials: [{ year: 2025 }] } });

    await expect(client.getFinancialStatements('AAPL')).rejects.toThrow();
    client.financialStatementsDeniedUntil = Date.now() - 1;

    await expect(client.getFinancialStatements('AAPL')).resolves.toEqual({ financials: [{ year: 2025 }] });
  });
});
