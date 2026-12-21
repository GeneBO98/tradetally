const { parseInstrumentData } = require('../../utils/csv/shared');
const { normalizePositionQuantity, addQuantity, quantitiesMatch } = require('../../utils/tradeQuantity');
const { realTradeSql } = require('../../utils/sampleDataSql');
const axios = require('axios');
const Trade = require('../../models/Trade');
const BrokerConnection = require('../../models/BrokerConnection');
const AnalyticsCache = require('../analyticsCache');
const OptionStrategyGroupingService = require('../optionStrategyGroupingService');
const cache = require('../../utils/cache');
const db = require('../../config/database');
const { dateInTimezone } = require('../pnlEngine');
const { getUserTimezone } = require('../../utils/timezone');
const {
  buildPositionCycles,
  stampSyncIdentity,
  weightedAverage,
  importCycleTrades,
  finishImport,
  baseFillId,
  sigfig,
  toIso
} = require('./positionCycles');

const TOKEN_REFRESH_BUFFER = 5 * 60 * 1000;

function invalidateInMemoryCache(userId) {
  const cacheKeys = Object.keys(cache.data || {}).filter(key =>
    key.startsWith(`analytics:user_${userId}:`)
  );
  cacheKeys.forEach(key => cache.del(key));
}

function toDateOnly(value) {
  if (!value) return null;
  // Offset timestamps (e.g. 2026-07-03T19:30:00-05:00) carry the broker's
  // local calendar date in the string itself; converting through
  // toISOString() would shift evening trades to the next UTC day.
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value).slice(0, 10);
  }
  return date.toISOString().split('T')[0];
}

/** Option and futures columns a contract symbol spells out. */
function contractFields(instrumentType, symbol) {
  if (instrumentType !== 'option' && instrumentType !== 'future') return {};
  const parsed = parseInstrumentData(symbol, { is_future: instrumentType === 'future' });
  return parsed.instrumentType === instrumentType ? parsed : {};
}

class OAuthBrokerBase {
  /** Instrument type for an order whose asset class is missing. */
  static instrumentTypeFromSymbol(symbol) {
    return parseInstrumentData(symbol).instrumentType;
  }

  constructor(config) {
    this.config = config;
  }

  isConfigured() {
    return Boolean(this.config.clientId && this.config.clientSecret && this.config.redirectUri);
  }

  getAuthorizationUrl(state, options = {}) {
    const url = new URL(this.config.authorizationUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.config.clientId);
    url.searchParams.set('redirect_uri', this.config.redirectUri);
    url.searchParams.set('state', state);
    const scope = this.getScope(options);
    if (scope) {
      url.searchParams.set('scope', scope);
    }
    this.applyAuthorizationParams(url, options);
    return url.toString();
  }

  getScope() {
    return this.config.scope;
  }

  applyAuthorizationParams() {}

  async exchangeCodeForTokens(code) {
    const response = await axios.post(
      this.config.tokenUrl,
      new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.config.redirectUri,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    return this.normalizeTokenResponse(response.data);
  }

  async refreshAccessToken(refreshToken) {
    const response = await axios.post(
      this.config.tokenUrl,
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    return this.normalizeTokenResponse(response.data, refreshToken);
  }

  normalizeTokenResponse(data, fallbackRefreshToken = null) {
    const statedExpiresIn = Number(data.expires_in || data.expiresIn || 0);
    const refreshToken = data.refresh_token || data.refreshToken || fallbackRefreshToken;
    const refreshExpiresIn = Number(data.refresh_token_expires_in || data.refreshExpiresIn || 0);
    // A response with neither an expiry nor a refresh token (Alpaca) is a
    // token that lasts until the user revokes it. Guessing an hour for it
    // would mark the connection expired with no way to renew it. With a
    // refresh token, an unstated expiry is assumed to be an hour.
    const expiresIn = statedExpiresIn || (refreshToken ? 3600 : 0);
    return {
      accessToken: data.access_token || data.accessToken,
      refreshToken,
      expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : null,
      refreshTokenExpiresAt: refreshExpiresIn ? new Date(Date.now() + refreshExpiresIn * 1000) : null,
      scopes: typeof data.scope === 'string' ? data.scope.split(/\s+/).filter(Boolean) : (data.scope || [])
    };
  }

  async ensureValidToken(connection) {
    const expiresAt = connection.oauthTokenExpiresAt ? new Date(connection.oauthTokenExpiresAt) : null;
    // No expiry and nothing to renew it with: the token is valid until the
    // broker rejects it, which syncTrades turns into a reconnect prompt.
    if (!expiresAt && !connection.oauthRefreshToken && connection.oauthAccessToken) {
      return { accessToken: connection.oauthAccessToken, needsReauth: false };
    }
    if (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() - Date.now() < TOKEN_REFRESH_BUFFER) {
      if (!connection.oauthRefreshToken) {
        await BrokerConnection.updateStatus(connection.id, 'expired', `${this.config.displayName} authentication expired. Please reconnect.`);
        return { accessToken: null, needsReauth: true };
      }

      try {
        const tokens = await this.refreshAccessToken(connection.oauthRefreshToken);
        await BrokerConnection.updateOAuthTokens(
          connection.id,
          tokens.accessToken,
          tokens.refreshToken,
          tokens.expiresAt,
          tokens.refreshTokenExpiresAt
        );
        return { accessToken: tokens.accessToken, needsReauth: false };
      } catch (error) {
        await BrokerConnection.updateStatus(connection.id, 'expired', `${this.config.displayName} authentication expired. Please reconnect.`);
        return { accessToken: null, needsReauth: true };
      }
    }

    return { accessToken: connection.oauthAccessToken, needsReauth: false };
  }

  async createConnectionFromTokens(userId, tokens, options = {}) {
    const profile = await this.fetchConnectionProfile(tokens.accessToken, options);
    const connection = await BrokerConnection.create(userId, {
      brokerType: this.config.brokerType,
      oauthAccessToken: tokens.accessToken,
      oauthRefreshToken: tokens.refreshToken,
      oauthTokenExpiresAt: tokens.expiresAt,
      oauthRefreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
      oauthScopes: tokens.scopes,
      externalAccountId: profile.externalAccountId,
      externalUserId: profile.externalUserId,
      brokerEnvironment: options.environment || profile.environment || null,
      brokerMetadata: profile.metadata || {},
      accountLabel: profile.accountLabel || null,
      autoSyncEnabled: false,
      syncFrequency: 'daily'
    });
    await BrokerConnection.updateStatus(connection.id, 'active', 'OAuth connection successful');
    return BrokerConnection.findById(connection.id, false);
  }

  async fetchConnectionProfile() {
    return {};
  }

  async syncTrades(connection, options = {}) {
    const { accessToken, needsReauth } = await this.ensureValidToken(connection);
    if (needsReauth) {
      throw new Error(`${this.config.displayName} authentication expired. Please reconnect.`);
    }
    try {
      return await this.syncFillHistory(connection, options,
        window => this.fetchExecutions(accessToken, connection, window));
    } catch (error) {
      // A token that cannot be renewed and that the broker no longer accepts
      // (revoked, or expired without saying when). Without this the user
      // sees a bare HTTP 401. Renewable tokens keep their own handling.
      if (error?.response?.status === 401 && !connection.oauthRefreshToken) {
        const message = `${this.config.displayName} authentication expired. Please reconnect.`;
        await BrokerConnection.updateStatus(connection.id, 'expired', message);
        throw new Error(message);
      }
      throw error;
    }
  }

  async fetchExecutions() {
    return [];
  }

  /**
   * Fetch raw executions, rebuild position cycles (one trade per flat -> flat
   * position per symbol, account and instrument type) and import them through
   * positionCycles.importCycleTrades.
   *
   * Stored trades for this connection are fed back in as fills before the
   * cycles are built: every open trade, plus synced trades that closed inside
   * the window. A fetch window rarely reaches back to a position's entry, so
   * without them the closing fill of a position opened on an earlier sync
   * would look like a new opposite position. Cycles made only of stored fills
   * are left alone.
   *
   * fetchRaw({ startDate }) returns the broker's raw executions (or
   * { executions, warnings }); the end date
   * is applied to whole cycles, never to the fetch, so a position that closes
   * after it is not stored truncated.
   */
  async syncFillHistory(connection, options, fetchRaw) {
    const { startDate, endDate, syncLogId, importLimit = null } = options;
    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'fetching');
    // fetchRaw returns the executions, or { executions, warnings } when the
    // fetch itself has something to report (e.g. a paging cap).
    const raw = await fetchRaw({ startDate });
    const rawExecutions = Array.isArray(raw) ? raw : (raw?.executions || []);
    const fetchWarnings = Array.isArray(raw) ? [] : (raw?.warnings || []);
    if (syncLogId) {
      await BrokerConnection.updateSyncLog(syncLogId, 'parsing', { tradesFetched: rawExecutions.length });
    }

    const fetched = this.toCycleFills(rawExecutions);
    const { fills, legacy } = await this.seedStoredFills(connection, fetched, startDate);
    const { cycles, stats } = buildPositionCycles(fills);
    const timezone = await getUserTimezone(connection.userId);

    let unchangedLegacy = 0;
    const trades = [];
    for (const cycle of cycles) {
      if (!cycle.fills.some(fill => fill.fetched)) continue;
      const trade = {
        ...this.cycleToTrade(cycle, timezone),
        lastFillTime: cycle.fills[cycle.fills.length - 1].time
      };
      const legacyIds = [...new Set(cycle.fills.map(fill => fill.legacyTradeId).filter(Boolean))];
      if (legacyIds.length) {
        // A position that includes a trade stored by the old per-lot pairing.
        const isNew = cycle.fills.some(fill => fill.fetched && !fill.legacyTradeId && !fill.storedTradeId);
        if (!isNew) {
          unchangedLegacy++;
          continue;
        }
        const [legacyId] = legacyIds;
        const adoptable = legacyIds.length === 1
          && legacy.get(legacyId)?.adoptable
          && cycle.fills[0].legacyTradeId === legacyId;
        if (adoptable) trade.adoptTradeId = legacyId;
        else trade.legacyBlocked = true;
      }
      trades.push(trade);
    }

    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'importing');
    const result = await importCycleTrades(connection, trades, {
      brokerType: this.config.brokerType,
      logPrefix: this.config.logPrefix,
      startDate,
      endDate,
      importLimit,
      timezone,
      warnings: [...fetchWarnings, ...this.describeStats(stats)],
      legacyCheck: (trade, rows) => this.checkLegacyCycle(trade, rows),
      // Old pairing dated trades by their exit day, in broker time.
      legacyPadDays: 1,
      finish: outcome => this.finishCycleImport(connection.userId, outcome)
    });
    result.duplicates += unchangedLegacy;
    return result;
  }

  /** Normalized fills -> cycle fills with market keys and stable ids. */
  toCycleFills(rawExecutions = []) {
    const fills = [];
    rawExecutions.forEach((raw, index) => {
      const fill = this.mapExecutionToFill(raw);
      if (!fill) return;
      const quantity = Math.abs(Number(fill.quantity));
      const price = Number(fill.price);
      if (!(quantity > 0) || !(price > 0) || !toIso(fill.time) || !['buy', 'sell'].includes(fill.action)) return;
      fills.push(this.normalizeCycleFill({ ...fill, quantity, price }, { fetched: true, sequence: index + 1 }));
    });
    return uniqueExecutionIds(fills);
  }

  normalizeCycleFill(fill, meta = {}) {
    const symbol = String(fill.symbol).trim().toUpperCase();
    const instrumentType = fill.instrumentType || 'stock';
    const accountIdentifier = fill.accountIdentifier || null;
    const normalized = {
      ...fill,
      // Strings stay as the broker sent them (an offset keeps the broker's
      // local date, see toDateOnly); Date objects or epoch numbers become ISO
      // so stored executions and date queries never see "Thu Oct 01 ...".
      time: typeof fill.time === 'string' ? fill.time : (toIso(fill.time) || fill.time),
      symbol,
      instrumentType,
      accountIdentifier,
      commission: Number(fill.commission) || 0,
      fees: Number(fill.fees) || 0,
      currency: fill.currency ?? null,
      marketKey: `${symbol}|${accountIdentifier || ''}|${instrumentType}`,
      allowShort: this.config.allowShort !== false,
      ...meta
    };
    normalized.executionId = this.fillExecutionId(normalized);
    return normalized;
  }

  /**
   * Stable identity of one broker fill across syncs, stored as execution_id.
   * A broker fill/execution id when the service supplies one (executionId);
   * else the order id when each raw record is one order (config
   * orderIdIsFillId: the record can grow on a later sync as the order fills,
   * so quantity and price must stay out of the id); else the order leg
   * (order id, symbol, side). Rows stored by the old pairing kept only the
   * order id, so the id must be derivable from it.
   */
  fillExecutionId(fill) {
    if (fill.executionId != null && fill.executionId !== '') return String(fill.executionId);
    const symbol = String(fill.symbol || '').trim().toUpperCase();
    if (fill.orderId != null && fill.orderId !== '') {
      return this.config.orderIdIsFillId ? String(fill.orderId) : `${fill.orderId}|${symbol}|${fill.action}`;
    }
    return [symbol, fill.action, toIso(fill.time), sigfig(Math.abs(Number(fill.quantity))), sigfig(Number(fill.price))].join('|');
  }

  /** Broker-specific execution fields kept on every stored execution. */
  executionExtra() {
    return {};
  }

  toCycleExecution(fill, opening) {
    return {
      action: fill.action,
      type: fill.action === opening ? 'entry' : 'exit',
      quantity: fill.quantity,
      price: fill.price,
      datetime: fill.time,
      commission: fill.commission || 0,
      fees: fill.fees || 0,
      execution_id: String(fill.executionId),
      order_id: fill.orderId != null ? String(fill.orderId) : null,
      ...this.executionExtra(fill)
    };
  }

  cycleToTrade(cycle, timezone) {
    const opening = cycle.side === 'long' ? 'buy' : 'sell';
    const entries = cycle.fills.filter(fill => fill.action === opening);
    const exits = cycle.fills.filter(fill => fill.action !== opening);
    const executions = stampSyncIdentity(cycle.fills.map(fill => this.toCycleExecution(fill, opening)), cycle);
    const first = cycle.fills[0];
    return {
      symbol: cycle.symbol,
      side: cycle.side,
      quantity: entries.reduce((sum, fill) => addQuantity(sum, fill.quantity), 0),
      entryPrice: weightedAverage(entries),
      exitPrice: cycle.closedAt ? weightedAverage(exits) : null,
      entryTime: cycle.openedAt,
      exitTime: cycle.closedAt,
      tradeDate: dateInTimezone(cycle.openedAt, timezone),
      commission: cycle.fills.reduce((sum, fill) => sum + (fill.commission || 0), 0),
      fees: cycle.fills.reduce((sum, fill) => sum + (fill.fees || 0), 0),
      broker: this.config.brokerType,
      ...contractFields(first.instrumentType, cycle.symbol),
      instrumentType: first.instrumentType || 'stock',
      accountIdentifier: first.accountIdentifier || null,
      // As the per-lot pairing did: the opening fill's currency and rate
      // (Trading 212 reports both; the others leave them unset -> USD, 1).
      originalCurrency: first.currency || null,
      exchangeRate: first.fxRate || 1,
      executionData: executions,
      broker_trade_id: `${this.config.brokerType}:${first.executionId}`
    };
  }

  /**
   * Stored trades of this connection fed back into the cycle builder, merged
   * with the fetched fills (a fetched fill replaces its stored copy).
   *
   * Synced rows (broker_trade_id set) come back fill for fill. Open rows from
   * the old per-lot pairing (no broker_trade_id) are seeded too, so their
   * close is recognised; one is adoptable (updated in place) only when it
   * holds a single fill no other stored row shares. Anything else, such as a
   * scale-in stored as several open lots, is left alone with a warning.
   */
  async seedStoredFills(connection, fetched, startDate) {
    const params = [connection.userId, this.config.brokerType, connection.id];
    // Synced trades that closed on or after the earliest fill this sync can
    // see (the start date, or a broker's default window when there is none)
    // may share fills with it: without their earlier fills, a closing fill
    // looks like a new opposite position.
    const cutoffs = [startDate ? toDateOnly(startDate) : null,
      ...fetched.map(fill => toIso(fill.time)?.slice(0, 10))].filter(Boolean).sort();
    let closedClause = '';
    if (cutoffs.length) {
      params.push(cutoffs[0]);
      closedClause = "OR (broker_trade_id IS NOT NULL AND exit_time >= $4::date - INTERVAL '1 day')";
    }
    // Deleting a connection nulls broker_connection_id on its trades. Synced
    // rows that name their account are still safe to feed back after the
    // account is reconnected: cycles are keyed by account, so they can only
    // join that account's fills.
    const stored = await db.query(
      `SELECT id, symbol, side, account_identifier, instrument_type, broker_trade_id, exit_time, original_currency, executions
         FROM trades
        WHERE user_id = $1 AND broker = $2
          AND (broker_connection_id = $3
               OR (broker_connection_id IS NULL AND broker_trade_id IS NOT NULL AND account_identifier IS NOT NULL))
          AND (exit_time IS NULL ${closedClause})`,
      params
    );
    const legacy = new Map();
    if (!stored.rows.length) return { fills: fetched, legacy };

    const seeds = [];
    for (const row of stored.rows) {
      const isLegacy = row.broker_trade_id == null;
      if (isLegacy && row.exit_time != null) continue;
      // On a broker that cannot short, an old open short is a phantom the
      // per-lot pairing made from a sell of shares bought before the window.
      if (isLegacy && row.side === 'short' && this.config.allowShort === false) continue;
      const executions = parseExecutions(row.executions);
      const converted = executions.map(execution => this.storedExecutionToFill(execution, row, isLegacy, connection)).filter(Boolean);
      if (!converted.length || converted.length !== executions.length) continue;
      if (isLegacy) {
        legacy.set(String(row.id), {
          adoptable: converted.length === 1,
          fillIds: converted.map(fill => fill.executionId)
        });
      }
      seeds.push(...converted);
    }

    if (legacy.size) {
      // A fill held by any other row (a closed lot of the same entry, another
      // open lot) means the open row is only part of the position.
      const symbols = [...new Set(stored.rows.filter(row => legacy.has(String(row.id))).map(row => String(row.symbol).toUpperCase()))];
      const related = await db.query(
        `SELECT id, symbol, account_identifier, instrument_type, executions
           FROM trades
          WHERE user_id = $1 AND broker = $2 AND broker_trade_id IS NULL AND symbol = ANY($3)`,
        [connection.userId, this.config.brokerType, symbols]
      );
      const owners = new Map();
      for (const row of related.rows) {
        for (const execution of parseExecutions(row.executions)) {
          const fill = this.storedExecutionToFill(execution, row, true, connection);
          if (!fill) continue;
          if (!owners.has(fill.executionId)) owners.set(fill.executionId, new Set());
          owners.get(fill.executionId).add(String(row.id));
        }
      }
      for (const [id, entry] of legacy) {
        if (entry.fillIds.some(fillId => [...(owners.get(fillId) || [])].some(owner => owner !== id))) {
          entry.adoptable = false;
        }
      }
    }

    const byBaseId = new Map(fetched.map(fill => [baseFillId(fill.executionId), fill]));
    const seen = new Set();
    const merged = [...fetched];
    for (const seed of seeds) {
      const match = byBaseId.get(baseFillId(seed.executionId));
      if (match) {
        if (seed.legacyTradeId) match.legacyTradeId = seed.legacyTradeId;
        if (seed.storedTradeId) match.storedTradeId = seed.storedTradeId;
        continue;
      }
      if (seen.has(seed.executionId)) continue;
      seen.add(seed.executionId);
      merged.push(seed);
    }
    return { fills: merged, legacy };
  }

  /**
   * Instrument type of a stored row. Services that once saved every fill as a
   * stock override this, so an old open option still meets its closing fill.
   */
  storedInstrumentType(row) {
    return row.instrument_type;
  }

  storedExecutionToFill(execution, row, isLegacy) {
    if (!execution || typeof execution !== 'object') return null;
    const action = String(execution.action || '').toLowerCase();
    const quantity = Math.abs(Number(execution.quantity));
    const price = Number(execution.price);
    const time = execution.datetime;
    if (!['buy', 'sell'].includes(action) || !(quantity > 0) || !(price > 0) || !toIso(time)) return null;
    const orderId = execution.order_id ?? execution.orderId ?? null;
    const executionId = isLegacy ? null : execution.execution_id;
    if (!isLegacy && !executionId) return null;
    const id = String(executionId || '');
    return this.normalizeCycleFill({
      symbol: row.symbol,
      action,
      quantity,
      price,
      time,
      commission: execution.commission,
      fees: execution.fees,
      instrumentType: this.storedInstrumentType(row),
      accountIdentifier: row.account_identifier,
      orderId: orderId != null ? String(orderId) : null,
      currency: execution.currency ?? null,
      fxRate: execution.fx_rate ?? null,
      executionId
    }, {
      ...(isLegacy ? { legacyTradeId: String(row.id) } : { storedTradeId: String(row.id) }),
      // Stored halves of a reversal: the close sorts before the open.
      sequence: id.endsWith(':close') ? -2 : (id.endsWith(':open') ? -1 : 0)
    });
  }

  /**
   * Compare a new cycle with rows stored without a broker_trade_id. Rows from
   * the old per-lot pairing are dated by their exit day and hold each fill
   * once per lot it touched, so fields rarely match; their order ids do.
   * Fully covered -> duplicate; partly covered -> left alone with a warning.
   * Other rows (CSV imports, manual entries) keep the old field match.
   */
  checkLegacyCycle(trade, rows) {
    const symbol = String(trade.symbol).toUpperCase();
    const account = trade.accountIdentifier || null;
    const orderIds = new Set(trade.executionData.map(execution => execution.order_id).filter(id => id != null).map(String));
    const exitDate = trade.exitTime ? toDateOnly(trade.exitTime) : null;
    const covered = new Set();
    for (const row of rows) {
      if (String(row.symbol).toUpperCase() !== symbol) continue;
      if (row.account_identifier && account && row.account_identifier !== account) continue;
      if (row.broker === this.config.brokerType) {
        for (const execution of parseExecutions(row.executions)) {
          const id = execution?.order_id ?? execution?.orderId;
          if (id != null && orderIds.has(String(id))) covered.add(String(id));
        }
      }
      if (row.side !== trade.side) continue;
      const rowDate = toDateOnly(row.trade_date);
      if (rowDate !== trade.tradeDate && rowDate !== exitDate) continue;
      const near = (a, b) => Math.abs(Number(a || 0) - Number(b || 0)) < 0.0001;
      // Rows predating execution IDs may have been saved at lower precision.
      if (near(row.quantity, trade.quantity) && near(row.entry_price, trade.entryPrice) && near(row.exit_price, trade.exitPrice)) {
        return { duplicate: true };
      }
    }
    if (!covered.size) return null;
    if (covered.size === orderIds.size) return { duplicate: true };
    return { skip: trade.symbol };
  }

  describeStats(stats) {
    const warnings = [];
    if (stats.unmatchedSellFills) {
      warnings.push(`${stats.unmatchedSellFills} sell fill(s) had no matching buy in the synced history (shares bought before the sync start date or transferred in) and were skipped.`);
    }
    return warnings;
  }

  async finishCycleImport(userId, result) {
    if (result.imported > 0) {
      await OptionStrategyGroupingService.rebuildUserGroupsSafe(userId, `${this.config.logPrefix} broker sync`);
    }
    return finishImport(userId, result, { logPrefix: this.config.logPrefix });
  }

  /**
   * @deprecated Per-lot pairing, superseded by syncFillHistory (position
   * cycles). It stores the whole entry fill on every lot, so scale-outs
   * double quantity and fees once the P&L engine recomputes from executions.
   * Kept only for the mapping tests that pin its output and as the shape of
   * rows imported before the switch (see checkLegacyCycle/seedStoredFills).
   */
  mapExecutionsToTrades(executions) {
    const fills = executions.map(execution => this.mapExecutionToFill(execution)).filter(Boolean);
    if (fills.length > 0) {
      return this.pairFillsToTrades(fills);
    }
    return executions.map(execution => this.mapExecutionToTrade(execution)).filter(Boolean);
  }

  mapExecutionToFill() {
    return null;
  }

  /** @deprecated See mapExecutionsToTrades. */
  pairFillsToTrades(fills) {
    const openLots = new Map();
    const trades = [];

    const sortedFills = [...fills].sort((a, b) => new Date(a.time) - new Date(b.time));
    for (const fill of sortedFills) {
      const key = `${String(fill.symbol).toUpperCase()}|${fill.accountIdentifier || ''}`;
      if (!openLots.has(key)) openLots.set(key, []);
      const lots = openLots.get(key);
      let remaining = normalizePositionQuantity(fill.quantity);

      while (remaining > 0 && lots.length > 0 && lots[0].action !== fill.action) {
        const lot = lots[0];
        const quantity = Math.min(remaining, lot.remainingQuantity);
        // The queued lot is always the chronological opener and the incoming
        // fill the closer. Picking entry/exit by buy/sell direction swapped
        // them for shorts: the cover became the "entry", entryTime landed
        // after exitTime, tradeDate came from the open instead of the close,
        // and a profitable short reported a sign-flipped P&L.
        const entryFill = lot;
        const exitFill = fill;
        const side = lot.action === 'buy' ? 'long' : 'short';
        const pnl = this.calculatePnL(entryFill.price, exitFill.price, quantity, side, entryFill.instrumentType);

        trades.push({
          symbol: fill.symbol,
          side,
          quantity,
          entryPrice: entryFill.price,
          exitPrice: exitFill.price,
          entryTime: entryFill.time,
          exitTime: exitFill.time,
          tradeDate: toDateOnly(exitFill.time),
          commission: (entryFill.commission || 0) + (exitFill.commission || 0),
          fees: (entryFill.fees || 0) + (exitFill.fees || 0),
          pnl,
          broker: this.config.brokerType,
          instrumentType: entryFill.instrumentType || fill.instrumentType || 'stock',
          accountIdentifier: fill.accountIdentifier || lot.accountIdentifier || null,
          originalCurrency: entryFill.currency || fill.currency || null,
          exchangeRate: entryFill.fxRate || fill.fxRate || 1,
          executionData: [
            this.toExecutionData(entryFill, 'entry'),
            this.toExecutionData(exitFill, 'exit')
          ]
        });

        remaining = addQuantity(remaining, -quantity);
        lot.remainingQuantity = addQuantity(lot.remainingQuantity, -quantity);
        if (lot.remainingQuantity <= 0) lots.shift();
      }

      if (remaining > 0) {
        lots.push({ ...fill, remainingQuantity: remaining });
      }
    }

    for (const lots of openLots.values()) {
      for (const lot of lots) {
        trades.push({
          symbol: lot.symbol,
          side: lot.action === 'buy' ? 'long' : 'short',
          quantity: lot.remainingQuantity,
          entryPrice: lot.price,
          exitPrice: null,
          entryTime: lot.time,
          exitTime: null,
          tradeDate: toDateOnly(lot.time),
          commission: lot.commission || 0,
          fees: lot.fees || 0,
          pnl: null,
          broker: this.config.brokerType,
          instrumentType: lot.instrumentType || 'stock',
          accountIdentifier: lot.accountIdentifier || null,
          originalCurrency: lot.currency || null,
          exchangeRate: lot.fxRate || 1,
          executionData: [this.toExecutionData(lot, 'entry')]
        });
      }
    }

    return trades;
  }

  calculatePnL(entryPrice, exitPrice, quantity, side, instrumentType) {
    const multiplier = instrumentType === 'option' ? 100 : 1;
    const diff = Number(exitPrice) - Number(entryPrice);
    const pnl = side === 'long' ? diff * quantity * multiplier : -diff * quantity * multiplier;
    return Math.round(pnl * 100) / 100;
  }

  toExecutionData(fill, type) {
    return {
      action: fill.action,
      type,
      quantity: fill.quantity,
      price: fill.price,
      datetime: fill.time,
      orderId: fill.orderId || null
    };
  }

  mapExecutionToTrade() {
    return null;
  }

  /**
   * @deprecated Import for pairFillsToTrades output; syncTrades no longer
   * uses it. Its order-id duplicate rule drops the second scale-out of a
   * shared entry. Kept for the import-limit tests that call it directly.
   */
  async importTrades(userId, connectionId, trades, { importLimit = null } = {}) {
    let imported = 0;
    let skipped = 0;
    let failed = 0;
    let duplicates = 0;
    // Free-tier initial sync cap: new trades beyond the limit are left behind
    // (duplicates never count), see brokerSync/index.js.
    let importLimitSkipped = 0;
    const existingTrades = await this.getExistingTrades(userId, trades);

    for (const tradeData of trades) {
      try {
        if (this.isDuplicateTrade(tradeData, existingTrades)) {
          duplicates++;
          continue;
        }

        if (importLimit !== null && imported >= importLimit) {
          importLimitSkipped++;
          continue;
        }

        tradeData.brokerConnectionId = connectionId;
        await Trade.create(userId, tradeData, {
          skipAchievements: true,
          skipApiCalls: true,
          skipOptionGrouping: true
        });

        imported++;
        existingTrades.push({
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
          account_identifier: tradeData.accountIdentifier || null
        });
      } catch (error) {
        console.error(`[${this.config.logPrefix}] Failed to import trade:`, error.message);
        failed++;
      }
    }

    await OptionStrategyGroupingService.rebuildUserGroupsSafe(userId, `${this.config.logPrefix} broker sync`);
    await AnalyticsCache.invalidate(userId);
    invalidateInMemoryCache(userId);

    // Per-row creates skip achievements; run one end-of-batch check instead
    if (imported > 0) {
      const AchievementService = require('../achievementService');
      AchievementService.checkAndAwardAchievements(userId).catch(error => {
        console.warn(`[${this.config.logPrefix}] Failed to check achievements after sync for user ${userId}:`, error.message);
      });
    }

    return {
      imported,
      skipped,
      failed,
      duplicates,
      importLimit,
      importLimitReached: importLimitSkipped > 0,
      importLimitSkipped
    };
  }

  async getExistingTrades(userId, incomingTrades = []) {
    if (!incomingTrades.length) return [];
    const dates = incomingTrades
      .map(trade => toDateOnly(trade.tradeDate || trade.entryTime || trade.exitTime))
      .filter(Boolean)
      .sort();
    const params = [userId];
    let rangeClause = '';
    if (dates.length) {
      params.push(dates[0], dates[dates.length - 1]);
      rangeClause = 'AND trade_date >= $2 AND trade_date <= $3';
    }

    const result = await db.query(
      `SELECT symbol, side, quantity, entry_price, exit_price, entry_time, exit_time,
              executions, trade_date, pnl, instrument_type, account_identifier
         FROM trades
        WHERE ${realTradeSql()} AND user_id = $1 ${rangeClause}`,
      params
    );
    return result.rows;
  }

  isDuplicateTrade(newTrade, existingTrades) {
    return existingTrades.some(existing => {
      if (String(existing.symbol).toUpperCase() !== String(newTrade.symbol).toUpperCase()) return false;
      if (existing.side !== newTrade.side) return false;
      if (toDateOnly(existing.trade_date) !== toDateOnly(newTrade.tradeDate)) return false;

      const qtyMatch = quantitiesMatch(existing.quantity, newTrade.quantity);
      const entryMatch = Math.abs(Number(existing.entry_price || 0) - Number(newTrade.entryPrice || 0)) < 0.0001;
      const exitMatch = Math.abs(Number(existing.exit_price || 0) - Number(newTrade.exitPrice || 0)) < 0.0001;
      if (qtyMatch && entryMatch && exitMatch) return true;

      const existingExecs = Array.isArray(existing.executions) ? existing.executions : [];
      const newExecs = newTrade.executionData || [];
      return newExecs.some(newExec => existingExecs.some(existingExec =>
        (newExec.order_id ?? newExec.orderId) &&
        (existingExec.order_id ?? existingExec.orderId) &&
        String(newExec.order_id ?? newExec.orderId) === String(existingExec.order_id ?? existingExec.orderId)
      ));
    });
  }
}

function parseExecutions(value) {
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

/**
 * Two raw records with the same id: an exact repeat (a page returned twice)
 * is dropped; different fills sharing an id get an ordinal suffix.
 */
function uniqueExecutionIds(fills) {
  const byId = new Map();
  const result = [];
  for (const fill of fills) {
    const id = fill.executionId;
    const sameId = byId.get(id) || [];
    const repeat = sameId.some(other => other.action === fill.action && other.quantity === fill.quantity
      && other.price === fill.price && Date.parse(other.time) === Date.parse(fill.time));
    if (repeat) continue;
    sameId.push(fill);
    byId.set(id, sameId);
    if (sameId.length > 1) fill.executionId = `${id}#${sameId.length}`;
    result.push(fill);
  }
  return result;
}

module.exports = OAuthBrokerBase;
