const router = require('express').Router();
const { getUserLocalDate } = require('../utils/timezone');
const db = require('../config/database');
const practice = require('../services/practice');
const { createRateLimiter } = require('../utils/rateLimit');
const { runInBackground } = require('../middleware/background');
const limit = createRateLimiter({ windowMs: 900000, max: 6, message: 'Please wait before generating another draft.' });
const handler = fn => async (req, res, next) => {
  try { await fn(req.user.id, req.body || {}, res); } catch (err) { next(err); }
};
const valid = ({style,focus}) => practice.styles.includes(style) && practice.focuses.includes(focus);

router.get('/', handler(async (id, _, res) => {
  const { rows } = await db.query(`SELECT style, focus, to_char(started_on, 'YYYY-MM-DD') AS started_on FROM practice_profiles WHERE user_id=$1`, [id]);
  res.json({ profile: rows[0] || null, sessions: await practice.sessions(id) });
}));

router.put('/', handler(async (id, body, res) => {
  if (!valid(body)) return res.sendStatus(400);
  const { rows } = await db.query(`INSERT INTO practice_profiles (user_id,style,focus,started_on) VALUES ($1,$2,$3,$4)
    ON CONFLICT(user_id) DO UPDATE SET style=excluded.style, focus=excluded.focus,
    started_on=CASE WHEN practice_profiles.focus=excluded.focus THEN practice_profiles.started_on ELSE excluded.started_on END
    RETURNING style,focus,to_char(started_on, 'YYYY-MM-DD') AS started_on`, [id,body.style,body.focus,await getUserLocalDate(id)]);
  res.json(rows[0]);
}));

router.put('/review', handler(async (id, { day, kept, focus }, res) => {
  if (typeof kept !== 'boolean' || !practice.focuses.includes(focus) ||
      !(await practice.sessions(id)).some(s => s.day === day)) return res.sendStatus(400);
  const result = await db.query(`INSERT INTO practice_reviews (user_id,session_day,focus,kept)
    SELECT user_id,$2,focus,$3 FROM practice_profiles WHERE user_id=$1 AND focus=$4 AND $2::date >= started_on
    ON CONFLICT(user_id,session_day) DO UPDATE SET kept=excluded.kept
    WHERE practice_reviews.focus=excluded.focus`, [id,day,kept,focus]);
  res.sendStatus(result.rowCount ? 204 : 409);
}));

router.post('/suggest', limit, runInBackground('playbook_draft', handler(async (id, body, res) => {
  if (!valid(body) || body.consent !== true) return res.sendStatus(400);
  const history = await practice.sessions(id);
  if (history.reduce((n,s) => n+s.trades,0) < 5)
    return res.status(422).json({ message: 'Close at least five real trades first. You can use a starter template now.' });
  try {
    res.json({ ...await practice.suggest(id, body.style, body.focus, history), style: body.style });
  } catch {
    res.status(503).json({message: 'Check AI settings or use a starter template.'});
  }
})));
module.exports = router;
