# Trade intake webhook

The trade intake webhook is a private URL that adds trades to your TradeTally journal. Anything that can send an HTTP POST with JSON can use it: TradingView strategy alerts, NinjaTrader or MetaTrader scripts, Zapier, Make, n8n, or your own scripts.

Create the URL under **Integrations → Trade intake webhook**. TradeTally shows the URL once, so copy it right away. Anyone who has the URL can add trades to your journal. If it leaks, choose **Get a new URL**, which stops the old one immediately, or **Turn off URL**.

Trade intake is a Pro feature. On self-hosted installs without billing, every user has it.

## Sending trades

```
POST https://<your TradeTally host>/api/trade-intake/in/<token>
Content-Type: application/json
```

- The body can be one object, an array of objects, or `{"items": [...]}`.
- One request can carry up to 50 items and 64 KB.
- Each URL accepts up to 60 requests a minute. To send more, put several items in one request.
- No cookies, API key or CSRF token are needed. The token in the URL is the credential.
- TradeTally checks the whole request before saving anything. If any item is invalid, nothing is saved and the response lists every problem.

There are two kinds of item.

### Executions (fills)

Send each fill as it happens. TradeTally groups fills into round-trip trades the same way imports and broker sync do: there is one trade per position, from flat back to flat.

- A buy with no open position opens a long trade, and a sell opens a short trade.
- A fill on the same side adds to the open trade (scaling in).
- A fill on the opposite side reduces or closes the open trade.
- If an opposite fill is bigger than the open position, it closes the position and opens a new trade in the other direction (a reversal).

Fills only ever join trades that came in through this URL. They never change trades from CSV imports, broker sync or manual entry. When one request carries several fills, they are applied in time order.

```json
{
  "type": "execution",
  "symbol": "AAPL",
  "action": "buy",
  "quantity": 100,
  "price": 189.25,
  "time": "2026-03-02T14:30:00Z",
  "id": "fill-1001",
  "account": "Main",
  "commission": 1.00
}
```

### Trades (round trips)

Use this kind to send a whole trade at once. Leave out `exitPrice` and `exitTime` to record an open trade. A later execution can close an open trade sent this way.

```json
{
  "type": "trade",
  "symbol": "ES1!",
  "instrumentType": "future",
  "side": "long",
  "quantity": 2,
  "entryPrice": 5012.25,
  "exitPrice": 5020.50,
  "entryTime": "2026-03-02T14:30:00Z",
  "exitTime": "2026-03-02T15:05:00Z",
  "commission": 4.50,
  "id": "nt8-7731"
}
```

If you leave out `type`, an item that has `entryPrice`, `exitPrice` or `entryTime` is read as a trade. Anything else is read as an execution.

## Fields

Numbers can be sent as numbers or as strings. Field names can be camelCase or snake_case.

| Field | Applies to | Notes |
|---|---|---|
| `type` | both | `execution` (default) or `trade` |
| `symbol` (or `ticker`) | both | Required. An exchange prefix such as `NASDAQ:AAPL` is split off. Up to 20 characters. |
| `action` | execution | Required. `buy` or `sell`. `bot`, `sld`, `buy_to_open` and similar are also accepted. |
| `side` | trade | Required. `long` or `short`. `buy` and `sell` are also accepted. |
| `quantity` (or `qty`, `contracts`, `size`) | both | Required. Rounded to eight decimal places, with ties rounded up. The result must be positive, below 1 trillion and representable without further precision loss. Otherwise the whole delivery returns HTTP 400. |
| `price` | execution | Required. The fill price, greater than 0. |
| `entryPrice`, `entryTime` | trade | Required. |
| `exitPrice`, `exitTime` | trade | Optional. Send both or neither. |
| `time` (or `timestamp`) | execution | ISO 8601, or epoch seconds or milliseconds. If you leave it out, TradeTally uses the time it received the request. A time with no zone is read as UTC. |
| `instrumentType` | both | `stock`, `option`, `future`, `crypto`, `forex` or `cfd`. If you leave it out, TradeTally guesses from the symbol and `exchange`: `ES1!` and CME exchanges are futures, BINANCE and COINBASE are crypto, currency pairs are forex, other symbols from CFD brokers such as OANDA are CFDs, and anything else is a stock. |
| `exchange` | both | Optional. Only used to guess `instrumentType`. |
| `account` | both | Account identifier, up to 50 characters. Positions are tracked separately for each account. |
| `commission`, `fees` | both | Optional. If a fill is split by a reversal, its costs are split in proportion. |
| `id` (or `externalId`; `executionId`/`fillId` for executions, `tradeId` for trades) | both | Recommended. An idempotency key: if an item with the same id arrives again, it is ignored. Use a different id for every fill. A trade or position id shared by the entry and exit fills would make the exit look like a duplicate. |
| `orderId` | execution | Optional. Stored on the fill. It does not count as a unique id: see Duplicates. |
| `tags` | both | An array of strings, or a comma-separated string. |
| `notes` | both | Free text, up to 5,000 characters. |
| `strategy`, `setup` | both | Saved on the trade's strategy and setup fields. |
| `broker` | both | A label stored on the trade. Defaults to `webhook`. |
| `strikePrice`, `expirationDate`, `optionType`, `underlyingSymbol`, `contractSize` | options | Leave these out if you send an OCC option symbol. |
| `pointValue`, `tickSize` | futures | Needed only if TradeTally doesn't recognise the contract root. |
| `stopLoss`, `takeProfit` | both | Optional prices. |
| `prevMarketPosition`, `marketPosition` | execution | `long`, `short` or `flat`. See the TradingView section. |

Prices are recorded as sent. For currency pairs and index CFDs, TradeTally also records the currency they are quoted in (yen for `USDJPY`, euros for `OANDA:DE30EUR`), so their results count correctly in your totals. Anything else is treated as US dollars.

## Duplicates

When an item has an `id`, the id is the idempotency key: an item with an id that has already been accepted is reported as `duplicate`. When an item has no `id`, TradeTally builds a fingerprint from the symbol, account, side, quantity, price, time, order id and option contract. Notes and tags are not part of the fingerprint, so resending the same fill with different notes still counts as a duplicate.

Duplicates are never errors. Retrying a request is always safe.

TradingView's `{{strategy.order.id}}` is the name of the entry or exit order, such as `"Long"`. That name repeats on every signal, so TradeTally never uses it alone as the key.

## TradingView

1. Add the strategy to the chart and create an alert on the **strategy** (not on an indicator). This makes TradingView fill the `strategy.*` placeholders when an order fills.
2. Under Notifications, turn on **Webhook URL** and paste your intake URL. TradingView requires two-factor authentication on your TradingView account before it allows webhooks.
3. Paste this as the alert message:

```json
{
  "symbol": "{{ticker}}",
  "exchange": "{{exchange}}",
  "action": "{{strategy.order.action}}",
  "quantity": "{{strategy.order.contracts}}",
  "price": "{{strategy.order.price}}",
  "time": "{{timenow}}",
  "orderId": "{{strategy.order.id}}",
  "prevMarketPosition": "{{strategy.prev_market_position}}",
  "marketPosition": "{{strategy.market_position}}",
  "tags": ["tradingview"]
}
```

Notes:

- TradingView cannot send custom headers, so the token has to be in the URL. Do not turn on request signing for a URL that TradingView uses.
- TradingView gives up on a request after 3 seconds. Executions are usually processed well within that. Whole trades (`"type": "trade"`) can take longer, because closed trades are classified when they are saved.
- Sometimes an exit arrives with `prevMarketPosition` set to `long` or `short`, but TradeTally has no open position from this URL for it. This usually means the entry alert was missed. TradeTally rejects the exit instead of recording it as a new trade in the opposite direction.
- The placeholder list comes from TradingView's help page [How to use a variable value in alert](https://www.tradingview.com/support/solutions/43000531021-how-to-use-a-variable-value-in-alert/). Webhook behaviour is described in [About webhooks](https://www.tradingview.com/support/solutions/43000529348-about-webhooks/).

## Request signing (optional)

Scripts that can set headers can also sign each request. Choose **Create signing secret**. TradeTally shows the secret once. From then on, the URL accepts only signed requests:

```
X-TradeTally-Timestamp: <current Unix time in seconds>
X-TradeTally-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

The timestamp must be within 5 minutes of the server's clock. Example in Node:

```js
const crypto = require('crypto');
const body = JSON.stringify(items);
const timestamp = Math.floor(Date.now() / 1000).toString();
const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
await fetch(url, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-TradeTally-Timestamp': timestamp,
    'X-TradeTally-Signature': `sha256=${signature}`
  },
  body
});
```

## Responses

A successful request returns `200`:

```json
{
  "received": 2,
  "created": 1,
  "updated": 1,
  "duplicates": 0,
  "failed": 0,
  "results": [
    { "index": 0, "symbol": "AAPL", "status": "created", "trade_id": "…" },
    { "index": 1, "symbol": "AAPL", "status": "updated", "trade_id": "…" }
  ]
}
```

Each item's `status` is one of these:

- `created`: a new trade was created.
- `updated`: the fill was added to an open trade, or closed it.
- `reversed`: the fill closed `closed_trade_id` and opened `trade_id`.
- `duplicate`: the item had already been accepted, so it was ignored.
- `failed`: the item could not be saved. Its `error` field says why.

Every error response is JSON in the form `{"error": "...", "details": ...}`:

| Status | Meaning |
|---|---|
| 400 | The body is not valid JSON or is empty, or an item failed validation. `details` lists `{index, field, message}` for each problem. Nothing was saved. |
| 401 | The URL has a signing secret, and the signature headers are missing or wrong. |
| 403 | The account no longer has Pro. |
| 404 | The URL is unknown or has been turned off. |
| 405 | The method was not POST. |
| 413 | The body is larger than 64 KB. |
| 422 | Every item in the request failed. `details` lists each item's error. |
| 429 | The rate limit was hit. Wait for the time in the `Retry-After` header. |
| 503 | Another request for your account was still being processed. Retry. |

The integration card shows the last 50 requests: when each arrived, its status, its counts, and any item errors. TradeTally does not store request bodies.
