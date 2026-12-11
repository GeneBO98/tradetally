# Anonymous Error Reporting

TradeTally can optionally send anonymous error counts back to the project so we
can find and fix bugs that self-hosted installs run into. It is **off by
default** and only an admin can turn it on.

This page lists every field that is sent. If something is not on this page, it
is not sent. The code lives in a single file,
[`backend/src/services/errorTelemetry.js`](backend/src/services/errorTelemetry.js),
and a test (`backend/tests/services/errorTelemetry.test.js`) fails if the
payload and this page ever disagree.

## Turning it on or off

- **Settings > System > Anonymous error reporting** (admins only). The same
  screen shows the exact report that will be sent next and the last report
  that was sent.
- `TELEMETRY_DISABLED=true` or `DO_NOT_TRACK=1` forces it off, regardless of
  the admin setting. Use this if you manage your install as code and want a
  guarantee.
- Turning it off deletes the install ID and any counts that have not been sent
  yet. While it is off, nothing is recorded.

## How it works

1. When an unexpected server error happens (an HTTP 500, or an error the app
   logs with a stack trace), TradeTally reduces it to a fingerprint: the error
   type, the error code, the route template, and where in TradeTally's own
   code it happened.
2. Identical fingerprints are counted, not stored individually. At most 200
   distinct fingerprints are kept.
3. Once a day the counts are sent in one small JSON report, and the sent
   counts are cleared. The first report goes out a day after opting in. A
   report is sent even on days with no errors, so we know how many installs
   are reporting at all.

The report is sent with an HTTPS `POST` to
`https://telemetry.tradetally.io/v1/report` (change it with
`TELEMETRY_ENDPOINT`). The receiving service is a Cloudflare Worker with a
Cloudflare D1 database. Its code is in [`telemetry-worker/`](telemetry-worker/).
It rejects any report with a field not listed here, does not store IP
addresses, and deletes stored reports after 180 days.

## Report fields

| Field | Example | What it is |
|-------|---------|------------|
| `schema_version` | `1` | Format version of this report |
| `install_id` | `3f2a9c1e-...` | Random UUID created when you opt in. Not derived from anything on your machine. Replaced with a new one every 30 days and deleted when you opt out |
| `app_version` | `2.17.0` | TradeTally version |
| `install_type` | `docker` | `docker` or `native` |
| `node_major` | `22` | Node.js major version |
| `postgres_major` | `16` | PostgreSQL major version |
| `platform` | `linux` | Operating system family (`linux`, `darwin`, `win32`) |
| `arch` | `x64` | CPU architecture |
| `period_start` | `2026-12-02` | UTC date counting started (date only, no time) |
| `period_end` | `2026-12-03` | UTC date of the report (date only, no time) |
| `errors` | `[...]` | List of error entries, below |

## Error entry fields

| Field | Example | What it is |
|-------|---------|------------|
| `fingerprint` | `9c1e77aa4b1c9d2e` | Hash of the other fields in this entry, used to group the same error across installs |
| `kind` | `http_500` | `http_500` (a request failed with a server error) or `logged_error` (the app logged an error) |
| `error_name` | `TypeError` | Error class name. Anything that isn't a plain identifier becomes `Error` |
| `error_code` | `23505` | Error code such as a PostgreSQL code or `ECONNREFUSED`. Anything that isn't an uppercase code becomes `null` |
| `http_method` | `POST` | HTTP method, for `http_500` only |
| `route` | `/api/trades/:id` | Route **template** from the code, never the real URL. Anything that looks like data is replaced with `:value`. `unmatched` if no route matched |
| `status` | `500` | HTTP status, for `http_500` only |
| `frames` | `["src/services/tradeService.js:42 createTrade"]` | Up to 5 stack locations, only from TradeTally's own backend code, as file path relative to `backend/`, line number and function name. If the error came from a library (for example the database driver), these are the locations in TradeTally that logged it |
| `count` | `3` | How many times this happened in the period |

## What is never sent

- Error messages (they can contain symbols, account names, emails or SQL)
- Real URLs, query strings, request bodies or headers
- Trades, symbols, brokers, accounts, P&L or any other user data
- Usernames, emails, user IDs or user counts
- Hostnames, IP addresses, file paths outside the app, or environment variables
- Stack frames from third-party packages or Node.js internals

Like any HTTPS request, the receiving server sees the connecting IP address
while the request is in flight. The ingest service does not read or store it.
