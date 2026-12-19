const db = require('../config/database');
const TierService = require('./tierService');
const RevengeRule = require('./revengeRule');
const RevengeDetectionService = require('./revengeDetectionService');
const { resolveMultiplier } = require('../utils/excursionMetrics');

const DRAFT_ID = 'draft-entry';
const WARNING_ALERT_HOURS = 24;

function firstDefined(...values) {
  return values.find(value => value !== undefined && value !== null && value !== '');
}

function money(amount) {
  return `$${Math.round(Math.abs(Number(amount) || 0)).toLocaleString('en-US')}`;
}

// Live check for the Add Trade form. Applies the shared revenge rule
// (revengeRule.js) to the trade being entered, looking only at earlier
// positions. It never writes revenge events or patterns: the historical
// analysis is their only writer, so a trade is recorded once it is saved.
class RevengeTradeDetector {
  static async getUserSettings(userId) {
    const result = await db.query('SELECT * FROM behavioral_settings WHERE user_id = $1', [userId]);
    return result.rows[0];
  }

  // Accepts the form payload (camelCase) or a trade row (snake_case).
  static toDraftPosition(trade = {}) {
    const symbol = String(firstDefined(trade.underlyingSymbol, trade.underlying_symbol, trade.symbol) || '').trim().toUpperCase();
    const quantity = Math.abs(parseFloat(firstDefined(trade.quantity, 0)) || 0);
    const entryPrice = parseFloat(firstDefined(trade.entryPrice, trade.entry_price, 0)) || 0;
    const instrumentType = firstDefined(trade.instrumentType, trade.instrument_type) || 'stock';
    const contractFields = {
      instrument_type: instrumentType,
      symbol,
      underlying_asset: firstDefined(trade.underlyingAsset, trade.underlying_asset),
      contract_size: firstDefined(trade.contractSize, trade.contract_size),
      point_value: firstDefined(trade.pointValue, trade.point_value)
    };
    // Same contract-aware multiplier as stored trades; an unknown futures
    // root gets no size instead of a 1x guess.
    const multiplier = resolveMultiplier(contractFields);
    const entryTime = firstDefined(trade.entryTime, trade.entry_time);
    const entryDate = entryTime ? new Date(entryTime) : new Date();

    return {
      id: DRAFT_ID,
      trade_ids: [DRAFT_ID],
      symbol,
      underlying_symbol: symbol,
      entry_time: Number.isNaN(entryDate.getTime()) ? new Date().toISOString() : entryDate.toISOString(),
      entry_price: entryPrice,
      quantity,
      ...contractFields,
      position_size: multiplier == null ? 0 : quantity * entryPrice * multiplier,
      position_risk: null
    };
  }

  /**
   * @param {string} userId
   * @param {Object} newTrade form payload
   * @param {Object} options
   * @param {boolean} options.record store one alert when flagged (submit only)
   */
  static async analyzeNewTrade(userId, newTrade, { record = false } = {}) {
    try {
      const hasAccess = await TierService.hasFeatureAccess(userId, 'revenge_trading_detection');
      if (!hasAccess) return null;

      const settings = await this.getUserSettings(userId);
      if (!settings || !settings.revenge_trading_enabled) return null;

      const sensitivity = RevengeRule.normalizeSensitivity(settings.revenge_trading_sensitivity);
      const draft = this.toDraftPosition(newTrade);
      if (!draft.symbol) return null;

      const { positions } = await RevengeDetectionService.loadInputs(userId, { sensitivity });
      const industryMap = await RevengeDetectionService.getIndustryMap([...positions, draft]);
      const accountSize = RevengeRule.estimateAccountSize([...positions, draft]);
      const check = RevengeRule.checkDraftEntry(positions, draft, { sensitivity, industryMap, accountSize });
      const description = RevengeRule.describeRevengeRule(sensitivity);
      const coolingPeriod = parseInt(settings.cooling_period_minutes, 10) || 30;

      if (!check.isRevengeTrade) {
        return {
          isRevengeTrading: false,
          sensitivity,
          rule: description,
          alerts: [],
          recommendedCoolingPeriod: 0
        };
      }

      const trigger = check.event.trigger;
      const minutesAfterLoss = Math.max(0, Math.round(check.entry.minutes_after_loss));
      const triggerSymbol = String(trigger.underlying_symbol || trigger.symbol || '').toUpperCase();
      const alert = {
        type: settings.enable_trade_blocking ? 'blocking' : 'warning',
        title: 'Revenge trade',
        message: `This entry is ${minutesAfterLoss} minute${minutesAfterLoss === 1 ? '' : 's'} after a ${money(trigger.pnl)} loss on ${triggerSymbol}. At your ${sensitivity} sensitivity a revenge trade is: ${description.full}`,
        recommendation: `Take a ${coolingPeriod} minute break before this entry.`,
        data: {
          triggerTradeId: trigger.id,
          triggerSymbol,
          triggerLoss: Math.abs(parseFloat(trigger.pnl) || 0),
          minutesAfterLoss,
          sameSymbol: check.entry.is_same_symbol,
          windowMinutes: check.entry.window_minutes,
          sensitivity
        }
      };

      if (record) {
        await this.recordAlert(userId, alert, coolingPeriod);
      }

      return {
        isRevengeTrading: true,
        sensitivity,
        rule: description,
        trigger: alert.data,
        alerts: [alert],
        recommendedCoolingPeriod: coolingPeriod
      };
    } catch (error) {
      console.error('Error analyzing trade for revenge patterns:', error);
      return null;
    }
  }

  // One active alert per triggering loss, however often the form is submitted.
  static async recordAlert(userId, alert, coolingPeriodMinutes) {
    const expiresAt = alert.type === 'blocking'
      ? new Date(Date.now() + coolingPeriodMinutes * 60 * 1000)
      : new Date(Date.now() + WARNING_ALERT_HOURS * 60 * 60 * 1000);

    await db.query(`
      INSERT INTO behavioral_alerts (user_id, alert_type, title, message, alert_data, status, expires_at)
      SELECT $1::uuid, $2::text, $3::text, $4::text, $5::jsonb, 'active', $6::timestamptz
      WHERE NOT EXISTS (
        SELECT 1 FROM behavioral_alerts
        WHERE user_id = $1::uuid
          AND status = 'active'
          AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
          AND alert_data->>'triggerTradeId' = $7
      )
    `, [
      userId,
      alert.type,
      alert.title,
      alert.message,
      JSON.stringify(alert.data),
      expiresAt,
      String(alert.data.triggerTradeId)
    ]);
  }
}

module.exports = RevengeTradeDetector;
