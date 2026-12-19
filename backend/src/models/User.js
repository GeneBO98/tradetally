const db = require('../config/database');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const encryptionService = require('../services/brokerSync/encryptionService');
const tierCache = require('../services/tierCache');
const settingsCache = require('../services/settingsCache');
const { normalizeEmail } = require('../utils/normalizeEmail');
const { invalidateUserTimezoneCache, normalizeTimezone } = require('../utils/timezone');

// Matches the users.timezone column default.
const DEFAULT_USER_TIMEZONE = 'UTC';

// Reset and email-verification tokens are stored as sha256 hashes so a read-only
// DB disclosure (backup dump, replica snapshot) can't be turned into live account-
// takeover links. The plaintext is only ever in the email sent to the user.
function hashLookupToken(token) {
  if (!token) return null;
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// Transparent AES-256-GCM encryption for user-supplied third-party AI provider
// keys stored in user_settings. Decrypt falls back to the raw value so legacy
// plaintext rows continue to work; they get re-encrypted on next update.
const ENCRYPTED_SETTINGS_FIELDS = ['ai_api_key', 'cusip_ai_api_key'];

function decryptSettingsField(value) {
  if (!value) return value;
  if (!encryptionService.isEncrypted(value)) return value;
  try {
    return encryptionService.decrypt(value);
  } catch (_) {
    return value;
  }
}

function decryptSettingsRow(row) {
  if (!row) return row;
  for (const field of ENCRYPTED_SETTINGS_FIELDS) {
    if (row[field]) row[field] = decryptSettingsField(row[field]);
  }
  return row;
}

function encryptSettingsField(value) {
  if (value === null || value === undefined || value === '') return value;
  if (encryptionService.isEncrypted(value)) return value;
  try {
    return encryptionService.encrypt(String(value));
  } catch (_) {
    return value;
  }
}

class User {
  static async create({ email, username, password, fullName, verificationToken, verificationExpires, role = 'user', isVerified = false, adminApproved = true, tier = 'free', marketingConsent = false, timezone = null }) {
    const hashedPassword = await bcrypt.hash(password, 10);
    // Signup clients send the browser/device zone. Anything missing or not a
    // real IANA zone falls back to the column default instead of failing signup.
    const userTimezone = normalizeTimezone(timezone) || DEFAULT_USER_TIMEZONE;

    // Admins get Pro tier by default
    if (role === 'admin' || role === 'owner') {
      tier = 'pro';
    }

    const query = `
      INSERT INTO users (email, username, password_hash, full_name, verification_token, verification_expires, role, is_verified, admin_approved, tier, marketing_consent, timezone)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING id, email, username, full_name, avatar_url, role, is_verified, admin_approved, is_active, timezone, tier, marketing_consent, session_version, created_at
    `;

    const values = [normalizeEmail(email), username, hashedPassword, fullName, hashLookupToken(verificationToken), verificationExpires, role, isVerified, adminApproved, tier, marketingConsent, userTimezone];
    const result = await db.query(query, values);

    return result.rows[0];
  }

  static async findById(id) {
    const query = `
      SELECT id, email, username, full_name, avatar_url, role, is_verified, admin_approved, is_active, timezone,
             two_factor_enabled, two_factor_enabled_at, two_factor_secret, two_factor_backup_codes, tier, marketing_consent,
             session_version, created_at, updated_at, last_login_at
      FROM users
      WHERE id = $1 AND is_active = true
    `;
    
    const result = await db.query(query, [id]);
    return result.rows[0];
  }

  static async findByIdForAdmin(id) {
    const query = `
      SELECT id, email, username, full_name, avatar_url, role, is_verified, admin_approved, is_active, timezone, 
             two_factor_enabled, tier, created_at, updated_at
      FROM users
      WHERE id = $1
    `;
    
    const result = await db.query(query, [id]);
    return result.rows[0];
  }

  static async findByIdWithPasswordHash(id) {
    const result = await db.query(
      'SELECT id, email, password_hash FROM users WHERE id = $1 AND is_active = true',
      [id]
    );
    return result.rows[0];
  }

  static async findByEmail(email) {
    const query = `
      SELECT id, email, username, password_hash, full_name, avatar_url, role, is_verified, admin_approved, is_active, timezone,
             two_factor_enabled, two_factor_enabled_at, two_factor_secret, two_factor_backup_codes, tier, session_version, created_at, last_login_at,
             failed_login_attempts, account_locked_at
      FROM users
      WHERE email = $1
    `;
    
    const result = await db.query(query, [normalizeEmail(email)]);
    return result.rows[0];
  }

  static async findByUsername(username) {
    const query = `
      SELECT id, email, username, full_name, avatar_url, is_verified, admin_approved, is_active, timezone, tier, created_at
      FROM users
      WHERE username = $1 AND is_active = true
    `;
    
    const result = await db.query(query, [username]);
    return result.rows[0];
  }

  static async update(id, updates) {
    const fields = [];
    const values = [];
    let paramCount = 1;

    Object.entries(updates).forEach(([key, value]) => {
      if (key !== 'id' && key !== 'password') {
        fields.push(`${key} = $${paramCount}`);
        values.push(value);
        paramCount++;
      }
    });

    if (updates.password) {
      const hashedPassword = await bcrypt.hash(updates.password, 10);
      fields.push(`password_hash = $${paramCount}`);
      values.push(hashedPassword);
      paramCount++;
    }

    values.push(id);

    const query = `
      UPDATE users
      SET ${fields.join(', ')}
      WHERE id = $${paramCount}
      RETURNING id, email, username, full_name, avatar_url, is_verified, admin_approved, is_active, timezone, tier, updated_at
    `;

    const result = await db.query(query, values);
    if (updates.timezone !== undefined) {
      invalidateUserTimezoneCache(id);
      // Every day-grouped report (Dashboard, Calendar, Performance) buckets
      // trades by local exit day, so cached results are stale now.
      try {
        await require('../services/analyticsCache').invalidate(id);
      } catch (error) {
        console.warn(`Could not invalidate analytics cache after timezone change for user ${id}:`, error.message);
      }
    }
    return result.rows[0];
  }

  static async verifyPassword(user, password) {
    return bcrypt.compare(password, user.password_hash);
  }

  static async createSettings(userId) {
    const query = `
      INSERT INTO user_settings (user_id)
      VALUES ($1)
      ON CONFLICT (user_id) DO NOTHING
      RETURNING *
    `;
    
    const result = await db.query(query, [userId]);
    settingsCache.invalidate(userId);

    // If no row was returned due to conflict, fetch the existing settings
    if (result.rows.length === 0) {
      return await this.getSettings(userId);
    }

    return result.rows[0];
  }

  static async getSettings(userId) {
    return settingsCache.getOrLoad(userId, () => this.loadSettings(userId));
  }

  static async loadSettings(userId) {
    const query = `
      SELECT * FROM user_settings
      WHERE user_id = $1
    `;

    try {
      const result = await db.query(query, [userId]);
      const settings = decryptSettingsRow(result.rows[0]);

      // Provide default for statisticsCalculation if column doesn't exist yet
      if (settings && !settings.hasOwnProperty('statistics_calculation')) {
        settings.statistics_calculation = 'average';
      }

      return settings;
    } catch (error) {
      // If column doesn't exist, gracefully handle it
      if (error.message.includes('statistics_calculation')) {
        console.warn('statistics_calculation column not yet migrated, using default');
        const query = `SELECT * FROM user_settings WHERE user_id = $1`;
        const result = await db.query(query, [userId]);
        const settings = decryptSettingsRow(result.rows[0]);
        if (settings) {
          settings.statistics_calculation = 'average';
        }
        return settings;
      }
      throw error;
    }
  }

  static async updateSettings(userId, settings) {
    const fields = [];
    const values = [];
    let paramCount = 1;

    // Map camelCase to snake_case for database columns
    const columnMapping = {
      emailNotifications: 'email_notifications',
      publicProfile: 'public_profile',
      defaultTags: 'default_tags',
      importSettings: 'import_settings',
      theme: 'theme',
      tradingStrategies: 'trading_strategies',
      tradingStyles: 'trading_styles',
      riskTolerance: 'risk_tolerance',
      primaryMarkets: 'primary_markets',
      experienceLevel: 'experience_level',
      averagePositionSize: 'average_position_size',
      tradingGoals: 'trading_goals',
      preferredSectors: 'preferred_sectors',
      aboutTrading: 'about_trading',
      aiMemoryNotes: 'ai_memory_notes',
      postExitExcursionWindowMode: 'post_exit_excursion_window_mode',
      postExitExcursionWindowMinutes: 'post_exit_excursion_window_minutes',
      statisticsCalculation: 'statistics_calculation',
      analyticsPositionGrouping: 'analytics_position_grouping',
      edgeReportEnabled: 'edge_report_enabled',
      breakevenToleranceMode: 'breakeven_tolerance_mode',
      breakevenToleranceTicks: 'breakeven_tolerance_ticks',
      breakevenToleranceDollars: 'breakeven_tolerance_dollars',
      breakevenToleranceTicksByUnderlying: 'breakeven_tolerance_ticks_by_underlying',
      defaultBroker: 'default_broker',
      enableTradeGrouping: 'enable_trade_grouping',
      tradeGroupingTimeGapMinutes: 'trade_grouping_time_gap_minutes',
      autoCloseExpiredOptions: 'auto_close_expired_options',
      analyticsChartLayout: 'analytics_chart_layout',
      dashboardLayout: 'dashboard_layout',
      uiPreferences: 'ui_preferences',
      defaultStopLossPercent: 'default_stop_loss_percent',
      defaultTakeProfitPercent: 'default_take_profit_percent',
      defaultTakeProfitType: 'default_take_profit_type',
      defaultTakeProfitRMultiple: 'default_take_profit_r_multiple',
      defaultTakeProfitDollars: 'default_take_profit_dollars',
      defaultStopLossType: 'default_stop_loss_type',
      defaultStopLossDollars: 'default_stop_loss_dollars',
      timeDisplayFormat: 'time_display_format',
      displayCurrency: 'display_currency',
      tradeAllocationsEnabled: 'trade_allocations_enabled'
    };

    Object.entries(settings).forEach(([key, value]) => {
      if (key !== 'user_id' && key !== 'id') {
        const dbColumn = columnMapping[key] || key;
        // For JSONB columns, ensure proper casting and JSON serialization
        if (dbColumn === 'analytics_chart_layout' || dbColumn === 'dashboard_layout' || dbColumn === 'ui_preferences' || dbColumn === 'ai_memory_notes' || dbColumn === 'breakeven_tolerance_ticks_by_underlying' || dbColumn === 'default_stop_loss_points_by_underlying') {
          fields.push(`${dbColumn} = $${paramCount}::jsonb`);
          // PostgreSQL JSONB requires JSON string, not JavaScript object.
          // ui_preferences is NOT NULL DEFAULT '{}', so coerce null/undefined to an empty object.
          const jsonValue = dbColumn === 'ui_preferences'
            ? JSON.stringify(value ?? {})
            : dbColumn === 'ai_memory_notes'
              ? JSON.stringify(Array.isArray(value) ? value : [])
              : (value ? JSON.stringify(value) : null);
          values.push(jsonValue);
        } else {
          fields.push(`${dbColumn} = $${paramCount}`);
          // Encrypt third-party AI provider keys at rest
          values.push(
            ENCRYPTED_SETTINGS_FIELDS.includes(dbColumn)
              ? encryptSettingsField(value)
              : value
          );
        }
        paramCount++;
      }
    });

    values.push(userId);

    const query = `
      UPDATE user_settings
      SET ${fields.join(', ')}
      WHERE user_id = $${paramCount}
      RETURNING *
    `;

    try {
      const result = await db.query(query, values);
      settingsCache.invalidate(userId);

      // Log if dashboard_layout was saved
      if (settings.dashboardLayout) {
        console.log('[SETTINGS] Dashboard layout saved successfully');
      }

      // Default stop loss propagation is handled by the settings controller via
      // Trade.syncDefaultStopLossToExistingTrades (awaited, type-aware). The
      // fire-and-forget applies that used to live here defaulted the type to
      // 'percent' on partial payloads — overwriting dollar-based stops (issue
      // #345) — and raced the controller's sync and cache invalidation.

      // Trade-default propagation is awaited by the settings controller after
      // persistence so all take-profit modes use the complete saved settings.

      return decryptSettingsRow(result.rows[0]);
    } catch (error) {
      console.error('[SETTINGS] Error updating user settings:', error.message);
      // Check if error is related to missing column
      if (error.message && error.message.includes('dashboard_layout')) {
        console.error('[SETTINGS] ERROR: dashboard_layout column may not exist. Please run migration 140_add_dashboard_layout.sql');
      }
      // If statistics_calculation column doesn't exist, try update without it
      if (error.message.includes('statistics_calculation') && settings.statisticsCalculation) {
        console.warn('statistics_calculation column not yet migrated, skipping field');
        const filteredFields = fields.filter(field => !field.includes('statistics_calculation'));
        const filteredValues = values.filter((value, index) => {
          const field = fields[index];
          return field && !field.includes('statistics_calculation');
        });

        if (filteredFields.length > 0) {
          const fallbackQuery = `
            UPDATE user_settings
            SET ${filteredFields.join(', ')}
            WHERE user_id = $${filteredValues.length + 1}
            RETURNING *
          `;
          filteredValues.push(userId);
          const result = await db.query(fallbackQuery, filteredValues);
          settingsCache.invalidate(userId);

          // Stop loss propagation handled by the settings controller sync
          // (see comment on the primary path above).

          return decryptSettingsRow(result.rows[0]);
        }
      }
      throw error;
    }
  }

  static async findByVerificationToken(token) {
    const query = `
      SELECT id, email, username, verification_token, verification_expires, is_verified
      FROM users
      WHERE verification_token = $1 AND is_active = true
    `;

    const result = await db.query(query, [hashLookupToken(token)]);
    return result.rows[0];
  }

  static async verifyUser(userId) {
    const query = `
      UPDATE users
      SET is_verified = true, verification_token = NULL, verification_expires = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING id, email, username, is_verified
    `;
    
    const result = await db.query(query, [userId]);
    return result.rows[0];
  }

  static async updateVerificationToken(userId, token, expires) {
    const query = `
      UPDATE users
      SET verification_token = $1, verification_expires = $2, updated_at = CURRENT_TIMESTAMP
      WHERE id = $3
      RETURNING id, email
    `;

    const result = await db.query(query, [hashLookupToken(token), expires, userId]);
    return result.rows[0];
  }


  static async updateResetToken(userId, resetToken, resetExpires) {
    const query = `
      UPDATE users
      SET reset_token = $1, reset_expires = $2
      WHERE id = $3
      RETURNING *
    `;

    const result = await db.query(query, [hashLookupToken(resetToken), resetExpires, userId]);
    return result.rows[0];
  }

  static async findByResetToken(token) {
    const query = `
      SELECT * FROM users
      WHERE reset_token = $1 AND reset_expires > NOW()
    `;

    const result = await db.query(query, [hashLookupToken(token)]);
    return result.rows[0];
  }

  static async updatePassword(userId, hashedPassword, client = db) {
    // Resetting the password proves email ownership, so it also clears any
    // active lockout and the failed-attempt counter.
    const query = `
      UPDATE users
      SET password_hash = $1, reset_token = NULL, reset_expires = NULL,
          failed_login_attempts = 0, account_locked_at = NULL,
          unlock_token = NULL, unlock_expires = NULL,
          session_version = session_version + 1
      WHERE id = $2
      RETURNING *
    `;

    const result = await client.query(query, [hashedPassword, userId]);
    return result.rows[0];
  }

  static async revokeSessions(userId) {
    const result = await db.query(`
      UPDATE users
      SET session_version = session_version + 1, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING session_version
    `, [userId]);
    return result.rows[0];
  }

  // --- Account lockout (failed login throttling) -----------------------------

  static async incrementFailedLoginAttempts(userId) {
    const query = `
      UPDATE users
      SET failed_login_attempts = failed_login_attempts + 1
      WHERE id = $1
      RETURNING failed_login_attempts
    `;
    const result = await db.query(query, [userId]);
    return result.rows[0]?.failed_login_attempts ?? 0;
  }

  static async resetFailedLoginAttempts(userId) {
    const query = `
      UPDATE users
      SET failed_login_attempts = 0, account_locked_at = NULL,
          unlock_token = NULL, unlock_expires = NULL
      WHERE id = $1
    `;
    await db.query(query, [userId]);
  }

  static async lockAccount(userId, unlockToken, unlockExpires) {
    const query = `
      UPDATE users
      SET account_locked_at = NOW(), unlock_token = $1, unlock_expires = $2
      WHERE id = $3
      RETURNING *
    `;
    const result = await db.query(query, [hashLookupToken(unlockToken), unlockExpires, userId]);
    return result.rows[0];
  }

  static async findByUnlockToken(token) {
    const query = `
      SELECT id, email, username FROM users
      WHERE unlock_token = $1 AND unlock_expires > NOW()
    `;
    const result = await db.query(query, [hashLookupToken(token)]);
    return result.rows[0];
  }

  static async unlockAccount(userId) {
    const query = `
      UPDATE users
      SET failed_login_attempts = 0, account_locked_at = NULL,
          unlock_token = NULL, unlock_expires = NULL
      WHERE id = $1
      RETURNING id, email, username
    `;
    const result = await db.query(query, [userId]);
    return result.rows[0];
  }

  static async updateLastLogin(userId) {
    const query = `
      UPDATE users
      SET last_login_at = NOW()
      WHERE id = $1
      RETURNING last_login_at
    `;

    const result = await db.query(query, [userId]);
    return result.rows[0];
  }

  static async markOnboardingCompleted(userId) {
    const query = `
      UPDATE user_settings
      SET onboarding_completed_at = NOW(), onboarding_step = 6
      WHERE user_id = $1
      RETURNING onboarding_completed_at, onboarding_step
    `;
    const result = await db.query(query, [userId]);
    settingsCache.invalidate(userId);
    return result.rows[0];
  }

  static async setOnboardingStep(userId, step) {
    const updates = ['onboarding_step = $2'];
    if (step >= 6) {
      updates.push('onboarding_completed_at = NOW()');
    }
    const query = `
      UPDATE user_settings
      SET ${updates.join(', ')}
      WHERE user_id = $1
      RETURNING onboarding_step
    `;
    const result = await db.query(query, [userId, step]);
    settingsCache.invalidate(userId);
    return result.rows[0];
  }

  static async setProOnboardingStep(userId, step) {
    const query = `
      UPDATE user_settings
      SET pro_onboarding_step = $2
      WHERE user_id = $1
      RETURNING pro_onboarding_step
    `;
    const result = await db.query(query, [userId, step]);
    settingsCache.invalidate(userId);
    return result.rows[0];
  }

  /**
   * Completed / dismissed new-feature tours for a user, keyed by tour id.
   * @returns {Promise<Object<string, {status: string, updated_at: string}>>}
   */
  static async getFeatureTours(userId) {
    const result = await db.query(
      `SELECT tour_id, status, updated_at
       FROM user_feature_tours
       WHERE user_id = $1`,
      [userId]
    );
    const tours = {};
    for (const row of result.rows) {
      tours[row.tour_id] = { status: row.status, updated_at: row.updated_at };
    }
    return tours;
  }

  static async setFeatureTourStatus(userId, tourId, status, lastStep = null) {
    const result = await db.query(
      `INSERT INTO user_feature_tours (user_id, tour_id, status, last_step)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, tour_id) DO UPDATE
         SET status = EXCLUDED.status,
             last_step = EXCLUDED.last_step,
             updated_at = NOW()
       RETURNING tour_id, status, updated_at`,
      [userId, tourId, status, lastStep]
    );
    return result.rows[0];
  }

  static async resetFeatureTour(userId, tourId) {
    await db.query(
      'DELETE FROM user_feature_tours WHERE user_id = $1 AND tour_id = $2',
      [userId, tourId]
    );
  }

  static async getUserCount() {
    const query = `SELECT COUNT(*) as count FROM users WHERE is_active = true`;
    const result = await db.query(query);
    return parseInt(result.rows[0].count);
  }

  // True once any account exists, active or not. REGISTRATION_MODE=disabled
  // still lets the very first account (the admin) register on a fresh
  // instance; deactivated accounts count so the bypass never reopens later.
  static async hasAnyUsers() {
    const result = await db.query('SELECT EXISTS (SELECT 1 FROM users) AS has_users');
    return result.rows[0]?.has_users === true;
  }

  // Admin user management methods
  static async getAllUsers(limit = 25, offset = 0, filters = {}) {
    try {
      const {
        search = '',
        role = 'all',
        status = 'all',
        marketing = 'all',
        tier = 'all',
        joinedFrom = '',
        joinedTo = ''
      } = filters;

      const conditions = [];
      const params = [];
      const activeTrialExists = `
        EXISTS (
          SELECT 1
          FROM tier_overrides tov_filter
          WHERE tov_filter.user_id = u.id
            AND tov_filter.tier = 'pro'
            AND tov_filter.reason ILIKE '%trial%'
            AND (tov_filter.expires_at IS NULL OR tov_filter.expires_at > NOW())
        )
      `;

      if (search && search.trim() !== '') {
        params.push(`%${search.trim()}%`);
        conditions.push(`(u.email ILIKE $${params.length} OR u.username ILIKE $${params.length} OR u.full_name ILIKE $${params.length})`);
      }

      if (['user', 'admin', 'owner'].includes(role)) {
        params.push(role);
        conditions.push(`u.role = $${params.length}`);
      }

      if (status === 'active') {
        conditions.push('u.is_active = true');
      } else if (status === 'inactive') {
        conditions.push('u.is_active = false');
      } else if (status === 'pending_approval') {
        conditions.push('u.admin_approved = false');
      } else if (status === 'unverified') {
        conditions.push('u.is_verified = false');
      }

      if (marketing === 'subscribed') {
        conditions.push('u.marketing_consent = true');
      } else if (marketing === 'unsubscribed') {
        conditions.push('u.marketing_consent = false');
      }

      if (tier === 'trial') {
        conditions.push(activeTrialExists);
      } else if (tier === 'pro') {
        conditions.push(`(u.role IN ('admin', 'owner') OR (u.tier = 'pro' AND NOT ${activeTrialExists}))`);
      } else if (tier === 'free') {
        conditions.push(`(u.role NOT IN ('admin', 'owner') AND COALESCE(u.tier, 'free') = 'free' AND NOT ${activeTrialExists})`);
      }

      if (joinedFrom) {
        params.push(joinedFrom);
        conditions.push(`u.created_at >= $${params.length}::date`);
      }

      if (joinedTo) {
        params.push(joinedTo);
        conditions.push(`u.created_at < ($${params.length}::date + INTERVAL '1 day')`);
      }

      const whereClause = conditions.length > 0
        ? `WHERE ${conditions.join(' AND ')}`
        : '';

      const userQuery = `
        SELECT
          u.id, u.email, u.username, u.full_name, u.avatar_url, u.role,
          u.is_verified, u.admin_approved, u.is_active, u.timezone, u.tier,
          u.marketing_consent, u.created_at, u.updated_at, u.last_login_at,
          CASE
            WHEN trial_override.id IS NOT NULL
            THEN true
            ELSE false
          END as is_trial,
          COALESCE(trade_stats.trade_count, 0)::integer as trade_count,
          COALESCE(import_stats.import_count, 0)::integer as import_count,
          COALESCE(import_stats.trades_imported_count, 0)::integer as trades_imported_count,
          import_stats.last_import_at,
          CASE
            WHEN u.last_login_at IS NULL
              AND import_stats.last_import_at IS NULL
              AND trade_stats.last_trade_at IS NULL
            THEN NULL
            ELSE GREATEST(
              COALESCE(u.last_login_at, TO_TIMESTAMP(0)),
              COALESCE(import_stats.last_import_at, TO_TIMESTAMP(0)),
              COALESCE(trade_stats.last_trade_at, TO_TIMESTAMP(0))
            )
          END as last_active_at
        FROM users u
        LEFT JOIN LATERAL (
          SELECT tov.id
          FROM tier_overrides tov
          WHERE tov.user_id = u.id
            AND tov.tier = 'pro'
            AND tov.reason ILIKE '%trial%'
            AND (tov.expires_at IS NULL OR tov.expires_at > NOW())
          ORDER BY tov.created_at DESC NULLS LAST
          LIMIT 1
        ) trial_override ON true
        LEFT JOIN LATERAL (
          SELECT
            COUNT(*) as trade_count,
            MAX(COALESCE(t.updated_at, t.created_at, t.trade_date::timestamp)) as last_trade_at
          FROM trades t
          WHERE t.user_id = u.id
        ) trade_stats ON true
        LEFT JOIN LATERAL (
          SELECT
            COUNT(*) as import_count,
            COALESCE(SUM(il.trades_imported), 0) as trades_imported_count,
            MAX(COALESCE(il.completed_at, il.created_at)) as last_import_at
          FROM import_logs il
          WHERE il.user_id = u.id
            AND il.status = 'completed'
        ) import_stats ON true
        ${whereClause}
        ORDER BY last_active_at DESC, u.created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
      `;
      params.push(limit, offset);

      const userResult = await db.query(userQuery, params);

      const countParams = params.slice(0, -2);
      const filteredCountQuery = `SELECT COUNT(*) as total FROM users u ${whereClause}`;
      const filteredCountResult = await db.query(filteredCountQuery, countParams);
      const total = parseInt(filteredCountResult.rows[0].total);
      
      return {
        users: userResult.rows,
        total: total
      };
    } catch (error) {
      console.error('Error in getAllUsers:', error);
      throw error;
    }
  }

  static async getUserStatistics() {
    const query = `
      SELECT 
        COUNT(*) as total_users,
        COUNT(CASE WHEN is_verified = true THEN 1 END) as verified_users,
        COUNT(CASE WHEN admin_approved = true THEN 1 END) as approved_users,
        COUNT(CASE WHEN is_active = true THEN 1 END) as active_users,
        COUNT(CASE WHEN role = 'admin' THEN 1 END) as admin_users,
        COUNT(CASE WHEN tier = 'pro' THEN 1 END) as pro_users,
        COUNT(CASE WHEN tier = 'free' THEN 1 END) as free_users,
        COUNT(CASE WHEN created_at >= CURRENT_DATE - INTERVAL '7 days' THEN 1 END) as new_users_this_week,
        COUNT(CASE WHEN created_at >= CURRENT_DATE - INTERVAL '30 days' THEN 1 END) as new_users_this_month
      FROM users
    `;
    
    const result = await db.query(query);
    return result.rows[0];
  }

  static async updateRole(userId, role) {
    // Determine tier based on role
    let tier = 'free';
    if (role === 'admin' || role === 'owner') {
      tier = 'pro';
    }
    
    const query = `
      UPDATE users
      SET role = $1, tier = $2, updated_at = CURRENT_TIMESTAMP
      WHERE id = $3
      RETURNING id, email, username, full_name, avatar_url, role, is_verified, is_active, timezone, tier, created_at, updated_at
    `;
    
    const result = await db.query(query, [role, tier, userId]);
    return result.rows[0];
  }

  static async updateStatus(userId, isActive) {
    const query = `
      UPDATE users
      SET is_active = $1, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
      RETURNING id, email, username, full_name, avatar_url, role, is_verified, is_active, timezone, tier, created_at, updated_at
    `;
    
    const result = await db.query(query, [isActive, userId]);
    return result.rows[0];
  }

  static async getAdminCount() {
    const query = `SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND is_active = true`;
    const result = await db.query(query);
    return parseInt(result.rows[0].count);
  }

  static async getActiveAdminCount() {
    const query = `SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND is_active = true`;
    const result = await db.query(query);
    return parseInt(result.rows[0].count);
  }

  static async getOwnerCount() {
    const query = `SELECT COUNT(*) as count FROM users WHERE role = 'owner'`;
    const result = await db.query(query);
    return parseInt(result.rows[0].count);
  }

  static async getOwner() {
    const query = `SELECT id, email, username, full_name, avatar_url, role, is_verified, is_active, timezone, tier, created_at, updated_at FROM users WHERE role = 'owner' LIMIT 1`;
    const result = await db.query(query);
    return result.rows[0];
  }

  static async deleteUser(userId, options = {}) {
    // PostgreSQL aborts a deadlocked transaction in full. Retry only the DB
    // work, so billing cancellation in the controller is not repeated.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.deleteUserTransaction(userId, options);
      } catch (error) {
        if (error.code !== '40P01' || attempt >= 2) {
          throw error;
        }
        // The transaction helper has rolled back and released its connection.
        await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
  }

  static async deleteUserTransaction(userId, options) {
    const { deletionType = 'admin', deletedByAdminId = null } = options;

    // Start a transaction to ensure all deletions succeed or fail together
    const client = await db.pool.connect();

    try {
      await client.query('BEGIN');

      // Lock the user row first before any cascading child deletes so
      // concurrent operations (such as leaderboard refreshes) acquire parent
      // locks in the same order and avoid deadlocks.
      await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);

      // Capture user info before deletion for analytics tracking
      const userInfoQuery = `
        SELECT id, username, email, tier, created_at,
          (SELECT COUNT(*) FROM trades WHERE user_id = $1) as trade_count
        FROM users WHERE id = $1
      `;
      const userInfoResult = await client.query(userInfoQuery, [userId]);
      const userInfo = userInfoResult.rows[0];

      // Log the deletion for analytics (before deleting the user)
      if (userInfo) {
        await client.query(`
          INSERT INTO account_deletions (
            deleted_user_id, deleted_username, deleted_email, deletion_type,
            deleted_by_admin_id, user_created_at, user_tier, trade_count
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [
          userId,
          userInfo.username,
          userInfo.email,
          deletionType,
          deletedByAdminId,
          userInfo.created_at,
          userInfo.tier,
          parseInt(userInfo.trade_count) || 0
        ]);
      }

      // Delete related data that doesn't have CASCADE constraints
      // Delete CUSIP mappings for this user
      await client.query('DELETE FROM cusip_mappings WHERE user_id = $1', [userId]);

      // Delete user settings
      await client.query('DELETE FROM user_settings WHERE user_id = $1', [userId]);

      // Delete API keys
      await client.query('DELETE FROM api_keys WHERE user_id = $1', [userId]);

      // Delete user-owned jobs before trades. Once trades are gone, the
      // tradeId subquery cannot identify legacy jobs whose user_id is null.
      await client.query(`
        DELETE FROM job_queue
        WHERE user_id = $1
        OR data->>'userId' = $1::text
        OR data->>'tradeId' IN (SELECT id::text FROM trades WHERE user_id = $1)
        OR (
          type = ANY($2::text[])
          AND LOWER(data->>'email') = LOWER($3)
        )
      `, [
        userId,
        ['verification_email', 'password_reset_email', 'account_lockout_email'],
        userInfo?.email || ''
      ]);

      // Delete trades after their queued work has been canceled.
      await client.query('DELETE FROM trades WHERE user_id = $1', [userId]);

      // Finally, delete the user
      // Other tables with ON DELETE CASCADE will be handled automatically
      const query = `DELETE FROM users WHERE id = $1`;
      const result = await client.query(query, [userId]);

      await client.query('COMMIT');
      settingsCache.invalidate(userId);

      return result.rowCount > 0;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  static async approveUser(userId) {
    const query = `
      UPDATE users
      SET admin_approved = true, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING id, email, username, full_name, avatar_url, role, is_verified, admin_approved, is_active, timezone, tier, created_at, updated_at
    `;
    
    const result = await db.query(query, [userId]);
    return result.rows[0];
  }

  static async getPendingUsers() {
    const query = `
      SELECT id, email, username, full_name, avatar_url, role, is_verified, admin_approved, is_active, timezone, tier, created_at, updated_at
      FROM users
      WHERE admin_approved = false AND is_active = true
      ORDER BY created_at ASC
    `;
    
    const result = await db.query(query);
    return result.rows;
  }

  static async updateBackupCodes(userId, backupCodes) {
    const query = `
      UPDATE users
      SET two_factor_backup_codes = $1, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
      RETURNING id
    `;
    
    const result = await db.query(query, [backupCodes, userId]);
    return result.rows[0];
  }

  // Tier management methods
  static async updateTier(userId, tier) {
    const query = `
      UPDATE users
      SET tier = $1, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
      RETURNING id, email, username, full_name, avatar_url, role, is_verified, admin_approved, is_active, timezone, tier, created_at, updated_at
    `;
    
    const result = await db.query(query, [tier, userId]);
    tierCache.invalidate(userId);
    return result.rows[0];
  }

  static async getUserTier(userId) {
    const query = `
      SELECT u.tier, to_.tier as override_tier, to_.expires_at as override_expires
      FROM users u
      LEFT JOIN tier_overrides to_ ON u.id = to_.user_id
      WHERE u.id = $1
    `;
    
    const result = await db.query(query, [userId]);
    if (!result.rows[0]) return null;
    
    const { tier, override_tier, override_expires } = result.rows[0];
    
    // Check if override is active and not expired
    if (override_tier && (!override_expires || new Date(override_expires) > new Date())) {
      return override_tier;
    }
    
    return tier;
  }

  static async getSubscription(userId) {
    const query = `
      SELECT * FROM subscriptions
      WHERE user_id = $1
      ORDER BY 
        CASE WHEN status = 'active' THEN 1 
             WHEN status = 'trialing' THEN 2 
             ELSE 3 END,
        created_at DESC
      LIMIT 1
    `;
    
    const result = await db.query(query, [userId]);
    return result.rows[0];
  }

  static async createOrUpdateSubscription(subscriptionData) {
    const {
      userId,
      stripeCustomerId,
      stripeSubscriptionId,
      stripePriceId,
      status,
      currentPeriodStart,
      currentPeriodEnd,
      cancelAtPeriodEnd
    } = subscriptionData;

    const query = `
      INSERT INTO subscriptions (
        user_id, stripe_customer_id, stripe_subscription_id, stripe_price_id,
        status, current_period_start, current_period_end, cancel_at_period_end
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (user_id)
      DO UPDATE SET
        stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, subscriptions.stripe_customer_id),
        stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, subscriptions.stripe_subscription_id),
        stripe_price_id = COALESCE(EXCLUDED.stripe_price_id, subscriptions.stripe_price_id),
        status = COALESCE(EXCLUDED.status, subscriptions.status),
        current_period_start = COALESCE(EXCLUDED.current_period_start, subscriptions.current_period_start),
        current_period_end = COALESCE(EXCLUDED.current_period_end, subscriptions.current_period_end),
        cancel_at_period_end = COALESCE(EXCLUDED.cancel_at_period_end, subscriptions.cancel_at_period_end),
        updated_at = CURRENT_TIMESTAMP
      RETURNING *
    `;
    
    const values = [
      userId,
      stripeCustomerId,
      stripeSubscriptionId,
      stripePriceId,
      status,
      currentPeriodStart,
      currentPeriodEnd,
      cancelAtPeriodEnd
    ];
    
    const result = await db.query(query, values);
    tierCache.invalidate(userId);
    return result.rows[0];
  }

  static async setTierOverride(userId, tier, reason, expiresAt, createdBy) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      
      // Insert/update the override record
      const overrideQuery = `
        INSERT INTO tier_overrides (user_id, tier, reason, expires_at, created_by)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (user_id) 
        DO UPDATE SET
          tier = EXCLUDED.tier,
          reason = EXCLUDED.reason,
          expires_at = EXCLUDED.expires_at,
          created_by = EXCLUDED.created_by,
          updated_at = CURRENT_TIMESTAMP
        RETURNING *
      `;
      
      // Also update the users table so simple queries return correct tier
      const userUpdateQuery = `
        UPDATE users SET tier = $1, updated_at = CURRENT_TIMESTAMP 
        WHERE id = $2
      `;
      
      const result = await client.query(overrideQuery, [userId, tier, reason, expiresAt, createdBy]);
      await client.query(userUpdateQuery, [tier, userId]);

      await client.query('COMMIT');
      tierCache.invalidate(userId);
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  static async removeTierOverride(userId) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      
      // Remove the override record
      const deleteQuery = `
        DELETE FROM tier_overrides
        WHERE user_id = $1
        RETURNING *
      `;
      
      // Reset user tier to base tier (free unless admin)
      const resetTierQuery = `
        UPDATE users 
        SET tier = CASE 
          WHEN role IN ('admin', 'owner') THEN 'pro'
          ELSE 'free'
        END,
        updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
      `;
      
      const result = await client.query(deleteQuery, [userId]);
      await client.query(resetTierQuery, [userId]);

      await client.query('COMMIT');
      tierCache.invalidate(userId);
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  static async getTierOverride(userId) {
    const query = `
      SELECT to_.*, u.username as created_by_username
      FROM tier_overrides to_
      LEFT JOIN users u ON to_.created_by = u.id
      WHERE to_.user_id = $1
    `;
    
    const result = await db.query(query, [userId]);
    return result.rows[0];
  }

  static async createTierOverride(userId, tier, reason, expiresAt, createdBy = null) {
    const query = `
      INSERT INTO tier_overrides (user_id, tier, reason, expires_at, created_by)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (user_id)
      DO UPDATE SET
        tier = EXCLUDED.tier,
        reason = EXCLUDED.reason,
        expires_at = EXCLUDED.expires_at,
        created_by = EXCLUDED.created_by,
        updated_at = CURRENT_TIMESTAMP
      RETURNING *
    `;

    const result = await db.query(query, [userId, tier, reason, expiresAt, createdBy]);
    tierCache.invalidate(userId);
    return result.rows[0];
  }

  /**
   * Get a user's marketing consent status by ID
   * @param {number} userId - The user's ID
   * @returns {boolean|null} marketing_consent value, or null if user not found
   */
  static async getMarketingConsentById(userId) {
    const query = `
      SELECT marketing_consent
      FROM users
      WHERE id = $1
    `;

    const result = await db.query(query, [userId]);
    if (result.rows.length === 0) {
      return null;
    }
    return result.rows[0].marketing_consent;
  }

  /**
   * Update a user's marketing consent status
   * @param {number} userId - The user's ID
   * @param {boolean} consent - The new consent value
   * @returns {boolean} true if updated, false if user not found
   */
  static async updateMarketingConsent(userId, consent) {
    const query = `
      UPDATE users
      SET marketing_consent = $1, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
      RETURNING id
    `;

    const result = await db.query(query, [consent, userId]);
    return result.rows.length > 0;
  }
}

module.exports = User;
