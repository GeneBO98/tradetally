// A password reset must atomically revoke every session and credential,
// including connected-app OAuth grants and API keys.

jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
  withTransaction: jest.fn()
}));
jest.mock('../../src/services/credentialRevocation.service', () => ({
  revokeAllUserCredentials: jest.fn()
}));

const db = require('../../src/config/database');
const User = require('../../src/models/User');
const { revokeAllUserCredentials } = require('../../src/services/credentialRevocation.service');
const authController = require('../../src/controllers/auth.controller');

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

describe('resetPassword credential revocation', () => {
  const txClient = { query: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    db.withTransaction.mockImplementation(async (fn) => fn(txClient));
    jest.spyOn(User, 'findByResetToken').mockResolvedValue({ id: 'user-1' });
    jest.spyOn(User, 'updatePassword').mockResolvedValue({ id: 'user-1' });
    revokeAllUserCredentials.mockResolvedValue({});
  });

  afterEach(() => jest.restoreAllMocks());

  test('updates the password and revokes all credentials on the same transaction client', async () => {
    const res = createResponse();
    const next = jest.fn();

    await authController.resetPassword({ body: { token: 'reset-token', password: 'brand-new-pass' } }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(db.withTransaction).toHaveBeenCalledTimes(1);
    expect(User.updatePassword).toHaveBeenCalledWith('user-1', expect.any(String), txClient);
    expect(revokeAllUserCredentials).toHaveBeenCalledWith('user-1', 'password_reset', txClient);
  });

  test('a failed revocation surfaces as an error instead of a success message', async () => {
    revokeAllUserCredentials.mockRejectedValue(new Error('db down'));
    const res = createResponse();
    const next = jest.fn();

    await authController.resetPassword({ body: { token: 'reset-token', password: 'brand-new-pass' } }, res, next);

    expect(next).toHaveBeenCalledWith(expect.any(Error));
    expect(res.payload).toBeNull();
  });
});
