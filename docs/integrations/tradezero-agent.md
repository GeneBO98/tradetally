# TradeZero agent instructions

Use the [setup guide](tradezero.md) for a personal TradeTally installation. For a service connecting other people's accounts, follow [TradeZero's partner guidance](https://developer.tradezero.com/docs/documentation/oauth-partner-guide). Do not collect customer keys.

## Guide the account owner

1. Confirm this is their private server and confirm the account is Live. Paper has no order history. Check the sync start date and prior CSV coverage. Check for an existing connection before suggesting another. Report only masked identifiers.
2. Check for the adapter, the broker type migration, the personal-use flag and a configured encryption key. Inspect presence only. Never dump environment variables or rendered Compose configuration. Verify backups before an authorized upgrade. Avoid changing the existing encryption key.
3. Hand the portal and credential dialog to the owner. They handle login, agreements, API access, key generation and secret entry. Stop screen capture and request logging during entry. Never request keys in chat, extract them from storage, regenerate them, or place a test order.
4. Verify the selected account and environment. Explain that **Connect** checks credentials and **Sync Now** writes journal records. For an authorized first import, keep scheduling off, inspect warnings and compare fills with a statement. If prior imports overlap, establish a safe boundary before importing. Never delete or rewrite trades to force a match.
5. Repeat unchanged history to check idempotence. Enable the requested schedule only after reconciling counts and positions. Report environment, masked account, date range, inserted/updated/skipped counts, warnings and next scheduled time. If disabled, say so. Distinguish mocked tests from live verification.
6. On failures check the [troubleshooting table](tradezero.md#troubleshooting). Keep automation paused if quantities or P&L disagree. Reconnect in place for credential changes. Leave unrelated brokers alone.

## Maintain the integration

- The backend registry in `backend/src/services/brokerSync/credentialBrokers.js` serves the form through `GET /api/broker-sync/providers`. Only expose the provider on explicit opt-in. Keep the existing tier and authentication checks.
- The generic modal submits to `POST /api/broker-sync/connections/credential/tradezero`. Preserve the existing encrypted bundle and the unique user, broker, environment and account identity. Never log the body or an Axios error carrying headers.
- In `tradezeroService.js` keep the host fixed and redirects disabled. Allow only `GET /v1/api/accounts` and `GET /v1/api/accounts/{id}/orders-with-pagination/start-date/{YYYY-MM-DD}`. Use the saved account ID for Test Connection and every sync. Verify `accountType`. Keep the full account ID for position matching, including after a disconnect. Use masked labels only for display. Never infer the environment from a prefix.
- Keep pagination bounded and sequential across windows. Enforce [one history request per second](https://developer.tradezero.com/docs/documentation/rate-limits) with no burst. Back off on HTTP 429 from 2 seconds to 60 seconds with a bounded retry count. Reject incomplete results before writing. Preserve Eastern execution times, stable account-scoped fill IDs and the shared position-cycle importer. Test short covers, overlapping pages, retry limits, partial closes, and masked errors using synthetic fixtures.
- Keep the form, connection card, reconnect path and settings range consistent. No provider keys belong in client configuration or fixtures. Keep the README, deployment templates and setup guide in sync.

Run from the repository root with its pinned Node and pnpm versions.

```sh
pnpm --dir backend exec jest --runInBand tests/services/brokerSync.tradezero.test.js tests/controllers/brokerSync.credentialBrokers.test.js tests/utils/logSanitizer.test.js
pnpm --dir frontend exec vitest run src/views/BrokerSyncView.test.js src/components/broker-sync/ConnectionSettingsModal.test.js
bash scripts/check-public-clean.sh HEAD
bash tests/repository-boundaries.test.sh
```

For the database test, set `TEST_DATABASE_URL` to an isolated disposable PostgreSQL 16 database. The suite applies migrations and can truncate tables. Never point it at a journal. Run `pnpm --dir backend run test:integration tradezero.int.test.js`. Assert one encrypted connection after reconnect and one trade after replay, then remove the scratch database.
