const { realTradeSql } = require('../utils/sampleDataSql');
const db = require('../config/database');
const { fxUsd } = require('../utils/tradeFx');

const styles = ['', 'scalper', 'day_trading', 'swing', 'position'];
const focuses = ['plan', 'frequency', 'reset', 'exit', 'protect', 'review'];

async function sessions(userId) {
  // Same trade dates and sample exclusion as the weekly digest. Never send
  // identifiers, symbols, notes or dollar amounts to the playbook model.
  const { rows } = await db.query(`
    WITH recent AS (
      SELECT DISTINCT trade_date FROM trades
      WHERE user_id=$1 AND exit_price IS NOT NULL AND pnl IS NOT NULL
        AND trade_date IS NOT NULL AND ${realTradeSql()}
      ORDER BY trade_date DESC LIMIT 21
    ), ordered AS (
      SELECT t.*, row_number() OVER (PARTITION BY t.trade_date ORDER BY t.entry_time,t.id) AS sequence
      FROM trades t JOIN recent USING (trade_date)
      WHERE t.user_id=$1 AND t.exit_price IS NOT NULL AND t.pnl IS NOT NULL
        AND ${realTradeSql('t')}
    )
    SELECT to_char(t.trade_date,'YYYY-MM-DD') AS day, count(*)::int AS trades,
      count(*) FILTER (WHERE t.pnl > 0)::int AS wins,
      count(t.stop_loss)::int AS stops,
      count(*) FILTER (WHERE t.entry_time IS NOT NULL AND t.sequence > 3)::int AS later,
      count(*) FILTER (WHERE t.entry_time IS NOT NULL AND t.sequence > 3 AND t.pnl > 0)::int AS later_wins,
      count(*) FILTER (WHERE t.exit_time > t.entry_time AND t.exit_time <= t.entry_time + interval '5 minutes')::int AS short_holds,
      count(*) FILTER (WHERE t.exit_time > t.entry_time)::int AS timed,
      round(sum(${fxUsd('pnl','t')})::numeric, 2)::float AS net,
      r.kept, r.focus
    FROM ordered t LEFT JOIN practice_reviews r
      ON r.user_id=t.user_id AND r.session_day=t.trade_date
    GROUP BY t.trade_date, r.kept, r.focus ORDER BY t.trade_date DESC LIMIT 21
  `, [userId]);
  return rows;
}

function parseDraft(text) {
  const draft = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  const valid = (s, max) => typeof s === 'string' && s.trim() && s.length <= max;
  if (!valid(draft?.name,120) || !valid(draft.description,500) ||
      typeof draft.requireStopLoss !== 'boolean' ||
      !Array.isArray(draft.rules) || draft.rules.length < 2 || draft.rules.length > 6 ||
      !draft.rules.every(rule => valid(rule,255))) throw new Error('Invalid draft');
  return { name: draft.name, description: draft.description, requireStopLoss: draft.requireStopLoss, rules: draft.rules };
}

async function suggest(userId, style, focus, history) {
  const ai = require('../utils/aiService');
  const data = history.map(({ trades, wins, stops, later, later_wins, short_holds, timed }) =>
    ({ trades, wins, stops, later, later_wins, short_holds, timed }));
  const prompt = `Draft a trading journal playbook for retrospective self-grading.
Style: ${style || 'general'}. Review focus: ${focus}.
Most recent trading dates first, one row per date. Later means timed entries after the first three that day.
Short holds are up to five minutes among rows with valid holding times (timed). Do not infer early exits from duration alone. Stops counts recorded stops, never infer actual behavior from missing data.
${JSON.stringify(data)}
Return only JSON {"name":"short title","description":"one specific observed count and its limitation","requireStopLoss":false,"rules":["I ...","I ..."]}.
Include 3-5 observable yes/no process checks under 200 characters each. No market predictions, trade recommendations, performance promises or inferred motives. requireStopLoss means require a documented stop for grading. Do not claim missing data proves a mistake.`;
  const result = await ai.generateResponse(userId, prompt, { maxTokens: 650, thinkingRoom: true });
  try {
    return { draft: parseDraft(result), days: data.length };
  } catch {
    return { draft: null };
  }
}

module.exports = { sessions, styles, focuses, suggest, parseDraft };
