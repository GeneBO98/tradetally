const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { isV1Request, sendV1Error } = require('../utils/apiResponse');
const { AUTH_COOKIE_NAME, clearAuthCookies } = require('../utils/authCookies');
const authCacheBus = require('../utils/authCacheBus');

const TOKEN_PURPOSES = Object.freeze({
  ACCESS: 'access',
  PRE_2FA: 'pre_2fa',
  BIOMETRIC_LOGIN: 'biometric_login',
  WIDGET_SNAPSHOT: 'widget_snapshot'
});

const WIDGET_TOKEN_AUDIENCE = 'tradetally-widget';
const WIDGET_TOKEN_EXPIRES_IN = '30d';

const authUserCache = new Map();
const pendingAuthUserLookups = new Map();
let authUserCacheGeneration = 0;

function getAuthUserCacheTtlMs() {
  const parsed = parseInt(process.env.AUTH_USER_CACHE_TTL_MS || '30000', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

async function findActiveUserForAuth(userId) {
  // When the cross-process invalidation bus is down, another process may have
  // revoked this user's sessions without us hearing about it: skip the cache.
  const ttlMs = authCacheBus.isCacheSafe() ? getAuthUserCacheTtlMs() : 0;
  const now = Date.now();
  const cached = ttlMs > 0 ? authUserCache.get(userId) : null;

  if (cached && cached.expiresAt > now) {
    return cached.user;
  }

  if (cached) {
    authUserCache.delete(userId);
  }

  if (pendingAuthUserLookups.has(userId)) {
    return pendingAuthUserLookups.get(userId);
  }

  const lookupGeneration = authUserCacheGeneration;
  const lookup = User.findById(userId)
    .then((user) => {
      if (user && user.is_active && ttlMs > 0 && lookupGeneration === authUserCacheGeneration) {
        authUserCache.set(userId, {
          user,
          expiresAt: Date.now() + ttlMs
        });
      } else {
        authUserCache.delete(userId);
      }
      return user;
    })
    .finally(() => {
      pendingAuthUserLookups.delete(userId);
    });

  pendingAuthUserLookups.set(userId, lookup);
  return lookup;
}

function clearLocalAuthUserCache(userId = null) {
  authUserCacheGeneration += 1;
  if (userId) {
    authUserCache.delete(userId);
    pendingAuthUserLookups.delete(userId);
    return;
  }

  authUserCache.clear();
  pendingAuthUserLookups.clear();
}

// Clears this process's cached user row and tells every other process to do
// the same, so a revoked session stops working everywhere, not just here.
function clearAuthUserCache(userId = null) {
  clearLocalAuthUserCache(userId);
  authCacheBus.publish(userId);
}

function startAuthCacheInvalidation() {
  return authCacheBus.start(clearLocalAuthUserCache);
}

function stopAuthCacheInvalidation() {
  return authCacheBus.stop();
}

class InvalidTokenPurposeError extends Error {
  constructor(expectedPurpose, actualPurpose) {
    super(`Invalid token purpose: expected ${expectedPurpose}, received ${actualPurpose || 'none'}`);
    this.name = 'InvalidTokenPurposeError';
    this.code = 'INVALID_TOKEN_PURPOSE';
  }
}

// Marks a genuine authentication failure (missing token, unknown/inactive user)
// as opposed to an unexpected error (e.g. a transient DB failure). Only genuine
// failures should produce a 401 — an infrastructure hiccup must NOT log the user
// out, or a valid session gets bounced to /login on a mere DB blip.
class UnauthenticatedError extends Error {
  constructor(message = 'Please authenticate') {
    super(message);
    this.name = 'UnauthenticatedError';
  }
}

function verifyJwtToken(token, { requiredPurpose = TOKEN_PURPOSES.ACCESS, audience } = {}) {
  const verifyOptions = { algorithms: ['HS256'] };
  if (audience) verifyOptions.audience = audience;
  const decoded = jwt.verify(token, process.env.JWT_SECRET, verifyOptions);

  if (requiredPurpose && decoded.purpose !== requiredPurpose) {
    throw new InvalidTokenPurposeError(requiredPurpose, decoded.purpose);
  }

  return decoded;
}

function isTokenSessionValid(decoded, user) {
  return Number.isInteger(decoded.session_version) &&
    decoded.session_version === Number(user.session_version || 0);
}

function extractAccessToken(req) {
  const cookieToken = req.cookies?.[AUTH_COOKIE_NAME];
  if (cookieToken) {
    return { token: cookieToken, source: 'cookie' };
  }

  const bearerToken = req.header('Authorization')?.replace('Bearer ', '').trim();
  if (bearerToken) {
    return { token: bearerToken, source: 'bearer' };
  }

  return { token: null, source: null };
}

const authenticate = async (req, res, next) => {
  try {
    const { token, source } = extractAccessToken(req);

    if (!token) {
      throw new UnauthenticatedError('No access token');
    }

    // Verify JWT token
    const decoded = verifyJwtToken(token, { requiredPurpose: TOKEN_PURPOSES.ACCESS });
    const user = await findActiveUserForAuth(decoded.id);

    if (!user || !user.is_active) {
      throw new UnauthenticatedError('User not found or inactive');
    }

    if (!isTokenSessionValid(decoded, user)) {
      throw new UnauthenticatedError('Session has been revoked');
    }

    // A tab can outlive its cookie session. This optional assertion may
    // reject a request but must never select the authenticated principal.
    const expected = req.headers['x-expected-user-id'];
    if (expected !== undefined && expected !== String(user.id)) {
      return res.status(409).json({ code: 'ACCOUNT_CHANGED', error: 'Account changed. Reload the page.' });
    }

    // Add device tracking headers to request
    req.user = user;
    req.token = token;
    req.authSource = source;
    req.deviceId = req.headers['x-device-id'];
    req.userAgent = req.headers['user-agent'];
    
    next();
  } catch (error) {
    // Genuine auth failures (bad/expired/missing token, unknown user) mean the
    // browser is carrying a useless auth cookie. Clear it on the response so
    // the next request goes through the anonymous path — otherwise the cookie
    // keeps triggering ensureCsrfCookie's reissue, the frontend keeps reading
    // a csrf hint as "session present", and unauth users get bounced into a
    // /login → /dashboard redirect loop. The 503 path below (transient errors)
    // deliberately skips this so a real session isn't logged out on a DB blip.
    const isCookieAuth = req.cookies?.[AUTH_COOKIE_NAME];

    if (error.name === 'TokenExpiredError') {
      if (isCookieAuth) clearAuthCookies(req, res);
      if (isV1Request(req)) {
        return sendV1Error(res, 401, 'TOKEN_EXPIRED', 'Access token has expired. Please refresh your token.');
      }

      return res.status(401).json({
        error: 'Token expired',
        code: 'TOKEN_EXPIRED',
        message: 'Access token has expired. Please refresh your token.'
      });
    } else if (error.name === 'JsonWebTokenError' || error.name === 'InvalidTokenPurposeError') {
      if (isCookieAuth) clearAuthCookies(req, res);
      if (isV1Request(req)) {
        return sendV1Error(res, 401, 'INVALID_TOKEN', 'Invalid token');
      }

      return res.status(401).json({
        error: 'Invalid token',
        code: 'INVALID_TOKEN'
      });
    } else if (error instanceof UnauthenticatedError) {
      if (isCookieAuth) clearAuthCookies(req, res);
      if (isV1Request(req)) {
        return sendV1Error(res, 401, 'UNAUTHORIZED', 'Please authenticate');
      }

      return res.status(401).json({ error: 'Please authenticate' });
    }

    // Unexpected error (e.g. a transient DB failure from User.findById). This is
    // NOT an authentication failure — returning 401 would make the frontend
    // delete its session cookie and bounce a logged-in user to /login on a mere
    // backend hiccup. Surface it as a retryable 503 so the session is preserved.
    console.error('[AUTH] Unexpected error during authentication:', error);
    if (isV1Request(req)) {
      return sendV1Error(res, 503, 'AUTH_UNAVAILABLE', 'Authentication temporarily unavailable');
    }

    res.status(503).json({ error: 'Authentication temporarily unavailable', code: 'AUTH_UNAVAILABLE' });
  }
};

// WidgetKit cannot read the app's keychain, so the widget receives a separate,
// narrowly-scoped bearer token. This authenticator deliberately ignores auth
// cookies and accepts only the widget purpose/audience; the token therefore
// cannot be confused with a normal app session in either direction.
const authenticateWidget = async (req, res, next) => {
  try {
    const authorization = req.header('Authorization') || '';
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1].trim()) {
      throw new UnauthenticatedError('No widget token');
    }

    const token = match[1].trim();
    const decoded = verifyJwtToken(token, {
      requiredPurpose: TOKEN_PURPOSES.WIDGET_SNAPSHOT,
      audience: WIDGET_TOKEN_AUDIENCE
    });
    const user = await findActiveUserForAuth(decoded.id);

    if (!user || !user.is_active || !isTokenSessionValid(decoded, user)) {
      throw new UnauthenticatedError('Widget session has been revoked');
    }

    req.user = user;
    req.token = token;
    req.authSource = 'widget';
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({
        error: 'Widget token expired',
        code: 'WIDGET_TOKEN_EXPIRED'
      });
    }
    if (error.name === 'JsonWebTokenError' || error.name === 'InvalidTokenPurposeError') {
      return res.status(401).json({
        error: 'Invalid widget token',
        code: 'INVALID_WIDGET_TOKEN'
      });
    }
    if (error instanceof UnauthenticatedError) {
      return res.status(401).json({
        error: 'Please authenticate the widget',
        code: 'WIDGET_UNAUTHORIZED'
      });
    }

    console.error('[WIDGET AUTH] Unexpected error during authentication:', error);
    return res.status(503).json({
      error: 'Widget authentication temporarily unavailable',
      code: 'WIDGET_AUTH_UNAVAILABLE'
    });
  }
};

const optionalAuth = async (req, res, next) => {
  try {
    const { token, source } = extractAccessToken(req);

    if (token) {
      const decoded = verifyJwtToken(token, { requiredPurpose: TOKEN_PURPOSES.ACCESS });
      const user = await findActiveUserForAuth(decoded.id);

      if (user && user.is_active && isTokenSessionValid(decoded, user)) {
        req.user = user;
        req.token = token;
        req.authSource = source;
      }
    }
    next();
  } catch (error) {
    next();
  }
};

function authorizeAdmin(req, res, next) {
  try {
    if (!['admin', 'owner'].includes(req.user.role)) {
      if (isV1Request(req)) {
        return sendV1Error(res, 403, 'FORBIDDEN', 'Admin access required');
      }

      return res.status(403).json({ error: 'Admin access required' });
    }

    next();
  } catch (error) {
    if (isV1Request(req)) {
      return sendV1Error(res, 401, 'UNAUTHORIZED', 'Please authenticate');
    }

    res.status(401).json({ error: 'Please authenticate' });
  }
}

const requireAdmin = (req, res, next) => {
  if (req.user) return authorizeAdmin(req, res, next);
  return authenticate(req, res, (error) => {
    if (error) return next(error);
    return authorizeAdmin(req, res, next);
  });
};

const generateToken = (user, options = {}) => {
  const purpose = options.purpose || TOKEN_PURPOSES.ACCESS;
  const expiresIn = options.expiresIn || (purpose === TOKEN_PURPOSES.PRE_2FA ? '15m' : (process.env.JWT_EXPIRE || '7d'));

  const purposeClaims = purpose === TOKEN_PURPOSES.BIOMETRIC_LOGIN
    ? {
        two_factor_enabled: Boolean(user.two_factor_enabled),
        two_factor_enabled_at: user.two_factor_enabled_at
          ? new Date(user.two_factor_enabled_at).toISOString()
          : null
      }
    : {};

  return jwt.sign(
    { 
      id: user.id, 
      email: user.email,
      username: user.username,
      role: user.role,
      purpose,
      session_version: Number(user.session_version || 0),
      ...purposeClaims
    },
    process.env.JWT_SECRET,
    {
      expiresIn,
      algorithm: 'HS256'
    }
  );
};

const generateWidgetToken = (user) => jwt.sign(
  {
    id: user.id,
    purpose: TOKEN_PURPOSES.WIDGET_SNAPSHOT,
    session_version: Number(user.session_version || 0)
  },
  process.env.JWT_SECRET,
  {
    expiresIn: WIDGET_TOKEN_EXPIRES_IN,
    algorithm: 'HS256',
    audience: WIDGET_TOKEN_AUDIENCE
  }
);

module.exports = {
  TOKEN_PURPOSES,
  authenticate,
  authenticateWidget,
  extractAccessToken,
  optionalAuth,
  requireAdmin,
  generateToken,
  generateWidgetToken,
  verifyJwtToken,
  isTokenSessionValid,
  clearAuthUserCache,
  startAuthCacheInvalidation,
  stopAuthCacheInvalidation,
  findActiveUserForAuth
};
