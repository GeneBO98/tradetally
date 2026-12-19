const pagination = require('../utils/pagination');
const { realTradeSql } = require('../utils/sampleDataSql');
const { normalizeTimezone } = require('../utils/timezone');
const User = require('../models/User');
const Trade = require('../models/Trade');
const TierService = require('../services/tierService');
const EmailService = require('../services/emailService');
const ApiUsageService = require('../services/apiUsageService');
const tradeQualityService = require('../services/tradeQuality.service');
const db = require('../config/database');
const path = require('path');
const fs = require('fs').promises;
const imageProcessor = require('../utils/imageProcessor');
const refreshTokenService = require('../services/refreshToken.service');
const BillingService = require('../services/billingService');
const { clearAuthUserCache, generateToken, TOKEN_PURPOSES } = require('../middleware/auth');
const { generateCsrfToken } = require('../middleware/csrf');
const { setAuthCookies } = require('../utils/authCookies');
const { revokeAllUserCredentials } = require('../services/credentialRevocation.service');
const bcrypt = require('bcryptjs');

const PROTECTED_EMAIL = (process.env.DEMO_EMAIL || 'demo@example.com').toLowerCase();

// URL prefix exposed to clients. Files are stored on disk at uploads/avatars
// but served through a controller GET route (see getAvatar) so vite's /api
// proxy reaches them in dev and so we don't need a separate express.static
// mount. The legacy '/uploads/avatars/' prefix is still accepted when
// resolving a stored URL back to a file path on delete — in case any record
// was written before the switch — but new uploads use the API-routed form.
const AVATAR_URL_PREFIX = '/api/users/avatar/';
const LEGACY_AVATAR_URL_PREFIX = '/uploads/avatars/';

function getAvatarUploadsDir() {
  return path.join(__dirname, '../../uploads/avatars');
}

function getAvatarPathFromUrl(avatarUrl) {
  if (!avatarUrl || typeof avatarUrl !== 'string') {
    return null;
  }

  if (!avatarUrl.startsWith(AVATAR_URL_PREFIX) && !avatarUrl.startsWith(LEGACY_AVATAR_URL_PREFIX)) {
    return null;
  }

  const filename = path.basename(avatarUrl);
  if (!filename || filename === '.' || filename === path.sep) {
    return null;
  }

  return path.join(getAvatarUploadsDir(), filename);
}

function handleAccountDeletionError(error, res, next) {
  if (error?.code === 'ACCOUNT_DELETION_BILLING_CANCELLATION_FAILED') {
    return res.status(503).json({
      error: 'Account deletion is temporarily unavailable because billing could not be stopped. Please try again or contact support.'
    });
  }

  return next(error);
}

// Tour ids come from frontend/src/constants/featureTours.js.
const FEATURE_TOUR_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FEATURE_TOUR_STATUSES = new Set(['completed', 'dismissed']);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Bind a reissued mobile refresh token to the caller's device only when the
// X-Device-ID header names a device this user actually owns.
async function resolveOwnedDeviceId(deviceId, userId) {
  if (!deviceId || !UUID_PATTERN.test(deviceId)) return null;
  const result = await db.query('SELECT id FROM devices WHERE id = $1 AND user_id = $2', [deviceId, userId]);
  return result.rows[0]?.id || null;
}

const userController = {
  /**
   * Mark guided onboarding as completed (so modal is not shown again)
   * POST /api/users/onboarding-completed
   */
  async markOnboardingCompleted(req, res, next) {
    try {
      await User.markOnboardingCompleted(req.user.id);
      res.json({ success: true, message: 'Onboarding completed' });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Record that the user completed or dismissed a new-feature tour.
   * POST /api/users/feature-tours/:tourId  { status: 'completed' | 'dismissed', lastStep? }
   */
  async setFeatureTourStatus(req, res, next) {
    try {
      const { tourId } = req.params;
      const { status, lastStep } = req.body || {};
      if (!FEATURE_TOUR_ID.test(String(tourId || ''))) {
        return res.status(400).json({ error: 'Invalid tour id' });
      }
      if (!FEATURE_TOUR_STATUSES.has(status)) {
        return res.status(400).json({ error: "status must be 'completed' or 'dismissed'" });
      }
      const step = Number.isInteger(lastStep) && lastStep >= 0 && lastStep < 1000 ? lastStep : null;
      const row = await User.setFeatureTourStatus(req.user.id, tourId, status, step);
      res.json({ success: true, tour: row });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Clear a tour so it shows again (used by the ?tour= replay link).
   * DELETE /api/users/feature-tours/:tourId
   */
  async resetFeatureTour(req, res, next) {
    try {
      const { tourId } = req.params;
      if (!FEATURE_TOUR_ID.test(String(tourId || ''))) {
        return res.status(400).json({ error: 'Invalid tour id' });
      }
      await User.resetFeatureTour(req.user.id, tourId);
      res.json({ success: true });
    } catch (error) {
      next(error);
    }
  },

  async setOnboardingStep(req, res, next) {
    try {
      const { step, type } = req.body;
      if (typeof step !== 'number' || step < 0) {
        return res.status(400).json({ error: 'Invalid step value' });
      }
      if (type === 'pro') {
        const result = await User.setProOnboardingStep(req.user.id, step);
        return res.json({ success: true, pro_onboarding_step: result.pro_onboarding_step });
      }
      const result = await User.setOnboardingStep(req.user.id, step);
      res.json({ success: true, onboarding_step: result.onboarding_step });
    } catch (error) {
      next(error);
    }
  },

  async sendDesktopLink(req, res, next) {
    try {
      const user = await User.findById(req.user.id);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }
      if (String(user.email || '').toLowerCase() === PROTECTED_EMAIL) {
        return res.status(403).json({ error: 'Not available on the demo account' });
      }
      if (!EmailService.isConfigured() || !process.env.FRONTEND_URL) {
        return res.status(503).json({ error: 'Email is not available on this server' });
      }

      const recent = await db.query(
        `SELECT 1 FROM email_log
          WHERE user_id = $1
            AND email_type = 'desktop_link'
            AND status = 'sent'
            AND created_at > NOW() - INTERVAL '1 day'
          LIMIT 1`,
        [req.user.id]
      );
      if (recent.rows.length > 0) {
        return res.json({ success: true, already_sent: true });
      }

      const sent = await EmailService.sendDesktopLinkEmail(
        user.email,
        user.id
      );
      if (!sent) {
        return res.status(502).json({ error: 'We could not send the email. Please try again later.' });
      }
      res.json({ success: true, already_sent: false });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Get onboarding status for first-value banner (is user new and not yet activated?)
   * GET /api/users/onboarding-status
   */
  async getOnboardingStatus(req, res, next) {
    try {
      const user = req.user?.created_at !== undefined
        ? req.user
        : await User.findById(req.user.id);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }
      const created = user.created_at ? new Date(user.created_at) : new Date();
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
      const isNew = created >= sevenDaysAgo;

      const query = `
        SELECT
          (EXISTS(SELECT 1 FROM trades WHERE user_id = $1)
           OR EXISTS(SELECT 1 FROM import_logs WHERE user_id = $1 AND status = 'completed')) as has_activated,
          EXISTS(SELECT 1 FROM trades WHERE user_id = $1
            AND ${realTradeSql()}) AS has_imported
      `;
      const result = await db.query(query, [req.user.id]);
      const hasActivated = Boolean(result.rows[0]?.has_activated);

      res.json({
        is_new: isNew,
        desktop_link_available: Boolean(process.env.FRONTEND_URL && EmailService.isConfigured()),
        has_activated: hasActivated,
        has_imported: Boolean(result.rows[0]?.has_imported),
        created_at: user.created_at
      });
    } catch (error) {
      next(error);
    }
  },

  async getProfile(req, res, next) {
    try {
      const [user, settings] = await Promise.all([
        User.findById(req.user.id),
        User.getSettings(req.user.id)
      ]);

      const safeUser = user ? {
        id: user.id,
        email: user.email,
        username: user.username,
        full_name: user.full_name,
        avatar_url: user.avatar_url,
        role: user.role,
        is_verified: user.is_verified,
        admin_approved: user.admin_approved,
        is_active: user.is_active,
        timezone: user.timezone,
        two_factor_enabled: user.two_factor_enabled,
        tier: user.tier,
        marketing_consent: user.marketing_consent,
        created_at: user.created_at,
        updated_at: user.updated_at,
        last_login_at: user.last_login_at
      } : null;

      const safeSettings = settings
        ? {
            ...settings,
            ai_api_key: settings.ai_api_key ? '***' : '',
            cusip_ai_api_key: settings.cusip_ai_api_key ? '***' : ''
          }
        : settings;

      res.json({
        user: safeUser,
        settings: safeSettings
      });
    } catch (error) {
      next(error);
    }
  },

  async updateProfile(req, res, next) {
    try {
      const { fullName, timezone, email } = req.body;
      const previousEmail = req.user.email;
      
      const updates = {};
      if (fullName !== undefined) updates.full_name = fullName;
      if (timezone !== undefined) {
        const normalizedTimezone = normalizeTimezone(timezone);
        if (!normalizedTimezone) {
          return res.status(400).json({ error: 'Unknown timezone' });
        }
        updates.timezone = normalizedTimezone;
      }

      // Check if email change is requested
      if (email !== undefined && email !== req.user.email) {
        // Check if new email is already in use
        const existingUser = await User.findByEmail(email);
        if (existingUser && existingUser.id !== req.user.id) {
          return res.status(409).json({ error: 'Email address is already in use' });
        }

        updates.email = email.toLowerCase();
      }

      const user = await User.update(req.user.id, updates);
      // Drop the cached auth user (in every process) so later requests see the
      // new email/name instead of the cached row.
      clearAuthUserCache(req.user.id);

      const response = { user };
      if (email !== undefined && email !== req.user.email) {
        response.message = 'Profile updated successfully.';
        response.emailChanged = true;
      }
      
      res.json(response);
    } catch (error) {
      next(error);
    }
  },

  async uploadAvatar(req, res, next) {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
      }

      const existingUser = await User.findById(req.user.id);
      await imageProcessor.validateImage(req.file.buffer);

      const processedImage = await imageProcessor.processAvatar(
        req.file.buffer,
        req.file.originalname,
        req.user.id
      );
      const savedImage = await imageProcessor.saveImage(processedImage, getAvatarUploadsDir());
      const avatarUrl = `${AVATAR_URL_PREFIX}${savedImage.filename}`;
      const user = await User.update(req.user.id, { avatar_url: avatarUrl });

      const previousAvatarPath = getAvatarPathFromUrl(existingUser?.avatar_url);
      if (previousAvatarPath && existingUser.avatar_url !== avatarUrl) {
        await imageProcessor.deleteImage(previousAvatarPath);
      }
      
      res.json({ user });
    } catch (error) {
      next(error);
    }
  },

  async deleteAvatar(req, res, next) {
    try {
      const existingUser = await User.findById(req.user.id);
      const user = await User.update(req.user.id, { avatar_url: null });
      const avatarPath = getAvatarPathFromUrl(existingUser?.avatar_url);

      if (avatarPath) {
        await imageProcessor.deleteImage(avatarPath);
      }

      res.json({ user });
    } catch (error) {
      next(error);
    }
  },

  // Public route — avatars are shown on public profiles, so no auth.
  // Mirrors the trade/diary image-serving pattern: sanitize the filename via
  // path.basename, resolve under the avatars directory, and refuse anything
  // that escapes (defense in depth even though basename already strips '..').
  async getAvatar(req, res, next) {
    try {
      const rawFilename = req.params.filename || '';
      const sanitizedFilename = path.basename(rawFilename);
      if (!sanitizedFilename || sanitizedFilename === '.' || sanitizedFilename === '..') {
        return res.status(400).json({ error: 'Invalid filename' });
      }

      const uploadsDir = path.resolve(getAvatarUploadsDir());
      const resolvedPath = path.resolve(path.join(uploadsDir, sanitizedFilename));

      if (!resolvedPath.startsWith(uploadsDir + path.sep) && resolvedPath !== uploadsDir) {
        return res.status(400).json({ error: 'Invalid file path' });
      }

      try {
        await fs.access(resolvedPath);
      } catch (_) {
        return res.status(404).json({ error: 'Avatar not found' });
      }

      // Avatars are always processed to WebP by imageProcessor.processAvatar.
      res.setHeader('Content-Type', 'image/webp');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.sendFile(resolvedPath);
    } catch (error) {
      next(error);
    }
  },

  async changePassword(req, res, next) {
    try {
      const { currentPassword, newPassword } = req.body;

      if (req.user.email.toLowerCase() === PROTECTED_EMAIL) {
        return res.status(403).json({ error: 'This account is protected. Contact an administrator to change the password.' });
      }

      // Look up by id, not by req.user.email: req.user can come from the
      // short-lived auth cache and carry a just-changed email address.
      const user = await User.findByIdWithPasswordHash(req.user.id);
      const isValid = user ? await User.verifyPassword(user, currentPassword) : false;
      
      if (!isValid) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }

      // Change the password and revoke everything that could act as the user
      // in one transaction: other sessions (session_version bump), refresh
      // tokens, connected-app OAuth grants and API keys. If any step fails,
      // the old password and credentials stay as they were.
      const hashedPassword = await bcrypt.hash(newPassword, 10);
      const revoked = await db.withTransaction(async (client) => {
        await User.updatePassword(req.user.id, hashedPassword, client);
        return revokeAllUserCredentials(req.user.id, 'password_change', client);
      });
      clearAuthUserCache(req.user.id);

      const response = {
        message: 'Password changed successfully. All other sessions, connected apps and API keys have been signed out.',
        revoked: {
          connected_app_tokens: revoked.oauth_access_tokens + revoked.oauth_refresh_tokens,
          api_keys: revoked.api_keys
        }
      };

      // Keep the session that made the change signed in by issuing it fresh
      // credentials at the new session_version. Every other session is out.
      // The password has already changed, so a failure here must not turn
      // into an error response: the caller just signs in again.
      try {
        const freshUser = await User.findById(req.user.id);
        if (req.authSource === 'cookie') {
          setAuthCookies(req, res, generateToken(freshUser, { purpose: TOKEN_PURPOSES.ACCESS }), generateCsrfToken());
        } else {
          const deviceId = await resolveOwnedDeviceId(req.deviceId, req.user.id);
          const refreshTokenData = await refreshTokenService.generateRefreshToken(req.user.id, deviceId);
          response.tokens = {
            accessToken: refreshTokenService.generateAccessToken(freshUser),
            refreshToken: refreshTokenData.token,
            expiresIn: refreshTokenService.getAccessTokenSeconds(),
            tokenType: 'Bearer'
          };
        }
      } catch (reissueError) {
        console.error('[AUTH] Password changed but session reissue failed:', reissueError.message);
        response.requires_login = true;
        response.message = 'Password changed successfully. Please sign in again with your new password.';
      }

      res.json(response);
    } catch (error) {
      next(error);
    }
  },

  async getPublicProfile(req, res, next) {
    try {
      const user = await User.findByUsername(req.params.username);
      
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      const settings = await User.getSettings(user.id);
      
      if (!settings?.public_profile) {
        return res.status(403).json({ error: 'Profile is private' });
      }

      res.json({
        user: {
          username: user.username,
          fullName: user.full_name,
          avatarUrl: user.avatar_url,
          createdAt: user.created_at
        }
      });
    } catch (error) {
      next(error);
    }
  },

  async getUserPublicTrades(req, res, next) {
    try {
      const user = await User.findByUsername(req.params.username);
      
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      const settings = await User.getSettings(user.id);
      
      if (!settings?.public_profile) {
        return res.status(403).json({ error: 'Profile is private' });
      }

      const trades = await Trade.getPublicTrades({ username: req.params.username });
      
      res.json({ trades });
    } catch (error) {
      next(error);
    }
  },

  // Admin-only user management endpoints
  async getAllUsers(req, res, next) {
    try {
      const { page, limit, offset } = pagination(req.query, 25);
      const filters = {
        search: req.query.search || '',
        role: req.query.role || 'all',
        status: req.query.status || 'all',
        marketing: req.query.marketing || 'all',
        tier: req.query.tier || 'all',
        joinedFrom: req.query.joinedFrom || '',
        joinedTo: req.query.joinedTo || ''
      };

      const result = await User.getAllUsers(limit, offset, filters);
      
      // Get overall statistics (not filtered by search)
      const stats = await User.getUserStatistics();
      
      res.json({
        ...result,
        page,
        totalPages: Math.ceil(result.total / limit),
        hasMore: offset + result.users.length < result.total,
        statistics: stats
      });
    } catch (error) {
      next(error);
    }
  },

  async getStatistics(req, res, next) {
    try {
      const stats = await User.getUserStatistics();
      res.json(stats);
    } catch (error) {
      next(error);
    }
  },

  async getPendingUsers(req, res, next) {
    try {
      const users = await User.getPendingUsers();
      res.json({ users });
    } catch (error) {
      next(error);
    }
  },

  async approveUser(req, res, next) {
    try {
      const { userId } = req.params;
      
      const user = await User.approveUser(userId);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.json({
        message: 'User approved successfully',
        user
      });
    } catch (error) {
      next(error);
    }
  },

  async updateUserRole(req, res, next) {
    try {
      const { userId } = req.params;
      const { role } = req.body;

      if (!['user', 'admin'].includes(role)) {
        return res.status(400).json({ error: 'Invalid role. Must be "user" or "admin"' });
      }

      // Prevent removing admin role from the last admin
      if (role === 'user') {
        const adminCount = await User.getAdminCount();
        const targetUser = await User.findById(userId);
        
        if (adminCount === 1 && targetUser.role === 'admin') {
          return res.status(400).json({ error: 'Cannot remove admin role from the last admin user' });
        }
      }

      const user = await User.updateRole(userId, role);
      clearAuthUserCache(userId);
      res.json({ user, message: `User role updated to ${role}` });
    } catch (error) {
      next(error);
    }
  },

  async toggleUserStatus(req, res, next) {
    try {
      const { userId } = req.params;
      const { isActive } = req.body;

      // Prevent deactivating the last admin
      if (!isActive) {
        const targetUser = await User.findById(userId);
        if (targetUser.role === 'admin') {
          const activeAdminCount = await User.getActiveAdminCount();
          if (activeAdminCount === 1) {
            return res.status(400).json({ error: 'Cannot deactivate the last active admin user' });
          }
        }
      }

      const user = await User.updateStatus(userId, isActive);
      clearAuthUserCache(userId);
      res.json({ user, message: `User ${isActive ? 'activated' : 'deactivated'}` });
    } catch (error) {
      next(error);
    }
  },

  async updateMarketingConsent(req, res, next) {
    try {
      const { userId } = req.params;
      const { marketingConsent } = req.body;

      if (typeof marketingConsent !== 'boolean') {
        return res.status(400).json({ error: 'marketingConsent must be a boolean' });
      }

      const updated = await User.updateMarketingConsent(userId, marketingConsent);
      if (!updated) {
        return res.status(404).json({ error: 'User not found' });
      }

      // Fetch updated user to return
      const user = await User.findByIdForAdmin(userId);
      res.json({
        user,
        message: `Marketing consent ${marketingConsent ? 'enabled' : 'disabled'} for user`
      });
    } catch (error) {
      next(error);
    }
  },

  async deleteUser(req, res, next) {
    try {
      const { userId } = req.params;

      // Prevent deleting yourself
      if (userId === req.user.id) {
        return res.status(400).json({ error: 'Cannot delete your own account' });
      }

      // Get user details before deletion (admin can delete inactive users too)
      const targetUser = await User.findByIdForAdmin(userId);
      if (!targetUser) {
        return res.status(404).json({ error: 'User not found' });
      }

      // Prevent deleting the last admin
      if (targetUser.role === 'admin') {
        const adminCount = await User.getAdminCount();
        if (adminCount === 1) {
          return res.status(400).json({ error: 'Cannot delete the last admin user' });
        }
      }

      await BillingService.cancelSubscriptionForAccountDeletion(userId);
      const deleted = await User.deleteUser(userId, { deletionType: 'admin', deletedByAdminId: req.user.id });
      if (!deleted) {
        return res.status(404).json({ error: 'User not found' });
      }
      clearAuthUserCache(userId);
      res.json({ message: `User ${targetUser.username} has been permanently deleted` });
    } catch (error) {
      handleAccountDeletionError(error, res, next);
    }
  },

  async verifyUser(req, res, next) {
    try {
      const { userId } = req.params;
      
      const user = await User.verifyUser(userId);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.json({ user, message: 'User verified successfully' });
    } catch (error) {
      next(error);
    }
  },

  // Tier management functions
  async updateUserTier(req, res, next) {
    try {
      const { userId } = req.params;
      const { tier } = req.body;

      if (!['free', 'pro'].includes(tier)) {
        return res.status(400).json({ error: 'Invalid tier. Must be "free" or "pro"' });
      }

      const user = await User.updateTier(userId, tier);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.json({ user, message: `User tier updated to ${tier}` });
    } catch (error) {
      next(error);
    }
  },

  async setTierOverride(req, res, next) {
    try {
      const { userId } = req.params;
      const { tier, reason, expiresAt } = req.body;

      if (!['free', 'pro'].includes(tier)) {
        return res.status(400).json({ error: 'Invalid tier. Must be "free" or "pro"' });
      }

      const override = await User.setTierOverride(
        userId,
        tier,
        reason,
        expiresAt,
        req.user.id // Admin who created the override
      );

      res.json({ 
        override, 
        message: `Tier override set to ${tier}${expiresAt ? ' until ' + new Date(expiresAt).toLocaleDateString() : ' permanently'}` 
      });
    } catch (error) {
      next(error);
    }
  },

  async removeTierOverride(req, res, next) {
    try {
      const { userId } = req.params;

      const removed = await User.removeTierOverride(userId);
      if (!removed) {
        return res.status(404).json({ error: 'No tier override found for this user' });
      }

      res.json({ message: 'Tier override removed successfully' });
    } catch (error) {
      next(error);
    }
  },

  async getTierOverride(req, res, next) {
    try {
      const { userId } = req.params;

      const override = await User.getTierOverride(userId);
      res.json({ override });
    } catch (error) {
      next(error);
    }
  },

  async getUserTier(req, res, next) {
    try {
      const { userId } = req.params;

      const tier = await TierService.getUserTier(userId, req.headers.host);
      const subscription = await User.getSubscription(userId);
      const override = await User.getTierOverride(userId);

      res.json({ 
        tier,
        subscription,
        override,
        billingEnabled: await TierService.isBillingEnabled(req.headers.host)
      });
    } catch (error) {
      next(error);
    }
  },

  async getTierStats(req, res, next) {
    try {
      const stats = await TierService.getTierStats();
      res.json({ stats });
    } catch (error) {
      next(error);
    }
  },

  async enrichTrades(req, res, next) {
    try {
      const userId = req.user.id;
      const db = require('../config/database');
      const jobQueue = require('../utils/jobQueue');
      const staleQualityCondition = tradeQualityService.getStaleQualityCondition();

      // Count the union once, even when news and quality have only partial overlap.
      const { rows: [counts] } = await db.query(`
        SELECT COUNT(*) FILTER (WHERE needs_news) AS news_count,
               COUNT(*) FILTER (WHERE needs_quality) AS quality_count,
               COUNT(*) FILTER (WHERE needs_news OR needs_quality) AS total_count
        FROM (
          SELECT (has_news IS NOT TRUE OR news_checked_at IS NULL) AS needs_news,
                 (${staleQualityCondition} AND instrument_type IS DISTINCT FROM 'future') AS needs_quality
          FROM trades
          WHERE user_id = $1
        ) AS eligibility
      `, [userId]);
      const newsTradesCount = Number(counts.news_count);
      const qualityTradesCount = Number(counts.quality_count);
      const totalTradesCount = Number(counts.total_count);

      if (totalTradesCount === 0) {
        return res.json({
          message: 'All trades are already enriched with news and quality data',
          tradesQueued: 0
        });
      }

      const jobIds = [];
      const enrichments = [];

      // Queue news enrichment job if needed
      if (newsTradesCount > 0) {
        const newsJobId = await jobQueue.addJob('news_backfill', {
          userId: userId,
          batchSize: 50,
          maxTrades: null
        });
        jobIds.push(newsJobId);
        enrichments.push(`news (${newsTradesCount} trades)`);
        console.log(`[SUCCESS] Queued news enrichment for ${newsTradesCount} trades (job ${newsJobId})`);
      }

      // Queue quality grading job if needed
      if (qualityTradesCount > 0) {
        const qualityJobId = await jobQueue.addJob('quality_backfill', {
          userId: userId,
          batchSize: 10, // Smaller batches for API rate limiting
          maxTrades: null
        });
        jobIds.push(qualityJobId);
        enrichments.push(`quality (${qualityTradesCount} trades)`);
        console.log(`[SUCCESS] Queued quality enrichment for ${qualityTradesCount} trades (job ${qualityJobId})`);
      }

      res.json({
        message: `Enrichment jobs queued: ${enrichments.join(', ')}`,
        tradesQueued: totalTradesCount,
        newsTradesQueued: newsTradesCount,
        qualityTradesQueued: qualityTradesCount,
        jobIds: jobIds
      });
    } catch (error) {
      console.error('[ERROR] Failed to queue trade enrichment:', error.message);
      next(error);
    }
  },

  /**
   * Get user's quality weight preferences, per instrument profile (stock,
   * option). Returns the legacy `qualityWeights` (stock) for backward
   * compatibility plus a `profiles` map and profile metadata.
   */
  async getQualityWeights(req, res, next) {
    try {
      const tradeQualityService = require('../services/tradeQuality.service');
      const profilesMeta = tradeQualityService.getQualityProfilesMeta();

      // Resolve each profile's effective weights (custom or default). The
      // per-profile lookups are independent queries, so run them all at once.
      const profileTypes = Object.keys(profilesMeta);
      const resolved = await Promise.all(profileTypes.map(async (profileType) => {
        const [decimalWeights, coverage] = await Promise.all([
          tradeQualityService.getUserQualityWeights(req.user.id, profileType),
          tradeQualityService.getUserMinimumCoverage(req.user.id, profileType)
        ]);
        return { profileType, decimalWeights, coverage };
      }));

      const profiles = {};
      const minimumCoverage = {};
      for (const { profileType, decimalWeights, coverage } of resolved) {
        minimumCoverage[profileType] = Math.round(coverage * 100);
        const meta = profilesMeta[profileType];
        const out = {};
        // Map internal metric keys back to API keys as integer percentages
        const metricToApi = { newsSentiment: 'news', gap: 'gap', relativeVolume: 'relativeVolume', float: 'float', priceRange: 'priceRange', dte: 'dte', moneyness: 'moneyness' };
        for (const [metricKey, value] of Object.entries(decimalWeights)) {
          const apiKey = metricToApi[metricKey];
          if (meta.weightKeys.includes(apiKey)) out[apiKey] = Math.round(value * 100);
        }
        profiles[profileType] = out;
      }

      res.json({
        qualityWeights: profiles.stock, // legacy/back-compat: stock profile
        profiles,
        minimumCoverage,
        profilesMeta
      });
    } catch (error) {
      console.error('[ERROR] Failed to fetch quality weights:', error.message);
      next(error);
    }
  },

  /**
   * Update user's quality weight preferences for a profile.
   * Accepts either the legacy flat body { news, gap, relativeVolume, float,
   * priceRange } (treated as the stock profile) or { profile, weights }.
   */
  async updateQualityWeights(req, res, next) {
    try {
      const db = require('../config/database');
      const tradeQualityService = require('../services/tradeQuality.service');
      const profilesMeta = tradeQualityService.getQualityProfilesMeta();

      // Normalize request into { profileType, weights }
      let profileType = req.body.profile || 'stock';
      let weights = req.body.weights || {
        news: req.body.news,
        gap: req.body.gap,
        relativeVolume: req.body.relativeVolume,
        float: req.body.float,
        priceRange: req.body.priceRange
      };

      const meta = profilesMeta[profileType];
      if (!meta) {
        return res.status(400).json({ error: `Unknown quality profile: ${profileType}` });
      }

      const requestedCoverage = req.body.minimumCoverage ?? req.body.minimum_coverage;
      let minimumCoverage = null;
      if (requestedCoverage !== undefined && requestedCoverage !== null) {
        minimumCoverage = Number(requestedCoverage);
        if (!Number.isFinite(minimumCoverage)) {
          return res.status(400).json({ error: 'Minimum data coverage must be a number' });
        }
        if (minimumCoverage < 0 || minimumCoverage > 100) {
          return res.status(400).json({ error: 'Minimum data coverage must be between 0 and 100' });
        }
      }

      // Validate every expected weight key is present, numeric, and in range
      for (const key of meta.weightKeys) {
        const value = weights[key];
        if (value === undefined || value === null) {
          return res.status(400).json({ error: `Missing weight "${key}" for ${profileType} profile` });
        }
        if (typeof value !== 'number' || Number.isNaN(value)) {
          return res.status(400).json({ error: `Weight "${key}" must be a number` });
        }
        if (value < 0 || value > 100) {
          return res.status(400).json({ error: `Weight "${key}" must be between 0 and 100` });
        }
      }

      // Validate weights sum to 100
      const total = meta.weightKeys.reduce((sum, key) => sum + weights[key], 0);
      if (total !== 100) {
        return res.status(400).json({ error: `Weights must sum to 100. Current total: ${total}` });
      }

      // Build the profile object with only this profile's keys
      const profileWeights = {};
      for (const key of meta.weightKeys) profileWeights[key] = weights[key];

      // Persist into the JSONB profiles map. For the stock profile, also keep
      // the legacy flat columns in sync (they back the constraint + fallback).
      if (profileType === 'stock') {
        await db.query(
          `UPDATE users
           SET quality_weight_news = $1,
               quality_weight_gap = $2,
               quality_weight_relative_volume = $3,
               quality_weight_float = $4,
               quality_weight_price_range = $5,
               quality_weight_profiles = COALESCE(quality_weight_profiles, '{}'::jsonb) || jsonb_build_object('stock', $6::jsonb),
               quality_minimum_coverage_profiles = CASE
                 WHEN $7::integer IS NULL THEN quality_minimum_coverage_profiles
                 ELSE COALESCE(quality_minimum_coverage_profiles, '{}'::jsonb) || jsonb_build_object('stock', $7::integer)
               END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $8`,
          [profileWeights.news, profileWeights.gap, profileWeights.relativeVolume,
           profileWeights.float, profileWeights.priceRange, JSON.stringify(profileWeights), minimumCoverage, req.user.id]
        );
      } else {
        await db.query(
          `UPDATE users
           SET quality_weight_profiles = COALESCE(quality_weight_profiles, '{}'::jsonb) || jsonb_build_object($1::text, $2::jsonb),
               quality_minimum_coverage_profiles = CASE
                 WHEN $3::integer IS NULL THEN quality_minimum_coverage_profiles
                 ELSE COALESCE(quality_minimum_coverage_profiles, '{}'::jsonb) || jsonb_build_object($1::text, $3::integer)
               END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $4`,
          [profileType, JSON.stringify(profileWeights), minimumCoverage, req.user.id]
        );
      }

      // Reapply weights to already-graded trades using their stored metric
      // scores (no API calls), so the change takes effect immediately
      let regradedCount = 0;
      try {
        regradedCount = await tradeQualityService.reapplyUserWeights(req.user.id);
      } catch (regradeError) {
        console.error('[ERROR] Failed to reapply quality weights to existing trades:', regradeError.message);
      }

      res.json({
        message: 'Quality weights updated successfully',
        profile: profileType,
        regradedCount,
        qualityWeights: profileWeights,
        minimumCoverage
      });
    } catch (error) {
      console.error('[ERROR] Failed to update quality weights:', error.message);
      next(error);
    }
  },

  // Get API usage statistics for the current user
  async getApiUsage(req, res, next) {
    try {
      const userId = req.user.id;
      const usage = await ApiUsageService.getAllUserUsage(userId);

      res.json({
        success: true,
        data: usage
      });
    } catch (error) {
      console.error('[ERROR] Failed to get API usage:', error.message);
      next(error);
    }
  },

  // Delete own account (requires password confirmation)
  async deleteOwnAccount(req, res, next) {
    try {
      const { password } = req.body;
      const userId = req.user.id;

      if (req.user.email.toLowerCase() === PROTECTED_EMAIL) {
        return res.status(403).json({ error: 'This account is protected and cannot be deleted.' });
      }

      if (!password) {
        return res.status(400).json({ error: 'Password is required to confirm account deletion' });
      }

      // Get user with password hash
      const user = await User.findByEmail(req.user.email);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      // Verify password
      const isValid = await User.verifyPassword(user, password);
      if (!isValid) {
        return res.status(401).json({ error: 'Incorrect password' });
      }

      // Prevent the last admin from deleting themselves
      if (user.role === 'admin') {
        const adminCount = await User.getAdminCount();
        if (adminCount === 1) {
          return res.status(400).json({ error: 'Cannot delete the last admin account. Please assign another admin first.' });
        }
      }

      // Stop any Stripe billing before removing the local subscription record.
      // If Stripe cannot confirm cancellation, fail closed and leave the
      // account intact so support can still identify the subscription.
      await BillingService.cancelSubscriptionForAccountDeletion(userId);

      // Delete the user account (self-deletion)
      const deleted = await User.deleteUser(userId, { deletionType: 'self', deletedByAdminId: null });
      if (!deleted) {
        return res.status(404).json({ error: 'User not found' });
      }
      clearAuthUserCache(userId);

      console.log(`[INFO] User ${user.username} (ID: ${userId}) deleted their own account`);

      res.json({ message: 'Account deleted successfully' });
    } catch (error) {
      console.error('[ERROR] Failed to delete own account:', error.message);
      handleAccountDeletionError(error, res, next);
    }
  }
};

// Email change verification function
async function sendEmailChangeVerification(email, token) {
  await EmailService.sendEmailChangeVerification(email, token);
}

module.exports = userController;
