// Without arguments fetch missing history using the configured market feed.
// --import accepts operator-staged responses from the same provider, one
// {symbol,start,finish,splits} per line. Never enqueue live share adjustments.
const fs = require('node:fs');
const db = require('../src/config/database');
const { backfill, persist, validate } = require('../src/services/splitHistory');

async function main() {
  const [, , mode, file] = process.argv;
  if (!mode) return backfill();
  if (mode !== '--import' || !file) throw Error('Expected --import PATH');
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const today = new Date().toISOString().slice(0, 10);
  let count = 0;
  for (const { symbol, start, finish, splits } of rows) {
    if (!symbol || start > finish || finish > today) throw Error('Invalid coverage');
    count += validate(symbol, splits, start, finish).length;
  }
  await db.withTransaction(async client => {
    for (const row of rows) await persist(client, row);
  });
  console.log('Imported split history', { symbols: rows.length, events: count });
}

main().then(() => process.exit(0)).catch(error => { console.error(error.message); process.exit(1); });
