// New accounts take the timezone the signup client reports (browser or
// device). A missing or bogus zone falls back to UTC instead of failing the
// signup, and the stored name is the canonical IANA spelling.

jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
  pool: { connect: jest.fn() }
}));
jest.mock('../../src/services/brokerSync/encryptionService', () => ({
  isEncrypted: jest.fn().mockReturnValue(false),
  encrypt: jest.fn(v => `enc(${v})`),
  decrypt: jest.fn(v => v)
}));

const db = require('../../src/config/database');
const User = require('../../src/models/User');
const { normalizeTimezone } = require('../../src/utils/timezone');
const { validate, schemas } = require('../../src/middleware/validation');

function insertedTimezone() {
  const [sql, params] = db.query.mock.calls[0];
  const columns = sql.match(/INSERT INTO users \(([^)]+)\)/)[1].split(',').map(c => c.trim());
  return params[columns.indexOf('timezone')];
}

function createUser(extra = {}) {
  return User.create({
    email: 'new@example.com',
    username: 'newuser',
    password: 'password123',
    fullName: 'New User',
    ...extra
  });
}

describe('normalizeTimezone', () => {
  test.each([
    ['America/Chicago', 'America/Chicago'],
    ['  Europe/Berlin ', 'Europe/Berlin'],
    ['america/chicago', 'America/Chicago'],
    ['UTC', 'UTC']
  ])('accepts %p as %p', (input, expected) => {
    expect(normalizeTimezone(input)).toBe(expected);
  });

  test.each([
    undefined,
    null,
    '',
    '   ',
    'Not/AZone',
    'CST6CDT; DROP TABLE users',
    42,
    { timeZone: 'America/Chicago' },
    `America/${'x'.repeat(60)}`
  ])('rejects %p', (input) => {
    expect(normalizeTimezone(input)).toBeNull();
  });
});

describe('User.create timezone', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.query.mockResolvedValue({ rows: [{ id: 'new-user' }] });
  });

  test('stores a valid client zone', async () => {
    await createUser({ timezone: 'America/Chicago' });
    expect(insertedTimezone()).toBe('America/Chicago');
  });

  test('stores the canonical spelling of a zone', async () => {
    await createUser({ timezone: 'america/new_york' });
    expect(insertedTimezone()).toBe('America/New_York');
  });

  test('falls back to UTC for an invalid zone', async () => {
    await createUser({ timezone: 'Mars/Olympus_Mons' });
    expect(insertedTimezone()).toBe('UTC');
  });

  test('falls back to UTC when no zone is sent', async () => {
    await createUser();
    expect(insertedTimezone()).toBe('UTC');
  });
});

describe('register validation timezone', () => {
  function runRegister(body, userAgent = 'Mozilla/5.0') {
    const req = {
      originalUrl: '/api/auth/register',
      body,
      headers: { 'user-agent': userAgent }
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    validate(schemas.register)(req, res, next);
    return { req, res, next };
  }

  test.each([
    ['web', 'Mozilla/5.0'],
    ['iOS', 'TradeTally-iOS/1.0']
  ])('passes the zone through for %s signups', (_, userAgent) => {
    const { req, next, res } = runRegister({
      email: 'new@example.com',
      password: 'password123',
      timezone: 'America/Chicago'
    }, userAgent);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
    expect(req.body.timezone).toBe('America/Chicago');
  });

  test.each(['Not/AZone', 42, { zone: 'x' }])('does not reject a signup over an invalid zone (%p)', (timezone) => {
    const { next, res } = runRegister({
      email: 'new@example.com',
      password: 'password123',
      timezone
    });

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });
});
