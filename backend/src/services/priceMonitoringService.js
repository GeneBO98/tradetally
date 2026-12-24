const quoteChanges = require('../utils/quoteChanges');
const db = require('../config/database');
const logger = require('../utils/logger');
const finnhub = require('../utils/finnhub');
const priceFallbackManager = require('../utils/priceFallbackManager');
const historicalPriceCache = require('../utils/historicalPriceCache');
const { uuidv4 } = require('../utils/uuid');
const TierService = require('./tierService');
const MarketDataActivityService = require('./marketDataActivityService');
const { isExtendedHoursSession, lastExtendedSessionClose, currentRegularSessionStart } = require('../utils/usMarketSchedule');
const finnhubStream = require('./finnhubStreamService');
const NotificationPreferenceService = require('./notificationPreferenceService');
const pushNotificationService = require('./pushNotificationService');
const EmailService = require('./emailService');
const { publish } = require('../events/domainEvents');
const escapeHtml = require('../utils/escapeHtml');
const maskEmail = require('../utils/maskEmail');

class PriceMonitoringService {
  constructor() {
    this.isRunning = false;
    this.pendingPriceCycle = null;
    this.monitoringInterval = null;
    this.intervalMs = 30000; // 30 seconds
    this.failedSymbols = new Map(); // Track failed symbols to reduce log spam
    this.skippedSymbols = new Set();
    this.symbolOffset = 0; // Round-robin offset for batching
    this.maxSymbolsPerCycle = parseInt(process.env.PRICE_MONITOR_MAX_SYMBOLS, 10) || 25;

    // Real-time stream (Finnhub WebSocket). Streamed symbols skip REST
    // polling while they keep trading; everything else is polled as before.
    this.stream = finnhubStream;
    this.streamFlushTimer = null;
    this.streamFlushMs = 3000;
    // A streamed symbol that has not traded for this long goes back to polling
    // (2 min matches the open-positions freshness window on price_monitoring).
    this.streamSilenceFallbackMs = parseInt(process.env.PRICE_MONITOR_STREAM_SILENCE_MS, 10) || 2 * 60 * 1000;
    // Streamed symbols still get a REST quote this often, to refresh the
    // previous close, day range and historical_prices row.
    this.streamRestRefreshMs = parseInt(process.env.PRICE_MONITOR_STREAM_REST_REFRESH_MS, 10) || 15 * 60 * 1000;
    // symbol -> { previousClose, at }: from the last successful REST quote.
    // Stream trades only carry a price, so day change is computed from this.
    this.quoteBaselines = new Map();
    // symbol -> time a streamed price was last saved to price_monitoring.
    this.streamWrittenAt = new Map();
    this.minStreamAlertCheckMs = 10 * 1000;
    this.lastStreamAlertCheckAt = 0;
    this.streamAlertTimer = null;
    this.alertCheckPromise = null;
    this.alertCheckQueued = false;
  }

  getUnsupportedQuoteReason(symbol) {
    const normalized = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
    if (!normalized) return 'blank symbol';

    // These formats repeatedly fail against Finnhub/Schwab quote providers and should not count as API outages.
    if (normalized.length > 20) return 'symbol exceeds supported quote length';
    if (/\s/.test(normalized)) return 'composite or option-style symbol';
    if (/[:_!/]/.test(normalized)) return 'qualified or derivative symbol';
    if (/(USDT|USDC|BUSD)$/.test(normalized) && normalized.length > 6) return 'crypto pair not supported by quote providers';

    return null;
  }

  isEmailConfigured() {
    return EmailService.isConfigured();
  }

  async start() {
    if (this.isRunning) {
      console.log('Price monitoring service is already running');
      return;
    }

    console.log('Starting price monitoring service...');
    this.isRunning = true;

    // Initial run
    await this.monitorPrices();

    // Set up interval
    this.monitoringInterval = setInterval(async () => {
      try {
        await this.monitorPrices();
      } catch (error) {
        console.error('Error in price monitoring interval:', error);
      }
    }, this.intervalMs);
    if (typeof this.monitoringInterval.unref === 'function') {
      this.monitoringInterval.unref();
    }

    if (this.stream.start()) {
      this.streamFlushTimer = setInterval(() => {
        this.flushStreamTrades().catch(error => logger.error('Error flushing streamed prices:', error));
      }, this.streamFlushMs);
      this.streamFlushTimer.unref?.();
    }

    console.log(`Price monitoring service started with ${this.intervalMs}ms interval`);
  }

  async stop() {
    if (!this.isRunning) {
      return;
    }

    console.log('Stopping price monitoring service...');
    this.isRunning = false;

    if (this.monitoringInterval) {
      clearInterval(this.monitoringInterval);
      this.monitoringInterval = null;
    }
    if (this.streamFlushTimer) {
      clearInterval(this.streamFlushTimer);
      this.streamFlushTimer = null;
    }
    if (this.streamAlertTimer) {
      clearTimeout(this.streamAlertTimer);
      this.streamAlertTimer = null;
    }
    this.stream.stop();

    console.log('Price monitoring service stopped');
  }

  // Symbols to refresh each cycle. Open-trade symbols are included for every
  // tier because they feed the (free) dashboard open-positions quotes via the
  // price_monitoring cache. Alert, watchlist and holdings symbols are Pro
  // features, so they are only monitored for users who are currently Pro.
  //
  // Open trades, watchlists and holdings are further limited to recently
  // active users (MarketDataActivityService): most open trades on a large
  // instance are abandoned imports. Active price alerts are exempt because
  // they notify users who are not looking at the app.
  async getMonitoredSymbols() {
    const activeUserIds = await MarketDataActivityService.getActiveUserIdArray();
    const [openTradeResult, proFeatureResult] = await Promise.all([
      db.query(`
        SELECT DISTINCT symbol FROM trades
        WHERE exit_price IS NULL AND exit_time IS NULL
          AND ($1::uuid[] IS NULL OR user_id = ANY($1::uuid[]))
      `, [activeUserIds]),
      db.query(`
        SELECT DISTINCT symbol, user_id, is_alert
        FROM (
          SELECT symbol, user_id, TRUE AS is_alert FROM price_alerts WHERE is_active = TRUE
          UNION
          SELECT wi.symbol, w.user_id, FALSE AS is_alert
            FROM watchlist_items wi
            JOIN watchlists w ON w.id = wi.watchlist_id
          UNION
          SELECT symbol, user_id, FALSE AS is_alert FROM investment_holdings
        ) AS pro_symbols
      `)
    ]);

    const proUserIds = new Set(
      await TierService.filterProUserIds(proFeatureResult.rows.map(row => row.user_id))
    );
    const activeUserSet = activeUserIds ? new Set(activeUserIds) : null;

    // Priority order (the stream takes the first N): active price alerts,
    // then open trades, then watchlist and holdings symbols.
    const proRows = proFeatureResult.rows.filter(row => proUserIds.has(String(row.user_id)));
    const symbols = new Set(proRows.filter(row => row.is_alert).map(row => row.symbol));
    for (const row of openTradeResult.rows) symbols.add(row.symbol);
    for (const row of proRows) {
      if (row.is_alert || !activeUserSet || activeUserSet.has(String(row.user_id))) {
        symbols.add(row.symbol);
      }
    }
    return [...symbols].filter(Boolean);
  }

  // Outside the 04:00-20:00 ET weekday session equity quotes do not move, so
  // each equity gets one refresh after the session closes (to capture the
  // final after-hours print) and is then left alone until pre-market. Crypto
  // trades around the clock and is served by CoinGecko, so it always stays.
  async filterOffHoursSymbols(symbols, now = new Date()) {
    const equities = symbols.filter(symbol => !finnhub.isCryptoSymbol(symbol));
    if (equities.length === 0) return symbols;

    const secondsSinceClose = (now.getTime() - lastExtendedSessionClose(now).getTime()) / 1000;
    // last_updated is a timestamp without time zone written with
    // CURRENT_TIMESTAMP, so compare ages inside the same session clock.
    const result = await db.query(`
      SELECT symbol, EXTRACT(EPOCH FROM (NOW()::timestamp - last_updated)) AS age_seconds
      FROM price_monitoring
      WHERE symbol = ANY($1::text[])
    `, [equities]);
    const refreshedSinceClose = new Set(
      result.rows
        .filter(row => row.age_seconds !== null && Number(row.age_seconds) < secondsSinceClose)
        .map(row => row.symbol)
    );

    return symbols.filter(symbol => finnhub.isCryptoSymbol(symbol) || !refreshedSinceClose.has(symbol));
  }

  monitorPrices() {
    // setInterval does not wait for an async tick. Share the running poll
    // instead of advancing the rotation and checking alerts twice.
    if (!this.pendingPriceCycle) {
      this.pendingPriceCycle = this.runPriceCycle().finally(() => {
        this.pendingPriceCycle = null;
      });
    }
    return this.pendingPriceCycle;
  }

  async runPriceCycle() {
    try {
      let allSymbols = await this.getMonitoredSymbols();

      if (this.stream.isEnabled()) {
        this.stream.setSymbols(allSymbols.filter(symbol => this.isStreamableSymbol(symbol)));
        const polled = allSymbols.filter(symbol => !this.isCoveredByStream(symbol));
        if (polled.length < allSymbols.length) {
          logger.debug(`${allSymbols.length - polled.length} symbols covered by the real-time stream`);
        }
        allSymbols = polled;
      }

      if (!isExtendedHoursSession()) {
        const monitoredCount = allSymbols.length;
        allSymbols = await this.filterOffHoursSymbols(allSymbols);
        if (allSymbols.length < monitoredCount) {
          logger.debug(`Outside extended hours: ${monitoredCount - allSymbols.length} equity quotes already refreshed since the close`);
        }
      }

      if (allSymbols.length === 0) {
        logger.debug('No symbols to monitor');
        return;
      }

      // Round-robin batching: if total symbols exceed max per cycle, rotate through them
      let symbols;
      if (allSymbols.length > this.maxSymbolsPerCycle) {
        // Wrap offset if it exceeds total symbols
        if (this.symbolOffset >= allSymbols.length) {
          this.symbolOffset = 0;
        }
        symbols = allSymbols.slice(this.symbolOffset, this.symbolOffset + this.maxSymbolsPerCycle);
        // If we wrapped around the end, grab remaining from the start
        if (symbols.length < this.maxSymbolsPerCycle) {
          symbols = symbols.concat(allSymbols.slice(0, this.maxSymbolsPerCycle - symbols.length));
        }
        logger.debug(`Round-robin batch: ${symbols.length}/${allSymbols.length} symbols (offset ${this.symbolOffset})`);
        this.symbolOffset += this.maxSymbolsPerCycle;
      } else {
        symbols = allSymbols;
      }

      logger.debug(`Monitoring ${symbols.length} symbols (${allSymbols.length} total): ${symbols.join(', ')}`);

      // Track API failures to detect widespread outages
      let consecutiveFailures = 0;
      let successCount = 0;
      let capacitySkipCount = 0;

      // Update prices for all symbols
      for (const symbol of symbols) {
        const skipReason = this.getUnsupportedQuoteReason(symbol);
        if (skipReason) {
          if (!this.skippedSymbols.has(symbol)) {
            logger.warn(`Skipping price monitoring for ${symbol}: ${skipReason}.`);
            this.skippedSymbols.add(symbol);
          }
          continue;
        }

        const updateResult = await this.updateSymbolPrice(symbol);
        
        if (updateResult === true) {
          successCount++;
          consecutiveFailures = 0; // Reset failure counter on success
        } else if (updateResult === 'skipped') {
          capacitySkipCount++;
          consecutiveFailures = 0;
        } else {
          consecutiveFailures++;
          
          // If we have too many consecutive failures, the API might be down
          if (consecutiveFailures >= 5) {
            logger.warn(`Detected possible API outage after ${consecutiveFailures} consecutive failures. Pausing monitoring for this cycle.`);
            break;
          }
        }
        
        // Small delay to avoid hitting rate limits
        await new Promise(resolve => setTimeout(resolve, 100));
      }

      logger.debug(`Price monitoring cycle complete: ${successCount}/${symbols.length} symbols updated successfully, ${capacitySkipCount} skipped for provider capacity`);

      // Check alerts when prices were updated, or when this cycle intentionally
      // skipped saturated provider calls and cached prices may still be usable.
      if (successCount > 0 || capacitySkipCount > 0) {
        await this.checkAlerts();
      }

    } catch (error) {
      logger.error('Error in monitorPrices:', error);
    }
  }

  async updateSymbolPrice(symbol) {
    try {
      // Check if symbol has exceeded failure limit
      const MAX_FAILURES = 15; // Stop attempting after 15 failures
      const existingFailure = this.failedSymbols.get(symbol);
      if (existingFailure && existingFailure.count >= MAX_FAILURES) {
        // Silently skip - we've already warned them
        return false;
      }

      // Crypto symbols are served by CoinGecko (no rate limit), not Finnhub.
      // Equities go through the fallback manager (Finnhub 403 -> Schwab, etc.).
      let priceData;
      let dataSource;
      let error;
      if (finnhub.isCryptoSymbol(symbol)) {
        try {
          priceData = await finnhub.getCryptoQuote(symbol);
          dataSource = 'coingecko';
        } catch (cryptoError) {
          error = cryptoError;
        }
      } else {
        ({ data: priceData, source: dataSource, error } = await priceFallbackManager.getQuoteWithFallback(
          symbol,
          (sym) => finnhub.getQuote(sym, {
            source: 'price_monitoring',
            priority: 6,
            background: true,
            maxQueueWaitMs: 0
          }),
          finnhub.providerName || 'finnhub'
        ));
      }

      if (!priceData) {
        if (this.isProviderCapacityError(error)) {
          logger.debug(`[MARKET-DATA-SCHEDULER] Price monitoring skipped ${symbol}: ${error.message}`);
          return 'skipped';
        }

        // Both sources failed - track failure
        const failureData = this.failedSymbols.get(symbol) || { count: 0, firstSeen: Date.now() };
        failureData.count++;
        failureData.lastSeen = Date.now();
        this.failedSymbols.set(symbol, failureData);

        const errorMsg = error?.message || 'Unknown error';

        // Only log on first failure, then every 10th failure, up to max
        const shouldLog = failureData.count === 1 ||
                         (failureData.count % 10 === 0 && failureData.count < MAX_FAILURES);

        if (shouldLog) {
          if (errorMsg.includes('No quote data available')) {
            logger.warn(`${symbol} is not supported by price APIs (${failureData.count} failures). Consider removing from watchlist/alerts.`);
          } else {
            logger.warn(`Price fetch failed for ${symbol}: ${errorMsg} (${failureData.count} failures)`);
          }
        }

        if (failureData.count === MAX_FAILURES) {
          logger.error(`${symbol} has failed ${MAX_FAILURES} times. Stopping further attempts.`);
        }

        return false;
      }

      if (!finnhub.isCryptoSymbol(symbol) && Number(priceData.pc) > 0) {
        this.quoteBaselines.set(symbol, { previousClose: Number(priceData.pc), at: Date.now() });
      }

      // Success - clear any previous failures
      if (this.failedSymbols.has(symbol)) {
        logger.info(`${symbol} is now working again via ${dataSource}`);
        this.failedSymbols.delete(symbol);
      }

      const { current_price: currentPrice, previous_close: previousClose,
        price_change: priceChange, percent_change: percentChange } = quoteChanges(priceData);
      if (!(currentPrice > 0)) return false;

      // Extract LOD/HOD data if available
      const highOfDay = priceData.h || null;
      const lowOfDay = priceData.l || null;
      const openPrice = priceData.o || null;

      // Update price monitoring table with LOD/HOD data
      await db.query(`
        INSERT INTO price_monitoring (symbol, current_price, previous_price, price_change, percent_change, high_of_day, low_of_day, open_price, data_source)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (symbol) DO UPDATE SET
          previous_price = price_monitoring.current_price,
          current_price = $2,
          price_change = $4,
          percent_change = $5,
          high_of_day = COALESCE($6, price_monitoring.high_of_day),
          low_of_day = COALESCE($7, price_monitoring.low_of_day),
          open_price = COALESCE($8, price_monitoring.open_price),
          last_updated = CURRENT_TIMESTAMP,
          data_source = $9
      `, [symbol, currentPrice, previousClose, priceChange, percentChange, highOfDay, lowOfDay, openPrice, dataSource]);

      // Persist today's price to historical_prices DB table
      try {
        await historicalPriceCache.upsertToday(symbol, {
          o: openPrice,
          h: highOfDay,
          l: lowOfDay,
          c: currentPrice
        }, 'price_monitor');
      } catch (dbErr) {
        logger.debug(`[PRICE-CACHE] Failed to persist monitored price for ${symbol}: ${dbErr.message}`);
      }

      logger.debug(`Updated price for ${symbol}: ${currentPrice} (${percentChange >= 0 ? '+' : ''}${percentChange.toFixed(2)}%)`);

      // Return true to indicate success
      return true;

    } catch (error) {
      logger.error(`Error updating price for ${symbol}:`, error);
      return false;
    }
  }

  isStreamableSymbol(symbol) {
    return !finnhub.isCryptoSymbol(symbol) && !this.getUnsupportedQuoteReason(symbol);
  }

  // A REST quote from today's regular session gives the previous close that
  // streamed trades are measured against. Earlier quotes may carry the prior
  // session's close, which would produce a wrong day change (and false
  // percent-change alerts). Outside regular hours /quote stays on the 16:00
  // close, so streamed prices are not merged then either.
  hasSessionBaseline(symbol, now = new Date()) {
    const sessionStart = currentRegularSessionStart(now);
    const baseline = this.quoteBaselines.get(symbol);
    return Boolean(sessionStart && baseline && baseline.at >= sessionStart.getTime());
  }

  isCoveredByStream(symbol, now = new Date()) {
    if (!this.hasSessionBaseline(symbol, now)) return false;
    if (now.getTime() - this.quoteBaselines.get(symbol).at >= this.streamRestRefreshMs) return false;
    // Covered only once a streamed price has actually been saved recently.
    const writtenAt = this.streamWrittenAt.get(symbol);
    if (writtenAt === undefined || now.getTime() - writtenAt > this.streamSilenceFallbackMs) return false;
    return this.stream.isCovered(symbol, this.streamSilenceFallbackMs);
  }

  // Write the latest streamed trade per symbol to price_monitoring. Only
  // during regular hours and only for symbols with a baseline from today's
  // session; the REST cycle handles everything else.
  async flushStreamTrades(now = new Date()) {
    const trades = this.stream.drainTrades();
    if (trades.size === 0 || !currentRegularSessionStart(now)) return 0;

    const symbols = [];
    const prices = [];
    const changes = [];
    const percents = [];
    for (const [symbol, { price }] of trades) {
      if (!this.hasSessionBaseline(symbol, now)) continue;
      const { previousClose } = this.quoteBaselines.get(symbol);
      symbols.push(symbol);
      prices.push(price);
      changes.push(price - previousClose);
      percents.push(((price - previousClose) / previousClose) * 100);
    }
    if (symbols.length === 0) return 0;

    const result = await db.query(`
      UPDATE price_monitoring pm SET
        previous_price = pm.current_price,
        current_price = v.price,
        price_change = v.change,
        percent_change = v.pct,
        last_updated = CURRENT_TIMESTAMP,
        data_source = 'finnhub_stream'
      FROM unnest($1::text[], $2::numeric[], $3::numeric[], $4::numeric[]) AS v(symbol, price, change, pct)
      WHERE pm.symbol = v.symbol
      RETURNING pm.symbol
    `, [symbols, prices, changes, percents]);

    const written = result.rows.map(row => row.symbol);
    for (const symbol of written) this.streamWrittenAt.set(symbol, now.getTime());
    if (written.length > 0) {
      await this.scheduleStreamAlertCheck(now);
    }
    return written.length;
  }

  // Check alerts after streamed writes at most every minStreamAlertCheckMs.
  // A write inside the window schedules a check at its end rather than being
  // dropped, so the last price before a quiet spell is still evaluated.
  async scheduleStreamAlertCheck(now = new Date()) {
    const waitMs = this.lastStreamAlertCheckAt + this.minStreamAlertCheckMs - now.getTime();
    if (waitMs <= 0) {
      this.lastStreamAlertCheckAt = now.getTime();
      await this.checkAlerts();
      return;
    }
    if (this.streamAlertTimer) return;
    this.streamAlertTimer = setTimeout(() => {
      this.streamAlertTimer = null;
      this.lastStreamAlertCheckAt = Date.now();
      this.checkAlerts().catch(error => logger.error('Error checking alerts after streamed prices:', error));
    }, waitMs);
    this.streamAlertTimer.unref?.();
  }

  isProviderCapacityError(error) {
    return error?.code === 'FINNHUB_SCHEDULER_SKIPPED' || error?.code === 'FINNHUB_SCHEDULER_TIMEOUT';
  }

  // The REST cycle and the stream flush both check alerts. Run one check at
  // a time (a second request reruns once the first finishes) so an alert is
  // never triggered twice before its triggered_at is saved.
  checkAlerts() {
    if (this.alertCheckPromise) {
      this.alertCheckQueued = true;
      return this.alertCheckPromise;
    }
    this.alertCheckPromise = (async () => {
      do {
        this.alertCheckQueued = false;
        await this.runAlertCheck();
      } while (this.alertCheckQueued);
    })().finally(() => {
      this.alertCheckPromise = null;
    });
    return this.alertCheckPromise;
  }

  async runAlertCheck() {
    try {
      // Get all active alerts with current prices
      const alertsQuery = `
        SELECT 
          pa.id,
          pa.user_id,
          pa.symbol,
          pa.alert_type,
          pa.target_price,
          pa.change_percent,
          pa.current_price as alert_creation_price,
          pa.email_enabled,
          pa.browser_enabled,
          pa.push_enabled,
          pa.repeat_enabled,
          pa.triggered_at,
          COALESCE(pm.current_price::NUMERIC, 0) AS current_price,
          pm.percent_change,
          u.email,
          us.email_notifications as user_email_enabled
        FROM price_alerts pa
        JOIN users u ON pa.user_id = u.id
        LEFT JOIN user_settings us ON u.id = us.user_id
        LEFT JOIN price_monitoring pm ON pa.symbol = pm.symbol
        WHERE pa.is_active = TRUE
        AND pm.current_price IS NOT NULL
      `;

      const alertsResult = await db.query(alertsQuery);
      let alerts = alertsResult.rows;
      
      // Price alerts are Pro-only. Resolve the effective tier (admins,
      // overrides, trials, subscriptions) rather than trusting users.tier.
      // filterProUserIds returns everyone when billing is disabled (self-hosted).
      const proUserIds = new Set(
        await TierService.filterProUserIds(alerts.map(alert => alert.user_id))
      );
      alerts = alerts.filter(alert => proUserIds.has(String(alert.user_id)));

      for (const alert of alerts) {
        const shouldTrigger = this.shouldTriggerAlert(alert);
        
        if (shouldTrigger) {
          await this.triggerAlert(alert);
        }
      }

    } catch (error) {
      logger.logError('Error checking alerts:', error);
    }
  }

  shouldTriggerAlert(alert) {
    const { alert_type, target_price, change_percent, current_price, percent_change, repeat_enabled, triggered_at } = alert;

    // If alert was already triggered and repeat is disabled, don't trigger again
    if (triggered_at && !repeat_enabled) {
      return false;
    }

    // If repeat is enabled, only trigger again if it's been at least 1 hour since last trigger
    if (triggered_at && repeat_enabled) {
      const hoursSinceLastTrigger = (Date.now() - new Date(triggered_at).getTime()) / (1000 * 60 * 60);
      if (hoursSinceLastTrigger < 1) {
        return false;
      }
    }

    // Parse values as numbers to ensure numeric comparison (not string comparison)
    const currentPriceNum = parseFloat(current_price);
    const targetPriceNum = parseFloat(target_price);
    const percentChangeNum = parseFloat(percent_change);
    const changePercentNum = parseFloat(change_percent);

    switch (alert_type) {
      case 'above':
        return currentPriceNum >= targetPriceNum;

      case 'below':
        return currentPriceNum <= targetPriceNum;

      case 'change_percent':
        return Math.abs(percentChangeNum) >= Math.abs(changePercentNum);

      default:
        return false;
    }
  }

  async triggerAlert(alert) {
    try {
      const { id, user_id, symbol, alert_type, target_price, change_percent, current_price, email_enabled, browser_enabled, push_enabled, email, user_email_enabled } = alert;

      // Check if user has price alerts enabled
      const isNotificationEnabled = await NotificationPreferenceService.isNotificationEnabled(user_id, 'notify_price_alerts');
      if (!isNotificationEnabled) {
        console.log(`Price alert notification skipped for user ${user_id} - preference disabled`);
        return;
      }

      // Create notification message
      let message = '';
      const currentPriceNum = parseFloat(current_price);
      const targetPriceNum = parseFloat(target_price);
      const changePercentNum = parseFloat(change_percent);
      const percentChangeNum = parseFloat(alert.percent_change);
      const triggeredAt = new Date().toISOString();
      
      switch (alert_type) {
        case 'above':
          message = `${symbol} has reached $${currentPriceNum.toFixed(2)}, which is above your target of $${targetPriceNum.toFixed(2)}`;
          break;
        case 'below':
          message = `${symbol} has dropped to $${currentPriceNum.toFixed(2)}, which is below your target of $${targetPriceNum.toFixed(2)}`;
          break;
        case 'change_percent':
          message = `${symbol} has moved ${percentChangeNum >= 0 ? '+' : ''}${percentChangeNum.toFixed(2)}%, reaching your threshold of ${changePercentNum >= 0 ? '+' : ''}${changePercentNum.toFixed(2)}%`;
          break;
      }

      // Send email notification if enabled
      if (email_enabled && user_email_enabled && this.isEmailConfigured() && email) {
        await this.sendEmailNotification(email, symbol, message, alert);
      }

      // Create browser notification record (actual browser notification would be handled by frontend WebSocket/SSE)
      if (browser_enabled) {
        await this.createBrowserNotification(alert, message);
      }

      // Send iOS push notification. sendPriceAlert re-checks the user's
      // notify_price_alerts preference and silently no-ops if they have no
      // active iOS devices. The per-alert toggle is honored here: rows created
      // before migration 238 default to TRUE, preserving previous behavior.
      if (push_enabled !== false) {
        try {
          const pushResult = await pushNotificationService.sendPriceAlert(user_id, {
            symbol,
            body: message,
            currentPrice: Number.isFinite(currentPriceNum) ? currentPriceNum : undefined,
            targetPrice: Number.isFinite(targetPriceNum) ? targetPriceNum : undefined
          });
          const deliveryStatus = pushResult.success ? 'sent' : 'failed';
          const errorMessage = pushResult.success
            ? null
            : pushResult.reason || pushResult.error || 'push_delivery_failed';

          await this.logNotification(
            id,
            user_id,
            symbol,
            'push',
            message,
            alert,
            deliveryStatus,
            errorMessage
          );

          if (!pushResult.success) {
            logger.logWarn(`Push notification failed for user ${user_id}: ${errorMessage}`);
          }
        } catch (pushError) {
          logger.logError('Error sending push notification for alert:', pushError);
          await this.logNotification(id, user_id, symbol, 'push', message, alert, 'failed', pushError.message);
        }
      }

      // If repeat is not enabled, mark as inactive; otherwise update triggered_at timestamp
      if (!alert.repeat_enabled) {
        await db.query(
          'UPDATE price_alerts SET is_active = false, triggered_at = CURRENT_TIMESTAMP WHERE id = $1',
          [id]
        );
        console.log(`Alert marked inactive after triggering for ${symbol} (repeat not enabled)`);
      } else {
        await db.query(
          'UPDATE price_alerts SET triggered_at = CURRENT_TIMESTAMP WHERE id = $1',
          [id]
        );
        console.log(`Alert triggered for ${symbol} (repeat enabled, keeping alert)`);
      }

      await publish('price_alert.triggered', {
        alertId: id,
        userId: user_id,
        symbol,
        alertType: alert_type,
        currentPrice: currentPriceNum,
        targetPrice: Number.isFinite(targetPriceNum) ? targetPriceNum : null,
        changePercent: Number.isFinite(changePercentNum) ? changePercentNum : null,
        observedPercentChange: Number.isFinite(percentChangeNum) ? percentChangeNum : null,
        message,
        repeatEnabled: Boolean(alert.repeat_enabled),
        triggeredAt
      }, {
        source: 'priceMonitoringService.triggerAlert'
      });

      console.log(`Alert triggered for ${symbol}: ${message}`);

    } catch (error) {
      logger.logError('Error triggering alert:', error);
    }
  }

  async sendEmailNotification(email, symbol, message, alert) {
    try {
      if (!this.isEmailConfigured()) {
        logger.logWarn('Email not configured, skipping email notification');
        return;
      }

      const subject = `Price Alert: ${symbol}`;
      const safeSymbol = escapeHtml(symbol);
      const safeMessage = escapeHtml(message);
      const safeAlertType = escapeHtml(alert.alert_type);
      const html = `
        <h2>Price Alert Triggered</h2>
        <p><strong>${safeMessage}</strong></p>
        <hr>
        <h3>Alert Details:</h3>
        <ul>
          <li><strong>Symbol:</strong> ${safeSymbol}</li>
          <li><strong>Current Price:</strong> $${parseFloat(alert.current_price).toFixed(2)}</li>
          <li><strong>Alert Type:</strong> ${safeAlertType}</li>
          ${alert.target_price ? `<li><strong>Target Price:</strong> $${parseFloat(alert.target_price).toFixed(2)}</li>` : ''}
          ${alert.change_percent ? `<li><strong>Target Change:</strong> ${escapeHtml(alert.change_percent)}%</li>` : ''}
          <li><strong>Time:</strong> ${new Date().toLocaleString()}</li>
        </ul>
        <p><em>This alert was sent from your TradeTally Pro account.</em></p>
      `;

      await EmailService.createTransporter().sendMail({
        from: EmailService.getTransactionalFromAddress(),
        to: email,
        subject: subject,
        html: html
      });

      // Log notification
      await this.logNotification(alert.id, alert.user_id, symbol, 'email', message, alert, 'sent');

      console.log(`Email notification sent to ${maskEmail(email)} for ${symbol} alert`);

    } catch (error) {
      logger.logError('Error sending email notification:', error);
      
      // Log failed notification
      await this.logNotification(alert.id, alert.user_id, symbol, 'email', message, alert, 'failed', error.message);
    }
  }

  async createBrowserNotification(alert, message) {
    try {
      // Send real-time notification via SSE
      const notificationsController = require('../controllers/notifications.controller');
      
      const notification = {
        type: 'price_alert',
        data: {
          id: alert.id,
          symbol: alert.symbol,
          alert_type: alert.alert_type,
          message: message,
          trigger_price: alert.current_price,
          target_price: alert.target_price,
          change_percent: alert.change_percent,
          timestamp: new Date().toISOString()
        }
      };

      const sent = await notificationsController.sendNotificationToUser(alert.user_id, notification);
      
      // Log browser notification
      await this.logNotification(alert.id, alert.user_id, alert.symbol, 'browser', message, alert, sent ? 'sent' : 'failed');
      
      console.log(`Browser notification ${sent ? 'sent' : 'failed'} for ${alert.symbol} alert`);

    } catch (error) {
      logger.logError('Error creating browser notification:', error);
      await this.logNotification(alert.id, alert.user_id, alert.symbol, 'browser', message, alert, 'failed', error.message);
    }
  }

  async logNotification(alertId, userId, symbol, notificationType, message, alert, status, errorMessage = null) {
    try {
      const notificationId = uuidv4();
      
      await db.query(`
        INSERT INTO alert_notifications (
          id, price_alert_id, user_id, symbol, notification_type,
          trigger_price, target_price, change_percent, message,
          delivery_status, error_message
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      `, [
        notificationId, alertId, userId, symbol, notificationType,
        alert.current_price, alert.target_price, alert.change_percent,
        message, status, errorMessage
      ]);

    } catch (error) {
      logger.logError('Error logging notification:', error);
    }
  }

  // Manual method to check specific symbol
  async checkSymbol(symbol) {
    await this.updateSymbolPrice(symbol);
    await this.checkAlerts();
  }

  // Get service status
  getStatus() {
    return {
      isRunning: this.isRunning,
      intervalMs: this.intervalMs,
      emailConfigured: this.isEmailConfigured(),
      stream: this.stream.getStatus(),
      lastCheck: new Date().toISOString()
    };
  }
}

// Export singleton instance
const priceMonitoringService = new PriceMonitoringService();
module.exports = priceMonitoringService;
