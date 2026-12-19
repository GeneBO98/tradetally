/**
 * IBKR Flex Web Service Integration
 * Fetches trade data from Interactive Brokers using the Flex Query API
 *
 * API Documentation: https://www.interactivebrokers.com/docs/web-api/flex-web-service/using-flex-web-service
 */

const { normalizePositionQuantity, addQuantity, quantitiesMatch } = require('../../utils/tradeQuantity');
const { realTradeSql } = require('../../utils/sampleDataSql');
const axios = require('axios');
const crypto = require('crypto');
const { parse } = require('csv-parse/sync');
const { parseIBKRRecords } = require('../../utils/csvParser');
const { executionIdentityMatches } = require('../../utils/csv/dedup');
const { decodeIBKRFlexReport } = require('../../utils/ibkrFlexReport');
const Trade = require('../../models/Trade');
const BrokerConnection = require('../../models/BrokerConnection');
const db = require('../../config/database');
const { computeTradePnl } = require('../pnlEngine');
const { getUserTimezone } = require('../../utils/timezone');
const AnalyticsCache = require('../analyticsCache');
const OptionStrategyGroupingService = require('../optionStrategyGroupingService');
const BrokerTradeExclusions = require('../brokerTradeExclusions');
const { version: APP_VERSION } = require('../../../package.json');

const FLEX_BASE_URL = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService';
const FLEX_USER_AGENT = `TradeTally/${APP_VERSION}`;
const REPORT_REQUEST_TIMEOUT = 120000; // 2 minutes to request report
const SEND_REQUEST_MIN_INTERVAL = 6000; // Enforces both 1/sec and 10/min across a serialized token
// IBKR limits Flex requests to 10/minute per token (error 1018) and the limit
// covers GetStatement polls too, so poll no faster than every 10 seconds.
const REPORT_POLL_INTERVAL = 10000;
const REPORT_INITIAL_MAX_WAIT = 300000; // Initial 5 min poll window before extending
const REPORT_EXTENDED_MAX_WAIT = 720000; // 12 min total when first poll times out
const MAX_FLEX_OVERRIDE_DAYS = 365;
const ALL_TIME_LOOKBACK_YEARS = 10;
const SCHEDULED_OVERLAP_DAYS = 7;
const ACTIVITY_REPORT_LAG_DAYS = 1;
const MAX_ACTIVITY_REPORT_FALLBACK_DAYS = 7;
const IBKR_OPEN_POSITION_MAX_SYNTHETIC_TRADES = 50;

// Transient network errors that warrant a retry
const RETRYABLE_NETWORK_CODES = new Set(['EAI_AGAIN', 'ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNABORTED']);
// IBKR error codes that mean "try again in a moment" (per official Version 3 error code docs)
const RETRYABLE_IBKR_CODES = new Set(['1001', '1004', '1005', '1006', '1007', '1008', '1009', '1018', '1019', '1021']);

// Flex Web Service codes that mean the stored credentials can never work
// again without the user acting in IBKR (new token, fixed query ID, account
// or IP settings). Retrying these burns IBKR's failure lockout for nothing,
// so the sync marks the connection expired and notifies the owner instead.
const IBKR_CREDENTIAL_ERROR_CODES = new Set(['1010', '1011', '1012', '1013', '1014', '1015', '1016', '1020']);
const IBKR_CREDENTIAL_ERROR_PATTERNS = [
  /flex token (is|has) (invalid|expired)/i,
  /check your flex token and query id/i,
  /query is invalid/i,
  /ip restriction/i,
  /legacy flex queries/i
];

function isIBKRCredentialError(error) {
  if (!error || error.transient === true) return false;
  if (error.errorCode && IBKR_CREDENTIAL_ERROR_CODES.has(String(error.errorCode))) return true;
  const message = String(error.message || '');
  return IBKR_CREDENTIAL_ERROR_PATTERNS.some(pattern => pattern.test(message));
}

const IBKR_REAUTH_INSTRUCTIONS = 'Generate a new Flex Web Service token in IBKR (Performance & Reports > Flex Queries > Flex Web Service Configuration), set "Should Expire After" to 1 Year, then open Broker Sync in TradeTally and choose Reconnect to enter it.';

// Phrases in IBKR's <ErrorMessage> text that indicate a transient condition,
// regardless of whether the numeric ErrorCode is one we know about. IBKR
// occasionally returns codes outside the documented set with these messages.
const RETRYABLE_MESSAGE_PHRASES = [
  'try again',
  'temporary',
  'temporarily',
  'shortly',
  'please wait',
  'being generated',
  'not ready',
  'in a moment',
  'currently unavailable',
  'heavy load'
];

const OPEN_POSITION_SECTION_NAMES = new Set(['openpositions', 'openposition']);
const STOCK_ASSET_CLASSES = new Set(['stock', 'stocks', 'stk', 'equity', 'equities']);
const SELF_DESCRIBING_OPEN_POSITION_FIELDS = new Set([
  'position',
  'positionquantity',
  'openquantity'
]);
const OPEN_POSITION_COST_FIELDS = [
  'CostBasisPrice',
  'Cost Basis Price',
  'OpenPrice',
  'Open Price',
  'Average Price',
  'Avg Price',
  'Average Cost',
  'Avg Cost',
  'Cost Price'
];
const OPEN_POSITION_BASIS_FIELDS = [
  'CostBasisMoney',
  'Cost Basis Money',
  'Cost Basis',
  'CostBasis',
  'Basis'
];
const TRADE_EXECUTION_HEADER_FIELDS = new Set([
  'tradeid',
  'tradeprice',
  'buysell',
  'opencloseindicator',
  'levelofdetail',
  'datetime',
  'ordertime',
  'proceeds',
  'ibcommission',
  'realizedpl',
  'mtmpl'
]);

function shiftDateString(dateString, days) {
  const date = new Date(`${dateString}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function getDateStringInTimezone(date, timezone = 'UTC') {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(date);
    const value = type => parts.find(part => part.type === type)?.value;
    return `${value('year')}-${value('month')}-${value('day')}`;
  } catch (error) {
    console.warn(`[IBKR] Invalid reporting timezone "${timezone}"; using UTC`);
    return date.toISOString().slice(0, 10);
  }
}

function normalizeHeader(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function parseCsvLine(line) {
  try {
    const [fields] = parse(line, {
      delimiter: ',',
      relax: true,
      relax_column_count: true,
      relax_quotes: true,
      skip_empty_lines: true,
      trim: true
    });
    return fields || [];
  } catch (_) {
    return [];
  }
}

function recordFromFields(headers, fields) {
  return headers.reduce((record, header, index) => {
    record[header] = fields[index];
    return record;
  }, {});
}

function getRecordValue(record, candidates) {
  if (!record) return null;

  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(record, candidate)) {
      const value = record[candidate];
      if (value !== null && value !== undefined && String(value).trim() !== '') return value;
    }
  }

  const normalizedCandidates = new Set(candidates.map(normalizeHeader));
  for (const [key, value] of Object.entries(record)) {
    if (
      normalizedCandidates.has(normalizeHeader(key)) &&
      value !== null &&
      value !== undefined &&
      String(value).trim() !== ''
    ) {
      return value;
    }
  }

  return null;
}

function parseOpenPositionNumber(value) {
  if (value === null || value === undefined) return null;
  let cleaned = String(value).trim();
  if (!cleaned || cleaned === '-' || cleaned.toUpperCase() === 'N/A') return null;

  const parenMatch = cleaned.match(/^\((.*)\)$/);
  cleaned = cleaned
    .replace(/\$/g, '')
    .replace(/,/g, '')
    .replace(/%/g, '')
    .replace(/\u2212/g, '-');

  if (parenMatch) {
    cleaned = `-${parenMatch[1].replace(/\$/g, '').replace(/,/g, '').replace(/%/g, '')}`;
  }

  const parsed = parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

function isSelfDescribingOpenPositionHeader(fields) {
  const normalized = fields.map(normalizeHeader);
  const hasSymbol = normalized.includes('symbol');
  const hasPositionQuantity = normalized.some(field => SELF_DESCRIBING_OPEN_POSITION_FIELDS.has(field));
  const hasCostBasis = normalized.some(field => ['costbasisprice', 'costbasismoney', 'openprice', 'averageprice', 'avgprice', 'averagecost', 'avgcost'].includes(field));
  const hasTradeExecutionFields = normalized.some(field => TRADE_EXECUTION_HEADER_FIELDS.has(field));

  return hasSymbol && hasPositionQuantity && hasCostBasis && !hasTradeExecutionFields;
}

function isLikelyHeader(fields) {
  const normalized = fields.map(normalizeHeader);
  const knownHeaderFields = normalized.filter(field => [
    'clientaccountid',
    'accountalias',
    'assetclass',
    'assetcategory',
    'currencyprimary',
    'symbol',
    'tradeid',
    'levelofdetail',
    'position'
  ].includes(field));

  return knownHeaderFields.length >= 2;
}

function normalizeDateString(value) {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const isoMatch = raw.match(/\b(20\d{2}|19\d{2})-(\d{2})-(\d{2})\b/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

  const compactMatch = raw.match(/\b(20\d{2}|19\d{2})(\d{2})(\d{2})\b/);
  if (compactMatch) return `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`;

  const slashMatch = raw.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
  if (slashMatch) {
    const yearNumber = parseInt(slashMatch[3], 10);
    const year = yearNumber < 100 ? 2000 + yearNumber : yearNumber;
    return `${year}-${slashMatch[1].padStart(2, '0')}-${slashMatch[2].padStart(2, '0')}`;
  }

  return null;
}

function isRetryableErrorMessage(message) {
  if (!message) return false;
  const text = String(message).toLowerCase();
  return RETRYABLE_MESSAGE_PHRASES.some(phrase => text.includes(phrase));
}

/**
 * Build an Error annotated with the IBKR error code and a transient flag.
 * The caller (sync orchestrator) uses these to (a) save error_details and
 * (b) decide whether to schedule an auto-retry.
 */
function buildIBKRError(humanMessage, { errorCode = null, rawMessage = null, transient = false } = {}) {
  const err = new Error(humanMessage);
  err.errorCode = errorCode;
  err.rawMessage = rawMessage;
  err.transient = transient;
  return err;
}

class IBKRService {
  constructor() {
    // Keep the default array for backwards-compatible diagnostics/tests while
    // real requests use isolated state keyed by a one-way token hash.
    this.sendRequestTimestamps = [];
    this.sendRequestTimestampsByToken = new Map();
    this.sendRequestQueues = new Map();
    this.tokenOperationQueues = new Map();
  }

  getTokenKey(flexToken) {
    if (!flexToken) return '__default__';
    return crypto.createHash('sha256').update(String(flexToken)).digest('hex');
  }

  async withTokenOperation(flexToken, operation) {
    const key = this.getTokenKey(flexToken);
    const previous = this.tokenOperationQueues.get(key) || Promise.resolve();
    let release;
    const turn = new Promise(resolve => { release = resolve; });
    const queued = previous.then(() => turn);
    this.tokenOperationQueues.set(key, queued);
    await previous;
    let client = null;
    let distributedLockAcquired = false;
    try {
      client = await db.connect();
      const lockResult = await client.query(
        `SELECT pg_try_advisory_lock(hashtextextended('ibkr-token:' || $1::text, 0)) AS acquired`,
        [key]
      );
      distributedLockAcquired = Boolean(lockResult.rows[0]?.acquired);
      if (!distributedLockAcquired) {
        throw buildIBKRError('Another IBKR operation is already using this Flex Token. Please wait for it to finish.', {
          errorCode: 'IBKR_OPERATION_IN_PROGRESS',
          transient: true
        });
      }
      return await operation();
    } finally {
      try {
        if (client) {
          try {
            if (distributedLockAcquired) {
              await this.waitForTokenSendRequestCooldown(key);
              await client.query(
                `SELECT pg_advisory_unlock(hashtextextended('ibkr-token:' || $1::text, 0))`,
                [key]
              );
            }
          } finally {
            client.release();
          }
        }
      } finally {
        release();
        if (this.tokenOperationQueues.get(key) === queued) this.tokenOperationQueues.delete(key);
      }
    }
  }

  async waitForTokenSendRequestCooldown(key) {
    const timestamps = key === '__default__'
      ? this.sendRequestTimestamps
      : (this.sendRequestTimestampsByToken.get(key) || []);
    const lastTimestamp = timestamps[timestamps.length - 1];
    if (!lastTimestamp) return;
    const waitMs = Math.max(0, SEND_REQUEST_MIN_INTERVAL - (Date.now() - lastTimestamp));
    if (waitMs > 0) await this.sleep(waitMs);
  }

  async waitForSendRequestSlot(flexToken = null) {
    const key = this.getTokenKey(flexToken);
    const previous = this.sendRequestQueues.get(key) || Promise.resolve();
    let release;
    const turn = new Promise(resolve => { release = resolve; });
    const queued = previous.then(() => turn);
    this.sendRequestQueues.set(key, queued);
    await previous;

    try {
      const now = Date.now();
      let timestamps = key === '__default__'
        ? this.sendRequestTimestamps
        : (this.sendRequestTimestampsByToken.get(key) || []);
      timestamps = timestamps.filter(timestamp => now - timestamp < 60000);
      const lastTimestamp = timestamps[timestamps.length - 1] || 0;
      const minimumIntervalWait = Math.max(0, SEND_REQUEST_MIN_INTERVAL - (now - lastTimestamp));
      const minuteWait = timestamps.length >= 10
        ? Math.max(0, 60000 - (now - timestamps[0]))
        : 0;
      const waitMs = Math.max(minimumIntervalWait, minuteWait);
      if (waitMs > 0) await this.sleep(waitMs);

      const reservedTimestamp = Date.now();
      timestamps = timestamps.filter(timestamp => reservedTimestamp - timestamp < 60000);
      timestamps.push(reservedTimestamp);
      if (key === '__default__') this.sendRequestTimestamps = timestamps;
      else this.sendRequestTimestampsByToken.set(key, timestamps);
    } finally {
      release();
      if (this.sendRequestQueues.get(key) === queued) this.sendRequestQueues.delete(key);
    }
  }

  /**
   * Validate that the generated Flex report contains a Trades section and,
   * when rows expose their configured fields, all fields required by the
   * importer. Empty XML Trades sections are accepted because IBKR does not
   * emit field metadata until the section has data.
   */
  validateReportSchema(decoded, report_type = 'activity') {
    if (!decoded?.recognized || !decoded.sections?.trades) {
      return {
        valid: false,
        message: 'The Flex Query must include the Trades section. Add Trades in IBKR Flex Query configuration, then save and run the query once.',
        missingFields: ['Trades section'],
        warnings: []
      };
    }

    if (decoded.report_type && decoded.report_type !== report_type) {
      return { valid: false, message: `Expected an IBKR ${report_type === 'activity' ? 'Activity' : 'Trade Confirmation'} Flex Query. Check that the two Query IDs have not been swapped.`, missingFields: [], warnings: [] };
    }
    const headers = new Set((decoded.section_headers?.trades || []).map(normalizeHeader));
    const requiredGroups = [
      { label: 'Symbol', aliases: ['symbol'] },
      { label: 'Asset Class', aliases: ['assetclass', 'assetcategory'] },
      { label: 'Date/Time', aliases: ['datetime', 'tradedate', 'date'] },
      { label: 'Quantity', aliases: ['quantity'] },
      { label: 'Trade Price', aliases: ['tradeprice', 'price'] },
      { label: 'Buy/Sell', aliases: ['buysell', 'action', 'side'] },
      { label: 'Level of Detail', aliases: ['levelofdetail'] },
      ...(report_type === 'trade_confirmation' ? [
        { label: 'Account ID', aliases: ['account', 'accountid', 'clientaccountid'] },
        { label: 'Exec ID or Trade ID', aliases: ['execid', 'ibexecid', 'executionid', 'tradeid'] }
      ] : [])
    ];
    const missingFields = headers.size === 0
      ? []
      : requiredGroups
        .filter(group => !group.aliases.some(alias => headers.has(alias)))
        .map(group => group.label);

    if (missingFields.length > 0) {
      return {
        valid: false,
        message: 'The Flex Query Trades section is missing required fields: ' + missingFields.join(', ') + '. Add them in IBKR, save, and run the query once.',
        missingFields,
        warnings: []
      };
    }

    const warnings = [];
    if (headers.size === 0) {
      warnings.push('Trades is configured, but the generated report had no trade rows, so individual field selections could not be verified.');
    }
    if (report_type === 'activity' && !decoded.sections.open_positions) {
      warnings.push('Open Positions is not configured; execution trades will sync, but TradeTally cannot reconcile currently open stock positions from IBKR.');
    }
    return { valid: true, message: 'IBKR credentials and Flex Query schema validated successfully', missingFields: [], warnings };
  }

  async validateCredentials(flexToken, queryId, report_type = 'activity') {
    return this.withTokenOperation(flexToken, () => this.validateCredentialsUnlocked(flexToken, queryId, report_type));
  }

  async validateCredentialsUnlocked(flexToken, queryId, report_type = 'activity') {
    console.log('[IBKR] Validating credentials and generated report schema...');

    try {
      const response = await this.requestFlexReport(flexToken, queryId);
      if (!response.referenceCode) {
        return { valid: false, message: response.error || 'IBKR did not return a report reference code' };
      }

      const envelope = await this.fetchGeneratedReport(
        response.referenceCode,
        flexToken,
        response.statementUrl
      );
      const decoded = envelope?.decoded || decodeIBKRFlexReport(envelope?.content || envelope);
      const schema = this.validateReportSchema(decoded, report_type);
      if (!schema.valid) return schema;

      console.log('[IBKR] Credentials and Flex Query schema validated successfully');
      return { ...schema, format: decoded.format };
    } catch (error) {
      console.error('[IBKR] Credential validation failed:', error.message);
      return {
        valid: false,
        message: error.message,
        errorCode: error.errorCode || null,
        transient: Boolean(error.transient)
      };
    }
  }

  /**
   * Request a Flex report generation.
   *
   * Do not rapidly retry transient SendRequest failures here. IBKR counts
   * failed generation requests toward the token's failure lockout. The sync
   * orchestrator persists those failures and retries the affected window at
   * most three times, one hour apart.
   */
  async requestFlexReport(flexToken, queryId, options = {}) {
    console.log('[IBKR] Requesting Flex report...');

    const url = `${FLEX_BASE_URL}/SendRequest`;
    let params = this.buildReportRequestParams(flexToken, queryId, options);
    // A second request is only available for the documented 1003 fallback
    // from an explicit range to the saved query period. Transient failures
    // are returned immediately and must never consume this extra attempt.
    const maxAttempts = options.allowBareFallback === false ? 1 : 2;
    let usedBareRequestFallback = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.waitForSendRequestSlot(flexToken);
        const response = await axios.get(url, {
          params,
          timeout: REPORT_REQUEST_TIMEOUT,
          headers: { 'User-Agent': FLEX_USER_AGENT }
        });

        const data = response.data;
        console.log(`[IBKR] Request response received (${data.length} chars)`);

        if (data.includes('<ErrorCode>')) {
          const errorCodeMatch = data.match(/<ErrorCode>(\d+)<\/ErrorCode>/);
          const errorMsgMatch = data.match(/<ErrorMessage>([^<]+)<\/ErrorMessage>/);
          const errorCode = errorCodeMatch ? errorCodeMatch[1] : 'Unknown';
          const errorMsg = errorMsgMatch ? errorMsgMatch[1] : 'Unknown error';

          // Some accounts return 1003 when a valid explicit window contains no
          // activity or conflicts with the saved Flex Query period. Retry once
          // without the override so those connections retain the old behavior.
          if (errorCode === '1003' && params.fd && params.td && !usedBareRequestFallback && options.allowBareFallback !== false) {
            console.warn('[IBKR] Date override was unavailable; retrying with the saved Flex Query period');
            params = this.buildReportRequestParams(flexToken, queryId);
            usedBareRequestFallback = true;
            await this.sleep(1000); // Respect IBKR's one SendRequest per second limit
            continue;
          }

          // Classify the code and message for the durable hourly retry
          // workflow. No immediate retry is issued from SendRequest. IBKR sometimes returns undocumented
          // codes with explicitly retryable wording.
          const isTransient = RETRYABLE_IBKR_CODES.has(errorCode) || isRetryableErrorMessage(errorMsg);
          throw buildIBKRError(this.getErrorMessage(errorCode, errorMsg), {
            errorCode,
            rawMessage: errorMsg,
            transient: isTransient // true if retries were exhausted on a transient error
          });
        }

        const refCodeMatch = data.match(/<ReferenceCode>([^<]+)<\/ReferenceCode>/);
        if (!refCodeMatch) {
          throw buildIBKRError('Failed to get reference code from IBKR response', { errorCode: 'NO_REF_CODE' });
        }

        const referenceCode = refCodeMatch[1];
        console.log('[IBKR] Got reference code:', referenceCode);
        // The <Url> element in the response is legacy and IBKR's docs say to
        // ignore it; always retrieve statements from the documented endpoint.
        return {
          referenceCode,
          statementUrl: `${FLEX_BASE_URL}/GetStatement`
        };
      } catch (error) {
        if (error.response) {
          console.error('[IBKR] API error status:', error.response.status);
          throw buildIBKRError(`IBKR API error: ${error.response.status}`, {
            errorCode: `HTTP_${error.response.status}`,
            transient: error.response.status >= 500
          });
        }

        if (RETRYABLE_NETWORK_CODES.has(error.code)) {
          // Mark transient so the durable hourly retry workflow can resume the
          // affected window without issuing another immediate SendRequest.
          error.transient = true;
          error.errorCode = error.code;
        }
        throw error;
      }
    }
  }

  /**
   * Fetch the generated Flex report
   * @param {string} referenceCode - Report reference code
   * @param {string} flexToken - IBKR Flex Token
   * @param {object} [options]
   * @param {number} [options.maxWait] - Override the default poll window in ms
   * @returns {Promise<{content: string, format: 'csv'|'xml'}>} - Flex report envelope
   */
  async fetchFlexReport(referenceCode, flexToken, options = {}) {
    const maxWait = options.maxWait || REPORT_INITIAL_MAX_WAIT;
    console.log(`[IBKR] Fetching Flex report (max wait ${Math.round(maxWait / 1000)}s)...`);

    const url = options.statementUrl || `${FLEX_BASE_URL}/GetStatement`;
    const params = {
      t: flexToken,
      q: referenceCode,
      v: '3'
    };

    const startTime = Date.now();

    while (Date.now() - startTime < maxWait) {
      try {
        const response = await axios.get(url, {
          params,
          timeout: 60000,
          headers: { 'User-Agent': FLEX_USER_AGENT }
        });

        const data = response.data;

        // Check for errors in the GetStatement response
        if (data.includes('<ErrorCode>')) {
          const errorCodeMatch = data.match(/<ErrorCode>(\d+)<\/ErrorCode>/);
          const errorMsgMatch = data.match(/<ErrorMessage>([^<]+)<\/ErrorMessage>/);
          const errorCode = errorCodeMatch ? errorCodeMatch[1] : 'Unknown';
          const errorMsg = errorMsgMatch ? errorMsgMatch[1] : 'Unknown error';

          // Treat known-transient codes AND messages with retry hints as
          // transient. Polling will continue until maxWait is reached.
          const isTransient = RETRYABLE_IBKR_CODES.has(errorCode) || isRetryableErrorMessage(errorMsg);
          if (isTransient) {
            console.log(`[IBKR] Transient error ${errorCode} ("${errorMsg}") on GetStatement, waiting to retry...`);
            await this.sleep(REPORT_POLL_INTERVAL);
            continue;
          }

          throw buildIBKRError(this.getErrorMessage(errorCode, errorMsg), {
            errorCode,
            rawMessage: errorMsg,
            transient: false
          });
        }

        // If we got CSV data, return it
        if (!data.includes('<?xml') && data.includes(',')) {
          console.log('[IBKR] Got CSV report, length:', data.length);
          const decoded = decodeIBKRFlexReport(data);
          return {
            content: data,
            format: 'csv',
            source_window: options.sourceWindow || null,
            statement_metadata: decoded.statements,
            decoded
          };
        }

        // A completed XML report will not change format on a later poll, so
        // return it immediately for the shared Flex decoder.
        if (/<FlexQueryResponse\b/i.test(data)) {
          console.log('[IBKR] Got XML report, length:', data.length);
          const decoded = decodeIBKRFlexReport(data);
          return {
            content: data,
            format: 'xml',
            source_window: options.sourceWindow || null,
            statement_metadata: decoded.statements,
            decoded
          };
        }

        // Handle unexpected response format
        console.warn('[IBKR] Unexpected response format from IBKR; retrying');
        await this.sleep(REPORT_POLL_INTERVAL);
      } catch (error) {
        if (RETRYABLE_NETWORK_CODES.has(error.code)) {
          console.warn(`[IBKR] Network error while fetching report (${error.code}), retrying...`);
          await this.sleep(REPORT_POLL_INTERVAL);
          continue;
        }
        throw error;
      }
    }

    // Timeout: poll window exceeded. Mark as transient so the caller can
    // retry with a longer window or schedule an auto-retry later.
    throw buildIBKRError('Timeout waiting for IBKR report generation', {
      errorCode: 'TIMEOUT',
      transient: true
    });
  }

  buildSyncWindows(connection, options = {}) {
    const now = options.now ? new Date(options.now) : new Date();
    const localToday = getDateStringInTimezone(now, options.timezone || 'UTC');
    // Activity Flex reports are finalized once daily. IBKR recommends fetching
    // the prior day's data the following day, so never make the unfinished
    // current reporting date the implicit end of a sync window.
    const defaultEnd = shiftDateString(localToday, -ACTIVITY_REPORT_LAG_DAYS);
    const end = normalizeDateString(options.endDate) || defaultEnd;
    let floor = normalizeDateString(options.startDate || connection.syncStartDate);
    if (!floor) {
      const endDate = new Date(`${end}T00:00:00Z`);
      const targetYear = endDate.getUTCFullYear() - ALL_TIME_LOOKBACK_YEARS;
      const targetMonth = endDate.getUTCMonth();
      const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
      const allTimeStart = new Date(Date.UTC(
        targetYear,
        targetMonth,
        Math.min(endDate.getUTCDate(), lastDayOfTargetMonth)
      ));
      floor = allTimeStart.toISOString().slice(0, 10);
    }

    let start = floor;
    if (['scheduled', 'retry'].includes(options.syncType) && connection.lastSyncAt) {
      const overlapStart = new Date(connection.lastSyncAt);
      overlapStart.setUTCDate(overlapStart.getUTCDate() - SCHEDULED_OVERLAP_DAYS);
      const overlap = overlapStart.toISOString().slice(0, 10);
      if (overlap > start) start = overlap;
    }

    if (start > end) throw new Error('IBKR sync start date must be on or before end date');

    const windows = [];
    let cursor = new Date(`${start}T00:00:00Z`);
    const finalDate = new Date(`${end}T00:00:00Z`);
    while (cursor <= finalDate) {
      const windowStart = cursor.toISOString().slice(0, 10);
      const windowEndDate = new Date(cursor);
      windowEndDate.setUTCDate(windowEndDate.getUTCDate() + (MAX_FLEX_OVERRIDE_DAYS - 1));
      if (windowEndDate > finalDate) windowEndDate.setTime(finalDate.getTime());
      const windowEnd = windowEndDate.toISOString().slice(0, 10);
      windows.push({ start_date: windowStart, end_date: windowEnd });
      cursor = new Date(windowEndDate);
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    // Fetch recent data first. If an older window fails, the successful recent
    // windows can still be imported and the backfill can resume later.
    return windows.reverse();
  }

  async fetchGeneratedReport(referenceCode, flexToken, statementUrl, sourceWindow = null) {
    try {
      return await this.fetchFlexReport(referenceCode, flexToken, {
        maxWait: REPORT_INITIAL_MAX_WAIT,
        statementUrl,
        sourceWindow
      });
    } catch (error) {
      if (error.errorCode !== 'TIMEOUT') throw error;
      const remainingMs = REPORT_EXTENDED_MAX_WAIT - REPORT_INITIAL_MAX_WAIT;
      console.warn(`[IBKR] Report not ready after 5 min, continuing to poll for up to ${Math.round(remainingMs / 60000)} more minutes...`);
      return this.fetchFlexReport(referenceCode, flexToken, {
        maxWait: remainingMs,
        statementUrl,
        sourceWindow
      });
    }
  }

  /**
   * Sync trades from IBKR
   * @param {object} connection - BrokerConnection object with credentials
   * @param {object} options - Sync options
   * @returns {Promise<{imported: number, skipped: number, failed: number, duplicates: number}>}
   */
  async syncConfirmations(connection, options = {}) {
    if (!connection.ibkr_trade_confirmation_query_id) throw new Error('No Trade Confirmation Query ID is configured');
    return this.withTokenOperation(connection.ibkrFlexToken, async () => {
      const state = connection.brokerMetadata?.ibkr_confirmation || {};
      let response;
      try {
        response = state.reference_code
          ? { referenceCode: state.reference_code, statementUrl: `${FLEX_BASE_URL}/GetStatement` }
          : await this.requestFlexReport(connection.ibkrFlexToken, connection.ibkr_trade_confirmation_query_id);
        let envelope;
        try {
          envelope = await this.fetchGeneratedReport(response.referenceCode, connection.ibkrFlexToken, response.statementUrl);
        } catch (error) {
          if (error.errorCode !== '1017' || !state.reference_code) throw error;
          response = await this.requestFlexReport(connection.ibkrFlexToken, connection.ibkr_trade_confirmation_query_id);
          envelope = await this.fetchGeneratedReport(response.referenceCode, connection.ibkrFlexToken, response.statementUrl);
        }
        const decoded = envelope.decoded || decodeIBKRFlexReport(envelope.content || envelope);
        const schema = this.validateReportSchema(decoded, 'trade_confirmation');
        if (!schema.valid) {
          const error = new Error(schema.message);
          error.errorCode = 'INVALID_CONFIRMATION_SCHEMA';
          throw error;
        }
        const timezone = await getUserTimezone(connection.userId);
        const existingContext = await this.getExistingContext(connection.userId);
        const parsed = await parseIBKRRecords(decoded.trade_records, {
          ...existingContext, userId: connection.userId, userTimezone: timezone,
          brokerConnectionId: connection.id, ibkr_report_type: 'trade_confirmation',
          sync_start_date: options.startDate || connection.syncStartDate,
          sync_end_date: options.endDate,
          reconcile_ibkr_records: require('./ibkrReconciliation').reconcileImportRecords
        }, 'ibkr');
        const result = await this.importTrades(connection.userId, parsed.trades, existingContext);
        result.updated += parsed.ibkr_reconciliation?.updated || 0;
        result.duplicates += parsed.ibkr_reconciliation?.duplicates || 0;
        result.excluded += parsed.ibkr_reconciliation?.excluded || 0;
        result.warnings = parsed.diagnostics?.warnings || [];
        result.manualReviewItems = parsed.manualReviewItems || [];
        result.manualReviewCount = result.manualReviewItems.length;
        result.report_type = 'trade_confirmation';
        result.reportFormats = [decoded.format];
        result.tradeRows = decoded.trade_records.length;
        result.outcome = result.warnings.length || result.failed ? 'warning' : 'success';
        return result;
      } catch (error) {
        if (String(error.errorCode) === '1003') {
          return { imported: 0, updated: 0, skipped: 0, failed: 0, duplicates: 0, excluded: 0,
            report_type: 'trade_confirmation', report_available: false, reportFormats: [], manualReviewItems: [], manualReviewCount: 0,
            outcome: 'warning', warnings: ['IBKR has no Trade Confirmation report available yet. The next scheduled check will try again.'] };
        }
        error.ibkr_report_type = 'trade_confirmation';
        error.reference_code = error.transient && response?.referenceCode ? response.referenceCode : null;
        throw error;
      }
    });
  }

  async getSnapshotContext(user_id, end_date, timezone, parsed_trades = []) {
    if (!end_date) return { existingPositions: {}, existingOpenPositions: [] };
    const { localToUTC } = require('../../utils/timezone');
    const boundary = localToUTC(`${shiftDateString(end_date, 1)}T00:00:00`, timezone);
    const result = await db.query(`SELECT * FROM trades WHERE user_id = $1 AND lower(broker) IN ('ibkr', 'captrader')
      AND entry_time < $2 AND executions IS NOT NULL`, [user_id, boundary]);
    const source_rows = new Map(result.rows.map(row => [row.id, row]));
    for (const [index, trade] of parsed_trades.entries()) {
      const id = trade.existingTradeId || `parsed-${index}`;
      source_rows.set(id, { ...trade, id, executions: trade.executions || trade.executionData || [],
        instrument_type: trade.instrumentType, account_identifier: trade.accountIdentifier,
        entry_time: trade.entryTime, entry_price: trade.entryPrice, strike_price: trade.strikePrice,
        expiration_date: trade.expirationDate, option_type: trade.optionType });
    }
    const rows = [];
    for (const row of source_rows.values()) {
      const executions = (typeof row.executions === 'string' ? JSON.parse(row.executions) : row.executions || [])
        .filter(e => new Date(e.datetime || e.entry_time || e.entryTime) < new Date(boundary));
      const quantity = executions.reduce((sum, e) => addQuantity(sum, (e.action === 'sell' ? -1 : 1) * Math.abs(Number(e.quantity) || 0)), 0);
      if (normalizePositionQuantity(quantity) === 0) continue;
      rows.push({ ...row, quantity: Math.abs(normalizePositionQuantity(quantity)), side: quantity < 0 ? 'short' : 'long', exit_price: null, exit_time: null, executions });
    }
    return require('./ibkrReconciliation').contextFromRows(rows);
  }

  async syncTrades(connection, options = {}) {
    return this.withTokenOperation(
      connection.ibkrFlexToken,
      () => this.syncTradesUnlocked(connection, options)
    );
  }

  async syncTradesUnlocked(connection, options = {}) {
    const { startDate, endDate, syncLogId, syncType = 'manual', now, referenceCode } = options;

    console.log(`[IBKR] Starting sync for connection ${connection.id}`);

    // Update sync log status
    if (syncLogId) {
      await BrokerConnection.updateSyncLog(syncLogId, 'fetching');
    }

    const userTimezone = await getUserTimezone(connection.userId);
    const windows = this.buildSyncWindows(connection, {
      startDate,
      endDate,
      syncType,
      timezone: userTimezone,
      now
    });
    console.log(`[IBKR] Resolved date range: ${windows[windows.length - 1]?.start_date || 'none'} to ${windows[0]?.end_date || 'none'} (${endDate ? 'explicit end' : 'latest finalized Activity date'}; newest first)`);
    const tradeRecords = [];
    let openPositionRecords = [];
    let sawOpenPositionSection = false;
    let rawOpenPositionRows = 0;
    const reportFormats = new Set();
    const returnedRanges = [];
    const warnings = [];
    const warningDetails = [];
    let completedWindows = 0;
    let reportsRetrieved = 0;
    let latestWindowRetrieved = false;
    let latestRetrievedEndDate = null;
    const requestedRanges = [];
    let retryableWindow = null;
    let retryableError = null;
    let retryableReferenceCode = null;

    windowLoop: for (let windowIndex = 0; windowIndex < windows.length; windowIndex++) {
      const window = { ...windows[windowIndex] };
      let reportResponse;
      let usedPersistedReference = Boolean(referenceCode && windowIndex === 0);
      if (usedPersistedReference) {
        reportResponse = { referenceCode, statementUrl: FLEX_BASE_URL + '/GetStatement' };
        requestedRanges.push({ ...window, reused_reference: true });
        console.log('[IBKR] Resuming the timed-out window with its existing report reference');
      }
      let fallbackDays = 0;
      while (!reportResponse) {
        requestedRanges.push({ ...window });
        try {
          reportResponse = await this.requestFlexReport(
            connection.ibkrFlexToken,
            connection.ibkrFlexQueryId,
            {
              startDate: window.start_date,
              endDate: window.end_date,
              syncType,
              overrideDates: true,
              allowBareFallback: false
            }
          );
        } catch (error) {
          const canTryEarlierActivityDate = error.errorCode === '1003' &&
            !endDate &&
            windowIndex === 0 &&
            fallbackDays < MAX_ACTIVITY_REPORT_FALLBACK_DAYS &&
            window.start_date < window.end_date;

          if (canTryEarlierActivityDate) {
            const rejectedEnd = window.end_date;
            window.end_date = shiftDateString(window.end_date, -1);
            fallbackDays++;
            console.warn(`[IBKR] No finalized Activity statement through ${rejectedEnd}; retrying through ${window.end_date}`);
            continue;
          }

          if (error.errorCode === '1003') {
            const message = `IBKR returned no statement for ${window.start_date} through ${window.end_date}. Confirm the saved Flex Query period covers this range and that IBKR has finalized the ending Activity date.`;
            warnings.push(message);
            warningDetails.push({
              code: 'EMPTY_WINDOW_1003',
              message,
              window_start: window.start_date,
              window_end: window.end_date
            });
            completedWindows++;
            break;
          }
          if (error.transient) {
            retryableWindow = { ...window };
            retryableError = error;
            break windowLoop;
          }
          throw error;
        }
      }

      if (!reportResponse) continue;

      if (!reportResponse.referenceCode) throw new Error('Failed to request IBKR report');
      let envelope;
      try {
        envelope = await this.fetchGeneratedReport(
          reportResponse.referenceCode,
          connection.ibkrFlexToken,
          reportResponse.statementUrl,
          window
        );
      } catch (error) {
        if (error.errorCode === '1017' && usedPersistedReference) {
          console.warn('[IBKR] Persisted report reference expired; requesting one replacement report for this window');
          usedPersistedReference = false;
          try {
            requestedRanges.push({ ...window, replacement_for_expired_reference: true });
            reportResponse = await this.requestFlexReport(
              connection.ibkrFlexToken,
              connection.ibkrFlexQueryId,
              {
                startDate: window.start_date,
                endDate: window.end_date,
                syncType,
                overrideDates: true,
                allowBareFallback: false
              }
            );
            envelope = await this.fetchGeneratedReport(
              reportResponse.referenceCode,
              connection.ibkrFlexToken,
              reportResponse.statementUrl,
              window
            );
          } catch (replacementError) {
            error = replacementError;
          }
        }

        if (!envelope) {
          if (!error.transient) throw error;
          retryableWindow = { ...window };
          retryableError = error;
          retryableReferenceCode = reportResponse?.referenceCode || null;
          break windowLoop;
        }
      }
      const reportContent = typeof envelope === 'string' ? envelope : envelope.content;
      const decoded = envelope?.decoded || decodeIBKRFlexReport(reportContent);
      if (!decoded.recognized) {
        throw buildIBKRError('IBKR returned a report without a recognized Trades or Open Positions section', {
          errorCode: 'INVALID_REPORT_FORMAT',
          transient: false
        });
      }
      reportFormats.add(decoded.format);
      reportsRetrieved++;
      if (windowIndex === 0) {
        latestWindowRetrieved = true;
        latestRetrievedEndDate = window.end_date;
      }
      tradeRecords.push(...decoded.trade_records);
      // Open Positions is a point-in-time snapshot. Keep it only from the
      // newest retrieved statement, never overwrite it with an older window.
      if (!sawOpenPositionSection && decoded.sections?.open_positions) {
        openPositionRecords = decoded.open_position_records;
      }
      rawOpenPositionRows += decoded.open_position_records.length;
      sawOpenPositionSection = sawOpenPositionSection || Boolean(decoded.sections?.open_positions);
      completedWindows++;

      if (decoded.format === 'xml' && decoded.statements.length === 0) {
        const message = `IBKR XML report did not include statement date metadata for requested window ${window.start_date} through ${window.end_date}.`;
        warnings.push(message);
        warningDetails.push({
          code: 'MISSING_STATEMENT_RANGE',
          message,
          window_start: window.start_date,
          window_end: window.end_date
        });
      }

      for (const statement of decoded.statements) {
        const returned = {
          account_id: statement.account_id,
          from_date: normalizeDateString(statement.from_date),
          to_date: normalizeDateString(statement.to_date)
        };
        returnedRanges.push(returned);
        if (!returned.from_date || !returned.to_date) {
          const message = `IBKR statement did not include a complete returned date range for requested window ${window.start_date} through ${window.end_date}.`;
          warnings.push(message);
          warningDetails.push({
            code: 'MISSING_STATEMENT_RANGE',
            message,
            window_start: window.start_date,
            window_end: window.end_date,
            account_id: returned.account_id
          });
          continue;
        }
        if (returned.from_date && returned.to_date &&
            (returned.from_date > window.start_date || returned.to_date < window.end_date)) {
          const message = `IBKR returned ${returned.from_date} through ${returned.to_date} for requested window ${window.start_date} through ${window.end_date}.`;
          warnings.push(message);
          warningDetails.push({
            code: 'RETURNED_RANGE_MISMATCH',
            message,
            window_start: window.start_date,
            window_end: window.end_date
          });
        }
      }
    }

    if (retryableWindow) {
      const message = `IBKR did not finish report ${retryableWindow.start_date} through ${retryableWindow.end_date}. Completed newer windows were kept; this window will be retried hourly.`;
      warnings.push(message);
      warningDetails.push({
        code: 'IBKR_BACKFILL_RETRY_PENDING',
        message,
        error_code: retryableError?.errorCode || null,
        window_start: retryableWindow.start_date,
        window_end: retryableWindow.end_date
      });
    }

    // Update sync log status
    if (syncLogId) {
      await BrokerConnection.updateSyncLog(syncLogId, 'parsing');
    }

    // Fetch existing positions and trades for duplicate detection
    const existingContext = await this.getExistingContext(connection.userId);
    const parserContext = {
      ...existingContext,
      brokerConnectionId: connection.id,
      brokerType: connection.brokerType,
      // IBKR Flex DateTime values are wall-clock timestamps without an offset.
      // Match manual CSV imports by interpreting them in the user's timezone
      // before persisting them as UTC.
      userTimezone,
      ibkr_report_type: 'activity',
      sync_start_date: startDate,
      sync_end_date: endDate,
      reconcile_ibkr_records: require('./ibkrReconciliation').reconcileImportRecords
    };
    const parseResult = await parseIBKRRecords(tradeRecords, parserContext, 'ibkr');

    let trades = Array.isArray(parseResult) ? parseResult : parseResult.trades;
    const manualReviewItems = Array.isArray(parseResult?.manualReviewItems)
      ? parseResult.manualReviewItems
      : [];
    const parseWarnings = parseResult?.diagnostics?.warnings || [];
    const skippedReasons = parseResult?.diagnostics?.skippedReasons || [];
    console.log(`[IBKR] Parsed ${trades.length} trades`);
    if (manualReviewItems.length > 0) {
      console.warn(`[IBKR] ${manualReviewItems.length} sell-only stock execution(s) require manual review`);
    }

    const needs_snapshot = Boolean(connection.ibkr_trade_confirmation_query_id) ||
      Object.values(existingContext.existingExecutions || {}).some(executions => executions.some(e => e.ibkr_report_type === 'trade_confirmation'));
    const snapshot_context = sawOpenPositionSection && openPositionRecords.length > 0 && needs_snapshot
      ? await this.getSnapshotContext(connection.userId, latestRetrievedEndDate || windows[0]?.end_date, userTimezone, trades)
      : existingContext;
    const openPositionResult = sawOpenPositionSection
      ? this.extractOpenPositionTradesFromRecords(openPositionRecords, connection, snapshot_context, {
        parsedTrades: needs_snapshot ? [] : trades,
        endDate: latestRetrievedEndDate || windows[0]?.end_date,
        sectionPresent: true
      })
      : { trades: [], warnings: [] };
    openPositionResult.warnings.forEach(warning => console.warn(`[IBKR] ${warning}`));

    if (openPositionResult.trades.length > 0) {
      trades = [...trades, ...openPositionResult.trades];
      console.log(`[IBKR] Added ${openPositionResult.trades.length} synthetic stock open-position trades from IBKR Open Positions`);
    }

    // Filter by date range if specified
    if (startDate || endDate) {
      trades = this.filterByDateRange(trades, startDate, endDate);
      console.log(`[IBKR] After date filter: ${trades.length} trades`);
    }

    // Update sync log with fetched count
    if (syncLogId) {
      await BrokerConnection.updateSyncLog(syncLogId, 'importing', {
        tradesFetched: trades.length
      });
    }

    // Import trades
    const result = await this.importTrades(connection.userId, trades, existingContext);
    result.updated += parseResult.ibkr_reconciliation?.updated || 0;
    result.duplicates += parseResult.ibkr_reconciliation?.duplicates || 0;
    result.excluded += parseResult.ibkr_reconciliation?.excluded || 0;
    result.warnings = [...warnings, ...parseWarnings, ...openPositionResult.warnings];
    result.warningDetails = [
      ...warningDetails,
      ...parseWarnings.map(message => ({ code: 'TRADE_ROW_SKIPPED', message })),
      ...skippedReasons.map(detail => ({
        code: 'TRADE_ROW_SKIPPED',
        message: detail.reason || 'IBKR trade row was skipped.',
        row: detail.row || null
      })),
      ...openPositionResult.warnings.map(message => ({ code: 'OPEN_POSITION_WARNING', message }))
    ];
    result.openPositionsParsed = openPositionResult.trades.length;
    result.manualReviewItems = manualReviewItems;
    result.manualReviewCount = manualReviewItems.length;
    result.reportFormats = Array.from(reportFormats);
    result.windowsRequested = requestedRanges.length;
    result.requestedRanges = requestedRanges;
    result.windowsCompleted = completedWindows;
    result.reportsRetrieved = reportsRetrieved;
    result.latestWindowRetrieved = latestWindowRetrieved;
    result.latestRetrievedEndDate = latestRetrievedEndDate;
    result.returnedRanges = returnedRanges;
    result.tradeRows = tradeRecords.length;
    result.openPositionRows = rawOpenPositionRows;
    result.retryableWindow = retryableWindow;
    result.retryableErrorCode = retryableError?.errorCode || null;
    result.retryableReferenceCode = retryableReferenceCode;
    result.backfillFloor = windows[windows.length - 1]?.start_date || null;

    if (tradeRecords.length > 0 &&
        result.imported === 0 && (result.updated || 0) === 0 && result.duplicates === 0 &&
        result.excluded === 0 && manualReviewItems.length === 0) {
      const message = 'IBKR returned trade rows, but none could be imported or matched as duplicates.';
      result.warnings.push(message);
      result.warningDetails.push({ code: 'NONEMPTY_REPORT_NOT_IMPORTED', message });
    }
    if ((result.skipped || 0) > 0 || (result.failed || 0) > 0) {
      const message = `IBKR import skipped ${result.skipped || 0} trade${result.skipped === 1 ? '' : 's'} and failed ${result.failed || 0}.`;
      result.warnings.push(message);
      result.warningDetails.push({
        code: 'IMPORT_ROWS_SKIPPED',
        message,
        skipped: result.skipped || 0,
        failed: result.failed || 0
      });
    }
    result.outcome = result.warnings.length > 0 ? 'warning' : 'success';

    if (!latestWindowRetrieved) {
      console.warn(`[IBKR] Sync finished without retrieving the latest requested Activity statement; imported ${result.imported}, duplicates ${result.duplicates}`);
    } else {
      console.log(`[IBKR] Sync complete: ${result.imported} imported, ${result.updated || 0} updated, ${result.skipped} skipped, ${result.duplicates} duplicates, ${result.failed} failed`);
    }

    return result;
  }

  /**
   * Import parsed trades into the database
   */
  async importTrades(userId, trades, existingContext) {
    let imported = 0;
    let updated = 0;
    let skipped = 0;
    let excluded = 0;
    let failed = 0;
    let duplicates = 0;

    const existingTrades = await this.getExistingTradesForDuplicateCheck(userId, trades);
    const exclusions = await BrokerTradeExclusions.list(userId, { brokerType: 'ibkr' });

    for (const tradeData of trades) {
      try {
        if (exclusions.some(exclusion => BrokerTradeExclusions.matches(exclusion, tradeData))) {
          excluded++;
          continue;
        }
        // Check for duplicates (may set isUpdate flag if trade has more executions)
        const isDuplicate = this.isDuplicateTrade(tradeData, existingTrades, existingContext);

        if (isDuplicate) {
          duplicates++;
          continue;
        }

        // Prepare trade data
        const preparedTrade = this.prepareTrade(tradeData);

        // Handle updates vs new trades
        if (tradeData.isUpdate && tradeData.existingTradeId) {
          console.log(`[IBKR] Updating existing trade ${tradeData.existingTradeId} with additional executions for ${tradeData.symbol}`);

          const rawExecutions = preparedTrade.executions || preparedTrade.executionData || [];
          const ibkrTimezone = await getUserTimezone(userId);
          const engineResult = computeTradePnl({
            side: preparedTrade.side,
            instrumentType: preparedTrade.instrumentType || 'stock',
            contractSize: preparedTrade.contractSize || (preparedTrade.instrumentType === 'option' ? 100 : null),
            pointValue: preparedTrade.pointValue,
            fallbackCommission: preparedTrade.commission != null ? preparedTrade.commission : null,
            fallbackFees: preparedTrade.fees != null ? preparedTrade.fees : null,
            executions: rawExecutions,
            timezone: ibkrTimezone,
            tradeId: tradeData.existingTradeId
          });
          const annotatedExecs = engineResult.annotatedExecutions;
          const agg = engineResult.aggregate;
          const existingTrade = existingTrades.find(trade => trade.id === tradeData.existingTradeId);
          const rValue = existingTrade?.stop_loss != null && agg.is_fully_closed && agg.exit_price != null
            ? Trade.calculateRValue(agg.entry_price, existingTrade.stop_loss, agg.exit_price, preparedTrade.side, {
              quantity: agg.quantity || preparedTrade.quantity,
              commission: agg.commission, fees: agg.fees,
              instrumentType: existingTrade.instrument_type || preparedTrade.instrumentType,
              contractSize: existingTrade.contract_size || preparedTrade.contractSize,
              pointValue: existingTrade.point_value || preparedTrade.pointValue,
              symbol: preparedTrade.symbol,
              underlyingAsset: existingTrade.underlying_asset || preparedTrade.underlyingAsset
            })
            : null;

          const updateQuery = `
            UPDATE trades
            SET executions = $1::jsonb,
                entry_price = $2,
                exit_time = $3,
                exit_price = $4,
                entry_time = $5,
                trade_date = $6,
                pnl = $7,
                pnl_percent = $8,
                quantity = $9,
                commission = $10,
                fees = $11,
                entry_commission = $12,
                exit_commission = $13,
                r_value = CASE WHEN $14::boolean THEN $15 ELSE r_value END,
                mae = NULL, mfe = NULL, post_exit_mae = NULL, post_exit_mfe = NULL,
                quality_grade = NULL, quality_score = NULL, quality_metrics = NULL,
                updated_at = NOW()
            WHERE id = $16 AND user_id = $17
          `;
          await db.query(updateQuery, [
            JSON.stringify(annotatedExecs),
            agg.entry_price,
            agg.is_fully_closed ? agg.exit_time : (preparedTrade.exitTime || null),
            agg.exit_price,
            agg.entry_time || preparedTrade.entryTime || null,
            agg.trade_date || preparedTrade.tradeDate || null,
            agg.pnl,
            agg.pnl_percent,
            agg.quantity || preparedTrade.quantity,
            agg.commission,
            agg.fees,
            preparedTrade.entryCommission || 0,
            preparedTrade.exitCommission || 0,
            true,
            rValue,
            tradeData.existingTradeId,
            userId
          ]);

          if (existingTrade) {
            existingTrade.executions = annotatedExecs;
            existingTrade.exit_time = agg.is_fully_closed ? agg.exit_time : (preparedTrade.exitTime || null);
            existingTrade.exit_price = agg.exit_price;
            existingTrade.pnl = agg.pnl;
            existingTrade.quantity = agg.quantity || preparedTrade.quantity;
            existingTrade.r_value = rValue;
          }

          updated++;
        } else {
          // Create new trade
          const createdTrade = await Trade.create(userId, preparedTrade, {
            skipAchievements: true,
            skipApiCalls: true,
            skipOptionGrouping: true
          });

          imported++;

          // Track newly-created trades so duplicate detection also works within the same sync batch.
          existingTrades.push({
            id: createdTrade?.id || preparedTrade.id,
            symbol: preparedTrade.symbol,
            side: preparedTrade.side,
            quantity: preparedTrade.quantity,
            entry_price: preparedTrade.entryPrice,
            exit_price: preparedTrade.exitPrice,
            entry_time: preparedTrade.entryTime,
            exit_time: preparedTrade.exitTime,
            pnl: preparedTrade.pnl,
            executions: preparedTrade.executions || preparedTrade.executionData || [],
            trade_date: preparedTrade.tradeDate,
            instrument_type: preparedTrade.instrumentType || 'stock',
            strike_price: preparedTrade.strikePrice || null,
            expiration_date: preparedTrade.expirationDate || null,
            option_type: preparedTrade.optionType || null,
            conid: preparedTrade.conid || null,
            account_identifier: preparedTrade.accountIdentifier || preparedTrade.account_identifier || null
          });
        }
      } catch (error) {
        console.error(`[IBKR] Failed to import trade:`, error.message);
        failed++;
      }
    }

    if (updated > 0) {
      for (const job_type of ['mae_recalc', 'quality_backfill']) {
        await db.query(`INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
          SELECT $1::varchar(50), jsonb_build_object('userId', $2::text), 4, $2::uuid, 'pending', NOW()
          WHERE NOT EXISTS (SELECT 1 FROM job_queue WHERE type = $1::varchar(50) AND user_id = $2::uuid AND status = 'pending')`, [job_type, userId]);
      }
    }
    try {
      await OptionStrategyGroupingService.rebuildUserGroupsSafe(userId, 'IBKR broker sync');
      await AnalyticsCache.invalidate(userId);
    } catch (cacheErr) {
      console.warn(`[IBKR] AnalyticsCache invalidation failed: ${cacheErr.message}`);
    }

    // Per-row creates skip achievements; run one end-of-batch check instead
    if (imported > 0 || updated > 0) {
      const AchievementService = require('../achievementService');
      AchievementService.checkAndAwardAchievements(userId).catch(error => {
        console.warn(`[IBKR] Failed to check achievements after sync for user ${userId}:`, error.message);
      });
    }

    return { imported, updated, skipped, excluded, failed, duplicates };
  }

  /**
   * Detect which IBKR CSV format we're dealing with.
   *
   * Returns one of:
   *   - 'ibkr_trade_confirmation' — IBKR Flex Query Trade Confirmation layout
   *     (UnderlyingSymbol, Strike, Expiry, Put/Call columns)
   *   - 'captrader'               — CapTrader Activity Statement (multi-section
   *     IBKR format with German metadata markers like `Feldname,Feldwert` or
   *     an explicit `CapTrader GmbH` master-name row)
   *   - 'ibkr'                    — Vanilla IBKR Activity Statement
   *
   * CapTrader is an IBKR introducing broker — it uses the same Flex Web
   * Service API but exports CSVs with CapTrader-specific markers. Tagging
   * these trades as 'captrader' (vs 'ibkr') is purely cosmetic; the parser
   * handles both via the same code path, but the broker label shown in the
   * UI/database matches the user's actual broker.
   */
  detectIBKRFormat(csvData) {
    const headerLine = csvData.split('\n')[0].toLowerCase();

    if (headerLine.includes('underlyingsymbol') && headerLine.includes('strike') &&
        headerLine.includes('expiry') && headerLine.includes('put/call')) {
      // Trade Confirmation files don't have CapTrader-style section markers,
      // so we keep them as plain IBKR even if the user is on CapTrader.
      return 'ibkr_trade_confirmation';
    }

    // Scan first ~1000 lines for CapTrader markers. Reuses the same patterns
    // as the CSV parser's auto-detection (csvParser.js:680-702) so detection
    // is consistent across import paths.
    const lines = csvData.split('\n');
    const scanLimit = Math.min(lines.length, 1000);
    for (let i = 0; i < scanLimit; i++) {
      const line = lines[i];
      if (!line) continue;
      if (/^[^,]*,\s*"?Header"?\s*,\s*"?Feldname"?\s*,\s*"?Feldwert"?/i.test(line) ||
          /CapTrader/i.test(line)) {
        console.log('[IBKR] CapTrader markers found — tagging sync as captrader');
        return 'captrader';
      }
    }

    return 'ibkr';
  }

  extractOpenPositionTrades(csvData, connection, existingContext = {}, options = {}) {
    const records = this.extractOpenPositionRecords(csvData);
    return this.extractOpenPositionTradesFromRecords(records, connection, existingContext, {
      ...options,
      statementDate: this.extractOpenPositionStatementDate(csvData)
    });
  }

  extractOpenPositionTradesFromRecords(records, connection, existingContext = {}, options = {}) {
    const warnings = [];

    if (records.length === 0) {
      if (options.sectionPresent) return { trades: [], warnings };
      warnings.push('IBKR Flex Query did not include a recognized Open Positions stock section; transferred stock positions without executions cannot be imported.');
      return { trades: [], warnings };
    }

    const fallbackTradeDate =
      options.statementDate ||
      this.extractDateString(options.endDate) ||
      new Date().toISOString().slice(0, 10);
    const parsedTrades = Array.isArray(options.parsedTrades) ? options.parsedTrades : [];
    const trades = [];

    records.forEach((record, index) => {
      const symbol = this.getOpenPositionSymbol(record);
      const summaryQuantity = this.getOpenPositionQuantity(record, true);
      const candidate = {
        symbol,
        instrumentType: 'stock',
        conid: getRecordValue(record, ['Conid', 'ConID', 'ConId', 'conid']),
        accountIdentifier: getRecordValue(record, [
          'ClientAccountID', 'Account', 'Account ID', 'AccountId', 'Account Number', 'AccountNumber'
        ])
      };
      const representedQuantity = this.getRepresentedOpenPositionQuantity(
        candidate,
        parsedTrades,
        existingContext
      );

      if (representedQuantity === 0 && this.openPositionAlreadyRepresented(candidate, parsedTrades, existingContext)) {
        console.log(`[IBKR] Skipping Open Positions row for ${symbol}; matching position exists without a usable quantity`);
        return;
      }

      if (Number.isFinite(summaryQuantity) && representedQuantity !== 0) {
        // The broker summary is independently rounded. Do not synthesize a fill for rounding drift.
        if (Math.abs(addQuantity(summaryQuantity, -representedQuantity)) < 0.0001) {
          console.log(`[IBKR] Open Positions quantity for ${symbol} matches reconstructed executions`);
          return;
        }

        const sameDirection = Math.sign(summaryQuantity) === Math.sign(representedQuantity);
        const summaryIsLarger = Math.abs(summaryQuantity) > Math.abs(representedQuantity);
        if (!sameDirection || !summaryIsLarger) {
          warnings.push(
            `IBKR Open Positions quantity for ${symbol} (${summaryQuantity}) did not match reconstructed quantity (${representedQuantity}); no synthetic adjustment was created.`
          );
          return;
        }

        const missingQuantity = addQuantity(summaryQuantity, -representedQuantity);
        const explicitPrice = this.getFirstFiniteRecordNumber(record, OPEN_POSITION_COST_FIELDS);
        const totalCostBasis = this.getFirstFiniteRecordNumber(record, OPEN_POSITION_BASIS_FIELDS);
        const derivedUnitCost = (!Number.isFinite(explicitPrice) || explicitPrice <= 0) && Number.isFinite(totalCostBasis)
          ? Math.abs(totalCostBasis) / Math.abs(summaryQuantity)
          : null;
        record = {
          ...record,
          Position: missingQuantity,
          ...(Number.isFinite(derivedUnitCost) && derivedUnitCost > 0 ? { CostBasisPrice: derivedUnitCost } : {})
        };
      }

      const built = this.buildOpenPositionTrade(record, connection, fallbackTradeDate);
      if (!built.trade) {
        const mismatchContext = representedQuantity !== 0
          ? ` Quantity summary was ${summaryQuantity}; reconstructed quantity was ${representedQuantity}.`
          : '';
        warnings.push(`Skipped IBKR open-position row ${index + 1}: ${built.reason}.${mismatchContext}`);
        return;
      }

      trades.push(built.trade);
    });

    if (trades.length > IBKR_OPEN_POSITION_MAX_SYNTHETIC_TRADES) {
      warnings.push(`Skipped IBKR Open Positions import because ${trades.length} stock candidates exceeded safety limit ${IBKR_OPEN_POSITION_MAX_SYNTHETIC_TRADES}.`);
      return { trades: [], warnings };
    }

    return { trades, warnings };
  }

  getRepresentedOpenPositionQuantity(openTrade, parsedTrades = [], existingContext = {}) {
    const signedQuantity = trade => {
      const quantity = Number(trade.quantity);
      if (!Number.isFinite(quantity)) return 0;
      const side = String(trade.side || '').toLowerCase();
      return side === 'short' ? -Math.abs(quantity) : Math.abs(quantity);
    };

    const parsedMatches = parsedTrades.filter(trade => {
      const isOpen = !trade.exitPrice && !trade.exit_time && !trade.exitTime && !trade.exit_price;
      return isOpen && this.tradesRepresentSameStockPosition(openTrade, trade);
    });
    if (parsedMatches.length > 0) {
      return parsedMatches.reduce((sum, trade) => addQuantity(sum, signedQuantity(trade)), 0);
    }

    const uniqueExistingPositions = this.getAllExistingOpenPositions(existingContext);
    let quantity = 0;
    for (const existingPosition of uniqueExistingPositions) {
      if (this.tradesRepresentSameStockPosition(openTrade, existingPosition)) {
        quantity = addQuantity(quantity, signedQuantity(existingPosition));
      }
    }
    return quantity;
  }

  extractOpenPositionRecords(csvData) {
    const lines = String(csvData || '').split(/\r?\n/);
    const records = [];
    let activeHeader = null;
    let activeHeaderIsExplicitOpenPositions = false;

    for (const line of lines) {
      if (!line || !line.trim()) continue;

      const fields = parseCsvLine(line);
      if (fields.length === 0) continue;

      const sectionName = normalizeHeader(fields[0]);
      const rowType = normalizeHeader(fields[1]);

      if (OPEN_POSITION_SECTION_NAMES.has(sectionName) && rowType === 'header') {
        activeHeader = fields.slice(2);
        activeHeaderIsExplicitOpenPositions = true;
        continue;
      }

      if (activeHeaderIsExplicitOpenPositions && OPEN_POSITION_SECTION_NAMES.has(sectionName) && rowType === 'data') {
        const record = recordFromFields(activeHeader, fields.slice(2));
        if (this.isPotentialOpenPositionRecord(record, true)) {
          records.push(record);
        }
        continue;
      }

      if (isSelfDescribingOpenPositionHeader(fields)) {
        activeHeader = fields;
        activeHeaderIsExplicitOpenPositions = false;
        continue;
      }

      if (!activeHeader || activeHeaderIsExplicitOpenPositions) {
        continue;
      }

      if (isLikelyHeader(fields)) {
        activeHeader = isSelfDescribingOpenPositionHeader(fields) ? fields : null;
        continue;
      }

      const record = recordFromFields(activeHeader, fields);
      if (this.isPotentialOpenPositionRecord(record, false)) {
        records.push(record);
      }
    }

    return records;
  }

  isPotentialOpenPositionRecord(record, explicitOpenPositionsSection) {
    const symbol = this.getOpenPositionSymbol(record);
    const quantity = this.getOpenPositionQuantity(record, explicitOpenPositionsSection);
    return Boolean(symbol) && Number.isFinite(quantity) && quantity !== 0;
  }

  buildOpenPositionTrade(record, connection, fallbackTradeDate) {
    const symbol = this.getOpenPositionSymbol(record);
    if (!symbol) {
      return { trade: null, reason: 'missing symbol' };
    }

    const assetClass = normalizeHeader(getRecordValue(record, [
      'AssetClass',
      'Asset Class',
      'Asset Category',
      'AssetCategory',
      'SecType',
      'Security Type'
    ]));
    if (!STOCK_ASSET_CLASSES.has(assetClass)) {
      return { trade: null, reason: `unsupported asset class for ${symbol}` };
    }

    const quantity = this.getOpenPositionQuantity(record, true);
    if (!Number.isFinite(quantity) || quantity === 0) {
      return { trade: null, reason: `invalid quantity for ${symbol}` };
    }

    const explicitPrice = this.getFirstFiniteRecordNumber(record, OPEN_POSITION_COST_FIELDS);
    const costBasis = this.getFirstFiniteRecordNumber(record, OPEN_POSITION_BASIS_FIELDS);
    let entryPrice = Number.isFinite(explicitPrice) && explicitPrice > 0 ? explicitPrice : null;

    if ((!entryPrice || entryPrice <= 0) && Number.isFinite(costBasis)) {
      entryPrice = Math.abs(costBasis) / Math.abs(quantity);
    }

    if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
      return { trade: null, reason: `missing usable cost basis for ${symbol}` };
    }

    const tradeDate = normalizeDateString(getRecordValue(record, [
      'ReportDate',
      'Report Date',
      'Date',
      'AsOfDate',
      'As Of Date',
      'Position Date',
      'Statement Date'
    ])) || fallbackTradeDate;
    const entryTime = `${tradeDate}T09:30:00`;
    const side = quantity > 0 ? 'long' : 'short';
    const action = side === 'long' ? 'buy' : 'sell';
    const absQuantity = Math.abs(quantity);
    const conid = getRecordValue(record, ['Conid', 'ConID', 'ConId', 'conid']);
    const accountIdentifier = getRecordValue(record, [
      'ClientAccountID',
      'Account',
      'Account ID',
      'AccountId',
      'Account Number',
      'AccountNumber'
    ]);
    const currency = getRecordValue(record, ['Currency', 'CurrencyPrimary']) || 'USD';
    const syntheticExecution = {
      action,
      quantity: absQuantity,
      price: entryPrice,
      datetime: entryTime,
      fees: 0,
      conid: conid || null,
      synthetic: true,
      synthetic_reason: 'ibkr_open_stock_position_without_execution',
      source: 'IBKR Open Positions'
    };

    return {
      trade: {
        symbol,
        side,
        quantity: absQuantity,
        entryPrice,
        exitPrice: null,
        entryTime,
        exitTime: null,
        tradeDate,
        pnl: null,
        pnlPercent: null,
        commission: 0,
        fees: 0,
        entryCommission: 0,
        exitCommission: 0,
        broker: connection.brokerType || 'ibkr',
        brokerConnectionId: connection.id,
        accountIdentifier: accountIdentifier || null,
        conid: conid || null,
        originalCurrency: currency,
        instrumentType: 'stock',
        executions: [syntheticExecution],
        executionData: [syntheticExecution],
        notes: 'Imported from IBKR Open Positions because no stock execution history was present; cost basis came from IBKR position data.',
        isSyntheticOpenPosition: true,
        syntheticReason: 'ibkr_open_stock_position_without_execution'
      }
    };
  }

  getOpenPositionSymbol(record) {
    const rawSymbol = getRecordValue(record, ['Symbol', 'LocalSymbol', 'Local Symbol']);
    if (!rawSymbol) return null;

    const symbol = String(rawSymbol).trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9.\-]{0,15}$/.test(symbol)) {
      return null;
    }

    return symbol;
  }

  getOpenPositionQuantity(record, explicitOpenPositionsSection) {
    const candidates = explicitOpenPositionsSection
      ? ['Position', 'Position Quantity', 'Open Quantity', 'Quantity', 'Qty']
      : ['Position', 'Position Quantity', 'Open Quantity'];
    const quantity = parseOpenPositionNumber(getRecordValue(record, candidates));
    return Number.isFinite(quantity) ? normalizePositionQuantity(quantity) : quantity;
  }

  getFirstFiniteRecordNumber(record, fields) {
    for (const field of fields) {
      const value = parseOpenPositionNumber(getRecordValue(record, [field]));
      if (Number.isFinite(value)) {
        return value;
      }
    }
    return null;
  }

  extractOpenPositionStatementDate(csvData) {
    const dates = [];
    const lines = String(csvData || '').split(/\r?\n/);

    for (const line of lines) {
      if (!line || !line.trim()) continue;
      const fields = parseCsvLine(line);
      const normalizedLine = fields.map(normalizeHeader).join('|');
      if (!/statement|period|todate|reportdate|generated|asofdate|positiondate/.test(normalizedLine)) {
        continue;
      }

      fields.forEach(field => {
        const date = normalizeDateString(field);
        if (date) dates.push(date);
      });
    }

    return dates.length > 0 ? dates[dates.length - 1] : null;
  }

  // existingPositions holds only the latest open row per symbol/conid, so a
  // position split across rows (e.g. a dividend reinvestment added later) was
  // undercounted and a duplicate synthetic trade was created on every sync.
  getAllExistingOpenPositions(existingContext = {}) {
    if (Array.isArray(existingContext.existingOpenPositions)) {
      return existingContext.existingOpenPositions;
    }
    return [...new Set(Object.values(existingContext.existingPositions || {}))];
  }

  openPositionAlreadyRepresented(openTrade, parsedTrades = [], existingContext = {}) {
    const parsedOpenTrade = parsedTrades.some(trade => {
      const isOpen = !trade.exitPrice && !trade.exit_time && !trade.exitTime && !trade.exit_price;
      return isOpen && this.tradesRepresentSameStockPosition(openTrade, trade);
    });
    if (parsedOpenTrade) return true;

    const uniqueExistingPositions = this.getAllExistingOpenPositions(existingContext);
    for (const existingPosition of uniqueExistingPositions) {
      if (this.tradesRepresentSameStockPosition(openTrade, existingPosition)) {
        return true;
      }
    }

    return false;
  }

  tradesRepresentSameStockPosition(left, right) {
    if (!left || !right) return false;

    const leftInstrumentType = left.instrumentType || left.instrument_type || 'stock';
    const rightInstrumentType = right.instrumentType || right.instrument_type || 'stock';
    if (leftInstrumentType !== 'stock' || rightInstrumentType !== 'stock') {
      return false;
    }

    const leftAccount = left.accountIdentifier || left.account_identifier || null;
    const rightAccount = right.accountIdentifier || right.account_identifier || null;
    if (leftAccount && rightAccount && String(leftAccount) !== String(rightAccount)) {
      return false;
    }

    const leftConid = left.conid ? String(left.conid) : null;
    const rightConid = right.conid ? String(right.conid) : null;
    if (leftConid && rightConid) {
      return leftConid === rightConid;
    }

    return String(left.symbol || '').toUpperCase() === String(right.symbol || '').toUpperCase();
  }

  /**
   * Get existing positions and executions for context-aware parsing
   */
  async getExistingContext(userId) {
    // Helper function to build composite key for options
    // For options: symbol_strike_expiration_type (e.g., "GIS_66_2024-02-23_call")
    // For stocks: just symbol
    const buildPositionKey = (row) => {
      // CFDs share tickers with stocks; key them apart (see ibkrCfdPositionKey).
      if (row.instrument_type === 'cfd') return `${row.symbol}__cfd`;
      if (row.instrument_type === 'option' && row.strike_price && row.expiration_date && row.option_type) {
        // Format expiration date consistently (YYYY-MM-DD)
        const expDate = row.expiration_date instanceof Date
          ? row.expiration_date.toISOString().split('T')[0]
          : String(row.expiration_date).split('T')[0];
        // Normalize strike price to remove trailing zeros (66.0000 -> 66)
        const normalizedStrike = parseFloat(row.strike_price);
        return `${row.symbol}_${normalizedStrike}_${expDate}_${row.option_type}`;
      }
      return row.symbol;
    };

    // Fetch open positions with option fields and conid
    const openPositionsQuery = `
      SELECT id, symbol, side, quantity, entry_price, entry_time, trade_date, commission, broker, executions,
             instrument_type, strike_price, expiration_date, option_type, conid, account_identifier
      FROM trades
      WHERE ${realTradeSql()} AND user_id = $1
      AND exit_price IS NULL
      AND exit_time IS NULL
      ORDER BY symbol, entry_time
    `;
    const openPositionsResult = await db.query(openPositionsQuery, [userId]);

    // Fetch completed trades for duplicate detection with option fields and conid
    const completedTradesQuery = `
      SELECT id, symbol, executions, instrument_type, strike_price, expiration_date, option_type, conid
      FROM trades
      WHERE ${realTradeSql()} AND user_id = $1
      AND exit_price IS NOT NULL
      AND executions IS NOT NULL
      ORDER BY symbol, entry_time
    `;
    const completedTradesResult = await db.query(completedTradesQuery, [userId]);

    // Build existing positions map with composite keys for options. The map
    // keeps one row per key; existingOpenPositions keeps every open row so
    // quantity reconciliation sees positions split across several trades.
    const existingPositions = {};
    const existingOpenPositions = [];
    openPositionsResult.rows.forEach(row => {
      let parsedExecutions = [];
      if (row.executions) {
        try {
          parsedExecutions = typeof row.executions === 'string'
            ? JSON.parse(row.executions)
            : row.executions;
        } catch (e) {
          parsedExecutions = [];
        }
      }

      // Build composite key for options to keep different contracts separate
      const positionKey = buildPositionKey(row);

      const positionData = {
        id: row.id,
        symbol: row.symbol,
        side: row.side,
        quantity: parseFloat(row.quantity) || 0,
        entryPrice: parseFloat(row.entry_price),
        entryTime: row.entry_time,
        tradeDate: row.trade_date,
        commission: parseFloat(row.commission) || 0,
        broker: row.broker,
        executions: parsedExecutions,
        // Include option metadata for matching
        instrumentType: row.instrument_type,
        strikePrice: row.strike_price ? parseFloat(row.strike_price) : null,
        expirationDate: row.expiration_date,
        optionType: row.option_type,
        conid: row.conid,
        accountIdentifier: row.account_identifier || null,
        account_identifier: row.account_identifier || null
      };

      existingOpenPositions.push({ positionKey, positionData });

      // Store by composite key (primary)
      existingPositions[positionKey] = positionData;

      // Also store by conid key if available (for IBKR reliable matching)
      if (row.conid) {
        existingPositions[`conid_${row.conid}`] = positionData;
      }
    });

    // Build existing executions map with composite keys for options
    const existingExecutions = {};
    completedTradesResult.rows.forEach(row => {
      let parsedExecutions = [];
      if (row.executions) {
        try {
          parsedExecutions = typeof row.executions === 'string'
            ? JSON.parse(row.executions)
            : row.executions;
        } catch (e) {
          parsedExecutions = [];
        }
      }

      // Use composite key for options
      const executionKey = buildPositionKey(row);
      if (!existingExecutions[executionKey]) {
        existingExecutions[executionKey] = [];
      }
      existingExecutions[executionKey].push(...parsedExecutions);

      // Also store by conid key if available (for IBKR reliable matching)
      if (row.conid) {
        const conidKey = `conid_${row.conid}`;
        if (!existingExecutions[conidKey]) {
          existingExecutions[conidKey] = [];
        }
        existingExecutions[conidKey].push(...parsedExecutions);
      }
    });

    // Add open position executions (using the same keys as existingPositions),
    // from every open row rather than only the last one stored per key.
    existingOpenPositions.forEach(({ positionKey, positionData }) => {
      const keys = positionData.conid ? [positionKey, `conid_${positionData.conid}`] : [positionKey];
      for (const key of keys) {
        if (!existingExecutions[key]) {
          existingExecutions[key] = [];
        }
        existingExecutions[key].push(...positionData.executions);
      }
    });

    return {
      existingPositions,
      existingOpenPositions: existingOpenPositions.map(entry => entry.positionData),
      existingExecutions,
      userId
    };
  }

  /**
   * Get existing trades for duplicate checking
   */
  async getExistingTradesForDuplicateCheck(userId, incomingTrades = []) {
    if (!Array.isArray(incomingTrades) || incomingTrades.length === 0) {
      return [];
    }

    const { minDate, maxDate } = this.getTradeDateRange(incomingTrades);
    const params = [userId];

    let query = `
      SELECT id, symbol, side, quantity, entry_price, exit_price, entry_time, exit_time,
             pnl, executions, trade_date, instrument_type, strike_price,
             expiration_date, option_type, conid, account_identifier,
             stop_loss, contract_size, point_value, underlying_asset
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
   */
  isDuplicateTrade(newTrade, existingTrades, context) {
    if (!newTrade || !Array.isArray(existingTrades)) {
      return false;
    }

    const symbol = newTrade.symbol?.toUpperCase();
    const newInstrumentType = newTrade.instrumentType || newTrade.instrument_type || 'stock';
    const newConid = newTrade.conid ? String(newTrade.conid) : null;
    const newAccountIdentifier = newTrade.accountIdentifier || newTrade.account_identifier || null;

    for (const existing of existingTrades) {
      const existingSymbol = existing.symbol?.toUpperCase();
      const existingInstrumentType = existing.instrument_type || 'stock';
      const existingConid = existing.conid ? String(existing.conid) : null;
      const existingAccountIdentifier = existing.account_identifier || null;

      if (newAccountIdentifier && existingAccountIdentifier && newAccountIdentifier !== existingAccountIdentifier) {
        continue;
      }

      const conidMatch = newConid && existingConid && newConid === existingConid;
      const symbolMatch = existingSymbol === symbol;

      if (!conidMatch && !symbolMatch) continue;
      if (!conidMatch && existingInstrumentType !== newInstrumentType) continue;

      if (!conidMatch && newInstrumentType === 'option') {
        const optionTypeMatches = !newTrade.optionType || !existing.option_type || newTrade.optionType === existing.option_type;
        const strikeMatches = newTrade.strikePrice == null || existing.strike_price == null ||
          Math.abs(parseFloat(newTrade.strikePrice) - parseFloat(existing.strike_price)) < 0.0001;
        const expirationMatches = !newTrade.expirationDate || !existing.expiration_date ||
          this.extractDateString(newTrade.expirationDate) === this.extractDateString(existing.expiration_date);

        if (!optionTypeMatches || !strikeMatches || !expirationMatches) {
          continue;
        }
      }

      // Check execution data match
      if (newTrade.executionData && existing.executions) {
        let existingExecs = existing.executions;
        if (typeof existingExecs === 'string') {
          try {
            existingExecs = JSON.parse(existingExecs);
          } catch {
            existingExecs = [];
          }
        }

        // Deduplicate new trade's executions before comparison to prevent
        // doubled executions from inflating the count (e.g., when conid vs composite key mismatch
        // causes the parser to add executions twice)
        const uniqueNewExecs = [];
        for (const exec of newTrade.executionData) {
          const isDupe = uniqueNewExecs.some(u => this.executionsMatch(u, exec));
          if (!isDupe) uniqueNewExecs.push(exec);
        }

        const matchingCount = uniqueNewExecs.filter(newExecution =>
          existingExecs.some(existingExecution => this.executionsMatch(newExecution, existingExecution))
        ).length;

        if (matchingCount > 0) {
          // Only mark as duplicate if the new trade doesn't have MORE executions
          // If new trade has more executions, it contains additional data (like partial closes)
          const newExecCount = uniqueNewExecs.length;
          const existingExecCount = existingExecs.length;

          if (newExecCount <= existingExecCount) {
            console.log(`[IBKR] Duplicate detected: ${symbol} (${matchingCount} matching executions, new: ${newExecCount}, existing: ${existingExecCount})`);
            return true;
          } else {
            // New trade has MORE executions - this might be an update with partial closes
            console.log(`[IBKR] Trade ${symbol} has ${newExecCount} executions vs ${existingExecCount} existing - NOT duplicate (has additional data)`);
            // Mark for update handling
            newTrade.isUpdate = true;
            newTrade.existingTradeId = newTrade.existingTradeId || existing.id;
            return false;
          }
        }
      }

      // Fallback: compare entry time, price, and quantity
      const entryTimeMatch = Math.abs(
        new Date(existing.entry_time).getTime() -
        new Date(newTrade.entryTime).getTime()
      ) < 1000;

      const entryPriceMatch = Math.abs(
        parseFloat(existing.entry_price) -
        parseFloat(newTrade.entryPrice)
      ) < 0.01;

      const existingQuantity = parseFloat(existing.quantity);
      const newQuantity = parseFloat(newTrade.quantity);
      const quantityMatch = Number.isFinite(existingQuantity) && Number.isFinite(newQuantity)
        && quantitiesMatch(existingQuantity, newQuantity);

      if (entryTimeMatch && entryPriceMatch && quantityMatch) {
        return true;
      }

      if (newTrade.exitPrice && existing.exit_price) {
        const exitPriceMatch = Math.abs(
          parseFloat(existing.exit_price) -
          parseFloat(newTrade.exitPrice)
        ) < 0.01;

        const pnlMatch = Math.abs(
          parseFloat(existing.pnl || 0) -
          parseFloat(newTrade.pnl || 0)
        ) < 0.01;

        if (entryTimeMatch && entryPriceMatch && exitPriceMatch && pnlMatch) {
          console.log(`[IBKR] Duplicate detected by closed-trade fields: ${symbol}`);
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Prepare trade data for insertion
   */
  prepareTrade(tradeData) {
    const sourceCurrency = tradeData.originalCurrency || tradeData.original_currency || tradeData.currency || 'USD';

    return {
      ...tradeData,
      broker: tradeData.broker || 'ibkr',
      originalCurrency: String(sourceCurrency).toUpperCase(),
      exchangeRate: tradeData.exchangeRate || tradeData.exchange_rate || 1.0,
      // Ensure required fields have defaults
      commission: tradeData.commission || 0,
      fees: tradeData.fees || 0
    };
  }

  /**
   * Filter trades by date range
   */
  filterByDateRange(trades, startDate, endDate) {
    return trades.filter(trade => {
      // Source executions were range-filtered before reconstruction. An update
      // may close a position opened before that range and must keep its ID.
      if (trade.isUpdate && trade.existingTradeId) return true;
      const tradeDate = new Date(trade.tradeDate || trade.entryTime);

      if (startDate && tradeDate < new Date(startDate)) {
        return false;
      }

      if (endDate && tradeDate > new Date(endDate)) {
        return false;
      }

      return true;
    });
  }

  extractDateString(value) {
    if (!value) return null;

    if (value instanceof Date) {
      return value.toISOString().split('T')[0];
    }

    const stringValue = String(value);
    if (stringValue.includes('T')) {
      return stringValue.split('T')[0];
    }

    const parsed = new Date(stringValue);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().split('T')[0];
  }

  getTradeDateRange(trades) {
    const dateStrings = trades
      .map(trade => this.extractDateString(trade.tradeDate || trade.exitTime || trade.entryTime))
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

  buildReportRequestParams(flexToken, queryId, options = {}) {
    const params = {
      t: flexToken,
      q: queryId,
      v: '3'
    };

    // Credential validation intentionally stays override-free. Actual syncs
    // use an explicit window because IBKR can ignore the saved query period and
    // silently return only one day. IBKR documents a maximum override of 365 days.
    if (!options.overrideDates) return params;

    const normalizedEnd = options.endDate
      ? normalizeDateString(options.endDate)
      : new Date().toISOString().slice(0, 10);
    const normalizedStart = options.startDate ? normalizeDateString(options.startDate) : null;

    if (!normalizedEnd || (options.startDate && !normalizedStart)) {
      throw new Error('Invalid IBKR sync date range');
    }
    if (normalizedStart && normalizedStart > normalizedEnd) {
      throw new Error('IBKR sync start date must be on or before end date');
    }

    const earliestDate = new Date(`${normalizedEnd}T00:00:00Z`);
    earliestDate.setUTCDate(earliestDate.getUTCDate() - (MAX_FLEX_OVERRIDE_DAYS - 1));
    const earliestStart = earliestDate.toISOString().slice(0, 10);
    const effectiveStart = normalizedStart && normalizedStart > earliestStart
      ? normalizedStart
      : earliestStart;

    params.fd = effectiveStart.replace(/-/g, '');
    params.td = normalizedEnd.replace(/-/g, '');
    return params;
  }

  executionsMatch(left, right) {
    return executionIdentityMatches(left, right);
  }

  /**
   * Get human-readable error message for IBKR error codes
   */
  getErrorMessage(errorCode, defaultMessage) {
    // Error codes per official IBKR Flex Web Service Version 3 documentation
    const errorMessages = {
      '1001': 'IBKR could not generate the statement right now. This is temporary — please try again in a few minutes.',
      '1003': 'Statement not available. Your Flex Query may have no data for the configured period, or the query was just created. Try running it manually in IBKR first.',
      '1004': 'Statement is incomplete. Please try again shortly.',
      '1005': 'Settlement data is not ready yet. Please try again shortly.',
      '1006': 'FIFO P/L data is not ready yet. Please try again shortly.',
      '1007': 'MTM P/L data is not ready yet. Please try again shortly.',
      '1008': 'MTM and FIFO P/L data is not ready yet. Please try again shortly.',
      '1009': 'IBKR server is under heavy load. Please try again shortly.',
      '1010': 'Legacy Flex Queries are no longer supported. Please convert your query to an Activity Flex Query in IBKR.',
      '1011': 'Service account is inactive. Please check your IBKR account status.',
      '1012': 'Flex Token has expired. IBKR tokens expire after 6 hours by default. Generate a new token in IBKR (Performance & Reports > Flex Queries > Flex Web Service Configuration) and set "Should Expire After" to 1 Year, then choose Reconnect on this connection and paste the new token.',
      '1013': "IP restriction — this server's IP is not authorised for your Flex Token. Add it in IBKR: Performance & Reports > Flex Queries > gear icon > Flex Web Service.",
      '1014': 'Query is invalid. Please verify your Flex Query ID in IBKR.',
      '1015': 'Flex Token is invalid. Please generate a new token in IBKR: Performance & Reports > Flex Queries > gear icon > Flex Web Service.',
      '1016': 'Account is invalid. Please check your IBKR account configuration.',
      '1017': 'Reference code is invalid.',
      '1018': 'IBKR rate limit reached (max 10 requests per minute per token). Please wait before trying again.',
      '1019': 'Statement is being generated — please wait a moment and try again.',
      '1020': 'Invalid request. Please check your Flex Token and Query ID.',
      '1021': 'Statement could not be retrieved right now. Please try again shortly.',
      '1025': 'IBKR temporarily locked this Flex Token after too many failed report attempts. Stop retrying and wait before testing the connection again.',
    };

    return errorMessages[errorCode] || defaultMessage || `IBKR Error ${errorCode}: ${defaultMessage}`;
  }

  /**
   * Sleep helper
   */
  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

module.exports = new IBKRService();
module.exports.isIBKRCredentialError = isIBKRCredentialError;
module.exports.IBKR_CREDENTIAL_ERROR_CODES = IBKR_CREDENTIAL_ERROR_CODES;
module.exports.IBKR_REAUTH_INSTRUCTIONS = IBKR_REAUTH_INSTRUCTIONS;
