const { RETIRED_PATTERN_TYPE } = require('../utils/retiredPatterns');
const tradeMultiplierSql = require('../utils/tradeMultiplierSql');
const db = require('../config/database');
const TierService = require('./tierService');

const { REVENGE_CALCULATION_VERSION, canonicalEventSql, distinctRevengePnlSql } = require('./revengeRule');


class BehavioralAnalyticsService {
  static addDateRange(column, params, filter = {}) {
    const conditions = [];
    if (filter.startDate) {
      params.push(filter.startDate);
      conditions.push(`AND ${column} >= $${params.length}`);
    }
    if (filter.endDate) {
      params.push(filter.endDate);
      conditions.push(`AND ${column} <= $${params.length}`);
    }
    return conditions.join(' ');
  }

  static addTradeAccountCondition(params, accounts, tradeAlias = 't') {
    if (!accounts || accounts.length === 0) return '';
    if (accounts.includes('__unsorted__')) {
      return `AND (${tradeAlias}.account_identifier IS NULL OR ${tradeAlias}.account_identifier = '')`;
    }

    params.push(accounts);
    return `AND ${tradeAlias}.account_identifier = ANY($${params.length}::text[])`;
  }

  static addRevengeEventAccountCondition(params, accounts, eventAlias = 'rte') {
    if (!accounts || accounts.length === 0) return '';
    if (accounts.includes('__unsorted__')) {
      return `
        AND EXISTS (
          SELECT 1
          FROM trades account_trade
          WHERE (account_trade.id = ${eventAlias}.trigger_trade_id
             OR account_trade.id = ANY(${eventAlias}.revenge_trades))
            AND (account_trade.account_identifier IS NULL OR account_trade.account_identifier = '')
        )
      `;
    }

    params.push(accounts);
    return `
      AND EXISTS (
        SELECT 1
        FROM trades account_trade
        WHERE (account_trade.id = ${eventAlias}.trigger_trade_id
           OR account_trade.id = ANY(${eventAlias}.revenge_trades))
          AND account_trade.account_identifier = ANY($${params.length}::text[])
      )
    `;
  }
  
  // Get behavioral analytics overview for a user
  static async getBehavioralOverview(userId, dateFilter = '') {
    // Check if user has access to behavioral analytics
    const hasAccess = await TierService.hasFeatureAccess(userId, 'behavioral_analytics');
    if (!hasAccess) {
      throw new Error('Behavioral analytics requires Pro tier');
    }

    const params = [userId];
    let paramCount = 1;

    // Add date filter if provided
    let dateCondition = this.addDateRange('detected_at', params, dateFilter);
    const patternAccountCondition = this.addTradeAccountCondition(params, dateFilter.accounts, 'trigger_trade');

    // Get pattern summary
    const patternQuery = `
      SELECT 
        bp.pattern_type,
        COUNT(*) as total_occurrences,
        AVG(confidence_score) as avg_confidence,
        COUNT(CASE WHEN severity = 'high' THEN 1 END) as high_severity_count,
        COUNT(CASE WHEN severity = 'medium' THEN 1 END) as medium_severity_count,
        COUNT(CASE WHEN severity = 'low' THEN 1 END) as low_severity_count,
        MAX(detected_at) as last_occurrence
      FROM behavioral_patterns bp
      LEFT JOIN trades trigger_trade ON trigger_trade.id = bp.trigger_trade_id
      WHERE bp.user_id = $1 AND bp.pattern_type <> '${RETIRED_PATTERN_TYPE}' ${dateCondition} ${patternAccountCondition}
      GROUP BY bp.pattern_type
      ORDER BY total_occurrences DESC
    `;

    const patternResult = await db.query(patternQuery, params);

    // Get recent alerts
    const alertQuery = `
      SELECT 
        ba.*,
        bp.pattern_type,
        bp.severity as pattern_severity
      FROM behavioral_alerts ba
      LEFT JOIN behavioral_patterns bp ON ba.pattern_id = bp.id
      LEFT JOIN trades trigger_trade ON trigger_trade.id = bp.trigger_trade_id
      WHERE ba.user_id = $1 ${dateCondition.replaceAll('detected_at', 'ba.created_at')} ${patternAccountCondition}
      ORDER BY ba.created_at DESC
      LIMIT 10
    `;

    const alertResult = await db.query(alertQuery, params);

    // Get user settings
    const settingsQuery = `
      SELECT * FROM behavioral_settings WHERE user_id = $1
    `;
    const settingsResult = await db.query(settingsQuery, [userId]);

    return {
      patterns: patternResult.rows,
      recentAlerts: alertResult.rows,
      settings: settingsResult.rows[0] || null
    };
  }

  // Get detailed revenge trading analysis
  static async getRevengeTradeAnalysis(userId, dateFilter = '', paginationOptions = {}) {
    const hasAccess = await TierService.hasFeatureAccess(userId, 'revenge_trading_detection');
    if (!hasAccess) {
      throw new Error('Revenge trading detection requires Pro tier');
    }

    const page = paginationOptions.page || 1;
    const limit = paginationOptions.limit || 20;
    const offset = (page - 1) * limit;

    // Build base parameters for date filtering
    const baseParams = [userId];
    let paramCount = 1;

    let dateCondition = this.addDateRange('created_at', baseParams, dateFilter);
    const accountCondition = this.addRevengeEventAccountCondition(baseParams, dateFilter.accounts, 'rte');
    paramCount = baseParams.length;

    // Get total count for pagination
    const countQuery = `
      SELECT COUNT(*) as total_count
      FROM revenge_trading_events rte
      WHERE rte.user_id = $1 AND ${canonicalEventSql('rte')} ${dateCondition} ${accountCondition}
    `;
    const countResult = await db.query(countQuery, baseParams);
    const totalCount = parseInt(countResult.rows[0].total_count);

    // Get revenge trading events with pagination
    const eventsQuery = `
      SELECT 
        rte.*,
        array_length(revenge_trades, 1) as trade_count,
        CASE 
          WHEN total_additional_loss > 0 THEN 'loss'
          WHEN total_additional_loss < 0 THEN 'profit'
          ELSE 'neutral'
        END as outcome_type
      FROM revenge_trading_events rte
      WHERE rte.user_id = $1 AND ${canonicalEventSql('rte')} ${dateCondition} ${accountCondition}
      ORDER BY created_at DESC
      LIMIT $${++paramCount} OFFSET $${++paramCount}
    `;
    
    // Create params array with pagination parameters for events query
    const eventsParams = [...baseParams, limit, offset];

    const eventsResult = await db.query(eventsQuery, eventsParams);

    // Enhance events with trade details. Batch the lookups: collect all
    // trigger/revenge trade ids across the page of events, run each query
    // once with = ANY($1), then map results back per event in JS.
    const events = eventsResult.rows;

    const triggerTradeIds = [...new Set(
      events.filter(event => event.trigger_trade_id).map(event => event.trigger_trade_id)
    )];
    const revengeTradeIds = [...new Set(
      events.flatMap(event => (event.revenge_trades && event.revenge_trades.length > 0) ? event.revenge_trades : [])
    )];

    // Trigger trade info with calculated P&L (ownership-checked)
    const triggerTradesById = new Map();
    if (triggerTradeIds.length > 0) {
      const triggerQuery = `
        SELECT
          t.id, COALESCE(NULLIF(t.underlying_symbol, ''), t.symbol) as symbol,
          t.entry_price, t.exit_price, t.quantity, t.side, t.entry_time, t.exit_time,
          COALESCE(tpg.total_commission, t.commission) as commission,
          COALESCE(tpg.total_fees, t.fees) as fees,
          COALESCE(tpg.total_pnl, t.pnl) as pnl,
          t.position_group_id,
          tpg.detected_strategy as group_detected_strategy,
          tpg.leg_count as group_leg_count
        FROM trades t
        LEFT JOIN trade_position_groups tpg ON tpg.id = t.position_group_id
        WHERE t.id = ANY($1) AND t.user_id = $2
      `;
      const triggerResult = await db.query(triggerQuery, [triggerTradeIds, userId]);
      for (const row of triggerResult.rows) {
        triggerTradesById.set(row.id, row);
      }
    }

    // Trigger symbols for pattern classification (the old per-event subquery
    // did not filter by user, so this lookup does not either)
    const triggerSymbolsById = new Map();
    if (triggerTradeIds.length > 0 && revengeTradeIds.length > 0) {
      const triggerSymbolsResult = await db.query(
        `SELECT id, COALESCE(NULLIF(underlying_symbol, ''), symbol) as symbol
         FROM trades
         WHERE id = ANY($1)`,
        [triggerTradeIds]
      );
      for (const row of triggerSymbolsResult.rows) {
        triggerSymbolsById.set(row.id, row.symbol);
      }
    }

    // Revenge trade details for all events; pattern_type depends on the
    // event's trigger trade, so it is filled in per event below
    const revengeTradesById = new Map();
    if (revengeTradeIds.length > 0) {
      const revengeTradesQuery = `
        WITH revenge_trade_details AS (
          SELECT
            t.id as trade_id,
            COALESCE(NULLIF(t.underlying_symbol, ''), t.symbol) as symbol,
            t.entry_price,
            t.exit_price,
            t.quantity,
            t.side,
            t.entry_time,
            t.exit_time,
            COALESCE(tpg.total_pnl, grouped.total_pnl, t.pnl, 0) as net_pnl,
            COALESCE(tpg.total_commission, grouped.total_commission, t.commission, 0) as commission,
            COALESCE(tpg.total_fees, grouped.total_fees, t.fees, 0) as fees,
            t.position_group_id,
            tpg.detected_strategy as group_detected_strategy,
            tpg.leg_count as group_leg_count,
            CASE
              WHEN t.position_group_id IS NOT NULL THEN COALESCE(grouped.total_cost, 0)
              ELSE ABS(t.quantity * t.entry_price) * ${tradeMultiplierSql('t')}
            END as total_cost
          FROM trades t
          LEFT JOIN trade_position_groups tpg ON tpg.id = t.position_group_id
          LEFT JOIN LATERAL (
            SELECT
              SUM(COALESCE(tg.pnl, 0)) as total_pnl,
              SUM(COALESCE(tg.commission, 0)) as total_commission,
              SUM(COALESCE(tg.fees, 0)) as total_fees,
              SUM(ABS(tg.quantity * tg.entry_price) * ${tradeMultiplierSql('tg')}) as total_cost
            FROM trades tg
            WHERE tg.position_group_id = t.position_group_id
              AND tg.user_id = t.user_id
          ) grouped ON t.position_group_id IS NOT NULL
          WHERE t.id = ANY($1) AND t.user_id = $2
        )
        SELECT
          trade_id,
          symbol,
          entry_price,
          exit_price,
          quantity,
          side,
          entry_time,
          exit_time,
          net_pnl as pnl,
          commission,
          fees,
          position_group_id,
          group_detected_strategy,
          group_leg_count,
          total_cost,
          net_pnl + commission + fees as gross_pnl,
          CASE
            WHEN total_cost > 0 THEN (net_pnl / NULLIF(total_cost, 0)) * 100
            ELSE 0
          END as return_percent,
          commission + fees as total_fees,
          CASE
            WHEN position_group_id IS NOT NULL THEN 'grouped_position'
            ELSE 'single_trade'
          END as return_basis,
          NULL::text as pattern_type,
          'medium' as severity,
          0.8 as confidence_score,
          entry_time as detected_at
        FROM revenge_trade_details
      `;
      const revengeResult = await db.query(revengeTradesQuery, [revengeTradeIds, userId]);
      for (const row of revengeResult.rows) {
        revengeTradesById.set(row.trade_id, row);
      }
    }

    for (let event of events) {
      // Get trigger trade info with calculated P&L
      if (event.trigger_trade_id) {
        const triggerTrade = triggerTradesById.get(event.trigger_trade_id);
        if (triggerTrade) {
          event.trigger_trade = triggerTrade;
        }
      }

      // Get revenge trade details from the revenge_trades array
      if (event.revenge_trades && event.revenge_trades.length > 0) {
        const triggerSymbol = event.trigger_trade_id
          ? triggerSymbolsById.get(event.trigger_trade_id)
          : undefined;
        const riskBasis = typeof event.risk_basis === 'string'
          ? JSON.parse(event.risk_basis || '{}')
          : (event.risk_basis || {});
        const revengeRiskById = new Map((riskBasis.revenge || [])
          .filter(item => item && item.id)
          .map(item => [String(item.id), item]));

        const eventRows = [...new Set(event.revenge_trades)]
          .map(tradeId => revengeTradesById.get(tradeId))
          .filter(row => row !== undefined);

        // ORDER BY entry_time DESC (NULLs first, matching Postgres) LIMIT 10
        eventRows.sort((a, b) => {
          const aTime = a.entry_time ? new Date(a.entry_time).getTime() : null;
          const bTime = b.entry_time ? new Date(b.entry_time).getTime() : null;
          if (aTime === bTime) return 0;
          if (aTime === null) return -1;
          if (bTime === null) return 1;
          return bTime - aTime;
        });

        event.related_patterns = eventRows.slice(0, 10).map(row => {
          const riskMetadata = revengeRiskById.get(String(row.trade_id)) || {};
          const positionRisk = riskMetadata.position_risk || null;
          const positionRiskAmount = parseFloat(positionRisk?.amount);
          const pnl = parseFloat(row.pnl || 0);
          const hasRiskReturnBasis = Number.isFinite(positionRiskAmount) && positionRiskAmount > 0;

          return {
            ...row,
            return_percent: hasRiskReturnBasis ? (pnl / positionRiskAmount) * 100 : row.return_percent,
            return_basis: hasRiskReturnBasis ? positionRisk.basis : row.return_basis,
            pattern_type: (triggerSymbol != null && row.symbol === triggerSymbol)
              ? 'same_symbol_revenge'
              : 'emotional_reactive_trading',
            cross_symbol_qualifier: riskMetadata.cross_symbol_qualifier || null,
            risk_escalation_eligible: riskMetadata.risk_escalation_eligible ?? null,
            position_risk: positionRisk
          };
        });
      } else {
        event.related_patterns = [];
      }
    }

    // Get statistics
    const statsQuery = `
      SELECT 
        COUNT(*) as total_events,
        AVG(total_revenge_trades) as avg_trades_per_event,
        AVG(time_window_minutes) as avg_duration_minutes,
        AVG(position_size_increase_percent) as avg_size_increase,
        -${distinctRevengePnlSql(`rte.user_id = $1 AND ${canonicalEventSql('rte')} ${dateCondition} ${accountCondition}`)} as total_additional_loss,
        COUNT(CASE WHEN total_additional_loss > 0 THEN 1 END) as loss_events,
        COUNT(CASE WHEN total_additional_loss <= 0 THEN 1 END) as profit_or_neutral_events,
        COUNT(CASE WHEN pattern_broken = true THEN 1 END) as pattern_broken_count,
        COUNT(CASE WHEN cooling_period_used = true THEN 1 END) as cooling_period_used_count,
        MAX(analysis_run_at) as latest_analysis_run_at,
        COUNT(CASE WHEN calculation_version IS NULL OR calculation_version <> '${REVENGE_CALCULATION_VERSION}' THEN 1 END) as stale_event_count
      FROM revenge_trading_events rte
      WHERE rte.user_id = $1 AND ${canonicalEventSql('rte')} ${dateCondition} ${accountCondition}
    `;

    const statsResult = await db.query(statsQuery, baseParams);

    // Calculate success rates
    const stats = statsResult.rows[0];
    const totalEvents = parseInt(stats.total_events);
    
    return {
      events: eventsResult.rows,
      statistics: {
        ...stats,
        loss_rate: totalEvents > 0 ? (stats.loss_events / totalEvents * 100).toFixed(1) : 0,
        pattern_break_rate: totalEvents > 0 ? (stats.pattern_broken_count / totalEvents * 100).toFixed(1) : 0,
        cooling_period_usage_rate: totalEvents > 0 ? (stats.cooling_period_used_count / totalEvents * 100).toFixed(1) : 0
      },
      analysis_freshness: {
        calculation_version: REVENGE_CALCULATION_VERSION,
        latest_analysis_run_at: stats.latest_analysis_run_at || null,
        stale_event_count: parseInt(stats.stale_event_count || 0),
        has_stale_results: parseInt(stats.stale_event_count || 0) > 0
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
  }

  // Create or update user behavioral settings
  static async updateBehavioralSettings(userId, settings) {
    const query = `
      INSERT INTO behavioral_settings (
        user_id, revenge_trading_enabled, revenge_trading_sensitivity,
        cooling_period_minutes, enable_trade_blocking, alert_preferences
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (user_id) 
      DO UPDATE SET
        revenge_trading_enabled = EXCLUDED.revenge_trading_enabled,
        revenge_trading_sensitivity = EXCLUDED.revenge_trading_sensitivity,
        cooling_period_minutes = EXCLUDED.cooling_period_minutes,
        enable_trade_blocking = EXCLUDED.enable_trade_blocking,
        alert_preferences = EXCLUDED.alert_preferences,
        updated_at = CURRENT_TIMESTAMP
      RETURNING *
    `;

    const values = [
      userId,
      settings.revengeTrading?.enabled ?? true,
      settings.revengeTrading?.sensitivity ?? 'medium',
      settings.coolingPeriod?.minutes ?? 30,
      false, // Trade blocking removed
      JSON.stringify(settings.alertPreferences ?? {email: false, push: true, toast: true})
    ];

    const result = await db.query(query, values);
    return result.rows[0];
  }

  // Get user behavioral settings
  static async getBehavioralSettings(userId) {
    const query = `
      SELECT * FROM behavioral_settings WHERE user_id = $1
    `;
    const result = await db.query(query, [userId]);
    
    // Return default settings if none exist
    if (result.rows.length === 0) {
      return {
        revengeTrading: { enabled: true, sensitivity: 'medium' },
        coolingPeriod: { minutes: 30 },
        alertPreferences: { email: false, push: true, toast: true }
      };
    }

    const settings = result.rows[0];
    return {
      revengeTrading: { 
        enabled: settings.revenge_trading_enabled, 
        sensitivity: settings.revenge_trading_sensitivity 
      },
      coolingPeriod: { minutes: settings.cooling_period_minutes },
      alertPreferences: settings.alert_preferences
    };
  }

  // Acknowledge an alert
  static async acknowledgeAlert(userId, alertId, response = {}) {
    const query = `
      UPDATE behavioral_alerts 
      SET 
        status = 'acknowledged',
        acknowledged_at = CURRENT_TIMESTAMP,
        user_response = $3,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND user_id = $2
      RETURNING *
    `;

    const result = await db.query(query, [alertId, userId, JSON.stringify(response)]);
    return result.rows[0];
  }

  // Get active alerts for a user
  static async getActiveAlerts(userId) {
    const query = `
      SELECT 
        ba.*,
        bp.pattern_type,
        bp.severity as pattern_severity
      FROM behavioral_alerts ba
      LEFT JOIN behavioral_patterns bp ON ba.pattern_id = bp.id
      WHERE ba.user_id = $1 
        AND ba.status = 'active'
        AND (ba.expires_at IS NULL OR ba.expires_at > CURRENT_TIMESTAMP)
      ORDER BY ba.created_at DESC
    `;

    const result = await db.query(query, [userId]);
    return result.rows;
  }

  // Clear existing historical behavioral data for a user
  static async clearHistoricalData(userId) {
    const queries = [
      'DELETE FROM revenge_trading_events WHERE user_id = $1',
      'DELETE FROM behavioral_patterns WHERE user_id = $1',
      'DELETE FROM behavioral_alerts WHERE user_id = $1'
    ];

    for (const query of queries) {
      await db.query(query, [userId]);
    }
  }
}

module.exports = BehavioralAnalyticsService;
