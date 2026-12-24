# Trading Calculation Regression Tests

Trading-core calculations are release-blocking. Any change that touches P&L,
commissions, fees, import mapping, broker sync, analytics SQL, trade filters, or
R-value logic must add or update a fixture in:

`tests/fixtures/trading-calculation-contracts.json`

The fixture is shared by backend Jest tests and frontend Vitest tests so stored
trade values, analytics totals, and displayed gross/net P&L stay aligned.

Before merging calculation changes, run:

```bash
pnpm --dir backend test
pnpm --dir frontend test:run
```

These commands also run in GitHub Actions on pull requests and on `develop` /
`main` pushes before Docker images are built.

## Real-Postgres integration suite

The unit suites mock the database, so SQL semantics are only verified by the
opt-in integration suite in `backend/tests/integration/`. It runs the real
Express app and real migrations against a scratch database and covers the CSV
import pipeline end to end plus `TradeQueries.getAnalytics` (including the
whole-trade position grouping mode).

```bash
docker run -d --name tradetally-test-pg -p 5440:5432 \
  -e POSTGRES_USER=tradetally -e POSTGRES_PASSWORD=testpass \
  -e POSTGRES_DB=tradetally_test postgres:16-alpine

TEST_DATABASE_URL=postgres://tradetally:testpass@localhost:5440/tradetally_test \
  pnpm --dir backend test:integration
```

CI runs this automatically with a Postgres service container. Never point
`TEST_DATABASE_URL` at a real database.

## Reporting dates and partial exits

The shared `close_only_edit_cases` fixtures cover saves of imported exits whose
opening history is missing. Preserve their close fields and leave P&L unknown;
an unmatched exit does not establish an open position or a zero-cost entry.

Trade search matches either endpoint of a position. The dashboard and monthly
performance reports attribute net and gross P&L and total R to individual
realized exits in the journal timezone. A partially closed position can
therefore contribute profit or loss before it contributes a completed trade.
Completed trade counts, win rates and per-trade averages use the final exit
day. Maximum drawdown starts at zero and follows cumulative daily net P&L
within the selected period.

The saved P&L of a closed trade is the figure every page shows. When its fills
are incomplete, daily attribution puts the difference on the last exit so the
days still add up to it. `profit_repair_cases` covers the corrections the
position repair job makes to trades saved with a profit their fills disprove.

When testing a trade across a month boundary, verify that summing both
months' realized amounts matches the combined period. Include a position
with equal and opposite partial exits and check its daily R values separately.

Migration 939 repairs stale close fields only for stamped buy/sell fills with
reconciling quantities, timestamps and net P&L. It cannot reconstruct edits
that were never persisted. The PostgreSQL regression test in
`tests/integration/tradeQueries.analytics.int.test.js` runs the repair inside
a rolled-back transaction against the integration database.

## Import quantities

CSV, broker sync, and webhook imports use `src/utils/tradeQuantity.js` for quantities.
Round each fill to eight decimal places, with ties away from zero, before matching.
Use `addQuantity` for balances and subtract by passing a negative delta.
A balance of `0.00000001` is still open. Only zero is flat.
Instrument-specific whole-contract validation still applies.

Run the `import_quantities` cases from the shared fixture through new fill-based
importers. Check the final quantity, close state, and P&L for each round trip.

## Import interpretation

`tests/utils/csvParser.importMath.test.js` checks imports against the P&L that
`Trade.create` stores, because the parser's own `pnl` is not saved. When a
parser changes, cover these cases:

- An option never matches a stored share position of the same ticker. Look up
  stored positions through `src/utils/positionKeys.js`.
- The broker's asset class decides between a share and a future. Without one, a
  symbol is only a future when `isPlausibleFuturesSymbol` accepts it.
- Importing the same file again writes nothing, including when the rows were
  saved by an earlier version under another symbol, side or instrument type.
- A trade is converted to USD once. Converted fills carry `converted_to_usd`.
