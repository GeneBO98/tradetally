/**
 * BrokerConnection Model
 * Manages broker API connections for automated trade syncing
 */

const db = require('../config/database');
const encryptionService = require('../services/brokerSync/encryptionService');
const { isCredentialBroker } = require('../services/brokerSync/credentialBrokers');
const { toSnakeCase } = require('../utils/caseConvert');
const { localToUTC } = require('../utils/timezone');

function getZonedDateTimeParts(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);

  const value = (type) => Number(parts.find(part => part.type === type)?.value);
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour') === 24 ? 0 : value('hour'),
    minute: value('minute'),
    second: value('second')
  };
}

function addCalendarDays({ year, month, day }, days) {
  const result = new Date(Date.UTC(year, month - 1, day + days));
  return {
    year: result.getUTCFullYear(),
    month: result.getUTCMonth() + 1,
    day: result.getUTCDate()
  };
}

function formatNaiveDateTime(date, hour, minute, second) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.year}-${pad(date.month)}-${pad(date.day)}T${pad(hour)}:${pad(minute)}:${pad(second)}`;
}

// pg-types parses PostgreSQL DATE columns via `new Date(y, m, d)` (server-local
// midnight). Letting JSON serialize that Date via toISOString() shifts the
// calendar day backward whenever the server TZ is east of UTC. Normalize to a
// plain YYYY-MM-DD string using local getters so the wire format matches what
// was stored regardless of server timezone.
function toDateOnlyString(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const yyyy = value.getFullYear();
    const mm = String(value.getMonth() + 1).padStart(2, '0');
    const dd = String(value.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }
  return String(value).slice(0, 10);
}

class BrokerConnection {
  /**
   * Create a new broker connection
   */
  static async create(userId, connectionData) {
    const {
      brokerType,
      ibkrFlexToken,
      ibkrFlexQueryId,
      schwabAccessToken,
      schwabRefreshToken,
      schwabTokenExpiresAt,
      schwabRefreshTokenExpiresAt,
      schwabAccountId,
      trading212ApiKey,
      trading212ApiSecret,
      apiCredentials,
      oauthAccessToken,
      oauthRefreshToken,
      oauthTokenExpiresAt,
      oauthRefreshTokenExpiresAt,
      oauthScopes,
      externalAccountId,
      externalUserId,
      brokerEnvironment,
      brokerMetadata,
      accountLabel = null,
      autoSyncEnabled = false,
      syncFrequency = 'daily',
      syncTime = '06:00:00',
      syncStartDate = null
    } = connectionData;

    // Encrypt sensitive credentials
    const encryptedIbkrToken = ibkrFlexToken ? encryptionService.encrypt(ibkrFlexToken) : null;
    const encryptedSchwabAccess = schwabAccessToken ? encryptionService.encrypt(schwabAccessToken) : null;
    const encryptedSchwabRefresh = schwabRefreshToken ? encryptionService.encrypt(schwabRefreshToken) : null;
    const encryptedTrading212ApiKey = trading212ApiKey ? encryptionService.encrypt(trading212ApiKey) : null;
    const encryptedTrading212ApiSecret = trading212ApiSecret ? encryptionService.encrypt(trading212ApiSecret) : null;
    const encryptedOAuthAccess = oauthAccessToken ? encryptionService.encrypt(oauthAccessToken) : null;
    const encryptedOAuthRefresh = oauthRefreshToken ? encryptionService.encrypt(oauthRefreshToken) : null;

    let query;
    let params;

    if (apiCredentials && isCredentialBroker(brokerType)) {
      // Key-based brokers (migration 923): one encrypted JSON bundle per
      // provider/environment/account. Reconnecting the same account refreshes
      // the stored credentials instead of creating a second connection.
      query = `
        INSERT INTO broker_connections (
          user_id, broker_type, connection_status, api_credentials,
          external_account_id, broker_environment, broker_metadata, account_label,
          auto_sync_enabled, sync_frequency, sync_time, sync_start_date
        )
        VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (user_id, broker_type, (COALESCE(broker_environment, 'live')), (COALESCE(external_account_id, '')))
          WHERE api_credentials IS NOT NULL
        DO UPDATE SET
          api_credentials = EXCLUDED.api_credentials,
          broker_metadata = EXCLUDED.broker_metadata,
          account_label = EXCLUDED.account_label,
          auto_sync_enabled = EXCLUDED.auto_sync_enabled,
          sync_frequency = EXCLUDED.sync_frequency,
          sync_time = EXCLUDED.sync_time,
          sync_start_date = EXCLUDED.sync_start_date,
          connection_status = 'pending',
          consecutive_failures = 0,
          updated_at = CURRENT_TIMESTAMP
        RETURNING *
      `;
      params = [
        userId, brokerType, encryptionService.encrypt(JSON.stringify(apiCredentials)),
        externalAccountId || null, brokerEnvironment || 'live',
        JSON.stringify(brokerMetadata || {}), accountLabel, autoSyncEnabled,
        syncFrequency, syncTime, syncStartDate
      ];
    } else if (brokerType === 'ibkr') {
      // IBKR: allow multiple connections (different query IDs)
      // Unique constraint on (user_id, ibkr_flex_query_id) prevents duplicates
      query = `
        INSERT INTO broker_connections (
          user_id, broker_type, connection_status,
          ibkr_flex_token, ibkr_flex_query_id, account_label,
          auto_sync_enabled, sync_frequency, sync_time, sync_start_date, ibkr_trade_confirmation_query_id, ibkr_confirmation_interval_minutes
        )
        VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $12)
        ON CONFLICT (user_id, ibkr_flex_query_id) WHERE broker_type = 'ibkr' AND ibkr_flex_query_id IS NOT NULL DO UPDATE SET
          ibkr_flex_token = EXCLUDED.ibkr_flex_token,
          ibkr_trade_confirmation_query_id = CASE WHEN $11 THEN EXCLUDED.ibkr_trade_confirmation_query_id ELSE broker_connections.ibkr_trade_confirmation_query_id END,
          ibkr_confirmation_interval_minutes = CASE WHEN $13 THEN EXCLUDED.ibkr_confirmation_interval_minutes ELSE broker_connections.ibkr_confirmation_interval_minutes END,
          account_label = EXCLUDED.account_label,
          auto_sync_enabled = EXCLUDED.auto_sync_enabled,
          sync_frequency = EXCLUDED.sync_frequency,
          sync_time = EXCLUDED.sync_time,
          sync_start_date = EXCLUDED.sync_start_date,
          connection_status = 'pending',
          consecutive_failures = 0,
          updated_at = CURRENT_TIMESTAMP
        RETURNING *
      `;
      params = [
        userId, brokerType, encryptedIbkrToken, ibkrFlexQueryId,
        accountLabel, autoSyncEnabled, syncFrequency, syncTime, syncStartDate,
        connectionData.ibkr_trade_confirmation_query_id || null,
        Object.prototype.hasOwnProperty.call(connectionData, 'ibkr_trade_confirmation_query_id'),
        connectionData.ibkr_confirmation_interval_minutes ?? 15,
        Object.prototype.hasOwnProperty.call(connectionData, 'ibkr_confirmation_interval_minutes')
      ];
    } else if (brokerType === 'schwab') {
      // Schwab: keep single connection per user (upsert via partial unique index)
      query = `
        INSERT INTO broker_connections (
          user_id, broker_type, connection_status,
          schwab_access_token, schwab_refresh_token, schwab_token_expires_at,
          schwab_refresh_token_expires_at, schwab_account_id,
          broker_metadata, account_label, auto_sync_enabled, sync_frequency, sync_time, sync_start_date
        )
        VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        ON CONFLICT (user_id) WHERE broker_type = 'schwab' DO UPDATE SET
          schwab_access_token = EXCLUDED.schwab_access_token,
          schwab_refresh_token = EXCLUDED.schwab_refresh_token,
          schwab_token_expires_at = EXCLUDED.schwab_token_expires_at,
          schwab_refresh_token_expires_at = EXCLUDED.schwab_refresh_token_expires_at,
          schwab_reauth_reminder_sent_at = NULL,
          schwab_account_id = EXCLUDED.schwab_account_id,
          broker_metadata = COALESCE(broker_connections.broker_metadata, '{}'::jsonb) || EXCLUDED.broker_metadata,
          connection_status = 'pending',
          consecutive_failures = 0,
          updated_at = CURRENT_TIMESTAMP
        RETURNING *
      `;
      params = [
        userId, brokerType, encryptedSchwabAccess, encryptedSchwabRefresh,
        schwabTokenExpiresAt, schwabRefreshTokenExpiresAt, schwabAccountId,
        JSON.stringify(brokerMetadata || {}), accountLabel,
        autoSyncEnabled, syncFrequency, syncTime, syncStartDate
      ];
    } else if (brokerType === 'oanda') {
      query = `
        INSERT INTO broker_connections (user_id, broker_type, connection_status,
          oanda_api_token, external_account_id, broker_environment, broker_metadata,
          account_label, auto_sync_enabled, sync_frequency, sync_time, sync_start_date)
        VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (user_id, broker_environment, external_account_id) WHERE broker_type = 'oanda'
        DO UPDATE SET oanda_api_token = EXCLUDED.oanda_api_token,
          broker_metadata = EXCLUDED.broker_metadata, account_label = EXCLUDED.account_label,
          auto_sync_enabled = EXCLUDED.auto_sync_enabled, sync_frequency = EXCLUDED.sync_frequency,
          sync_time = EXCLUDED.sync_time, sync_start_date = EXCLUDED.sync_start_date,
          connection_status = 'pending', consecutive_failures = 0, updated_at = CURRENT_TIMESTAMP
        RETURNING *`;
      params = [userId, brokerType, encryptionService.encrypt(connectionData.oanda_api_token),
        externalAccountId, brokerEnvironment || 'practice', JSON.stringify(brokerMetadata || {}),
        accountLabel, autoSyncEnabled, syncFrequency, syncTime, syncStartDate];
    } else if (brokerType === 'trading212') {
      query = `
        INSERT INTO broker_connections (
          user_id, broker_type, connection_status,
          trading212_api_key, trading212_api_secret, external_account_id,
          broker_environment, broker_metadata, account_label,
          auto_sync_enabled, sync_frequency, sync_time, sync_start_date
        )
        VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (user_id, (COALESCE(broker_environment, 'live'))) WHERE broker_type = 'trading212' DO UPDATE SET
          trading212_api_key = EXCLUDED.trading212_api_key,
          trading212_api_secret = EXCLUDED.trading212_api_secret,
          external_account_id = EXCLUDED.external_account_id,
          broker_metadata = EXCLUDED.broker_metadata,
          account_label = EXCLUDED.account_label,
          auto_sync_enabled = EXCLUDED.auto_sync_enabled,
          sync_frequency = EXCLUDED.sync_frequency,
          sync_time = EXCLUDED.sync_time,
          sync_start_date = EXCLUDED.sync_start_date,
          connection_status = 'pending',
          consecutive_failures = 0,
          updated_at = CURRENT_TIMESTAMP
        RETURNING *
      `;
      params = [
        userId, brokerType, encryptedTrading212ApiKey, encryptedTrading212ApiSecret,
        externalAccountId || null, brokerEnvironment || 'live',
        JSON.stringify(brokerMetadata || {}), accountLabel, autoSyncEnabled,
        syncFrequency, syncTime, syncStartDate
      ];
    } else {
      query = `
        INSERT INTO broker_connections (
          user_id, broker_type, connection_status,
          oauth_access_token, oauth_refresh_token, oauth_token_expires_at,
          oauth_refresh_token_expires_at, oauth_scopes, external_account_id,
          external_user_id, broker_environment, broker_metadata, account_label,
          auto_sync_enabled, sync_frequency, sync_time
        )
        VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        ON CONFLICT (user_id) WHERE broker_type = 'tradestation' DO UPDATE SET
          oauth_access_token = EXCLUDED.oauth_access_token,
          oauth_refresh_token = EXCLUDED.oauth_refresh_token,
          oauth_token_expires_at = EXCLUDED.oauth_token_expires_at,
          oauth_refresh_token_expires_at = EXCLUDED.oauth_refresh_token_expires_at,
          oauth_scopes = EXCLUDED.oauth_scopes,
          external_account_id = EXCLUDED.external_account_id,
          external_user_id = EXCLUDED.external_user_id,
          broker_environment = EXCLUDED.broker_environment,
          broker_metadata = EXCLUDED.broker_metadata,
          account_label = EXCLUDED.account_label,
          auto_sync_enabled = EXCLUDED.auto_sync_enabled,
          sync_frequency = EXCLUDED.sync_frequency,
          sync_time = EXCLUDED.sync_time,
          connection_status = 'pending',
          consecutive_failures = 0,
          updated_at = CURRENT_TIMESTAMP
        RETURNING *
      `;

      if (brokerType === 'tradovate') {
        // One connection per Tradovate login; reconnecting refreshes tokens.
        query = `
          INSERT INTO broker_connections (
            user_id, broker_type, connection_status,
            oauth_access_token, oauth_refresh_token, oauth_token_expires_at,
            oauth_refresh_token_expires_at, oauth_scopes, external_account_id,
            external_user_id, broker_environment, broker_metadata, account_label,
            auto_sync_enabled, sync_frequency, sync_time
          )
          VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
          ON CONFLICT (user_id, (COALESCE(external_user_id, ''))) WHERE broker_type = 'tradovate' DO UPDATE SET
            oauth_access_token = EXCLUDED.oauth_access_token,
            oauth_refresh_token = EXCLUDED.oauth_refresh_token,
            oauth_token_expires_at = EXCLUDED.oauth_token_expires_at,
            oauth_refresh_token_expires_at = EXCLUDED.oauth_refresh_token_expires_at,
            oauth_scopes = EXCLUDED.oauth_scopes,
            external_account_id = EXCLUDED.external_account_id,
            broker_environment = EXCLUDED.broker_environment,
            broker_metadata = EXCLUDED.broker_metadata,
            account_label = EXCLUDED.account_label,
            connection_status = 'pending',
            consecutive_failures = 0,
            updated_at = CURRENT_TIMESTAMP
          RETURNING *
        `;
      }

      if (brokerType === 'webull') {
        query = `
          INSERT INTO broker_connections (
            user_id, broker_type, connection_status,
            oauth_access_token, oauth_refresh_token, oauth_token_expires_at,
            oauth_refresh_token_expires_at, oauth_scopes, external_account_id,
            external_user_id, broker_environment, broker_metadata, account_label,
            auto_sync_enabled, sync_frequency, sync_time
          )
          VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
          ON CONFLICT (user_id) WHERE broker_type = 'webull' DO UPDATE SET
            oauth_access_token = EXCLUDED.oauth_access_token,
            oauth_refresh_token = EXCLUDED.oauth_refresh_token,
            oauth_token_expires_at = EXCLUDED.oauth_token_expires_at,
            oauth_refresh_token_expires_at = EXCLUDED.oauth_refresh_token_expires_at,
            oauth_scopes = EXCLUDED.oauth_scopes,
            external_account_id = EXCLUDED.external_account_id,
            external_user_id = EXCLUDED.external_user_id,
            broker_environment = EXCLUDED.broker_environment,
            broker_metadata = EXCLUDED.broker_metadata,
            account_label = EXCLUDED.account_label,
            auto_sync_enabled = EXCLUDED.auto_sync_enabled,
            sync_frequency = EXCLUDED.sync_frequency,
            sync_time = EXCLUDED.sync_time,
            connection_status = 'pending',
            consecutive_failures = 0,
            updated_at = CURRENT_TIMESTAMP
          RETURNING *
        `;
      }

      if (brokerType === 'alpaca') {
        query = `
          INSERT INTO broker_connections (
            user_id, broker_type, connection_status,
            oauth_access_token, oauth_refresh_token, oauth_token_expires_at,
            oauth_refresh_token_expires_at, oauth_scopes, external_account_id,
            external_user_id, broker_environment, broker_metadata, account_label,
            auto_sync_enabled, sync_frequency, sync_time
          )
          VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
          ON CONFLICT (user_id, (COALESCE(broker_environment, 'live'))) WHERE broker_type = 'alpaca' DO UPDATE SET
            oauth_access_token = EXCLUDED.oauth_access_token,
            oauth_refresh_token = EXCLUDED.oauth_refresh_token,
            oauth_token_expires_at = EXCLUDED.oauth_token_expires_at,
            oauth_refresh_token_expires_at = EXCLUDED.oauth_refresh_token_expires_at,
            oauth_scopes = EXCLUDED.oauth_scopes,
            external_account_id = EXCLUDED.external_account_id,
            external_user_id = EXCLUDED.external_user_id,
            broker_metadata = EXCLUDED.broker_metadata,
            account_label = EXCLUDED.account_label,
            auto_sync_enabled = EXCLUDED.auto_sync_enabled,
            sync_frequency = EXCLUDED.sync_frequency,
            sync_time = EXCLUDED.sync_time,
            connection_status = 'pending',
            consecutive_failures = 0,
            updated_at = CURRENT_TIMESTAMP
          RETURNING *
        `;
      }

      params = [
        userId, brokerType, encryptedOAuthAccess, encryptedOAuthRefresh,
        oauthTokenExpiresAt, oauthRefreshTokenExpiresAt, oauthScopes || null,
        externalAccountId || null, externalUserId || null, brokerEnvironment || null,
        JSON.stringify(brokerMetadata || {}), accountLabel, autoSyncEnabled,
        syncFrequency, syncTime
      ];
    }

    const result = await db.query(query, params);
    return this.formatConnection(result.rows[0], false);
  }

  /**
   * Find connection by ID
   */
  static async findById(connectionId, includeCredentials = false) {
    const query = `
      SELECT * FROM broker_connections WHERE id = $1
    `;

    const result = await db.query(query, [connectionId]);
    if (result.rows.length === 0) return null;

    return this.formatConnection(result.rows[0], includeCredentials);
  }

  /**
   * Find connection by user and broker type
   */
  static async findByUserAndBroker(userId, brokerType, includeCredentials = false) {
    const query = `
      SELECT * FROM broker_connections
      WHERE user_id = $1 AND broker_type = $2
    `;

    const result = await db.query(query, [userId, brokerType]);
    if (result.rows.length === 0) return null;

    return this.formatConnection(result.rows[0], includeCredentials);
  }

  /**
   * Find all connections for a user
   */
  static async findByUserId(userId) {
    const query = `
      SELECT * FROM broker_connections
      WHERE user_id = $1
      ORDER BY created_at DESC
    `;

    const result = await db.query(query, [userId]);
    return result.rows.map(row => this.formatConnection(row, false));
  }

  /**
   * Find all IBKR connections for a user
   */
  static async findIBKRByUser(userId) {
    const query = `
      SELECT * FROM broker_connections
      WHERE user_id = $1 AND broker_type = 'ibkr'
      ORDER BY created_at ASC
    `;

    const result = await db.query(query, [userId]);
    return result.rows.map(row => this.formatConnection(row, false));
  }

  /**
   * Acquire a PostgreSQL advisory lock for one broker connection. The lock is
   * held on a dedicated pool client, so it protects manual and scheduled syncs
   * across every Node process.
   */
  static async acquireSyncLock(connectionId) {
    const client = await db.connect();
    try {
      const result = await client.query(
        `SELECT pg_try_advisory_lock(hashtextextended('broker-sync:' || $1::text, 0)) AS acquired`,
        [connectionId]
      );
      if (!result.rows[0]?.acquired) {
        client.release();
        return null;
      }

      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          try {
            await client.query(
              `SELECT pg_advisory_unlock(hashtextextended('broker-sync:' || $1::text, 0))`,
              [connectionId]
            );
          } finally {
            client.release();
          }
        }
      };
    } catch (error) {
      client.release();
      throw error;
    }
  }

  /**
   * Find all connections due for sync
   */
  static async findDueForSync() {
    const query = `
      SELECT * FROM broker_connections
      WHERE connection_status = 'active'
        AND (
          (auto_sync_enabled = true
            AND NOT (broker_type = 'ibkr' AND broker_metadata->'ibkr_backfill_retry' IS NOT NULL)
            AND (next_scheduled_sync IS NULL OR next_scheduled_sync <= NOW())
            AND consecutive_failures < 3)
          OR
          (broker_type = 'ibkr'
            AND broker_metadata->'ibkr_backfill_retry' IS NOT NULL
            AND NULLIF(broker_metadata->'ibkr_backfill_retry'->>'retry_at', '')::timestamptz <= NOW())
        )
      ORDER BY COALESCE(
        NULLIF(broker_metadata->'ibkr_backfill_retry'->>'retry_at', '')::timestamptz,
        next_scheduled_sync
      ) ASC NULLS FIRST
    `;

    const result = await db.query(query);
    return result.rows.map(row => this.formatConnection(row, true));
  }

  static async findDueForConfirmationSync() {
    const result = await db.query(`SELECT * FROM broker_connections
      WHERE broker_type = 'ibkr' AND connection_status = 'active' AND auto_sync_enabled = true
        AND ibkr_trade_confirmation_query_id IS NOT NULL
        AND COALESCE(broker_metadata->'ibkr_confirmation'->>'suspended', 'false') <> 'true'
        AND (ibkr_next_confirmation_sync_at IS NULL OR ibkr_next_confirmation_sync_at <= NOW())
      ORDER BY ibkr_next_confirmation_sync_at ASC NULLS FIRST`);
    return result.rows.map(row => this.formatConnection(row, true));
  }

  static async updateConfirmationSync(connection_id, { success = false, report_available = true, error = null } = {}) {
    const shared_token_codes = new Set(['1011', '1012', '1013', '1015']);
    const suspended = error && !error.transient && !shared_token_codes.has(String(error.errorCode));
    await db.query(`UPDATE broker_connections SET
      ibkr_last_confirmation_sync_at = CASE WHEN $2 AND $5 THEN NOW() ELSE ibkr_last_confirmation_sync_at END,
      ibkr_next_confirmation_sync_at = NOW() + (GREATEST(ibkr_confirmation_interval_minutes, $3::int) * INTERVAL '1 minute'),
      broker_metadata = COALESCE(broker_metadata, '{}'::jsonb) || jsonb_build_object('ibkr_confirmation', $4::jsonb),
      updated_at = NOW() WHERE id = $1`, [connection_id, success,
      error ? Math.min(1440, 30 * 2 ** Math.min(6, Number(error.retry_count || 0))) : 15,
      JSON.stringify(success ? {} : { suspended: Boolean(suspended), error: error?.message || null,
        error_code: error?.errorCode || null, reference_code: error?.reference_code || null,
        retry_count: Number(error?.retry_count || 0) + 1 }), report_available]);
  }

  /**
   * Atomically claim active Schwab connections entering their final 24 hours.
   * The claim prevents duplicate reminders across scheduler instances.
   */
  static async claimDueSchwabReauthReminders() {
    const query = `
      UPDATE broker_connections
      SET schwab_reauth_reminder_sent_at = CURRENT_TIMESTAMP
      WHERE broker_type = 'schwab'
        AND connection_status = 'active'
        AND schwab_refresh_token_expires_at > CURRENT_TIMESTAMP
        AND schwab_refresh_token_expires_at <= CURRENT_TIMESTAMP + INTERVAL '24 hours'
        AND schwab_reauth_reminder_sent_at IS NULL
      RETURNING *
    `;

    const result = await db.query(query);
    return result.rows.map(row => this.formatConnection(row, false));
  }

  static async releaseSchwabReauthReminder(connectionId) {
    await db.query(
      `UPDATE broker_connections
       SET schwab_reauth_reminder_sent_at = NULL
       WHERE id = $1
         AND broker_type = 'schwab'
         AND connection_status = 'active'`,
      [connectionId]
    );
  }

  /**
   * Update connection status
   */
  static async updateStatus(connectionId, status, message = null, resetFailures = false) {
    const query = `
      UPDATE broker_connections
      SET connection_status = $2,
          last_sync_message = COALESCE($3, last_sync_message),
          consecutive_failures = CASE WHEN $4 THEN 0 ELSE consecutive_failures END,
          last_error_at = CASE WHEN $4 THEN NULL ELSE last_error_at END,
          last_error_message = CASE WHEN $4 THEN NULL ELSE last_error_message END,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *
    `;

    const result = await db.query(query, [connectionId, status, message, resetFailures]);
    if (result.rows.length === 0) return null;

    return this.formatConnection(result.rows[0], false);
  }

  /**
   * Mark a connection as requiring interactive reauthorization.
   *
   * The status predicate makes this an atomic state transition: concurrent
   * token refresh failures can race, but only the first caller receives a row
   * and sends user notifications. Reconnecting changes the status back to
   * active, so a future expiration can notify again.
   */
  static async markReauthRequired(connectionId, message) {
    const query = `
      UPDATE broker_connections
      SET connection_status = 'expired',
          last_sync_status = 'failed',
          last_sync_message = $2,
          last_error_at = CURRENT_TIMESTAMP,
          last_error_message = $2,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
        AND connection_status <> 'expired'
      RETURNING *
    `;

    const result = await db.query(query, [connectionId, message]);
    if (result.rows.length === 0) return null;

    return this.formatConnection(result.rows[0], false);
  }

  /**
   * Update connection after successful sync
   */
  static async updateAfterSync(connectionId, tradesImported, tradesSkipped, nextSync = null, options = {}) {
    const advanceLastSync = options.advanceLastSync !== false;
    const query = `
      UPDATE broker_connections
      SET connection_status = 'active',
          last_sync_at = CASE WHEN $5 THEN CURRENT_TIMESTAMP ELSE last_sync_at END,
          last_sync_status = CASE WHEN $5 THEN 'success' ELSE 'warning' END,
          last_sync_trades_imported = $2,
          last_sync_trades_skipped = $3,
          next_scheduled_sync = $4,
          consecutive_failures = 0,
          broker_metadata = COALESCE(broker_metadata, '{}'::jsonb) - 'transient_retry_count',
          last_error_at = NULL,
          last_error_message = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *
    `;

    const result = await db.query(query, [connectionId, tradesImported, tradesSkipped, nextSync, advanceLastSync]);
    if (result.rows.length === 0) return null;

    return this.formatConnection(result.rows[0], false);
  }

  /**
   * Bring next_scheduled_sync forward when a sync failed with a transient
   * error (timeout, DNS hiccup, IBKR "try again later"). The regular
   * scheduler will pick the connection up on its next pass and retry.
   * Only fires for scheduled syncs and only while consecutive_failures is
   * below the cap enforced by findDueForSync. Doesn't move the sync forward
   * if the user already had it scheduled sooner than the retry window.
   */
  static async scheduleTransientRetry(connectionId, delayMinutes = 30) {
    const query = `
      UPDATE broker_connections
      SET next_scheduled_sync = CASE
            WHEN next_scheduled_sync IS NULL OR next_scheduled_sync <= NOW()
              THEN NOW() + ($2 || ' minutes')::interval
            ELSE LEAST(next_scheduled_sync, NOW() + ($2 || ' minutes')::interval)
          END,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
        AND auto_sync_enabled = true
        AND consecutive_failures < 3
      RETURNING id, next_scheduled_sync
    `;
    const result = await db.query(query, [connectionId, String(delayMinutes)]);
    return result.rows[0] || null;
  }

  /**
   * Persist an IBKR backfill cursor for an hourly retry. retryCount is the
   * number of additional hourly attempts already consumed (0 after the
   * initial sync times out).
   */
  static async scheduleIBKRBackfillRetry(connectionId, state, delayMinutes = 60) {
    const message = `IBKR report timed out for ${state.windowStart} through ${state.windowEnd}; retry ${Number(state.retryCount) + 1} of 3 is scheduled in ${delayMinutes} minutes.`;
    const query = `
      UPDATE broker_connections
      SET broker_metadata = COALESCE(broker_metadata, '{}'::jsonb) ||
            jsonb_build_object('ibkr_backfill_retry', jsonb_build_object(
              'floor', $2::text,
              'window_start', $3::text,
              'window_end', $4::text,
              'retry_count', $5::int,
              'retry_at', (NOW() + ($6 || ' minutes')::interval)::text,
              'reference_code', $8::text,
              'error_code', $7::text
            )),
          last_sync_status = 'warning',
          last_sync_message = $9,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND broker_type = 'ibkr'
      RETURNING *
    `;
    const result = await db.query(query, [
      connectionId,
      state.floor,
      state.windowStart,
      state.windowEnd,
      Number(state.retryCount || 0),
      String(delayMinutes),
      state.errorCode || null,
      state.referenceCode || null,
      message
    ]);
    return result.rows.length ? this.formatConnection(result.rows[0], false) : null;
  }

  /** Clear a completed IBKR backfill retry cursor. */
  static async clearIBKRBackfillRetry(connectionId) {
    await db.query(
      `UPDATE broker_connections
       SET broker_metadata = COALESCE(broker_metadata, '{}'::jsonb) - 'ibkr_backfill_retry',
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND broker_type = 'ibkr'`,
      [connectionId]
    );
  }

  /** Stop an IBKR backfill after all three hourly retries are exhausted. */
  static async stopIBKRBackfillRetry(connectionId, message) {
    const query = `
      UPDATE broker_connections
      SET broker_metadata = COALESCE(broker_metadata, '{}'::jsonb) - 'ibkr_backfill_retry',
          last_sync_status = 'failed',
          last_sync_message = $2,
          last_error_at = CURRENT_TIMESTAMP,
          last_error_message = $2,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND broker_type = 'ibkr'
      RETURNING *
    `;
    const result = await db.query(query, [connectionId, message]);
    return result.rows.length ? this.formatConnection(result.rows[0], false) : null;
  }

  /**
   * Update connection after failed sync.
   *
   * Configuration failures (invalid token, invalid query, auth expired) count
   * toward consecutive_failures and lock the connection into 'error' on the
   * third strike so the scheduler stops hammering a broken setup.
   *
   * Transient failures (report timeouts, network blips, broker "try again"
   * codes, database connection timeouts) never escalate: the counter and
   * status are left alone and the next automatic sync is pushed out with
   * exponential backoff (30 min, 1 h, 2 h ... capped at 24 h) tracked in
   * broker_metadata.transient_retry_count. updateAfterSync clears the
   * counter. Without this distinction a few slow IBKR nights permanently
   * disabled a connection until the user noticed and reconnected.
   */
  static async updateAfterFailure(connectionId, errorMessage, { transient = false } = {}) {
    if (transient) {
      const query = `
        UPDATE broker_connections
        SET last_sync_status = 'failed',
            last_error_at = CURRENT_TIMESTAMP,
            last_error_message = $2,
            broker_metadata = COALESCE(broker_metadata, '{}'::jsonb) || jsonb_build_object(
              'transient_retry_count',
              COALESCE((broker_metadata->>'transient_retry_count')::int, 0) + 1
            ),
            next_scheduled_sync = CASE
              WHEN auto_sync_enabled THEN NOW() + LEAST(
                (30 * POWER(2, COALESCE((broker_metadata->>'transient_retry_count')::int, 0)))::int,
                1440
              ) * INTERVAL '1 minute'
              ELSE next_scheduled_sync
            END,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING *
      `;
      const result = await db.query(query, [connectionId, errorMessage]);
      if (result.rows.length === 0) return null;
      return this.formatConnection(result.rows[0], false);
    }

    const query = `
      UPDATE broker_connections
      SET last_sync_status = 'failed',
          last_error_at = CURRENT_TIMESTAMP,
          last_error_message = $2,
          consecutive_failures = consecutive_failures + 1,
          connection_status = CASE
            WHEN consecutive_failures >= 2 THEN 'error'
            ELSE connection_status
          END,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *
    `;

    const result = await db.query(query, [connectionId, errorMessage]);
    if (result.rows.length === 0) return null;

    return this.formatConnection(result.rows[0], false);
  }

  /**
   * Update connection settings
   */
  static async update(connectionId, updates) {
    const allowedFields = ['ibkr_confirmation_interval_minutes', 'ibkr_trade_confirmation_query_id', 'ibkr_next_confirmation_sync_at', 'ibkr_last_confirmation_sync_at', 'auto_sync_enabled', 'sync_frequency', 'sync_time', 'sync_start_date', 'account_label', 'next_scheduled_sync'];
    const setClauses = [];
    const values = [];
    let paramCount = 1;
    let interval_parameter = null;

    for (const [key, value] of Object.entries(updates)) {
      const snakeKey = toSnakeCase(key);
      if (allowedFields.includes(snakeKey)) {
        setClauses.push(`${snakeKey} = $${paramCount}`);
        if (snakeKey === 'ibkr_confirmation_interval_minutes') interval_parameter = paramCount;
        values.push(value);
        paramCount++;
      }
    }

    if (setClauses.length === 0) return null;

    if (interval_parameter && !Object.prototype.hasOwnProperty.call(updates, 'ibkr_next_confirmation_sync_at')) {
      const due = `GREATEST(NOW(), COALESCE(ibkr_last_confirmation_sync_at + ($${interval_parameter}::int * INTERVAL '1 minute'), NOW()))`;
      setClauses.push(`ibkr_next_confirmation_sync_at = CASE WHEN broker_metadata->'ibkr_confirmation'->>'error' IS NOT NULL
        THEN GREATEST(ibkr_next_confirmation_sync_at, ${due}) ELSE ${due} END`);
    }
    values.push(connectionId);

    const query = `
      UPDATE broker_connections
      SET ${setClauses.join(', ')}, updated_at = CURRENT_TIMESTAMP
      WHERE id = $${paramCount}
      RETURNING *
    `;

    const result = await db.query(query, values);
    if (result.rows.length === 0) return null;

    return this.formatConnection(result.rows[0], false);
  }

  /**
   * Merge broker-specific public settings into the connection metadata.
   */
  static async updateBrokerMetadata(connectionId, metadata) {
    const query = `
      UPDATE broker_connections
      SET broker_metadata = COALESCE(broker_metadata, '{}'::jsonb) || $2::jsonb,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *
    `;

    const result = await db.query(query, [connectionId, JSON.stringify(metadata || {})]);
    if (result.rows.length === 0) return null;

    return this.formatConnection(result.rows[0], false);
  }

  /**
   * Update Schwab OAuth tokens
   */
  static async updateSchwabTokens(connectionId, accessToken, refreshToken, expiresAt) {
    const encryptedAccess = encryptionService.encrypt(accessToken);
    const encryptedRefresh = encryptionService.encrypt(refreshToken);

    const query = `
      UPDATE broker_connections
      SET schwab_access_token = $2,
          schwab_refresh_token = $3,
          schwab_token_expires_at = $4,
          connection_status = 'active',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *
    `;

    const result = await db.query(query, [connectionId, encryptedAccess, encryptedRefresh, expiresAt]);
    if (result.rows.length === 0) return null;

    return this.formatConnection(result.rows[0], false);
  }

  /**
   * Replace the encrypted credential bundle of a key-based broker, e.g. after
   * the provider rotated a session or refresh token during sync.
   */
  static async updateApiCredentials(connectionId, credentials) {
    const result = await db.query(
      `UPDATE broker_connections
       SET api_credentials = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND api_credentials IS NOT NULL
       RETURNING *`,
      [connectionId, encryptionService.encrypt(JSON.stringify(credentials || {}))]
    );
    if (result.rows.length === 0) return null;
    return this.formatConnection(result.rows[0], false);
  }

  /**
   * Update generic OAuth broker tokens.
   */
  static async updateOAuthTokens(connectionId, accessToken, refreshToken, expiresAt, refreshTokenExpiresAt = null) {
    const encryptedAccess = encryptionService.encrypt(accessToken);
    const encryptedRefresh = refreshToken ? encryptionService.encrypt(refreshToken) : null;

    const query = `
      UPDATE broker_connections
      SET oauth_access_token = $2,
          oauth_refresh_token = COALESCE($3, oauth_refresh_token),
          oauth_token_expires_at = $4,
          oauth_refresh_token_expires_at = COALESCE($5, oauth_refresh_token_expires_at),
          connection_status = 'active',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *
    `;

    const result = await db.query(query, [connectionId, encryptedAccess, encryptedRefresh, expiresAt, refreshTokenExpiresAt]);
    if (result.rows.length === 0) return null;

    return this.formatConnection(result.rows[0], false);
  }

  /**
   * Delete connection
   */
  static async delete(connectionId) {
    const query = `
      DELETE FROM broker_connections
      WHERE id = $1
      RETURNING id
    `;

    const result = await db.query(query, [connectionId]);
    return result.rows.length > 0;
  }

  /**
   * Delete connection by user and broker type
   */
  static async deleteByUserAndBroker(userId, brokerType) {
    const query = `
      DELETE FROM broker_connections
      WHERE user_id = $1 AND broker_type = $2
      RETURNING id
    `;

    const result = await db.query(query, [userId, brokerType]);
    return result.rows.length > 0;
  }

  /**
   * Calculate next scheduled sync time based on frequency
   * Supported frequencies: manual, hourly, every_4_hours, every_6_hours, every_12_hours, daily
   * Daily times are interpreted in the supplied IANA timezone.
   */
  static calculateNextSync(syncFrequency, syncTime, timezone = process.env.TZ || 'UTC') {
    if (syncFrequency === 'manual') return null;

    const now = new Date();

    // For interval-based frequencies, calculate next sync from now
    switch (syncFrequency) {
      case 'hourly': {
        const next = new Date(now);
        next.setHours(next.getHours() + 1);
        next.setMinutes(0, 0, 0);
        return next;
      }
      case 'every_4_hours': {
        const next = new Date(now);
        const currentHour = next.getHours();
        const nextSlot = Math.ceil((currentHour + 1) / 4) * 4;
        next.setHours(nextSlot, 0, 0, 0);
        if (next <= now) {
          next.setHours(next.getHours() + 4);
        }
        return next;
      }
      case 'every_6_hours': {
        const next = new Date(now);
        const currentHour = next.getHours();
        const nextSlot = Math.ceil((currentHour + 1) / 6) * 6;
        next.setHours(nextSlot, 0, 0, 0);
        if (next <= now) {
          next.setHours(next.getHours() + 6);
        }
        return next;
      }
      case 'every_12_hours': {
        const next = new Date(now);
        const currentHour = next.getHours();
        const nextSlot = currentHour < 12 ? 12 : 24;
        next.setHours(nextSlot, 0, 0, 0);
        if (next <= now) {
          next.setHours(next.getHours() + 12);
        }
        return next;
      }
      case 'daily':
      default: {
        // Interpret the configured clock time in the user's timezone, then
        // persist the resulting instant as UTC in next_scheduled_sync.
        const timeMatch = String(syncTime || '').match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
        if (!timeMatch) {
          throw new Error(`Invalid broker sync time: ${syncTime}`);
        }

        const hours = Number(timeMatch[1]);
        const minutes = Number(timeMatch[2]);
        const seconds = Number(timeMatch[3] || 0);
        if (hours > 23 || minutes > 59 || seconds > 59) {
          throw new Error(`Invalid broker sync time: ${syncTime}`);
        }

        let resolvedTimezone = timezone || 'UTC';
        let localNow;
        try {
          localNow = getZonedDateTimeParts(now, resolvedTimezone);
        } catch (error) {
          console.warn(`[BROKER-SYNC] Invalid user timezone "${resolvedTimezone}"; scheduling in UTC`);
          resolvedTimezone = 'UTC';
          localNow = getZonedDateTimeParts(now, resolvedTimezone);
        }

        const targetSeconds = (hours * 60 * 60) + (minutes * 60) + seconds;
        const currentSeconds = (localNow.hour * 60 * 60) + (localNow.minute * 60) + localNow.second;
        const daysToAdd = targetSeconds <= currentSeconds ? 1 : 0;
        let targetDate = addCalendarDays(localNow, daysToAdd);
        let next = new Date(localToUTC(
          formatNaiveDateTime(targetDate, hours, minutes, seconds),
          resolvedTimezone
        ));

        // Guard unusual DST transitions and ambiguous wall-clock times. The
        // next scheduled instant must always be in the future.
        if (next <= now) {
          targetDate = addCalendarDays(targetDate, 1);
          next = new Date(localToUTC(
            formatNaiveDateTime(targetDate, hours, minutes, seconds),
            resolvedTimezone
          ));
        }

        return next;
      }
    }
  }

  /**
   * Format connection for API response
   * Decrypts credentials if includeCredentials is true
   */
  static formatConnection(row, includeCredentials = false) {
    if (!row) return null;

    const connection = {
      id: row.id,
      userId: row.user_id,
      brokerType: row.broker_type,
      accountLabel: row.account_label,
      connectionStatus: row.connection_status,
      autoSyncEnabled: row.auto_sync_enabled,
      syncFrequency: row.sync_frequency,
      syncTime: row.sync_time,
      syncStartDate: toDateOnlyString(row.sync_start_date),
      lastSyncAt: row.last_sync_at,
      lastSyncStatus: row.last_sync_status,
      lastSyncMessage: row.last_sync_message,
      lastSyncTradesImported: row.last_sync_trades_imported,
      lastSyncTradesSkipped: row.last_sync_trades_skipped,
      nextScheduledSync: row.next_scheduled_sync,
      consecutiveFailures: row.consecutive_failures,
      lastErrorAt: row.last_error_at,
      lastErrorMessage: row.last_error_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };

    // Add broker-specific public fields
    const safeDecrypt = (value, field) => {
      try {
        return encryptionService.decrypt(value);
      } catch {
        console.warn(`[BrokerConnection] Failed to decrypt ${field} for connection ${row.id} — credential may be corrupted`);
        return null;
      }
    };

    if (row.broker_type === 'ibkr') {
      connection.ibkrFlexQueryId = row.ibkr_flex_query_id;
      connection.ibkr_confirmation_interval_minutes = row.ibkr_confirmation_interval_minutes ?? 15;
      connection.ibkr_trade_confirmation_query_id = row.ibkr_trade_confirmation_query_id || null;
      connection.ibkr_next_confirmation_sync_at = row.ibkr_next_confirmation_sync_at || null;
      connection.ibkr_last_confirmation_sync_at = row.ibkr_last_confirmation_sync_at || null;
      connection.brokerMetadata = row.broker_metadata || {};
      connection.ibkrBackfillRetry = connection.brokerMetadata.ibkr_backfill_retry || null;
      // Only include decrypted token if explicitly requested (for sync operations)
      if (includeCredentials && row.ibkr_flex_token) {
        connection.ibkrFlexToken = safeDecrypt(row.ibkr_flex_token, 'ibkr_flex_token');
      }
    } else if (row.broker_type === 'schwab') {
      const brokerMetadata = row.broker_metadata || {};
      connection.schwabAccountId = row.schwab_account_id;
      connection.schwabTokenExpiresAt = row.schwab_token_expires_at;
      connection.schwab_refresh_token_expires_at = row.schwab_refresh_token_expires_at;
      connection.schwab_accounts = Array.isArray(brokerMetadata.schwab_accounts)
        ? brokerMetadata.schwab_accounts
        : [];
      connection.excluded_account_identifiers = Array.isArray(brokerMetadata.excluded_account_identifiers)
        ? brokerMetadata.excluded_account_identifiers
        : [];
      // Only include decrypted tokens if explicitly requested
      if (includeCredentials) {
        if (row.schwab_access_token) {
          connection.schwabAccessToken = safeDecrypt(row.schwab_access_token, 'schwab_access_token');
        }
        if (row.schwab_refresh_token) {
          connection.schwabRefreshToken = safeDecrypt(row.schwab_refresh_token, 'schwab_refresh_token');
        }
      }
    } else if (row.broker_type === 'oanda') {
      connection.externalAccountId = row.external_account_id;
      connection.brokerEnvironment = row.broker_environment || 'practice';
      connection.brokerMetadata = row.broker_metadata || {};
      if (includeCredentials && row.oanda_api_token) {
        connection.oanda_api_token = safeDecrypt(row.oanda_api_token, 'oanda_api_token');
      }
    } else if (row.broker_type === 'trading212') {
      connection.externalAccountId = row.external_account_id;
      connection.brokerEnvironment = row.broker_environment || 'live';
      connection.brokerMetadata = row.broker_metadata || {};
      if (includeCredentials) {
        if (row.trading212_api_key) {
          connection.trading212ApiKey = encryptionService.decrypt(row.trading212_api_key);
        }
        if (row.trading212_api_secret) {
          connection.trading212ApiSecret = encryptionService.decrypt(row.trading212_api_secret);
        }
      }
    } else if (row.api_credentials && isCredentialBroker(row.broker_type)) {
      connection.externalAccountId = row.external_account_id;
      connection.brokerEnvironment = row.broker_environment || 'live';
      connection.brokerMetadata = row.broker_metadata || {};
      if (includeCredentials) {
        const decrypted = safeDecrypt(row.api_credentials, 'api_credentials');
        try {
          connection.apiCredentials = decrypted ? JSON.parse(decrypted) : null;
        } catch {
          console.warn(`[BrokerConnection] api_credentials for connection ${row.id} is not valid JSON`);
          connection.apiCredentials = null;
        }
      }
    } else if (['tradestation', 'alpaca', 'webull'].includes(row.broker_type)) {
      connection.oauthTokenExpiresAt = row.oauth_token_expires_at;
      connection.oauthRefreshTokenExpiresAt = row.oauth_refresh_token_expires_at;
      connection.oauthScopes = row.oauth_scopes || [];
      connection.externalAccountId = row.external_account_id;
      connection.externalUserId = row.external_user_id;
      connection.brokerEnvironment = row.broker_environment;
      connection.brokerMetadata = row.broker_metadata || {};
      if (includeCredentials) {
        if (row.oauth_access_token) {
          connection.oauthAccessToken = safeDecrypt(row.oauth_access_token, 'oauth_access_token');
        }
        if (row.oauth_refresh_token) {
          connection.oauthRefreshToken = safeDecrypt(row.oauth_refresh_token, 'oauth_refresh_token');
        }
      }
    }

    return connection;
  }

  // ==================== Sync Logs ====================

  /**
   * Create sync log entry
   */
  static async createSyncLog(connectionId, userId, syncType, startDate = null, endDate = null) {
    const query = `
      INSERT INTO broker_sync_logs (
        connection_id, user_id, sync_type, status,
        sync_start_date, sync_end_date
      )
      VALUES ($1, $2, $3, 'started', $4, $5)
      RETURNING *
    `;

    const result = await db.query(query, [connectionId, userId, syncType, startDate, endDate]);
    return this.formatSyncLog(result.rows[0]);
  }

  /**
   * Update sync log status
   */
  static async updateSyncLog(logId, status, details = {}) {
    const {
      tradesFetched,
      tradesImported,
      tradesSkipped,
      tradesFailed,
      duplicatesDetected,
      errorMessage,
      errorDetails,
      syncDetails
    } = details;

    // Determine completion status before query to avoid parameter type issues
    const isCompleted = ['completed', 'failed'].includes(status);

    const query = `
      UPDATE broker_sync_logs
      SET status = $2,
          trades_fetched = COALESCE($3, trades_fetched),
          trades_imported = COALESCE($4, trades_imported),
          trades_skipped = COALESCE($5, trades_skipped),
          trades_failed = COALESCE($6, trades_failed),
          duplicates_detected = COALESCE($7, duplicates_detected),
          error_message = $8,
          error_details = COALESCE($9, error_details),
          sync_details = COALESCE($10, sync_details),
          completed_at = CASE WHEN $11 THEN CURRENT_TIMESTAMP ELSE completed_at END,
          duration_ms = CASE WHEN $11
            THEN EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - started_at)) * 1000
            ELSE duration_ms END
      WHERE id = $1
      RETURNING *
    `;

    const result = await db.query(query, [
      logId,
      status,
      tradesFetched,
      tradesImported,
      tradesSkipped,
      tradesFailed,
      duplicatesDetected,
      errorMessage,
      errorDetails ? JSON.stringify(errorDetails) : null,
      syncDetails ? JSON.stringify(syncDetails) : null,
      isCompleted
    ]);

    if (result.rows.length === 0) return null;
    return this.formatSyncLog(result.rows[0]);
  }

  /**
   * Get sync logs for a connection
   */
  static async getSyncLogs(connectionId, limit = 20) {
    const query = `
      SELECT * FROM broker_sync_logs
      WHERE connection_id = $1
      ORDER BY created_at DESC
      LIMIT $2
    `;

    const result = await db.query(query, [connectionId, limit]);
    return result.rows.map(row => this.formatSyncLog(row));
  }

  /**
   * Get sync logs for a user
   */
  static async getSyncLogsByUser(userId, limit = 50) {
    const query = `
      SELECT bsl.*, bc.broker_type
      FROM broker_sync_logs bsl
      JOIN broker_connections bc ON bsl.connection_id = bc.id
      WHERE bsl.user_id = $1
      ORDER BY bsl.created_at DESC
      LIMIT $2
    `;

    const result = await db.query(query, [userId, limit]);
    return result.rows.map(row => ({
      ...this.formatSyncLog(row),
      brokerType: row.broker_type
    }));
  }

  /**
   * Format sync log for API response
   */
  static formatSyncLog(row) {
    if (!row) return null;

    return {
      id: row.id,
      connectionId: row.connection_id,
      userId: row.user_id,
      syncType: row.sync_type,
      status: row.status,
      tradesFetched: row.trades_fetched,
      tradesImported: row.trades_imported,
      tradesSkipped: row.trades_skipped,
      tradesFailed: row.trades_failed,
      duplicatesDetected: row.duplicates_detected,
      syncStartDate: toDateOnlyString(row.sync_start_date),
      syncEndDate: toDateOnlyString(row.sync_end_date),
      startedAt: row.started_at,
      completedAt: row.completed_at,
      durationMs: row.duration_ms,
      errorMessage: row.error_message,
      errorDetails: row.error_details,
      syncDetails: row.sync_details,
      createdAt: row.created_at
    };
  }
}

module.exports = BrokerConnection;
