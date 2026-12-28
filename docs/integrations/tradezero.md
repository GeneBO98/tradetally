# Connect TradeZero to your own TradeTally server

Use this integration to import published fills for **your own account** on a private TradeTally installation you control. The adapter imports USD fills and sends only HTTPS GET requests for accounts and trade history. It cannot place, change or cancel orders. It does not import pending orders, working stops, account balances or provisional intraday executions.

**TradeZero API keys carry full trading permissions.** Each account has one active pair. Regenerating a secret immediately disables the old secret for every app using it. Use the existing pair if another application already uses it. Never send either value to an assistant or put it in a ticket, screenshot, command, URL or Compose file.

TradeZero directs products connecting other people's accounts to [Connect Trade or an approved partner integration](https://developer.tradezero.com/docs/documentation/oauth-partner-guide). Leave personal sync disabled on shared and hosted services. The provider stays hidden when either billing flag is enabled.

## Enable the adapter

1. Use a TradeTally build containing the TradeZero provider and migration `974_add_tradezero_broker_type.sql`. Back up your database and existing broker encryption key before upgrading. The normal migration runner adds TradeZero to the list of accepted brokers.
2. On the backend set `ENABLE_TRADEZERO_PERSONAL_SYNC=true`. Keep your existing `BROKER_ENCRYPTION_KEY`. On a new installation, generate at least 32 random bytes with a password manager and store them as a hex string in the server's protected environment. Keep a separate secure backup. Changing this key prevents decryption of existing connections.
3. Allow outbound HTTPS to `webapi.tradezero.com`. Use HTTPS for the journal. If you use the supplied Compose file with an updated image and a running database, apply the environment with `docker compose up -d --no-deps app`. Confirm that the app is healthy and **Broker Sync → Add Broker Connection → TradeZero** appears.
4. For scheduled imports, keep `ENABLE_BROKER_SYNC_SCHEDULER=true`. You can still start with manual imports.

## Get the right key pair

Sign in to the [TradeZero Portal](https://portal.tradezero.com/login) yourself. Use a **Live** account. [Paper accounts have no order history](https://developer.tradezero.com/docs/TradeZeroAPI/get-v-1-api-accounts-account-id-orders-with-pagination-start-date-start-date). Open **Trade → Platform Selection**, select an eligible platform bundle and enable **API Trading**.

Review and sign the required agreements yourself. Once all are signed, open **API Keys → API Key Management**. If the account has no existing pair, choose **Generate API Keys**. Store the one-time **Secret** in a password manager before leaving the page. See [TradeZero's authentication guide](https://developer.tradezero.com/docs/documentation/api-keys) for current eligibility and rotation rules.

## Connect and verify

1. In **Broker Sync → Add Broker Connection**, select **TradeZero**. **Live** is the only supported environment. Give the connection a recognizable label.
2. Enter the portal values in the connection dialog.

   | TradeTally field | Value |
   | --- | --- |
   | API Key ID (Public Key) | Public Key |
   | API Secret Key | Secret |
   | Account ID | Leave blank for a single account. If the key sees several, enter the exact account to import. |

3. Leave **Auto-sync** off for the first run. **Last 360 Days** is the default. Choose **Custom** for earlier history. Include opening fills for any positions closed during the period. If you already imported a statement, check the last covered date and any open lots before choosing an overlapping range. A sale without its opening buy can look like a short.
4. Choose **Connect**. TradeTally checks the account and environment, then encrypts the credentials. TradeTally stores the full account ID with imported trades so accounts with identical last four characters stay separate. Test Connection and scheduled sync keep using the selected account even if your key gains access to others. Connecting alone imports no trades. Verify the environment and label under **Connected Brokers**. The card menu also offers **Test Connection**.
5. Choose **Sync Now**. Review **Sync History** for warnings. Compare one completed trade, its quantity, direction, fees, time and net P&L with TradeZero. Check open positions separately. Several fills can form one journal trade. TradeZero reports commission separately from `totalFees`. For a fully closed stock trade, add the signed `netProceeds` for the matched fills and compare the result with journal net P&L. Those proceeds already include both costs.
6. Repeat **Sync Now** with unchanged history. Expect no new copies. For automatic updates open **Settings**, enable **Auto-sync**, select a frequency such as **Daily**, choose your local time and save changes. Use one connection per account.

## Troubleshooting

| Symptom | Action |
| --- | --- |
| Missing TradeZero tile | Check the installed version, server flag, encryption key and Broker Sync access. Recreate the app after changing its environment. |
| Key rejected or account unavailable | Check the key pair, account ID and Live account access. TradeZero may return 404 on authentication failure. Avoid rotating a shared key just to test it. |
| Nothing imported today | Wait until TradeZero publishes the fills in trading history. The adapter never infers fills from open orders. |
| Missing opening fills, unexpected shorts or overlap warnings | Pause automatic sync, compare the affected symbols with statements and check the date range. Keep existing rows until reconciled. |
| Incomplete history or rate limit | The adapter requests one page per second at most, including across date windows. It retries HTTP 429 after 2, 4, 8, 16, 32 and 60 seconds and rejects incomplete history before importing. Retry later if the limit persists. If a date range is too large, review the requested start date and opening lots. |
| Unsupported instruments | Stocks, ETFs and options with a recognizable OCC contract symbol are supported. Review skipped rows in Sync History. |

**Reconnect** on an expired card, or choose **Reconnect** in its menu to replace credentials. Enter the current pair for the same account and environment. The connection keeps its label, schedule and start date. Run **Test Connection** and **Sync Now** again. Update other applications separately after any key rotation.

To pause imports, turn off **Auto-sync**. To remove access, disconnect the connection and review any other apps using the key before revoking it at TradeZero. **Delete All Trades** is a separate destructive action. To hide the provider, disable the server flag and recreate the app after pausing sync.

For assisted setup and maintenance, see [TradeZero agent instructions](tradezero-agent.md).
