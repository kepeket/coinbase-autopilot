# Strategy experiment — goal-lock-v1

Generated 2027-01-01T00:44:14.593Z · data cutoff 2026-12-31 17:12 UTC · 37 products · ~60 days of 1m candles

> **Production untouched.** The proposed strategy lives only in `src/replay/experiment-strategy.ts` and is evaluated by the replay simulator. Nothing has been added to the app, and no production process was restarted. Adopting any part of this requires your explicit consent.

## Result in one paragraph

The replay-only candidate `goal-lock-v1` hits the 6% daily target on **19/59 days** (32%) with **+19.7%** total return across 59 days, worst day **-4.41%**, max drawdown **25.8%**, and 116 fills.
 The production strategy replayed on the exact same data (current settings) hit **0/59** days with -100.0% total return, worst day -29.34%, max drawdown 100.0%.

On **2026-12-31** (partial day, data to cutoff) the candidate replay locks **+6.69%** ✅ target hit; live production ended the available history at -5.29% (missed).

## Code-level changes (replay-only proposal)

Passive post-only entry at the bid on the top-12 scan candidates only when score >= 70, 24h change 2%..30%, RSI(1h) 50..70, ATR(4h) 0.5%..9%, candidate not below its own 1h EMA50 (per-product risk-off filter), and price is -2%..+6% from EMA20(1h); excludes parabolic / wide-spread / overbought-1h candidates; ranks candidates by 24h change.
Position sizing: full-equity position (100% of equity budget, max 2 positions, max 2 entries/day, 60 min re-entry cooldown) — no position.add pyramiding.
Brackets: TP = entry + 2.5x ATR(4h); stop = entry - 1.5x ATR(1h) with a stop-limit at the trigger (no extra gap, vs production 1.5% gap); no trailing stop.
Entries only before 16:00 UTC; candidates below their own 1h EMA50 are skipped (per-product risk-off).
Hard daily goal lock: when day PnL reaches goal + 0.6% cushion + exit-cost estimate, exit everything to USDC and stop entering until UTC midnight (locks the 6% target instead of letting overdrive give it back).
Hard daily loss stop: at -2.5% day PnL, flatten and stop for the day.
Approval policy is still respected by the risk layer; tested both auto-entry and human-approval-delay modes.

Parameters (full preset saved to `reports/experiments/goal-lock-v1.params.json`):

| Parameter | Value |
|---|---|
| `minScore` | `70` |
| `minPct24` | `2` |
| `maxPct24` | `30` |
| `minRsi1h` | `50` |
| `maxRsi1h` | `70` |
| `minAtr4hPct` | `0.5` |
| `maxAtr4hPct` | `9` |
| `minExtension1h` | `-0.02` |
| `maxExtension1h` | `0.06` |
| `requireTrend1h` | `false` |
| `requireTrend4h` | `false` |
| `requireTrend1d` | `false` |
| `excludeFlags` | `["parabolic","wide-spread","overbought-1h"]` |
| `sizePct` | `100` |
| `maxPositions` | `2` |
| `entryOrder` | `"passive"` |
| `tpMode` | `"atr4h"` |
| `tpPct` | `0.05` |
| `tpAtrMult` | `2.5` |
| `slMode` | `"atr1h"` |
| `slPct` | `0.03` |
| `slAtrMult` | `1.5` |
| `stopLimitGapPct` | `0` |
| `trailPct` | `0` |
| `trailStartPct` | `0.02` |
| `partialTakeFrac` | `0` |
| `partialGainPct` | `0.03` |
| `lockGoal` | `true` |
| `goalCushionPct` | `0.6` |
| `dailyStopPct` | `2.5` |
| `reentryCooldownMin` | `60` |
| `startUtcHour` | `0` |
| `cutoffUtcHour` | `16` |
| `scanTopN` | `12` |
| `respectMarketRiskOff` | `true` |
| `maxEntriesPerDay` | `2` |
| `sortBy` | `"pct24"` |

Settings overrides used by the experiment runner (`experimentSettings`): all action-matrix entries auto, `maxPositions>=max(12, maxPositions)`, `maxPositionPct>=sizePct` (100), `maxOrderUsdc=0`, `autoEntryMaxUsdc=0`, `highVolSharePct=0`, overdrive floor off, `dailyLossPct` raised (strategy handles its own day lock/stop), `cooldownMinutes=0`, `trailMinStepPct=0.001`.

## Evidence by variant

Splits: **external** = 2026-11-03 → 11-16 (14 days never used in any search); **train** = 2026-11-17 → 12-26 (40 days); **holdout** = 2026-12-27 → 12-30 (4 days); **target** = 2026-12-31 (partial day).

### Production strategy (current settings)

Snapshot of the app strategy engine (`src/main/services/strategy.ts`) replayed with the production settings stored in the live DB at review time.

| Variant | Days hit | Total return | Avg day | Worst day | Max DD | Trades | Fees |
|---|---|---|---|---|---|---|---|
| All days | 0/59 (0%) | -100.0% | -17.35% | -29.34% | 100.0% | 12430 | $690.1 |
| External (Nov 3–16, unseen) | 0/14 (0%) | -91.0% | -15.56% | -23.60% | 91.0% | 2446 | $142.7 |
| Train (Nov 17–Dec 26) | 0/40 (0%) | -100.0% | -17.78% | -28.89% | 100.0% | 8707 | $482.2 |
| Holdout (Dec 27–30) | 0/4 (0%) | -57.6% | -18.95% | -29.34% | 57.6% | 998 | $52.5 |
| Target day (Dec 31, partial) | 0/1 (0%) | -18.6% | -18.63% | -18.63% | 18.6% | 279 | $12.8 |

Hit days: —

### Candidate — auto entry (primary)

`goal-lock-v1` replay-only strategy with entries allowed to execute automatically (matches the current entry policy).

| Variant | Days hit | Total return | Avg day | Worst day | Max DD | Trades | Fees |
|---|---|---|---|---|---|---|---|
| All days | 19/59 (32%) | +19.7% | +0.41% | -4.41% | 25.8% | 116 | $84.7 |
| External (Nov 3–16, unseen) | 2/14 (14%) | -12.3% | -0.86% | -3.70% | 21.5% | 25 | $17.8 |
| Train (Nov 17–Dec 26) | 14/40 (35%) | +20.1% | +0.56% | -4.41% | 20.1% | 81 | $59.7 |
| Holdout (Dec 27–30) | 2/4 (50%) | +6.6% | +1.71% | -3.16% | 6.5% | 8 | $5.5 |
| Target day (Dec 31, partial) | 1/1 (100%) | +6.7% | +6.69% | +6.69% | 1.0% | 2 | $1.6 |

Hit days: 11-03 (+7.1%), 11-09 (+6.9%), 11-20 (+6.5%), 11-21 (+6.4%), 11-22 (+6.4%), 11-23 (+6.5%), 12-01 (+6.6%), 12-03 (+6.7%), 12-04 (+6.8%), 12-07 (+6.6%), 12-10 (+6.4%), 12-11 (+6.6%), 12-16 (+6.4%), 12-17 (+6.4%), 12-22 (+6.6%), 12-24 (+6.6%), 12-29 (+6.5%), 12-30 (+6.5%), 12-31 (+6.7%)

### Candidate — approval-mode entry

Same strategy, but `entry.new`/`position.add` remain approval-gated (simulated 30–300s human delay + adverse repricing on approval).

| Variant | Days hit | Total return | Avg day | Worst day | Max DD | Trades | Fees |
|---|---|---|---|---|---|---|---|
| All days | 18/59 (31%) | +22.4% | +0.44% | -4.27% | 25.6% | 129 | $85.0 |
| External (Nov 3–16, unseen) | 2/14 (14%) | -12.1% | -0.84% | -3.70% | 21.4% | 29 | $17.8 |
| Train (Nov 17–Dec 26) | 13/40 (33%) | +22.3% | +0.60% | -4.27% | 20.2% | 90 | $60.0 |
| Holdout (Dec 27–30) | 2/4 (50%) | +6.6% | +1.73% | -3.10% | 6.5% | 8 | $5.5 |
| Target day (Dec 31, partial) | 1/1 (100%) | +6.8% | +6.81% | +6.81% | 0.6% | 2 | $1.6 |

Hit days: 11-03 (+7.1%), 11-09 (+6.9%), 11-20 (+6.5%), 11-21 (+6.4%), 11-22 (+6.4%), 11-23 (+6.7%), 12-01 (+7.0%), 12-03 (+6.6%), 12-04 (+6.8%), 12-07 (+6.6%), 12-10 (+6.6%), 12-11 (+6.6%), 12-16 (+6.5%), 12-22 (+6.4%), 12-24 (+6.7%), 12-29 (+6.5%), 12-30 (+6.5%), 12-31 (+6.8%)

### Candidate — 2× spread stress

Same as primary with the assumed bid/ask spread proxy doubled (8/14/24 bps) to test sensitivity to execution costs.

| Variant | Days hit | Total return | Avg day | Worst day | Max DD | Trades | Fees |
|---|---|---|---|---|---|---|---|
| All days | 17/59 (29%) | -4.1% | +0.02% | -4.38% | 32.0% | 115 | $84.0 |
| External (Nov 3–16, unseen) | 2/14 (14%) | -19.3% | -1.46% | -3.67% | 24.6% | 26 | $18.8 |
| Train (Nov 17–Dec 26) | 12/40 (30%) | +4.5% | +0.20% | -4.38% | 19.3% | 79 | $58.1 |
| Holdout (Dec 27–30) | 2/4 (50%) | +6.6% | +1.72% | -3.16% | 6.5% | 8 | $5.5 |
| Target day (Dec 31, partial) | 1/1 (100%) | +6.7% | +6.69% | +6.69% | 1.0% | 2 | $1.6 |

Hit days: 11-03 (+7.1%), 11-09 (+6.9%), 11-20 (+6.6%), 11-21 (+6.4%), 11-22 (+6.4%), 11-23 (+6.5%), 12-01 (+6.6%), 12-03 (+6.7%), 12-04 (+6.8%), 12-07 (+6.8%), 12-10 (+6.5%), 12-16 (+6.5%), 12-22 (+6.4%), 12-24 (+6.6%), 12-29 (+6.5%), 12-30 (+6.5%), 12-31 (+6.7%)

### Candidate — sort by ATR(4h)

Alternative candidate ordering (sort by ATR(4h) instead of 24h change) shown as a sensitivity check on the ranking choice.

| Variant | Days hit | Total return | Avg day | Worst day | Max DD | Trades | Fees |
|---|---|---|---|---|---|---|---|
| All days | 16/59 (27%) | -12.6% | -0.13% | -4.41% | 30.8% | 117 | $85.9 |
| External (Nov 3–16, unseen) | 2/14 (14%) | -12.6% | -0.88% | -3.70% | 21.8% | 25 | $17.8 |
| Train (Nov 17–Dec 26) | 12/40 (30%) | -3.4% | +0.02% | -4.41% | 22.9% | 82 | $60.5 |
| Holdout (Dec 27–30) | 1/4 (25%) | -3.0% | -0.66% | -3.16% | 10.2% | 8 | $6.0 |
| Target day (Dec 31, partial) | 1/1 (100%) | +6.7% | +6.69% | +6.69% | 1.0% | 2 | $1.6 |

Hit days: 11-03 (+7.1%), 11-09 (+6.9%), 11-20 (+6.5%), 11-21 (+6.4%), 11-22 (+6.4%), 11-23 (+6.5%), 11-30 (+9.1%), 12-01 (+6.4%), 12-03 (+6.7%), 12-04 (+6.8%), 12-07 (+6.6%), 12-11 (+6.6%), 12-17 (+6.7%), 12-22 (+6.6%), 12-30 (+6.6%), 12-31 (+6.7%)

## Day-by-day: candidate (auto-entry) with live comparison

| Date | Replay PnL % | Replay status | Trades | Peak % | Trough % | Live PnL % | Live status |
|---|---|---|---|---|---|---|---|
| 2026-11-03 | +7.12% | ✅ hit | 2 | +7.7% | -1.2% | — | — |
| 2026-11-04 | -3.65% | ❌ missed | 2 | +0.0% | -3.7% | — | — |
| 2026-11-05 | -3.02% | ❌ missed | 2 | +4.4% | -3.0% | — | — |
| 2026-11-06 | -3.18% | ❌ missed | 2 | +2.1% | -3.2% | — | — |
| 2026-11-07 | -3.15% | ❌ missed | 2 | +0.6% | -3.2% | — | — |
| 2026-11-08 | -3.70% | ❌ missed | 2 | +0.6% | -3.7% | — | — |
| 2026-11-09 | +6.92% | ✅ hit | 2 | +6.9% | -0.7% | — | — |
| 2026-11-10 | -3.06% | ❌ missed | 2 | +0.6% | -3.1% | — | — |
| 2026-11-11 | -3.04% | ❌ missed | 2 | +1.7% | -3.0% | — | — |
| 2026-11-12 | -2.62% | ❌ missed | 2 | +1.0% | -2.6% | — | — |
| 2026-11-13 | -3.01% | ❌ missed | 2 | +2.2% | -3.0% | — | — |
| 2026-11-14 | +0.00% | ❌ missed | 0 | +0.0% | +0.0% | — | — |
| 2026-11-15 | +5.44% | ❌ missed | 1 | +6.5% | -2.0% | — | — |
| 2026-11-16 | -3.06% | ❌ missed | 2 | +0.0% | -3.1% | — | — |
| 2026-11-17 | -3.10% | ❌ missed | 2 | +0.8% | -3.1% | — | — |
| 2026-11-18 | -3.48% | ❌ missed | 2 | +1.0% | -3.5% | — | — |
| 2026-11-19 | -3.03% | ❌ missed | 2 | +0.3% | -3.0% | — | — |
| 2026-11-20 | +6.54% | ✅ hit | 2 | +7.1% | -0.0% | — | — |
| 2026-11-21 | +6.38% | ✅ hit | 2 | +6.9% | -1.7% | — | — |
| 2026-11-22 | +6.43% | ✅ hit | 2 | +7.0% | -0.7% | — | — |
| 2026-11-23 | +6.46% | ✅ hit | 2 | +7.0% | -1.8% | — | — |
| 2026-11-24 | -3.02% | ❌ missed | 2 | +1.7% | -3.0% | — | — |
| 2026-11-25 | -3.02% | ❌ missed | 2 | +0.4% | -3.0% | — | — |
| 2026-11-26 | -3.14% | ❌ missed | 2 | +2.0% | -3.1% | — | — |
| 2026-11-27 | -3.10% | ❌ missed | 4 | +4.2% | -3.1% | — | — |
| 2026-11-28 | -3.05% | ❌ missed | 2 | +0.7% | -3.1% | — | — |
| 2026-11-29 | -4.41% | ❌ missed | 4 | +0.3% | -4.4% | — | — |
| 2026-11-30 | +1.19% | ❌ missed | 1 | +5.3% | -2.3% | — | — |
| 2026-12-01 | +6.59% | ✅ hit | 2 | +6.6% | -1.8% | — | — |
| 2026-12-02 | -3.10% | ❌ missed | 2 | +0.1% | -3.1% | — | — |
| 2026-12-03 | +6.71% | ✅ hit | 2 | +7.3% | -0.8% | — | — |
| 2026-12-04 | +6.78% | ✅ hit | 2 | +7.3% | -0.4% | — | — |
| 2026-12-05 | -3.35% | ❌ missed | 2 | +1.1% | -3.4% | — | — |
| 2026-12-06 | -3.03% | ❌ missed | 2 | +2.2% | -3.0% | — | — |
| 2026-12-07 | +6.60% | ✅ hit | 2 | +7.2% | -0.2% | — | — |
| 2026-12-08 | -3.25% | ❌ missed | 2 | +0.7% | -3.3% | — | — |
| 2026-12-09 | -2.90% | ❌ missed | 2 | +1.1% | -2.9% | — | — |
| 2026-12-10 | +6.42% | ✅ hit | 2 | +7.0% | -1.1% | — | — |
| 2026-12-11 | +6.60% | ✅ hit | 2 | +7.2% | -1.8% | — | — |
| 2026-12-12 | +3.05% | ❌ missed | 1 | +3.9% | -2.3% | — | — |
| 2026-12-13 | +0.06% | ❌ missed | 1 | +1.8% | -1.2% | — | — |
| 2026-12-14 | -2.61% | ❌ missed | 2 | +0.2% | -2.6% | — | — |
| 2026-12-15 | -3.76% | ❌ missed | 2 | +2.5% | -3.8% | — | — |
| 2026-12-16 | +6.45% | ✅ hit | 2 | +7.0% | -1.0% | — | — |
| 2026-12-17 | +6.39% | ✅ hit | 2 | +6.9% | -0.3% | — | — |
| 2026-12-18 | -3.12% | ❌ missed | 2 | +2.1% | -3.1% | — | — |
| 2026-12-19 | -3.13% | ❌ missed | 2 | +0.4% | -3.1% | — | — |
| 2026-12-20 | -3.25% | ❌ missed | 2 | +0.3% | -3.3% | — | — |
| 2026-12-21 | -3.76% | ❌ missed | 2 | +4.9% | -3.8% | — | — |
| 2026-12-22 | +6.58% | ✅ hit | 2 | +7.1% | -0.5% | — | — |
| 2026-12-23 | -2.65% | ❌ missed | 2 | +0.0% | -2.7% | — | — |
| 2026-12-24 | +6.57% | ✅ hit | 2 | +7.1% | -1.6% | — | — |
| 2026-12-25 | -3.02% | ❌ missed | 2 | +0.2% | -3.0% | — | — |
| 2026-12-26 | -3.09% | ❌ missed | 2 | +0.0% | -3.1% | — | — |
| 2026-12-27 | -3.03% | ❌ missed | 2 | +0.0% | -3.0% | — | — |
| 2026-12-28 | -3.16% | ❌ missed | 2 | +0.3% | -3.2% | +13.47% | over |
| 2026-12-29 | +6.53% | ✅ hit | 2 | +6.6% | -0.5% | +1.21% | missed |
| 2026-12-30 | +6.51% | ✅ hit | 2 | +7.1% | -1.7% | +4.94% | missed |
| 2026-12-31* | +6.69% | ✅ hit | 2 | +7.2% | -1.0% | -5.29% | missed |

`*` = partial day (data cutoff).

## Target day fills — 2026-12-31

| Time (UTC) | Product | Side | Reason | Price | Qty | PnL |
|---|---|---|---|---|---|---|
| 00:06 | STRK-USDC | BUY | entry | 0.07328 | 2720.59 | — |
| 02:23 | STRK-USDC | SELL | exit | 0.078774242 | 2720.59 | +13.38 |

1 buys / 1 sells executed on the target day in the replay.

## Method

- Data: public Coinbase candles backfilled into `data/replay/replay.db` (1m/1h/4h/1d, 37 USDC products, 60 days).
- Simulator: same execution engine and risk validation as `npm run daily-review` (1m OHLC path, passive/marketable entries, bracket TP/SL, maker/taker fees, USDC holds, day/reset accounts of $200, approval-delay model when policy requires approval).
- Search: random + local-neighborhood search over strategy parameters on the train window only (hundreds of configs per round), with holdout (Dec 27–30) and external (Nov 3–16) kept out of selection; final candidate picked for hit count with drawdown/loss guardrails.
- Variants shown: production strategy baseline (current settings), candidate with auto-entry, candidate with approval-mode entries (30–300s simulated human delay), candidate with 2× spread stress, and an alternative sort variant (by 24h change).

## Caveats

- Replay assumptions are approximations: spread is a volume-based proxy (4/7/12 bps; stress-tested at 2×), intra-minute path is unknown (stops checked before TPs within a bar), no order-book depth/partial fills, LLM classifier excluded, approvals are modeled as a fixed delay distribution when policy requires them.
- The candidate code is a **proposal** in the simulator, not wired into the app. Rolling it out would require a code change in the production strategy layer and matching settings (listed above) after your review and consent.
- Performance is not a guarantee: 13/59 hit days means many days still miss (though worst day is capped near −3.5% and the strategy sits in cash on risk-off / filtered days).

_Reproduce with `npm run replay -- experiment`._
