const db = require('../config/database');
const cache = require('../utils/cache');
const BehavioralAnalysisPositionService = require('./behavioralAnalysisPositionService');
const RevengeRule = require('./revengeRule');

// Cache under the analytics_agg_ prefix so AnalyticsCache.invalidate(userId)
// drops it on every trade mutation. The TTL only covers changes that do not
// go through a trade write (new symbol industries, settings edits are keyed in).
const CACHE_TTL_MS = 10 * 60 * 1000;

function cacheKey(userId, sensitivity) {
  return `analytics_agg_${userId}_revenge_${sensitivity}`;
}

/**
 * Loads the inputs the revenge rule needs (all completed positions, symbol
 * industries, the user's sensitivity) and runs it over the full history.
 * Surfaces then narrow the result to their own scope with tradeIds, so the
 * account-size estimate and the losses that can trigger a revenge trade never
 * depend on the filter in front of the user.
 */
class RevengeDetectionService {
  static async getSensitivity(userId) {
    const result = await db.query(
      'SELECT revenge_trading_sensitivity FROM behavioral_settings WHERE user_id = $1',
      [userId]
    );
    return RevengeRule.normalizeSensitivity(result.rows[0]?.revenge_trading_sensitivity);
  }

  static async getIndustryMap(positions) {
    const symbols = [...new Set((positions || [])
      .map(position => position.underlying_symbol || position.symbol)
      .filter(Boolean)
      .map(symbol => String(symbol).toUpperCase()))];

    if (symbols.length === 0) return new Map();

    const result = await db.query(
      'SELECT symbol, finnhub_industry FROM symbol_categories WHERE symbol = ANY($1::text[])',
      [symbols]
    );

    const industries = new Map();
    for (const row of result.rows || []) {
      if (row.symbol) industries.set(String(row.symbol).toUpperCase(), row.finnhub_industry || null);
    }
    return industries;
  }

  static async loadInputs(userId, { sensitivity } = {}) {
    const resolvedSensitivity = sensitivity
      ? RevengeRule.normalizeSensitivity(sensitivity)
      : await this.getSensitivity(userId);
    const positions = await BehavioralAnalysisPositionService.getCompletedPositions(userId, {});
    const industryMap = await this.getIndustryMap(positions);
    return { sensitivity: resolvedSensitivity, positions, industryMap };
  }

  static build(inputs) {
    const { sensitivity, positions, industryMap } = inputs;
    const accountSize = RevengeRule.estimateAccountSize(positions);
    const events = RevengeRule.detectRevengeEvents(positions, { sensitivity, industryMap, accountSize });
    return {
      sensitivity,
      description: RevengeRule.describeRevengeRule(sensitivity),
      accountSize,
      positionCount: positions.length,
      events,
      revengePositions: RevengeRule.revengePositions(events)
    };
  }

  // Full-history detection for the user, cached until their trades change.
  static async detectForUser(userId, { sensitivity } = {}) {
    const resolvedSensitivity = sensitivity
      ? RevengeRule.normalizeSensitivity(sensitivity)
      : await this.getSensitivity(userId);
    const key = cacheKey(userId, resolvedSensitivity);
    const cached = cache.get(key);
    if (cached) return cached;

    const inputs = await this.loadInputs(userId, { sensitivity: resolvedSensitivity });
    const detection = this.build(inputs);
    cache.set(key, detection, CACHE_TTL_MS);
    return detection;
  }

  static remember(userId, detection) {
    cache.set(cacheKey(userId, detection.sensitivity), detection, CACHE_TTL_MS);
  }

  /**
   * Revenge trades whose position includes at least one of `tradeIds`.
   * Pass null to count every revenge trade.
   *
   * @returns {{count:number, tradeIds:Set<string>, positions:Array, sensitivity:string, description:Object}}
   */
  static scope(detection, tradeIds = null) {
    const allowed = tradeIds ? new Set([...tradeIds].map(String)) : null;
    const positions = [];
    const scopedTradeIds = new Set();

    for (const revenge of detection.revengePositions.values()) {
      const ids = RevengeRule.positionTradeIds(revenge.position || revenge);
      if (allowed && !ids.some(id => allowed.has(id))) continue;
      positions.push(revenge);
      for (const id of ids) {
        if (!allowed || allowed.has(id)) scopedTradeIds.add(id);
      }
    }

    return {
      count: positions.length,
      tradeIds: scopedTradeIds,
      positions,
      sensitivity: detection.sensitivity,
      description: detection.description
    };
  }

  static async revengeTradesFor(userId, tradeIds = null, options = {}) {
    const detection = await this.detectForUser(userId, options);
    return this.scope(detection, tradeIds);
  }
}

module.exports = RevengeDetectionService;
