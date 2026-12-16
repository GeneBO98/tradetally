const AppError = require('../utils/AppError');
const { hasGroupedShape, deriveAction, isOpeningFill } = require('./pnlEngine');

// Only project aggregate edits onto fills when the correspondence is unambiguous.
// A replacement execution array always takes precedence over aggregate fields.
function applyExecutionEdits(current, updates, executions) {
  const rows = executions.map(row => ({ ...row }));
  const changed = (field, column) => updates[field] !== undefined &&
    (updates[field] == null || current[column] == null
      ? updates[field] != current[column]
      : Number(updates[field]) !== Number(current[column]));
  const timeChanged = (field, column) => updates[field] !== undefined &&
    (updates[field] == null || current[column] == null
      ? updates[field] != current[column]
      : +new Date(updates[field]) !== +new Date(current[column]));
  const entry_time = timeChanged('entryTime', 'entry_time');
  const exit_time = timeChanged('exitTime', 'exit_time');
  const entry_price = changed('entryPrice', 'entry_price');
  const exit_price = changed('exitPrice', 'exit_price');
  const quantity = changed('quantity', 'quantity');
  const side = updates.side ?? current.side;
  const grouped = hasGroupedShape(rows);
  const ambiguous = () => {
    throw new AppError(400, { error: 'Edit the individual executions to change a multi-fill position.' });
  };

  if (entry_time || exit_time || entry_price || exit_price || quantity || side !== current.side) {
    const reopen = (exit_price && updates.exitPrice === null) || (exit_time && updates.exitTime === null);
    if (grouped) {
      if (rows.length !== 1) ambiguous();
      const leg = rows[0];
      const set = (field, legacy, value) => {
        // Preserve the stored shape for legacy editor clients.
        if (legacy in leg) leg[legacy] = value;
        if (field in leg || !(legacy in leg)) leg[field] = value;
      };
      if (entry_price) set('entry_price', 'entryPrice', updates.entryPrice);
      if (entry_time) set('entry_time', 'entryTime', updates.entryTime);
      if (exit_price || reopen) set('exit_price', 'exitPrice', reopen ? null : updates.exitPrice);
      if (exit_time || reopen) set('exit_time', 'exitTime', reopen ? null : updates.exitTime);
      if (!reopen && (exit_price || exit_time) &&
          ((leg.exit_price ?? leg.exitPrice) == null || !(leg.exit_time ?? leg.exitTime))) {
        throw new AppError(400, { error: 'Supply both exit price and time to close the trade.' });
      }
      if (quantity) leg.quantity = updates.quantity;
      if (side !== current.side) leg.side = side;
    } else {
      const opening = row => isOpeningFill(deriveAction(row, current.side), current.side);
      const entries = rows.filter(opening);
      const exits = rows.filter(row => !opening(row));
      if (entries.length !== 1 || exits.length > 1) ambiguous();
      const entry = entries[0];
      let exit = exits[0];
      if (exit && (quantity || side !== current.side) && Number(entry.quantity) !== Number(exit.quantity)) ambiguous();
      if (entry_price) entry.price = updates.entryPrice;
      if (entry_time) entry.datetime = updates.entryTime;
      if (reopen && exit) {
        rows.splice(rows.indexOf(exit), 1);
        exit = null;
      } else if (!exit && !reopen && (exit_price || exit_time)) {
        const price = updates.exitPrice ?? current.exit_price;
        const datetime = updates.exitTime ?? current.exit_time;
        if (price == null || !datetime) {
          throw new AppError(400, { error: 'Supply both exit price and time to close the trade.' });
        }
        exit = { action: side === 'short' ? 'buy' : 'sell', price, datetime, quantity: entry.quantity };
        rows.push(exit);
      }
      if (exit && exit_price) exit.price = updates.exitPrice;
      if (exit && exit_time) exit.datetime = updates.exitTime;
      if (quantity) for (const row of rows) row.quantity = updates.quantity;
      if (side !== current.side) {
        entry.action = side === 'short' ? 'sell' : 'buy';
        if (exit) exit.action = side === 'short' ? 'buy' : 'sell';
      }
    }
  }

  // Preserve each cost's existing allocation. For a newly supplied cost use
  // the same quantity weighting as the engine's import fallback.
  for (const field of ['commission', 'fees']) {
    if (!changed(field, field)) continue;
    const total = rows.reduce((sum, row) => sum + Number(row[field] || 0), 0);
    const weight = row => total ? Number(row[field] || 0) : Math.abs(Number(row.quantity));
    const denominator = total || rows.reduce((sum, row) => sum + weight(row), 0);
    if (!denominator) ambiguous();
    for (const row of rows) row[field] = Number(updates[field] || 0) * weight(row) / denominator;
  }
  return rows;
}

module.exports = { applyExecutionEdits };
