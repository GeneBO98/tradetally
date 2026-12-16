/**
 * Alpaca's token response carries no expires_in and no refresh token: the
 * access token lasts until the user revokes it. The base adapter used to
 * assume one hour, so an Alpaca connection was marked "expired" on the first
 * sync after that hour and could only be fixed by connecting again.
 */
jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../../src/models/Trade', () => ({ create: jest.fn(), update: jest.fn() }));
jest.mock('../../src/models/BrokerConnection', () => ({
  updateSyncLog: jest.fn(),
  updateStatus: jest.fn(),
  updateOAuthTokens: jest.fn()
}));
jest.mock('../../src/services/analyticsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/services/optionStrategyGroupingService', () => ({ rebuildUserGroupsSafe: jest.fn() }));
jest.mock('../../src/utils/cache', () => ({ data: {}, del: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: jest.fn().mockResolvedValue('UTC') }));

const BrokerConnection = require('../../src/models/BrokerConnection');
const alpacaService = require('../../src/services/brokerSync/alpacaService');
const tradestationService = require('../../src/services/brokerSync/tradestationService');

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('token response without an expiry', () => {
  test('no expiry and no refresh token is stored as non-expiring', () => {
    const tokens = alpacaService.normalizeTokenResponse({
      access_token: 'access',
      token_type: 'bearer',
      scope: 'account:read'
    });

    expect(tokens.accessToken).toBe('access');
    expect(tokens.refreshToken).toBeNull();
    expect(tokens.expiresAt).toBeNull();
  });

  test('a stated expiry is kept', () => {
    const before = Date.now();
    const tokens = tradestationService.normalizeTokenResponse({
      access_token: 'access',
      refresh_token: 'refresh',
      expires_in: 1200
    });

    expect(tokens.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 1200 * 1000);
    expect(tokens.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 1200 * 1000);
  });

  test('a refresh token with no stated expiry still assumes an hour', () => {
    const before = Date.now();
    const tokens = tradestationService.normalizeTokenResponse({
      access_token: 'access',
      refresh_token: 'refresh'
    });

    expect(tokens.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 3600 * 1000);
  });

  test('a refresh response that omits the refresh token keeps the stored one and its hour', () => {
    const tokens = tradestationService.normalizeTokenResponse({ access_token: 'access' }, 'stored-refresh');

    expect(tokens.refreshToken).toBe('stored-refresh');
    expect(tokens.expiresAt).toBeInstanceOf(Date);
  });
});

describe('ensureValidToken', () => {
  test('a non-expiring token is used as is, long after it was issued', async () => {
    const result = await alpacaService.ensureValidToken({
      id: 'c1',
      oauthAccessToken: 'access',
      oauthRefreshToken: null,
      oauthTokenExpiresAt: null
    });

    expect(result).toEqual({ accessToken: 'access', needsReauth: false });
    expect(BrokerConnection.updateStatus).not.toHaveBeenCalled();
  });

  test('an expired token with nothing to renew it still asks to reconnect', async () => {
    const result = await tradestationService.ensureValidToken({
      id: 'c2',
      oauthAccessToken: 'access',
      oauthRefreshToken: null,
      oauthTokenExpiresAt: new Date(Date.now() - 60 * 1000)
    });

    expect(result).toEqual({ accessToken: null, needsReauth: true });
    expect(BrokerConnection.updateStatus).toHaveBeenCalledWith('c2', 'expired', expect.stringContaining('Please reconnect'));
  });

  test('a connection with no token at all asks to reconnect', async () => {
    const result = await alpacaService.ensureValidToken({
      id: 'c3',
      oauthAccessToken: null,
      oauthRefreshToken: null,
      oauthTokenExpiresAt: null
    });

    expect(result.needsReauth).toBe(true);
  });
});

describe('a token the broker rejects', () => {
  const connection = {
    id: 'c4',
    userId: 'u1',
    brokerEnvironment: 'paper',
    oauthAccessToken: 'revoked',
    oauthRefreshToken: null,
    oauthTokenExpiresAt: null
  };

  test('a 401 during sync marks the connection expired and asks to reconnect', async () => {
    const rejected = Object.assign(new Error('Request failed with status code 401'), { response: { status: 401 } });
    jest.spyOn(alpacaService, 'fetchExecutions').mockRejectedValueOnce(rejected);

    await expect(alpacaService.syncTrades(connection, { startDate: '2026-10-01' }))
      .rejects.toThrow('Alpaca authentication expired. Please reconnect.');
    expect(BrokerConnection.updateStatus).toHaveBeenCalledWith('c4', 'expired', 'Alpaca authentication expired. Please reconnect.');
  });

  test('a 401 on a renewable connection is left alone', async () => {
    const rejected = Object.assign(new Error('Request failed with status code 401'), { response: { status: 401 } });
    jest.spyOn(tradestationService, 'fetchExecutions').mockRejectedValueOnce(rejected);
    const renewable = {
      id: 'c5',
      userId: 'u1',
      oauthAccessToken: 'access',
      oauthRefreshToken: 'refresh',
      oauthTokenExpiresAt: new Date(Date.now() + 30 * 60 * 1000)
    };

    await expect(tradestationService.syncTrades(renewable, { startDate: '2026-10-01' })).rejects.toBe(rejected);
    expect(BrokerConnection.updateStatus).not.toHaveBeenCalled();
  });

  test('other failures pass through untouched', async () => {
    const outage = Object.assign(new Error('Request failed with status code 503'), { response: { status: 503 } });
    jest.spyOn(alpacaService, 'fetchExecutions').mockRejectedValueOnce(outage);

    await expect(alpacaService.syncTrades(connection, { startDate: '2026-10-01' })).rejects.toBe(outage);
    expect(BrokerConnection.updateStatus).not.toHaveBeenCalled();
  });
});
