# TradeTally Telemetry Ingest

This is the service that receives the anonymous, opt-in error reports described
in [`../TELEMETRY.md`](../TELEMETRY.md). It's published so anyone can check what
happens to a report after it leaves their server.

It is a Cloudflare Worker backed by a D1 (SQLite) database.

- `POST /v1/report` accepts one report. Anything that doesn't match the
  documented fields exactly (unknown keys, free text, oversized values) is
  rejected with `422` and nothing is stored.
- `GET /v1/stats` returns public aggregates for the last 30 days: how many
  installs report, which versions they run, and the most common errors.
- Rows older than 180 days are deleted daily.

The Worker never reads the connecting IP address or request headers, and
Workers observability logs are turned off in `wrangler.toml`.

## Deploying

```bash
cd telemetry-worker
npx wrangler d1 create tradetally-telemetry   # copy the database_id into wrangler.toml
npx wrangler d1 execute tradetally-telemetry --remote --file=schema.sql
npx wrangler deploy
```

`wrangler.toml` serves the Worker on `telemetry.tradetally.io`, which is the
default `TELEMETRY_ENDPOINT` in the app. Installs send to
`https://telemetry.tradetally.io/v1/report`.

## Tests

```bash
node --test telemetry-worker/test/
```

## Running your own

If you'd rather collect reports from your own installs, deploy this Worker
under your own domain and set `TELEMETRY_ENDPOINT` on each install.
