const TierService = require('../services/tierService');
const { AUTH_COOKIE_NAME } = require('../utils/authCookies');
const { TOKEN_PURPOSES, verifyJwtToken, isTokenSessionValid, findActiveUserForAuth } = require('./auth');

const sseAuthenticate = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '') || req.cookies?.[AUTH_COOKIE_NAME];
    
    if (!token) {
      return res.status(401).json({ error: 'No token provided' });
    }

    const decoded = verifyJwtToken(token, { requiredPurpose: TOKEN_PURPOSES.ACCESS });
    
    // Reuse the 30s auth user cache instead of hitting the users table on every SSE reconnect
    const user = await findActiveUserForAuth(decoded.id);
    
    if (!user || !user.is_active || !isTokenSessionValid(decoded, user)) {
      return res.status(401).json({ error: 'User not found' });
    }
    
    // Get effective tier and billing status in parallel
    const [effectiveTier, billingEnabled] = await Promise.all([
      TierService.getUserTier(decoded.id, req.headers.host),
      TierService.isBillingEnabled(req.headers.host)
    ]);
    
    // Attach user to request with effective tier
    req.user = {
      ...user,
      tier: effectiveTier,
      billingEnabled: billingEnabled
    };
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' });
    }
    if (error.name === 'JsonWebTokenError' || error.name === 'InvalidTokenPurposeError') {
      return res.status(401).json({ error: 'Invalid token', code: 'INVALID_TOKEN' });
    }
    
    console.error('SSE Authentication error:', error);
    res.status(500).json({ error: 'Authentication failed' });
  }
};

module.exports = { sseAuthenticate };
