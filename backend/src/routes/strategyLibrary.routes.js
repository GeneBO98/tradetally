const router = require('express').Router();
const db = require('../config/database');
const { createRateLimiter } = require('../utils/rateLimit');
const library = require('../services/strategyLibrary');
const { runInBackground } = require('../middleware/background');
const limit = createRateLimiter({ windowMs: 900000, max: 10, message: 'Please wait before requesting another draft.' });
const handle = fn => async (req, res, next) => {
  try { await fn(req, res); } catch (err) { next(err); }
};

router.get('/', handle(async (req, res) => {
  const offset = Number(req.query.offset || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) return res.sendStatus(400);
  const community = req.query.community === 'true';
  const { rows } = await db.query(`SELECT id, rules, shared FROM strategy_library
    WHERE ${community ? 'shared AND user_id <> $1' : 'user_id = $1'}
    ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET $2`, [req.user.id, offset]);
  res.json({ strategies: rows.slice(0, 20), more: rows.length > 20 });
}));

router.post('/', handle(async (req, res) => {
  const spec = req.body?.rules;
  if (!library.valid(spec)) return res.status(400).json({ error: 'Invalid strategy rules.' });
  const { rows } = await db.query('INSERT INTO strategy_library (user_id, rules) VALUES ($1,$2) RETURNING id, rules, shared',
    [req.user.id, spec]);
  res.status(201).json(rows[0]);
}));

router.patch('/:id', handle(async (req, res) => {
  if (typeof req.body?.shared !== 'boolean') return res.sendStatus(400);
  const result = await db.query('UPDATE strategy_library SET shared=$3 WHERE id::text=$1 AND user_id=$2',
    [req.params.id, req.user.id, req.body.shared]);
  res.sendStatus(result.rowCount ? 204 : 404);
}));

router.delete('/:id', handle(async (req, res) => {
  const result = await db.query('DELETE FROM strategy_library WHERE id::text=$1 AND user_id=$2', [req.params.id, req.user.id]);
  res.sendStatus(result.rowCount ? 204 : 404);
}));

router.post('/draft', limit, runInBackground('strategy_draft', async (req, res) => {
  const text = req.body?.text;
  if (req.body?.consent !== true || typeof text !== 'string' || !text.trim() || text.length > 6000) return res.sendStatus(400);
  try {
    const rules = await library.draft(req.user.id, text);
    if (!rules) return res.status(422).json({ error: 'Could not translate all rules. Try a more specific description.' });
    res.json({ rules });
  } catch (error) {
    if (/credit/i.test(error.message)) return res.status(402).json({ error: 'Insufficient AI credits.' });
    res.status(503).json({ error: 'Draft unavailable. Check your AI settings.' });
  }
}, { input: req => req.body?.text?.slice?.(0, 6000) }));
module.exports = router;
