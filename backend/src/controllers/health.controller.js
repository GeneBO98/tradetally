const db = require('../config/database');
const { fxUsd } = require('../utils/tradeFx');
const { convertForDisplay } = require('../utils/displayCurrency');
const logger = require('../utils/logger');
const aiService = require('../utils/aiService');
const healthDataService = require('../services/healthDataService');
const { MIN_GROUP, CAUTION, compareMeans, isGraded, worded } = require('../services/insightEvidence');
const { EVIDENCE_RULES } = require('../utils/aiEvidenceRules');
const { checkedText } = require('../utils/aiTextChecks');

// The confidence a health insight shows is set by how it was graded, never by
// the model: a link that clears the strong bar, or one with limited support.
const CONFIDENCE = { strong: 0.8, weak: 0.5 };
const INSIGHT_WINDOW_DAYS = 180;
const NOT_CAUSE = 'This is a link in your data so far, not proof that one causes the other.';

const statsOf = values => values.reduce(
  (acc, v) => ({ n: acc.n + 1, sum: acc.sum + v, sq: acc.sq + v * v }),
  { n: 0, sum: 0, sq: 0 }
);
const mean = stats => stats.sum / stats.n;
const usd = value => `${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}`;

class HealthController {
  constructor() {
    [
      'submitHealthData',
      'getHealthData',
      'analyzeCorrelations',
      'getInsights',
      'correlateHealthWithTrades',
      'getHealthInsights'
    ].forEach((method) => {
      this[method] = this[method].bind(this);
    });
  }

  normalizeDataType(type) {
    return healthDataService.normalizeDataType(type);
  }

  getDataTypeAliases(type) {
    return healthDataService.getDataTypeAliases(type);
  }

  normalizeMetadata(metadata = {}) {
    return healthDataService.normalizeMetadata(metadata);
  }

  getDateKey(value) {
    return healthDataService.getDateKey(value);
  }

  getSleepQuality(metadata = {}) {
    return healthDataService.getSleepQuality(metadata);
  }

  // POST /api/health/data - Submit health data from mobile app
  async submitHealthData(req, res) {
    try {
      const userId = req.user.id;
      const { healthData } = req.body;
      
      // Enhanced logging for debugging mobile app submissions
      console.log('\n[INFO] HEALTH DATA SUBMISSION RECEIVED FROM MOBILE APP');
      console.log('  User ID:', userId);
      console.log('  Timestamp:', new Date().toISOString());
      console.log('  Request Headers:', {
        'user-agent': req.headers['user-agent'],
        'content-type': req.headers['content-type'],
        'x-device-id': req.headers['x-device-id'] || 'not provided'
      });
      console.log('  Request Body Summary:', {
        hasHealthDataArray: Array.isArray(healthData),
        healthDataPoints: Array.isArray(healthData) ? healthData.length : 0
      });

      if (!Array.isArray(healthData)) {
        console.log('  [ERROR] Health data must be an array');
        return res.status(400).json({
          success: false,
          message: 'Health data must be an array'
        });
      }

      logger.info(`Receiving ${healthData.length} health data points for user ${userId}`, 'health');
      console.log(`  [PROCESS] Processing ${healthData.length} health data points...`);

      // Debug: Count data types
      const dataTypeCounts = {};
      healthData.forEach(point => {
        dataTypeCounts[point.type] = (dataTypeCounts[point.type] || 0) + 1;
      });
      console.log('  [INFO] Data types received:', dataTypeCounts);
      logger.info(`Data types received: ${JSON.stringify(dataTypeCounts)}`, 'health');

      let insertedCount = 0;
      let updatedCount = 0;

      await db.withTransaction(async (client) => {
        const summary = await healthDataService.upsertHealthDataPoints(client, userId, healthData, {
          onInvalid: ({ date, type }) => {
            logger.warn(`Invalid health data point received (date=${date || 'missing'}, type=${type || 'missing'})`, 'health');
          }
        });
        insertedCount += summary.inserted;
        updatedCount += summary.updated;
      });

      logger.info(`Health data submitted: ${insertedCount} inserted, ${updatedCount} updated for user ${userId}`, 'health');
      
      console.log('  [SUCCESS] Health data processed');
      console.log(`     Inserted: ${insertedCount} new records`);
      console.log(`     Updated: ${updatedCount} existing records`);
      console.log(`     Total processed: ${insertedCount + updatedCount}`);
      console.log('='.repeat(60));

      res.status(200).json({
        success: true,
        message: 'Health data submitted successfully',
        summary: {
          inserted: insertedCount,
          updated: updatedCount,
          total: insertedCount + updatedCount
        }
      });

    } catch (error) {
      logger.error(`Error submitting health data: ${error.message}`, 'health');
      res.status(500).json({
        success: false,
        message: 'Failed to submit health data',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  // GET /api/health/data - Get user's health data
  async getHealthData(req, res) {
    try {
      const userId = req.user.id;
      const { 
        startDate, 
        endDate, 
        dataType, 
        limit = 100,
        offset = 0 
      } = req.query;

      let query = `
        SELECT date, data_type, value, metadata, created_at
        FROM health_data 
        WHERE user_id = $1
      `;
      let params = [userId];
      let paramIndex = 2;

      if (startDate) {
        query += ` AND date >= $${paramIndex}`;
        params.push(startDate);
        paramIndex++;
      }

      if (endDate) {
        query += ` AND date <= $${paramIndex}`;
        params.push(endDate);
        paramIndex++;
      }

      if (dataType) {
        const aliases = this.getDataTypeAliases(dataType);
        query += ` AND data_type = ANY($${paramIndex})`;
        params.push(aliases);
        paramIndex++;
      }

      query += ` ORDER BY date DESC, data_type LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
      params.push(limit, offset);

      const result = await db.query(query, params);
      const rows = result.rows.map(row => ({
        ...row,
        data_type: this.normalizeDataType(row.data_type),
        metadata: this.normalizeMetadata(row.metadata)
      }));

      res.status(200).json({
        success: true,
        data: rows,
        pagination: {
          limit: parseInt(limit),
          offset: parseInt(offset),
          total: result.rows.length
        }
      });

    } catch (error) {
      logger.error(`Error getting health data: ${error.message}`, 'health');
      res.status(500).json({
        success: false,
        message: 'Failed to retrieve health data',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  // POST /api/health/analyze - Perform health-trading correlation analysis
  async analyzeCorrelations(req, res) {
    try {
      const userId = req.user.id;
      const { startDate, endDate } = req.body;

      // Default to last 30 days if no range specified
      const end = endDate ? new Date(endDate) : new Date();
      const start = startDate ? new Date(startDate) : new Date(end.getTime() - (30 * 24 * 60 * 60 * 1000));
      // Insights compare groups of days (for example 7+ hours of sleep against
      // under 6), which a month rarely fills, so they read a longer window.
      const insightStart = new Date(Math.min(start.getTime(), end.getTime() - INSIGHT_WINDOW_DAYS * 24 * 60 * 60 * 1000));

      logger.info(`Analyzing health-trading correlations for user ${userId} from ${start.toISOString()} to ${end.toISOString()}`, 'health');

      // Get health data for the date range
      const healthQuery = `
        SELECT date, data_type, value, metadata
        FROM health_data 
        WHERE user_id = $1 AND date >= $2 AND date <= $3
        ORDER BY date, data_type
      `;
      const healthData = await db.query(healthQuery, [userId, insightStart.toISOString().split('T')[0], end.toISOString().split('T')[0]]);

      // Get trading data for the same period
      const tradesQuery = `
        SELECT 
          DATE(trade_date) as trade_date,
          SUM(${fxUsd('pnl', '')}) as total_pnl,
          COUNT(*) as total_trades,
          AVG(${fxUsd('pnl', '')}) as avg_pnl,
          COUNT(CASE WHEN pnl > 0 THEN 1 END) as wins
        FROM trades 
        WHERE user_id = $1 AND trade_date >= $2 AND trade_date <= $3
          AND exit_price IS NOT NULL AND pnl IS NOT NULL
        GROUP BY DATE(trade_date)
        ORDER BY trade_date
      `;
      const tradeData = await db.query(tradesQuery, [userId, insightStart, end]);

      // Process and correlate the data
      const allCorrelations = this.calculateCorrelations(healthData.rows, tradeData.rows);
      const startKey = this.getDateKey(start);
      const correlations = allCorrelations.filter(c => this.getDateKey(c.date) >= startKey);

      // Store correlation results
      if (correlations.length > 0) {
        await this.storeCorrelationResults(userId, correlations, start, end);
      }

      // Generate insights
      const insights = await this.generateInsights(userId, allCorrelations);

      res.status(200).json(await convertForDisplay(req, {
        success: true,
        data: {
          correlations,
          insights,
          summary: {
            dateRange: { start: start.toISOString(), end: end.toISOString() },
            healthDataPoints: healthData.rows.length,
            tradingDays: tradeData.rows.filter(r => this.getDateKey(r.trade_date) >= startKey).length
          }
        }
      }, { clone: false }));

    } catch (error) {
      logger.error(`Error analyzing health correlations: ${error.message}`, 'health');
      res.status(500).json({
        success: false,
        message: 'Failed to analyze health correlations',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  // GET /api/health/insights - Get health insights for user
  async getInsights(req, res) {
    try {
      const userId = req.user.id;
      const { limit = 10 } = req.query;

      const query = `
        SELECT insight_type, title, description, confidence, is_actionable, created_at
        FROM health_insights 
        WHERE user_id = $1 AND expires_at > NOW()
        ORDER BY created_at DESC
        LIMIT $2
      `;

      const result = await db.query(query, [userId, limit]);

      res.status(200).json({
        success: true,
        insights: result.rows
      });

    } catch (error) {
      logger.error(`Error getting health insights: ${error.message}`, 'health');
      res.status(500).json({
        success: false,
        message: 'Failed to retrieve health insights',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  // Helper method to calculate correlations
  calculateCorrelations(healthData, tradeData) {
    const correlations = [];
    
    // Group health data by date and type
    const healthByDate = {};
    healthData.forEach(item => {
      const dateKey = this.getDateKey(item.date);
      const dataType = this.normalizeDataType(item.data_type);
      if (!healthByDate[dateKey]) healthByDate[dateKey] = {};
      const metadata = this.normalizeMetadata(item.metadata);
      const existing = healthByDate[dateKey][dataType];

      if (dataType === 'heart_rate' && existing) {
        existing.valueSum += parseFloat(item.value) || 0;
        existing.valueCount += 1;
        existing.value = existing.valueSum / existing.valueCount;
        existing.metadata = { ...existing.metadata, ...metadata };
      } else {
        healthByDate[dateKey][dataType] = {
          ...item,
          data_type: dataType,
          metadata,
          valueSum: parseFloat(item.value) || 0,
          valueCount: 1
        };
      }
    });

    // Create correlations for dates with both health and trade data
    tradeData.forEach(trade => {
      const dateKey = this.getDateKey(trade.trade_date);
      const healthForDate = healthByDate[dateKey];

      if (healthForDate) {
        const sleepData = healthForDate['sleep'];
        const heartRateData = healthForDate['heart_rate'];

        const correlation = {
          date: trade.trade_date,
          sleep_hours: sleepData ? parseFloat(sleepData.value) : null,
          sleep_quality: sleepData ? this.getSleepQuality(sleepData.metadata) : null,
          avg_heart_rate: heartRateData ? parseFloat(heartRateData.value) : null,
          heart_rate_variability: heartRateData?.metadata?.hrv || null,
          total_pnl: parseFloat(trade.total_pnl),
          total_trades: parseInt(trade.total_trades),
          avg_pnl: parseFloat(trade.avg_pnl),
          win_rate: (parseFloat(trade.wins) / parseInt(trade.total_trades)) * 100
        };

        correlations.push(correlation);
      }
    });

    return correlations;
  }

  // Helper method to store correlation results
  async storeCorrelationResults(userId, correlations, startDate, endDate) {
    try {
      for (const correlation of correlations) {
        await db.query(`
          INSERT INTO health_trading_correlations (
            user_id, analysis_date, date_range_start, date_range_end,
            sleep_hours, sleep_quality, avg_heart_rate, heart_rate_variability,
            total_pnl, win_rate, total_trades, average_pnl, correlation_score
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
          ON CONFLICT (user_id, analysis_date) DO UPDATE SET
            sleep_hours = EXCLUDED.sleep_hours,
            sleep_quality = EXCLUDED.sleep_quality,
            avg_heart_rate = EXCLUDED.avg_heart_rate,
            heart_rate_variability = EXCLUDED.heart_rate_variability,
            total_pnl = EXCLUDED.total_pnl,
            win_rate = EXCLUDED.win_rate,
            total_trades = EXCLUDED.total_trades,
            average_pnl = EXCLUDED.average_pnl,
            correlation_score = EXCLUDED.correlation_score
        `, [
          userId, correlation.date, startDate, endDate,
          correlation.sleep_hours, correlation.sleep_quality,
          correlation.avg_heart_rate, correlation.heart_rate_variability,
          correlation.total_pnl, correlation.win_rate,
          correlation.total_trades, correlation.avg_pnl,
          0 // TODO: Calculate actual correlation score
        ]);
      }
    } catch (error) {
      logger.error(`Error storing correlation results: ${error.message}`, 'health');
    }
  }

  // Health insights are comparisons graded in code (see insightEvidence). Only
  // comparisons that clear the evidence bar are shown; the AI, when set up,
  // only rewords them and may not add claims of its own.
  async generateInsights(userId, correlations) {
    let insights = [
      this.analyzeSleepCorrelation(correlations),
      this.analyzeHeartRateCorrelation(correlations),
      await this.analyzeComposure(userId)
    ].filter(Boolean);

    if (insights.length === 0) {
      insights = [{
        type: 'insufficient_data',
        title: 'No clear link yet',
        description: `Nothing in your health and trading data differs clearly enough to report yet. A comparison needs at least ${MIN_GROUP.weak} days in each group within the last ${INSIGHT_WINDOW_DAYS} days, for example ${MIN_GROUP.weak} trading days after 7+ hours of sleep and ${MIN_GROUP.weak} after under 6.`,
        confidence: 0,
        actionable: false
      }];
    } else {
      try {
        insights = await this.generateAIInsights(userId, insights);
      } catch (aiError) {
        logger.warn(`AI wording for health insights failed, keeping computed wording: ${aiError.message}`, 'health');
      }
    }

    // Clear old insights before storing new ones
    try {
      await db.query(`DELETE FROM health_insights WHERE user_id = $1`, [userId]);
    } catch (error) {
      logger.error(`Error clearing old insights: ${error.message}`, 'health');
    }

    for (const insight of insights) {
      try {
        await db.query(`
          INSERT INTO health_insights (user_id, insight_type, title, description, confidence, is_actionable)
          VALUES ($1, $2, $3, $4, $5, $6)
        `, [userId, insight.type, insight.title, insight.description, insight.confidence, insight.actionable]);
      } catch (error) {
        logger.error(`Error storing insight: ${error.message}`, 'health');
      }
    }

    return insights.map(({ evidence, facts, ...insight }) => insight);
  }

  // Rewords the computed descriptions. A rewrite that adds a number, a cause,
  // an emotion or a promise is dropped and the computed wording stays.
  async generateAIInsights(userId, insights) {
    const items = insights.map((insight, i) => `${i + 1}. ${insight.title}: ${insight.facts}`).join('\n');
    const prompt = `You are helping a trader read comparisons between their health data and their trading results. Each comparison below has already been checked for whether the difference is large enough to report. Rewrite each one as a short plain description (one or two sentences) of what the data shows, followed by one thing they could keep tracking or check.

COMPARISONS:
${items}

${EVIDENCE_RULES}
- A link between health data and results does not show that one causes the other. Say what was seen together, not that one affects the other.
- Do not give medical, sleep or exercise advice.

Return a JSON array of strings, one per comparison, in the same order, and nothing else.`;

    const response = await aiService.generateResponse(userId, prompt, { temperature: 0.3, format: 'json', thinkingRoom: true });
    const text = typeof response === 'string' ? response : JSON.stringify(response);
    const match = text.match(/\[[\s\S]*\]/);
    const rewrites = JSON.parse(match ? match[0] : text);
    if (!Array.isArray(rewrites)) return insights;

    return insights.map((insight, i) => {
      const body = checkedText(rewrites[i], `${insight.title} ${insight.facts}`, { maxLength: 360, grading: true });
      if (!body) return insight;
      const plain = `${body} ${NOT_CAUSE}`;
      return { ...insight, description: insight.evidence === 'weak' ? `${plain} ${CAUTION}` : plain };
    });
  }

  // A graded insight: the confidence comes from the grade and the limited
  // case carries the caution in its description.
  gradedInsight(type, strength, title, facts, actionable = true) {
    return {
      type,
      title,
      evidence: strength,
      facts,
      description: worded(strength, `${facts} ${NOT_CAUSE}`),
      confidence: CONFIDENCE[strength],
      actionable
    };
  }

  analyzeSleepCorrelation(correlations) {
    const days = correlations.filter(c => c.sleep_hours > 0 && Number.isFinite(c.total_pnl));
    const good = statsOf(days.filter(c => c.sleep_hours >= 7).map(c => c.total_pnl));
    const poor = statsOf(days.filter(c => c.sleep_hours < 6).map(c => c.total_pnl));
    if (good.n < MIN_GROUP.weak || poor.n < MIN_GROUP.weak) return null;

    const { strength, direction } = compareMeans(good, poor);
    if (!isGraded(strength)) return null;

    const title = direction === 'higher'
      ? 'Better days after 7+ hours of sleep'
      : 'Better days after under 6 hours of sleep';
    const facts = `Your average day was ${usd(mean(good))} across ${good.n} days after 7+ hours of sleep, against ${usd(mean(poor))} across ${poor.n} days after under 6 hours.`;
    return this.gradedInsight('sleep_quality', strength, title, facts, false);
  }

  analyzeHeartRateCorrelation(correlations) {
    const days = correlations.filter(c => Number.isFinite(Number(c.heart_rate_variability)) && c.heart_rate_variability > 0 && Number.isFinite(c.win_rate));
    if (days.length < MIN_GROUP.weak * 2) return null;

    const avgHRV = days.reduce((sum, c) => sum + Number(c.heart_rate_variability), 0) / days.length;
    const high = statsOf(days.filter(c => c.heart_rate_variability > avgHRV).map(c => c.win_rate));
    const low = statsOf(days.filter(c => c.heart_rate_variability < avgHRV).map(c => c.win_rate));
    if (high.n < MIN_GROUP.weak || low.n < MIN_GROUP.weak) return null;

    const { strength, direction } = compareMeans(high, low);
    if (!isGraded(strength)) return null;

    const title = direction === 'higher'
      ? 'Higher win rate on higher-HRV days'
      : 'Higher win rate on lower-HRV days';
    const facts = `Your win rate averaged ${mean(high).toFixed(0)}% on ${high.n} days with HRV above your ${avgHRV.toFixed(0)} ms average, against ${mean(low).toFixed(0)}% on ${low.n} days below it.`;
    return this.gradedInsight('heart_rate', strength, title, facts, false);
  }

  async analyzeComposure(userId) {
    try {
      const result = await db.query(`
        SELECT pnl, heart_rate
        FROM trades
        WHERE user_id = $1
          AND heart_rate IS NOT NULL
          AND pnl IS NOT NULL
          AND (pnl > 100 OR pnl < -100)
      `, [userId]);

      const rows = result.rows.map(t => ({ pnl: parseFloat(t.pnl), hr: parseFloat(t.heart_rate) }))
        .filter(t => Number.isFinite(t.pnl) && Number.isFinite(t.hr));
      const wins = statsOf(rows.filter(t => t.pnl > 100).map(t => t.hr));
      const losses = statsOf(rows.filter(t => t.pnl < -100).map(t => t.hr));
      if (wins.n < MIN_GROUP.weak || losses.n < MIN_GROUP.weak) return null;

      const { strength, direction } = compareMeans(losses, wins);
      if (!isGraded(strength)) return null;

      // Heart rate shows arousal, not which emotion; the wording stays with the numbers.
      const title = direction === 'higher'
        ? 'Higher heart rate on big losses'
        : 'Higher heart rate on big wins';
      const facts = `Your heart rate averaged ${Math.round(mean(losses))} BPM on ${losses.n} trades that lost more than $100, against ${Math.round(mean(wins))} BPM on ${wins.n} trades that made more than $100.`;
      return this.gradedInsight('composure', strength, title, facts, false);
    } catch (error) {
      logger.error(`Error analyzing composure: ${error.message}`, 'health');
      return null;
    }
  }

  // POST /api/health/correlate-trades - Correlate health data with trades by timestamp
  async correlateHealthWithTrades(req, res) {
    try {
      const userId = req.user.id;

      console.log(`[HEALTH] Correlating health data with trades for user ${userId}`);

      const { updatedCount, heartRateSamples, tradesProcessed } =
        await healthDataService.correlateHealthWithTradesForUser(userId);

      res.status(200).json({
        success: true,
        message: `Updated ${updatedCount} trades with health data`,
        updatedCount,
        heartRateSamples,
        tradesProcessed
      });

    } catch (error) {
      console.error(`[HEALTH] Error correlating health with trades:`, error);
      logger.error(`Error correlating health with trades: ${error.message}`, 'health');
      res.status(500).json({
        success: false,
        message: 'Failed to correlate health data with trades',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  // GET /api/health/insights - Get user's health insights
  async getHealthInsights(req, res) {
    try {
      const userId = req.user.id;
      const { limit = 10 } = req.query;

      const query = `
        SELECT
          insight_type as "insightType",
          title,
          description,
          confidence,
          is_actionable as "isActionable",
          created_at
        FROM health_insights
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT $2
      `;

      const result = await db.query(query, [userId, limit]);

      res.status(200).json({
        success: true,
        insights: result.rows
      });

    } catch (error) {
      logger.error(`Error retrieving health insights: ${error.message}`, 'health');
      res.status(500).json({
        success: false,
        message: 'Failed to retrieve health insights',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }
}

module.exports = new HealthController();
