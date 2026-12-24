const db = require('../config/database');

const positive = (value, max) => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number(value) <= max;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

async function getImportHistory(req, res, next) {
  try {
    const { page = '1', limit = '20', before, summary } = req.query || {};
    if (!positive(page, 2147483647) || !positive(limit, 100) ||
        (before !== undefined && (typeof before !== 'string' || !uuid.test(before))) ||
        (summary !== undefined && !['true', 'false'].includes(summary))) {
      return res.status(400).json({ error: 'Invalid import history pagination' });
    }
    const size = Number(limit);
    // Keep full rows for existing API clients. The list needs no error reports.
    const fields = summary === 'true'
      ? 'id, broker, file_name, trades_imported, trades_failed, status, created_at, completed_at'
      : '*';
    // Resolve the anchor on the server to preserve timestamp precision. The
    // extra row tells the client when to stop even after an insert at the top.
    const { rows: [result] } = await db.query(`
      WITH anchor AS (
        SELECT created_at, id FROM import_logs WHERE user_id = $1 AND id = $2::uuid
      ), items AS (
        SELECT ${fields} FROM import_logs WHERE user_id = $1
          AND ($2::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor))
        ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4
      )
      SELECT (SELECT count(*)::int FROM import_logs WHERE user_id = $1) AS total,
             EXISTS (SELECT FROM anchor) AS anchored,
             (SELECT json_agg(items ORDER BY created_at DESC, id DESC) FROM items) AS imports`,
    [req.user.id, before || null, size + 1, before ? 0 : (Number(page) - 1) * size]);
    if (before && !result.anchored) return res.status(409).json({ error: 'Refresh import history' });
    const imports = result.imports || [];
    const total = result.total;
    res.json({
      imports: imports.slice(0, size),
      pagination: { page: Number(page), limit: size, total, totalPages: Math.ceil(total / size), hasMore: imports.length > size }
    });
  } catch (error) {
    next(error);
  }
}

module.exports = getImportHistory;
