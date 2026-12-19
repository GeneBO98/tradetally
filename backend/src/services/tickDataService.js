const db = require('../config/database');
const finnhub = require('../utils/finnhub');

class TickDataService {
  
  // Cache keys use integer milliseconds so adjacent ticks in the same
  // second survive a round trip. Legacy second-based keys expire normally.
  async storeTicks(symbol, date, ticks, start_ms, end_ms) {
    if (!ticks.t.length || ticks.partial) return false;
    const rows = ticks.t.map((time, i) => ({
      timestamp: Math.round(time * 1000),
      price: Number(ticks.p[i]),
      volume: Number(ticks.v?.[i] ?? 0),
      conditions: ticks.c?.[i] == null ? null : [ticks.c[i]].flat(),
      exchange: ticks.x?.[i] ?? null
    }));
    // The cache schema permits one price per timestamp and integer volume.
    // Keep the provider's complete in-memory window if that would lose data.
    if (new Set(rows.map(row => row.timestamp)).size !== rows.length ||
        rows.some(row => !Number.isInteger(row.volume) || row.price !== Number(row.price.toFixed(4)))) return false;

    await db.query(`
      WITH stored AS (
        INSERT INTO tick_data (symbol, date, timestamp, price, volume, conditions, exchange)
        SELECT $1, $2, timestamp, price, volume, conditions, exchange
        FROM jsonb_to_recordset($3::jsonb) AS input(
          timestamp bigint, price numeric, volume integer, conditions text[], exchange text)
        ON CONFLICT (symbol, timestamp) DO UPDATE SET
          price = EXCLUDED.price, volume = EXCLUDED.volume, conditions = EXCLUDED.conditions,
          exchange = EXCLUDED.exchange, updated_at = CURRENT_TIMESTAMP
        RETURNING 1
      )
      INSERT INTO tick_data_cache (symbol, date, start_timestamp, end_timestamp, tick_count)
      SELECT $1, $2, $4, $5, COUNT(*) FROM stored
      ON CONFLICT (symbol, date, start_timestamp, end_timestamp) DO UPDATE SET
        tick_count = EXCLUDED.tick_count, fetched_at = CURRENT_TIMESTAMP,
        expires_at = CURRENT_TIMESTAMP + INTERVAL '24 hours'
    `, [symbol, date, JSON.stringify(rows), start_ms ?? rows[0].timestamp, end_ms ?? rows.at(-1).timestamp]);
    return true;
  }

  // Get tick data from database
  async getStoredTicks(symbol, date, startTime, endTime) {
    const result = await db.query(`
      SELECT timestamp, price, volume, conditions, exchange
      FROM tick_data
      WHERE symbol = $1 AND date = $2 AND timestamp >= $3 AND timestamp <= $4
      ORDER BY timestamp ASC
    `, [symbol, date, startTime, endTime]);
    
    // Convert to Finnhub format
    const ticks = {
      t: [],
      p: [],
      v: [],
      c: [],
      x: []
    };
    
    result.rows.forEach(row => {
      ticks.t.push(Number(row.timestamp) / 1000);
      ticks.p.push(parseFloat(row.price));
      ticks.v.push(row.volume);
      ticks.c.push(row.conditions);
      ticks.x.push(row.exchange);
    });
    
    return ticks;
  }
  
  // Check if tick data is cached
  async isTickDataCached(symbol, date, startTime, endTime) {
    const result = await db.query(`
      SELECT COUNT(*) as count FROM tick_data_cache
      WHERE symbol = $1 AND date = $2 
        AND start_timestamp <= $3 AND end_timestamp >= $4
        AND expires_at > CURRENT_TIMESTAMP
    `, [symbol, date, startTime, endTime]);
    
    return result.rows[0].count > 0;
  }
  
  // Get or fetch tick data around a specific time
  async getTicksAroundTime(symbol, datetime, windowMinutes = 30) {
    const targetTime = new Date(datetime);
    const targetDate = targetTime.toISOString().split('T')[0];
    const window_ms = windowMinutes * 60000;
    const startTime = targetTime.getTime() - window_ms;
    const endTime = targetTime.getTime() + window_ms;
    
    // Check if we have cached data
    const isCached = await this.isTickDataCached(symbol, targetDate, startTime, endTime);
    
    if (isCached) {
      console.log(`Using cached tick data for ${symbol} on ${targetDate}`);
      return await this.getStoredTicks(symbol, targetDate, startTime, endTime);
    }
    
    // Fetch from Finnhub if not cached
    console.log(`Fetching tick data from Finnhub for ${symbol} on ${targetDate}`);
    try {
      const ticks = await finnhub.getTicksAroundTime(symbol, datetime, windowMinutes);
      
      // Store in database for future use
      if (ticks && ticks.t && ticks.t.length > 0) {
        try {
          await this.storeTicks(symbol, targetDate, ticks, startTime, endTime);
        } catch (error) {
          console.warn('[TICKS] Could not cache tick window:', error.message);
        }
      }
      
      return ticks;
    } catch (error) {
      console.error(`Failed to fetch tick data for ${symbol}:`, error);
      // Return empty data if API fails
      return { t: [], p: [], v: [], c: [], x: [], count: 0 };
    }
  }
  
  // Analyze tick data for revenge trading patterns
  async analyzeRevengeTradeTickData(userId, revengeTradeId, triggerTradeId, symbol, tradeEntryTime, tradeExitTime, windowMinutes = 30) {
    try {
      console.log(`Analyzing tick data for revenge trade ${revengeTradeId} on ${symbol}`);
      
      // Get tick data around entry time
      const entryTicks = await this.getTicksAroundTime(symbol, tradeEntryTime, windowMinutes);
      
      // Get tick data around exit time if available
      let exitTicks = null;
      if (tradeExitTime) {
        exitTicks = await this.getTicksAroundTime(symbol, tradeExitTime, windowMinutes);
      }
      
      // Analyze the tick data
      const analysis = await this.performTickAnalysis(entryTicks, exitTicks, tradeEntryTime, tradeExitTime);
      
      // A truncated provider page can leave prices or volume missing.
      // Return a marked preview but allow a later complete analysis to replace it.
      if (entryTicks?.partial || exitTicks?.partial) return { ...analysis, partial: true };
      await this.storeTickAnalysis(userId, revengeTradeId, triggerTradeId, symbol, tradeEntryTime, tradeExitTime, windowMinutes, analysis);
      
      return analysis;
    } catch (error) {
      console.error('Error analyzing revenge trade tick data:', error);
      throw error;
    }
  }
  
  // Perform statistical analysis on tick data
  async performTickAnalysis(entryTicks, exitTicks, tradeEntryTime, tradeExitTime) {
    // Normalized windows use Unix seconds. Preserve sub-second event times
    // and never attribute a later observation to an earlier trade.
    const entry = new Date(tradeEntryTime).getTime() / 1000;
    const exit = tradeExitTime == null ? null : new Date(tradeExitTime).getTime() / 1000;
    const before = [];
    const after = [];
    let before_volume = 0;
    let after_volume = 0;
    let entry_price = null;
    for (let i = 0; i < (entryTicks?.t?.length || 0); i++) {
      const time = Number(entryTicks.t[i]);
      const price = Number(entryTicks.p?.[i]);
      if (!Number.isFinite(time) || !Number.isFinite(price) || price <= 0) continue;
      const volume = Number(entryTicks.v?.[i]) || 0;
      if (time <= entry) entry_price = price;
      if (time < entry) {
        before.push(price);
        before_volume += volume;
      } else {
        after.push(price);
        after_volume += volume;
      }
    }

    const analysis = {
      pre_trade_ticks: before.length,
      post_trade_ticks: after.length,
      price_before_entry: before.at(-1) ?? null,
      price_at_entry: entry_price,
      price_trend_before: this.calculatePriceTrend(before),
      price_trend_after: this.calculatePriceTrend(after),
      volatility_before: this.calculateVolatility(before),
      volatility_after: this.calculateVolatility(after),
      volume_before_avg: before.length ? Math.round(before_volume / before.length) : 0,
      volume_after_avg: after.length ? Math.round(after_volume / after.length) : 0,
      was_chasing_momentum: this.detectMomentumChasing(before, entry_price),
      was_fighting_trend: this.detectTrendFighting(before, entry_price),
      entry_timing_score: before.length ? this.calculateEntryTimingScore(before, entry_price) : 0
    };

    if (exit !== null && exitTicks?.t?.length) {
      analysis.price_at_exit = null;
      analysis.price_after_exit = null;
      for (let i = 0; i < exitTicks.t.length; i++) {
        const time = Number(exitTicks.t[i]);
        const price = Number(exitTicks.p?.[i]);
        if (!Number.isFinite(time) || !Number.isFinite(price) || price <= 0) continue;
        if (time <= exit) analysis.price_at_exit = price;
        else analysis.price_after_exit = price;
      }
    }
    return analysis;
  }

  // Calculate price trend direction
  calculatePriceTrend(prices) {
    if (prices.length < 2 || !prices[0]) return 'unknown';
    
    const first = prices[0];
    const last = prices[prices.length - 1];
    const change = (last - first) / first;
    
    if (change > 0.002) return 'up';      // >0.2% change
    if (change < -0.002) return 'down';   // <-0.2% change
    return 'sideways';
  }
  
  // Calculate price volatility (standard deviation)
  calculateVolatility(prices) {
    if (prices.length < 2) return 0;
    
    const mean = prices.reduce((sum, p) => sum + p, 0) / prices.length;
    const variance = prices.reduce((sum, p) => sum + Math.pow(p - mean, 2), 0) / prices.length;
    return Math.sqrt(variance);
  }
  
  // Detect momentum chasing behavior
  detectMomentumChasing(beforePrices, entryPrice) {
    if (beforePrices.length < 3) return false;
    
    // Check if price was rising rapidly before entry
    const recentPrices = beforePrices.slice(-5); // Last 5 ticks
    const trend = this.calculatePriceTrend(recentPrices);
    
    // If price was going up strongly and entry was at/near peak, likely momentum chasing
    if (trend === 'up') {
      const maxPrice = Math.max(...recentPrices);
      return entryPrice >= maxPrice * 0.995; // Within 0.5% of peak
    }
    
    return false;
  }
  
  // Detect trend fighting behavior
  detectTrendFighting(beforePrices, entryPrice) {
    if (beforePrices.length < 5) return false;
    
    // Check if entry was against the prevailing trend
    const trend = this.calculatePriceTrend(beforePrices);
    const recentTrend = this.calculatePriceTrend(beforePrices.slice(-3));
    
    // If overall trend is down but entry suggests buying, or vice versa
    return trend !== recentTrend && trend !== 'sideways';
  }
  
  // Calculate entry timing quality score (0-1)
  calculateEntryTimingScore(beforePrices, entryPrice) {
    if (beforePrices.length < 3) return 0.5;
    
    const volatility = this.calculateVolatility(beforePrices);
    const trend = this.calculatePriceTrend(beforePrices);
    
    let score = 0.5; // Neutral baseline
    
    // Penalize high volatility entries
    if (volatility > 0.01) score -= 0.2;
    
    // Reward entries with clear trend
    if (trend !== 'sideways') score += 0.1;
    
    // Penalize entries at extreme prices
    const minPrice = Math.min(...beforePrices);
    const maxPrice = Math.max(...beforePrices);
    const priceRange = maxPrice - minPrice;
    
    if (priceRange > 0) {
      const entryPosition = (entryPrice - minPrice) / priceRange;
      if (entryPosition > 0.8 || entryPosition < 0.2) {
        score -= 0.2; // Penalize extreme entries
      }
    }
    
    return Math.max(0, Math.min(1, score));
  }
  
  // Store tick analysis results
  async storeTickAnalysis(userId, revengeTradeId, triggerTradeId, symbol, tradeEntryTime, tradeExitTime, windowMinutes, analysis) {
    await db.query(`
      INSERT INTO revenge_trade_tick_analysis (
        user_id, revenge_trade_id, trigger_trade_id, symbol, 
        trade_entry_time, trade_exit_time, analysis_window_minutes,
        pre_trade_ticks, post_trade_ticks, price_before_entry, price_at_entry,
        price_at_exit, price_after_exit, price_trend_before, price_trend_after,
        volatility_before, volatility_after, volume_before_avg, volume_after_avg,
        was_chasing_momentum, was_fighting_trend, entry_timing_score
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22
      )
      ON CONFLICT (user_id, revenge_trade_id) DO UPDATE SET
        pre_trade_ticks = EXCLUDED.pre_trade_ticks,
        post_trade_ticks = EXCLUDED.post_trade_ticks,
        price_before_entry = EXCLUDED.price_before_entry,
        price_at_entry = EXCLUDED.price_at_entry,
        price_at_exit = EXCLUDED.price_at_exit,
        price_after_exit = EXCLUDED.price_after_exit,
        price_trend_before = EXCLUDED.price_trend_before,
        price_trend_after = EXCLUDED.price_trend_after,
        volatility_before = EXCLUDED.volatility_before,
        volatility_after = EXCLUDED.volatility_after,
        volume_before_avg = EXCLUDED.volume_before_avg,
        volume_after_avg = EXCLUDED.volume_after_avg,
        was_chasing_momentum = EXCLUDED.was_chasing_momentum,
        was_fighting_trend = EXCLUDED.was_fighting_trend,
        entry_timing_score = EXCLUDED.entry_timing_score,
        updated_at = CURRENT_TIMESTAMP
    `, [
      userId, revengeTradeId, triggerTradeId, symbol,
      tradeEntryTime, tradeExitTime, windowMinutes,
      analysis.pre_trade_ticks, analysis.post_trade_ticks,
      analysis.price_before_entry, analysis.price_at_entry,
      analysis.price_at_exit, analysis.price_after_exit,
      analysis.price_trend_before, analysis.price_trend_after,
      analysis.volatility_before, analysis.volatility_after,
      analysis.volume_before_avg, analysis.volume_after_avg,
      analysis.was_chasing_momentum, analysis.was_fighting_trend,
      analysis.entry_timing_score
    ]);
  }
  
  // Get tick analysis for revenge trade
  async getTickAnalysis(userId, revengeTradeId) {
    const result = await db.query(`
      SELECT * FROM revenge_trade_tick_analysis
      WHERE user_id = $1 AND revenge_trade_id = $2
    `, [userId, revengeTradeId]);
    
    return result.rows[0] || null;
  }
  
  // Clean up expired cache entries
  async cleanupExpiredCache() {
    const result = await db.query(`
      DELETE FROM tick_data_cache 
      WHERE expires_at < CURRENT_TIMESTAMP
    `);
    
    console.log(`Cleaned up ${result.rowCount} expired tick data cache entries`);
    return result.rowCount;
  }
}

module.exports = new TickDataService();