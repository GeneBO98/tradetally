jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/models/BrokerConnection', () => ({
  create: jest.fn(), findById: jest.fn(), updateStatus: jest.fn(), calculateNextSync: jest.fn(), update: jest.fn(), updateApiCredentials: jest.fn()
}));
jest.mock('../../src/services/brokerSync', () => ({}));
jest.mock('../../src/services/tierService', () => ({ canCreateBrokerConnection: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: jest.fn().mockResolvedValue('UTC') }));

const mockProvider = {
  descriptor: {
    brokerType: 'projectx',
    displayName: 'Fake Futures',
    credentialFields: [
      { key: 'username', label: 'Username', type: 'text', required: true },
      { key: 'api_key', label: 'API key', type: 'password', required: true },
      { key: 'firm', label: 'Firm', type: 'select', required: true, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }
    ],
    environments: [{ value: 'live', label: 'Live' }, { value: 'demo', label: 'Demo' }]
  },
  isEnabled: jest.fn(() => true),
  validateCredentials: jest.fn(),
  syncTrades: jest.fn()
};
jest.mock('../../src/services/brokerSync/credentialBrokers', () => {
  const actual = jest.requireActual('../../src/services/brokerSync/credentialBrokers');
  return {
    ...actual,
    getProvider: jest.fn(type => (type === 'projectx' ? mockProvider : null)),
    listEnabledDescriptors: jest.fn(() => [mockProvider.descriptor])
  };
});

const controller = require('../../src/controllers/brokerSync.controller');
const BrokerConnection = require('../../src/models/BrokerConnection');
const TierService = require('../../src/services/tierService');
const { sanitizeCredentials } = jest.requireActual('../../src/services/brokerSync/credentialBrokers');

const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() });
const request = (overrides = {}) => ({
  user: { id: 'owner' },
  headers: {},
  params: { brokerType: 'projectx' },
  body: {
    credentials: { username: ' trader ', api_key: 'secret-key', firm: 'b', extra: 'dropped' },
    broker_environment: 'demo',
    account_label: 'Combine',
    auto_sync_enabled: false,
    sync_frequency: 'daily',
    ...overrides
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  TierService.canCreateBrokerConnection.mockResolvedValue({ allowed: true });
});

describe('sanitizeCredentials', () => {
  test('keeps declared fields only, trims, and reports missing required ones', () => {
    const { credentials, missing } = sanitizeCredentials(mockProvider.descriptor, { username: ' a ', firm: 'zzz', junk: 'x' });
    expect(credentials).toEqual({ username: 'a' });
    expect(missing).toEqual(['API key', 'Firm']);
  });
});

describe('addCredentialConnection', () => {
  test('returns 404 for unknown or disabled providers', async () => {
    const res2 = response();
    await controller.addCredentialConnection({ ...request(), params: { brokerType: 'nope' } }, res2, jest.fn());
    expect(res2.status).toHaveBeenCalledWith(404);
  });

  test('checks tier before contacting the provider', async () => {
    TierService.canCreateBrokerConnection.mockResolvedValue({ allowed: false, message: 'Pro required' });
    const res = response();
    await controller.addCredentialConnection(request(), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockProvider.validateCredentials).not.toHaveBeenCalled();
  });

  test('rejects missing required credentials without contacting the provider', async () => {
    const res = response();
    await controller.addCredentialConnection(request({ credentials: { username: 'x' } }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockProvider.validateCredentials).not.toHaveBeenCalled();
  });

  test('validates with the provider, stores the sanitized bundle and never echoes secrets', async () => {
    mockProvider.validateCredentials.mockResolvedValue({ valid: true, accountId: 'acc-1', accountLabel: 'Fallback', metadata: { firm: 'b' } });
    BrokerConnection.create.mockResolvedValue({ id: 'conn-1' });
    BrokerConnection.findById.mockResolvedValue({ id: 'conn-1', brokerType: 'projectx' });
    const res = response();
    const next = jest.fn();
    await controller.addCredentialConnection(request(), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(mockProvider.validateCredentials).toHaveBeenCalledWith({ username: 'trader', api_key: 'secret-key', firm: 'b' }, 'demo');
    expect(BrokerConnection.create).toHaveBeenCalledWith('owner', expect.objectContaining({
      brokerType: 'projectx',
      apiCredentials: { username: 'trader', api_key: 'secret-key', firm: 'b' },
      externalAccountId: 'acc-1',
      brokerEnvironment: 'demo',
      accountLabel: 'Combine'
    }));
    expect(BrokerConnection.updateStatus).toHaveBeenCalledWith('conn-1', 'active', expect.any(String));
    expect(res.status).toHaveBeenCalledWith(201);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('secret-key');
  });

  test('stores provider-returned credentials (e.g. a session token) instead of the input', async () => {
    mockProvider.validateCredentials.mockResolvedValue({ valid: true, credentials: { username: 'trader', api_key: 'secret-key', firm: 'b', session: 'tok' } });
    BrokerConnection.create.mockResolvedValue({ id: 'conn-2' });
    BrokerConnection.findById.mockResolvedValue({ id: 'conn-2' });
    await controller.addCredentialConnection(request(), response(), jest.fn());
    expect(BrokerConnection.create.mock.calls[0][1].apiCredentials.session).toBe('tok');
  });

  test('falls back to the first environment when the requested one is unknown', async () => {
    mockProvider.validateCredentials.mockResolvedValue({ valid: false, message: 'Bad key' });
    const res = response();
    await controller.addCredentialConnection(request({ broker_environment: 'mars' }), res, jest.fn());
    expect(mockProvider.validateCredentials).toHaveBeenCalledWith(expect.any(Object), 'live');
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ success: false, error: 'Bad key' });
    expect(BrokerConnection.create).not.toHaveBeenCalled();
  });
});
