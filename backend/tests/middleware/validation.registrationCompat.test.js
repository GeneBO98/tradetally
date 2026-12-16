const { validate, schemas } = require('../../src/middleware/validation');

function createMockRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis()
  };
}

function runRegistrationValidation(body, userAgent = 'TradeTally-iOS/1.0') {
  const middleware = validate(schemas.register, { mobileRegistrationCompat: true });
  const req = {
    originalUrl: '/api/auth/register',
    body,
    headers: { 'user-agent': userAgent }
  };
  const res = createMockRes();
  const next = jest.fn();

  middleware(req, res, next);

  return { req, res, next };
}

describe('mobile registration compatibility', () => {
  let warnSpy;

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  test('drops an invalid hidden iOS username so the controller can generate one', () => {
    const { req, next } = runRegistrationValidation({
      email: 'mobile@example.com',
      password: 'password123',
      fullName: 'Mobile Trader',
      username: 'Mobile Trader'
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.body).toEqual({
      email: 'mobile@example.com',
      password: 'password123',
      fullName: 'Mobile Trader',
      marketing_consent: false
    });
    expect(warnSpy).toHaveBeenCalledWith(
      '[REGISTER] Ignoring invalid auto-generated username from TradeTally iOS client'
    );
  });

  test('combines legacy iOS first and last name fields into fullName', () => {
    const { req, next } = runRegistrationValidation({
      email: 'mobile@example.com',
      password: 'password123',
      firstName: 'Mobile',
      lastName: 'Trader'
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.body.fullName).toBe('Mobile Trader');
    expect(req.body).not.toHaveProperty('firstName');
    expect(req.body).not.toHaveProperty('lastName');
  });

  test('retains a valid hidden iOS username', () => {
    const { req, next } = runRegistrationValidation({
      email: 'mobile@example.com',
      password: 'password123',
      username: 'mobile_trader'
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.body.username).toBe('mobile_trader');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('keeps strict username validation for non-iOS clients', () => {
    const { res, next } = runRegistrationValidation({
      email: 'web@example.com',
      password: 'password123',
      username: 'Web Trader'
    }, 'Mozilla/5.0');

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      error: 'Your username can only contain letters, numbers, underscores, and hyphens.',
      fields: expect.arrayContaining([
        expect.objectContaining({
          field: 'username',
          type: 'string.pattern.base'
        })
      ])
    }));
  });

  test.each([
    [{ email: 'invalid', password: 'password123' }, 'Enter a valid email address, such as name@example.com.', 'email', 'string.email'],
    [{ email: 'web@example.com', password: 'short' }, 'Your password must contain at least 8 characters.', 'password', 'string.min'],
    [{ password: 'password123' }, 'Enter your email address.', 'email', 'any.required'],
    [{ email: 'web@example.com' }, 'Enter a password with at least 8 characters.', 'password', 'any.required']
  ])('explains invalid registration details in the top-level error: %j', (body, message, field, type) => {
    const { res, next } = runRegistrationValidation(body);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      error: message,
      fields: [expect.objectContaining({ field, type, message })]
    }));
  });

  test('includes the readable registration message in the v1 error envelope', () => {
    const req = {
      originalUrl: '/api/v1/auth/register',
      body: { email: 'mobile@example.com', password: 'short' },
      headers: {},
      requestId: 'registration-error'
    };
    const res = { ...createMockRes(), req };

    validate(schemas.register)(req, res, jest.fn());

    expect(res.json).toHaveBeenCalledWith({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Your password must contain at least 8 characters.',
        details: [expect.objectContaining({ field: 'password', type: 'string.min' })]
      },
      requestId: 'registration-error'
    });
  });
});
