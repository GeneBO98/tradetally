# Remote MCP server

TradeTally runs a read-only [Model Context Protocol](https://modelcontextprotocol.io/) server. Users connect it to Claude, ChatGPT, Cursor or any other MCP client and ask questions about their own journal ("what was my win rate on gap-ups last month?", "show my five worst trades and what I wrote about them").

- Endpoint: `POST <public origin>/api/mcp` (Streamable HTTP, JSON responses, stateless).
- Auth: OAuth 2.1 access tokens issued by TradeTally for this resource, or a TradeTally API key.
- Plan: Pro, same as API keys. Self-hosted installs without billing count as Pro.
- Read-only: there are no write tools, and OAuth clients that register themselves can only hold read scopes.

Code:

| Piece | Location |
| --- | --- |
| Router (mount, rate limits, body parsing) | `backend/src/routes/mcp.routes.js` |
| HTTP layer, 401/403 challenges, resource metadata, settings info | `backend/src/controllers/mcp.controller.js` |
| JSON-RPC dispatch, version handling | `backend/src/services/mcp/mcpProtocol.js` |
| Tools | `backend/src/services/mcp/mcpTools.js` |
| Bearer auth (API key / OAuth) | `backend/src/services/mcp/mcpAuth.js` |
| Constants (path, scopes, server info) | `backend/src/services/mcp/mcpConfig.js` |
| Self-registration (CIMD, DCR) | `backend/src/services/oauthClientRegistration.service.js` |
| Daily cleanup job function | `backend/src/services/mcp/mcpMaintenance.js` |
| Settings card | `frontend/src/components/integrations/McpConnectorCard.vue` |
| Consent screen | `frontend/src/views/OAuth/AuthorizeView.vue` |
| Schema | `backend/migrations/926_oauth_public_clients_and_resource_binding.sql` |

## Tools

All tools are annotated `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`. Each result has a short text summary, the same data as JSON text, and `structuredContent`. Money is converted to the user's display currency (`AICurrency`) and dates and times are in the user's profile timezone. Every result says which currency and timezone it uses.

| Tool | Scope | What it returns |
| --- | --- | --- |
| `get_trading_vocabulary` | `trades:read` | The user's tags, strategies, setups, symbols, accounts (with `accounts:read`), today's date, timezone and currency. Models call it first to map words to exact filter values. |
| `get_performance_summary` | `analytics:read` | `TradeQueries.getAnalytics` summary: trade counts, win rate, net and gross P&L, costs, profit factor, average win and loss, best and worst trade, drawdown, best and worst day, R. Top five winning and losing symbols. |
| `list_trades` | `trades:read` | Up to 50 trades, newest first or ranked by P&L (`best_pnl`, `worst_pnl`), with ids for `get_trade`. Notes clipped to 200 characters. |
| `get_trade` | `trades:read` | One trade: prices, P&L, R, MAE/MFE, stop and target, strategy, setup, tags, notes (2,000 characters), up to 50 executions, playbook reviews, linked journal entries, news headlines. |
| `get_journal_entries` | `trades:read` | Up to 20 diary or playbook entries, newest first, by date range, type or search text. HTML stripped, content clipped. |
| `get_behavioral_insights` | `analytics:read` | Patterns from the last 90 days (revenge trading, overconfidence, others), current streak, and 180-day habits (`AITraderContext`). |
| `get_open_positions` | `trades:read` | Up to 50 open positions with the last cached quote and unrealized P&L for stocks, ETFs and crypto. |
| `get_calendar_pnl` | `analytics:read` | Realized P&L per day for a range (default last 30 days, at most 366), green and red day counts, best and worst day. |

Shared filters: `start_date`, `end_date` (YYYY-MM-DD in the user's timezone), `symbol` (exact), `side`, `tags` (any of), `strategy`, `setup`, `account`, `instrument_type`, and on `list_trades` also `outcome` (win/loss/breakeven), `status` (closed/open), `sort`, `limit`.

Every query is scoped to the authenticated user: list queries go through `TradeQueries`/`AIChatTradeQuery.buildWhere` with the user id, and `get_trade` loads through `AIChatContext.getTradeDetails`, which filters on `user_id`. Another user's trade id returns "not found". `Trade.findById` is not used because it also returns other users' public trades.

Bad arguments come back as tool results with `isError: true` and a message the model can act on. An unknown tool name is a JSON-RPC `-32602` error.

## Protocol

The server is dual-era:

- **Modern (2026-07-28):** each request carries `_meta["io.modelcontextprotocol/protocolVersion"]` and `_meta["io.modelcontextprotocol/clientCapabilities"]`, plus the `MCP-Protocol-Version`, `Mcp-Method` and, for `tools/call`, `Mcp-Name` headers. Missing or mismatched headers return 400 with `-32020`. An unknown version returns 400 with `-32022` and the supported list. An unknown method returns HTTP 404 with `-32601`. Results carry `resultType: "complete"`. `server/discover` and `tools/list` carry `ttlMs` and `cacheScope`; the tool list is `private` because it depends on the caller's scopes.
- **Legacy (2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05):** `initialize` negotiates the version (the requested one if supported, otherwise 2025-11-25). Later requests are answered without session state. `notifications/*` get 202.

Methods: `server/discover` (modern only), `initialize`, `ping`, `tools/list`, `tools/call`. GET and DELETE return 405 (no SSE stream, no sessions); `Mcp-Session-Id` is ignored. Batches are rejected. A present but unknown `Origin` header gets 403 (allowed origins are `FRONTEND_URL` and `CORS_ORIGINS`).

Spec references: [versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning), [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [discover](https://modelcontextprotocol.io/specification/2026-07-28/server/discover), [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools), [authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).

## Authorization

The MCP endpoint is an OAuth protected resource; TradeTally's own OAuth server is its authorization server.

1. A request without a valid token gets `401` with
   `WWW-Authenticate: Bearer scope="trades:read analytics:read accounts:read", resource_metadata="<origin>/.well-known/oauth-protected-resource/api/mcp"`
   (plus `error="invalid_token"` when a token was sent).
2. The client reads the protected resource metadata (RFC 9728, served at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/api/mcp`), then the authorization server metadata (`/.well-known/oauth-authorization-server`, RFC 8414; `/.well-known/openid-configuration` has the same fields plus OIDC ones).
3. The client identifies itself in one of three ways:
   - **Client ID Metadata Document** (preferred, advertised by `client_id_metadata_document_supported: true`). The `client_id` is an https URL. After the user signs in, TradeTally fetches it through `urlSecurity.fetchWithValidatedRedirects` (https only, no redirects, 5 s timeout, 10 KB cap, private addresses blocked), validates it, and caches it as an `oauth_clients` row for the document's `Cache-Control` max-age (5 minutes to 24 hours). The document must allow `none` client authentication, `code`, and `authorization_code`. Claude (`https://claude.ai/oauth/mcp-oauth-client-metadata`), Claude Code and ChatGPT (`https://chatgpt.com/oauth/client.json`) publish documents that pass. The logo is never stored.
   - **Dynamic Client Registration** (RFC 7591) at `POST /api/oauth/register` (also `/oauth/register` where routed). Always creates a public client (`token_endpoint_auth_method: "none"`, no secret) even when a secret method is requested, as RFC 7591 3.2.1 allows. Rate limited to `OAUTH_REGISTRATION_RATE_LIMIT_MAX` (default 30) per IP per 15 minutes.
   - **Admin-registered clients**, as before.
4. Redirect URIs for self-registered clients must be https, or http on `localhost`/`127.0.0.1`/`[::1]`. Loopback redirects match on any port (RFC 8252 7.3). The consent screen shows the redirect host and warns for loopback redirects (http or https); self-registered loopback clients always see the consent screen.
5. Authorization requires PKCE S256. Self-registered clients can only get read scopes (`trades:read analytics:read watchlists:read accounts:read investments:read alerts:read`); unknown or write scopes they ask for are dropped, and with nothing left they get the MCP default set. `offline_access` (advertised in `scopes_supported`) is kept when requested; refresh tokens are issued with or without it.
6. Every redirect back to the client (code or error) carries `iss` (RFC 9207).
7. The `resource` parameter (RFC 8707) must be the MCP endpoint URL; anything else is `invalid_target`. Codes, access tokens and refresh tokens store the resource, and the MCP endpoint only accepts tokens whose resource is itself. When a client sends no `resource`, tokens for self-registered clients and for read scopes are bound to the MCP endpoint.
8. The token endpoint accepts form-encoded bodies, authenticates public clients by `client_id` alone (PKCE proves possession), returns `Cache-Control: no-store`, and rotates refresh tokens for public clients (a used refresh token stops working; the rotation runs in one transaction). Presenting a rotated-away refresh token again revokes the whole grant, its successors included (RFC 9700 4.14.2). Public clients only accept `<id>.<secret>` tokens at the token and revocation endpoints. An authorization code can be redeemed once, even under concurrent requests. A `resource` the code or refresh token was not issued for is `invalid_target`. An ID token is only issued when `openid` was granted, and `/oauth/userinfo` answers only tokens holding an OpenID Connect scope (`openid`, `profile` or `email`); read-only MCP tokens get 403 `insufficient_scope`.

Wrong scope on `tools/call` returns 403 with `WWW-Authenticate: Bearer error="insufficient_scope", scope="trades:read analytics:read accounts:read", resource_metadata="..."`. The full set is requested so a step-up never narrows the grant.

API keys (`tt_live_...`) work as `Authorization: Bearer <key>` or `X-API-Key`. Their scopes come from the key. Session JWTs and cookies are never accepted on the MCP endpoint.

### Plan gate

Same gate as API keys: the caller must be on Pro (`TierService.getUserTier`, which is `pro` when billing is off). A valid credential for a user below Pro can still connect and list tools, but every `tools/call` returns an `isError` result explaining the plan. It is not a 401, so clients do not loop through sign-in.

## Rate limits

- Per IP, before authentication: `MCP_IP_RATE_LIMIT_MAX` per minute (default 600). It is generous because AI providers call from shared egress addresses; it bounds credential-check cost.
- Per credential (user, else token or key): `MCP_RATE_LIMIT_MAX` per minute (default 120).

The router is mounted before the global `/api` limiter and CSRF middleware. MCP clients never send cookies, so CSRF does not apply.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `MCP_SERVER_ENABLED` | on | `false` turns off the endpoint (404), the resource metadata, DCR, CIMD and the settings card. |
| `MCP_RATE_LIMIT_MAX` | 120 | Requests per credential per minute. |
| `MCP_IP_RATE_LIMIT_MAX` | 600 | Requests per IP per minute. |
| `OAUTH_REGISTRATION_RATE_LIMIT_MAX` | 30 | DCR registrations per IP per 15 minutes. |
| `OAUTH_METADATA_CLIENT_RATE_LIMIT_MAX` | 30 | Authorization requests (GET and POST) whose `client_id` is a metadata document URL, per user per 15 minutes. Bounds outbound document fetches. |

The public origin comes from the request (`X-Forwarded-Proto` and `Host`; non-local hosts are forced to https), so the server URL matches whatever domain users reach TradeTally on. The proxy must forward `/api/`, `/oauth/token`, `/oauth/revoke` and the OAuth discovery documents under `/.well-known/` to the backend. The bundled Docker nginx config forwards all of `/.well-known/`. A native nginx install must include `scripts/nginx/tradetally-oauth.conf`; without it the discovery URLs return the SPA's HTML and Claude and ChatGPT cannot start sign-in. `GET /oauth/authorize` must be served by the SPA consent page, not proxied: a broad `location /oauth` proxy shows users the backend's raw JSON instead of the consent screen. The snippet's exact-match `location = /oauth/authorize` handles that.

## Maintenance

`runMcpOAuthMaintenance()` in `backend/src/services/mcp/mcpMaintenance.js` deletes expired OAuth codes and tokens and removes self-registered clients older than 30 days that have no live refresh token (dynamic clients regardless of consent; metadata-document clients only without consents). Run it daily.

## Connecting

**Claude** (claude.ai, Desktop, mobile): Customize > Connectors > Add > Add custom connector, name and server URL, Add, then Connect and approve in TradeTally. Team and Enterprise owners add it under Organization settings > Connectors. Turn it on in a chat from the + menu > Connectors. Claude Code: `claude mcp add --transport http tradetally <server URL>`, then `/mcp` to sign in.

**ChatGPT** (web only): Plugins > + > Add custom MCP server, name it, paste the server URL under Connection, set Authentication to OAuth, choose "I understand and want to continue", then "Create as a plugin" and install it. In a new chat, type `@`, pick TradeTally and approve in TradeTally on the first tool call. OpenAI allows custom MCP servers on Business, Enterprise and Edu workspaces (on Business only admins and owners can add them); Pro accounts can connect with read and fetch permissions. Workspaces still on the older UI use Settings > Apps > Create. ChatGPT does not support custom API key headers, so OAuth is required. It identifies itself with the Client ID Metadata Document `https://chatgpt.com/oauth/client.json` (redirect `https://chatgpt.com/connector_platform_oauth_redirect`, `none` client authentication) and asks for `offline_access`; without that scope it keeps no refresh token and users sign in again every hour.

**Cursor and others**: add the server URL as a remote HTTP server and sign in, or send an API key:

```json
{
  "mcpServers": {
    "tradetally": {
      "url": "https://<your TradeTally domain>/api/mcp",
      "headers": { "Authorization": "Bearer ${env:TRADETALLY_API_KEY}" }
    }
  }
}
```

## Testing locally

```bash
curl -s -X POST https://<your TradeTally domain>/api/mcp \
  -H "Authorization: Bearer tt_live_..." -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{}}}'
```

Tests: `backend/tests/routes/mcp.routes.test.js`, `backend/tests/services/mcp/`, `backend/tests/services/oauthClientRegistration.test.js`, `backend/tests/controllers/oauth2.controller.mcp.test.js`, `frontend/src/components/integrations/McpConnectorCard.test.js`, `frontend/src/views/OAuth/AuthorizeView.test.js`.
