const tradeMultiplierSql = require('../utils/tradeMultiplierSql');
/**
 * Account Model
 * Handles brokerage account management and cashflow calculations
 * GitHub Issue: #135
 */

const db = require('../config/database');
const { normalizeBrokerName } = require('../services/brokerFeeApplicationService');

// Trade-level commission is a round-trip total when no per-side amount is
// recorded. Use the same allocation in cashflow totals and the daily detail.
const futuresEntryCommissionSql = `CASE
  WHEN COALESCE(entry_commission, 0) != 0 THEN entry_commission
  WHEN COALESCE(exit_commission, 0) != 0 THEN COALESCE(commission, 0) - exit_commission
  ELSE COALESCE(commission, 0) / 2.0
END`;
const futuresExitCommissionSql = `CASE
  WHEN COALESCE(exit_commission, 0) != 0 THEN exit_commission
  ELSE COALESCE(commission, 0) - (${futuresEntryCommissionSql})
END`;
// Stored P&L is net of costs. Add them back before allocating entry and exit
// costs to their dates; use price movement for closed trades without stored P&L.
const futuresGrossPnlSql = `COALESCE(
  pnl + COALESCE(commission, 0) + COALESCE(fees, 0),
  (CASE WHEN side IN ('long', 'buy') THEN exit_price - entry_price
        ELSE entry_price - exit_price END) * quantity * ${tradeMultiplierSql('trades')}
)`;

class Account {
  /**
   * Create a new account
   */
  static async create(userId, accountData) {
    const {
      accountName,
      accountIdentifier,
      broker,
      initialBalance,
      initialBalanceDate,
      isPrimary,
      notes,
      isArchived = false,
      includeInReports = true,
      feeProfileId,
      fee_profile_id
    } = accountData;

    const effectiveIsArchived = isArchived === true;
    const effectiveIsPrimary = isPrimary === true && !effectiveIsArchived;
    const effectiveBroker = broker ? normalizeBrokerName(broker) : null;
    let effectiveFeeProfileId = feeProfileId ?? fee_profile_id ?? null;

    if (effectiveFeeProfileId) {
      const profileResult = await db.query(
        'SELECT id FROM fee_profiles WHERE id = $1 AND user_id = $2',
        [effectiveFeeProfileId, userId]
      );
      if (profileResult.rows.length === 0) {
        throw new Error('Fee profile not found');
      }
    } else if (/\b(?:sim(?:ulated)?\d*)\b/i.test(`${accountName || ''} ${accountIdentifier || ''} ${broker || ''}`)) {
      const zeroProfileResult = await db.query(
        `INSERT INTO fee_profiles (user_id, name, is_zero_fee)
         VALUES ($1, 'Simulated', true)
         ON CONFLICT (user_id, name) DO UPDATE SET is_zero_fee = true
         RETURNING id`,
        [userId]
      );
      effectiveFeeProfileId = zeroProfileResult.rows[0]?.id || null;
    }

    // If setting as primary, unset existing primary first
    if (effectiveIsPrimary) {
      await db.query(
        'UPDATE user_accounts SET is_primary = false WHERE user_id = $1',
        [userId]
      );
    }

    const query = `
      INSERT INTO user_accounts (
        user_id, account_name, account_identifier, broker,
        initial_balance, initial_balance_date, is_primary, notes,
        is_archived, include_in_reports, fee_profile_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *
    `;

    const result = await db.query(query, [
      userId,
      accountName,
      accountIdentifier || null,
      effectiveBroker,
      initialBalance || 0,
      initialBalanceDate,
      effectiveIsPrimary,
      notes || null,
      effectiveIsArchived,
      includeInReports !== false,
      effectiveFeeProfileId
    ]);

    console.log(`[ACCOUNTS] Created account "${accountName}" for user ${userId}`);
    return result.rows[0];
  }

  /**
   * Get all accounts for a user
   */
  static async findByUser(userId, options = {}) {
    const { includeArchived = false } = options;
    const query = `
      SELECT
        ua.*,
        fp.name AS fee_profile_name,
        COALESCE(tc.trade_count, 0) as trade_count
      FROM user_accounts ua
      LEFT JOIN fee_profiles fp ON fp.id = ua.fee_profile_id AND fp.user_id = ua.user_id
      LEFT JOIN (
        SELECT account_identifier, COUNT(*) AS trade_count
        FROM trades
        WHERE user_id = $1 AND account_identifier IS NOT NULL
        GROUP BY account_identifier
      ) tc ON tc.account_identifier = ua.account_identifier
      WHERE ua.user_id = $1
        ${includeArchived ? '' : 'AND ua.is_archived = false'}
      ORDER BY ua.is_primary DESC, ua.account_name ASC
    `;

    const result = await db.query(query, [userId]);
    return result.rows;
  }

  /**
   * Get a single account by ID
   */
  static async findById(accountId, userId) {
    const query = `
      SELECT ua.*, fp.name AS fee_profile_name
      FROM user_accounts ua
      LEFT JOIN fee_profiles fp ON fp.id = ua.fee_profile_id AND fp.user_id = ua.user_id
      WHERE ua.id = $1 AND ua.user_id = $2
    `;

    const result = await db.query(query, [accountId, userId]);
    return result.rows[0];
  }

  /**
   * Get primary account for a user
   */
  static async getPrimary(userId) {
    const query = `
      SELECT * FROM user_accounts
      WHERE user_id = $1 AND is_primary = true AND is_archived = false
    `;

    const result = await db.query(query, [userId]);
    return result.rows[0];
  }

  /**
   * Get distinct account identifiers from trades and investment holdings that
   * aren't linked to any managed account. Investment lots (e.g. Plaid-synced
   * brokerage accounts) only ever store their identifier on investment_lots,
   * never on trades, so they must be unioned in here or they would have no way
   * to be adopted into an editable managed account.
   */
  static async getUnlinkedAccountIdentifiers(userId) {
    const query = `
      SELECT account_identifier,
        (ARRAY_REMOVE(ARRAY_AGG(DISTINCT broker), NULL))[1] as broker,
        MIN(earliest_date) as earliest_trade_date
      FROM (
        SELECT t.account_identifier, t.broker,
          COALESCE(t.entry_time::date, t.trade_date) as earliest_date
        FROM trades t
        WHERE t.user_id = $1
          AND t.account_identifier IS NOT NULL
          AND t.account_identifier != ''
        UNION ALL
        SELECT l.account_identifier, l.broker, l.purchase_date as earliest_date
        FROM investment_lots l
        WHERE l.user_id = $1
          AND l.account_identifier IS NOT NULL
          AND l.account_identifier != ''
      ) combined
      WHERE combined.account_identifier NOT IN (
        SELECT COALESCE(account_identifier, '')
        FROM user_accounts
        WHERE user_id = $1
          AND account_identifier IS NOT NULL
      )
      GROUP BY account_identifier
      ORDER BY account_identifier
    `;

    const result = await db.query(query, [userId]);
    return result.rows;
  }

  /**
   * Get the earliest trade date for a given account identifier
   */
  static async getEarliestTradeDate(userId, accountIdentifier) {
    if (!accountIdentifier) return null;

    const query = `
      SELECT MIN(COALESCE(entry_time::date, trade_date)) as earliest_trade_date
      FROM trades
      WHERE user_id = $1
        AND account_identifier = $2
    `;

    const result = await db.query(query, [userId, accountIdentifier]);
    return result.rows[0]?.earliest_trade_date || null;
  }

  /**
   * Update an account
   */
  static async update(accountId, userId, updates) {
    const normalizedUpdates = { ...updates };

    if (normalizedUpdates.broker !== undefined) {
      normalizedUpdates.broker = normalizedUpdates.broker
        ? normalizeBrokerName(normalizedUpdates.broker)
        : null;
    }

    if (normalizedUpdates.feeProfileId !== undefined || normalizedUpdates.fee_profile_id !== undefined) {
      const requestedProfileId = normalizedUpdates.feeProfileId ?? normalizedUpdates.fee_profile_id;
      normalizedUpdates.feeProfileId = requestedProfileId || null;
      if (requestedProfileId) {
        const profileResult = await db.query(
          'SELECT id FROM fee_profiles WHERE id = $1 AND user_id = $2',
          [requestedProfileId, userId]
        );
        if (profileResult.rows.length === 0) throw new Error('Fee profile not found');
      }
    }

    // Archiving an account removes it from the active default and from
    // reports unless the caller explicitly opts it back in. This makes the
    // archive action safe for historical/demo accounts while still allowing
    // users to keep an archived account in reports intentionally.
    if (normalizedUpdates.isArchived === true) {
      normalizedUpdates.isPrimary = false;
      if (normalizedUpdates.includeInReports === undefined) {
        normalizedUpdates.includeInReports = false;
      }
    }

    // Handle primary account toggle
    if (normalizedUpdates.isPrimary) {
      await db.query(
        'UPDATE user_accounts SET is_primary = false WHERE user_id = $1 AND id != $2',
        [userId, accountId]
      );
    }

    const fields = [];
    const values = [];
    let paramCount = 1;

    const fieldMap = {
      accountName: 'account_name',
      accountIdentifier: 'account_identifier',
      broker: 'broker',
      initialBalance: 'initial_balance',
      initialBalanceDate: 'initial_balance_date',
      isPrimary: 'is_primary',
      notes: 'notes',
      isArchived: 'is_archived',
      includeInReports: 'include_in_reports',
      feeProfileId: 'fee_profile_id'
    };

    Object.entries(normalizedUpdates).forEach(([key, value]) => {
      if (fieldMap[key] !== undefined && value !== undefined) {
        fields.push(`${fieldMap[key]} = $${paramCount}`);
        values.push(value);
        paramCount++;
      }
    });

    if (fields.length === 0) return null;

    values.push(accountId, userId);

    const query = `
      UPDATE user_accounts
      SET ${fields.join(', ')}, updated_at = CURRENT_TIMESTAMP
      WHERE id = $${paramCount} AND user_id = $${paramCount + 1}
      RETURNING *
    `;

    const result = await db.query(query, values);
    return result.rows[0];
  }

  /**
   * Delete an account
   */
  static async delete(accountId, userId, options = {}) {
    const { deleteTrades = false } = options;

    return db.withTransaction(async (client) => {
      const accountResult = await client.query(
        `SELECT id, account_identifier
         FROM user_accounts
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [accountId, userId]
      );

      const account = accountResult.rows[0];
      if (!account) return null;

      let deletedTradesCount = 0;
      const accountIdentifier = account.account_identifier?.trim() || null;

      // Account identifiers are shared by imported trades, so only delete
      // trades when the caller explicitly opts in and the account has one.
      if (deleteTrades && accountIdentifier) {
        const tradeIdsResult = await client.query(
          `SELECT id
           FROM trades
           WHERE user_id = $1 AND account_identifier = $2`,
          [userId, accountIdentifier]
        );
        const tradeIds = tradeIdsResult.rows.map(row => row.id);

        if (tradeIds.length > 0) {
          await client.query(
            `DELETE FROM job_queue
             WHERE data->>'tradeId' = ANY($1::text[])
                OR (data->'tradeIds' ?| $1::text[])`,
            [tradeIds]
          );

          const deletedTradesResult = await client.query(
            `DELETE FROM trades
             WHERE id = ANY($1::uuid[]) AND user_id = $2
             RETURNING id`,
            [tradeIds, userId]
          );
          deletedTradesCount = deletedTradesResult.rowCount;
        }
      }

      await client.query(
        `DELETE FROM user_accounts
         WHERE id = $1 AND user_id = $2`,
        [accountId, userId]
      );

      return {
        id: account.id,
        accountIdentifier,
        deletedTradesCount
      };
    });
  }

  /**
   * Add a transaction (deposit/withdrawal)
   */
  static async addTransaction(userId, accountId, transactionData) {
    const {
      transactionType,
      amount,
      transactionDate,
      description,
      sourceType = 'manual',
      sourceReferenceId = null,
      approvedAt = null
    } = transactionData;

    // Verify account belongs to user
    const account = await this.findById(accountId, userId);
    if (!account) {
      throw new Error('Account not found');
    }

    const query = `
      INSERT INTO account_transactions (
        user_id, account_id, transaction_type, amount, transaction_date, description,
        source_type, source_reference_id, approved_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *
    `;

    const result = await db.query(query, [
      userId,
      accountId,
      transactionType,
      amount,
      transactionDate,
      description || null,
      sourceType,
      sourceReferenceId,
      approvedAt
    ]);

    console.log(`[ACCOUNTS] Added ${transactionType} of $${amount} for account ${accountId}`);
    return result.rows[0];
  }

  /**
   * Get transactions for an account
   */
  static async getTransactions(userId, accountId, options = {}) {
    const { startDate, endDate, limit = 100 } = options;

    let query = `
      SELECT at.*, ua.account_name
      FROM account_transactions at
      JOIN user_accounts ua ON at.account_id = ua.id
      WHERE at.user_id = $1 AND at.account_id = $2
    `;

    const values = [userId, accountId];
    let paramCount = 3;

    if (startDate) {
      query += ` AND at.transaction_date >= $${paramCount}`;
      values.push(startDate);
      paramCount++;
    }

    if (endDate) {
      query += ` AND at.transaction_date <= $${paramCount}`;
      values.push(endDate);
      paramCount++;
    }

    query += ` ORDER BY at.transaction_date DESC, at.created_at DESC LIMIT $${paramCount}`;
    values.push(limit);

    const result = await db.query(query, values);
    return result.rows;
  }

  /**
   * Update a transaction
   */
  static async updateTransaction(transactionId, userId, updates) {
    const fields = [];
    const values = [];
    let paramCount = 1;

    const fieldMap = {
      transactionType: 'transaction_type',
      amount: 'amount',
      transactionDate: 'transaction_date',
      description: 'description'
    };

    Object.entries(updates).forEach(([key, value]) => {
      if (fieldMap[key] !== undefined && value !== undefined) {
        fields.push(`${fieldMap[key]} = $${paramCount}`);
        values.push(value);
        paramCount++;
      }
    });

    if (fields.length === 0) return null;

    values.push(transactionId, userId);

    const query = `
      UPDATE account_transactions
      SET ${fields.join(', ')}, updated_at = CURRENT_TIMESTAMP
      WHERE id = $${paramCount} AND user_id = $${paramCount + 1} AND source_type = 'manual'
      RETURNING *
    `;

    const result = await db.query(query, values);
    return result.rows[0];
  }

  /**
   * Delete a transaction
   */
  static async deleteTransaction(transactionId, userId) {
    const query = `
      DELETE FROM account_transactions
      WHERE id = $1 AND user_id = $2
      RETURNING id, source_type, source_reference_id
    `;

    const result = await db.query(query, [transactionId, userId]);
    return result.rows[0];
  }

  /**
   * Calculate daily cashflow for an account
   *
   * Cashflow logic:
   * - Inflow: LONG exits (sales) + SHORT entries (short sales) + Deposits
   * - Outflow: LONG entries (purchases) + SHORT exits (covers) + Withdrawals + Fees
   * - Net: Inflow - Outflow
   * - Balance: Running balance starting from initial_balance
   * - Futures: commissions at entry, realized settlement and remaining costs
   *   at exit. Contract notional is exposure, not a cash purchase or sale.
   * - Explicitly simulated trades do not move account cash.
   */
  static async getCashflow(userId, accountId, options = {}) {
    const { startDate, endDate } = options;

    // Get account details
    const account = await this.findById(accountId, userId);
    if (!account) return null;

    // Determine effective date range
    const effectiveStartDate = startDate || account.initial_balance_date;
    const effectiveEndDate = endDate || new Date().toISOString().split('T')[0];

    // Build the cashflow query
    // This query calculates daily cash movements from trades and transactions
    // NOTE: For options, we multiply by contract_size (typically 100) to get actual cash value
    //
    // IMPORTANT: Cashflow must be attributed to the DATE the cash actually moved:
    // - Entry cash flows (LONG buy outflow, SHORT sell inflow) use entry_time date
    // - Exit cash flows (LONG sell inflow, SHORT cover outflow) use exit_time date
    //
    // Commission handling - SEPARATED from trade values to match broker statements:
    // - Trade values are calculated as NET values (after commission) to match broker statements
    // - For inflows (SHORT entry, LONG exit): commission REDUCES the inflow
    // - For outflows (LONG entry, SHORT exit): commission INCREASES the outflow
    // - Rebates (negative commissions) have the opposite effect
    // - This matches how broker statements show net cash movements per transaction
    const query = `
      WITH futures_trades AS (
        SELECT *,
          ${futuresEntryCommissionSql} AS opening_commission,
          ${futuresExitCommissionSql} AS closing_commission,
          ${futuresGrossPnlSql} AS gross_pnl
        FROM trades
        WHERE user_id = $1
          AND instrument_type = 'future'
          AND COALESCE(is_simulated, false) = false
          AND entry_price IS NOT NULL
          AND (
            ($2::varchar IS NOT NULL AND account_identifier = $2)
            OR ($2::varchar IS NULL AND (account_identifier IS NULL OR account_identifier = ''))
          )
      ),
      futures_cashflows AS (
        SELECT DATE(COALESCE(entry_time, trade_date)) AS date,
          GREATEST(-opening_commission, 0) AS trade_inflow,
          GREATEST(opening_commission, 0) AS trade_outflow,
          opening_commission AS fees
        FROM futures_trades
        WHERE DATE(COALESCE(entry_time, trade_date)) BETWEEN $3 AND $4
        UNION ALL
        SELECT DATE(exit_time) AS date,
          GREATEST(gross_pnl - closing_commission - COALESCE(fees, 0), 0) AS trade_inflow,
          GREATEST(-(gross_pnl - closing_commission - COALESCE(fees, 0)), 0) AS trade_outflow,
          closing_commission + COALESCE(fees, 0) AS fees
        FROM futures_trades
        WHERE exit_time IS NOT NULL AND exit_price IS NOT NULL
          AND DATE(exit_time) BETWEEN $3 AND $4
      ),
      entry_cashflows AS (
        -- Cash flows that happen on ENTRY date (when trade is opened)
        -- Track trade values and commissions separately by trade direction
        -- Commission is separated into fees (positive) and rebates (negative) BY TRADE TYPE
        SELECT
          DATE(COALESCE(entry_time, trade_date)) as date,
          -- SHORT entry inflow: raw trade value only
          COALESCE(SUM(
            CASE
              WHEN side IN ('short', 'sell') AND entry_price IS NOT NULL
                THEN (entry_price * quantity * (
                  CASE
                    WHEN instrument_type = 'option' THEN COALESCE(contract_size, 100)
                    WHEN instrument_type = 'future' THEN COALESCE(point_value, 1)
                    ELSE 1
                  END
                ))
              ELSE 0
            END
          ), 0) as trade_inflow,
          -- LONG entry outflow: raw trade value only
          COALESCE(SUM(
            CASE
              WHEN side IN ('long', 'buy') AND entry_price IS NOT NULL
                THEN (entry_price * quantity * (
                  CASE
                    WHEN instrument_type = 'option' THEN COALESCE(contract_size, 100)
                    WHEN instrument_type = 'future' THEN COALESCE(point_value, 1)
                    ELSE 1
                  END
                ))
              ELSE 0
            END
          ), 0) as trade_outflow,
          -- Fees from SHORT entries (reduce inflow) - positive commission values
          COALESCE(SUM(
            CASE
              WHEN side IN ('short', 'sell') THEN
                CASE
                  WHEN COALESCE(entry_commission, 0) != 0
                    THEN GREATEST(0, entry_commission)
                  WHEN COALESCE(commission, 0) > 0
                    THEN commission / 2.0
                  ELSE 0
                END
              ELSE 0
            END
          ), 0) as inflow_fees,
          -- Rebates from SHORT entries (add to inflow) - negative commission values as positive
          COALESCE(SUM(
            CASE
              WHEN side IN ('short', 'sell') THEN
                CASE
                  WHEN COALESCE(entry_commission, 0) != 0
                    THEN ABS(LEAST(0, entry_commission))
                  WHEN COALESCE(commission, 0) < 0
                    THEN ABS(commission / 2.0)
                  ELSE 0
                END
              ELSE 0
            END
          ), 0) as inflow_rebates,
          -- Fees from LONG entries (add to outflow) - positive commission values
          COALESCE(SUM(
            CASE
              WHEN side IN ('long', 'buy') THEN
                CASE
                  WHEN COALESCE(entry_commission, 0) != 0
                    THEN GREATEST(0, entry_commission)
                  WHEN COALESCE(commission, 0) > 0
                    THEN commission / 2.0
                  ELSE 0
                END
              ELSE 0
            END
          ), 0) as outflow_fees,
          -- Rebates from LONG entries (reduce outflow) - negative commission values as positive
          COALESCE(SUM(
            CASE
              WHEN side IN ('long', 'buy') THEN
                CASE
                  WHEN COALESCE(entry_commission, 0) != 0
                    THEN ABS(LEAST(0, entry_commission))
                  WHEN COALESCE(commission, 0) < 0
                    THEN ABS(commission / 2.0)
                  ELSE 0
                END
              ELSE 0
            END
          ), 0) as outflow_rebates
        FROM trades
        WHERE user_id = $1
          AND COALESCE(instrument_type, 'stock') != 'future'
          AND COALESCE(is_simulated, false) = false
          AND (
            ($2::varchar IS NOT NULL AND account_identifier = $2)
            OR ($2::varchar IS NULL AND (account_identifier IS NULL OR account_identifier = ''))
          )
          AND DATE(COALESCE(entry_time, trade_date)) >= $3
          AND DATE(COALESCE(entry_time, trade_date)) <= $4
        GROUP BY DATE(COALESCE(entry_time, trade_date))
      ),
      exit_cashflows AS (
        -- Cash flows that happen on EXIT date (when trade is closed)
        -- LONG exit: Inflow (selling shares) - commission reduces inflow
        -- SHORT exit: Outflow (covering short) - commission increases outflow
        SELECT
          DATE(exit_time) as date,
          -- LONG exit inflow: raw trade value only
          COALESCE(SUM(
            CASE
              WHEN side IN ('long', 'buy') AND exit_price IS NOT NULL AND exit_time IS NOT NULL
                THEN (exit_price * quantity * (
                  CASE
                    WHEN instrument_type = 'option' THEN COALESCE(contract_size, 100)
                    WHEN instrument_type = 'future' THEN COALESCE(point_value, 1)
                    ELSE 1
                  END
                ))
              ELSE 0
            END
          ), 0) as trade_inflow,
          -- SHORT exit outflow: raw trade value only
          COALESCE(SUM(
            CASE
              WHEN side IN ('short', 'sell') AND exit_price IS NOT NULL AND exit_time IS NOT NULL
                THEN (exit_price * quantity * (
                  CASE
                    WHEN instrument_type = 'option' THEN COALESCE(contract_size, 100)
                    WHEN instrument_type = 'future' THEN COALESCE(point_value, 1)
                    ELSE 1
                  END
                ))
              ELSE 0
            END
          ), 0) as trade_outflow,
          -- Fees from LONG exits (reduce inflow) - positive commission values
          COALESCE(SUM(
            CASE
              WHEN side IN ('long', 'buy') AND exit_time IS NOT NULL THEN
                CASE
                  WHEN COALESCE(exit_commission, 0) != 0 THEN GREATEST(0, exit_commission)
                  WHEN COALESCE(entry_commission, 0) != 0 THEN GREATEST(0, COALESCE(commission, 0) - entry_commission)
                  WHEN COALESCE(commission, 0) > 0 THEN commission / 2.0
                  ELSE 0
                END
              ELSE 0
            END
          ), 0) as inflow_fees,
          -- Rebates from LONG exits (add to inflow)
          COALESCE(SUM(
            CASE
              WHEN side IN ('long', 'buy') AND exit_time IS NOT NULL THEN
                CASE
                  WHEN COALESCE(exit_commission, 0) != 0 THEN ABS(LEAST(0, exit_commission))
                  WHEN COALESCE(entry_commission, 0) != 0 THEN ABS(LEAST(0, COALESCE(commission, 0) - entry_commission))
                  WHEN COALESCE(commission, 0) < 0 THEN ABS(commission / 2.0)
                  ELSE 0
                END
              ELSE 0
            END
          ), 0) as inflow_rebates,
          -- Fees from SHORT exits (add to outflow) - positive commission values
          COALESCE(SUM(
            CASE
              WHEN side IN ('short', 'sell') AND exit_time IS NOT NULL THEN
                CASE
                  WHEN COALESCE(exit_commission, 0) != 0 THEN GREATEST(0, exit_commission)
                  WHEN COALESCE(entry_commission, 0) != 0 THEN GREATEST(0, COALESCE(commission, 0) - entry_commission)
                  WHEN COALESCE(commission, 0) > 0 THEN commission / 2.0
                  ELSE 0
                END
              ELSE 0
            END
          ), 0) as outflow_fees,
          -- Rebates from SHORT exits (reduce outflow)
          COALESCE(SUM(
            CASE
              WHEN side IN ('short', 'sell') AND exit_time IS NOT NULL THEN
                CASE
                  WHEN COALESCE(exit_commission, 0) != 0 THEN ABS(LEAST(0, exit_commission))
                  WHEN COALESCE(entry_commission, 0) != 0 THEN ABS(LEAST(0, COALESCE(commission, 0) - entry_commission))
                  WHEN COALESCE(commission, 0) < 0 THEN ABS(commission / 2.0)
                  ELSE 0
                END
              ELSE 0
            END
          ), 0) as outflow_rebates,
          -- Separate fees field (always positive = outflow)
          COALESCE(SUM(COALESCE(fees, 0)), 0) as other_fees
        FROM trades
        WHERE user_id = $1
          AND COALESCE(instrument_type, 'stock') != 'future'
          AND COALESCE(is_simulated, false) = false
          AND (
            ($2::varchar IS NOT NULL AND account_identifier = $2)
            OR ($2::varchar IS NULL AND (account_identifier IS NULL OR account_identifier = ''))
          )
          AND exit_time IS NOT NULL
          AND DATE(exit_time) >= $3
          AND DATE(exit_time) <= $4
        GROUP BY DATE(exit_time)
      ),
      daily_security_cashflows AS (
        -- Combine entry and exit cashflows by date
        -- Commission handling: NET approach to match broker statements
        -- - Fees reduce inflows or increase outflows for the same transaction type
        -- - Rebates increase inflows or reduce outflows
        SELECT
          date,
          -- Net inflows: trade value - fees + rebates
          GREATEST(0, SUM(trade_inflow) - SUM(inflow_fees) + SUM(inflow_rebates)) as trade_inflow,
          -- Net outflows: trade value + fees - rebates + other fees
          GREATEST(0, SUM(trade_outflow) + SUM(outflow_fees) - SUM(outflow_rebates) + SUM(COALESCE(other_fees, 0))) as trade_outflow,
          -- Track total fees for display
          SUM(inflow_fees) - SUM(inflow_rebates) + SUM(outflow_fees) - SUM(outflow_rebates) + SUM(COALESCE(other_fees, 0)) as fees
        FROM (
          SELECT date, trade_inflow, trade_outflow, inflow_fees, inflow_rebates, outflow_fees, outflow_rebates, 0::numeric as other_fees FROM entry_cashflows
          UNION ALL
          SELECT date, trade_inflow, trade_outflow, inflow_fees, inflow_rebates, outflow_fees, outflow_rebates, other_fees FROM exit_cashflows
        ) combined
        GROUP BY date
      ),
      daily_trades AS (
        SELECT date, SUM(trade_inflow) AS trade_inflow,
          SUM(trade_outflow) AS trade_outflow, SUM(fees) AS fees
        FROM (
          SELECT date, trade_inflow, trade_outflow, fees FROM daily_security_cashflows
          UNION ALL
          SELECT date, trade_inflow, trade_outflow, fees FROM futures_cashflows
        ) combined
        GROUP BY date
      ),
      daily_transactions AS (
        SELECT
          transaction_date as date,
          COALESCE(SUM(CASE WHEN transaction_type = 'deposit' THEN amount ELSE 0 END), 0) as deposits,
          COALESCE(SUM(CASE WHEN transaction_type = 'withdrawal' THEN amount ELSE 0 END), 0) as withdrawals
        FROM account_transactions
        WHERE user_id = $1
          AND account_id = $5
          AND transaction_date >= $3
          AND transaction_date <= $4
        GROUP BY transaction_date
      ),
      all_dates AS (
        SELECT date FROM daily_trades
        UNION
        SELECT date FROM daily_transactions
      )
      SELECT
        ad.date,
        COALESCE(dt.trade_inflow, 0) as trade_inflow,
        COALESCE(dt.trade_outflow, 0) as trade_outflow,
        COALESCE(dt.fees, 0) as fees,
        COALESCE(dtx.deposits, 0) as deposits,
        COALESCE(dtx.withdrawals, 0) as withdrawals,
        (COALESCE(dt.trade_inflow, 0) + COALESCE(dtx.deposits, 0)) as inflow,
        (COALESCE(dt.trade_outflow, 0) + COALESCE(dtx.withdrawals, 0)) as outflow,
        (
          (COALESCE(dt.trade_inflow, 0) + COALESCE(dtx.deposits, 0)) -
          (COALESCE(dt.trade_outflow, 0) + COALESCE(dtx.withdrawals, 0))
        ) as net
      FROM all_dates ad
      LEFT JOIN daily_trades dt ON ad.date = dt.date
      LEFT JOIN daily_transactions dtx ON ad.date = dtx.date
      ORDER BY ad.date ASC
    `;

    const result = await db.query(query, [
      userId,
      account.account_identifier,
      effectiveStartDate,
      effectiveEndDate,
      accountId
    ]);

    // Calculate YTD deposits and withdrawals (always for current year, independent of filter)
    const currentYear = new Date().getFullYear();
    const ytdStartDate = `${currentYear}-01-01`;
    const ytdEndDate = new Date().toISOString().split('T')[0];

    const ytdQuery = `
      SELECT
        COALESCE(SUM(CASE WHEN transaction_type = 'deposit' THEN amount ELSE 0 END), 0) as ytd_deposits,
        COALESCE(SUM(CASE WHEN transaction_type = 'withdrawal' THEN amount ELSE 0 END), 0) as ytd_withdrawals
      FROM account_transactions
      WHERE user_id = $1
        AND account_id = $2
        AND transaction_date >= $3
        AND transaction_date <= $4
    `;

    const ytdResult = await db.query(ytdQuery, [userId, accountId, ytdStartDate, ytdEndDate]);
    const ytdData = ytdResult.rows[0] || { ytd_deposits: 0, ytd_withdrawals: 0 };

    // Calculate running balance
    let runningBalance = parseFloat(account.initial_balance) || 0;
    const cashflowData = result.rows.map(row => {
      const net = parseFloat(row.net) || 0;
      runningBalance += net;

      return {
        date: row.date,
        tradeInflow: parseFloat(row.trade_inflow) || 0,
        tradeOutflow: parseFloat(row.trade_outflow) || 0,
        fees: parseFloat(row.fees) || 0,
        deposits: parseFloat(row.deposits) || 0,
        withdrawals: parseFloat(row.withdrawals) || 0,
        inflow: parseFloat(row.inflow) || 0,
        outflow: parseFloat(row.outflow) || 0,
        net: net,
        balance: runningBalance
      };
    });

    // Calculate summary statistics
    const summary = {
      initialBalance: parseFloat(account.initial_balance) || 0,
      currentBalance: runningBalance,
      totalInflow: cashflowData.reduce((sum, d) => sum + d.inflow, 0),
      totalOutflow: cashflowData.reduce((sum, d) => sum + d.outflow, 0),
      totalDeposits: cashflowData.reduce((sum, d) => sum + d.deposits, 0),
      totalWithdrawals: cashflowData.reduce((sum, d) => sum + d.withdrawals, 0),
      totalFees: cashflowData.reduce((sum, d) => sum + d.fees, 0),
      totalTradeInflow: cashflowData.reduce((sum, d) => sum + d.tradeInflow, 0),
      totalTradeOutflow: cashflowData.reduce((sum, d) => sum + d.tradeOutflow, 0),
      tradingDays: cashflowData.length,
      ytdDeposits: parseFloat(ytdData.ytd_deposits) || 0,
      ytdWithdrawals: parseFloat(ytdData.ytd_withdrawals) || 0
    };

    return {
      account: {
        id: account.id,
        accountName: account.account_name,
        accountIdentifier: account.account_identifier,
        broker: account.broker,
        initialBalance: parseFloat(account.initial_balance),
        initialBalanceDate: account.initial_balance_date,
        isPrimary: account.is_primary
      },
      cashflow: cashflowData,
      summary
    };
  }

  /**
   * Itemized breakdown of what drove a single day's inflow/outflow: the trade
   * entries/exits that moved cash on that date plus any deposits/withdrawals.
   *
   * Mirrors getCashflow's attribution exactly so the items line up with the
   * daily row: ENTRY cash is dated by entry_time (LONG buy = outflow, SHORT
   * sell = inflow) and EXIT cash by exit_time (LONG sell = inflow, SHORT cover
   * = outflow). Futures have zero entry value and settle realized P&L at exit;
   * other amounts are gross trade value (price x qty x multiplier).
   * commission is returned alongside for context but not netted in here — the
   * authoritative net/fees for the day come from getCashflow.
   */
  static async getDayActivity(userId, accountId, date) {
    const account = await this.findById(accountId, userId);
    if (!account) return null;

    const multiplierExpr = `(
      CASE
        WHEN instrument_type = 'option' THEN COALESCE(contract_size, 100)
        WHEN instrument_type = 'future' THEN COALESCE(point_value, 1)
        ELSE 1
      END
    )`;

    const accountMatch = `(
      ($2::varchar IS NOT NULL AND account_identifier = $2)
      OR ($2::varchar IS NULL AND (account_identifier IS NULL OR account_identifier = ''))
    )`;

    const tradesQuery = `
      SELECT * FROM (
        SELECT
          id, symbol, side, instrument_type, quantity, pnl,
          'entry' AS event_type,
          COALESCE(entry_time, trade_date::timestamp) AS event_time,
          entry_price AS price,
          CASE WHEN instrument_type = 'future' THEN 0
            ELSE entry_price * quantity * ${multiplierExpr} END AS gross_amount,
          CASE WHEN instrument_type = 'future' THEN
            CASE WHEN (${futuresEntryCommissionSql}) < 0 THEN 'inflow' ELSE 'outflow' END
            WHEN side IN ('short', 'sell') THEN 'inflow' ELSE 'outflow' END AS direction,
          CASE WHEN instrument_type = 'future' THEN ${futuresEntryCommissionSql}
            ELSE COALESCE(entry_commission, 0) END AS commission
        FROM trades
        WHERE user_id = $1
          AND ${accountMatch}
          AND COALESCE(is_simulated, false) = false
          AND entry_price IS NOT NULL
          AND DATE(COALESCE(entry_time, trade_date)) = $3
        UNION ALL
        SELECT
          id, symbol, side, instrument_type, quantity, pnl,
          'exit' AS event_type,
          exit_time AS event_time,
          exit_price AS price,
          CASE WHEN instrument_type = 'future' THEN ABS(${futuresGrossPnlSql})
            ELSE exit_price * quantity * ${multiplierExpr} END AS gross_amount,
          CASE WHEN instrument_type = 'future' THEN
            CASE WHEN (${futuresGrossPnlSql}) >= 0 THEN 'inflow' ELSE 'outflow' END
            WHEN side IN ('long', 'buy') THEN 'inflow' ELSE 'outflow' END AS direction,
          CASE WHEN instrument_type = 'future' THEN ${futuresExitCommissionSql}
            ELSE COALESCE(exit_commission, 0) END AS commission
        FROM trades
        WHERE user_id = $1
          AND ${accountMatch}
          AND COALESCE(is_simulated, false) = false
          AND exit_time IS NOT NULL
          AND exit_price IS NOT NULL
          AND DATE(exit_time) = $3
      ) events
      ORDER BY event_time ASC, symbol ASC
    `;

    const transactionsQuery = `
      SELECT id, transaction_type, amount, description, source_type
      FROM account_transactions
      WHERE user_id = $1
        AND account_id = $2
        AND transaction_date = $3
      ORDER BY created_at ASC
    `;

    const [tradesResult, transactionsResult] = await Promise.all([
      db.query(tradesQuery, [userId, account.account_identifier, date]),
      db.query(transactionsQuery, [userId, accountId, date])
    ]);

    return {
      date,
      trades: tradesResult.rows.map(row => ({
        id: row.id,
        symbol: row.symbol,
        side: row.side,
        instrumentType: row.instrument_type,
        quantity: parseFloat(row.quantity),
        eventType: row.event_type,
        eventTime: row.event_time,
        price: row.price !== null ? parseFloat(row.price) : null,
        grossAmount: parseFloat(row.gross_amount) || 0,
        direction: row.direction,
        commission: parseFloat(row.commission) || 0,
        pnl: row.pnl !== null && row.pnl !== undefined ? parseFloat(row.pnl) : null
      })),
      transactions: transactionsResult.rows.map(tx => ({
        id: tx.id,
        transactionType: tx.transaction_type,
        amount: parseFloat(tx.amount) || 0,
        description: tx.description,
        sourceType: tx.source_type
      }))
    };
  }
}

module.exports = Account;
