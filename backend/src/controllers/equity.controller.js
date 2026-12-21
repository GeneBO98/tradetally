const equityStatistics = require('../utils/equityStatistics');
const pool = require('../config/database');
const settingsCache = require('../services/settingsCache');
const { convertForDisplay, getDisplayRate } = require('../utils/displayCurrency');
const { getUserLocalDate } = require('../utils/timezone');

// Snapshots are stored in USD like every other stored amount; the form is
// filled in the user's display currency.
const NO_RATE_MESSAGE = 'The exchange rate for your display currency is not available right now. Please try again later.';

const equityController = {
  async getEquitySnapshots(req, res) {
    try {
      const userId = req.user.id;
      const { startDate, endDate, limit = 100 } = req.query;

      let query = `
        SELECT 
          id,
          equity_amount,
          snapshot_date,
          notes,
          created_at,
          updated_at
        FROM equity_snapshots 
        WHERE user_id = $1
      `;
      
      const params = [userId];
      let paramIndex = 2;

      if (startDate) {
        query += ` AND snapshot_date >= $${paramIndex}`;
        params.push(startDate);
        paramIndex++;
      }

      if (endDate) {
        query += ` AND snapshot_date <= $${paramIndex}`;
        params.push(endDate);
        paramIndex++;
      }

      query += ` ORDER BY snapshot_date DESC LIMIT $${paramIndex}`;
      params.push(parseInt(limit));

      const result = await pool.query(query, params);
      
      res.json(await convertForDisplay(req, {
        success: true,
        data: result.rows
      }, { clone: false }));
    } catch (error) {
      console.error('Error fetching equity snapshots:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to fetch equity snapshots'
      });
    }
  },

  async createEquitySnapshot(req, res) {
    try {
      const userId = req.user.id;
      const { equityAmount, snapshotDate, notes } = req.body;

      if (!equityAmount || !snapshotDate) {
        return res.status(400).json({
          success: false,
          message: 'Equity amount and snapshot date are required'
        });
      }

      const { rate } = await getDisplayRate(userId);
      if (!rate) return res.status(503).json({ success: false, message: NO_RATE_MESSAGE });

      const result = await pool.query(
        `INSERT INTO equity_snapshots (user_id, equity_amount, snapshot_date, notes)
         VALUES ($1, $2, $3, $4)
         RETURNING id, equity_amount, snapshot_date, notes, created_at, updated_at`,
        [userId, Number(equityAmount) / rate, snapshotDate, notes]
      );

      res.status(201).json(await convertForDisplay(req, {
        success: true,
        data: result.rows[0]
      }, { clone: false }));
    } catch (error) {
      if (error.code === '23505') { // Unique constraint violation
        return res.status(409).json({
          success: false,
          message: 'Equity snapshot already exists for this date'
        });
      }
      
      console.error('Error creating equity snapshot:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to create equity snapshot'
      });
    }
  },

  async updateEquitySnapshot(req, res) {
    try {
      const userId = req.user.id;
      const { id } = req.params;
      const { equityAmount, snapshotDate, notes } = req.body;

      if (!equityAmount || !snapshotDate) {
        return res.status(400).json({
          success: false,
          message: 'Equity amount and snapshot date are required'
        });
      }

      const { rate } = await getDisplayRate(userId);
      if (!rate) return res.status(503).json({ success: false, message: NO_RATE_MESSAGE });

      const result = await pool.query(
        `UPDATE equity_snapshots 
         SET equity_amount = $1, snapshot_date = $2, notes = $3, updated_at = CURRENT_TIMESTAMP
         WHERE id = $4 AND user_id = $5
         RETURNING id, equity_amount, snapshot_date, notes, created_at, updated_at`,
        [Number(equityAmount) / rate, snapshotDate, notes, id, userId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'Equity snapshot not found'
        });
      }

      res.json(await convertForDisplay(req, {
        success: true,
        data: result.rows[0]
      }, { clone: false }));
    } catch (error) {
      if (error.code === '23505') { // Unique constraint violation
        return res.status(409).json({
          success: false,
          message: 'Equity snapshot already exists for this date'
        });
      }
      
      console.error('Error updating equity snapshot:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to update equity snapshot'
      });
    }
  },

  async deleteEquitySnapshot(req, res) {
    try {
      const userId = req.user.id;
      const { id } = req.params;

      const result = await pool.query(
        'DELETE FROM equity_snapshots WHERE id = $1 AND user_id = $2 RETURNING id',
        [id, userId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'Equity snapshot not found'
        });
      }

      res.json({
        success: true,
        message: 'Equity snapshot deleted successfully'
      });
    } catch (error) {
      console.error('Error deleting equity snapshot:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to delete equity snapshot'
      });
    }
  },

  async updateCurrentEquity(req, res) {
    try {
      const userId = req.user.id;
      const { accountEquity } = req.body;

      if (!accountEquity) {
        return res.status(400).json({
          success: false,
          message: 'Account equity is required'
        });
      }

      const { rate } = await getDisplayRate(userId);
      if (!rate) return res.status(503).json({ success: false, message: NO_RATE_MESSAGE });

      // The setting keeps the figure as typed; only the snapshot is in USD.
      await pool.query(
        'UPDATE user_settings SET account_equity = $1 WHERE user_id = $2',
        [accountEquity, userId]
      );
      settingsCache.invalidate(userId);

      // Also create a snapshot for the user's current day
      const today = await getUserLocalDate(userId);
      
      try {
        await pool.query(
          `INSERT INTO equity_snapshots (user_id, equity_amount, snapshot_date)
           VALUES ($1, $2, $3)
           ON CONFLICT (user_id, snapshot_date) 
           DO UPDATE SET equity_amount = $2, updated_at = CURRENT_TIMESTAMP`,
          [userId, Number(accountEquity) / rate, today]
        );
      } catch (snapshotError) {
        console.warn('Failed to create equity snapshot:', snapshotError);
      }

      res.json({
        success: true,
        message: 'Account equity updated successfully'
      });
    } catch (error) {
      console.error('Error updating current equity:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to update account equity'
      });
    }
  },

  async calculateKRatio(req, res) {
    try {
      const userId = req.user.id;
      const { period = 90 } = req.query; // Default to 90 days

      // Get equity snapshots for the specified period
      const endDate = new Date();
      const startDate = new Date(endDate);
      startDate.setDate(startDate.getDate() - period);

      const result = await pool.query(
        `SELECT equity_amount, snapshot_date
         FROM equity_snapshots 
         WHERE user_id = $1 AND snapshot_date >= $2 AND snapshot_date <= $3
         ORDER BY snapshot_date ASC`,
        [userId, startDate.toISOString().split('T')[0], endDate.toISOString().split('T')[0]]
      );

      const snapshots = result.rows;

      const stats = equityStatistics(snapshots);
      if (!stats) {
        return res.json({
          success: true,
          data: {
            kRatio: null,
            message: 'K-Ratio requires at least 3 valid equity snapshots on distinct dates.'
          }
        });
      }

      res.json({
        success: true,
        data: {
          kRatio: stats.k_ratio,
          period: period,
          dataPoints: snapshots.length,
          averageReturn: stats.average_return,
          standardDeviation: stats.standard_deviation,
          startDate: startDate.toISOString().split('T')[0],
          endDate: endDate.toISOString().split('T')[0]
        }
      });
    } catch (error) {
      console.error('Error calculating K Ratio:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to calculate K Ratio'
      });
    }
  }
};

module.exports = equityController;