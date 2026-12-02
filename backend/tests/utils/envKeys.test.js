const { isPlaceholderValue, getEnvKey, hasEnvKey } = require('../../src/utils/envKeys');

describe('envKeys', () => {
  const touched = ['TT_TEST_KEY', 'DATABENTO_API_KEY', 'FMP_API_KEY', 'GEMINI_API_KEY'];
  const saved = {};

  beforeAll(() => {
    for (const name of touched) saved[name] = process.env[name];
  });

  afterEach(() => {
    for (const name of touched) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    jest.resetModules();
  });

  test.each([
    'your_finnhub_api_key_here',
    'your_fmp_api_key_here',
    'your_databento_api_key_here',
    'your_alpha_vantage_api_key_here',
    'your_openfigi_api_key_here',
    'YOUR_GEMINI_API_KEY_HERE',
    'your-api-key-here',
    '  your_key_here  '
  ])('treats %p as a placeholder', (value) => {
    expect(isPlaceholderValue(value)).toBe(true);
    process.env.TT_TEST_KEY = value;
    expect(getEnvKey('TT_TEST_KEY')).toBeNull();
    expect(hasEnvKey('TT_TEST_KEY')).toBe(false);
  });

  test.each([
    'db-AbCdEf123456',
    'sk_test_51Habc',
    'pk_live_abc',
    'yourself123',
    'cq3abc0d1234youre_here'
  ])('keeps the real-looking key %p', (value) => {
    expect(isPlaceholderValue(value)).toBe(false);
    process.env.TT_TEST_KEY = value;
    expect(getEnvKey('TT_TEST_KEY')).toBe(value);
  });

  test('unset and blank values are not configured', () => {
    delete process.env.TT_TEST_KEY;
    expect(getEnvKey('TT_TEST_KEY')).toBeNull();
    process.env.TT_TEST_KEY = '   ';
    expect(getEnvKey('TT_TEST_KEY')).toBeNull();
  });

  test('providers loaded with .env.example placeholders report not configured', () => {
    process.env.DATABENTO_API_KEY = 'your_databento_api_key_here';
    process.env.FMP_API_KEY = 'your_fmp_api_key_here';
    process.env.GEMINI_API_KEY = 'your_gemini_api_key_here';
    jest.resetModules();

    expect(require('../../src/utils/databento').isConfigured()).toBe(false);
    expect(require('../../src/utils/fmpClient').isConfigured()).toBe(false);
    expect(require('../../src/utils/gemini').isConfigured()).toBe(false);
  });

  test('providers with a real key report configured', () => {
    process.env.DATABENTO_API_KEY = 'db-realkey123';
    jest.resetModules();

    expect(require('../../src/utils/databento').isConfigured()).toBe(true);
  });
});
