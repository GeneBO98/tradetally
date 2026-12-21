/**
 * Date-only exports give every fill on a day the same time, so row order is the
 * only record of which came first. Many brokers list the newest row at the top;
 * reading those rows top-down turns a day trade into its mirror image.
 *
 * Dates that run downward settle it. When every row shares one date, fall back
 * to rows that say whether they opened or closed a position.
 *
 * @param {Array<{date: string, key: string, effect: 'open'|'close'|null}>} rows
 *   ISO dates, in file order
 */
function isNewestFirst(rows) {
  let descending = 0;
  for (let i = 1; i < rows.length; i++) {
    const previous = rows[i - 1].date;
    const current = rows[i].date;
    if (previous && current && previous !== current) descending += previous > current ? 1 : -1;
  }
  if (descending !== 0) return descending > 0;

  const effects_by_day = new Map();
  for (const row of rows) {
    if (!row.effect) continue;
    const day = `${row.key}|${row.date}`;
    if (!effects_by_day.has(day)) effects_by_day.set(day, []);
    effects_by_day.get(day).push(row.effect);
  }
  let votes = 0;
  for (const effects of effects_by_day.values()) {
    const first = effects[0];
    const last = effects[effects.length - 1];
    if (first !== last) votes += first === 'close' ? 1 : -1;
  }
  return votes > 0;
}

module.exports = { isNewestFirst };
