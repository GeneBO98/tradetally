// PUT /users/profile stores only zones the runtime recognises, in their
// canonical spelling, so a bad value can't break every date the user sees.

jest.mock('../../src/models/User', () => ({
  update: jest.fn(),
  findByEmail: jest.fn()
}));
jest.mock('../../src/middleware/auth', () => ({
  ...jest.requireActual('../../src/middleware/auth'),
  clearAuthUserCache: jest.fn()
}));

const User = require('../../src/models/User');
const userController = require('../../src/controllers/user.controller');

function createRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; }
  };
}

describe('userController.updateProfile timezone', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    User.update.mockImplementation(async (id, updates) => ({ id, ...updates }));
  });

  const req = (timezone) => ({ user: { id: 'user-1', email: 'u@example.com' }, body: { timezone } });

  test('stores the canonical spelling of a valid zone', async () => {
    const res = createRes();
    await userController.updateProfile(req('america/chicago'), res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(User.update).toHaveBeenCalledWith('user-1', { timezone: 'America/Chicago' });
  });

  test('accepts zones outside the curated picker list', async () => {
    const res = createRes();
    await userController.updateProfile(req('Europe/Madrid'), res, jest.fn());

    expect(User.update).toHaveBeenCalledWith('user-1', { timezone: 'Europe/Madrid' });
  });

  test('rejects an unknown zone without saving', async () => {
    const res = createRes();
    await userController.updateProfile(req('Mars/Olympus_Mons'), res, jest.fn());

    expect(res.statusCode).toBe(400);
    expect(User.update).not.toHaveBeenCalled();
  });
});
