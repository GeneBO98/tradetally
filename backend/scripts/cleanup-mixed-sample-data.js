// Removes leftover sample data from accounts that also hold real trades.
//
// Until Nov 26 2026 every new cloud account got sample trades at signup, and
// they stayed after the user imported their own, so real futures imports
// showed seeded AAPL/NVDA/TSLA trades beside them. New accounts now opt in and
// lose the samples on their first real import; this script cleans up the
// accounts that were already mixed.
//
// Uses SampleDataService.removeForUser, so it deletes only untouched sample
// rows: trades with broker 'Sample' AND the 'sample' tag, the sample journal
// entry while its title and opening text are unedited, and the Sample Account
// only while it is unrenamed and no other trades use it. Real trades tagged
// 'sample', retitled journal entries and Sample Accounts holding real trades
// are kept. Accounts with only sample trades are not touched.
//
// Dry run by default. Review the plan, then pass --apply.
//   node scripts/cleanup-mixed-sample-data.js
//   node scripts/cleanup-mixed-sample-data.js --user=<id|email|username>
//   node scripts/cleanup-mixed-sample-data.js --user=<id|email|username> --apply
//   node scripts/cleanup-mixed-sample-data.js --apply
// After --apply, restart the backend (pm2 restart tradetally) so in-memory
// analytics caches (up to 1 hour) drop the removed trades.
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });

const db = require('../src/config/database');
const SampleDataService = require('../src/services/sampleDataService');
const activityTrackingService = require('../src/services/activityTrackingService');
const { SAMPLE_ACCOUNT_IDENTIFIER, SAMPLE_ACCOUNT_NAME } = SampleDataService;

const userArg = process.argv.find(arg => arg.startsWith('--user='));
const userFilter = userArg ? userArg.slice('--user='.length).trim() : null;
const shouldApply = process.argv.includes('--apply');
const unknownArgs = process.argv.slice(2).filter(arg => arg !== '--apply' && !arg.startsWith('--user='));

const DEMO_EMAIL = String(
  process.env.DEMO_ACCOUNT_RESET_EMAIL || process.env.DEMO_EMAIL || 'demo@example.com'
).toLowerCase();

// Same matching as SampleDataService.removeForUser.
const SAMPLE_TRADE = `t.broker = 'Sample' AND 'sample' = ANY(t.tags)`;

async function findCandidates() {
  const params = [DEMO_EMAIL];
  let userClause = '';
  if (userFilter) {
    params.push(userFilter);
    userClause = `AND (u.id::text = $2 OR lower(u.email) = lower($2) OR lower(u.username) = lower($2))`;
  }

  const result = await db.query(`
    SELECT u.id, u.username,
      (SELECT count(*) FROM trades t WHERE t.user_id = u.id AND ${SAMPLE_TRADE})::int AS sample_trades,
      (SELECT count(*) FROM trades t WHERE t.user_id = u.id AND COALESCE(t.broker, '') <> 'Sample')::int AS real_trades,
      (SELECT count(*) FROM diary_entries d
        WHERE d.user_id = u.id AND 'sample' = ANY(d.tags)
          AND d.title = 'Sample Journal Entry'
          AND d.content LIKE 'This is an example journal entry to show you how the trading journal works.%')::int AS sample_diary,
      (SELECT count(*) FROM diary_entries d WHERE d.user_id = u.id AND 'sample' = ANY(d.tags))::int AS sample_tagged_diary,
      (SELECT count(*) FROM user_accounts a
        WHERE a.user_id = u.id AND a.account_identifier = '${SAMPLE_ACCOUNT_IDENTIFIER}')::int AS sample_accounts,
      (SELECT count(*) FROM user_accounts a
        WHERE a.user_id = u.id AND a.account_identifier = '${SAMPLE_ACCOUNT_IDENTIFIER}'
          AND a.account_name = '${SAMPLE_ACCOUNT_NAME}'
          AND NOT EXISTS (
            SELECT 1 FROM trades t
             WHERE t.user_id = u.id AND t.account_identifier = '${SAMPLE_ACCOUNT_IDENTIFIER}'
               AND NOT COALESCE(${SAMPLE_TRADE}, false)
          ))::int AS removable_accounts,
      (SELECT count(*) FROM trades t
        WHERE t.user_id = u.id AND t.account_identifier = '${SAMPLE_ACCOUNT_IDENTIFIER}'
          AND COALESCE(t.broker, '') <> 'Sample')::int AS real_on_sample_account
    FROM users u
    WHERE lower(u.email) <> $1
      ${userClause}
      AND EXISTS (SELECT 1 FROM trades t WHERE t.user_id = u.id AND ${SAMPLE_TRADE})
      AND EXISTS (SELECT 1 FROM trades t WHERE t.user_id = u.id AND COALESCE(t.broker, '') <> 'Sample')
    ORDER BY u.created_at
  `, params);
  return result.rows;
}

function describe(row) {
  const kept = [];
  const keptDiary = row.sample_tagged_diary - row.sample_diary;
  if (keptDiary > 0) kept.push(`${keptDiary} edited journal entr${keptDiary === 1 ? 'y' : 'ies'}`);
  if (row.sample_accounts > row.removable_accounts) {
    kept.push(`Sample Account (${row.real_on_sample_account} real trades on it, or renamed)`);
  }
  return `${row.username} (${row.id}): remove ${row.sample_trades} sample trades, ` +
    `${row.sample_diary} journal entr${row.sample_diary === 1 ? 'y' : 'ies'}, ` +
    `${row.removable_accounts} account(s); ${row.real_trades} real trades stay` +
    (kept.length ? `; also kept: ${kept.join(', ')}` : '');
}

async function main() {
  if (unknownArgs.length) {
    throw new Error(`Unknown argument(s): ${unknownArgs.join(' ')}`);
  }
  // Before 534649be, removeForUser deleted anything tagged 'sample', including
  // real trades and users' own journal entries. Refuse to run against it.
  if (!SAMPLE_ACCOUNT_IDENTIFIER || !SAMPLE_ACCOUNT_NAME || typeof SampleDataService.removeAfterRealImport !== 'function') {
    throw new Error('This checkout has the old tag-only sample removal. Update to 534649be or later first.');
  }

  const candidates = await findCandidates();
  console.log(`${shouldApply ? 'APPLY' : 'DRY RUN'}: ${candidates.length} account(s) with sample trades beside real ones` +
    (userFilter ? ` matching "${userFilter}"` : ''));
  if (userFilter && candidates.length === 0) {
    console.log('No mixed account matches that user (unknown user, no sample trades, or no real trades).');
  }

  const totals = { sample_trades: 0, sample_diary: 0, removable_accounts: 0, real_trades: 0 };
  for (const row of candidates) {
    console.log(`  ${describe(row)}`);
    for (const key of Object.keys(totals)) totals[key] += row[key];
  }
  console.log(`Totals: ${totals.sample_trades} sample trades, ${totals.sample_diary} journal entries, ` +
    `${totals.removable_accounts} accounts to remove; ${totals.real_trades} real trades untouched`);

  if (!shouldApply) {
    console.log('Dry run only. Re-run with --apply to remove.');
    return;
  }

  let removedTrades = 0;
  const failures = [];
  for (const row of candidates) {
    try {
      const result = await SampleDataService.removeForUser(row.id);
      removedTrades += result.trades_deleted;
      activityTrackingService.trackEvent(row.id, 'sample_data.auto_removed', 'onboarding', {
        source: 'mixed_account_cleanup',
        trades_deleted: result.trades_deleted
      });
      console.log(`  removed for ${row.username}: ${result.trades_deleted} trades, ` +
        `${result.diary_entries_deleted} journal, ${result.accounts_deleted} accounts`);
    } catch (error) {
      failures.push(row.username);
      console.error(`  FAILED for ${row.username} (${row.id}): ${error.message}`);
    }
  }
  await activityTrackingService.flush();

  console.log(`Done: removed ${removedTrades} sample trades from ${candidates.length - failures.length} account(s)` +
    (failures.length ? `; ${failures.length} failed: ${failures.join(', ')}` : ''));
  console.log('Restart the backend (pm2 restart tradetally) so in-memory analytics caches refresh.');
  if (failures.length) process.exitCode = 1;
}

main()
  .catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    try { await db.pool?.end?.(); } catch (_) { /* ignore */ }
    process.exit(process.exitCode || 0);
  });
