const tradeMultiplierSql = require('../utils/tradeMultiplierSql');
const { resolveMultiplier } = require('../utils/excursionMetrics');
const db = require('../config/database');
const { fxUsd } = require('../utils/tradeFx');
const TierService = require('./tierService');
const aiService = require('../utils/aiService');
const adminSettingsService = require('./adminSettings');
const AnalyticsCache = require('./analyticsCache');
const BehavioralAnalysisPositionService = require('./behavioralAnalysisPositionService');
const { comparableSizes } = require('./revengeRule');
const { EVIDENCE_RULES } = require('../utils/aiEvidenceRules');
const { checkedText } = require('../utils/aiTextChecks');

// Stored AI recommendations from an older prompt are regenerated, since the
// older prompt asked for psychology tips and invented thresholds.
const RECOMMENDATION_PROMPT_VERSION = 2;
const FALLBACK_RECOMMENDATIONS = [
  'Compare your position size after winning runs with your normal size.',
  'Review the trade that followed this run against your plan.',
  'Stop After a Big Win in the What-If Simulator shows what ending the day after a large win would have changed.'
];

const OVERCONFIDENCE_CALCULATION_VERSION = '2026-12-comparable-size-v4';

class OverconfidenceAnalyticsService {
  static addTradeAccountFilter(sqlParts, params, accounts, tableAlias = '') {
    if (!accounts || accounts.length === 0) return;

    const column = tableAlias ? `${tableAlias}.account_identifier` : 'account_identifier';
    if (accounts.includes('__unsorted__')) {
      sqlParts.push(`AND (${column} IS NULL OR ${column} = '')`);
      return;
    }

    params.push(accounts);
    sqlParts.push(`AND ${column} = ANY($${params.length}::text[])`);
  }

  static addEventDateFilter(sqlParts, params, dateFilter = {}) {
    if (dateFilter.startDate) {
      params.push(dateFilter.startDate);
      sqlParts.push(`AND win_streak_end_date >= $${params.length}`);
    }
    if (dateFilter.endDate) {
      params.push(dateFilter.endDate);
      sqlParts.push(`AND win_streak_start_date <= $${params.length}`);
    }
  }

  static addEventAccountFilter(sqlParts, params, accounts) {
    if (!accounts || accounts.length === 0) return;

    if (accounts.includes('__unsorted__')) {
      sqlParts.push(`
        AND EXISTS (
          SELECT 1
          FROM trades account_trade
          WHERE account_trade.id = ANY(streak_trades)
            AND (account_trade.account_identifier IS NULL OR account_trade.account_identifier = '')
        )
      `);
      return;
    }

    params.push(accounts);
    sqlParts.push(`
      AND EXISTS (
        SELECT 1
        FROM trades account_trade
        WHERE account_trade.id = ANY(streak_trades)
          AND account_trade.account_identifier = ANY($${params.length}::text[])
      )
    `);
  }
  
  // Calculate monetary position size for any trade
  static calculateMonetaryPositionSize(trade) {
    const riskAmount = parseFloat(trade?.position_risk?.amount);
    if (Number.isFinite(riskAmount) && riskAmount > 0) {
      return riskAmount;
    }

    const explicitPositionSize = parseFloat(trade.position_size);
    if (Number.isFinite(explicitPositionSize) && explicitPositionSize > 0) {
      return explicitPositionSize;
    }

    const quantity = parseFloat(trade.quantity);
    const entryPrice = parseFloat(trade.entry_price);
    if (!Number.isFinite(quantity) || !Number.isFinite(entryPrice)) return 0;

    return Math.abs(quantity) * entryPrice * (resolveMultiplier(trade) ?? 0);
  }

  static riskBasisForPosition(position) {
    return position?.position_risk || {
      amount: this.calculateMonetaryPositionSize(position),
      basis: 'position_size',
      confidence: 'low',
      is_estimated: true,
      is_approximate: true
    };
  }

  static positionDetailForFrontend(position) {
    const positionRisk = this.riskBasisForPosition(position);
    return {
      id: position.id,
      trade_ids: position.trade_ids || [position.id],
      symbol: position.symbol,
      underlying_symbol: position.underlying_symbol || position.symbol,
      entry_time: position.entry_time,
      exit_time: position.exit_time,
      entry_price: position.entry_price,
      exit_price: position.exit_price,
      quantity: position.quantity,
      side: position.side,
      pnl: position.pnl,
      commission: position.commission,
      fees: position.fees,
      position_size: this.calculateMonetaryPositionSize(position),
      raw_position_size: position.position_size,
      position_risk: positionRisk,
      position_risk_basis: positionRisk.basis || 'position_size',
      position_grouped: position.position_grouped === true,
      leg_count: position.leg_count || 1,
      group_detected_strategy: position.group_detected_strategy || null
    };
  }

  // Calculate position size volatility (standard deviation)
  static calculatePositionVolatility(positionSizes) {
    if (positionSizes.length < 2) return 0;
    
    const mean = positionSizes.reduce((sum, size) => sum + size, 0) / positionSizes.length;
    const variance = positionSizes.reduce((sum, size) => sum + Math.pow(size - mean, 2), 0) / positionSizes.length;
    return Math.sqrt(variance);
  }

  // Analyze historical trades for overconfidence patterns
  static async analyzeHistoricalTrades(userId, dateFilter = {}) {
    const hasAccess = await TierService.hasFeatureAccess(userId, 'overconfidence_analytics');
    if (!hasAccess) {
      throw new Error('Overconfidence analytics requires Pro tier');
    }

    console.log(`[OVERCONFIDENCE] Analyzing trades with date filter:`, dateFilter);

    // Clear existing data (only for the filtered date range if provided)
    await this.clearHistoricalData(userId, dateFilter);

    const junkSymbols = new Set(['TEST', 'DEMO', 'EXAMPLE', 'XXX', 'UNKNOWN']);
    const trades = (await BehavioralAnalysisPositionService.getCompletedPositions(userId, dateFilter))
      .filter(trade => !junkSymbols.has(String(trade.symbol || '').toUpperCase()));

    if (trades.length < 10) {
      return {
        error: 'Insufficient trades for analysis',
        message: `You currently have ${trades.length} completed trades. To detect overconfidence patterns, you need at least 10 completed trades. Keep trading and check back once you've reached this milestone!`,
        tradesAnalyzed: trades.length,
        currentTrades: trades.length,
        requiredTrades: 10,
        tradesNeeded: 10 - trades.length,
        overconfidenceEventsCreated: 0
      };
    }

    let overconfidenceEventsCreated = 0;
    let currentStreak = [];
    let currentStreakType = null; // 'win' or 'loss'
    let baselineTrades = [];

    // Get user settings (adjusted for day trading context)
    const userSettings = await this.getUserSettings(userId);
    const minStreakLength = userSettings?.min_streak_length || 4; // Slightly higher for day trading
    const positionIncreaseThreshold = userSettings?.position_increase_threshold || 40.0; // Higher threshold for day trading

    // Calculate baseline position size from first 5 trades
    if (trades.length >= 5) {
      baselineTrades = trades.slice(0, 5);
    }

    // Analyze each trade for streaks
    for (let i = 0; i < trades.length; i++) {
      const trade = trades[i];
      const tradePnL = parseFloat(trade.pnl || 0);
      const isWin = tradePnL > 0;
      const isLoss = tradePnL < 0;
      
      // Skip breakeven trades
      if (tradePnL === 0) continue;

      const tradeType = isWin ? 'win' : 'loss';

      // Check if this continues the current streak
      if (currentStreakType === tradeType) {
        // Continue current streak
        currentStreak.push(trade);
      } else {
        // Streak broken - analyze previous streak if it was a win streak
        if (currentStreakType === 'win' && currentStreak.length >= minStreakLength) {
          const overconfidenceEvent = await this.analyzeWinStreak(
            userId, 
            currentStreak, 
            baselineTrades,
            positionIncreaseThreshold
          );
          
          if (overconfidenceEvent) {
            console.log(`Overconfidence detected for user ${userId}:`, {
              streakLength: overconfidenceEvent.winStreakLength,
              positionIncreasePercent: overconfidenceEvent.positionSizeIncreasePercent,
              severity: overconfidenceEvent.severity,
              confidence: overconfidenceEvent.confidenceScore,
              totalProfit: overconfidenceEvent.totalStreakProfit,
              context: 'day_trading_adjusted'
            });
            
            // Look for outcome trade (first trade after streak)
            const outcomeTradeId = trade.id;
            const outcomeAmount = tradePnL;
            const outcomeType = isWin ? 'profit' : (isLoss ? 'loss' : 'breakeven');
            
            await this.createOverconfidenceEvent(
              userId,
              overconfidenceEvent,
              outcomeTradeId,
              outcomeAmount,
              outcomeType
            );
            
            overconfidenceEventsCreated++;
          }
        }
        
        // Start new streak
        currentStreak = [trade];
        currentStreakType = tradeType;
      }
    }

    // Analyze final streak if it's a win streak
    if (currentStreakType === 'win' && currentStreak.length >= minStreakLength) {
      const overconfidenceEvent = await this.analyzeWinStreak(
        userId, 
        currentStreak, 
        baselineTrades,
        positionIncreaseThreshold
      );
      
      if (overconfidenceEvent) {
        console.log(`Ongoing overconfidence detected for user ${userId}:`, {
          streakLength: overconfidenceEvent.winStreakLength,
          positionIncreasePercent: overconfidenceEvent.positionSizeIncreasePercent,
          severity: overconfidenceEvent.severity,
          confidence: overconfidenceEvent.confidenceScore,
          totalProfit: overconfidenceEvent.totalStreakProfit,
          context: 'day_trading_adjusted_ongoing'
        });
        
        await this.createOverconfidenceEvent(
          userId,
          overconfidenceEvent,
          null, // No outcome trade yet
          null,
          'ongoing'
        );
        
        overconfidenceEventsCreated++;
      }
    }

    // Clear analytics cache so next fetch will regenerate AI recommendations
    console.log(`[OVERCONFIDENCE] Clearing analytics cache for user ${userId} after historical analysis`);
    const AnalyticsCache = require('./analyticsCache');
    await AnalyticsCache.delete(userId);

    return {
      tradesAnalyzed: trades.length,
      overconfidenceEventsCreated,
      message: `Created ${overconfidenceEventsCreated} overconfidence events`
    };
  }

  // Analyze a win streak for overconfidence patterns. `baseline` is the list of
  // earlier positions that set the normal size, or that size as a number.
  static async analyzeWinStreak(userId, winStreak, baseline, positionIncreaseThreshold) {
    if (winStreak.length < 3) return null;

    const winStreakLength = winStreak.length;
    const winStreakStartDate = new Date(winStreak[0].entry_time);
    const winStreakEndDate = new Date(winStreak[winStreak.length - 1].exit_time);
    
    // Calculate position sizes during the streak
    // Baseline and streak share one basis (risk for all, or notional for all), so
    // a stop on some positions does not look like a change in size.
    const baselineTrades = Array.isArray(baseline) ? baseline : [];
    const sizes = comparableSizes([...baselineTrades, ...winStreak]);
    const baselineSizes = sizes.slice(0, baselineTrades.length);
    const positionSizes = sizes.slice(baselineTrades.length);
    const baselinePositionSize = baselineSizes.length > 0
      ? baselineSizes.reduce((sum, size) => sum + size, 0) / baselineSizes.length
      : baseline;
    const peakPositionSize = positionSizes.reduce((peak, size) => Math.max(peak, size), 0);
    const peakIndex = positionSizes.indexOf(peakPositionSize);
    const totalStreakProfit = winStreak.reduce((sum, trade) => sum + parseFloat(trade.pnl || 0), 0);
    
    // If no baseline, use average of first 3 trades in streak
    const effectiveBaseline = baselinePositionSize > 0 ? Number(baselinePositionSize) :
      (positionSizes.slice(0, 3).reduce((a, b) => a + b, 0) / 3);
    
    if (!(effectiveBaseline > 0) || !(peakPositionSize > 0)) return null;
    let positionIncreasePercent = ((peakPositionSize - effectiveBaseline) / effectiveBaseline) * 100;
    
    // Cap the percentage to prevent database overflow (max 9999.99%)
    if (positionIncreasePercent > 9999.99) {
      console.warn(`Position increase percent capped from ${positionIncreasePercent}% to 9999.99%`);
      positionIncreasePercent = 9999.99;
    }

    // Only flag as overconfidence if position size increased significantly
    if (positionIncreasePercent < positionIncreaseThreshold) {
      return null;
    }

    // Calculate severity based on position increase and risk metrics (not timing)
    let severity = 'low';
    let confidence = 0.6; // Base confidence

    // For day trading, focus on position size risk relative to account
    const avgPositionSize = positionSizes.reduce((a, b) => a + b, 0) / positionSizes.length;
    const positionVolatility = this.calculatePositionVolatility(positionSizes);
    const profitMargin = totalStreakProfit / (avgPositionSize * winStreakLength); // Profit per dollar risked
    
    // Risk calculation for day trading context
    if (positionIncreasePercent > 150 || (positionIncreasePercent > 75 && profitMargin < 0.02)) {
      severity = 'high';
      confidence = 0.9;
    } else if (positionIncreasePercent > 75 || (positionIncreasePercent > 40 && profitMargin < 0.05)) {
      severity = 'medium';
      confidence = 0.8;
    }

    // Increase confidence based on position size consistency (overconfidence pattern)
    if (positionVolatility > avgPositionSize * 0.3) {
      confidence += 0.1; // High volatility in position sizes suggests emotional scaling
    }
    
    // Increase confidence for larger position increases
    confidence += Math.min(positionIncreasePercent * 0.002, 0.2);
    confidence = Math.min(confidence, 1.0);

    return {
      winStreakLength,
      winStreakStartDate,
      winStreakEndDate,
      baselinePositionSize: effectiveBaseline,
      peakPositionSize,
      positionSizeIncreasePercent: positionIncreasePercent,
      totalStreakProfit,
      streakTrades: winStreak.flatMap(t => t.trade_ids || [t.id]),
      riskBasis: {
        calculation_version: OVERCONFIDENCE_CALCULATION_VERSION,
        comparison_basis: 'position_risk',
        baseline_amount: effectiveBaseline,
        peak_position_id: winStreak[peakIndex]?.id || null,
        peak: this.riskBasisForPosition(winStreak[peakIndex]),
        streak: winStreak.map(trade => ({
          id: trade.id,
          trade_ids: trade.trade_ids || [trade.id],
          symbol: trade.symbol,
          entry_time: trade.entry_time,
          exit_time: trade.exit_time,
          pnl: parseFloat(trade.pnl || 0),
          position_size: this.calculateMonetaryPositionSize(trade),
          raw_position_size: trade.position_size,
          position_grouped: trade.position_grouped === true,
          leg_count: trade.leg_count || 1,
          group_detected_strategy: trade.group_detected_strategy || null,
          position_risk: this.riskBasisForPosition(trade)
        }))
      },
      severity,
      confidenceScore: confidence
    };
  }

  // Analyze outcome trade to determine if it was truly overconfidence
  static async analyzeOutcomeTrade(userId, outcomeTradeId) {
    if (!outcomeTradeId) return null;

    try {
      // Get outcome trade details
      const tradeQuery = `
        SELECT id, symbol, entry_time, exit_time, entry_price, exit_price,
               quantity, side, pnl, stop_loss, commission, fees,
               instrument_type, point_value, contract_size, underlying_asset
        FROM trades
        WHERE id = $1 AND user_id = $2
      `;
      const tradeResult = await db.query(tradeQuery, [outcomeTradeId, userId]);
      if (tradeResult.rows.length === 0) return null;

      const trade = tradeResult.rows[0];
      const holdTimeMinutes = (new Date(trade.exit_time) - new Date(trade.entry_time)) / (1000 * 60);

      // Get user's default stop loss setting
      const User = require('../models/User');
      const userSettings = await User.getSettings(userId);
      const defaultStopLossPercent = parseFloat(userSettings?.default_stop_loss_percent || 0);

      // Import loss aversion service for price analysis
      const LossAversionService = require('./lossAversionAnalyticsService');

      // 1. Analyze entry timing - was entry near peak/trough?
      const entryAnalysis = await LossAversionService.analyzeBetterEntryPrice(
        trade.symbol,
        parseFloat(trade.entry_price),
        new Date(trade.entry_time),
        trade.side,
        parseFloat(trade.exit_price),
        holdTimeMinutes,
        trade
      ).catch(err => {
        console.warn(`[OVERCONFIDENCE] Entry analysis failed for ${trade.symbol}: ${err.message}`);
        return null;
      });

      // 2. Analyze exit timing and stop loss adherence
      const stopLossAnalysis = await this.analyzeStopLossAdherence(
        trade,
        defaultStopLossPercent
      ).catch(err => {
        console.warn(`[OVERCONFIDENCE] Stop loss analysis failed for ${trade.symbol}: ${err.message}`);
        return null;
      });

      // 3. Analyze price movement after exit
      const exitAnalysis = await LossAversionService.analyzePriceMovementAfterExit(
        trade.symbol,
        parseFloat(trade.exit_price),
        new Date(trade.exit_time),
        trade.side,
        userId,
        new Date(trade.entry_time),
        holdTimeMinutes
      ).catch(err => {
        console.warn(`[OVERCONFIDENCE] Exit analysis failed for ${trade.symbol}: ${err.message}`);
        return null;
      });

      // 4. Determine if trade was truly due to overconfidence
      const verdict = this.determineOverconfidenceVerdict(
        trade,
        entryAnalysis,
        stopLossAnalysis,
        exitAnalysis,
        defaultStopLossPercent
      );

      return {
        entryAnalysis,
        stopLossAnalysis,
        exitAnalysis,
        verdict,
        tradeDetails: {
          symbol: trade.symbol,
          entryPrice: parseFloat(trade.entry_price),
          exitPrice: parseFloat(trade.exit_price),
          side: trade.side,
          pnl: parseFloat(trade.pnl),
          holdTimeMinutes: Math.round(holdTimeMinutes),
          actualStopLoss: trade.stop_loss ? parseFloat(trade.stop_loss) : null
        }
      };
    } catch (error) {
      console.error(`[OVERCONFIDENCE] Error analyzing outcome trade:`, error);
      return null;
    }
  }

  // Analyze if trader adhered to stop loss
  static async analyzeStopLossAdherence(trade, defaultStopLossPercent) {
    const entryPrice = parseFloat(trade.entry_price);
    const exitPrice = parseFloat(trade.exit_price);
    const side = trade.side;
    const actualStopLoss = trade.stop_loss != null ? parseFloat(trade.stop_loss) : null;

    // Calculate where stop loss should have been
    let recommendedStopLoss = null;
    if (defaultStopLossPercent > 0) {
      if (side === 'long' || side === 'buy') {
        recommendedStopLoss = entryPrice * (1 - defaultStopLossPercent / 100);
      } else if (side === 'short' || side === 'sell') {
        recommendedStopLoss = entryPrice * (1 + defaultStopLossPercent / 100);
      }
    }

    // Check if trade hit the recommended stop loss
    let shouldHaveExited = false;
    let heldPastStopLoss = false;
    let additionalLoss = 0;

    if (recommendedStopLoss != null) {
      if (side === 'long' || side === 'buy') {
        // For longs, check if exit price went below stop loss
        shouldHaveExited = exitPrice < recommendedStopLoss;
        if (shouldHaveExited) {
          heldPastStopLoss = true;
          // Calculate additional loss from not respecting stop
          additionalLoss = (recommendedStopLoss - exitPrice) * parseFloat(trade.quantity);
        }
      } else if (side === 'short' || side === 'sell') {
        // For shorts, check if exit price went above stop loss
        shouldHaveExited = exitPrice > recommendedStopLoss;
        if (shouldHaveExited) {
          heldPastStopLoss = true;
          additionalLoss = (exitPrice - recommendedStopLoss) * parseFloat(trade.quantity);
        }
      }
    }

    return {
      hadStopLoss: actualStopLoss !== null,
      actualStopLoss,
      recommendedStopLoss,
      defaultStopLossPercent,
      heldPastStopLoss,
      shouldHaveExited,
      additionalLoss: heldPastStopLoss && resolveMultiplier(trade) == null
        ? null : Math.abs(additionalLoss) * (resolveMultiplier(trade) ?? 0),
      adherenceRating: heldPastStopLoss ? 'poor' : (actualStopLoss != null ? 'good' : 'none')
    };
  }

  // Determine final verdict on whether trade was overconfidence
  static determineOverconfidenceVerdict(trade, entryAnalysis, stopLossAnalysis, exitAnalysis, defaultStopLossPercent) {
    const tradePnL = parseFloat(trade.pnl);
    const isLoss = tradePnL < 0;

    let overconfidenceScore = 0;
    let reasons = [];
    let positiveFactors = [];

    // Entry timing analysis
    if (entryAnalysis && entryAnalysis.improvementPercent > 5) {
      overconfidenceScore += 2;
      reasons.push(`Poor entry timing: Could have entered ${entryAnalysis.improvementPercent.toFixed(1)}% better`);
    } else if (entryAnalysis && entryAnalysis.improvementPercent < 2) {
      positiveFactors.push('Entry timing was near optimal');
    }

    // Stop loss adherence
    if (stopLossAnalysis && stopLossAnalysis.heldPastStopLoss) {
      overconfidenceScore += 3;
      reasons.push(stopLossAnalysis.additionalLoss == null
        ? 'Held past recommended stop loss'
        : `Held past recommended stop loss: Additional loss of $${stopLossAnalysis.additionalLoss.toFixed(2)}`);
    } else if (stopLossAnalysis && stopLossAnalysis.hadStopLoss) {
      positiveFactors.push('Respected stop loss discipline');
    }

    // No stop loss when recommended
    if (stopLossAnalysis && !stopLossAnalysis.hadStopLoss && defaultStopLossPercent > 0) {
      overconfidenceScore += 1;
      reasons.push('No stop loss set despite having default stop loss configured');
    }

    // Exit timing (for losses)
    if (isLoss && exitAnalysis && exitAnalysis.wouldHaveRecovered) {
      positiveFactors.push('Exited at appropriate time before further decline');
    }

    // Determine verdict
    let verdict = 'unknown';
    let verdictLabel = 'Unknown';
    let recommendation = '';

    if (overconfidenceScore >= 3) {
      verdict = 'true_overconfidence';
      verdictLabel = 'True Overconfidence';
      recommendation = 'This loss was preventable. The combination of poor entry timing and not respecting stop loss indicates overconfidence from the winning streak.';
    } else if (overconfidenceScore === 0 && positiveFactors.length >= 2) {
      verdict = 'prudent_trade';
      verdictLabel = 'Prudent Trade';
      recommendation = 'This was a well-executed trade with good entry timing and stop loss discipline. The loss was due to market conditions, not overconfidence.';
    } else if (overconfidenceScore > 0 && overconfidenceScore < 3) {
      verdict = 'partial_overconfidence';
      verdictLabel = 'Partial Overconfidence';
      recommendation = 'Some aspects of this trade showed overconfidence. Review the specific issues to improve future trades.';
    } else {
      verdict = 'bad_luck';
      verdictLabel = 'Bad Luck';
      recommendation = 'The trade setup was reasonable, but market conditions were unfavorable.';
    }

    return {
      verdict,
      verdictLabel,
      overconfidenceScore,
      maxScore: 6,
      isOverconfidence: overconfidenceScore >= 2,
      reasons,
      positiveFactors,
      recommendation
    };
  }

  // Create overconfidence event record
  static async createOverconfidenceEvent(userId, eventData, outcomeTradeId = null, outcomeAmount = null, outcomeType = 'ongoing') {
    // Analyze outcome trade if provided
    let outcomeAnalysis = null;
    if (outcomeTradeId) {
      outcomeAnalysis = await this.analyzeOutcomeTrade(userId, outcomeTradeId);
    }

    const query = `
      INSERT INTO overconfidence_events (
        user_id, win_streak_length, win_streak_start_date, win_streak_end_date,
        baseline_position_size, peak_position_size, position_size_increase_percent,
        total_streak_profit, streak_trades, severity, confidence_score,
        outcome_after_streak, outcome_trade_id, outcome_amount, outcome_analysis,
        calculation_version, analysis_run_at, risk_basis
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
      RETURNING id
    `;

    const result = await db.query(query, [
      userId,
      eventData.winStreakLength,
      eventData.winStreakStartDate,
      eventData.winStreakEndDate,
      eventData.baselinePositionSize,
      eventData.peakPositionSize,
      eventData.positionSizeIncreasePercent,
      eventData.totalStreakProfit,
      eventData.streakTrades,
      eventData.severity,
      eventData.confidenceScore,
      outcomeType,
      outcomeTradeId,
      outcomeAmount,
      outcomeAnalysis ? JSON.stringify(outcomeAnalysis) : null,
      OVERCONFIDENCE_CALCULATION_VERSION,
      new Date(),
      JSON.stringify(eventData.riskBasis || {})
    ]);

    // Also create behavioral pattern entry
    await this.createBehavioralPattern(userId, eventData, result.rows[0].id);

    return result.rows[0].id;
  }

  // Create behavioral pattern entry for overconfidence
  static async createBehavioralPattern(userId, eventData, overconfidenceEventId) {
    const query = `
      INSERT INTO behavioral_patterns (
        user_id, pattern_type, severity, confidence_score, 
        detected_at, context_data
      )
      VALUES ($1, $2, $3, $4, $5, $6)
    `;

    await db.query(query, [
      userId,
      'overconfidence_bias',
      eventData.severity,
      eventData.confidenceScore,
      eventData.winStreakStartDate,
      JSON.stringify({
        overconfidenceEventId,
        winStreakLength: eventData.winStreakLength,
        positionSizeIncreasePercent: eventData.positionSizeIncreasePercent,
        totalStreakProfit: eventData.totalStreakProfit,
        peakPositionSize: eventData.peakPositionSize,
        baselinePositionSize: eventData.baselinePositionSize,
        riskBasis: eventData.riskBasis || {},
        calculationVersion: OVERCONFIDENCE_CALCULATION_VERSION
      })
    ]);
  }

  // Get overconfidence analysis for a user
  static async getOverconfidenceAnalysis(userId, dateFilter = '', paginationOptions = {}) {
    console.log(`[OVERCONFIDENCE SERVICE] getOverconfidenceAnalysis called for user ${userId}`, { dateFilter, paginationOptions });

    const hasAccess = await TierService.hasFeatureAccess(userId, 'overconfidence_analytics');
    if (!hasAccess) {
      throw new Error('Overconfidence analytics requires Pro tier');
    }

    const page = paginationOptions.page || 1;
    const limit = paginationOptions.limit || 20;
    const offset = (page - 1) * limit;

    // Check cache first
    const cacheKey = AnalyticsCache.generateKey('overconfidence_analysis', {
      ...dateFilter,
      page,
      limit
    });
    const cachedData = await AnalyticsCache.get(userId, cacheKey);

    if (cachedData) {
      console.log(`[OVERCONFIDENCE SERVICE] Returning cached data with ${cachedData.events?.length || 0} events`);
      return cachedData;
    }

    console.log(`[OVERCONFIDENCE SERVICE] Cache miss - querying database for fresh data`);
    console.log(`[OVERCONFIDENCE SERVICE] Will generate fresh AI recommendations for events...`);

    const baseParams = [userId];
    const eventConditions = [];
    this.addEventDateFilter(eventConditions, baseParams, dateFilter);
    this.addEventAccountFilter(eventConditions, baseParams, dateFilter.accounts);
    const dateCondition = eventConditions.length ? ` ${eventConditions.join(' ')}` : '';
    let paramCount = baseParams.length;

    // Get total count for pagination
    const countQuery = `
      SELECT COUNT(*) as total_count
      FROM overconfidence_events
      WHERE user_id = $1 ${dateCondition}
    `;
    console.log(`[OVERCONFIDENCE SERVICE] Running count query:`, countQuery, baseParams);
    const countResult = await db.query(countQuery, baseParams);
    const totalCount = parseInt(countResult.rows[0].total_count);
    console.log(`[OVERCONFIDENCE SERVICE] Total events found: ${totalCount}`);

    // Get overconfidence events with pagination
    const eventsQuery = `
      SELECT 
        oe.*,
        CASE 
          WHEN outcome_after_streak = 'loss' THEN 'warning'
          WHEN outcome_after_streak = 'profit' THEN 'success'
          WHEN outcome_after_streak = 'ongoing' THEN 'info'
          ELSE 'neutral'
        END as outcome_status
      FROM overconfidence_events oe
      WHERE user_id = $1 ${dateCondition}
      ORDER BY created_at DESC
      LIMIT $${++paramCount} OFFSET $${++paramCount}
    `;
    
    const eventsParams = [...baseParams, limit, offset];
    const eventsResult = await db.query(eventsQuery, eventsParams);

    // Transform events to camelCase for frontend with AI recommendations
    const transformedEvents = [];

    // Process AI recommendations in batches to respect rate limits
    const batchSize = 3; // Process max 3 events at a time
    const fallbackRecommendations = FALLBACK_RECOMMENDATIONS;

    console.log(`[OVERCONFIDENCE AI] Processing ${eventsResult.rows.length} events for AI recommendations`);

    for (let i = 0; i < eventsResult.rows.length; i += batchSize) {
      const batch = eventsResult.rows.slice(i, i + batchSize);
      
      // Process batch with delay between batches to respect rate limits
      if (i > 0) {
        await new Promise(resolve => setTimeout(resolve, 2000)); // 2 second delay between batches
      }

      for (const event of batch) {
        // Generate AI recommendations for each event
        console.log(`[OVERCONFIDENCE AI] Processing event ${event.id}`);
        const aiRecommendations = await this.generateAIRecommendations(event, userId).catch((error) => {
          console.warn(`[OVERCONFIDENCE AI] Failed to generate AI recommendations for event ${event.id}:`, error.message);
          console.warn(`[OVERCONFIDENCE AI] Error stack:`, error.stack);
          return null; // Return null to use fallback
        });

        // Log what type of recommendations we're using
        if (aiRecommendations && aiRecommendations.length > 0) {
          console.log(`[OVERCONFIDENCE AI] Using AI recommendations for event ${event.id} (${aiRecommendations.length} recommendations)`);
        } else {
          console.log(`[OVERCONFIDENCE AI] Using fallback recommendations for event ${event.id}`);
        }

        transformedEvents.push({
          id: event.id,
          winStreakLength: parseInt(event.win_streak_length),
          detectionDate: event.created_at,
          winStreakStartDate: event.win_streak_start_date,
          winStreakEndDate: event.win_streak_end_date,
          baselinePositionSize: parseFloat(event.baseline_position_size),
          peakPositionSize: parseFloat(event.peak_position_size),
          positionSizeIncrease: parseFloat(event.position_size_increase_percent),
          riskBasis: event.risk_basis ? (typeof event.risk_basis === 'string' ? JSON.parse(event.risk_basis) : event.risk_basis) : {},
          calculationVersion: event.calculation_version || null,
          analysisRunAt: event.analysis_run_at || null,
          streakPnl: parseFloat(event.total_streak_profit || 0),
          severity: event.severity,
          confidenceScore: parseFloat(event.confidence_score),
          outcomeAfterStreak: event.outcome_after_streak,
          outcomeTradeId: event.outcome_trade_id,
          subsequentTradeResult: parseFloat(event.outcome_amount || 0),
          totalImpact: parseFloat(event.outcome_amount || 0),
          streakTrades: event.streak_trades,
          outcomeStatus: event.outcome_status,
          outcomeAnalysis: event.outcome_analysis ? (typeof event.outcome_analysis === 'string' ? JSON.parse(event.outcome_analysis) : event.outcome_analysis) : null,
          recommendations: aiRecommendations || fallbackRecommendations
        });
      }
    }

    // Add trade details if needed
    for (let i = 0; i < transformedEvents.length; i++) {
      const event = eventsResult.rows[i];
      
      if (event.streak_trades && event.streak_trades.length > 0) {
        let positionDetails = [];

        try {
          const positions = await BehavioralAnalysisPositionService.getCompletedPositionsByTradeIds(userId, event.streak_trades);
          positionDetails = positions.map(position => this.positionDetailForFrontend(position));
        } catch (error) {
          console.warn(`[OVERCONFIDENCE] Failed to load position-level streak details for event ${event.id}: ${error.message}`);
        }

        if (positionDetails.length === 0 && transformedEvents[i].riskBasis?.streak?.length) {
          positionDetails = transformedEvents[i].riskBasis.streak.map(position => ({
            id: position.id,
            trade_ids: position.trade_ids || [position.id],
            symbol: position.symbol,
            entry_time: position.entry_time,
            exit_time: position.exit_time,
            pnl: position.pnl,
            position_size: position.position_risk?.amount ?? position.position_size ?? 0,
            raw_position_size: position.raw_position_size ?? null,
            position_risk: position.position_risk || null,
            position_risk_basis: position.position_risk?.basis || 'position_size',
            position_grouped: position.position_grouped === true,
            leg_count: position.leg_count || 1,
            group_detected_strategy: position.group_detected_strategy || null
          }));
        }

        transformedEvents[i].streakTradeDetails = positionDetails;
      }

      // Get outcome trade details if available
      if (event.outcome_trade_id) {
        const outcomeQuery = `
          SELECT 
            id, symbol, entry_time, exit_time, entry_price, exit_price, 
            quantity, side, pnl, commission, fees, instrument_type,
            ABS(quantity * entry_price) * ${tradeMultiplierSql('trades')} as position_size
          FROM trades 
          WHERE id = $1
        `;
        
        const outcomeResult = await db.query(outcomeQuery, [event.outcome_trade_id]);
        if (outcomeResult.rows[0]) {
          transformedEvents[i].outcomeTradeDetails = outcomeResult.rows[0];
        }
      }
    }

    // Get statistics
    const statsQuery = `
      SELECT 
        COUNT(*) as total_events,
        AVG(win_streak_length) as avg_streak_length,
        AVG(position_size_increase_percent) as avg_position_increase,
        SUM(total_streak_profit) as total_streak_profits,
        SUM(CASE WHEN outcome_amount < 0 THEN ABS(outcome_amount) ELSE 0 END) as total_losses_after_streaks,
        COUNT(CASE WHEN outcome_after_streak = 'loss' THEN 1 END) as streaks_ending_in_loss,
        COUNT(CASE WHEN outcome_after_streak = 'profit' THEN 1 END) as streaks_ending_in_profit,
        COUNT(CASE WHEN severity = 'high' THEN 1 END) as high_severity_count,
        COUNT(CASE WHEN severity = 'medium' THEN 1 END) as medium_severity_count,
        COUNT(CASE WHEN severity = 'low' THEN 1 END) as low_severity_count,
        MAX(analysis_run_at) as latest_analysis_run_at,
        COUNT(CASE WHEN calculation_version IS NULL OR calculation_version <> '${OVERCONFIDENCE_CALCULATION_VERSION}' THEN 1 END) as stale_event_count
      FROM overconfidence_events
      WHERE user_id = $1 ${dateCondition}
    `;

    const statsResult = await db.query(statsQuery, baseParams);
    const stats = statsResult.rows[0];
    const totalEvents = parseInt(stats.total_events);

    // Get win streak analysis
    const winStreakQuery = `
      SELECT 
        MAX(win_streak_length) as longest_streak,
        AVG(win_streak_length) as avg_streak_length,
        AVG(position_size_increase_percent) as avg_position_growth,
        COUNT(DISTINCT user_id) as unique_users
      FROM overconfidence_events
      WHERE user_id = $1 ${dateCondition}
    `;
    
    const winStreakResult = await db.query(winStreakQuery, baseParams);
    const winStreakStats = winStreakResult.rows[0];

    // Calculate performance impact and success rate
    const performanceImpact = parseFloat(stats.total_losses_after_streaks || 0) - parseFloat(stats.total_streak_profits || 0);
    const successRate = totalEvents > 0 ? 
      (parseFloat(stats.streaks_ending_in_profit || 0) / totalEvents * 100) : 0;

    const result = {
      events: transformedEvents,
      statistics: {
        totalEvents: totalEvents,
        avgStreakLength: parseFloat(stats.avg_streak_length || 0),
        avgPositionIncrease: parseFloat(stats.avg_position_increase || 0),
        totalStreakProfits: parseFloat(stats.total_streak_profits || 0),
        totalLossesAfterStreaks: parseFloat(stats.total_losses_after_streaks || 0),
        streaksEndingInLoss: parseInt(stats.streaks_ending_in_loss || 0),
        streaksEndingInProfit: parseInt(stats.streaks_ending_in_profit || 0),
        highSeverityCount: parseInt(stats.high_severity_count || 0),
        mediumSeverityCount: parseInt(stats.medium_severity_count || 0),
        lowSeverityCount: parseInt(stats.low_severity_count || 0),
        latestAnalysisRunAt: stats.latest_analysis_run_at || null,
        calculationVersion: OVERCONFIDENCE_CALCULATION_VERSION,
        staleEventCount: parseInt(stats.stale_event_count || 0),
        hasStaleResults: parseInt(stats.stale_event_count || 0) > 0,
        lossRate: totalEvents > 0 ? parseFloat(((stats.streaks_ending_in_loss / totalEvents) * 100).toFixed(1)) : 0,
        profitRate: totalEvents > 0 ? parseFloat(((stats.streaks_ending_in_profit / totalEvents) * 100).toFixed(1)) : 0,
        performanceImpact: performanceImpact,
        successRate: successRate
      },
      winStreakAnalysis: {
        longestStreak: parseInt(winStreakStats.longest_streak || 0),
        avgStreakLength: parseFloat(winStreakStats.avg_streak_length || 0),
        avgPositionGrowth: parseFloat(winStreakStats.avg_position_growth || 0)
      },
      pagination: {
        page: page,
        limit: limit,
        total: totalCount,
        totalPages: Math.ceil(totalCount / limit),
        hasNextPage: page < Math.ceil(totalCount / limit),
        hasPreviousPage: page > 1
      }
    };

    console.log(`[OVERCONFIDENCE SERVICE] Returning result with ${result.events.length} events, totalEvents: ${result.statistics.totalEvents}`);

    // Cache the result for 2 hours
    await AnalyticsCache.set(userId, cacheKey, result, 120);

    return result;
  }

  // Update or create user overconfidence settings
  static async updateOverconfidenceSettings(userId, settings) {
    const query = `
      INSERT INTO overconfidence_settings (
        user_id, detection_enabled, min_streak_length, position_increase_threshold,
        sensitivity, alert_preferences
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (user_id) 
      DO UPDATE SET
        detection_enabled = EXCLUDED.detection_enabled,
        min_streak_length = EXCLUDED.min_streak_length,
        position_increase_threshold = EXCLUDED.position_increase_threshold,
        sensitivity = EXCLUDED.sensitivity,
        alert_preferences = EXCLUDED.alert_preferences,
        updated_at = CURRENT_TIMESTAMP
      RETURNING *
    `;

    const values = [
      userId,
      settings.detectionEnabled ?? true,
      settings.minStreakLength ?? 3,
      settings.positionIncreaseThreshold ?? 25.0,
      settings.sensitivity ?? 'medium',
      JSON.stringify(settings.alertPreferences ?? {email: false, push: true, toast: true})
    ];

    const result = await db.query(query, values);
    return result.rows[0];
  }

  // Get user overconfidence settings
  static async getUserSettings(userId) {
    const query = `SELECT * FROM overconfidence_settings WHERE user_id = $1`;
    const result = await db.query(query, [userId]);
    return result.rows[0];
  }

  // Clear existing historical data
  static async clearHistoricalData(userId, dateFilter = {}) {
    const eventsParams = [userId];
    const patternsParams = [userId, 'overconfidence_bias'];
    const eventsConditions = [];
    const patternsConditions = [];

    // Add date filters if provided
    if (dateFilter.startDate || dateFilter.endDate) {
      if (dateFilter.startDate) {
        eventsParams.push(dateFilter.startDate);
        patternsParams.push(dateFilter.startDate);
        eventsConditions.push(`AND win_streak_end_date >= $${eventsParams.length}`);
        patternsConditions.push(`AND detected_at >= $${patternsParams.length}`);
      }

      if (dateFilter.endDate) {
        eventsParams.push(dateFilter.endDate);
        patternsParams.push(dateFilter.endDate);
        eventsConditions.push(`AND win_streak_start_date <= $${eventsParams.length}`);
        patternsConditions.push(`AND detected_at <= $${patternsParams.length}`);
      }

      console.log(`[OVERCONFIDENCE] Clearing historical data with date filter: ${dateFilter.startDate || 'all'} to ${dateFilter.endDate || 'now'}`);
    } else {
      console.log(`[OVERCONFIDENCE] Clearing all historical data`);
    }

    this.addEventAccountFilter(eventsConditions, eventsParams, dateFilter.accounts);

    const queries = [
      `DELETE FROM overconfidence_events WHERE user_id = $1 ${eventsConditions.join(' ')}`,
      `DELETE FROM behavioral_patterns WHERE user_id = $1 AND pattern_type = $2 ${patternsConditions.join(' ')}`
    ];

    await db.query(queries[0], eventsParams);
    await db.query(queries[1], patternsParams);
  }

  // Real-time overconfidence detection for new trades
  static async detectOverconfidenceInRealTime(userId, newTrade) {
    const hasAccess = await TierService.hasFeatureAccess(userId, 'overconfidence_analytics');
    if (!hasAccess) {
      return null;
    }

    const userSettings = await this.getUserSettings(userId);
    if (!userSettings?.detection_enabled) {
      return null;
    }

    let enrichedTrade = newTrade;
    if (newTrade.id) {
      const tradeMetaResult = await db.query(
        `SELECT instrument_type, contract_size, point_value
         FROM trades
         WHERE id = $1 AND user_id = $2`,
        [newTrade.id, userId]
      );
      enrichedTrade = {
        ...newTrade,
        ...(tradeMetaResult.rows[0] || {})
      };
    }

    // Get current win/loss streak
    const currentStreak = await this.getCurrentStreak(userId);
    
    // Update streak with new trade
    const updatedStreak = await this.updateCurrentStreak(userId, enrichedTrade, currentStreak);
    
    // Check if we need to alert for overconfidence
    if (updatedStreak.streak_type === 'win' && 
        updatedStreak.current_length >= (userSettings.min_streak_length || 3)) {
      
      if (!(updatedStreak.baseline_position_size > 0) || !(updatedStreak.max_position_size > 0)) return null;
      const positionIncreasePercent = ((updatedStreak.max_position_size - updatedStreak.baseline_position_size) / updatedStreak.baseline_position_size) * 100;
      
      if (positionIncreasePercent >= (userSettings.position_increase_threshold || 25)) {
        // Calculate additional risk metrics for day trading context
        const profitMargin = updatedStreak.total_pnl / (updatedStreak.max_position_size * updatedStreak.current_length);
        
        // Determine severity based on position size increase and profit efficiency
        let severity = 'medium';
        let alertMessage = `Position size alert: your position size is up ${positionIncreasePercent.toFixed(1)}% during this ${updatedStreak.current_length}-trade winning run`;
        
        // High severity for large position increases or poor profit margins
        if (positionIncreasePercent > 100 || (positionIncreasePercent > 50 && profitMargin < 0.02)) {
          severity = 'high';
          alertMessage += '. Check that this size is deliberate and that your stop scaled with it.';
        } else if (positionIncreasePercent > 75) {
          severity = 'medium';
          alertMessage += '. Check that this size is deliberate.';
        }
        
        return {
          type: 'overconfidence_alert',
          message: alertMessage,
          severity: severity,
          streakLength: updatedStreak.current_length,
          positionIncrease: positionIncreasePercent,
          totalProfit: updatedStreak.total_pnl,
          profitMargin: profitMargin,
          recommendation: 'Compare this size with your normal size before the next entry.'
        };
      }
    }
    
    return null;
  }

  // Get current active streak for user
  static async getCurrentStreak(userId) {
    const query = `
      SELECT * FROM win_loss_streaks 
      WHERE user_id = $1 AND is_active = true
      ORDER BY created_at DESC
      LIMIT 1
    `;
    
    const result = await db.query(query, [userId]);
    return result.rows[0];
  }

  // Update current streak with new trade
  static async updateCurrentStreak(userId, newTrade, currentStreak) {
    const tradePnL = parseFloat(newTrade.pnl || 0);
    const isWin = tradePnL > 0;
    const isLoss = tradePnL < 0;
    
    // Skip breakeven trades
    if (tradePnL === 0) return currentStreak;
    
    const newTradeType = isWin ? 'win' : 'loss';
    const newPositionSize = this.calculateMonetaryPositionSize(newTrade);
    
    if (!currentStreak) {
      // Create new streak
      return await this.createNewStreak(userId, newTrade, newTradeType, newPositionSize);
    } else if (currentStreak.streak_type === newTradeType) {
      // Continue current streak
      return await this.continueStreak(userId, currentStreak, newTrade, newPositionSize);
    } else {
      // End current streak and start new one
      await this.endStreak(userId, currentStreak.id);
      return await this.createNewStreak(userId, newTrade, newTradeType, newPositionSize);
    }
  }

  // Create new streak record
  static async createNewStreak(userId, trade, streakType, positionSize) {
    const query = `
      INSERT INTO win_loss_streaks (
        user_id, streak_type, current_length, streak_start_date, 
        last_trade_date, total_pnl, trade_ids, baseline_position_size,
        max_position_size, is_active
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *
    `;
    
    const result = await db.query(query, [
      userId,
      streakType,
      1,
      trade.entry_time,
      trade.exit_time || trade.entry_time,
      parseFloat(trade.pnl || 0),
      [trade.id],
      positionSize,
      positionSize,
      true
    ]);
    
    return result.rows[0];
  }

  // Continue existing streak
  static async continueStreak(userId, currentStreak, trade, positionSize) {
    const query = `
      UPDATE win_loss_streaks SET
        current_length = current_length + 1,
        last_trade_date = $3,
        total_pnl = total_pnl + $4,
        trade_ids = array_append(trade_ids, $5),
        max_position_size = GREATEST(max_position_size, $6),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND user_id = $2
      RETURNING *
    `;
    
    const result = await db.query(query, [
      currentStreak.id,
      userId,
      trade.exit_time || trade.entry_time,
      parseFloat(trade.pnl || 0),
      trade.id,
      positionSize
    ]);
    
    return result.rows[0];
  }

  // End current streak
  static async endStreak(userId, streakId) {
    const query = `
      UPDATE win_loss_streaks SET
        is_active = false,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND user_id = $2
    `;
    
    await db.query(query, [streakId, userId]);
  }

  // Generate AI-powered recommendations for overconfidence events
  static async generateAIRecommendations(event, userId) {
    try {
      console.log(`[AI REC] Starting AI recommendation generation for event ${event.id}, user ${userId}`);

      // First check if we already have cached AI recommendations for this event
      const cachedRecommendations = await this.getCachedAIRecommendations(event.id);
      if (cachedRecommendations && cachedRecommendations.length > 0) {
        console.log(`[AI REC] Found cached AI recommendations for event ${event.id}: ${cachedRecommendations.length} recommendations already stored in database`);
        return cachedRecommendations;
      }
      console.log(`[AI REC] No cached recommendations found for event ${event.id}, will generate new ones`);

      // Check for similar events with existing AI recommendations
      const similarEventRecommendations = await this.findSimilarEventRecommendations(event, userId);
      if (similarEventRecommendations && similarEventRecommendations.length > 0) {
        console.log(`[AI REC] Using recommendations from similar event for event ${event.id}`);
        // Store these recommendations for this event too
        await this.storeAIRecommendations(event.id, similarEventRecommendations, 'cached_similar');
        return similarEventRecommendations;
      }

      // Get user AI settings (with admin defaults as fallback)
      console.log(`[AI REC] Fetching user AI settings for user ${userId}`);
      const aiSettings = await aiService.getUserSettings(userId);
      console.log(`[AI REC] User AI settings:`, {
        provider: aiSettings?.provider,
        hasApiKey: !!aiSettings?.apiKey,
        hasApiUrl: !!aiSettings?.apiUrl,
        model: aiSettings?.model
      });

      if (!aiSettings.provider) {
        console.log('[AI REC] AI recommendations not available - no AI provider configured');
        return null;
      }

      if (!aiService.isProviderConfigured(aiSettings)) {
        console.log(`[AI REC] AI recommendations not available - ${aiSettings.provider} is not fully configured`);
        return null;
      }

      // Check rate limiting for AI provider (especially for free tier)
      const canMakeRequest = await this.checkAIRateLimit(aiSettings.provider);
      if (!canMakeRequest) {
        console.log(`AI rate limit exceeded for ${aiSettings.provider}, using cached or fallback recommendations`);
        return null; // Will trigger fallback to static recommendations
      }

      // Get additional context about the user's trading patterns
      const userContext = await this.getUserTradingContext(userId);
      
      // Check for similarity hash based recommendations (most efficient)
      const similarityHash = this.generateEventSimilarityHash(event, userContext);
      const hashBasedRecommendations = await this.getRecommendationsByHash(similarityHash, userId);
      if (hashBasedRecommendations && hashBasedRecommendations.length > 0) {
        console.log(`Using hash-based recommendations for event ${event.id}, hash: ${similarityHash}`);
        // Store these recommendations for this event with the hash
        const recommendationsWithHash = {
          recommendations: hashBasedRecommendations,
          similarity_hash: similarityHash,
          source: 'hash_match'
        };
        await this.storeAIRecommendations(event.id, hashBasedRecommendations, 'cached_hash');
        return hashBasedRecommendations;
      }
      
      // Create a comprehensive prompt for the AI
      console.log(`[AI REC] Building prompt for event ${event.id}`);
      const facts = this.overconfidenceFacts(event, userContext);
      const prompt = this.buildOverconfidencePrompt(event, userContext);
      console.log(`[AI REC] Prompt length: ${prompt.length} characters`);

      // Use AI provider to generate recommendations
      const provider = aiService.providers[aiSettings.provider];
      if (!provider) {
        console.log(`[AI REC] AI provider ${aiSettings.provider} not supported for recommendations`);
        return null;
      }

      console.log(`[AI REC] Calling ${aiSettings.provider} provider with prompt...`);
      const response = await provider(prompt, aiSettings, {
        maxTokens: 500,
        temperature: 0.7
      });
      console.log(`[AI REC] Received response from ${aiSettings.provider}, length: ${JSON.stringify(response).length}`);

      // Parse the AI response into an array of recommendations
      // Each line must keep to the facts and the evidence rules; lines that
      // fail are dropped, and the static checks show if none survive.
      const recommendations = this.parseAIRecommendations(response)
        .map(line => checkedText(line, facts, { maxLength: 300 }))
        .filter(Boolean)
        .slice(0, 3);
      console.log(`[AI REC] Kept ${recommendations.length} recommendations from AI response`);
      if (recommendations.length === 0) {
        // Store the static checks so this event does not call the provider
        // again on every page view.
        await this.storeAIRecommendations(event.id, FALLBACK_RECOMMENDATIONS, 'fallback');
        await this.updateAIRateLimit(aiSettings.provider);
        return FALLBACK_RECOMMENDATIONS;
      }

      // Store the AI recommendations for future use and caching with event data for similarity hashing
      await this.storeAIRecommendations(event.id, recommendations, aiSettings.provider, event);
      console.log(`[AI REC] Stored recommendations for event ${event.id}`);

      // Update rate limiting tracking
      await this.updateAIRateLimit(aiSettings.provider);

      return recommendations;
      
    } catch (error) {
      console.error('[AI REC] Error generating AI recommendations:', error.message);
      console.error('[AI REC] Error stack:', error.stack);

      // If it's a rate limit error, track it
      if (error.message.includes('429') || error.message.includes('quota') || error.message.includes('rate limit')) {
        console.log('[AI REC] Rate limit error detected, tracking...');
        await this.handleAIRateLimit(error);
      }

      return null;
    }
  }

  // Get additional trading context for the user
  static async getUserTradingContext(userId) {
    const contextQuery = `
      SELECT 
        COUNT(*) as total_trades,
        AVG(${fxUsd('pnl', '')}) as avg_pnl,
        COALESCE((COUNT(*) FILTER (WHERE pnl > 0))::float / NULLIF(COUNT(*), 0), 0) as win_rate,
        AVG(ABS(quantity * ${fxUsd('entry_price', '')}) * ${tradeMultiplierSql('trades')}) as avg_position_size,
        COUNT(DISTINCT symbol) as symbols_traded,
        EXTRACT(DAYS FROM (MAX(entry_time) - MIN(entry_time))) as trading_days
      FROM trades 
      WHERE user_id = $1 AND exit_price IS NOT NULL AND pnl IS NOT NULL
    `;
    
    const result = await db.query(contextQuery, [userId]);
    return result.rows[0];
  }

  // The data the model may use, and the only words and numbers its lines may
  // repeat. It names the detector by what it measures, so "overconfidence"
  // is not a word the model can hand back as a description of the trader.
  static overconfidenceFacts(event, userContext) {
    const after = event.outcome_after_streak || 'not yet known';
    const usd = value => {
      const n = parseFloat(value) || 0;
      return `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;
    };
    return `FLAGGED EPISODE (one episode; on its own it cannot show a habit):
- Winning trades in a row before the size increase: ${event.win_streak_length}
- Position size compared with the trader's baseline: up ${event.position_size_increase_percent}%
- P&L of the winning run: ${usd(event.total_streak_profit)}
- Severity TradeTally assigned: ${event.severity}
- Result of the trade after the run: ${after} (${usd(event.outcome_amount)})

TRADER'S RECORD:
- Closed trades: ${userContext.total_trades || 0}
- Average P&L per trade: ${usd(userContext.avg_pnl)}
- Win rate: ${(parseFloat(userContext.win_rate || 0) * 100).toFixed(1)}%
- Average position size: ${usd(userContext.avg_position_size)}
- Symbols traded: ${userContext.symbols_traded || 0}`;
  }

  static buildOverconfidencePrompt(event, userContext) {
    return `You are helping a trader review one episode that TradeTally flagged: their position size went up after a run of winning trades. The detector measures timing and size only; it does not show why the size went up.

${this.overconfidenceFacts(event, userContext)}

Write 2 or 3 short checks or tests the trader could use for this episode or the next one like it. Each should name something to look at in their own trades, a comparison to make (such as their size after winning runs against their normal size), or one of these What-If Simulator rules, described only as it works:
- Stop After a Big Win: stops trading for the rest of the day after one unusually large win.
- Max Loss Per Trade: limits how much any single trade can lose.
- Max Trades Per Day: stops opening trades after a set number in a day.
The simulator has no rule that limits position size; do not suggest one.

${EVIDENCE_RULES}
- Do not invent thresholds, percentages or targets; use only numbers that appear above.
- Do not tell the trader to buy, sell, hold or exit any position.

Format: one per line, each starting with "- ", one or two sentences each, no headings or other text.`;
  }

  // Parse AI response into an array of recommendations
  static parseAIRecommendations(aiResponse) {
    if (!aiResponse) return [];
    
    // Handle object responses (convert to string first)
    let responseText;
    if (typeof aiResponse === 'object') {
      // Handle different object response formats
      if (aiResponse.content) {
        responseText = aiResponse.content;
      } else if (aiResponse.text) {
        responseText = aiResponse.text;
      } else if (aiResponse.message) {
        responseText = aiResponse.message;
      } else if (aiResponse.response) {
        responseText = aiResponse.response;
      } else {
        // If it's an object with no known text property, convert to string
        responseText = JSON.stringify(aiResponse);
      }
    } else if (typeof aiResponse === 'string') {
      responseText = aiResponse;
    } else {
      console.warn('Unexpected AI response type:', typeof aiResponse);
      return [];
    }
    
    // Split by lines and filter for lines that start with dash or bullet
    const lines = responseText.split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('-') || line.startsWith('•') || line.startsWith('*'))
      .map(line => line.replace(/^[-•*]\s*/, '').trim())
      .filter(line => line.length > 10); // Filter out very short lines
    
    // If no structured format found, try to extract sentences
    if (lines.length === 0) {
      const sentences = responseText.split(/[.!?]+/)
        .map(s => s.trim())
        .filter(s => s.length > 20 && s.length < 200)
        .slice(0, 4); // Max 4 recommendations
      
      return sentences.length > 0 ? sentences : [];
    }
    
    return lines.slice(0, 6); // the caller checks these and keeps up to 3
  }

  // Store AI recommendations for analysis and improvement
  static async storeAIRecommendations(eventId, recommendations, aiProvider, event = null) {
    try {
      let recommendationsData = recommendations;
      
      // If event data is provided, generate similarity hash and include it
      if (event) {
        const userContext = await this.getUserTradingContext(event.user_id || null);
        const similarityHash = this.generateEventSimilarityHash(event, userContext);
        
        // Store recommendations with similarity hash for efficient future matching
        recommendationsData = {
          recommendations: Array.isArray(recommendations) ? recommendations : [recommendations],
          similarity_hash: similarityHash,
          generated_at: new Date().toISOString(),
          source: 'ai_generated',
          prompt_version: RECOMMENDATION_PROMPT_VERSION
        };
      } else {
        recommendationsData = {
          recommendations: Array.isArray(recommendations) ? recommendations : [recommendations],
          source: aiProvider,
          prompt_version: RECOMMENDATION_PROMPT_VERSION
        };
      }
      
      const query = `
        UPDATE overconfidence_events 
        SET ai_recommendations = $1, ai_provider = $2, ai_generated_at = CURRENT_TIMESTAMP
        WHERE id = $3
      `;
      
      await db.query(query, [JSON.stringify(recommendationsData), aiProvider, eventId]);
    } catch (error) {
      console.warn('Failed to store AI recommendations:', error.message);
    }
  }

  // Get cached AI recommendations from database
  static async getCachedAIRecommendations(eventId) {
    try {
      const query = `
        SELECT ai_recommendations 
        FROM overconfidence_events 
        WHERE id = $1 AND ai_recommendations IS NOT NULL
      `;
      
      const result = await db.query(query, [eventId]);
      if (result.rows.length > 0 && result.rows[0].ai_recommendations) {
        let recommendationsData = result.rows[0].ai_recommendations;
        if (typeof recommendationsData === 'string') {
          try { recommendationsData = JSON.parse(recommendationsData); } catch { return null; }
        }
        if (recommendationsData?.prompt_version !== RECOMMENDATION_PROMPT_VERSION) return null;
        
        // If it's already an object (database returned parsed JSON), use it directly
        if (typeof recommendationsData === 'object' && recommendationsData !== null) {
          // Handle structured data format
          if (recommendationsData.recommendations) {
            return Array.isArray(recommendationsData.recommendations) ? 
                   recommendationsData.recommendations : 
                   [recommendationsData.recommendations];
          }
          // Handle array format
          if (Array.isArray(recommendationsData)) {
            return recommendationsData;
          }
          // Single recommendation
          return [recommendationsData];
        }
        
        // If it's a string, try to parse as JSON
        if (typeof recommendationsData === 'string') {
          try {
            recommendationsData = JSON.parse(recommendationsData);
          } catch (parseError) {
            console.warn('Invalid JSON in ai_recommendations, treating as plain text:', parseError.message);
            // Split plain text into lines
            return recommendationsData.split('\n')
              .map(line => line.trim())
              .filter(line => line.length > 10)
              .slice(0, 4);
          }
        }
        
        // Handle new object format with structured data
        if (recommendationsData && typeof recommendationsData === 'object' && recommendationsData.recommendations) {
          return Array.isArray(recommendationsData.recommendations) ? 
                 recommendationsData.recommendations : 
                 [recommendationsData.recommendations];
        }
        
        // Handle both old and new formats
        if (Array.isArray(recommendationsData)) {
          return recommendationsData; // Old format
        } else if (recommendationsData.recommendations) {
          return recommendationsData.recommendations; // New format
        } else {
          return [recommendationsData]; // Single recommendation
        }
      }
      
      return null;
    } catch (error) {
      console.warn('Failed to get cached AI recommendations:', error.message);
      return null;
    }
  }

  // Check if we can make an AI request (rate limiting)
  static async checkAIRateLimit(provider) {
    try {
      // For Gemini free tier: 15 requests per minute
      // For other providers, we'll be more conservative
      const limits = {
        'gemini': { requests: 10, windowMinutes: 1 }, // Conservative limit
        'claude': { requests: 50, windowMinutes: 1 },
        'openai': { requests: 50, windowMinutes: 1 },
        'ollama': { requests: 100, windowMinutes: 1 } // Local, no limit
      };

      const limit = limits[provider] || limits['gemini']; // Default to Gemini's conservative limit
      const windowStart = new Date(Date.now() - (limit.windowMinutes * 60 * 1000));

      // Check recent AI requests for this provider
      const query = `
        SELECT COUNT(*) as request_count
        FROM overconfidence_events 
        WHERE ai_provider = $1 
          AND ai_generated_at >= $2
      `;

      const result = await db.query(query, [provider, windowStart]);
      const requestCount = parseInt(result.rows[0].request_count || 0);

      console.log(`AI rate limit check for ${provider}: ${requestCount}/${limit.requests} requests in last ${limit.windowMinutes} minute(s)`);
      
      return requestCount < limit.requests;
    } catch (error) {
      console.warn('Error checking AI rate limit:', error.message);
      return true; // Allow request if check fails
    }
  }

  // Update rate limiting tracking
  static async updateAIRateLimit(provider) {
    // This is automatically handled by storeAIRecommendations
    // which updates ai_generated_at timestamp
    console.log(`Updated rate limit tracking for ${provider}`);
  }

  // Handle rate limit errors
  static async handleAIRateLimit(error) {
    try {
      console.warn('AI rate limit exceeded, implementing backoff strategy');
      
      // Log the rate limit event for monitoring
      const logQuery = `
        INSERT INTO admin_logs (log_level, message, context, created_at)
        VALUES ('warning', 'AI rate limit exceeded', $1, CURRENT_TIMESTAMP)
      `;
      
      const context = {
        error_type: 'ai_rate_limit',
        error_message: error.message,
        timestamp: new Date().toISOString()
      };

      await db.query(logQuery, [JSON.stringify(context)]).catch(() => {
        // Ignore if admin_logs table doesn't exist
      });

    } catch (logError) {
      console.warn('Failed to log rate limit event:', logError.message);
    }
  }

  // Find similar overconfidence events with existing AI recommendations
  static async findSimilarEventRecommendations(event, userId) {
    try {
      // Define similarity criteria for overconfidence events
      const winStreakTolerance = 1; // ±1 trade
      const positionSizeTolerance = 15; // ±15%
      const severityMatch = event.severity;

      const query = `
        SELECT ai_recommendations
        FROM overconfidence_events
        WHERE user_id = $1
          AND id != $2
          AND ai_recommendations IS NOT NULL
          AND ai_provider != 'cached_similar'
          AND severity = $3
          AND ABS(win_streak_length - $4) <= $5
          AND ABS(position_size_increase_percent - $6) <= $7
          AND ai_generated_at >= NOW() - INTERVAL '30 days'
          AND (ai_recommendations->>'prompt_version') = '${RECOMMENDATION_PROMPT_VERSION}'
        ORDER BY ai_generated_at DESC
        LIMIT 1
      `;

      const result = await db.query(query, [
        userId,
        event.id,
        severityMatch,
        parseInt(event.win_streak_length),
        winStreakTolerance,
        parseFloat(event.position_size_increase_percent),
        positionSizeTolerance
      ]);

      if (result.rows.length > 0) {
        let recommendations;
        
        try {
          recommendations = JSON.parse(result.rows[0].ai_recommendations);
        } catch (parseError) {
          console.warn('Error finding similar event recommendations:', parseError.message);
          return null;
        }
        
        console.log(`Found similar event with recommendations for user ${userId}, event ${event.id}`);
        
        // Handle object format with structured data
        if (recommendations && typeof recommendations === 'object' && recommendations.recommendations) {
          return Array.isArray(recommendations.recommendations) ? 
                 recommendations.recommendations : 
                 [recommendations.recommendations];
        }
        
        // Handle array format
        if (Array.isArray(recommendations)) {
          return recommendations;
        }
        
        return [recommendations]; // Single recommendation
      }

      return null;
    } catch (error) {
      console.warn('Error finding similar event recommendations:', error.message);
      return null;
    }
  }

  // Generate event similarity hash for even more efficient caching
  static generateEventSimilarityHash(event, userContext) {
    // Create a hash based on key characteristics that affect recommendations
    const characteristics = {
      severity: event.severity,
      streakLength: Math.floor(parseInt(event.win_streak_length) / 2) * 2, // Round to even numbers
      positionIncrease: Math.floor(parseFloat(event.position_size_increase_percent) / 10) * 10, // Round to nearest 10%
      experienceLevel: userContext.total_trades > 100 ? 'experienced' : userContext.total_trades > 20 ? 'intermediate' : 'beginner',
      tradeSize: userContext.avg_position_size > 10000 ? 'large' : userContext.avg_position_size > 1000 ? 'medium' : 'small'
    };

    // Create a simple hash from the characteristics
    const hashString = Object.values(characteristics).join('|');
    return Buffer.from(hashString).toString('base64').substring(0, 16);
  }

  // Get recommendations by similarity hash (even more efficient than event matching)
  static async getRecommendationsByHash(similarityHash, userId) {
    try {
      const query = `
        SELECT ai_recommendations
        FROM overconfidence_events
        WHERE user_id = $1
          AND ai_recommendations IS NOT NULL
          AND ai_provider != 'cached_similar'
          AND ai_generated_at >= NOW() - INTERVAL '30 days'
          AND (ai_recommendations->>'prompt_version') = '${RECOMMENDATION_PROMPT_VERSION}'
          AND (ai_recommendations->>'similarity_hash') = $2
        ORDER BY ai_generated_at DESC
        LIMIT 1
      `;

      const result = await db.query(query, [userId, similarityHash]);
      
      if (result.rows.length > 0) {
        let recommendationsData;
        
        try {
          recommendationsData = JSON.parse(result.rows[0].ai_recommendations);
        } catch (parseError) {
          console.warn('Error getting recommendations by hash:', parseError.message);
          return null;
        }
        
        console.log(`Found recommendations by similarity hash: ${similarityHash}`);
        
        // Return recommendations array, handling both old and new formats
        if (Array.isArray(recommendationsData)) {
          return recommendationsData; // Old format
        } else if (recommendationsData && recommendationsData.recommendations) {
          return recommendationsData.recommendations; // New format
        } else {
          return [recommendationsData]; // Single recommendation
        }
      }

      return null;
    } catch (error) {
      console.warn('Error getting recommendations by hash:', error.message);
      return null;
    }
  }
}

module.exports = OverconfidenceAnalyticsService;
