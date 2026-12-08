// API keys revoked by a password change must not be re-enabled: the key may
// have been minted by someone who hijacked the session before the change.

jest.mock('../../src/models/ApiKey', () => ({
  findById: jest.fn(),
  update: jest.fn()
}));

const ApiKey = require('../../src/models/ApiKey');
const apiKeyController = require('../../src/controllers/apiKey.controller');

function createResponse() {
  return {
    statusCode: 200,
    payload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.payload = body;
      return this;
    }
  };
}

const baseKey = {
  id: 'key-1',
  user_id: 'user-1',
  name: 'Script',
  key_prefix: 'tt_abc',
  permissions: ['read'],
  scopes: [],
  is_active: false
};

function updateRequest(body) {
  return { params: { keyId: 'key-1' }, body, user: { id: 'user-1', role: 'user' } };
}

describe('API key reactivation after password-change revocation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ApiKey.update.mockImplementation(async (id, updates) => ({ ...baseKey, is_active: updates.isActive ?? false }));
  });

  test('refuses to re-enable a key revoked by a password change', async () => {
    ApiKey.findById.mockResolvedValue({ ...baseKey, revoked_at: new Date().toISOString() });
    const res = createResponse();

    await apiKeyController.updateApiKey(updateRequest({ isActive: true }), res, jest.fn());

    expect(res.statusCode).toBe(409);
    expect(res.payload.code).toBe('API_KEY_REVOKED');
    expect(ApiKey.update).not.toHaveBeenCalled();
  });

  test('still allows renaming a revoked key', async () => {
    ApiKey.findById.mockResolvedValue({ ...baseKey, revoked_at: new Date().toISOString() });
    const res = createResponse();

    await apiKeyController.updateApiKey(updateRequest({ name: 'Old script' }), res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(ApiKey.update).toHaveBeenCalled();
  });

  test('a key the user simply paused can be re-enabled', async () => {
    ApiKey.findById.mockResolvedValue({ ...baseKey, revoked_at: null });
    const res = createResponse();

    await apiKeyController.updateApiKey(updateRequest({ isActive: true }), res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(ApiKey.update).toHaveBeenCalledWith('key-1', expect.objectContaining({ isActive: true }));
  });
});
