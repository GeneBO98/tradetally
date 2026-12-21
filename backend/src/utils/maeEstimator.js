const basis = require('./stockPriceBasis');
const finnhub = require('./finnhub');
const { resolveFuturesRoot, extractUnderlyingFromFuturesSymbol } = require('./futuresUtils');
const databento = require('./databento');
const yahooFinance = require('./yahooFinance');
const { asNumber, normalizeFills } = require('./tradeFills');

class MAEEstimator {
  /**
   * Resolve per-unit dollar multiplier for a trade.
   * Futures: point_value (looked up by underlying if missing).
   * Options: contract_size (default 100).
   * Stocks: 1.
   */
  static resolveMultiplier(trade) {
    const multiplier = require('./excursionMetrics').resolveMultiplier(trade);
    if (multiplier == null) throw new Error(`Unknown futures point value for ${trade.symbol}`);
    return multiplier;
  }
  /**
   * Estimate MAE and MFE for multiple trades using historical data
   * @param {Array} trades - Array of trade objects
   * @returns {Object} - { avgMAE, avgMFE, count }
   */
  static async estimateForTrades(trades) {
    let totalMAE = 0;
    let totalMFE = 0;
    let validCount = 0;
    let processedCount = 0;
    const maxProcessCount = 20; // Limit to prevent API rate limits

    console.log('--- MAE/MFE Estimation Debug ---');
    console.log(`Processing ${Math.min(trades.length, maxProcessCount)} of ${trades.length} trades for MAE/MFE...`);

    for (const trade of trades) {
      if (processedCount >= maxProcessCount) {
        console.log(`Reached maximum processing limit of ${maxProcessCount} trades`);
        break;
      }

      const isValid = this.isValidTradeForEstimation(trade);
      if (!isValid) {
        console.log(`Skipping invalid trade: ${trade.symbol} (ID: ${trade.id}) - Reason:`, this.getInvalidReason(trade));
        continue;
      }

      processedCount++;

      try {
        // Use simple estimation by default for faster loading
        const { mae, mfe } = this.calculateSimpleEstimation(trade);
        
        if (validCount < 3) {
          console.log(`MAE/MFE estimation for ${trade.symbol}: MAE=${mae}, MFE=${mfe}`);
        }
        
        totalMAE += mae;
        totalMFE += mfe;
        validCount++;
      } catch (error) {
        console.error(`Simple estimation failed for ${trade.symbol}:`, error.message);
      }
    }

    console.log(`Successfully calculated MAE/MFE for ${validCount} trades.`);
    console.log('--- End MAE/MFE Estimation Debug ---');

    return {
      avgMAE: validCount > 0 ? (totalMAE / validCount).toFixed(2) : 'N/A',
      avgMFE: validCount > 0 ? (totalMFE / validCount).toFixed(2) : 'N/A',
      count: validCount
    };
  }

  /**
   * Calculate MAE/MFE from historical candle data
   * @param {Object} trade - Trade object
   * @returns {Object} - { mae, mfe }
   */
  static async calculateFromCandleData(trade) {
    const candles = this.normalizeCandles(await this.getCandlesForExcursion(trade, trade.entry_time, trade.exit_time));
    if (!candles.c.length) throw new Error('No candle data returned for MAE/MFE calculation');
    return this.calculateExcursionsFromCandles(trade, candles);
  }

  static resolveQuantity(trade) {
    const { entry_price, exit_price, side, pnl, commission, fees } = trade;
    const multiplier = this.resolveMultiplier(trade);
    const priceMove = side === 'long' ?
      (parseFloat(exit_price) - parseFloat(entry_price)) :
      (parseFloat(entry_price) - parseFloat(exit_price));

    const netPnl = parseFloat(pnl) + parseFloat(commission || 0) + parseFloat(fees || 0);
    const storedQuantity = parseFloat(trade.quantity);
    const quantity = isFinite(storedQuantity) && storedQuantity > 0
      ? storedQuantity
      : Math.abs(netPnl / (priceMove * multiplier));

    if (!quantity || quantity <= 0 || !isFinite(quantity)) {
      throw new Error(`Invalid calculated quantity: ${quantity}`);
    }

    return { quantity, multiplier };
  }

  static calculateExcursionsFromCandles(trade, candles) {
    if (candles?.splitPosition) return basis.excursions(candles.splitPosition, candles.daily);
    const { entry_price, side } = trade;
    const { quantity, multiplier } = this.resolveQuantity(trade);
    const normalizedCandles = this.normalizeCandles(candles);

    let worstPrice = parseFloat(entry_price);
    let bestPrice = parseFloat(entry_price);
    // The exit is part of the position's range too. Candles can miss it (feed
    // gaps, extended hours), which made MFE smaller than the profit taken.
    const exitPrice = asNumber(trade.exit_price);
    if (exitPrice !== null) {
      const adverse = side === 'long' ? Math.min : Math.max;
      const favorable = side === 'long' ? Math.max : Math.min;
      worstPrice = adverse(worstPrice, exitPrice);
      bestPrice = favorable(bestPrice, exitPrice);
    }

    for (let i = 0; i < normalizedCandles.c.length; i++) {
      const high = normalizedCandles.h[i];
      const low = normalizedCandles.l[i];

      if (side === 'long') {
        worstPrice = Math.min(worstPrice, low);
        bestPrice = Math.max(bestPrice, high);
      } else {
        worstPrice = Math.max(worstPrice, high);
        bestPrice = Math.min(bestPrice, low);
      }
    }

    return {
      mae: Math.abs((worstPrice - parseFloat(entry_price)) * quantity * multiplier),
      mfe: Math.abs((bestPrice - parseFloat(entry_price)) * quantity * multiplier)
    };
  }

  static async calculatePostExitFromCandleData(trade, windowEnd) {
    if (!windowEnd || isNaN(new Date(windowEnd))) {
      throw new Error('Invalid post-exit window end');
    }

    if (new Date(windowEnd).getTime() <= new Date(trade.entry_time).getTime()) {
      throw new Error('Post-exit window must end after entry time');
    }

    const candles = this.normalizeCandles(await this.getCandlesForExcursion(trade, trade.entry_time, windowEnd));

    if (!candles || candles.c.length === 0) {
      throw new Error('No candle data returned for post-exit MAE/MFE calculation');
    }

    const { mae, mfe } = this.calculateExcursionsFromCandles(trade, candles);
    return { post_exit_mae: mae, post_exit_mfe: mfe };
  }

  /**
   * Simple estimation fallback when API data is unavailable
   * @param {Object} trade - Trade object
   * @returns {Object} - { mae, mfe }
   */
  static calculateSimpleEstimation(trade) {
    const { quantity, multiplier } = this.resolveQuantity(trade);
    const entryPrice = Number(trade.entry_price);
    const exitPrice = Number(trade.exit_price);
    // Price excursions exclude commissions. A small favorable move can
    // still be a net losing trade after costs.
    const grossPnl = (exitPrice - entryPrice) * (trade.side === 'short' ? -1 : 1) * quantity * multiplier;

    // Estimate 2% adverse movement and 10% overshoot on winners, or
    // the observed adverse move and 1% favorable movement on losers.
    const notional = entryPrice * quantity * multiplier;
    const mae = grossPnl >= 0 ? notional * 0.02 : -grossPnl;
    const mfe = grossPnl >= 0 ? grossPnl * 1.1 : notional * 0.01;

    return { mae, mfe };
  }

  /**
   * Determine appropriate candle resolution based on trade duration
   * @param {string} entryTime - ISO 8601 format
   * @param {string} exitTime - ISO 8601 format
   * @returns {string} - Finnhub resolution string (e.g., '1', '5', 'D')
   */
  static getResolutionForTrade(entryTime, exitTime) {
    const durationMinutes = (new Date(exitTime) - new Date(entryTime)) / 60000;

    if (durationMinutes < 60) return '1'; // 1-minute candles for trades under 1 hour
    if (durationMinutes < 300) return '5'; // 5-minute candles for trades under 5 hours
    if (durationMinutes < 1440) return '15'; // 15-minute candles for intraday trades
    if (durationMinutes < 10080) return '60'; // 1-hour candles for trades up to a week
    return 'D'; // Daily candles for longer trades
  }

  static getDatabentoInterval(entryTime, exitTime) {
    const durationMinutes = (new Date(exitTime) - new Date(entryTime)) / 60000;
    if (durationMinutes < 1440) return 'minute';
    if (durationMinutes < 10080) return 'hour';
    return 'day';
  }

  static normalizeCandles(candles) {
    if (!candles) return { h: [], l: [], c: [] };
    if (Array.isArray(candles)) {
      return {
        h: candles.map(candle => Number(candle.high)),
        l: candles.map(candle => Number(candle.low)),
        c: candles.map(candle => Number(candle.close))
      };
    }
    return candles;
  }

  static validateFuturesContinuousContract(trade, candles) {
    const entryPrice = Number(trade.entry_price);
    const firstPrice = Number(candles[0]?.open ?? candles[0]?.close);
    if (!Number.isFinite(entryPrice) || !Number.isFinite(firstPrice) || entryPrice <= 0) return;

    // A continuous contract can point at a different delivery month around a
    // rollover. Reject a materially different series instead of persisting
    // misleading excursion values.
    const relativeDifference = Math.abs(firstPrice - entryPrice) / entryPrice;
    if (relativeDifference > 0.03) {
      throw new Error(
        `Continuous contract price differs from ${trade.symbol} entry price by ${(relativeDifference * 100).toFixed(1)}%`
      );
    }
  }

  static async getYahooFuturesCandles(underlying, trade, startTime, endTime) {
    if (!yahooFinance.isEnabled()) {
      throw new Error('Yahoo Finance futures fallback is disabled');
    }

    const resolution = this.getResolutionForTrade(startTime, endTime);
    const yahooSymbol = yahooFinance.getContinuousSymbol(underlying);
    const candles = await yahooFinance.fetchCandles(yahooSymbol, startTime, endTime, resolution);
    const fromSeconds = Math.floor(new Date(startTime).getTime() / 1000);
    const toSeconds = Math.floor(new Date(endTime).getTime() / 1000);
    return this.normalizeCandles(this.futuresCandlesInWindow(trade, candles, fromSeconds, toSeconds,
      resolution === 'D' ? 86400 : Number(resolution) * 60));
  }

  // Futures history comes from the continuous front month, which can be a
  // different delivery month than the one traded and then sits a nearly
  // constant amount above or below it. The fills say which: each must fall
  // inside its own bar once that amount is added.
  static futuresCandlesInWindow(trade, candles, fromSeconds, toSeconds, barSeconds) {
    let held = candles.filter(candle => candle.time >= fromSeconds && candle.time <= toSeconds);
    // A hold shorter than one bar sits inside the bar that encloses it.
    if (!held.length) held = candles.filter(candle => candle.time <= toSeconds && candle.time + barSeconds > fromSeconds);
    if (!held.length) throw new Error(`No futures candles within the trade window for ${trade.symbol}`);
    this.validateFuturesContinuousContract(trade, held);

    let lowest = -Infinity;
    let highest = Infinity;
    for (const { time, price } of normalizeFills({ quantity: 1, ...trade })) {
      const bar = candles.find(candle => candle.time <= time && time < candle.time + barSeconds);
      if (!bar) continue;
      const slack = price * 0.0002;
      lowest = Math.max(lowest, price - Number(bar.high) - slack);
      highest = Math.min(highest, price - Number(bar.low) + slack);
    }
    if (lowest === -Infinity) throw new Error(`No futures candle covers a fill of ${trade.symbol}`);
    if (lowest > highest) throw new Error(`Futures candles do not match the fills of ${trade.symbol}`);
    if (lowest <= 0 && highest >= 0) return held;
    const offset = (lowest + highest) / 2;
    return held.map(bar => ({ ...bar, high: Number(bar.high) + offset, low: Number(bar.low) + offset, close: Number(bar.close) + offset }));
  }

  static validateStockPriceSanity(trade, candles) {
    if (!candles.length) return;
    // Check both ends independently: a split during the hold can leave the
    // first candle on the correct price scale but invalidate the last one.
    function checkPrice(endpoint, recorded, reference) {
      const price = Number(recorded);
      if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(reference) || reference <= 0) return;
      const difference = Math.abs(reference - price) / price;
      if (difference > 0.5) {
        throw new Error(
          `Stock candle price differs from ${trade.symbol} ${endpoint} price by ${(difference * 100).toFixed(1)}% (possible split)`
        );
      }
    }

    const first = candles[0];
    const last = candles.at(-1);
    const opening = Number.isFinite(first.open) && first.open > 0 ? first.open : first.close;
    const closing = Number.isFinite(last.close) && last.close > 0 ? last.close : last.open;
    checkPrice('entry', trade.entry_price, opening);
    checkPrice('exit', trade.exit_price, closing);
    // A 2:1 adjustment is exactly at the threshold. Allow for price movement
    // between the fills and their bars, requiring evidence at both ends.
    const nearHalf = ratio => ratio >= 0.5 && ratio <= 0.6;
    if (nearHalf(opening / trade.entry_price) && nearHalf(closing / trade.exit_price)) {
      throw new Error(`Stock prices near half both fills for ${trade.symbol} (possible split)`);
    }
  }

  static async getYahooStockCandles(trade, startTime, endTime) {
    if (!yahooFinance.isEnabled()) {
      throw new Error('Yahoo Finance stock fallback is disabled');
    }

    const startMs = new Date(startTime).getTime();
    const endMs = new Date(endTime).getTime();
    const durationMinutes = (endMs - startMs) / 60000;
    const requestedResolution = this.getResolutionForTrade(startTime, endTime);
    const effectiveResolution = yahooFinance.effectiveResolution(requestedResolution, startTime, {
      allowHourlyFallback: durationMinutes < 1440
    });

    // Never fabricate intraday (<24h) MAE/MFE from a full-day high/low candle.
    if (durationMinutes < 1440 && effectiveResolution === 'D') {
      throw new Error(`Yahoo Finance intraday candles are unavailable for ${trade.symbol} (${startTime})`);
    }

    const barMinutes = Number(effectiveResolution);
    if (barMinutes >= 15 && durationMinutes < barMinutes) {
      const hold = barMinutes >= 60 ? 'sub-hour' : 'short';
      throw new Error(`Yahoo Finance ${barMinutes}m candles are too coarse for ${hold} trade ${trade.symbol} (${durationMinutes}m)`);
    }

    const yahooSymbol = yahooFinance.getYahooSymbol(trade.symbol);
    const candles = await yahooFinance.fetchCandles(yahooSymbol, startTime, endTime, effectiveResolution, {
      spanHoldingPeriod: true
    });

    return this.alignedWindow(trade, candles, startMs, endMs, effectiveResolution, 'Yahoo Finance');
  }

  static async alignedWindow(trade, data, startMs, endMs, resolution, provider) {
    const bars = Array.isArray(data) ? data : data.c.map((close, i) => ({
      time: data.t?.[i], open: data.o?.[i], high: data.h[i], low: data.l[i], close
    }));
    const position = await basis.align(trade, bars);
    const result = this.stockCandlesInWindow(position.trade, position.bars, startMs, endMs,
      resolution, provider, position);
    return result;
  }

  // A daily bar covers the whole session, including prices from before the entry
  // or after the exit. On those two days only the close (entry day) or the open
  // (exit day) is known to fall inside the holding period.
  static trimDailyEdges(bars, startMs, endMs) {
    const day = value => new Date(value).toISOString().slice(0, 10);
    const sessionTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit' });
    // Midnight UTC is how a date without a time is stored, so the hour is unknown.
    const timed = value => new Date(value).toISOString().slice(11, 19) !== '00:00:00';
    const startsLate = timed(startMs) && sessionTime.format(startMs) > '09:30';
    const endsEarly = timed(endMs) && sessionTime.format(endMs) < '16:00';
    return bars.flatMap(bar => {
      const date = day(bar.time * 1000);
      const first = startsLate && date === day(startMs);
      const last = endsEarly && date === day(endMs);
      if (first && last) return [];
      const price = first ? bar.close : last ? bar.open ?? bar.close : null;
      return price == null ? [bar] : [{ ...bar, open: price, high: price, low: price, close: price }];
    });
  }

  // Providers can return entire sessions and split-adjusted prices. Validate
  // against the actual fills before multiplying price differences by shares.
  static stockCandlesInWindow(trade, data, startMs, endMs, effectiveResolution, provider, position = null) {
    const candles = Array.isArray(data) ? data : data.c.map((close, i) => ({
      time: data.t?.[i], open: data.o?.[i], high: data.h[i], low: data.l[i], close
    }));
    const barMinutes = Number(effectiveResolution);
    const fromSeconds = Math.floor(startMs / 1000);
    const toSeconds = Math.floor(endMs / 1000);
    let filteredCandles;

    if (candles.every(candle => candle.time == null)) {
      // Legacy column responses have no timestamps. Still check the scale.
      filteredCandles = candles;
    } else if (effectiveResolution === 'D') {
      const startDay = new Date(startMs).toISOString().slice(0, 10);
      const endDay = new Date(endMs).toISOString().slice(0, 10);
      filteredCandles = candles.filter((candle) => {
        const day = new Date(candle.time * 1000).toISOString().slice(0, 10);
        return day >= startDay && day <= endDay;
      });
    } else {
      const barSeconds = barMinutes * 60;
      filteredCandles = candles.filter(candle => candle.time >= fromSeconds && candle.time <= toSeconds);
      // Include the enclosing bar when a short hold sits inside a single 1m/5m bar.
      if (!filteredCandles.length && Number.isFinite(barSeconds) && barSeconds > 0) {
        filteredCandles = candles.filter(
          candle => candle.time <= toSeconds && (candle.time + barSeconds) >= fromSeconds
        );
      }
    }

    // Post-exit estimates can extend beyond the exit. Only compare the exit
    // price to candles from the actual holding period.
    const exitMs = new Date(trade.exit_time).getTime();
    const heldCandles = exitMs > 0 && exitMs < endMs
      ? filteredCandles.filter(candle => effectiveResolution === 'D'
        ? Math.floor(candle.time / 86400) <= Math.floor(exitMs / 86400000)
        : candle.time <= exitMs / 1000)
      : filteredCandles;
    if (!heldCandles.length) {
      throw new Error(`No ${provider} candles within the trade window for ${trade.symbol}`);
    }
    const fills = position?.fills;
    const anchors = fills?.length ? { ...trade, entry_price: fills[0].price,
      exit_price: trade.exit_price && fills.at(-1).price } : trade;
    this.validateStockPriceSanity(anchors, heldCandles);
    const last = filteredCandles.at(-1);
    if (effectiveResolution === 'D' && last === candles.at(-1) && last.close > 0 &&
        (last.open === last.high || last.open === last.low) && Math.abs(last.open / last.close - 1) > 0.5) {
      throw new Error(`Suspect final daily opening price for ${trade.symbol}`);
    }
    const heldBars = effectiveResolution === 'D' ? this.trimDailyEdges(filteredCandles, startMs, endMs) : filteredCandles;
    const result = this.normalizeCandles(heldBars);
    if (position?.crossing) {
      result.splitPosition = { ...position, bars: heldBars };
      result.daily = effectiveResolution === 'D';
    }
    return result;
  }

  static async getCandlesForExcursion(trade, startTime, endTime) {
    const instrumentType = trade.instrument_type || trade.instrumentType || 'stock';
    if (instrumentType === 'option') throw new Error(`No option price history for ${trade.symbol}`);

    if (instrumentType === 'future') {
      const underlying = trade.underlying_asset || trade.underlyingAsset || resolveFuturesRoot(trade.symbol) || extractUnderlyingFromFuturesSymbol(trade.symbol);
      if (!underlying) {
        throw new Error(`Cannot resolve futures underlying for ${trade.symbol}`);
      }

      const fromDate = new Date(startTime);
      const toDate = new Date(endTime);
      const fromSeconds = Math.floor(fromDate.getTime() / 1000);
      const toSeconds = Math.floor(toDate.getTime() / 1000);
      if (databento.isConfigured()) {
        try {
          const candles = await databento.getFuturesCandles(underlying, fromDate, toDate, this.getDatabentoInterval(startTime, endTime));
          return this.normalizeCandles(this.futuresCandlesInWindow(trade, candles, fromSeconds, toSeconds,
            { minute: 60, hour: 3600, day: 86400 }[this.getDatabentoInterval(startTime, endTime)]));
        } catch (error) {
          console.warn(`[MAE/MFE] Databento unavailable for ${trade.symbol}; trying Yahoo Finance: ${error.message}`);
        }
      }

      return this.getYahooFuturesCandles(underlying, trade, startTime, endTime);
    }

    const resolution = this.getResolutionForTrade(startTime, endTime);
    const from = Math.floor(new Date(startTime).getTime() / 1000);
    const to = Math.floor(new Date(endTime).getTime() / 1000);
    try {
      // Finnhub can put today's open into the last historical daily bar,
      // even when its close is correct. Request a trailing week so that
      // weekends and holidays don't leave the exit as the final bar.
      // stockCandlesInWindow still uses the original unpadded end.
      const dailyStock = instrumentType === 'stock' && resolution === 'D';
      if (dailyStock) {
        try {
          const hourly = await require('./splitHourlyCandles').hourlyWindow(trade, from, to);
          if (hourly) return await this.alignedWindow(trade, hourly, from * 1000, to * 1000, '60', 'hourly');
        } catch {
          // Finer history can be unavailable or have a different share basis.
          // The daily and independent fallback paths validate separately.
        }
      }
      const requestEnd = dailyStock ? Math.min(to + 7 * 86400, Math.floor(Date.now() / 1000)) : to;
      // Daily timestamps are midnight UTC. A mid-session start can otherwise
      // drop the entry date, including the last pre-split session.
      const requestStart = dailyStock ? Math.floor(from / 86400) * 86400 : from;
      const candles = await finnhub.getStockCandles(trade.symbol, resolution, requestStart, requestEnd);
      if (instrumentType === 'stock' && (Array.isArray(candles) || candles?.c?.length)) {
        return await this.alignedWindow(trade, candles, from * 1000, to * 1000, resolution, finnhub.displayName || 'primary');
      }
      const normalized = this.normalizeCandles(candles);
      if (normalized && normalized.c && normalized.c.length > 0) {
        return normalized;
      }
      throw new Error(`No Finnhub candle data available for ${trade.symbol}`);
    } catch (error) {
      if (instrumentType !== 'stock' || !yahooFinance.isEnabled()) {
        throw error;
      }
      console.warn(`[MAE/MFE] Finnhub unavailable for ${trade.symbol}; trying Yahoo Finance: ${error.message}`);
      return this.getYahooStockCandles(trade, startTime, endTime);
    }
  }

  static isOption(trade) {
    return (trade.instrument_type || trade.instrumentType) === 'option';
  }

  /**
   * Check if trade has required data for MAE/MFE estimation
   */
  static isValidTradeForEstimation(trade) {
    return (
      // Candles are for the underlying, so they say nothing about a premium.
      !this.isOption(trade) &&
      trade.symbol &&
      trade.entry_time &&
      trade.exit_time &&
      trade.entry_price !== null &&
      trade.exit_price !== null &&
      ['long', 'short'].includes(trade.side) &&
      trade.pnl !== null &&
      !isNaN(new Date(trade.entry_time)) &&
      !isNaN(new Date(trade.exit_time)) &&
      !isNaN(parseFloat(trade.entry_price)) &&
      !isNaN(parseFloat(trade.exit_price)) &&
      !isNaN(parseFloat(trade.pnl)) &&
      parseFloat(trade.entry_price) > 0 &&
      parseFloat(trade.exit_price) >= 0 &&
      new Date(trade.exit_time) >= new Date(trade.entry_time)
    );
  }

  static getInvalidReason(trade) {
    if (!trade.symbol) return 'Missing symbol';
    if (this.isOption(trade)) return 'No option price history';
    if (!trade.entry_time) return 'Missing entry_time';
    if (!trade.exit_time) return 'Missing exit_time';
    if (trade.entry_price === null) return 'Missing entry_price';
    if (trade.exit_price === null) return 'Missing exit_price';
    if (trade.side === null) return 'Missing side';
    if (trade.pnl === null) return 'Missing pnl';
    if (isNaN(new Date(trade.entry_time))) return 'Invalid entry_time';
    if (isNaN(new Date(trade.exit_time))) return 'Invalid exit_time';
    if (isNaN(parseFloat(trade.entry_price))) return 'Invalid entry_price';
    if (isNaN(parseFloat(trade.exit_price))) return 'Invalid exit_price';
    if (isNaN(parseFloat(trade.pnl))) return 'Invalid pnl';
    if (parseFloat(trade.entry_price) <= 0) return 'Entry price is not positive';
    if (parseFloat(trade.exit_price) <= 0) return 'Exit price is not positive';
    return 'Unknown reason';
  }
}

module.exports = MAEEstimator;
