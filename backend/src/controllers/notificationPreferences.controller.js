const db = require('../config/database');
const logger = require('../utils/logger');

const convertPgBoolean = (value) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value === 't' || value === 'true';
  return Boolean(value);
};

function formatPreferences(preferences) {
  return {
    notify_news_open_positions: convertPgBoolean(preferences.notify_news_open_positions),
    notify_earnings_announcements: convertPgBoolean(preferences.notify_earnings_announcements),
    notify_price_alerts: convertPgBoolean(preferences.notify_price_alerts),
    notify_trade_reminders: convertPgBoolean(preferences.notify_trade_reminders),
    notify_engagement: convertPgBoolean(preferences.notify_engagement),
    notify_product_updates: convertPgBoolean(preferences.notify_product_updates),
    marketing_consent: convertPgBoolean(preferences.marketing_consent)
  };
}

class NotificationPreferencesController {
  /**
   * Get user's notification preferences
   */
  async getPreferences(req, res) {
    try {
      const userId = req.user.id;

      const query = `
        SELECT 
          notify_news_open_positions,
          notify_earnings_announcements,
          notify_price_alerts,
          notify_trade_reminders, notify_engagement, notify_product_updates,
          marketing_consent
        FROM users 
        WHERE id = $1
      `;

      const result = await db.query(query, [userId]);

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.json(formatPreferences(result.rows[0]));
    } catch (error) {
      logger.logError(`Error getting notification preferences: ${error.message}`);
      res.status(500).json({ error: 'Failed to get notification preferences' });
    }
  }

  /**
   * Update user's notification preferences
   */
  async updatePreferences(req, res) {
    try {
      const userId = req.user.id;

      // Validate that at least one preference field is provided
      const validFields = [
        'notify_news_open_positions',
        'notify_earnings_announcements', 
        'notify_price_alerts',
        'notify_trade_reminders',
        'notify_engagement', 'notify_product_updates',
        'marketing_consent'
      ];

      const body = req.body || {};
      const providedFields = validFields.filter(field => Object.prototype.hasOwnProperty.call(body, field));
      
      if (providedFields.length === 0) {
        return res.status(400).json({ 
          error: 'At least one notification preference must be provided',
          validFields
        });
      }

      if (providedFields.some(field => ['notify_engagement', 'notify_product_updates'].includes(field) &&
        typeof body[field] !== 'boolean')) {
        return res.status(400).json({ error: 'In-app preferences must be true or false' });
      }

      // Build dynamic query based on provided fields
      // Field names are from a hardcoded allowlist (validFields above), not user input
      const allowedFieldSet = new Set(validFields);
      const updateFields = [];
      const values = [userId];
      let paramCount = 2;

      providedFields.forEach(field => {
        if (!allowedFieldSet.has(field)) return; // Extra safety: skip non-allowlisted fields
        updateFields.push(`${field} = $${paramCount}`);
        values.push(Boolean(body[field]));
        paramCount++;
      });

      if (updateFields.length === 0) {
        return res.status(400).json({ error: 'No valid fields to update' });
      }

      const query = `
        UPDATE users
        SET ${updateFields.join(', ')}, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING 
          notify_news_open_positions,
          notify_earnings_announcements,
          notify_price_alerts,
          notify_trade_reminders, notify_engagement, notify_product_updates,
          marketing_consent
      `;

      const result = await db.query(query, values);

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      const updatedPreferences = result.rows[0];

      // Log the preference change for audit purposes
      logger.logImport(`User ${userId} updated notification preferences: ${providedFields.join(', ')}`);

      res.json({
        message: 'Notification preferences updated successfully',
        preferences: formatPreferences(updatedPreferences)
      });
    } catch (error) {
      logger.logError(`Error updating notification preferences: ${error.message}`);
      res.status(500).json({ error: 'Failed to update notification preferences' });
    }
  }

  /**
   * Get notification preference definitions/descriptions
   */
  async getPreferenceDefinitions(req, res) {
    try {
      const definitions = {
        notify_news_open_positions: {
          label: 'News on Open Positions',
          description: 'Receive notifications when news breaks for stocks you currently have open positions in',
          category: 'Trading'
        },
        notify_earnings_announcements: {
          label: 'Earnings Announcements',
          description: 'Get notified about upcoming earnings announcements for your watchlist and open positions',
          category: 'Trading'
        },
        notify_price_alerts: {
          label: 'Price Alerts',
          description: 'Receive notifications when your price alerts and watchlist triggers are activated',
          category: 'Alerts'
        },
        notify_engagement: {
          label: 'Journal and progress', category: 'In-app',
          description: 'Journal reminders, milestones, weekly reports and behavioral insights'
        },
        notify_product_updates: {
          label: 'Product updates', category: 'In-app',
          description: 'Announcements about features you use'
        },
        notify_trade_reminders: {
          label: 'Trade Reminders',
          description: 'Receive behavioral analytics alerts for patterns like revenge trading and overconfidence warnings',
          category: 'Trading'
        }
      };

      res.json(definitions);
    } catch (error) {
      logger.logError(`Error getting preference definitions: ${error.message}`);
      res.status(500).json({ error: 'Failed to get preference definitions' });
    }
  }

  /**
   * Check if user has specific notification enabled
   * This is a utility endpoint for other services to check preferences
   */
  async checkPreference(req, res) {
    try {
      const userId = req.user.id;
      const { preference } = req.params;

      const validPreferences = [
        'notify_news_open_positions',
        'notify_earnings_announcements',
        'notify_price_alerts', 
        'notify_trade_reminders', 'notify_engagement', 'notify_product_updates'
      ];

      if (!validPreferences.includes(preference)) {
        return res.status(400).json({ 
          error: 'Invalid preference type',
          validPreferences
        });
      }

      const query = `SELECT ${preference} FROM users WHERE id = $1`;
      const result = await db.query(query, [userId]);

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      // Convert PostgreSQL boolean correctly
      const convertPgBoolean = (value) => {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'string') return value === 't' || value === 'true';
        return Boolean(value);
      };

      const isEnabled = convertPgBoolean(result.rows[0][preference]);

      res.json({
        preference,
        enabled: isEnabled
      });
    } catch (error) {
      logger.logError(`Error checking notification preference: ${error.message}`);
      res.status(500).json({ error: 'Failed to check notification preference' });
    }
  }
}

module.exports = new NotificationPreferencesController();
