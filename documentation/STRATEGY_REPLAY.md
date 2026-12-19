# Replay a strategy against your journal

In Behavioral Analytics, open **What-If Simulator** and choose **Build or import a strategy**.
Use the builder to name a strategy, choose entry conditions and exits and set daily limits.
**Run strategy** previews performance. **Edit active rules** copies the current settings
back into the builder. The **Import JSON** tab accepts pasted JSON, a file up to 16 KB
or an example. **Apply strategy**
replaces the active rules. The selected accounts and dates stay in effect.
**Download active rules** saves a reusable JSON file with the strategy name and
rules. It leaves out trades, dates and account IDs. **All Rules Off** restores the
actual history. The simulator needs at least five closed trades in the selection.

[Try the morning example](../frontend/src/components/behavioral/paired-exits.json).
It keeps up to three long entries per day from 09:30 through 10:59 in the user's
profile timezone. Each eligible position has a 1% stop and a 2% target.

## Draft, save and share

**AI draft** accepts up to 6,000 characters of pasted strategy descriptions or
transcript excerpts. It sends the excerpt to your configured AI provider only
when you press **Send description to AI**. It cannot watch a YouTube link.
A valid draft costs one AI credit where applicable. Review every field.
A model may omit details or misinterpret a condition. Drafting never applies,
saves or shares a strategy.

**Save private copy** creates a new record. In **Library**, select **Share**
to make the name and rules visible to other members with simulator access.
Leave personal information out of the name. Account IDs, dates, journal
records, transcripts and results stay out of the library. Unsharing or
deleting a record removes it from the community listing. Copies already
saved by other members remain independent. **Review rules** opens a copy
in the builder. Run it to see performance on your own journal.

## File format

Use a single JSON object with numeric `version` 1, a `name` of 1–80 characters
and at least one active rule. Omit unused fields. The importer rejects unknown
fields. Rules apply to recorded entries only. Scripts, indicator signals and
entries you never took cannot be evaluated.

| Field | Allowed values and behavior |
| --- | --- |
| signals | Array of one to four indicator keys, at most one per indicator |
| candle_replay | Set to true with paired exits to check cached candles first |
| entry_side | long or short |
| entry_start, entry_end | Both HH:mm in 24-hour time. Start inclusive, end exclusive. An earlier end crosses midnight. Missing entry times are skipped. |
| stop_loss_percent, take_profit_percent | Both numbers from 0.01 to under 100, measured against the entry position value |
| stop_cap_percent | 1, 2, 3, 4, 5, 6, 8 or 10 percent of position value |
| stop_cap_multiplier | 1.5, 2, 2.5, 3, 4, 5, 6, 8 or 10 times the median loss |
| include_mae_stopouts | Boolean. Defaults to true for a standalone cap. |
| lockout_losses | Stop for the day after 1, 2, 3 or 4 closed losses |
| max_trades_per_day | 1, 2, 3, 5 or 10 |
| skip_same_symbol_after_loss | Boolean. Skip losing symbols until a flat or profitable close that day. |
| lock_in_big_win_multiplier | Stop for the day after a win of 2, 3 or 5 times the median win |
| exclude_one_off_tickers | Boolean. Skip symbols traded only once or twice in the selection. |

Choose one standalone cap or a paired stop and target. Omit
`include_mae_stopouts` with a pair. Median amounts and ticker frequencies use
the full selection and therefore include hindsight.

## One-minute stock replay

The simulator reads existing Trade Replay candles for the 09:30–16:00
New York window. It does not fetch market data in the background.
Open Trade Replay on a stock trade to populate its session when data is
available. A regular session starts fresh each day. Entry conditions use
the most recent **completed** minute before entry. All conditions must hold.
A missing minute since the open or insufficient warm-up makes the signal
unavailable and excludes that entry. See the coverage count before comparing
P&L. A missing signal does not imply a failed trading rule.

| Keys | Test |
| --- | --- |
| ema_bull, ema_bear | EMA 9 above or below EMA 21 |
| rsi_low, rsi_high | Wilder RSI 14 below 30 or above 70 |
| above_vwap, below_vwap | Close above or below session VWAP using typical price and volume |
| macd_bull, macd_bear | MACD (12, 26, 9) above or below its signal |

These tests describe the current indicator state. They do not detect a
crossover event. For example, use this file to require two conditions.

```json
{
  "version": 1,
  "name": "Long above VWAP",
  "entry_side": "long",
  "signals": ["ema_bull", "above_vwap"],
  "stop_loss_percent": 1,
  "take_profit_percent": 2,
  "candle_replay": true
}
```

For paired exits with candle replay, an unambiguous first touch on a
completed bar settles both scenarios. A gap before the first touch, a touch
on a partial entry bar, incompatible entry prices, or both levels touched in
the same minute leave the result to the excursion model. A partial exit
minute never establishes a touch. Daily rules retain recorded close times.

## Reading the two exit scenarios

The simulator uses estimated adverse and favorable excursions (MAE and MFE)
during the recorded holding period. It checks the recorded gross result too.
A touch counts. If neither level is reached, the original exit stands. If
both are reached, the summary assumes the stop filled first. The other curve
assumes the target filled first. Both deduct recorded commissions and fees,
assume fills at the requested prices without slippage and use recorded close
times for daily decisions. A lockout can skip later losses, so either scenario
can finish ahead.

For example, 10 shares at $100 have $1,000 of exposure. With a 1% stop,
a 2% target and $2 total costs, touching both levels gives a stop-first
result of −$12 and a target-first result of +$18.

Coverage is reported separately for each scenario. Non-stock trades, rows
with multiple execution records, and trades missing direction, valid entry
size or both a resolved candle result and usable excursion data retain recorded net results if kept. They still
count toward daily rules. Nothing projects prices beyond your recorded exit.
