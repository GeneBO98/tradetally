const TierService = require('./tierService');
const finnhub = require('../utils/finnhub');
const alphaVantage = require('../utils/alphaVantage');
const databento = require('../utils/databento');
const yahooFinance = require('../utils/yahooFinance');
const replayDataService = require('./replayDataService');
const axios = require('axios');
const { resolvePriceScale, applyPriceScale } = require('../utils/candlePriceScale');
const { getFuturesPointValue, getFuturesTickSize } = require('../utils/futuresUtils');
const { getEnvKey } = require('../utils/envKeys');

function asNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toEpochSeconds(value) {
  if (!value) return null;
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (typeof value === 'number') return Math.floor(value > 1e12 ? value / 1000 : value);
  const stringValue = String(value).trim().replace(' ', 'T');
  const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/.test(stringValue);
  const milliseconds = Date.parse(hasOffset ? stringValue : `${stringValue}Z`);
  return Number.isFinite(milliseconds) ? Math.floor(milliseconds / 1000) : null;
}

class ChartService {
  static async convertTradeChartForDisplay(req, chart_data, candles_source) {
    const { convertForDisplay, getRatesToDisplay } = require('../utils/displayCurrency');
    const converted = await convertForDisplay(req, chart_data, {
      clone: true,
      rowCurrency: true,
      skipKeys: new Set(['candles'])
    });
    const price_currency = converted.trade?.price_currency || converted.display_currency;
    const rates = await getRatesToDisplay([candles_source], price_currency);
    const candle_rate = rates[candles_source];
    converted.candles_currency = candle_rate ? price_currency : candles_source;
    if (candle_rate && Array.isArray(converted.candles)) {
      for (const candle of converted.candles) {
        for (const field of ['open', 'high', 'low', 'close']) {
          if (typeof candle?.[field] === 'number' && Number.isFinite(candle[field])) {
            candle[field] *= candle_rate;
          }
        }
      }
    }

    // Split detection compares prices, so both sides must first be in the
    // same currency. An FX ratio must never be interpreted as a stock split.
    const trade = converted.trade;
    const trade_currency = trade?.price_currency || trade?.effective_currency || trade?.currency || converted.display_currency;
    converted.price_scale = 1;
    if (trade && trade_currency === converted.candles_currency) {
      const record = {
        symbol: trade.symbol, quantity: trade.quantity, side: trade.side,
        executions: trade.executions, split_adjusted: trade.split_adjusted,
        instrument_type: trade.instrument_type ?? trade.instrumentType,
        entry_price: trade.native_prices?.entry_price ?? trade.entry_price ?? trade.entryPrice,
        exit_price: trade.native_prices?.exit_price ?? trade.exit_price ?? trade.exitPrice,
        entry_time: trade.entry_time ?? trade.entryTime ?? trade.entryDate,
        exit_time: trade.exit_time ?? trade.exitTime ?? trade.exitDate,
        trade_date: trade.trade_date ?? trade.tradeDate
      };
      let aligned;
      try {
        aligned = await require('../utils/stockPriceBasis').align(record, converted.candles);
      } catch (error) {
        // Retry a mismatched daily chart at hourly resolution using the
        // same provider and user context. Convert the raw replacement once.
        if (chart_data.interval !== 'daily' || !record.exit_time ||
            !error.message.includes('Split history does not match')) throw error;
        const hourly = await require('../utils/splitHourlyCandles').hourlyWindow(record,
          toEpochSeconds(record.entry_time), toEpochSeconds(record.exit_time), req.user?.id);
        if (!hourly) throw error;
        return this.convertTradeChartForDisplay(req, {
          ...chart_data, candles: hourly, type: 'intraday', interval: '1hour', fallback: true,
          fallback_reason: 'Daily prices could not be reconciled with the split history.'
        }, candles_source);
      }
      if (aligned.fills) {
        converted.candles = aligned.bars;
        converted.price_scale = aligned.scale;
        if (aligned.crossing) {
          trade.entryPrice = aligned.trade.entry_price;
          trade.exitPrice = aligned.trade.exit_price;
          trade.quantity = aligned.trade.quantity;
          trade.executions = aligned.fills.map(f => ({ ...f, datetime: new Date(f.time * 1000).toISOString() }));
          if (trade.native_prices) Object.assign(trade.native_prices, {
            entry_price: trade.entryPrice, exit_price: trade.exitPrice
          });
        }
      } else {
        this.alignCandlesToTradePrices(converted, record);
      }
    }
    return converted;
  }

  static async getFuturesTradeChartData(userId, trade, resolution, billingEnabled) {
    const futuresRoot = replayDataService.futuresRootForTrade(trade);
    if (!futuresRoot) {
      const error = new Error(`Could not determine the futures contract root for ${trade.symbol}`);
      error.statusCode = 422;
      throw error;
    }

    const providerErrors = [];
    let transientProviderFailure = false;

    // Databento is the authoritative futures chart provider whenever the
    // operator configured it. Other providers are only fallbacks when the
    // Databento request cannot serve the trade.
    if (databento.isConfigured()) {
      try {
        return await replayDataService.getFuturesTradeChartData(trade, resolution);
      } catch (error) {
        transientProviderFailure ||= error.isTransientProviderFailure === true;
        providerErrors.push(`Databento: ${error.message}`);
        console.warn(`[CHART] Databento futures data unavailable for ${trade.symbol}: ${error.message}`);
      }
    }

    // FMP exposes an explicit commodities/futures chart method. Providers
    // without that capability are skipped rather than receiving an ambiguous
    // root such as ES or CL.
    if (finnhub.isConfigured() && typeof finnhub.getFuturesTradeChartData === 'function') {
      try {
        const chartData = await finnhub.getFuturesTradeChartData(futuresRoot, trade, userId, resolution);
        chartData.tick_size = chartData.tick_size ?? trade.tick_size ?? getFuturesTickSize(futuresRoot);
        chartData.point_value = chartData.point_value ?? trade.point_value ?? getFuturesPointValue(futuresRoot);
        if (providerErrors.length) {
          chartData.fallback = true;
          chartData.fallback_reason = providerErrors.join('; ');
        }
        return chartData;
      } catch (error) {
        transientProviderFailure ||= error.isTransientProviderFailure === true;
        providerErrors.push(`${finnhub.displayName}: ${error.message}`);
        console.warn(`[CHART] ${finnhub.displayName} futures data unavailable for ${trade.symbol}: ${error.message}`);
      }
    }

    // Yahoo is deliberately last and self-hosted-only: it provides a no-cost
    // continuous-contract chart without displacing configured paid providers.
    if (!billingEnabled && yahooFinance.isEnabled()) {
      try {
        const chartData = await yahooFinance.getFuturesTradeChartData(futuresRoot, trade, resolution);
        if (providerErrors.length) {
          chartData.fallback = true;
          chartData.fallback_reason = providerErrors.join('; ');
        }
        return chartData;
      } catch (error) {
        transientProviderFailure ||= error.isTransientProviderFailure === true;
        providerErrors.push(`Yahoo Finance: ${error.message}`);
        console.warn(`[CHART] Yahoo Finance futures data unavailable for ${trade.symbol}: ${error.message}`);
      }
    }

    const detail = providerErrors.length
      ? ` ${providerErrors.join('; ')}`
      : ' Futures charts need a futures data provider (Databento) and none is configured on this server.';
    const error = new Error(`No futures chart data provider could serve ${trade.symbol}.${detail}`);
    error.statusCode = transientProviderFailure || !providerErrors.length ? 503 : 404;
    throw error;
  }

  static async getForexTradeChartData(userId, trade, resolution, billingEnabled) {
    const providerErrors = [];
    let transientProviderFailure = false;

    if (finnhub.isConfigured() && typeof finnhub.getForexTradeChartData === 'function') {
      try {
        return await finnhub.getForexTradeChartData(
          trade.symbol,
          trade.entry_time || trade.trade_date,
          trade.exit_time || null,
          userId,
          resolution
        );
      } catch (error) {
        transientProviderFailure ||= error.isTransientProviderFailure === true;
        providerErrors.push(`${finnhub.displayName}: ${error.message}`);
        console.warn(`[CHART] ${finnhub.displayName} forex data unavailable for ${trade.symbol}: ${error.message}`);
      }
    }

    if (!billingEnabled && yahooFinance.isEnabled() && typeof yahooFinance.getForexTradeChartData === 'function') {
      try {
        const chartData = await yahooFinance.getForexTradeChartData(
          trade.symbol,
          trade.entry_time || trade.trade_date,
          trade.exit_time || null,
          resolution
        );
        if (providerErrors.length) {
          chartData.fallback = true;
          chartData.fallback_reason = providerErrors.join('; ');
        }
        return chartData;
      } catch (error) {
        transientProviderFailure ||= error.isTransientProviderFailure === true;
        providerErrors.push(`Yahoo Finance: ${error.message}`);
      }
    }

    const detail = providerErrors.length ? ` ${providerErrors.join('; ')}` : '';
    const error = new Error(`No forex chart data provider could serve ${trade.symbol}.${detail}`);
    error.statusCode = transientProviderFailure || !providerErrors.length ? 503 : 404;
    throw error;
  }

  static alignCandlesToTradePrices(chartData, trade) {
    if (!chartData?.candles?.length || !trade) return chartData;

    const instrumentType = String(trade.instrument_type || 'stock').toLowerCase();
    if (instrumentType !== 'stock') {
      chartData.price_scale = 1;
      return chartData;
    }

    const fills = [];
    const entryTime = toEpochSeconds(trade.entry_time || trade.trade_date);
    const entryPrice = asNumber(trade.entry_price ?? trade.price);
    if (entryTime && entryPrice !== null) fills.push({ time: entryTime, price: entryPrice });

    const exitTime = toEpochSeconds(trade.exit_time);
    const exitPrice = asNumber(trade.exit_price);
    if (exitTime && exitPrice !== null) fills.push({ time: exitTime, price: exitPrice });

    const priceScale = resolvePriceScale(chartData.candles, fills);
    chartData.candles = applyPriceScale(chartData.candles, priceScale);
    chartData.price_scale = priceScale;
    return chartData;
  }

  // Get crypto chart data from CoinGecko for a trade's date range
  static async getCryptoTradeChartData(symbol, entryDate, exitDate = null) {
    const symbolUpper = symbol.toUpperCase();
    const coinGeckoId = finnhub.constructor.CRYPTO_TO_COINGECKO[symbolUpper];

    if (!coinGeckoId) {
      throw new Error(`Unknown crypto symbol: ${symbolUpper}. CoinGecko mapping not found.`);
    }

    const entryTime = new Date(entryDate);
    const exitTime = exitDate ? new Date(exitDate) : new Date();

    // market_chart?days=N always ends at the current time, so it only covered
    // trades from the last few days. Ask for the trade's own window instead:
    // 2 days before entry to 2 days after exit, never past now.
    const paddingMs = 2 * 24 * 60 * 60 * 1000;
    const fromSeconds = Math.floor((entryTime.getTime() - paddingMs) / 1000);
    const toSeconds = Math.floor(Math.min(Date.now(), exitTime.getTime() + paddingMs) / 1000);

    console.log(`[CRYPTO-CHART] Fetching CoinGecko chart for ${symbolUpper} (${coinGeckoId}), ${fromSeconds} to ${toSeconds}`);

    const headers = { 'Accept': 'application/json' };
    const apiKey = getEnvKey('COINGECKO_API_KEY');
    if (apiKey) {
      headers['x-cg-demo-api-key'] = apiKey;
    }

    const response = await axios.get(
      `https://api.coingecko.com/api/v3/coins/${coinGeckoId}/market_chart/range?vs_currency=usd&from=${fromSeconds}&to=${toSeconds}`,
      { timeout: 15000, headers }
    );

    const prices = response.data.prices || [];
    const candles = prices.map(([timestamp, price]) => ({
      time: Math.floor(timestamp / 1000),
      open: price,
      high: price,
      low: price,
      close: price
    }));

    console.log(`[CRYPTO-CHART] Got ${candles.length} data points for ${symbolUpper}`);

    return {
      type: 'daily',
      interval: 'daily',
      candles,
      source: 'coingecko'
    };
  }

  // Get chart data for a trade
  // When billing is enabled (tradetally.io): Pro users only; configured
  // provider capabilities are preferred for every instrument type.
  // When billing is disabled (self-hosted): configured market data provider preferred, Alpha Vantage fallback, all users
  static async getTradeChartData(userId, symbol, entryDate, exitDate = null, hostHeader = null, resolution = '1', trade = null) {
    try {
      // Check user tier and billing status. This runs before every data
      // source (crypto included) so the Pro gate cannot be bypassed by
      // instrument type.
      const userTier = await TierService.getUserTier(userId, hostHeader);
      const isProUser = userTier === 'pro';
      const billingEnabled = await TierService.isBillingEnabled(hostHeader);
      const isFutures = String(trade?.instrument_type || '').toLowerCase() === 'future';
      const isForex = String(trade?.instrument_type || '').toLowerCase() === 'forex';

      console.log(`Getting chart data for user ${userId}, tier: ${userTier || 'free'}, symbol: ${symbol}, billingEnabled: ${billingEnabled}`);
      console.log('Chart data input:', { entryDate, exitDate });

      if (billingEnabled && !isProUser) {
        const error = new Error('Trade charts are a Pro feature. Upgrade to Pro for high-precision candlestick charts.');
        error.statusCode = 403;
        throw error;
      }

      // Crypto symbols use CoinGecko on every install (after the tier gate)
      if (finnhub.isCryptoSymbol(symbol)) {
        console.log(`[CHART] ${symbol} is crypto, using CoinGecko`);
        return await ChartService.getCryptoTradeChartData(symbol, entryDate, exitDate);
      }

      // Futures select by provider capability; configured sources are tried
      // before any no-cost fallback.
      if (isFutures) {
        console.log(`[CHART] ${symbol} is a future, selecting the best configured futures provider`);
        return ChartService.getFuturesTradeChartData(userId, trade, resolution, billingEnabled);
      }

      if (isForex) {
        console.log(`[CHART] ${symbol} is forex, selecting a forex-capable provider`);
        return ChartService.getForexTradeChartData(userId, trade, resolution, billingEnabled);
      }

      // Hosted stock/option charts use the configured equity provider.
      if (billingEnabled) {
        if (!finnhub.isConfigured()) {
          throw new Error('Chart service is not configured. Please contact support.');
        }

        console.log('Using Finnhub for Pro user chart data (billing enabled)');
        return await finnhub.getTradeChartData(symbol, entryDate, exitDate, userId, resolution);
      }

      // Self-hosted no-cost equity fallback, tried before Alpha Vantage because
      // it needs no key, serves intraday, and has no daily request quota.
      const yahooStockFallback = async (fallbackReason) => {
        if (billingEnabled || !yahooFinance.isEnabled()) return null;
        try {
          const chartData = await yahooFinance.getStockTradeChartData(symbol, entryDate, exitDate, resolution);
          if (fallbackReason) {
            chartData.fallback = true;
            chartData.fallback_reason = fallbackReason;
          }
          return chartData;
        } catch (error) {
          console.warn(`[CHART] Yahoo Finance unavailable for ${symbol}: ${error.message}`);
          return null;
        }
      };

      // Self-hosted mode: configured provider preferred with no-cost fallbacks
      if (isProUser && finnhub.isConfigured()) {
        console.log(`Using ${finnhub.displayName} for chart data (self-hosted)`);
        try {
          return await finnhub.getTradeChartData(symbol, entryDate, exitDate, userId, resolution);
        } catch (error) {
          console.warn(`${finnhub.displayName} failed for symbol ${symbol}: ${error.message}`);

          const yahooData = await yahooStockFallback(`${finnhub.displayName} unavailable: ${error.message}`);
          if (yahooData) return yahooData;

          // Fall back to Alpha Vantage if configured
          if (alphaVantage.isConfigured()) {
            console.warn(`Falling back to Alpha Vantage due to ${finnhub.displayName} failure (${error.message})`);
            try {
              const chartData = await alphaVantage.getTradeChartData(symbol, entryDate, exitDate, resolution);
              chartData.source = 'alphavantage';
              chartData.fallback = true;
              // Carry the provider's own message. Without it a persistently
              // broken primary provider is indistinguishable from a healthy
              // one, because every chart still renders from the fallback.
              chartData.fallback_reason = `${finnhub.displayName} unavailable: ${error.message}`;
              return chartData;
            } catch (avError) {
              console.error(`Alpha Vantage fallback also failed for ${symbol}: ${avError.message}`);
              if (avError.message.includes('503') || avError.message.includes('timeout') || avError.message.includes('unavailable')) {
                throw new Error(`Chart services are temporarily unavailable. Please try again later.`);
              }
              throw new Error(`Chart data unavailable for ${symbol}. This symbol may be delisted, inactive, or not supported. Please try a different symbol like AAPL, MSFT, or GOOGL.`);
            }
          }

          throw new Error(`Chart data unavailable for ${symbol}. This symbol may be delisted, inactive, or not supported by ${finnhub.displayName}. Please try a different symbol like AAPL, MSFT, or GOOGL.`);
        }
      }

      // Self-hosted: no configured provider — Yahoo first, then Alpha Vantage.
      const yahooOnly = await yahooStockFallback(null);
      if (yahooOnly) return yahooOnly;

      // Self-hosted: Finnhub not configured, use Alpha Vantage
      if (alphaVantage.isConfigured()) {
        console.log('Using Alpha Vantage for chart data (self-hosted)');
        const chartData = await alphaVantage.getTradeChartData(symbol, entryDate, exitDate, resolution);
        chartData.source = 'alphavantage';
        return chartData;
      }

      // Nothing could serve the chart
      throw new Error(`No chart data provider could serve ${symbol}. Configure ${finnhub.providerName === 'fmp' ? 'FMP' : 'Finnhub'} or Alpha Vantage API keys, or enable the Yahoo Finance fallback.`);

    } catch (error) {
      console.error(`Failed to get chart data for ${symbol}:`, error);
      throw error;
    }
  }
  
  // Get service availability status
  static async getServiceStatus(hostHeader = null) {
    const billingEnabled = await TierService.isBillingEnabled(hostHeader);
    const status = {
      marketData: {
        provider: finnhub.providerName || 'finnhub',
        configured: finnhub.isConfigured(),
        description: billingEnabled ? 'Finnhub API - Pro charts' : `${finnhub.displayName} API - Premium charts with intraday data`
      },
      finnhub: {
        configured: finnhub.isConfigured(),
        description: billingEnabled ? 'Finnhub API - Pro charts' : `${finnhub.displayName} API - Premium charts with intraday data`
      }
    };

    // Only expose Alpha Vantage status for self-hosted
    if (!billingEnabled) {
      status.alphaVantage = {
        configured: alphaVantage.isConfigured(),
        description: 'Alpha Vantage API - Daily chart data (self-hosted fallback); intraday requires a premium key and ALPHA_VANTAGE_INTRADAY_ENABLED=true'
      };
      status.databento = {
        configured: databento.isConfigured(),
        description: 'Databento API - configured futures chart fallback using continuous contracts'
      };
      status.yahoo_finance = {
        configured: yahooFinance.isEnabled(),
        description: 'Yahoo Finance - no-cost self-hosted chart fallback for equities and futures'
      };
    }

    return status;
  }

  // Get usage statistics for chart services
  static async getUsageStats(userId, hostHeader = null) {
    const userTier = await TierService.getUserTier(userId, hostHeader);
    const isProUser = userTier === 'pro';
    const billingEnabled = await TierService.isBillingEnabled(hostHeader);

    const stats = {
      userTier: userTier || 'free',
      preferredService: finnhub.providerName || 'finnhub'
    };

    // Add market data provider stats
    if (finnhub.isConfigured()) {
      stats[finnhub.providerName || 'finnhub'] = {
        configured: true,
        rateLimitPerMinute: finnhub.maxCallsPerMinute,
        rateLimitPerSecond: finnhub.maxCallsPerSecond
      };
    }

    // Only include Alpha Vantage stats for self-hosted instances
    if (!billingEnabled && !isProUser && alphaVantage.isConfigured()) {
      stats.preferredService = 'alphavantage';
      try {
        stats.alphaVantage = await alphaVantage.getUsageStats();
      } catch (error) {
        console.warn('Failed to get Alpha Vantage usage stats:', error.message);
      }
    }

    return stats;
  }
}

module.exports = ChartService;
