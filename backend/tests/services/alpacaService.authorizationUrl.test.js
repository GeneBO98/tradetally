// Alpaca reads the account type from `env`. The adapter used to send
// `environment`, which Alpaca ignores, so the paper card asked users to
// authorize a live account as well.

describe('Alpaca authorization URL', () => {
  let service;

  beforeEach(() => {
    jest.resetModules();
    process.env.ALPACA_CLIENT_ID = 'client-id';
    process.env.ALPACA_CLIENT_SECRET = 'client-secret';
    process.env.ALPACA_REDIRECT_URI = 'https://example.test/api/broker-sync/connections/alpaca/callback';
    service = require('../../src/services/brokerSync/alpacaService');
  });

  afterEach(() => {
    delete process.env.ALPACA_CLIENT_ID;
    delete process.env.ALPACA_CLIENT_SECRET;
    delete process.env.ALPACA_REDIRECT_URI;
  });

  const paramsFor = (options) => new URL(service.getAuthorizationUrl('state-1', options)).searchParams;

  test('asks for the paper account only on the paper card', () => {
    const params = paramsFor({ environment: 'paper' });

    expect(params.get('env')).toBe('paper');
    expect(params.has('environment')).toBe(false);
  });

  test('asks for the live account only on the live card', () => {
    expect(paramsFor({ environment: 'live' }).get('env')).toBe('live');
    expect(paramsFor({}).get('env')).toBe('live');
  });

  test('sends the registered redirect and requests read-only access', () => {
    const params = paramsFor({ environment: 'live' });

    expect(params.get('redirect_uri')).toBe('https://example.test/api/broker-sync/connections/alpaca/callback');
    expect(params.get('response_type')).toBe('code');
    expect(params.has('scope')).toBe(false);
  });
});
