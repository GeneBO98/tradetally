// Regression tests for "a password change must sign out every other session".
// Walks the reported scenario through the real auth middleware, the real
// changePassword controller and the real credential revocation service, with
// only the database replaced by a small stateful fake.

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.AUTH_USER_CACHE_TTL_MS = '30000';

jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
  withTransaction: jest.fn(),
  connect: jest.fn()
}));

const db = require('../../src/config/database');
const User = require('../../src/models/User');
const { authenticate, generateToken, clearAuthUserCache } = require('../../src/middleware/auth');
const { AUTH_COOKIE_NAME } = require('../../src/utils/authCookies');
const userController = require('../../src/controllers/user.controller');

const USER_ID = '00000000-0000-4000-8000-000000000001';
const OWN_DEVICE_ID = '00000000-0000-4000-8000-0000000000d1';
const OTHER_DEVICE_ID = '00000000-0000-4000-8000-0000000000d2';

function createResponse() {
  return {
    statusCode: 200,
    payload: null,
    cookies: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.payload = body;
      return this;
    },
    cookie(name, value) {
      this.cookies[name] = value;
      return this;
    },
    clearCookie: jest.fn()
  };
}

function createRequest(overrides = {}) {
  return {
    cookies: {},
    headers: { host: 'localhost:3000' },
    protocol: 'http',
    secure: false,
    get(name) {
      return this.headers[name.toLowerCase()];
    },
    header(name) {
      return this.headers[name.toLowerCase()];
    },
    ...overrides
  };
}

async function runAuthenticate(token, { viaCookie = false } = {}) {
  const req = viaCookie
    ? createRequest({ cookies: { [AUTH_COOKIE_NAME]: token } })
    : createRequest({ headers: { host: 'localhost:3000', authorization: `Bearer ${token}` } });
  const res = createResponse();
  const next = jest.fn();
  await authenticate(req, res, next);
  return { req, res, next, accepted: next.mock.calls.length === 1 && next.mock.calls[0].length === 0 };
}

async function changePassword({ authSource = 'cookie', deviceId, currentPassword = 'old-password' } = {}) {
  const req = createRequest({
    user: { id: USER_ID, email: 'trader@example.com' },
    authSource,
    deviceId,
    body: { currentPassword, newPassword: 'new-password-123' }
  });
  const res = createResponse();
  const next = jest.fn();
  await userController.changePassword(req, res, next);
  return { req, res, next };
}

describe('changePassword revokes every other session and credential', () => {
  let state;

  beforeEach(() => {
    jest.clearAllMocks();
    clearAuthUserCache();
    state = {
      user: {
        id: USER_ID,
        email: 'trader@example.com',
        username: 'trader',
        role: 'user',
        is_active: true,
        session_version: 0
      },
      revoked: [],
      insertedRefreshTokens: [],
      transactions: 0
    };

    const fakeQuery = async (sql, params = []) => {
      if (/UPDATE users/.test(sql) && /session_version = session_version \+ 1/.test(sql)) {
        state.user.session_version += 1;
        return { rows: [{ ...state.user }], rowCount: 1 };
      }
      const revokeMatch = sql.match(/UPDATE (refresh_tokens|oauth_authorization_codes|oauth_refresh_tokens|oauth_access_tokens|api_keys)\b/);
      if (revokeMatch) {
        state.revoked.push({ table: revokeMatch[1], params });
        return { rows: [], rowCount: revokeMatch[1] === 'api_keys' ? 2 : 1 };
      }
      if (/INSERT INTO refresh_tokens/.test(sql)) {
        state.insertedRefreshTokens.push(params);
        return { rows: [{ id: 'rt-new', family_id: params[3], expires_at: params[4], session_version: state.user.session_version }] };
      }
      if (/FROM devices WHERE id = \$1 AND user_id = \$2/.test(sql)) {
        return { rows: params[0] === OWN_DEVICE_ID && params[1] === USER_ID ? [{ id: OWN_DEVICE_ID }] : [] };
      }
      if (/FROM users/.test(sql) && /WHERE id = \$1/.test(sql)) {
        return { rows: params[0] === USER_ID ? [{ ...state.user }] : [] };
      }
      throw new Error(`Unexpected query in test: ${sql}`);
    };

    db.query.mockImplementation(fakeQuery);
    db.withTransaction.mockImplementation(async (fn) => {
      state.transactions += 1;
      return fn({ query: fakeQuery });
    });

    jest.spyOn(User, 'findByIdWithPasswordHash').mockImplementation(async () => ({ ...state.user, password_hash: 'x' }));
    jest.spyOn(User, 'verifyPassword').mockResolvedValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('Browser B is rejected right after Browser A changes the password, and A stays signed in', async () => {
    const browserA = generateToken(state.user);
    const browserB = generateToken(state.user);

    expect((await runAuthenticate(browserA, { viaCookie: true })).accepted).toBe(true);
    expect((await runAuthenticate(browserB, { viaCookie: true })).accepted).toBe(true);

    const { res, next } = await changePassword({ authSource: 'cookie' });

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(state.user.session_version).toBe(1);

    // Browser B is out, even though its user lookup was cached a moment ago.
    const afterB = await runAuthenticate(browserB, { viaCookie: true });
    expect(afterB.accepted).toBe(false);
    expect(afterB.res.statusCode).toBe(401);

    // Browser A's old token is dead too, but the response gave it a new cookie.
    expect((await runAuthenticate(browserA, { viaCookie: true })).accepted).toBe(false);
    const reissued = res.cookies[AUTH_COOKIE_NAME];
    expect(reissued).toBeTruthy();
    expect((await runAuthenticate(reissued, { viaCookie: true })).accepted).toBe(true);
    expect(res.payload.tokens).toBeUndefined();
  });

  test('revokes refresh tokens, connected-app OAuth tokens and API keys with the password in one transaction', async () => {
    const { res } = await changePassword();

    expect(state.transactions).toBe(1);
    expect(state.revoked.map((r) => r.table).sort()).toEqual([
      'api_keys',
      'oauth_access_tokens',
      'oauth_authorization_codes',
      'oauth_refresh_tokens',
      'refresh_tokens'
    ]);
    expect(state.revoked.find((r) => r.table === 'refresh_tokens').params).toEqual([USER_ID, 'password_change']);
    expect(res.payload.revoked).toEqual({ connected_app_tokens: 2, api_keys: 2 });
  });

  test('a mobile (bearer) caller gets a new token pair bound to its own device', async () => {
    const mobileToken = generateToken(state.user);

    const { res } = await changePassword({ authSource: 'bearer', deviceId: OWN_DEVICE_ID });

    expect(res.statusCode).toBe(200);
    expect(res.cookies[AUTH_COOKIE_NAME]).toBeUndefined();
    expect(res.payload.tokens).toEqual(expect.objectContaining({
      accessToken: expect.any(String),
      refreshToken: expect.any(String),
      tokenType: 'Bearer'
    }));
    expect(state.insertedRefreshTokens).toHaveLength(1);
    expect(state.insertedRefreshTokens[0][0]).toBe(USER_ID);
    expect(state.insertedRefreshTokens[0][1]).toBe(OWN_DEVICE_ID);

    expect((await runAuthenticate(mobileToken)).accepted).toBe(false);
    expect((await runAuthenticate(res.payload.tokens.accessToken)).accepted).toBe(true);
  });

  test('a device id the user does not own is not attached to the new refresh token', async () => {
    await changePassword({ authSource: 'bearer', deviceId: OTHER_DEVICE_ID });
    expect(state.insertedRefreshTokens[0][1]).toBeNull();

    state.insertedRefreshTokens = [];
    await changePassword({ authSource: 'bearer', deviceId: 'not-a-uuid' });
    expect(state.insertedRefreshTokens[0][1]).toBeNull();
  });

  test('if reissuing the current session fails, the change still reports success and asks for a fresh sign-in', async () => {
    const findById = jest.spyOn(User, 'findById').mockRejectedValue(new Error('db blip'));

    const { res, next } = await changePassword({ authSource: 'cookie' });

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.payload.requires_login).toBe(true);
    expect(res.cookies[AUTH_COOKIE_NAME]).toBeUndefined();
    expect(state.user.session_version).toBe(1);
    findById.mockRestore();
  });

  test('a wrong current password changes nothing', async () => {
    User.verifyPassword.mockResolvedValue(false);
    const browserB = generateToken(state.user);

    const { res } = await changePassword({ currentPassword: 'wrong' });

    expect(res.statusCode).toBe(401);
    expect(state.user.session_version).toBe(0);
    expect(state.transactions).toBe(0);
    expect(state.revoked).toEqual([]);
    expect((await runAuthenticate(browserB)).accepted).toBe(true);
  });
});
