const db = require('../config/database');

class StockSplit {
  static async create(splitData) {
    const { symbol, splitDate, fromFactor, toFactor, ratio } = splitData;
    
    const query = `
      INSERT INTO stock_splits (symbol, split_date, from_factor, to_factor, ratio)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (symbol, split_date) DO UPDATE SET
        from_factor = EXCLUDED.from_factor,
        to_factor = EXCLUDED.to_factor,
        ratio = EXCLUDED.ratio,
        updated_at = CURRENT_TIMESTAMP
      RETURNING *
    `;
    
    const values = [symbol, splitDate, fromFactor, toFactor, ratio];
    const result = await db.query(query, values);
    return result.rows[0];
  }

  static async findBySymbol(symbol, startDate = null) {
    let query = `
      SELECT * FROM stock_splits
      WHERE symbol = $1
    `;
    const values = [symbol];
    
    if (startDate) {
      query += ` AND split_date >= $2`;
      values.push(startDate);
    }
    
    query += ` ORDER BY split_date DESC`;
    
    const result = await db.query(query, values);
    return result.rows;
  }

  static async markAllProcessed() {
    await db.query('UPDATE stock_splits SET processed = TRUE, updated_at = CURRENT_TIMESTAMP WHERE NOT processed');
  }

  static async getAdjustmentsForTrade(tradeId) {
    const query = `
      SELECT tsa.*, ss.symbol, ss.split_date, ss.from_factor, ss.to_factor
      FROM trade_split_adjustments tsa
      JOIN stock_splits ss ON tsa.split_id = ss.id
      WHERE tsa.trade_id = $1
      ORDER BY ss.split_date DESC
    `;
    
    const result = await db.query(query, [tradeId]);
    return result.rows;
  }

  static async updateCheckLog(symbol, splitsFound = 0, errorMessage = null) {
    const query = `
      INSERT INTO stock_split_check_log (symbol, last_checked_at, splits_found, error_message)
      VALUES ($1, CURRENT_TIMESTAMP, $2, $3)
      ON CONFLICT (symbol) DO UPDATE SET
        last_checked_at = CURRENT_TIMESTAMP,
        splits_found = stock_split_check_log.splits_found + EXCLUDED.splits_found,
        error_message = EXCLUDED.error_message
      RETURNING *
    `;
    
    const values = [symbol, splitsFound, errorMessage];
    const result = await db.query(query, values);
    return result.rows[0];
  }

  /**
   * Open-trade symbols whose last split check is older than `hoursAgo`.
   * `activeUserIds` (array) limits the result to positions held by those
   * users; null means every open position counts. Least recently checked
   * symbols come first so a run that gets cut short still makes progress.
   */
  static async getSymbolsToCheck(hoursAgo = 24, activeUserIds = null) {
    const query = `
      SELECT t.symbol
      FROM trades t
      LEFT JOIN stock_split_check_log l ON l.symbol = t.symbol
      WHERE t.exit_price IS NULL
        AND t.symbol IS NOT NULL AND t.symbol != ''
        AND ($2::uuid[] IS NULL OR t.user_id = ANY($2::uuid[]))
        AND (l.last_checked_at IS NULL
             OR l.last_checked_at <= NOW() - make_interval(hours => $1::int))
      GROUP BY t.symbol, l.last_checked_at
      ORDER BY l.last_checked_at ASC NULLS FIRST, t.symbol
    `;

    const result = await db.query(query, [Math.max(1, parseInt(hoursAgo, 10) || 24), activeUserIds]);
    return result.rows.map(row => row.symbol);
  }
}

module.exports = StockSplit;
