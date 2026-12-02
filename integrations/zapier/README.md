# TradeTally for Zapier

A Zapier Platform CLI integration for TradeTally. This folder is a standalone
npm project. It is not part of the pnpm workspace, and the Docker build does
not copy it.

| Kind | Key | What it does | Endpoint |
| --- | --- | --- | --- |
| Trigger (REST hook) | `new_trade` | A trade is created by hand, in the app, or through the API | `trade.created` webhook |
| Trigger (REST hook) | `trade_updated` | A trade is edited (fields, tags, fills, images, charts, split) | `trade.updated` webhook |
| Trigger (REST hook) | `import_completed` | A CSV import finishes. Optional filter: success or failure | `import.completed` webhook |
| Trigger (REST hook) | `broker_sync_completed` | A broker sync finishes. Optional filter: success or failure | `broker_sync.completed` webhook |
| Trigger (REST hook) | `price_alert_triggered` | A price alert fires. Optional symbol filter | `price_alert.triggered` webhook |
| Trigger (hidden) | `trade_list` | Fills the Trade dropdown in Find Trade | `GET /api/v1/trades` |
| Create | `create_trade` | Adds a trade. A duplicate returns the existing trade with `duplicate: true` | `POST /api/v1/trades` |
| Search | `find_trade` | Finds a trade by ID, or by exact symbol, trade date and side | `GET /api/v1/trades/:id`, `GET /api/v1/trades` |

Each Zap creates its own webhook subscription with `POST /api/v1/webhooks`,
for one event type only. It deletes the subscription with
`DELETE /api/v1/webhooks/:id` when the Zap is turned off. Each delivery's
`X-TradeTally-Signature` is checked against the secret returned at subscribe
time, over the raw body Zapier received, and its `X-TradeTally-Timestamp`
must be within 15 minutes of Zapier's clock (`SIGNATURE_TOLERANCE_SECONDS` in
`lib/hooks.js`). The check fails closed: a delivery with a wrong or missing
signature, a stale timestamp, or no stored secret is halted and shown in Zap
history. TradeTally sends each delivery once, so one that Zapier holds past
the window is lost.

Notes:

- **Trade events carrying only an ID:** some `trade.updated` events (bulk
  edits, splits) carry just the trade ID. The integration fetches the current
  trade for these.
- **Imports and broker syncs:** they do not emit `trade.created`. Use Import
  Completed or Broker Sync Completed for those.
- **Editor test data:** TradeTally has no API-key-accessible list of past
  imports, broker syncs or fired alerts. For those three triggers, the test
  step in the Zap editor returns the static sample.

## Authentication

The integration uses an API key with Zapier's `custom` auth type. The key is
sent as `X-API-Key`.

- **Creating a key:** on the TradeTally Profile page, under API keys. API keys
  are a Pro feature, and so are webhooks.
- **Permissions:** the key needs read and write permission. The search needs
  read (`trades:read`). Create Trade and every trigger need write
  (`trades:write`): turning a trigger on creates a webhook in TradeTally and
  turning it off deletes it, and `/api/v1/webhooks` only accepts keys with
  `trades:write`.
- **Server URL:** an optional field for self-hosted servers. It must be https
  and reachable from the internet.
- **Connection test:** calls `GET /api/v1/trades/recent?limit=1`.
- **Connection label:** shows the server host only. No API-key-accessible
  "who am I" endpoint exists yet.

## Before it works end to end: backend changes

These are required before the triggers work against production. The Zapier
code and its tests already assume them.

1. **`/api/v1/webhooks` must accept API keys.** Done in
   `backend/src/routes/v1/webhook.routes.js`: it uses `flexibleAuth` and
   `requiresTier('pro')`. API keys need `trades:read` and `trades:write` on
   every webhook route, so a read-only key cannot redirect events, remove the
   user's webhooks, or read their destination URLs and custom headers.
   `requireApiScope` lets JWT callers through unchanged. Dedicated
   `webhooks:read` / `webhooks:write` scopes would be finer-grained.
2. **Production must set `ENABLE_V1_WEBHOOKS=true`.** Without it the
   `/api/v1/webhooks` router is not mounted, and subscribe gets a 404.
3. **Recommended, not blocking:**
   - **Identity endpoint:** an API-key-accessible "who am I" endpoint for the
     connection label, such as `GET /api/v1/users/profile` behind
     `flexibleAuth`.
   - **List endpoints:** API-key-accessible lists of recent imports, broker
     syncs and fired price alerts, so the editor can show real test data
     instead of the sample.
   - **Payload casing:** consistent `import.completed` payloads. Today success
     uses snake_case (`import_id`, `trades_imported`) and failure uses
     camelCase (`importId`, `status: 'failed'`). The integration handles both.
   - **Retries:** webhook delivery makes one attempt with no retry. After 5
     consecutive failures the subscription is disabled. A short Zapier outage
     can therefore turn off a user's Zap without the user knowing.

   - **Price Alert subscriptions in the app UI:** a Price Alert Triggered
     subscription (one event type, `price_alert.triggered`) also appears in
     the app's price-alert webhook manager, because
     `priceAlertWebhooks.controller.js` lists every webhook with exactly that
     event set. Users can test, edit or delete it from there. Rotating its
     secret there makes this Zap halt every delivery, because the signature no
     longer matches. Consider hiding subscriptions whose description starts
     with `Zapier:` from that list, or adding a source column.

### Journal and diary entries: not built

There is no create action for journal or diary entries. Both possible
endpoints accept session JWTs only:

- `POST /api/v1/trades/:id/journal`
- `POST /api/diary`

To add an "Add Journal Entry" action, expose one of these through
`flexibleAuth` with a write scope, for example `journal:write` or the existing
`trades:write`. The integration should not call session routes.

- **Trade journal:** `POST /api/v1/trades/:id/journal`, validated by
  `schemas.journalEntry`.
- **Daily diary:** `POST /api/v1/diary`, validated by
  `schemas.createDiaryEntry`. The fields are `entryDate`, `title`,
  `marketBias`, `content`, `keyLevels`, `watchlist`, `linkedTrades`, `tags`,
  `followedPlan` and `lessonsLearned`.

## Local development

```bash
cd integrations/zapier
npm install
npm test                                  # jest + nock, no network access
npx zapier-platform validate              # schema + Zapier's integration checks
npx zapier-platform validate --without-style   # offline, schema only
```

As of CLI v19 the command is `zapier-platform`. The old `zapier` binary has
been removed. If you install the CLI globally, use
`npm i -g zapier-platform-cli@19.3.0`.

`npx zapier-platform validate` currently shows two non-blocking warnings, both
about the self-hosted `server_url` field:

- **D002:** a direct help link is suggested.
- **D026:** manual domain validation is suggested. The code already rejects
  anything that is not a valid https URL.

## Pushing to Zapier (private first)

```bash
npx zapier-platform login                 # opens a browser, stores ~/.zapierrc
npx zapier-platform register "TradeTally" # once; writes .zapierapprc (commit it)
npx zapier-platform push                  # builds and uploads version 1.0.0
npx zapier-platform users:add you@example.com 1.0.0   # invite testers
```

Then connect a Pro account in the Zapier editor, build a Zap with each trigger,
and turn it on. Make one real change in TradeTally for each trigger and confirm
it reaches Zap history.

**First live check:** run a New Trade Zap and confirm it receives the event.
The signature check reads `bundle.rawRequest`, using the `Http-` prefixed
headers and the raw body, as documented by Zapier. If a real delivery is
halted with "not signed with this Zap's webhook secret", the raw request
differs from that documentation (or the clocks are more than the tolerance
apart). Fix `verifySignature` in `lib/hooks.js` before going further.

To ship a change, bump `version` in `package.json`, run
`npx zapier-platform push`, then run
`npx zapier-platform migrate <old> <new>` to move users across.

## Public listing checklist (owner)

Zapier's requirements are at
https://docs.zapier.com/platform/publish/integration-publishing-requirements.
For TradeTally:

- **Backend changes:** items 1 and 2 above must be live in production.
- **Test account:** a non-expiring TradeTally account with the email
  `integration-testing@zapier.com`.
  - **Pro:** permanent Pro (API keys and webhooks are Pro), with no trial
    expiry.
  - **Password:** Zapier staff must be able to change it.
  - **Access level:** not an admin.
  - **Trades:** a few sample trades already in it.
- **Live Zaps:** every trigger and action needs a test Classic Zap that is
  turned on and has at least one successful run. Don't delete these Zaps or
  their runs.
- **Branding:** the name "TradeTally", without "app" or "integration".
  - **Logo:** a square logo; use a PNG of at least 256x256 and check the
    current size in the submission form.
  - **Description:** starts with "TradeTally is a ...". It must not mention
    Zapier or other apps.
  - **Homepage:** `https://tradetally.io`, the marketing site, not the login
    page.
  - **Category:** pick one in the form.
- **API docs link:** Zapier needs complete public API documentation. In
  production `/api-docs` is admin-only (`ENABLE_SWAGGER` plus
  `requireAdmin`), so publish the v1 spec somewhere public first, for example
  on docs.tradetally.io.
- **Team:** at least one admin on the Zapier integration team with an
  `@tradetally.io` email address.
- **Before promoting:** run `npx zapier-platform validate --fail-for-publishing`
  first, then `npx zapier-platform promote 1.0.0`.

## Switching to OAuth2 (preferred for the public listing, needs backend work)

OAuth2 gives a better connect flow: the user clicks Connect instead of pasting
a key. TradeTally has an OAuth2 server (authorization code with mandatory PKCE
S256, in `backend/src/services/oauth2.service.js`), but it cannot back this
integration yet:

- **Scopes:** it issues only `openid profile email`.
- **Token acceptance:** no `/api/v1` route accepts its access tokens.
  `flexibleAuth` treats any non-`tt_live_` bearer token as a JWT and returns
  401. The `middleware/oauth2.js` helpers are not mounted anywhere.
- **Refresh tokens:** they are not rotated and expire after 30 days
  (`OAUTH2_REFRESH_TOKEN_EXPIRE`). A Zapier connection would therefore die
  after 30 days.

**Backend changes needed:**

1. **Accept OAuth tokens on v1.** In `flexibleAuth`, when the bearer token is
   not `tt_live_` and is not a valid JWT, try
   `oauth2Service.verifyAccessToken`. On success, set `req.user`, and set
   `req.apiKey`-equivalent scopes so `requireApiScope` enforces them, and
   require Pro the way `resolveApiKeyIdentity` does.
2. **Allow API scopes on OAuth clients.** Permit `trades:read`,
   `trades:write` and the webhook scope in `allowed_scopes` and
   `scopes_supported`. Show them on the consent screen.
3. **Keep connections alive.** Rotate refresh tokens (return a new
   `refresh_token` from the refresh grant), or give Zapier's client a long
   refresh lifetime.
4. **Changes listed earlier:** the API-key items earlier in this README also
   apply to OAuth (webhooks on `flexibleAuth`, an identity endpoint).

**Client registration** (admin only:
`POST /api/oauth/clients`, or the `/admin/oauth` page):

```json
{
  "name": "Zapier",
  "description": "Connect TradeTally to Zapier",
  "redirectUris": ["https://zapier.com/dashboard/auth/oauth/return/App<APP_ID>CLIAPI/"],
  "allowedScopes": ["openid", "profile", "trades:read", "trades:write", "webhooks:write"],
  "websiteUrl": "https://zapier.com",
  "isTrusted": false
}
```

- **Redirect URI:** `<APP_ID>` is the numeric id from `.zapierapprc` after
  `zapier-platform register`. `npx zapier-platform describe` prints the exact
  redirect URI.
- **Client credentials:** store them in Zapier with
  `npx zapier-platform env:set 1.0.0 CLIENT_ID=... CLIENT_SECRET=...`.

**Zapier side:** replace `authentication.js` with something like the
following. Then switch `lib/middleware.js` to send
`Authorization: Bearer {{bundle.authData.access_token}}`, and map 401 to
`z.errors.RefreshAuthError`.

```js
module.exports = {
  type: 'oauth2',
  oauth2Config: {
    authorizeUrl: {
      url: 'https://tradetally.io/oauth/authorize',
      params: {
        client_id: '{{process.env.CLIENT_ID}}',
        state: '{{bundle.inputData.state}}',
        redirect_uri: '{{bundle.inputData.redirect_uri}}',
        response_type: 'code'
      }
    },
    getAccessToken: {
      url: 'https://tradetally.io/oauth/token',
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: {
        grant_type: 'authorization_code',
        code: '{{bundle.inputData.code}}',
        code_verifier: '{{bundle.inputData.code_verifier}}',
        redirect_uri: '{{bundle.inputData.redirect_uri}}',
        client_id: '{{process.env.CLIENT_ID}}',
        client_secret: '{{process.env.CLIENT_SECRET}}'
      }
    },
    refreshAccessToken: async (z, bundle) => {
      const res = await z.request({
        url: 'https://tradetally.io/oauth/token',
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: {
          grant_type: 'refresh_token',
          refresh_token: bundle.authData.refresh_token,
          client_id: process.env.CLIENT_ID,
          client_secret: process.env.CLIENT_SECRET
        }
      });
      return {
        access_token: res.data.access_token,
        refresh_token: res.data.refresh_token || bundle.authData.refresh_token
      };
    },
    scope: 'openid profile trades:read trades:write webhooks:write',
    enablePkce: true,   // TradeTally requires S256 PKCE
    autoRefresh: true
  },
  test: { url: 'https://tradetally.io/api/v1/trades/recent?limit=1' },
  connectionLabel: '{{bundle.inputData.email}}'  // once an identity endpoint exists
};
```

With OAuth the server is fixed to tradetally.io, so self-hosted users would
keep using a separate API-key version of the integration (a private or invite
link).

## Make and n8n

**n8n** needs no app:

- **Actions:** use an HTTP Request node against `https://tradetally.io/api/v1`
  with a Header Auth credential (`X-API-Key: tt_live_...`). For example,
  `POST /trades` with the same body as Create Trade, `GET /trades?symbol=...`,
  or `GET /trades/:id`.
- **Triggers:** create a Webhook node and copy its production URL. Register
  that URL once with
  `POST /api/v1/webhooks {"url": "<n8n url>", "eventTypes": ["trade.created"]}`,
  which needs the backend change in item 1.
- **Signature check:** verify `X-TradeTally-Signature` in a Code node as
  `sha256=` + HMAC-SHA256 of `"<X-TradeTally-Timestamp>.<raw body>"`, keyed by
  the secret returned at creation. The Webhook node must be set to keep the
  raw body.

**Make** would need a custom app. It is not built; an outline:

- **Connection:** API key type, with a `server_url` parameter, a
  `headers: { "X-API-Key": "{{connection.apiKey}}" }` base, and a validation
  call to `GET /api/v1/trades/recent?limit=1`.
- **Base:** `{{connection.serverUrl}}/api/v1`, with error handling for the
  `{ error: { code, message } }` body.
- **Instant triggers:** one dedicated webhook per event type. Use attach
  `POST /webhooks` (save `webhook.id`) and detach `DELETE /webhooks/{{webhook.id}}`,
  map `body.data` into output, and filter `body.type`. The same backend change
  in item 1 applies.
- **Actions and searches:** Create Trade (`POST /trades`), Get Trade
  (`GET /trades/{id}`) and Search Trades (`GET /trades` with `symbol`,
  `symbolExact`, `startDate`, `endDate`, using `limit`/`offset` pagination).
  Add an RPC for the trade dropdown.
- **Listing:** publishing a Make app needs Make's own review, a logo, and a
  test account. This is the same work as for Zapier.

## Layout

```
index.js                 app definition
authentication.js        API key auth (custom)
lib/config.js            server URL handling (https only, default tradetally.io)
lib/middleware.js        X-API-Key header, error mapping
lib/hooks.js             REST hook subscribe/unsubscribe, signature check, trigger factory
lib/trades.js            trade fetch/list, output fields, sample
lib/tradeBody.js         Zapier input -> POST /api/v1/trades body
triggers/                tradeTriggers.js, eventTriggers.js, tradeList.js (hidden)
creates/createTrade.js
searches/findTrade.js
test/                    jest + nock (test/setup.js blocks real network)
```
