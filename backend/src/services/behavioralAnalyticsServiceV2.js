const db = require('../config/database');
const TierService = require('./tierService');
const BehavioralAnalysisPositionService = require('./behavioralAnalysisPositionService');
const symbolCategories = require('../utils/symbolCategories');
const AnalyticsCache = require('./analyticsCache');
const RevengeRule = require('./revengeRule');
const RevengeDetectionService = require('./revengeDetectionService');

const { REVENGE_CALCULATION_VERSION } = RevengeRule;

// Enhanced version with proper revenge trade aggregation
class BehavioralAnalyticsServiceV2 {
  static addTradeFilter(sqlParts, params, dateFilter = {}) {
    if (dateFilter.startDate) {
      params.push(dateFilter.startDate);
      sqlParts.push(`AND exit_time >= $${params.length}`);
    }
    if (dateFilter.endDate) {
      params.push(dateFilter.endDate);
      sqlParts.push(`AND exit_time <= $${params.length}`);
    }
    if (dateFilter.accounts && dateFilter.accounts.length > 0) {
      if (dateFilter.accounts.includes('__unsorted__')) {
        sqlParts.push(`AND (account_identifier IS NULL OR account_identifier = '')`);
      } else {
        params.push(dateFilter.accounts);
        sqlParts.push(`AND account_identifier = ANY($${params.length}::text[])`);
      }
    }
  }

  // Sizing and risk helpers live in revengeRule.js; kept here for callers.
  static calculateMonetaryPositionSize(trade) {
    return RevengeRule.positionSize(trade);
  }

  static riskBasisForPosition(position) {
    return RevengeRule.riskBasisForPosition(position);
  }

  static canUseRiskForCrossSymbolEscalation(triggerRiskBasis, candidateRiskBasis) {
    return RevengeRule.canUseRiskForCrossSymbolEscalation(triggerRiskBasis, candidateRiskBasis);
  }

  // Analyze historical trades and properly aggregate revenge trading events.
  // Detection always runs over the user's full history with the shared rule
  // (revengeRule.js), so a filtered re-run stores exactly the events a full
  // run would, just limited to the filter.
  // options.keepAlerts: background runs (revenge_analysis job) must not wipe
  // the user's real-time behavioral alerts the way a manual re-run does.
  static async analyzeHistoricalTradesV2(userId, dateFilter = {}, options = {}) {
    const hasAccess = await TierService.hasFeatureAccess(userId, 'behavioral_analytics');
    if (!hasAccess) {
      throw new Error('Historical analysis requires Pro tier');
    }

    const analysisStartedAt = new Date();

    // Clear existing data
    await this.clearHistoricalData(userId, dateFilter, { keepAlerts: options.keepAlerts === true });

    // All completed positions, ordered by entry time. In whole-trade mode,
    // option strategy legs are already collapsed here.
    const positions = await BehavioralAnalysisPositionService.getCompletedPositions(userId, {});
    const userSettings = await this.getUserSettings(userId);
    const sensitivity = RevengeRule.normalizeSensitivity(userSettings?.revenge_trading_sensitivity);
    const industryMap = await this.getIndustryMap(positions);
    symbolCategories.categorizeNewSymbols(userId).catch(error => {
      console.warn(`[BEHAVIORAL] Symbol category backfill failed: ${error.message}`);
    });

    const detection = RevengeDetectionService.build({ sensitivity, positions, industryMap });
    const inScope = position => this.positionInFilter(position, dateFilter);
    const scopedPositions = positions.filter(inScope);
    const events = detection.events.filter(event => this.eventInFilter(event, dateFilter));
    await this.clearEventsForTriggers(userId, events);

    let revengeEventsCreated = 0;
    for (const event of events) {
      await this.persistRevengeEvent(userId, event, sensitivity);
      revengeEventsCreated++;
    }

    RevengeDetectionService.remember(userId, detection);

    // A run over the full history (no date/account filter) is what the
    // no-revenge achievements trust as coverage
    const isFullHistory = !dateFilter.startDate && !dateFilter.endDate
      && !(dateFilter.accounts && dateFilter.accounts.length > 0);
    if (isFullHistory) {
      await db.query(`
        INSERT INTO user_gamification_stats (user_id, revenge_analysis_at)
        VALUES ($1, $2)
        ON CONFLICT (user_id)
        DO UPDATE SET revenge_analysis_at = EXCLUDED.revenge_analysis_at
      `, [userId, analysisStartedAt]);
    }

    return {
      tradesAnalyzed: scopedPositions.length,
      patternsDetected: revengeEventsCreated,
      revengeEventsCreated,
      revengeTrades: RevengeRule.revengePositions(events).size,
      calculationVersion: REVENGE_CALCULATION_VERSION,
      analysisRunAt: new Date().toISOString(),
      message: `Created ${revengeEventsCreated} revenge trading events`
    };
  }

  static accountMatches(position, accounts) {
    if (!accounts || accounts.length === 0) return true;
    const account = position?.account_identifier;
    if (accounts.includes('__unsorted__')) return account === null || account === undefined || account === '';
    return accounts.includes(account);
  }

  static positionInFilter(position, dateFilter = {}) {
    const exitMs = new Date(position.exit_time).getTime();
    if (dateFilter.startDate && !(exitMs >= new Date(dateFilter.startDate).getTime())) return false;
    if (dateFilter.endDate && !(exitMs <= new Date(dateFilter.endDate).getTime())) return false;
    return this.accountMatches(position, dateFilter.accounts);
  }

  // Mirrors clearHistoricalData: dates bound the trigger time, accounts match
  // when any position in the event belongs to one of them.
  static eventInFilter(event, dateFilter = {}) {
    const triggerMs = event.triggerExitTime.getTime();
    if (dateFilter.startDate && !(triggerMs >= new Date(dateFilter.startDate).getTime())) return false;
    if (dateFilter.endDate && !(triggerMs <= new Date(dateFilter.endDate).getTime())) return false;
    if (!dateFilter.accounts || dateFilter.accounts.length === 0) return true;
    return [event.trigger, ...event.revengeTrades.map(trade => trade.position)]
      .some(position => this.accountMatches(position, dateFilter.accounts));
  }

  static async persistRevengeEvent(userId, event, sensitivity) {
    const trigger = event.trigger;
    const revengeTrades = event.revengeTrades;
    const riskBasis = {
      calculation_version: REVENGE_CALCULATION_VERSION,
      comparison_basis: 'position_risk',
      trigger: event.triggerRiskBasis,
      revenge: revengeTrades.map(trade => ({
        id: trade.id,
        symbol: trade.symbol,
        pnl: trade.pnl,
        size_change_percent: trade.size_change_percent,
        position_risk: trade.position_risk,
        cross_symbol_qualifier: trade.cross_symbol_qualifier,
        risk_escalation_eligible: trade.risk_escalation_eligible,
        risk_escalation_detected: trade.risk_escalation_detected
      }))
    };

    await db.query(`
      INSERT INTO revenge_trading_events (
        user_id, trigger_trade_id, trigger_loss_amount, total_revenge_trades,
        time_window_minutes, position_size_increase_percent,
        total_additional_loss, pattern_broken, cooling_period_used,
        trigger_timestamp, created_at, revenge_trades,
        calculation_version, analysis_run_at, risk_basis
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
    `, [
      userId,
      trigger.id,
      event.triggerLoss,
      revengeTrades.length,
      event.timeWindowMinutes,
      Math.min(Number(event.maxPositionIncrease.toFixed(2)), 999), // Cap at 999 to fit DECIMAL(5,2)
      -event.totalRevengePnl, // Negative P&L means profit in the total_additional_loss field
      false, // Pattern was not broken (it happened)
      false, // No cooling period was used (historical)
      event.triggerExitTime,
      event.earliestRevengeTime, // Use first revenge trade time as event time
      revengeTrades.map(trade => trade.id),
      REVENGE_CALCULATION_VERSION,
      new Date(),
      JSON.stringify(riskBasis)
    ]);

    // One behavioral pattern per revenge trade for the pattern summaries
    for (const revengeTrade of revengeTrades) {
      const isSameSymbol = revengeTrade.symbol === trigger.symbol;
      const patternType = isSameSymbol ? 'same_symbol_revenge' : 'emotional_reactive_trading';

      await db.query(`
        INSERT INTO behavioral_patterns (
          user_id, pattern_type, severity, confidence_score,
          detected_at, context_data, trigger_trade_id
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [
        userId,
        patternType,
        'medium',
        0.75,
        event.earliestRevengeTime,
        JSON.stringify({
          triggerTradeId: trigger.id,
          triggerPositionKey: trigger.position_key,
          triggerTradeIds: trigger.trade_ids,
          triggerSymbol: trigger.symbol,
          triggerLoss: event.triggerLoss,
          revengeSymbol: revengeTrade.symbol,
          revengePnL: revengeTrade.pnl,
          revengePositionKey: revengeTrade.position_key,
          revengeTradeIds: revengeTrade.trade_ids,
          revengeLegCount: revengeTrade.leg_count,
          revengeDetectedStrategy: revengeTrade.group_detected_strategy,
          triggerRiskBasis: event.triggerRiskBasis,
          revengeRiskBasis: revengeTrade.position_risk,
          crossSymbolQualifier: revengeTrade.cross_symbol_qualifier,
          riskEscalationEligible: revengeTrade.risk_escalation_eligible,
          riskEscalationDetected: revengeTrade.risk_escalation_detected,
          triggerIndustry: revengeTrade.trigger_industry,
          revengeIndustry: revengeTrade.revenge_industry,
          windowMinutes: revengeTrade.window_minutes,
          sensitivity,
          totalRevengePnL: event.totalRevengePnl,
          analysisMode: 'hybrid_analysis',
          calculationVersion: REVENGE_CALCULATION_VERSION,
          positionSizeIncrease: event.maxPositionIncrease,
          positionGrouping: {
            triggerGrouped: trigger.position_grouped === true,
            revengeGrouped: revengeTrade.position_grouped === true,
            triggerLegCount: trigger.leg_count,
            revengeLegCount: revengeTrade.leg_count,
            triggerDetectedStrategy: trigger.group_detected_strategy,
            revengeDetectedStrategy: revengeTrade.group_detected_strategy
          }
        }),
        trigger.id
      ]);
    }
  }

  // Check if a loss is significant enough to be a trigger
  static async isSignificantLoss(userId, trade, allTrades, configuredSensitivity = null) {
    const sensitivity = configuredSensitivity || (await this.getUserSettings(userId))?.revenge_trading_sensitivity || 'medium';
    return RevengeRule.isSignificantLoss(
      trade,
      RevengeRule.estimateAccountSize(allTrades),
      RevengeRule.getRevengeRule(sensitivity)
    );
  }

  // Get user settings
  static async getUserSettings(userId) {
    const query = `SELECT * FROM behavioral_settings WHERE user_id = $1`;
    const result = await db.query(query, [userId]);
    return result.rows[0];
  }

  // Loss thresholds for a sensitivity level (see revengeRule.js)
  static getLossThresholds(sensitivity = 'medium') {
    const rule = RevengeRule.getRevengeRule(sensitivity);
    return { triggerLossPercent: rule.triggerLossPercent, minLossDollars: rule.minLossDollars };
  }

  static getRevengeWindows(sensitivity = 'medium') {
    const rule = RevengeRule.getRevengeRule(sensitivity);
    return { same: rule.sameSymbolMinutes, cross: rule.sameIndustryMinutes };
  }

  static async getIndustryMap(positions) {
    return RevengeDetectionService.getIndustryMap(positions);
  }

  static estimateAccountSizeFromTrades(trades) {
    return RevengeRule.estimateAccountSize(trades);
  }

  static async shouldCreateRevengeEvent(userId, revengeTrades, triggerTrade, allTrades) {
    const sized = revengeTrades.map(trade => {
      const fullTrade = allTrades.find(candidate => candidate.id === trade.id);
      return { ...trade, position: fullTrade || {} };
    });
    return RevengeRule.followUpLooksReactive(triggerTrade, sized);
  }

  // Clear existing historical data
  // Detection runs over the full history, so a filtered run can persist an
  // event whose trigger sits outside the filter (another account, or a
  // re-entry past the end date). The filtered clear misses that event's rows;
  // clearing by trigger keeps a re-run from duplicating them.
  static async clearEventsForTriggers(userId, events) {
    const triggerIds = [...new Set(events.map(event => event.trigger.id).filter(Boolean))];
    if (triggerIds.length === 0) return;
    await db.query(
      'DELETE FROM revenge_trading_events WHERE user_id = $1 AND trigger_trade_id = ANY($2::uuid[])',
      [userId, triggerIds]
    );
    await db.query(
      `DELETE FROM behavioral_patterns
       WHERE user_id = $1
         AND pattern_type IN ('same_symbol_revenge', 'emotional_reactive_trading', 'revenge_trading')
         AND trigger_trade_id = ANY($2::uuid[])`,
      [userId, triggerIds]
    );
  }

  static async clearHistoricalData(userId, dateFilter = {}, { keepAlerts = false } = {}) {
    const eventParams = [userId];
    const patternParams = [userId];
    const alertParams = [userId];
    const eventConditions = [];
    const patternConditions = [];
    const alertConditions = [];

    if (dateFilter.startDate) {
      eventParams.push(dateFilter.startDate);
      patternParams.push(dateFilter.startDate);
      alertParams.push(dateFilter.startDate);
      eventConditions.push(`AND trigger_timestamp >= $${eventParams.length}`);
      patternConditions.push(`AND detected_at >= $${patternParams.length}`);
      alertConditions.push(`AND created_at >= $${alertParams.length}`);
    }

    if (dateFilter.endDate) {
      eventParams.push(dateFilter.endDate);
      patternParams.push(dateFilter.endDate);
      alertParams.push(dateFilter.endDate);
      eventConditions.push(`AND trigger_timestamp <= $${eventParams.length}`);
      patternConditions.push(`AND detected_at <= $${patternParams.length}`);
      alertConditions.push(`AND created_at <= $${alertParams.length}`);
    }

    if (dateFilter.accounts && dateFilter.accounts.length > 0) {
      if (dateFilter.accounts.includes('__unsorted__')) {
        eventConditions.push(`
          AND EXISTS (
            SELECT 1
            FROM trades account_trade
            WHERE (account_trade.id = revenge_trading_events.trigger_trade_id
               OR account_trade.id = ANY(revenge_trading_events.revenge_trades))
              AND (account_trade.account_identifier IS NULL OR account_trade.account_identifier = '')
          )
        `);
        patternConditions.push(`
          AND EXISTS (
            SELECT 1
            FROM trades account_trade
            WHERE account_trade.id = behavioral_patterns.trigger_trade_id
              AND (account_trade.account_identifier IS NULL OR account_trade.account_identifier = '')
          )
        `);
      } else {
        eventParams.push(dateFilter.accounts);
        patternParams.push(dateFilter.accounts);
        eventConditions.push(`
          AND EXISTS (
            SELECT 1
            FROM trades account_trade
            WHERE (account_trade.id = revenge_trading_events.trigger_trade_id
               OR account_trade.id = ANY(revenge_trading_events.revenge_trades))
              AND account_trade.account_identifier = ANY($${eventParams.length}::text[])
          )
        `);
        patternConditions.push(`
          AND EXISTS (
            SELECT 1
            FROM trades account_trade
            WHERE account_trade.id = behavioral_patterns.trigger_trade_id
              AND account_trade.account_identifier = ANY($${patternParams.length}::text[])
          )
        `);
      }
    }

    await db.query(`DELETE FROM revenge_trading_events WHERE user_id = $1 ${eventConditions.join(' ')}`, eventParams);
    await db.query(
      `DELETE FROM behavioral_patterns
       WHERE user_id = $1
         AND pattern_type IN ('same_symbol_revenge', 'emotional_reactive_trading', 'revenge_trading')
         ${patternConditions.join(' ')}`,
      patternParams
    );
    if (!keepAlerts) {
      await db.query(`DELETE FROM behavioral_alerts WHERE user_id = $1 ${alertConditions.join(' ')}`, alertParams);
    }
    await AnalyticsCache.delete(userId);
  }
}

BehavioralAnalyticsServiceV2.CALCULATION_VERSION = REVENGE_CALCULATION_VERSION;

module.exports = BehavioralAnalyticsServiceV2;
