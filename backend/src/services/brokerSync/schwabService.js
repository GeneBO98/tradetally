/**
 * Schwab API Integration Service
 * Fetches trade data from Charles Schwab using their Developer API
 *
 * API Documentation: https://developer.schwab.com
 *
 * Note: Schwab requires:
 * 1. Developer account registration at developer.schwab.com
 * 2. App approval (can take a few days)
 * 3. Think or Swim enabled account
 * 4. Manual re-authentication every 7 days (refresh token limitation)
 */

const { normalizePositionQuantity, addQuantity, quantitiesMatch } = require('../../utils/tradeQuantity');
const { realTradeSql } = require('../../utils/sampleDataSql');
const axios = require('axios');
const Trade = require('../../models/Trade');
const BrokerConnection = require('../../models/BrokerConnection');
const AnalyticsCache = require('../analyticsCache');
const OptionStrategyGroupingService = require('../optionStrategyGroupingService');
const BrokerTradeExclusions = require('../brokerTradeExclusions');
const { executionIdentityMatches } = require('../../utils/csv/dedup');
const db = require('../../config/database');

// 8 alphanumerics + check digit; matches the pattern Trade.create uses to
// queue CUSIP resolution.
const CUSIP_PATTERN = /^[A-Z0-9]{8}[0-9]$/;

const SCHWAB_API_BASE = 'https://api.schwabapi.com/trader/v1';
const BrokerReauthNotificationService = require('./brokerReauthNotificationService');
const TOKEN_REFRESH_BUFFER = 5 * 60 * 1000; // Refresh 5 minutes before expiration

class SchwabService {
  /**
   * Redact account number for privacy - show only last 4 characters
   * @param {string} accountNumber - Full account number
   * @returns {string} - Redacted account number (e.g., "****1234")
   */
  redactAccountNumber(accountNumber) {
    if (!accountNumber) return null;
    const str = String(accountNumber);
    if (str.length <= 4) return str;
    return '****' + str.slice(-4);
  }

  /**
   * Extract date string (YYYY-MM-DD) from various date formats
   * Handles Date objects, ISO strings, date-only strings, and edge cases
   * @param {Date|string|any} dateValue - The date value to extract from
   * @returns {string|null} - Date string in YYYY-MM-DD format, or null if invalid
   */
  _extractDateString(dateValue) {
    if (!dateValue) return null;

    // Handle Date objects
    if (dateValue instanceof Date) {
      return dateValue.toISOString().split('T')[0];
    }

    // Convert to string and handle various formats
    const str = String(dateValue);

    // ISO format: 2025-01-30T10:00:00Z
    if (str.includes('T')) {
      return str.split('T')[0];
    }

    // Date-only format: 2025-01-30
    if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
      return str.slice(0, 10);
    }

    // Try to parse as date
    const parsed = new Date(str);
    if (!isNaN(parsed.getTime())) {
      return parsed.toISOString().split('T')[0];
    }

    return null;
  }

  /**
   * Schwab transactions can include both `time` and `tradeDate`. Some responses
   * only provide a date-like `tradeDate`, which is not precise enough for FIFO
   * matching intraday partial exits. Prefer whichever field contains an actual
   * intraday time so buys and sells are processed in execution order.
   */
  _getTransactionTime(tx) {
    const candidates = [tx.time, tx.tradeDate].filter(Boolean);
    const precise = candidates.find(value => this._hasIntradayTime(value));
    return precise || candidates[0] || null;
  }

  _hasIntradayTime(value) {
    if (!value) return false;

    if (value instanceof Date) {
      return value.getUTCHours() !== 0 ||
        value.getUTCMinutes() !== 0 ||
        value.getUTCSeconds() !== 0 ||
        value.getUTCMilliseconds() !== 0;
    }

    const str = String(value);
    const match = str.match(/T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/);
    if (!match) return false;

    const [, hours, minutes, seconds, milliseconds = '0'] = match;
    return Number(hours) !== 0 ||
      Number(minutes) !== 0 ||
      Number(seconds) !== 0 ||
      Number(milliseconds) !== 0;
  }

  _getTimeValue(value) {
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? time : null;
  }

  _compareTransactionsForMatching(a, b) {
    const aTime = this._getTimeValue(a.time);
    const bTime = this._getTimeValue(b.time);

    if (aTime !== null && bTime !== null && aTime !== bTime) {
      return aTime - bTime;
    }

    if (aTime !== null && bTime === null) return -1;
    if (aTime === null && bTime !== null) return 1;

    // If Schwab only gave date-level timestamps, process openings before
    // closings so same-day scale-outs are not treated as unmatched short sales.
    const effectRank = { OPENING: 0, CLOSING: 1 };
    const aRank = effectRank[a.positionEffect] ?? 2;
    const bRank = effectRank[b.positionEffect] ?? 2;
    if (aRank !== bRank) {
      return aRank - bRank;
    }

    return String(a.orderId || '').localeCompare(String(b.orderId || ''));
  }

  _getPositionKey(tx) {
    const accountIdentifier = tx.accountIdentifier || 'default';
    return JSON.stringify([accountIdentifier, this._instrumentIdentifier(tx)]);
  }

  /**
   * Options are keyed by contract terms rather than Schwab's padded OCC
   * symbol, so a lot rebuilt from a stored row (which keeps the underlying
   * ticker as its symbol) lines up with the broker's closing fill.
   */
  _instrumentIdentifier(tx) {
    if (tx.instrumentType === 'option' && tx.underlyingSymbol && tx.expirationDate &&
        tx.optionType && tx.strikePrice !== null && tx.strikePrice !== undefined &&
        Number.isFinite(Number(tx.strikePrice))) {
      return [
        'OPTION',
        String(tx.underlyingSymbol).toUpperCase(),
        this._extractDateString(tx.expirationDate),
        String(tx.optionType).toLowerCase(),
        Number(tx.strikePrice)
      ].join('|');
    }
    return tx.matchingSymbol || tx.symbol;
  }

  _parseSchwabOptionSymbol(symbol) {
    if (!symbol) return null;

    const normalized = String(symbol).toUpperCase().replace(/\s+/g, ' ').trim();
    const compact = normalized.replace(/\s+/g, '');
    const match = normalized.match(/^([A-Z]{1,6})\s+(\d{6})([CP])(\d{8})$/) ||
      compact.match(/^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/);

    if (!match) return null;

    const [, underlyingSymbol, expiry, type, strike] = match;
    const year = 2000 + parseInt(expiry.slice(0, 2), 10);
    const month = parseInt(expiry.slice(2, 4), 10);
    const day = parseInt(expiry.slice(4, 6), 10);

    if (month < 1 || month > 12 || day < 1 || day > 31) {
      return null;
    }

    return {
      underlyingSymbol,
      expirationDate: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      optionType: type === 'C' ? 'call' : 'put',
      strikePrice: parseInt(strike, 10) / 1000,
      contractSize: 100
    };
  }

  /**
   * Check if tokens need refresh and refresh if necessary
   * @param {object} connection - BrokerConnection with credentials
   * @returns {Promise<{accessToken: string, needsReauth: boolean}>}
   */
  async ensureValidToken(connection) {
    // Handle missing or invalid expiration date
    if (!connection.schwabTokenExpiresAt) {
      console.log('[SCHWAB] No token expiration date, attempting refresh...');
      try {
        const newTokens = await this.refreshAccessToken(connection.schwabRefreshToken);
        await BrokerConnection.updateSchwabTokens(
          connection.id,
          newTokens.accessToken,
          newTokens.refreshToken,
          newTokens.expiresAt
        );
        return { accessToken: newTokens.accessToken, needsReauth: false };
      } catch (error) {
        console.error('[SCHWAB] Token refresh failed:', error.message);
        await BrokerReauthNotificationService.markRequired(connection, 'Charles Schwab');
        return { accessToken: null, needsReauth: true };
      }
    }

    const expiresAt = new Date(connection.schwabTokenExpiresAt);
    const now = new Date();

    // Check if expiration date is invalid
    if (isNaN(expiresAt.getTime())) {
      console.log('[SCHWAB] Invalid token expiration date, attempting refresh...');
      try {
        const newTokens = await this.refreshAccessToken(connection.schwabRefreshToken);
        await BrokerConnection.updateSchwabTokens(
          connection.id,
          newTokens.accessToken,
          newTokens.refreshToken,
          newTokens.expiresAt
        );
        return { accessToken: newTokens.accessToken, needsReauth: false };
      } catch (error) {
        console.error('[SCHWAB] Token refresh failed:', error.message);
        await BrokerReauthNotificationService.markRequired(connection, 'Charles Schwab');
        return { accessToken: null, needsReauth: true };
      }
    }

    // Check if token is expired or about to expire
    if (expiresAt.getTime() - now.getTime() < TOKEN_REFRESH_BUFFER) {
      console.log('[SCHWAB] Token expired or expiring soon, refreshing...');

      try {
        const newTokens = await this.refreshAccessToken(connection.schwabRefreshToken);

        // Update connection with new tokens
        await BrokerConnection.updateSchwabTokens(
          connection.id,
          newTokens.accessToken,
          newTokens.refreshToken,
          newTokens.expiresAt
        );

        return { accessToken: newTokens.accessToken, needsReauth: false };
      } catch (error) {
        // Refresh token likely expired (7 day limit)
        console.error('[SCHWAB] Token refresh failed:', error.message);
        await BrokerReauthNotificationService.markRequired(connection, 'Charles Schwab');
        return { accessToken: null, needsReauth: true };
      }
    }

    return { accessToken: connection.schwabAccessToken, needsReauth: false };
  }

  /**
   * Refresh the access token using the refresh token
   * @param {string} refreshToken - Current refresh token
   * @returns {Promise<{accessToken: string, refreshToken: string, expiresAt: Date}>}
   */
  async refreshAccessToken(refreshToken) {
    console.log('[SCHWAB] Refreshing access token...');

    const response = await axios.post(
      'https://api.schwabapi.com/v1/oauth/token',
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken
      }),
      {
        auth: {
          username: process.env.SCHWAB_CLIENT_ID,
          password: process.env.SCHWAB_CLIENT_SECRET
        },
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      }
    );

    const { access_token, refresh_token, expires_in } = response.data;
    const expiresAt = new Date(Date.now() + expires_in * 1000);

    console.log('[SCHWAB] Token refreshed successfully');

    return {
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresAt
    };
  }

  /**
   * Get encrypted account numbers (required for all account-specific API calls)
   * @param {string} accessToken - Valid access token
   * @returns {Promise<Array<{accountNumber: string, hashValue: string}>>}
   */
  async getAccountNumbers(accessToken) {
    console.log('[SCHWAB] Fetching encrypted account numbers...');

    const response = await axios.get(
      `${SCHWAB_API_BASE}/accounts/accountNumbers`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      }
    );

    console.log(`[SCHWAB] Found ${response.data?.length || 0} accounts`);
    return response.data || [];
  }

  /**
   * Get account information
   * @param {string} accessToken - Valid access token
   * @returns {Promise<object>}
   */
  async getAccounts(accessToken) {
    console.log('[SCHWAB] Fetching accounts...');

    const response = await axios.get(
      `${SCHWAB_API_BASE}/accounts`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      }
    );

    return response.data;
  }

  /**
   * Get transactions for an account
   * Fetches year by year going backwards until 2 consecutive empty years or 25 years max
   * @param {string} accessToken - Valid access token
   * @param {string} accountHash - Encrypted account hash value
   * @param {string} startDate - Start date (YYYY-MM-DD format) - if provided, uses fixed range
   * @param {string} endDate - End date (YYYY-MM-DD format)
   * @returns {Promise<Array>}
   */
  async getTransactions(accessToken, accountHash, startDate, endDate) {
    console.log(`[SCHWAB] Account hash: ${accountHash?.substring(0, 10)}...`);

    // If specific date range provided, use that with chunking
    if (startDate) {
      return this.getTransactionsForRange(accessToken, accountHash, startDate, endDate);
    }

    // Otherwise, fetch all history by going backwards year by year
    return this.getTransactionsAllHistory(accessToken, accountHash);
  }

  /**
   * Fetch all transaction history by going backwards year by year
   * Stops after 2 consecutive years with no data or 25 years max
   */
  async getTransactionsAllHistory(accessToken, accountHash) {
    const allTransactions = [];
    const maxYears = 25;
    let consecutiveEmptyYears = 0;
    let hadFetchError = false;
    const today = new Date();

    for (let yearOffset = 0; yearOffset < maxYears; yearOffset++) {
      // Calculate year range (going backwards)
      const yearEnd = new Date(today);
      yearEnd.setFullYear(yearEnd.getFullYear() - yearOffset);

      const yearStart = new Date(yearEnd);
      yearStart.setFullYear(yearStart.getFullYear() - 1);
      yearStart.setDate(yearStart.getDate() + 1); // Day after to avoid overlap

      const startStr = yearStart.toISOString().split('T')[0];
      const endStr = yearEnd.toISOString().split('T')[0];

      console.log(`[SCHWAB] Fetching year ${yearOffset + 1}: ${startStr} to ${endStr}...`);

      try {
        const response = await axios.get(
          `${SCHWAB_API_BASE}/accounts/${accountHash}/transactions`,
          {
            params: {
              types: 'TRADE',
              startDate: this.formatDateForApi(startStr),
              endDate: this.formatDateForApi(endStr, true)
            },
            headers: {
              Authorization: `Bearer ${accessToken}`
            }
          }
        );

        const count = response.data?.length || 0;
        console.log(`[SCHWAB] Year ${yearOffset + 1}: ${count} transactions`);

        if (count === 0) {
          consecutiveEmptyYears++;
          if (consecutiveEmptyYears >= 2) {
            console.log(`[SCHWAB] 2 consecutive empty years - stopping search`);
            break;
          }
        } else {
          consecutiveEmptyYears = 0;
          allTransactions.push(...response.data);
        }
      } catch (error) {
        // If we get an error (like "no data available"), treat as empty year
        console.error(`[SCHWAB] Year ${yearOffset + 1} fetch error:`, error.response?.data?.message || error.message);
        hadFetchError = true;
        consecutiveEmptyYears++;
        if (consecutiveEmptyYears >= 2) {
          console.log(`[SCHWAB] 2 consecutive empty/error years - stopping search`);
          break;
        }
      }
    }

    console.log(`[SCHWAB] Total fetched for account: ${allTransactions.length} transactions`);
    // A year that failed leaves a hole in the history, so callers must not
    // treat a fill missing from this result as gone at the broker.
    if (hadFetchError) {
      Object.defineProperty(allTransactions, 'incomplete', { value: true });
    }
    return allTransactions;
  }

  /**
   * Fetch transactions for a specific date range (with chunking for ranges > 1 year)
   */
  async getTransactionsForRange(accessToken, accountHash, startDate, endDate) {
    const end = endDate || new Date().toISOString().split('T')[0];
    const chunks = this.getDateChunks(startDate, end);
    let allTransactions = [];

    for (const chunk of chunks) {
      console.log(`[SCHWAB] Fetching transactions from ${chunk.start} to ${chunk.end}...`);

      try {
        const response = await axios.get(
          `${SCHWAB_API_BASE}/accounts/${accountHash}/transactions`,
          {
            params: {
              types: 'TRADE',
              startDate: this.formatDateForApi(chunk.start),
              endDate: this.formatDateForApi(chunk.end, true)
            },
            headers: {
              Authorization: `Bearer ${accessToken}`
            }
          }
        );

        const count = response.data?.length || 0;
        console.log(`[SCHWAB] Fetched ${count} transactions for this period`);
        allTransactions = allTransactions.concat(response.data || []);
      } catch (error) {
        console.error('[SCHWAB] Transaction fetch error:', error.response?.status || error.message);
        throw error;
      }
    }

    return allTransactions;
  }

  /**
   * Split date range into chunks of max 1 year each (Schwab API limit)
   */
  getDateChunks(startDate, endDate) {
    const chunks = [];
    const start = new Date(startDate);
    const end = new Date(endDate);
    const maxDays = 364;

    let chunkStart = new Date(start);

    while (chunkStart <= end) {
      let chunkEnd = new Date(chunkStart);
      chunkEnd.setDate(chunkEnd.getDate() + maxDays);

      if (chunkEnd > end) {
        chunkEnd = end;
      }

      chunks.push({
        start: chunkStart.toISOString().split('T')[0],
        end: chunkEnd.toISOString().split('T')[0]
      });

      chunkStart = new Date(chunkEnd);
      chunkStart.setDate(chunkStart.getDate() + 1);
    }

    return chunks;
  }

  /**
   * Format date for Schwab API (requires full ISO-8601 with milliseconds)
   * @param {string} dateStr - Date string (YYYY-MM-DD or ISO format)
   * @returns {string} - Formatted date string
   */
  formatDateForApi(dateStr, endOfDay = false) {
    // If already in full ISO format, return as is
    if (dateStr.includes('T') && dateStr.includes('Z')) {
      return dateStr;
    }

    // Convert YYYY-MM-DD to full ISO-8601 format
    const time = endOfDay ? 'T23:59:59.000Z' : 'T00:00:00.000Z';
    const date = new Date(dateStr + time);
    return date.toISOString();
  }

  /**
   * Parse Schwab transactions into TradeTally trade format
   * Matches opening and closing transactions to create complete trades
   * @param {Array} transactions - Raw Schwab transactions
   * @returns {Array} - Parsed trades (matched with entry and exit)
   */
  parseTransactions(transactions, options = {}) {
    // A multi-leg order (a vertical spread) can carry every leg in one
    // transaction, so each security transfer item becomes its own fill.
    const parsedByTransaction = transactions.map(tx => ({ tx, legs: this.parseTransactionLegs(tx) }));
    const validTransactions = this._collapseRepeatedOrderLegs(parsedByTransaction);

    console.log(`[SCHWAB] Found ${validTransactions.length} valid trade transactions`);

    // Open lots stored by an earlier sync whose opening fill is outside this
    // fetch window. Without them a close inside the window has nothing to
    // match and lands as a standalone close-only trade.
    const seeded = this._seedStoredOpenLots(options.storedOpenRows || [], validTransactions, options.coverage);
    if (seeded.length > 0) {
      console.log(`[SCHWAB] Seeded ${seeded.length} stored open lots from earlier syncs`);
      validTransactions.push(...seeded);
    }

    // Sort by time (oldest first for FIFO matching)
    validTransactions.sort((a, b) => this._compareTransactionsForMatching(a, b));

    // Match opening and closing transactions using FIFO
    const trades = this.matchTransactions(validTransactions);

    console.log(`[SCHWAB] Matched into ${trades.length} complete trades`);

    return trades;
  }

  _legSignature(leg) {
    return [leg.matchingSymbol, leg.positionEffect || '', leg.side, leg.quantity, leg.price].join('|');
  }

  /**
   * Schwab can report a multi-leg order as one transaction per leg where
   * every transaction lists all of the order's legs. Reading only the first
   * leg of each turned a spread close (sell .35 / buy .07) into two identical
   * sells at .35, and reading every leg of each would double the order. When
   * all of an order's transactions list the same legs and there is one
   * transaction per leg, keep each leg once and pool the order's costs.
   */
  _collapseRepeatedOrderLegs(parsedByTransaction) {
    const groups = new Map();
    const ungrouped = [];
    for (const entry of parsedByTransaction) {
      if (entry.legs.length === 0) continue;
      const orderId = entry.tx.orderId;
      if (orderId === undefined || orderId === null || orderId === '') {
        ungrouped.push(entry);
        continue;
      }
      const key = `${entry.tx._accountIdentifier || ''}|${orderId}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }

    const legs = ungrouped.flatMap(entry => entry.legs);
    for (const entries of groups.values()) {
      const signatures = entries.map(entry => entry.legs.map(leg => this._legSignature(leg)).sort().join(';'));
      const legCount = entries[0].legs.length;
      const repeated = entries.length > 1 && legCount > 1 && entries.length === legCount &&
        signatures.every(signature => signature === signatures[0]);
      if (!repeated) {
        legs.push(...entries.flatMap(entry => entry.legs));
        continue;
      }

      const sum = field => entries.reduce((total, entry) => total + entry.legs.reduce((legTotal, leg) => legTotal + (Number(leg[field]) || 0), 0), 0);
      const hasNetAmount = entries.some(entry => entry.tx.netAmount !== undefined && entry.tx.netAmount !== null);
      const totals = {
        commission: sum('commission'),
        fees: sum('fees'),
        netAmount: hasNetAmount
          ? entries.reduce((total, entry) => total + (Number(entry.tx.netAmount) || 0), 0)
          : entries[0].tx.netAmount
      };
      const kept = entries[0].legs.map(leg => ({ ...leg }));
      this._apportionLegCosts(kept, totals);
      console.log(`[SCHWAB] Order ${entries[0].tx.orderId}: ${entries.length} transactions repeat the same ${legCount} legs; keeping each leg once`);
      legs.push(...kept);
    }
    return legs;
  }

  /** Split an order's commission, fees and net amount across its legs by notional. */
  _apportionLegCosts(legs, totals) {
    const weights = legs.map(leg =>
      Math.abs(leg.price * leg.quantity * (leg.instrumentType === 'option' ? 100 : 1)));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    legs.forEach((leg, index) => {
      const share = legs.length === 1 ? 1 : (totalWeight > 0 ? weights[index] / totalWeight : 1 / legs.length);
      leg.commission = totals.commission * share;
      leg.fees = totals.fees * share;
      leg.netAmount = totals.netAmount === undefined || totals.netAmount === null
        ? totals.netAmount
        : (legs.length === 1 ? totals.netAmount : totals.netAmount * share);
    });
  }

  /**
   * Turn this connection's stored open rows into OPENING fills for the FIFO
   * matcher, but only when the opening order is not already in the fetched
   * window (that would double the lot). Rows a user partly closed by hand or
   * that carry no broker order IDs are left alone.
   */
  _seedStoredOpenLots(storedOpenRows, fetchedTransactions, coverage = null) {
    const fetchedOpenings = new Set(fetchedTransactions
      .filter(tx => tx.positionEffect === 'OPENING' && tx.orderId)
      .map(tx => `${this._getPositionKey(tx)}|${tx.orderId}`));
    const seeded = [];

    for (const row of storedOpenRows) {
      let executions = row.executions;
      if (typeof executions === 'string') {
        try { executions = JSON.parse(executions); } catch { executions = []; }
      }
      if (!Array.isArray(executions) || executions.length === 0) continue;
      const entries = executions.filter(execution =>
        execution.type === 'entry' && this._executionOrderId(execution) && execution.datetime);
      const exits = executions.filter(execution => execution.type === 'exit');
      if (entries.length + exits.length !== executions.length) continue;
      // A lot the user closed by hand is seeded too, so its broker close
      // finds it and is recognised as already recorded. Only whole hand
      // closes qualify: a partly hand-closed open row is ambiguous.
      if (exits.length > 0) {
        if (exits.some(execution => this._executionOrderId(execution))) continue;
        if (this._isOpenRow(row)) continue;
        const exitQuantity = exits.reduce((sum, execution) => addQuantity(sum, execution.quantity), 0);
        if (normalizePositionQuantity(exitQuantity) !== normalizePositionQuantity(row.quantity)) continue;
        // Only when the hand close falls inside this fetch: a lot whose broker
        // close predates the window would otherwise sit in the queue and
        // swallow a later close of the same contract. A day of slack covers
        // hand-typed times.
        const window = coverage?.get?.(row.account_identifier);
        const latestExit = Math.max(...exits.map(execution => new Date(execution.datetime).getTime()));
        if (!window || !Number.isFinite(latestExit) || latestExit < window.from - 24 * 60 * 60 * 1000) continue;
      }
      const entryQuantity = entries.reduce((sum, execution) => addQuantity(sum, execution.quantity), 0);
      if (normalizePositionQuantity(entryQuantity) !== normalizePositionQuantity(row.quantity)) continue;

      const instrumentType = row.instrument_type || 'stock';
      const lots = entries.map(execution => {
        const time = new Date(execution.datetime);
        if (Number.isNaN(time.getTime())) return null;
        return {
          symbol: String(row.symbol).toUpperCase(),
          side: row.side,
          quantity: Number(execution.quantity),
          price: Number(execution.price),
          time: time.toISOString(),
          matchingSymbol: String(row.symbol).toUpperCase(),
          positionEffect: 'OPENING',
          commission: Number(execution.commission) || 0,
          fees: Number(execution.fees) || 0,
          netAmount: null,
          instrumentType,
          optionType: row.option_type || null,
          strikePrice: row.strike_price != null ? Number(row.strike_price) : null,
          expirationDate: row.expiration_date ? this._extractDateString(row.expiration_date) : null,
          underlyingSymbol: instrumentType === 'option' ? (row.underlying_symbol || row.symbol) : null,
          cusip: null,
          orderId: String(execution.orderId ?? execution.order_id),
          accountIdentifier: row.account_identifier || undefined,
          seeded: true
        };
      });
      if (lots.some(lot => !lot || !(lot.quantity > 0) || !(lot.price > 0))) continue;
      if (lots.some(lot => fetchedOpenings.has(`${this._getPositionKey(lot)}|${lot.orderId}`))) continue;
      seeded.push(...lots);
    }
    return seeded;
  }

  /**
   * Match opening and closing transactions into complete trades using FIFO
   * Works across days - open Monday, close Tuesday = one complete trade
   * Then groups fills from the same exit order without merging separate sales
   */
  matchTransactions(transactions) {
    const rawTrades = [];
    // Track open positions by account and instrument. A Schwab login can expose
    // multiple accounts that hold the same symbol, so symbol-only FIFO matching
    // can incorrectly consume an IRA lot for a taxable-account sale (or vice
    // versa).
    const openPositions = {};
    // Track round-trip IDs per account/instrument - increments each time that
    // specific account position goes flat and then re-opens.
    const roundTripCounters = {};

    // Sort all transactions by time
    const sorted = [...transactions].sort((a, b) => this._compareTransactionsForMatching(a, b));

    // Debug: Log position effects we're seeing
    const effectCounts = {};
    for (const tx of sorted) {
      const effect = tx.positionEffect || 'UNKNOWN';
      effectCounts[effect] = (effectCounts[effect] || 0) + 1;
    }
    console.log('[SCHWAB] Position effects found:', effectCounts);

    for (const tx of sorted) {
      const symbol = tx.symbol;
      const positionKey = this._getPositionKey(tx);

      // Handle transactions without positionEffect - try to infer from context
      let positionEffect = tx.positionEffect;
      if (!positionEffect) {
        // For TOS trades that might not have positionEffect, try to infer it
        // If we have open positions for this symbol, assume it's closing
        // Otherwise, assume it's opening
        console.log(`[SCHWAB] Transaction without positionEffect: ${symbol} qty=${tx.quantity} price=${tx.price} - attempting to infer`);

        if (openPositions[positionKey] && openPositions[positionKey].length > 0) {
          positionEffect = 'CLOSING';
          console.log(`[SCHWAB] Inferred as CLOSING (found open positions)`);
        } else {
          positionEffect = 'OPENING';
          console.log(`[SCHWAB] Inferred as OPENING (no open positions)`);
        }
      }

      if (positionEffect === 'OPENING') {
        // Add to open positions queue
        if (!openPositions[positionKey]) {
          openPositions[positionKey] = [];
        }
        // If position was flat (empty queue), this starts a new round-trip
        if (openPositions[positionKey].length === 0) {
          roundTripCounters[positionKey] = (roundTripCounters[positionKey] || 0) + 1;
        }
        openPositions[positionKey].push({
          symbol,
          qty: tx.quantity,
          price: tx.price,
          time: tx.time,
          commission: tx.commission || 0,
          fees: tx.fees || 0,
          side: tx.side,
          instrumentType: tx.instrumentType,
          optionType: tx.optionType,
          strikePrice: tx.strikePrice,
          expirationDate: tx.expirationDate,
          underlyingSymbol: tx.underlyingSymbol,
          matchingSymbol: tx.matchingSymbol,
          cusip: tx.cusip,
          orderId: tx.orderId,
          accountIdentifier: tx.accountIdentifier,
          roundTripId: roundTripCounters[positionKey],
          seeded: tx.seeded === true,
          originalQty: tx.quantity
        });
      } else if (positionEffect === 'CLOSING') {
        // Match against open positions using FIFO
        let remainingCloseQty = tx.quantity;

        while (remainingCloseQty > 0 && openPositions[positionKey] && openPositions[positionKey].length > 0) {
          const openPos = openPositions[positionKey][0];
          const matchQty = Math.min(remainingCloseQty, openPos.qty);

          // Prorate the entry-side costs for this slice and consume them from
          // the lot. Prorating against the remaining qty without decrementing
          // the costs over-counted entry commission on partial exits (a 50/50
          // split of a 100-share lot attributed 0.5 + 1.0 = 1.5x the actual).
          const entryCommission = openPos.qty > 0 ? (openPos.commission || 0) * matchQty / openPos.qty : 0;
          const entryFees = openPos.qty > 0 ? (openPos.fees || 0) * matchQty / openPos.qty : 0;

          // Create matched trade
          const pnl = this.calculatePnL(openPos.price, tx.price, matchQty, openPos.side, openPos.instrumentType);

          rawTrades.push({
            symbol,
            side: openPos.side,
            quantity: matchQty,
            entryPrice: openPos.price,
            exitPrice: tx.price,
            entryTime: openPos.time,
            exitTime: tx.time,
            tradeDate: tx.time.split('T')[0], // Use exit date as trade date
            commission: entryCommission + (tx.commission * matchQty / tx.quantity || 0),
            fees: entryFees + (tx.fees * matchQty / tx.quantity || 0),
            pnl,
            broker: 'schwab',
            instrumentType: openPos.instrumentType,
            optionType: openPos.optionType,
            strikePrice: openPos.strikePrice,
            expirationDate: openPos.expirationDate,
            underlyingSymbol: openPos.underlyingSymbol,
            matchingSymbol: openPos.matchingSymbol,
            cusip: openPos.cusip,
            accountIdentifier: openPos.accountIdentifier,
            roundTripId: openPos.roundTripId,
            executionData: [
              {
                datetime: openPos.time,
                price: openPos.price,
                quantity: matchQty,
                side: openPos.side,
                action: openPos.side === 'long' ? 'buy' : 'sell',
                type: 'entry',
                orderId: openPos.orderId
              },
              {
                datetime: tx.time,
                price: tx.price,
                quantity: matchQty,
                side: tx.side,
                // Schwab's amount sign is not a reliable fill direction for
                // option legs, so state the action from the position being
                // closed instead of leaving the P&L engine to guess from side.
                action: openPos.side === 'long' ? 'sell' : 'buy',
                type: 'exit',
                orderId: tx.orderId
              }
            ]
          });

          remainingCloseQty = addQuantity(remainingCloseQty, -matchQty);
          openPos.qty = addQuantity(openPos.qty, -matchQty);
          openPos.commission = Math.max(0, (openPos.commission || 0) - entryCommission);
          openPos.fees = Math.max(0, (openPos.fees || 0) - entryFees);

          if (openPos.qty <= 0) {
            openPositions[positionKey].shift();
          }
        }

        // Whatever the in-window lots could not absorb was opened before the
        // sync window (or added by hand). It used to be dropped on the floor,
        // so a 100-share sale against a 70-share synced lot lost 30 shares.
        // Keep it as a closed trade with an unknown entry, prorating the
        // exit-side costs and Schwab's net amount to the unmatched slice.
        if (remainingCloseQty > 0) {
          const share = tx.quantity > 0 ? remainingCloseQty / tx.quantity : 1;
          // tx.side is the fill direction (a sell maps to 'short'); the trade
          // records the position that fill closed, which is the opposite.
          const closedSide = tx.side === 'short' ? 'long' : 'short';
          rawTrades.push({
            symbol,
            side: closedSide,
            quantity: remainingCloseQty,
            entryPrice: null,
            exitPrice: tx.price,
            entryTime: null,
            exitTime: tx.time,
            tradeDate: tx.time.split('T')[0],
            commission: (tx.commission || 0) * share,
            fees: (tx.fees || 0) * share,
            pnl: tx.netAmount != null ? tx.netAmount * share : null,
            broker: 'schwab',
            instrumentType: tx.instrumentType,
            optionType: tx.optionType,
            strikePrice: tx.strikePrice,
            expirationDate: tx.expirationDate,
            underlyingSymbol: tx.underlyingSymbol,
            matchingSymbol: tx.matchingSymbol,
            cusip: tx.cusip,
            accountIdentifier: tx.accountIdentifier,
            roundTripId: 0, // No matching open - unique round-trip
            executionData: [{
              datetime: tx.time,
              price: tx.price,
              quantity: remainingCloseQty,
              side: tx.side,
              action: closedSide === 'long' ? 'sell' : 'buy',
              type: 'exit',
              orderId: tx.orderId
            }]
          });
        }
      }
    }

    // Add remaining open positions as open trades
    for (const [positionKey, positions] of Object.entries(openPositions)) {
      for (const pos of positions) {
        // A stored lot nothing closed is already in the database as is.
        if (pos.seeded && quantitiesMatch(pos.qty, pos.originalQty)) continue;
        if (pos.qty > 0) {
          console.log(`[SCHWAB] Remaining open position: ${positionKey} qty=${pos.qty} side=${pos.side} time=${pos.time}`);
          rawTrades.push({
            symbol: pos.symbol,
            side: pos.side,
            quantity: pos.qty,
            entryPrice: pos.price,
            exitPrice: null,
            entryTime: pos.time,
            exitTime: null,
            tradeDate: pos.time.split('T')[0],
            commission: pos.commission,
            fees: pos.fees,
            pnl: null,
            broker: 'schwab',
            instrumentType: pos.instrumentType,
            optionType: pos.optionType,
            strikePrice: pos.strikePrice,
            expirationDate: pos.expirationDate,
            underlyingSymbol: pos.underlyingSymbol,
            matchingSymbol: pos.matchingSymbol,
            cusip: pos.cusip,
            accountIdentifier: pos.accountIdentifier,
            roundTripId: pos.roundTripId,
            executionData: [{
              datetime: pos.time,
              price: pos.price,
              quantity: pos.qty,
              side: pos.side,
              action: pos.side === 'long' ? 'buy' : 'sell',
              type: 'entry',
              orderId: pos.orderId
            }]
          });
        }
      }
    }

    // Log raw trades before grouping
    console.log(`[SCHWAB] Raw matched trades: ${rawTrades.length}`);

    // Group trades by symbol and trade date (exit date for closed, entry date for open)
    const trades = this.groupTrades(rawTrades);

    // Log summary
    const closedTrades = trades.filter(t => t.exitPrice !== null).length;
    const openTrades = trades.filter(t => t.exitPrice === null).length;
    console.log(`[SCHWAB] After grouping: ${trades.length} trades (${closedTrades} closed, ${openTrades} open)`);

    return trades;
  }

  /**
   * Group fills from the same exit order into one closed trade
   * Uses weighted average prices for entries and exits
   */
  groupTrades(rawTrades) {
    const groupedMap = new Map();

    for (const trade of rawTrades) {
      // Keep accounts and round trips separate even when the symbol and date match.
      const instrumentKey = trade.instrumentType === 'option'
        ? [
            trade.matchingSymbol || trade.symbol,
            trade.expirationDate || '',
            trade.optionType || '',
            trade.strikePrice ?? ''
          ].join('|')
        : (trade.matchingSymbol || trade.symbol);
      // A partial sale is its own closed trade. Keep fills from the same sell
      // order together, but do not merge separate sell orders or a remaining
      // open lot into the first closed trade.
      const exitExecution = trade.executionData?.find(execution => execution.type === 'exit');
      const exitGroup = trade.exitPrice === null
        ? 'open'
        : `exit:${exitExecution?.orderId || exitExecution?.datetime || trade.exitTime}`;
      const key = `${instrumentKey}|${trade.tradeDate}|${trade.side}|${trade.accountIdentifier || 'default'}|${trade.roundTripId || 0}|${exitGroup}`;

      if (!groupedMap.has(key)) {
        groupedMap.set(key, {
          symbol: trade.symbol,
          side: trade.side,
          tradeDate: trade.tradeDate,
          broker: trade.broker,
          instrumentType: trade.instrumentType,
          optionType: trade.optionType,
          strikePrice: trade.strikePrice,
          expirationDate: trade.expirationDate,
          underlyingSymbol: trade.underlyingSymbol,
          cusip: trade.cusip,
          accountIdentifier: trade.accountIdentifier,
          // Aggregation fields
          totalQuantity: 0,
          totalEntryValue: 0,
          totalExitValue: 0,
          entryQuantity: 0,
          exitQuantity: 0,
          totalCommission: 0,
          totalFees: 0,
          totalPnL: 0,
          hasEntry: false,
          hasExit: false,
          earliestEntryTime: null,
          latestExitTime: null,
          executionData: []
        });
      }

      const group = groupedMap.get(key);

      // Aggregate quantities and values
      group.totalQuantity = addQuantity(group.totalQuantity, trade.quantity);
      group.totalCommission += trade.commission || 0;
      group.totalFees += trade.fees || 0;

      if (trade.entryPrice !== null) {
        group.totalEntryValue += trade.entryPrice * trade.quantity;
        group.entryQuantity = addQuantity(group.entryQuantity, trade.quantity);
        group.hasEntry = true;
        if (!group.earliestEntryTime || new Date(trade.entryTime) < new Date(group.earliestEntryTime)) {
          group.earliestEntryTime = trade.entryTime;
        }
      }

      if (trade.exitPrice !== null) {
        group.totalExitValue += trade.exitPrice * trade.quantity;
        group.exitQuantity = addQuantity(group.exitQuantity, trade.quantity);
        group.hasExit = true;
        if (!group.latestExitTime || new Date(trade.exitTime) > new Date(group.latestExitTime)) {
          group.latestExitTime = trade.exitTime;
        }
      }

      if (trade.pnl !== null) {
        group.totalPnL += trade.pnl;
      }

      // Merge execution data
      if (trade.executionData) {
        group.executionData.push(...trade.executionData);
      }
    }

    // Convert grouped data back to trade format
    const groupedTrades = [];
    for (const group of groupedMap.values()) {
      const entryPrice = group.hasEntry ? Math.round((group.totalEntryValue / group.entryQuantity) * 10000) / 10000 : null;
      const exitPrice = group.hasExit ? Math.round((group.totalExitValue / group.exitQuantity) * 10000) / 10000 : null;

      // Recalculate P&L if we have both entry and exit
      let pnl = group.totalPnL;
      if (group.hasEntry && group.hasExit && entryPrice && exitPrice) {
        pnl = this.calculatePnL(entryPrice, exitPrice, group.totalQuantity, group.side, group.instrumentType);
      }

      groupedTrades.push({
        symbol: group.symbol,
        side: group.side,
        quantity: group.totalQuantity,
        entryPrice,
        exitPrice,
        entryTime: group.earliestEntryTime,
        exitTime: group.latestExitTime,
        tradeDate: group.tradeDate,
        commission: Math.round(group.totalCommission * 100) / 100,
        fees: Math.round(group.totalFees * 100) / 100,
        pnl: pnl !== null ? Math.round(pnl * 100) / 100 : null,
        broker: group.broker,
        instrumentType: group.instrumentType,
        optionType: group.optionType,
        strikePrice: group.strikePrice,
        expirationDate: group.expirationDate,
        underlyingSymbol: group.underlyingSymbol,
        cusip: group.cusip,
        accountIdentifier: group.accountIdentifier,
        executionData: group.executionData
      });
    }

    return groupedTrades;
  }

  /**
   * Create a partial trade when we only have one side
   */
  createPartialTrade(tx, side) {
    if (side === 'close') {
      return {
        symbol: tx.symbol,
        side: tx.side,
        quantity: tx.quantity,
        entryPrice: null,
        exitPrice: tx.price,
        entryTime: null,
        exitTime: tx.time,
        tradeDate: tx.time.split('T')[0],
        commission: tx.commission || 0,
        fees: tx.fees || 0,
        pnl: tx.netAmount, // Use Schwab's reported P&L
        broker: 'schwab',
        instrumentType: tx.instrumentType,
        optionType: tx.optionType,
        strikePrice: tx.strikePrice,
        expirationDate: tx.expirationDate,
        underlyingSymbol: tx.underlyingSymbol,
        cusip: tx.cusip
      };
    }
    return null;
  }

  /**
   * Calculate P&L for a matched trade
   */
  calculatePnL(entryPrice, exitPrice, quantity, side, instrumentType) {
    if (!entryPrice || !exitPrice) return null;

    const multiplier = instrumentType === 'option' ? 100 : 1;
    const diff = exitPrice - entryPrice;
    const pnl = side === 'long' ? diff * quantity * multiplier : -diff * quantity * multiplier;

    return Math.round(pnl * 100) / 100;
  }

  /**
   * Parse a single Schwab transaction into structured data. Returns its first
   * security leg; parseTransactionLegs returns every leg.
   * @param {object} tx - Raw transaction from Schwab API
   * @returns {object|null} - Parsed transaction details or null if not valid
   */
  parseTransactionDetails(tx) {
    return this.parseTransactionLegs(tx)[0] || null;
  }

  /**
   * Parse every security leg of a Schwab transaction. A multi-leg option
   * order can list each leg as its own transfer item; the transaction's fee
   * items and net amount are split across the legs so totals are unchanged.
   * @param {object} tx - Raw transaction from Schwab API
   * @returns {Array} - Parsed legs (empty when the transaction is not a trade)
   */
  parseTransactionLegs(tx) {
    // Only process TRADE type transactions
    if (tx.type !== 'TRADE') {
      // Log non-TRADE transactions to help debug TOS issues
      if (tx.type && tx.transferItems?.[0]?.instrument?.symbol) {
        console.log(`[SCHWAB] Skipping non-TRADE transaction: type=${tx.type}, symbol=${tx.transferItems[0].instrument.symbol}`);
      }
      return [];
    }

    // Get the transfer items (contains instrument and trade details)
    const transferItems = tx.transferItems || [];
    if (transferItems.length === 0) {
      return [];
    }

    // Security transfer items (not fees/commissions), one per leg
    const legs = transferItems
      .filter(ti => ti.instrument && ti.instrument.assetType && !ti.feeType)
      .map(item => this._parseTransferItem(tx, item))
      .filter(Boolean);
    if (legs.length === 0) {
      return [];
    }

    // Extract commission from transferItems with feeType = COMMISSION
    let commission = 0;
    let fees = 0;
    for (const ti of transferItems) {
      if (ti.feeType === 'COMMISSION') {
        commission += Math.abs(parseFloat(ti.cost) || 0);
      } else if (ti.feeType) {
        fees += Math.abs(parseFloat(ti.cost) || 0);
      }
    }

    // Net amount from transaction (includes P&L for closing trades)
    this._apportionLegCosts(legs, { commission, fees, netAmount: tx.netAmount });
    return legs;
  }

  _parseTransferItem(tx, item) {
    const instrument = item.instrument || {};
    const assetType = instrument.assetType?.toUpperCase();

    // Only accept real tradeable securities
    // Added FUTURE to support Think Or Swim futures trades
    const validAssetTypes = ['EQUITY', 'OPTION', 'MUTUAL_FUND', 'ETF', 'INDEX', 'FUTURE', 'COLLECTIVE_INVESTMENT'];
    if (!validAssetTypes.includes(assetType)) {
      // Log what we're skipping to help debug TOS import issues
      console.log(`[SCHWAB] Skipping asset type: ${assetType} for symbol: ${instrument.symbol}`);
      // Skip currencies, cash equivalents, fees, etc.
      return null;
    }

    const rawSymbol = instrument.symbol;
    if (!rawSymbol) {
      return null;
    }
    const matchingSymbol = String(rawSymbol).toUpperCase().replace(/\s+/g, ' ').trim();

    // Skip currency symbols (but allow futures symbols like /ES, /NQ that TOS uses)
    if (matchingSymbol.startsWith('CURRENCY_') || matchingSymbol === 'USD' || matchingSymbol === 'CASH') {
      return null;
    }

    // Log TOS futures symbols for debugging (they typically start with /)
    if (matchingSymbol.startsWith('/')) {
      console.log(`[SCHWAB] Processing TOS futures symbol: ${matchingSymbol}`);
    }

    // Get price and quantity
    const price = parseFloat(item.price) || 0;
    const amount = parseFloat(item.amount) || 0;

    // Skip if no price or quantity (not a real trade)
    if (price === 0 || amount === 0) {
      return null;
    }

    // Side is the fill direction, from the amount sign:
    // OPENING with positive amount = buy/long entry
    // OPENING with negative amount = short entry
    // CLOSING with positive amount = buy to cover (closing short)
    // CLOSING with negative amount = sell (closing long)
    const positionEffect = item.positionEffect;
    const side = amount > 0 ? 'long' : 'short';

    // Determine instrument type
    let instrumentType = 'stock';
    let optionType = null;
    let strikePrice = null;
    let expirationDate = null;
    let underlyingSymbol = null;
    let symbol = matchingSymbol;

    if (assetType === 'OPTION') {
      instrumentType = 'option';
      const parsedOption = this._parseSchwabOptionSymbol(matchingSymbol);
      // Parse option details from instrument if available
      optionType = instrument.putCall?.toLowerCase() || parsedOption?.optionType || null;
      strikePrice = instrument.strikePrice ?? parsedOption?.strikePrice ?? null;
      expirationDate = instrument.expirationDate || parsedOption?.expirationDate || null;
      // Normalize: the open-position grouping key is built from the
      // underlying symbol, and the Schwab API's casing is not guaranteed.
      const rawUnderlying = instrument.underlyingSymbol || parsedOption?.underlyingSymbol || null;
      underlyingSymbol = rawUnderlying ? String(rawUnderlying).trim().toUpperCase() : null;
      symbol = underlyingSymbol || matchingSymbol;
    } else if (assetType === 'FUTURE') {
      instrumentType = 'future';
    }

    const quantity = Math.abs(normalizePositionQuantity(amount));
    const time = this._getTransactionTime(tx);

    // Costs and net amount are filled in by parseTransactionLegs.
    return {
      symbol,
      side,
      quantity,
      price,
      time,
      matchingSymbol,
      positionEffect, // OPENING or CLOSING
      commission: 0,
      fees: 0,
      netAmount: tx.netAmount,
      instrumentType,
      optionType,
      strikePrice,
      expirationDate,
      underlyingSymbol: instrumentType === 'option' ? underlyingSymbol : null,
      cusip: instrument.cusip,
      orderId: tx.orderId?.toString() || tx.activityId?.toString(),
      accountIdentifier: tx._accountIdentifier // Redacted account identifier (e.g., "****1234")
    };
  }

  /**
   * Sync trades from Schwab
   * @param {object} connection - BrokerConnection with credentials
   * @param {object} options - Sync options
   */
  async syncTrades(connection, options = {}) {
    const { startDate, endDate, syncLogId } = options;

    console.log(`[SCHWAB] Starting sync for connection ${connection.id}`);

    // Ensure we have a valid token
    const { accessToken, needsReauth } = await this.ensureValidToken(connection);

    if (needsReauth) {
      throw new Error('Schwab authentication expired. Please re-connect your account.');
    }

    // Update sync log status
    if (syncLogId) {
      await BrokerConnection.updateSyncLog(syncLogId, 'fetching');
    }

    // Get ALL accounts - sync everything the user has access to
    const accounts = await this.getAccountNumbers(accessToken);
    if (!accounts || accounts.length === 0) {
      throw new Error('No Schwab accounts found');
    }

    const schwabAccounts = [...new Set(
      accounts.map(account => this.redactAccountNumber(account.accountNumber)).filter(Boolean)
    )].map(accountIdentifier => ({ account_identifier: accountIdentifier }));
    await BrokerConnection.updateBrokerMetadata(connection.id, {
      schwab_accounts: schwabAccounts
    });

    const excludedAccountIdentifiers = new Set(
      Array.isArray(connection.excluded_account_identifiers)
        ? connection.excluded_account_identifiers
        : []
    );
    const includedAccounts = accounts.filter(account =>
      !excludedAccountIdentifiers.has(this.redactAccountNumber(account.accountNumber))
    );

    console.log(`[SCHWAB] Found ${accounts.length} accounts; syncing ${includedAccounts.length} and excluding ${accounts.length - includedAccounts.length}`);

    // Fetch transactions only from included accounts, tagging each with the account identifier
    let allTransactions = [];
    // Accounts whose fetch succeeded, with the earliest and latest trade time
    // seen. Stale close-only rows are only reconciled inside this coverage.
    const coverage = new Map();
    for (const account of includedAccounts) {
      const redactedAccount = this.redactAccountNumber(account.accountNumber);
      console.log(`[SCHWAB] Fetching transactions for account ${redactedAccount}...`);
      try {
        const transactions = await this.getTransactions(
          accessToken,
          account.hashValue,
          startDate,
          endDate
        );
        // Tag each transaction with the redacted account identifier
        const taggedTransactions = transactions.map(tx => ({
          ...tx,
          _accountIdentifier: redactedAccount
        }));
        console.log(`[SCHWAB] Account ${redactedAccount}: ${transactions.length} transactions`);
        allTransactions = allTransactions.concat(taggedTransactions);
        const tradeTimes = taggedTransactions
          .filter(tx => tx.type === 'TRADE')
          .map(tx => this._getTimeValue(this._getTransactionTime(tx)))
          .filter(time => time !== null);
        if (tradeTimes.length > 0 && !transactions.incomplete) {
          coverage.set(redactedAccount, { from: Math.min(...tradeTimes), to: Math.max(...tradeTimes) });
        }
      } catch (error) {
        console.error(`[SCHWAB] Failed to fetch account ${redactedAccount}:`, error.message);
        // Continue with other accounts
      }
    }

    console.log(`[SCHWAB] Total transactions fetched: ${allTransactions.length}`);

    // Update sync log status
    if (syncLogId) {
      await BrokerConnection.updateSyncLog(syncLogId, 'parsing', {
        tradesFetched: allTransactions.length
      });
    }

    // Parse transactions to trades, letting closes match lots stored by
    // earlier syncs whose opening fills fall outside this window.
    const storedOpenRows = await this.getStoredOpenRows(connection.userId, connection.id);
    const trades = this.parseTransactions(allTransactions, { storedOpenRows, coverage });
    console.log(`[SCHWAB] Parsed ${trades.length} trades from ${allTransactions.length} transactions`);

    // Log trade breakdown for debugging TOS issues
    const tradeBreakdown = {
      stocks: trades.filter(t => t.instrumentType === 'stock').length,
      options: trades.filter(t => t.instrumentType === 'option').length,
      futures: trades.filter(t => t.instrumentType === 'future').length,
      tosSymbols: trades.filter(t => t.symbol?.startsWith('/')).length,
      openTrades: trades.filter(t => !t.exitPrice).length,
      closedTrades: trades.filter(t => t.exitPrice).length
    };
    console.log(`[SCHWAB] Trade breakdown:`, tradeBreakdown);

    // Update sync log status
    if (syncLogId) {
      await BrokerConnection.updateSyncLog(syncLogId, 'importing');
    }

    // Import trades with connection ID for tracking
    const result = await this.importTrades(connection.userId, connection.id, trades, { coverage });

    console.log(`[SCHWAB] Sync complete: ${result.imported} imported, ${result.duplicates} duplicates`);

    return result;
  }

  /**
   * Import parsed trades into the database
   * @param {string} userId - User ID
   * @param {string} connectionId - Broker connection ID for tracking synced trades
   * @param {Array} trades - Parsed trades
   * @param {object} options - { coverage: Map<account, {from, to}> of fetched trade times }
   */
  async importTrades(userId, connectionId, trades, options = {}) {
    let imported = 0;
    let updated = 0;
    let skipped = 0;
    let failed = 0;
    let duplicates = 0;

    const existingTrades = await this.getExistingTrades(userId, trades);
    await this.annotateCusipAliases(userId, trades);
    const exclusions = await BrokerTradeExclusions.list(userId, { brokerType: 'schwab' });
    const connectionRows = await this.getConnectionPositionRows(userId, connectionId, trades);
    const claimed = new Set();

    // A close claims the stored open snapshot of its lot before the open
    // remainder of the same lot is considered.
    const ordered = [...trades].sort((a, b) =>
      Number(a.exitPrice === null || a.exitPrice === undefined) -
      Number(b.exitPrice === null || b.exitPrice === undefined));

    for (const tradeData of ordered) {
      try {
        // A synced trade the user deleted stays deleted.
        if (this.isExcludedTrade(tradeData, exclusions)) {
          skipped++;
          continue;
        }

        // Check for duplicates
        const isDuplicate = this.isDuplicateTrade(tradeData, existingTrades, connectionId);

        if (isDuplicate) {
          duplicates++;
          continue;
        }

        const link = this.findStoredPosition(tradeData, connectionRows, claimed);

        // The user already closed this lot by hand; a second synced close
        // would count its P&L twice.
        if (link?.type === 'manually_closed') {
          console.log(`[SCHWAB] ${tradeData.symbol}: lot already closed by hand on trade ${link.row.id}; not importing a second close`);
          duplicates++;
          continue;
        }

        // Update the stored open position in place so it keeps its id,
        // notes, tags and strategy instead of gaining a separate close.
        if (link?.type === 'attach') {
          await this.attachToStoredTrade(userId, link.row, tradeData);
          claimed.add(link.row.id);
          updated++;
          existingTrades.push(this._existingTradeShape(tradeData, connectionId));
          continue;
        }

        // Add broker connection ID to track synced trades
        tradeData.brokerConnectionId = connectionId;
        if (link?.type === 'inherit') {
          this._inheritJournalFields(tradeData, link.row);
        }

        // Create trade
        await Trade.create(userId, tradeData, {
          skipAchievements: true,
          skipApiCalls: true,
          skipOptionGrouping: true
        });

        imported++;

        // Add the newly imported trade to existingTrades to prevent duplicates within same batch
        existingTrades.push(this._existingTradeShape(tradeData, connectionId));
      } catch (error) {
        console.error(`[SCHWAB] Failed to import trade:`, error.message);
        console.error(`[SCHWAB] Trade details:`, {
          symbol: tradeData.symbol,
          quantity: tradeData.quantity,
          entryPrice: tradeData.entryPrice,
          exitPrice: tradeData.exitPrice,
          tradeDate: tradeData.tradeDate
        });
        failed++;
      }
    }

    await this.removeFullyClosedOpenSnapshots(userId, connectionId, trades);

    // Only reconcile when every incoming trade landed: a failed insert must
    // never cost the user the row it would have replaced.
    let removed = 0;
    if (failed === 0 && options.coverage) {
      removed = await this.removeStaleCloseOnlyTrades(userId, connectionId, trades, options.coverage);
    }

    if (updated > 0) {
      await db.query(`
        INSERT INTO job_queue (type, data, priority, user_id, status)
        SELECT kind, jsonb_build_object('userId', $1::text), 4, $1::uuid, 'pending'
        FROM unnest(ARRAY['mae_recalc', 'quality_backfill']) AS kind
        WHERE NOT EXISTS (
          SELECT 1 FROM job_queue WHERE type = kind AND user_id = $1::uuid AND status = 'pending'
        )
      `, [userId]);
    }

    await OptionStrategyGroupingService.rebuildUserGroupsSafe(userId, 'Schwab broker sync');
    console.log(`[SCHWAB] Invalidating analytics cache for user ${userId}`);
    await AnalyticsCache.invalidate(userId);

    // Per-row creates skip achievements; run one end-of-batch check instead
    if (imported > 0) {
      const AchievementService = require('../achievementService');
      AchievementService.checkAndAwardAchievements(userId).catch(error => {
        console.warn(`[SCHWAB] Failed to check achievements after sync for user ${userId}:`, error.message);
      });
    }

    return { imported, updated, skipped, failed, duplicates, removed };
  }

  _existingTradeShape(tradeData, connectionId) {
    return {
      symbol: tradeData.symbol,
      side: tradeData.side,
      quantity: tradeData.quantity,
      entry_price: tradeData.entryPrice,
      exit_price: tradeData.exitPrice,
      entry_time: tradeData.entryTime,
      exit_time: tradeData.exitTime,
      trade_date: tradeData.tradeDate,
      pnl: tradeData.pnl,
      executions: tradeData.executionData,
      instrument_type: tradeData.instrumentType || 'stock',
      strike_price: tradeData.strikePrice || null,
      expiration_date: tradeData.expirationDate || null,
      option_type: tradeData.optionType || null,
      underlying_symbol: tradeData.underlyingSymbol || null,
      account_identifier: tradeData.accountIdentifier || null,
      broker_connection_id: connectionId
    };
  }

  _parseExecutions(value) {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [];
  }

  _executionOrderId(execution) {
    const orderId = execution?.orderId ?? execution?.order_id;
    return orderId === undefined || orderId === null || orderId === '' ? null : String(orderId);
  }

  _isOpenRow(row) {
    return (row.exit_price === null || row.exit_price === undefined) &&
      (row.exit_time === null || row.exit_time === undefined);
  }

  /** Same account (when both know it) and the same instrument or option contract. */
  _rowMatchesTrade(row, trade) {
    const tradeAccount = trade.accountIdentifier || null;
    const rowAccount = row.account_identifier || null;
    if (tradeAccount && rowAccount && tradeAccount !== rowAccount) return false;
    if (String(row.side) !== String(trade.side)) return false;
    if (!this._tradeSymbolsMatch(trade, row)) return false;

    const tradeInstrument = trade.instrumentType || 'stock';
    if ((row.instrument_type || 'stock') !== tradeInstrument) return false;
    if (tradeInstrument !== 'option') return true;

    return Boolean(row.option_type) && Boolean(trade.optionType) &&
      String(row.option_type).toLowerCase() === String(trade.optionType).toLowerCase() &&
      row.strike_price !== null && trade.strikePrice !== null && trade.strikePrice !== undefined &&
      Math.abs(Number(row.strike_price) - Number(trade.strikePrice)) < 0.0001 &&
      this._extractDateString(row.expiration_date) === this._extractDateString(trade.expirationDate);
  }

  /**
   * Find the stored trade from this connection that holds the incoming
   * trade's opening fills (matched by broker order ID):
   * - attach: an open snapshot of the lot, to be updated in place
   * - manually_closed: the lot was closed by hand (exit fills with no broker
   *   order ID), so the synced close is already represented
   * - inherit: a snapshot this sync already attached; the incoming trade is
   *   another piece of the same lot (a partial exit or open remainder)
   */
  findStoredPosition(tradeData, rows, claimed) {
    const entryIds = new Set((tradeData.executionData || [])
      .filter(execution => execution.type === 'entry')
      .map(execution => this._executionOrderId(execution))
      .filter(Boolean));
    if (entryIds.size === 0 || !Array.isArray(rows) || rows.length === 0) return null;

    const candidates = rows.filter(row => {
      if (!this._rowMatchesTrade(row, tradeData)) return false;
      return this._parseExecutions(row.executions).some(execution =>
        execution.type === 'entry' && entryIds.has(this._executionOrderId(execution)));
    });
    if (candidates.length === 0) return null;

    const open = candidates.find(row => this._isOpenRow(row) && !claimed.has(row.id));
    if (open) return { type: 'attach', row: open };

    const isClosed = tradeData.exitPrice !== null && tradeData.exitPrice !== undefined;
    if (isClosed) {
      const manual = candidates.find(row => {
        if (this._isOpenRow(row)) return false;
        const exits = this._parseExecutions(row.executions).filter(execution => execution.type === 'exit');
        return exits.length > 0 && exits.every(execution => !this._executionOrderId(execution));
      });
      if (manual) return { type: 'manually_closed', row: manual };
    }

    const sibling = candidates.find(row => claimed.has(row.id));
    return sibling ? { type: 'inherit', row: sibling } : null;
  }

  async attachToStoredTrade(userId, row, tradeData) {
    const isClosed = tradeData.exitPrice !== null && tradeData.exitPrice !== undefined;
    // Keep what the user added to a stored fill (a per-fill stop or targets)
    // while the broker's own values (price, quantity, time, costs) win.
    const storedByOrderId = new Map();
    for (const execution of this._parseExecutions(row.executions)) {
      const orderId = this._executionOrderId(execution);
      if (orderId && execution.type) storedByOrderId.set(`${execution.type}|${orderId}`, execution);
    }
    const executions = (tradeData.executionData || []).map(execution => {
      const stored = storedByOrderId.get(`${execution.type}|${this._executionOrderId(execution)}`);
      return stored ? { ...stored, ...execution } : execution;
    });
    await Trade.update(row.id, userId, {
      quantity: tradeData.quantity,
      entryPrice: tradeData.entryPrice,
      exitPrice: isClosed ? tradeData.exitPrice : null,
      entryTime: tradeData.entryTime,
      exitTime: isClosed ? tradeData.exitTime : null,
      tradeDate: tradeData.tradeDate,
      commission: tradeData.commission,
      fees: tradeData.fees,
      executions
    }, {
      skipApiCalls: true,
      skipAchievements: true,
      skipOptionGrouping: true
    });
    // Trade.update dates a trade by its first fill; a synced Schwab close is
    // dated by its exit like every imported one, which keeps calendar P&L on
    // the close day and lets the next sync's date-ranged dedup find it.
    // The new fills change the candle window, so the derived metrics are
    // stale: NULL is the worker's recalculation marker (queued after the batch).
    await db.query(`
      UPDATE trades
      SET trade_date = COALESCE($1::date, trade_date),
          mae = NULL, mfe = NULL, post_exit_mae = NULL, post_exit_mfe = NULL,
          quality_grade = NULL, quality_score = NULL, quality_metrics = NULL
      WHERE id = $2 AND user_id = $3
    `, [tradeData.tradeDate || null, row.id, userId]);
    console.log(`[SCHWAB] Attached ${isClosed ? 'closing fills' : 'updated position'} for ${tradeData.symbol} to stored trade ${row.id}`);
  }

  /** Carry the user's journal fields onto another piece of a lot they already annotated. */
  _inheritJournalFields(tradeData, row) {
    if (!tradeData.strategy && row.manual_override && row.strategy) tradeData.strategy = row.strategy;
    if (!tradeData.setup && row.setup) tradeData.setup = row.setup;
    if ((!tradeData.tags || tradeData.tags.length === 0) && Array.isArray(row.tags) && row.tags.length > 0) {
      tradeData.tags = [...row.tags];
    }
  }

  /**
   * Whether the user deleted this synced trade. Partial exits of one lot
   * share its entry fill, so a closed trade is identified by its exit fills
   * and an open one by its entry fills (the same rule isDuplicateTrade uses);
   * matching on any shared fill would let one deleted partial block every
   * later exit of the lot. A tombstone also only matches a trade of the same
   * shape: deleting a standalone close-only row must not block that close
   * from attaching to its open position later.
   */
  isExcludedTrade(tradeData, exclusions) {
    if (!Array.isArray(exclusions) || exclusions.length === 0) return false;
    const incomingHasEntry = tradeData.entryPrice !== null && tradeData.entryPrice !== undefined;
    const incomingClosed = tradeData.exitPrice !== null && tradeData.exitPrice !== undefined;
    const identityType = incomingClosed ? 'exit' : 'entry';
    const incomingFills = (tradeData.executionData || []).filter(execution => execution.type === identityType);
    if (incomingFills.length === 0) return false;
    const symbols = new Set([tradeData.symbol, tradeData.resolvedSymbol]
      .filter(Boolean).map(symbol => String(symbol).toUpperCase()));

    return exclusions.some(exclusion => {
      const excludedHasEntry = exclusion.entry_price !== null && exclusion.entry_price !== undefined;
      if (excludedHasEntry !== incomingHasEntry) return false;
      if (!symbols.has(String(exclusion.symbol).toUpperCase())) return false;
      if (String(exclusion.side).toLowerCase() !== String(tradeData.side).toLowerCase()) return false;
      const account = tradeData.accountIdentifier || null;
      if (exclusion.account_identifier && account && exclusion.account_identifier !== account) return false;

      const excludedFills = this._parseExecutions(exclusion.executions)
        .filter(execution => execution.type === identityType);
      return incomingFills.some(incoming =>
        excludedFills.some(excluded => executionIdentityMatches(incoming, excluded)));
    });
  }

  /**
   * Rows this connection holds that may own the incoming trades' fills:
   * open snapshots to attach to and hand-closed lots to respect.
   */
  async getConnectionPositionRows(userId, connectionId, trades) {
    if (!connectionId || !Array.isArray(trades) || trades.length === 0) return [];
    const symbols = new Set();
    for (const trade of trades) {
      if (trade.symbol) symbols.add(String(trade.symbol).toUpperCase());
      if (trade.resolvedSymbol) symbols.add(String(trade.resolvedSymbol).toUpperCase());
    }
    if (symbols.size === 0) return [];

    const result = await db.query(`
      SELECT id, symbol, side, quantity, account_identifier, instrument_type,
             option_type, strike_price, expiration_date, underlying_symbol,
             entry_price, exit_price, exit_time, executions,
             strategy, setup, tags, manual_override
      FROM trades
      WHERE ${realTradeSql()} AND user_id = $1 AND broker_connection_id = $2
        AND UPPER(symbol) = ANY($3::text[])
    `, [userId, connectionId, Array.from(symbols)]);
    return result?.rows || [];
  }

  /**
   * Rows this connection stored that can seed the FIFO matcher: open lots,
   * and lots closed only by hand (no exit fill carries a broker order ID).
   */
  async getStoredOpenRows(userId, connectionId) {
    if (!connectionId) return [];
    const result = await db.query(`
      SELECT id, symbol, side, quantity, account_identifier, instrument_type,
             option_type, strike_price, expiration_date, underlying_symbol,
             exit_price, exit_time, executions
      FROM trades
      WHERE ${realTradeSql()} AND user_id = $1 AND broker_connection_id = $2
        AND entry_price IS NOT NULL
        AND jsonb_typeof(executions) = 'array'
        AND NOT jsonb_path_exists(executions,
          '$[*] ? (@.type == "exit" && (exists(@.orderId) || exists(@.order_id)))')
    `, [userId, connectionId]);
    return result?.rows || [];
  }

  _exitKeys(trade, execution) {
    const time = new Date(execution.datetime).getTime();
    const orderId = this._executionOrderId(execution);
    if (!orderId || !Number.isFinite(time)) return [];
    const account = trade.accountIdentifier ?? trade.account_identifier ?? '';
    const instrumentType = trade.instrumentType ?? trade.instrument_type ?? 'stock';
    const identifiers = new Set();
    if (instrumentType === 'option') {
      identifiers.add(this._instrumentIdentifier({
        instrumentType,
        underlyingSymbol: trade.underlyingSymbol ?? trade.underlying_symbol ?? trade.symbol,
        expirationDate: trade.expirationDate ?? trade.expiration_date,
        optionType: trade.optionType ?? trade.option_type,
        strikePrice: trade.strikePrice ?? trade.strike_price,
        matchingSymbol: trade.symbol
      }));
    } else {
      for (const symbol of [trade.symbol, trade.resolvedSymbol, trade.cusip]) {
        if (symbol) identifiers.add(String(symbol).toUpperCase());
      }
    }
    return [...identifiers].map(identifier => `${account}|${identifier}|${orderId}|${time}`);
  }

  /**
   * Close-only rows (no entry) that an earlier sync created but this sync no
   * longer produces: the close now matched its opening lot and was attached,
   * or the row came from a mis-read leg of a multi-leg order. Only rows inside
   * a cleanly fetched account window are considered, and rows the user has
   * annotated are kept.
   */
  async removeStaleCloseOnlyTrades(userId, connectionId, trades, coverage) {
    if (!coverage || coverage.size === 0) return 0;

    const produced = new Set();
    for (const trade of trades) {
      if (trade.entryPrice !== null && trade.entryPrice !== undefined) continue;
      for (const execution of trade.executionData || []) {
        if (execution.type !== 'exit') continue;
        for (const key of this._exitKeys(trade, execution)) produced.add(key);
      }
    }

    const result = await db.query(`
      SELECT id, symbol, account_identifier, instrument_type, option_type, strike_price,
             expiration_date, underlying_symbol, executions, notes, setup, tags, manual_override
      FROM trades
      WHERE ${realTradeSql()} AND user_id = $1 AND broker_connection_id = $2
        AND entry_price IS NULL AND exit_time IS NOT NULL
    `, [userId, connectionId]);

    let removed = 0;
    for (const row of result?.rows || []) {
      if ((row.notes && String(row.notes).trim()) || (row.setup && String(row.setup).trim()) ||
          (Array.isArray(row.tags) && row.tags.length > 0) || row.manual_override) {
        continue;
      }
      const window = coverage.get(row.account_identifier);
      if (!window) continue;

      const executions = this._parseExecutions(row.executions);
      if (executions.some(execution => execution.type === 'entry')) continue;
      const exits = executions.filter(execution => execution.type === 'exit');
      if (exits.length === 0) continue;

      let stale = true;
      for (const execution of exits) {
        const time = new Date(execution.datetime).getTime();
        const keys = this._exitKeys(row, execution);
        if (keys.length === 0 || time < window.from || time > window.to ||
            keys.some(key => produced.has(key))) {
          stale = false;
          break;
        }
      }
      if (!stale) continue;

      await Trade.delete(row.id, userId, { skipExclusion: true, skipOptionGrouping: true });
      removed++;
      console.log(`[SCHWAB] Removed stale close-only trade ${row.id} (${row.symbol}); the broker no longer reports it as an unmatched close`);
    }
    return removed;
  }

  /** Remove an earlier open snapshot after this sync proves its broker lot fully closed. */
  async removeFullyClosedOpenSnapshots(userId, connectionId, trades) {
    const closedQuantities = new Map();
    const stillOpen = new Set();
    const keyFor = (trade, execution) =>
      `${trade.symbol}|${trade.accountIdentifier || ''}|${execution.orderId}`;

    for (const trade of trades) {
      for (const execution of trade.executionData || []) {
        if (execution.type !== 'entry' || !execution.orderId) continue;
        const key = keyFor(trade, execution);
        if (trade.exitPrice == null) {
          stillOpen.add(key);
        } else {
          closedQuantities.set(key, addQuantity(closedQuantities.get(key) || 0, execution.quantity));
        }
      }
    }

    if (closedQuantities.size === 0) return;

    const openRows = await db.query(`
      SELECT id, symbol, account_identifier, quantity, executions, notes, setup, tags, manual_override
      FROM trades
      WHERE ${realTradeSql()} AND user_id = $1 AND broker_connection_id = $2
        AND exit_time IS NULL AND exit_price IS NULL
    `, [userId, connectionId]);

    for (const row of openRows.rows) {
      const entries = (Array.isArray(row.executions) ? row.executions : [])
        .filter(execution => execution.type === 'entry' && execution.orderId);
      // Never delete a snapshot the user has journaled on (notes, setup,
      // tags or a strategy they chose); only notes used to be checked, so
      // tags and a hand-set strategy were silently lost.
      const annotated = (row.notes && String(row.notes).trim()) || (row.setup && String(row.setup).trim()) ||
        (Array.isArray(row.tags) && row.tags.length > 0) || row.manual_override;
      if (entries.length === 0 || annotated) continue;

      const fullyClosed = entries.every(execution => {
        const key = `${row.symbol}|${row.account_identifier || ''}|${execution.orderId}`;
        return !stillOpen.has(key) &&
          (closedQuantities.get(key) || 0) >= normalizePositionQuantity(execution.quantity);
      });
      if (!fullyClosed) continue;

      // A failed closed-trade insert must never erase the open snapshot.
      const closed = await db.query(`
        SELECT COALESCE(SUM(quantity), 0) AS quantity
        FROM trades
        WHERE ${realTradeSql()} AND user_id = $1 AND broker_connection_id = $2
          AND symbol = $3 AND account_identifier IS NOT DISTINCT FROM $4
          AND exit_time IS NOT NULL AND executions @> $5::jsonb
      `, [userId, connectionId, row.symbol, row.account_identifier,
        JSON.stringify([{ type: 'entry', orderId: entries[0].orderId }])]);
      if (normalizePositionQuantity(closed.rows[0]?.quantity) < normalizePositionQuantity(row.quantity)) continue;

      await db.query(`
        DELETE FROM trades
        WHERE id = $1 AND user_id = $2 AND broker_connection_id = $3
          AND exit_time IS NULL AND exit_price IS NULL
      `, [row.id, userId, connectionId]);
      console.log(`[SCHWAB] Removed fully closed open snapshot ${row.id} (${row.symbol})`);
    }
  }

  /**
   * Get existing trades for duplicate checking
   * Fetches ALL user trades (not just Schwab) to catch CSV imports too
   */
  async getExistingTrades(userId, incomingTrades = []) {
    if (!Array.isArray(incomingTrades) || incomingTrades.length === 0) {
      return [];
    }

    const { minDate, maxDate } = this.getTradeDateRange(incomingTrades);
    const params = [userId];

    let query = `
      SELECT symbol, side, quantity, entry_price, exit_price, entry_time, exit_time,
             executions, trade_date, pnl, instrument_type, strike_price,
             expiration_date, option_type, underlying_symbol, account_identifier,
             broker_connection_id
      FROM trades
      WHERE ${realTradeSql()} AND user_id = $1
    `;

    if (minDate && maxDate) {
      params.push(minDate, maxDate);
      query += `
        AND trade_date >= $2
        AND trade_date <= $3
      `;
    }

    query += `
      ORDER BY trade_date DESC, entry_time DESC
    `;

    const result = await db.query(query, params);
    return result.rows;
  }

  /**
   * Check if trade is a duplicate
   * Matches against both broker-synced and CSV-imported trades
   */
  isDuplicateTrade(newTrade, existingTrades, connectionId = null) {
    // Guard against invalid input
    if (!newTrade || !existingTrades || !Array.isArray(existingTrades)) {
      return false;
    }

    const symbol = newTrade.symbol?.toUpperCase();
    if (!symbol) return false;

    const newTradeDate = newTrade.tradeDate;
    const newQty = parseFloat(newTrade.quantity) || 0;
    const newEntryPrice = parseFloat(newTrade.entryPrice) || 0;
    const newExitPrice = parseFloat(newTrade.exitPrice) || 0;
    const newPnL = parseFloat(newTrade.pnl) || 0;
    const newInstrumentType = newTrade.instrumentType || 'stock';
    const newAccountIdentifier = newTrade.accountIdentifier || null;
    const newIsClosed = newTrade.exitPrice !== null && newTrade.exitPrice !== undefined;

    for (const existing of existingTrades) {
      if (!this._tradeSymbolsMatch(newTrade, existing)) continue;

      // A close is never a copy of this connection's own open snapshot: the
      // snapshot is where the close gets attached. Matching them by
      // date/qty/price used to drop same-day closes and leave the lot open.
      if (connectionId && newIsClosed && existing.broker_connection_id === connectionId &&
          (existing.exit_price === null || existing.exit_price === undefined) &&
          (existing.exit_time === null || existing.exit_time === undefined)) {
        continue;
      }

      if (newAccountIdentifier && existing.account_identifier && newAccountIdentifier !== existing.account_identifier) {
        continue;
      }

      const existingInstrumentType = existing.instrument_type || 'stock';
      if (existingInstrumentType !== newInstrumentType) {
        continue;
      }

      if (newInstrumentType === 'option') {
        const optionTypeMatches = !newTrade.optionType || !existing.option_type || newTrade.optionType === existing.option_type;
        const strikeMatches = newTrade.strikePrice == null || existing.strike_price == null ||
          Math.abs(parseFloat(newTrade.strikePrice) - parseFloat(existing.strike_price)) < 0.0001;
        const expirationMatches = !newTrade.expirationDate || !existing.expiration_date ||
          this._extractDateString(newTrade.expirationDate) === this._extractDateString(existing.expiration_date);

        if (!optionTypeMatches || !strikeMatches || !expirationMatches) {
          continue;
        }
      }

      // 1. Check execution data match (by EXIT order ID + datetime) - most reliable
      // IMPORTANT: Only match on EXIT executions, not entry executions.
      // For partial exits (buy 15, sell 5, sell 10 later), all partial trades share
      // the same entry order ID but have different exit order IDs.
      // Matching on ANY execution would incorrectly flag partial exits as duplicates.
      if (newTrade.executionData?.length > 0 && existing.executions) {
        let existingExecs = existing.executions;
        if (typeof existingExecs === 'string') {
          try {
            existingExecs = JSON.parse(existingExecs);
          } catch {
            existingExecs = [];
          }
        }

        // Build a set of EXIT "orderId|datetime" combinations for the new trade
        // Only use exit executions since entry orders are shared across partial exits
        const newExitExecKeys = new Set(
          newTrade.executionData
            .filter(e => e.orderId && e.type === 'exit')
            .map(e => `${e.orderId}|${e.datetime}`)
        );

        // Check if any existing EXIT execution matches both orderId AND datetime
        const hasExitMatch = existingExecs.some(exec =>
          exec.orderId && exec.datetime && exec.type === 'exit' && newExitExecKeys.has(`${exec.orderId}|${exec.datetime}`)
        );

        if (hasExitMatch) {
          // A sale can produce a broker-matched portion and an unmatched
          // remainder with the same exit ID/time, even with equal quantities.
          // Keep those portions distinct before the price/P&L fallbacks too.
          // Manual entry fills have no broker order ID, so supplying the
          // remainder's cost basis does not change its identity on re-sync.
          const new_has_broker_entry = newTrade.executionData.some(execution =>
            execution.type === 'entry' && (execution.order_id ?? execution.orderId)
          );
          const existing_has_broker_entry = existingExecs.some(execution =>
            execution.type === 'entry' && (execution.order_id ?? execution.orderId)
          );
          if (new_has_broker_entry !== existing_has_broker_entry) {
            continue;
          }

          console.log(`[SCHWAB] Duplicate found by exit order ID + datetime: ${symbol}`);
          return true;
        }

        // Distinct broker exit IDs identify distinct sell orders even when
        // quantity, price, and P&L happen to match on the same day.
        const existingHasExitId = existingExecs.some(exec =>
          exec.orderId && exec.datetime && exec.type === 'exit'
        );
        if (newExitExecKeys.size > 0 && existingHasExitId) {
          continue;
        }
      }

      // 2. Match by date + quantity + prices (for CSV imports)
      const existingDate = this._extractDateString(existing.trade_date);

      if (existingDate === newTradeDate) {
        const existingQty = parseFloat(existing.quantity);
        const existingEntryPrice = parseFloat(existing.entry_price);
        const existingExitPrice = parseFloat(existing.exit_price);

        // Quantity must match exactly
        if (quantitiesMatch(existingQty, newQty)) {
          // Entry price within 1%
          const entryPriceMatch = !newEntryPrice || !existingEntryPrice ||
            Math.abs(existingEntryPrice - newEntryPrice) / existingEntryPrice < 0.01;

          // Exit price within 1% (if both have exit)
          const exitPriceMatch = !newExitPrice || !existingExitPrice ||
            Math.abs(existingExitPrice - newExitPrice) / existingExitPrice < 0.01;

          if (entryPriceMatch && exitPriceMatch) {
            console.log(`[SCHWAB] Duplicate found by date/qty/price: ${symbol} on ${newTradeDate}`);
            return true;
          }
        }
      }

      // 3. Match by P&L if available (strong indicator for closed trades)
      if (newPnL && existing.pnl) {
        const existingDateForPnL = this._extractDateString(existing.trade_date);
        const existingPnL = parseFloat(existing.pnl);

        // Same date, same symbol, same P&L (within $0.01)
        if (existingDateForPnL === newTradeDate && Math.abs(existingPnL - newPnL) < 0.02) {
          console.log(`[SCHWAB] Duplicate found by P&L: ${symbol} on ${newTradeDate} ($${newPnL})`);
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Schwab reports delisted equities (ATVI, acquired 2023) by CUSIP rather
   * than ticker. The first sync stores the CUSIP and the resolver later
   * renames the trade to its ticker, so on the next sync the incoming CUSIP
   * no longer equals the stored symbol and every such trade re-imports as a
   * duplicate. Attach the already-known ticker to each incoming CUSIP trade
   * so the dedup can compare like with like.
   */
  async annotateCusipAliases(userId, trades) {
    if (!Array.isArray(trades) || trades.length === 0) return new Map();

    const cusips = new Set();
    for (const trade of trades) {
      const symbol = String(trade?.symbol || '').toUpperCase();
      if (CUSIP_PATTERN.test(symbol)) cusips.add(symbol);
    }
    if (cusips.size === 0) return new Map();

    let aliases = new Map();
    try {
      // A user's own mapping wins over the shared one.
      const result = await db.query(
        `SELECT cusip, ticker
           FROM cusip_mappings
          WHERE cusip = ANY($1::text[])
            AND (user_id IS NULL OR user_id = $2)
          ORDER BY (user_id IS NOT NULL) ASC`,
        [Array.from(cusips), userId]
      );
      for (const row of result.rows) {
        if (row.ticker) aliases.set(String(row.cusip).toUpperCase(), String(row.ticker).toUpperCase());
      }
    } catch (error) {
      console.warn(`[SCHWAB] CUSIP alias lookup failed; dedup will compare raw symbols only: ${error.message}`);
      aliases = new Map();
    }

    for (const trade of trades) {
      const symbol = String(trade?.symbol || '').toUpperCase();
      const ticker = aliases.get(symbol);
      if (ticker && ticker !== symbol) trade.resolvedSymbol = ticker;
    }
    return aliases;
  }

  _tradeSymbolsMatch(newTrade, existingTrade) {
    const newSymbol = newTrade.symbol?.toUpperCase();
    const existingSymbol = existingTrade.symbol?.toUpperCase();

    if (!newSymbol || !existingSymbol) return false;
    if (existingSymbol === newSymbol) return true;

    // Same instrument under a different name: the incoming CUSIP has already
    // been resolved to the stored ticker, or the stored row still carries the
    // CUSIP that the incoming trade reports as its identifier.
    const newInstrument = newTrade.instrumentType || newTrade.instrument_type || 'stock';
    const existingInstrument = existingTrade.instrument_type || existingTrade.instrumentType || 'stock';
    if (newInstrument !== 'option' && existingInstrument !== 'option') {
      const resolved = newTrade.resolvedSymbol ? String(newTrade.resolvedSymbol).toUpperCase() : null;
      const cusip = newTrade.cusip ? String(newTrade.cusip).toUpperCase() : null;
      if (resolved && resolved === existingSymbol) return true;
      if (cusip && cusip === existingSymbol) return true;
    }

    const newInstrumentType = newTrade.instrumentType || newTrade.instrument_type || 'stock';
    const existingInstrumentType = existingTrade.instrument_type || existingTrade.instrumentType || 'stock';
    if (newInstrumentType !== 'option' || existingInstrumentType !== 'option') {
      return false;
    }

    const parsedExisting = this._parseSchwabOptionSymbol(existingSymbol);
    const parsedNew = this._parseSchwabOptionSymbol(newTrade.matchingSymbol || newTrade.symbol);
    const existingUnderlying = existingTrade.underlying_symbol || existingTrade.underlyingSymbol || parsedExisting?.underlyingSymbol || existingSymbol;
    const newUnderlying = newTrade.underlyingSymbol || newTrade.underlying_symbol || parsedNew?.underlyingSymbol || newSymbol;

    return existingUnderlying?.toUpperCase() === newUnderlying?.toUpperCase();
  }

  getTradeDateRange(trades) {
    const dateStrings = trades
      .map(trade => this._extractDateString(trade.tradeDate || trade.exitTime || trade.entryTime))
      .filter(Boolean)
      .sort();

    if (dateStrings.length === 0) {
      return { minDate: null, maxDate: null };
    }

    return {
      minDate: dateStrings[0],
      maxDate: dateStrings[dateStrings.length - 1]
    };
  }

  /**
   * Validate Schwab OAuth setup
   */
  validateConfig() {
    const required = ['SCHWAB_CLIENT_ID', 'SCHWAB_CLIENT_SECRET', 'SCHWAB_REDIRECT_URI'];
    const missing = required.filter(key => !process.env[key]);

    if (missing.length > 0) {
      return {
        valid: false,
        message: `Missing Schwab configuration: ${missing.join(', ')}`
      };
    }

    return { valid: true };
  }
}

module.exports = new SchwabService();
