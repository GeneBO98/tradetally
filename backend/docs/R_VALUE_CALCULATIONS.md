# R-Value and Management R Calculations

**IMPORTANT:** These calculations are critical to the trade management feature. Do not modify without careful consideration and testing.

**Last Updated:** 2026-12-21

---

## Core Concepts

### R (Risk Unit)
- **R = 1** represents the current risk of the trade
- For **Long**: `R = entry_price - stop_loss`
- For **Short**: `R = stop_loss - entry_price`

### R-Multiple (Actual R)
The actual performance of the trade measured in risk units.

- For **Long**: `Actual R = (exit_price - entry_price) / R`
- For **Short**: `Actual R = (entry_price - exit_price) / R`

### Commission Adjustment (Net R Values)

**All displayed R values are NET of commissions and fees.** This ensures apples-to-apples comparison between Actual R and Target R.

```
Commission R = total_commission / risk_amount
Actual R (Net) = Actual R (Gross) - Commission R
Target R (Net) = Target R (Gross) - Commission R
```

For Management R calculations, both the actual outcome and the ghost scenario (what would have happened) include commissions, so they cancel out when comparing. This means Management R reflects pure trade management skill independent of commission costs.

### Stop Loss for R Calculations
R values use the **current** stop loss, not the original. The `risk_level_history` field tracks historical stop loss moves for display purposes (showing "Saved R" from SL moves), but R calculations always use the current stop loss value.

### Point-Based Default Stops

When `default_stop_loss_type` is `points`, `default_stop_loss_points` is the
price distance from entry. `default_stop_loss_points_by_underlying` overrides
that distance for an instrument root (for example, ES or NQ). Futures delivery
months resolve to their root; micro contracts use their own root, such as MES.
A long stop is `entry_price - points`; a short stop is `entry_price + points`.
Quantity and point value do not change the stop price. Dollar risk and net R
continue to use the stored stop with the normal quantity and multiplier.

These defaults apply when creating/importing trades without a stop, or when
explicitly filling missing stops in the bulk editor. Existing stops are preserved.

### Dollar-Based Default Stops
When a user's `default_stop_loss_type` is `dollar`, `default_stop_loss_dollars` supplies a default stop price for new and imported trades. It does **not** override a valid stop stored on an individual trade.

The setting is used by the R surfaces as follows:

- **Dashboard / analytics aggregate** (`TradeQueries.getAnalytics`): a valid current stop uses `pnl / ((entry − stop) × qty × multiplier)`. If the stop no longer defines positive risk, it falls back to `pnl / default_stop_loss_dollars` so a trailed-stop trade is not dropped.
- **R-Multiple Analysis & R-Performance chart** (`calculateRMultiples`): a valid current stop uses `(entry − stop) × qty × multiplier`. The configured dollar amount is a fallback only when the current stop no longer defines positive risk, such as after it is trailed through breakeven.
- **Management R** (`TargetHitAnalysisService.calculateManagementR`): uses the same stop-first, dollar-fallback precedence so planned and management R stay consistent with the analysis card.

The fallback keeps trades whose stops have crossed entry from disappearing from analytics, while ensuring imported or manually edited stops control their own analysis. Percent-stop users always use the per-trade `(entry − stop) × qty × multiplier` derivation.

---

## MAE/MFE units (issue #427)

Trade forms and the API can accept excursions in currency, points, or R.
Excursions remain stored as position-wide monetary amounts. Points use
`quantity × instrument multiplier`; R uses the same scale multiplied by the
positive directional distance to the current stop. This matches the existing
MAE/MFE analytics denominator. Excursions describe gross price movement, so
commissions and fees are not subtracted from them. Actual R and Target R
continue to use their existing net calculations.

A missing stop, a breakeven stop, or a stop trailed past entry leaves excursion R
unavailable; no historical or default dollar risk is substituted. Unit changes
convert existing entries, and list/detail point and R values are derived before
display-currency conversion.

---

## Weighted Target R (Potential R)

For trades with multiple take profit targets, calculate the weighted average of all target R values.

### Data Structures

Two possible data structures exist for take profit targets:

**Structure 1:** `take_profit_targets` contains ALL targets with explicit shares
```json
{
  "take_profit": 6885.5,
  "take_profit_targets": [
    {"price": 6885.5, "shares": 7},
    {"price": 6822.25, "shares": 1}
  ],
  "quantity": 8
}
```
Detection: `firstTargetPrice === take_profit` OR `sum(target.shares) >= quantity`

**Structure 2:** `take_profit` is TP1, `take_profit_targets` are additional targets
```json
{
  "take_profit": 105.00,
  "take_profit_targets": [
    {"price": 110.00, "shares": 1}
  ],
  "quantity": 8
}
```
TP1 shares = `quantity - sum(target.shares)`

### Formula

```
For each target:
  target_R = (target_price - entry) / R  [long]
  target_R = (entry - target_price) / R  [short]
  contribution = target_R * (shares / total_shares)

Weighted Target R = sum of all contributions
```

### Example (Short Trade)

- Entry: 6902.75, Current SL: 6909, Quantity: 8 contracts
- R = 6909 - 6902.75 = 6.25 points
- TP1: 6885.5 (7 contracts) → R = (6902.75 - 6885.5) / 6.25 = 2.76R
- TP2: 6822.25 (1 contract) → R = (6902.75 - 6822.25) / 6.25 = 12.88R

**Weighted Target R** = (2.76 × 7/8) + (12.88 × 1/8) = 2.415 + 1.61 = **4.025R**

---

## Management R

Management R measures how well the trade was managed relative to what was planned.

**Core Formula:** `Management R = Actual R - Planned R`

| Scenario | Planned R | Description |
|----------|-----------|-------------|
| **SL Hit First** (no partial exits) | -1R | Full position would have stopped out |
| **SL Hit First** (with partial exits) | TP1 contribution + (remaining × -1R) | TP1 captured, remaining would have stopped |
| **TP Hit First** | Weighted Target R | All targets hit perfectly |

### SL Hit First

When the stop loss was hit before the final take profit target:

```
Management R = Actual R - Planned R
```

**No Partial Exits:**
- Planned R = -1R (full stop out)
- Example: Entry 100, SL 90, Exit 102 (long)
  - Risk = 10 points
  - Actual R = (102 - 100) / 10 = +0.2R
  - Planned R = -1R
  - **Management R = 0.2 - (-1) = +1.2R** (exited 1.2R better than planned)

**With Partial Exits:**
- Planned R = (TP1_R × TP1_ratio) + (remaining_ratio × -1R)
- Example (Short Trade):
  - Entry: 6902.75, Current SL: 6909, Quantity: 8 contracts
  - TP1 hit: 7 contracts at 2.76R → contribution = 2.76 × (7/8) = 2.415R
  - Remaining: 1 contract (1/8 = 0.125)
  - Planned R = 2.415 + (0.125 × -1) = 2.29R
  - Actual R = 2.42R (weighted exit)
  - **Management R = 2.42 - 2.29 = +0.13R**

**Key Insight:** SL Move Impact (R saved from moving stops) is already captured in the Actual R vs Planned R difference. A moved stop loss changes the exit price, which changes Actual R. Actual R and Planned R both use the **current** stop as their risk unit, so the two are always compared on the same basis. The original stop is only kept in `risk_level_history` for display.

### TP Hit First

When the take profit was hit before the stop loss:

```
Management R = Actual R - Weighted Target R
```

This measures how much better or worse you did compared to your potential.

**Example:**
- Actual R (weighted exit): 2.42R
- Weighted Target R: 4.025R
- **Management R = 2.42 - 4.025 = -1.61R** (missed potential)

---

## Target R Curve (R-Performance Chart)

The cumulative Target R curve in the R-Performance chart shows what you **expected** to achieve based on your target hit analysis.

### Logic

The curve CANNOT stay flat - it either goes **down by -1R** or **up by the weighted Target R**:

| Target Hit Analysis | Target R Added |
|---------------------|----------------|
| **SL Hit First** | **-1R** (expected to lose 1R), plus the contribution of any target hit before the stop |
| **TP Hit First** | **Weighted Target R** (expected to hit all targets) |
| **Not Set** | Nothing (trade not yet analyzed) |

### Example

Three trades with these settings:
1. Trade 1: SL hit first → Target R = -1R → Cumulative = -1R
2. Trade 2: TP hit first (weighted target R = +4.03R) → Cumulative = +3.03R
3. Trade 3: SL hit first → Target R = -1R → Cumulative = +2.03R

### Why -1R for SL Hit First?

When you enter a trade with a stop loss, your **expected outcome if stopped out** is -1R (losing your defined risk). If the stop loss was hit first, the "target" (expected) performance for that trade was -1R, regardless of where your take profit targets were set.

This is different from Weighted Target R (which assumes all targets hit) - it reflects the **actual expected outcome** based on what happened.

### How the page shows it

Target figures cover only the trades that have a target, so the page keeps them
apart from the all-trades totals. The comparison group shows Actual R and Target R
for that same subset, and **Actual vs Target** = Actual R - Target R over it (the
API's `r_left_on_table` with the sign reversed, so a plus means the plan was
beaten). When only some trades have a target, the chart shows either all trades
(Actual only) or the subset, with its cumulative lines summed from the per-trade
`actual_r`, `target_r` and `management_r`.

### How a result without a target is labelled

| Actual R | Label |
|----------|-------|
| 2R or more | Excellent Exit |
| 1R to 2R | Good Exit |
| Profit below 1R | Profit Under 1R |
| Exactly zero net P&L | Breakeven |
| Loss above -0.99R | Loss Under 1R |
| -0.99R to -1.01R | Stopped Out |
| Below -1.01R | Loss Beyond Stop |

Net P&L decides profit or loss, because a small result can round to 0R.

---

## Implementation Files

| File | Function | Purpose |
|------|----------|---------|
| `backend/src/services/targetHitAnalysisService.js` | `calculateManagementR()` | Primary Management R calculation |
| `backend/src/services/targetHitAnalysisService.js` | `calculateWeightedTargetR()` | Weighted average target R |
| `backend/src/services/targetHitAnalysisService.js` | `calculateSLMoveImpact()` | Saved R from SL moves |
| `backend/src/controllers/tradeManagement.controller.js` | `calculateRMultiples()` | R-Multiple analysis (calls service) |
| `backend/scripts/recalculate_r_values.js` | `calculateRValue()` | Batch recalculation script |

---

## Whole-Trade Position Grouping (issue #359)

The same dollar-weighted rule applies to the Dashboard total, average and daily R, the
tag, strategy and hour tables and monthly performance (`utils/riskSql.js` in SQL,
`positionRiskUnits` in `utils/executionPnlByDate.js` for the daily series).

When the `analytics_position_grouping` setting is enabled, Trade Management collapses
multi-leg positions (option spreads, etc., keyed by `POSITION_GROUP_KEY` in
`utils/positionGrouping.js`) into one position before reporting R values. This applies
to both the R-Performance summary and the Individual Trade Analysis view.

Combination rules (each leg is first calculated individually with the formulas above,
then combined):

- **Position risk unit (1R)** = the total stop-derived dollar risk across analyzed legs.
  If every leg's current stop is invalid and uses the configured dollar fallback, the
  grouped position retains one fixed fallback unit rather than multiplying it by the
  number of legs.
- **Combined R values are dollar-weighted, not raw sums**: each leg's R is converted
  back to dollars (`leg R × leg risk amount`), summed, and divided by the position risk
  unit. This guarantees the combined R carries the sign of the combined net P&L.
  Summing raw leg Rs let a small-risk leg dominate — a losing bull put spread whose
  hedge leg risked a few dollars reported a positive combined Actual R next to a
  negative combined P&L (the CEG report in the issue #359 follow-up). When every leg
  uses the position's configured dollar fallback, the weighted form reduces to the
  plain sum of leg Rs.
- **Actual R** = dollar-weighted combination of leg Actual R values (same rule as the
  R-Performance chart's grouped rows)
- **Management R** = dollar-weighted combination over legs that have one, null when
  none do (same rule as the chart)
- **Target R** (Individual Trade Analysis) = dollar-weighted combination of leg
  effective targets (`weighted_target_r ?? target_r`), and only when **every analyzed
  leg** has a target — otherwise the combined target is null. Note this intentionally
  differs from the R-Performance chart's target line, which follows the reconstructed
  planned path (`planned_r ?? weighted_target_r ?? target_r`) and only counts legs with
  target-hit data (both dollar-weighted over the same position risk unit).
- **Planned R** = dollar-weighted combination of leg planned_r values, and only when
  every analyzed leg has one
- **Dollar amounts** (actual P&L, target P&L) are summed; the reported risk amount is
  the position risk unit
- **Defined-risk max-profit cap on the combined target**: per-leg take profits on a
  spread can be jointly impossible (the short leg targeting full premium decay and the
  hedge leg targeting a gain cannot both happen), so the summed target can exceed what
  the structure can ever pay. When every leg is a same-expiration option with strike,
  type, and premium data, and the expiry payoff is bounded (not net long calls), the
  combined Target P&L is capped at the structure's maximum expiry profit and the
  combined Target R at `(max profit - total commissions) / position risk`. The expiry
  payoff of a single-expiry option combination is piecewise linear in the underlying,
  so the max is found by evaluating it at underlying = 0 and at each strike — this
  covers verticals, condors, butterflies, and any other single-expiry combination
  without strategy-specific rules. The cap only applies when every leg is in the
  combined math (for the R-Performance chart's grouped target, when every leg has
  target-hit data), and the analysis reports `target_capped_at_max_profit: true` when
  it fires. Example: a 3-lot credit spread collected at a net $0.80 credit can never
  make more than 0.80 × 3 × 100 = $240, no matter what the per-leg targets say.
  Single-leg option trades never need the cap: a target premium cannot go below zero,
  so one leg's target P&L is already bounded by its own max profit.
- **Per-share values** are null for a combined position (they have no meaning across legs)
- Legs without a stop loss are listed but **excluded** from the combined R math,
  matching the R-Performance chart's behavior
- The Individual Trade Analysis legs query is scoped by the **same request filters** as
  the trade selector, so the analyzed leg set matches the selected row

---

## Key Rules

1. **Use current stop loss** for R calculations (risk_level_history is only for tracking move history)
2. **All R values are NET of commissions** - both Actual R and Target R include commission adjustment
3. **Detect data structure** before calculating weighted target R
4. **SL Hit First** = Actual R (net) - Planned R (net), where Planned R = -1R - commissionR
5. **TP Hit First** = Actual R (net) - Weighted Target R (net)
6. **Infer remaining ratio** from partial exits when not stored in history

---

## Test Case

Use this data to verify calculations:

```javascript
const trade = {
  entry_price: 6902.75,
  exit_price: 6887.63,
  stop_loss: 6909,
  take_profit: 6885.5,
  take_profit_targets: [
    {price: 6885.5, shares: 7, status: 'hit'},
    {price: 6822.25, shares: 1}
  ],
  quantity: 8,
  side: 'short'
};

// Expected Results:
// R (risk unit) = 6.25 points
// Weighted Target R = 4.025R
// SL Hit First → Management R = 0.13R
// TP Hit First → Management R = -1.61R
```

If the stop on this trade is later trailed to 6902.5, it sits on the profit side of the
entry and no longer defines a positive risk distance. R values are then unavailable
(null) unless the user has a dollar default, which becomes the risk unit. The original
6909 stop is not substituted.
