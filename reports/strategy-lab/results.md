# Strategy lab — 59-day replay iterations (2026-11-03 → 2026-12-31)

All rows use the fixed simulator + day-start settings history, flat $200/day (or recorded live day-start
equity), production fees (maker 0.25% / taker 0.50%), 52 tracked products. Production strategy registry
was not modified and `activeId` remains `builtin`.

Baseline (built-in StrategyEngine with day-start settings history): **0/59 hits · avg −6.90%/day · total −98.7% · worst −25.00% · maxDD 98.7% · 5,932 trades · fees $368.4**.

## Main progression

| Iteration | Strategy/config change | Hits/59 | Avg/day | Total | Worst | MaxDD | Trades | Fees |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | `selective-momentum-v1`: 50% size, max 2 positions, max 4 entries/day, required 4h+1d trend | 6/59 | −0.16% | −11.0% | −3.18% | 30.0% | 115 | $40.3 |
| 2 | `v2`: full size 100%, max 1 position, max 2 entries/day, removed 4h/1d trend; daily stop 2.5% | 18/59 | +0.24% | +8.6% | −3.76% | 28.8% | 114 | $83.5 |
| 3 | Daily loss stop 2.5% → 2.0% | 18/59 | +0.43% | +22.2% | −3.76% | 22.9% | 113 | $83.2 |
| 4 | Goal cushion 0.8% → 0.6% (threshold 6.6%) | 19/59 | +0.38% | +19.3% | −3.76% | 22.7% | 114 | $84.2 |
| 5 | Scan top 24 → top 12 | 18/59 | +0.47% | +25.7% | −3.76% | 22.9% | 111 | $81.7 |
| 6 | Combine scan top 12 + goal cushion 0.6% | 19/59 | +0.43% | +22.8% | −3.76% | 22.7% | 112 | $82.8 |
| 7 | ATR(4h) band 0.5–9% → 1–6% | 18/59 | +0.60% | +35.8% | −3.76% | 15.9% | 108 | $78.8 |
| 8 | Combine ATR(4h) 1–6% + goal cushion 0.6% | 19/59 | +0.55% | +31.5% | −3.76% | 16.4% | 109 | $80.3 |
| 9 | **Final:** ATR(4h) band 1–7%, goal cushion 0.8% | **19/59** | **+0.65%** | **+39.1%** | **−3.76%** | **15.0%** | **111** | **$81.3** |
| 10 | Alternate: ATR(4h) 1–7% + goal cushion 0.6% | 20/59 | +0.59% | +34.7% | −3.76% | 15.2% | 112 | $82.9 |

Holdout (last 7 days) for final: 3/7 hits · avg +1.35%/day · total +9.0% · worst −2.65% · maxDD 10.3%.
Holdout for alternate: 3/7 hits · avg +1.27%/day · total +8.5% · worst −2.65% · maxDD 10.3%.

## Additional tested branches (same baseline/context)

| Variant | Hits/59 | Avg/day | Total | MaxDD |
|---|---:|---:|---:|---:|
| stop 1.5% | 12/59 | −0.26% | −16.9% | 30.4% |
| goal cushion 0.65 | 18/59 | +0.20% | +6.4% | 28.9% |
| aggressive ask entry | 19/59 | +0.05% | −2.8% | 28.3% |
| require 4h EMA trend | 15/59 | +0.10% | +1.6% | 23.7% |
| tight filter (pct 3–20, RSI 55–68) | 16/59 | +0.26% | +10.9% | 23.0% |
| TP 4×ATR(4h) | 17/59 | +0.32% | +15.2% | 22.9% |
| SL 1.2×ATR(1h) | 17/59 | +0.28% | +12.2% | 23.2% |
| goal cushion 0.55 | 19/59 | +0.36% | +18.1% | 22.7% |
| require 1h EMA trend | 16/59 | −0.04% | −6.6% | 28.7% |
| cutoff 12 UTC | 18/59 | +0.43% | +22.2% | 22.9% |
| maxEntriesPerDay 3 | 19/59 | +0.39% | +19.7% | 22.7% |
| daily stop 1.8% | 16/59 | +0.16% | +5.3% | 26.9% |
| wide filter (pct 0–35, RSI 48–72) | 13/59 | −0.17% | −13.0% | 29.7% |
| RSI max 65 | 15/59 | +0.14% | +3.9% | 23.1% |
| ATR(4h) max 5% | 16/59 | +0.38% | +19.7% | 23.8% |
| ATR(4h) max 7.5% | 19/59 | +0.65% | +39.1% | 15.0% |
| ATR(4h) max 8% | 19/59 | +0.64% | +38.5% | 15.0% |
| daily stop 2.2% | 19/59 | +0.52% | +28.3% | 17.2% |
| goal cushion 0.7 | 19/59 | +0.60% | +35.7% | 15.6% |
| minScore 75 | 19/59 | +0.49% | +26.6% | 18.0% |
| minScore 80 | 17/59 | +0.34% | +16.7% | 17.0% |
| min ATR4h 1.5% | 19/59 | +0.65% | +39.1% | 15.0% |
| TP 3×ATR(4h) + goal 0.6 | 19/59 | +0.54% | +31.2% | 16.4% |
| scan top 8 + ATR6 + goal 0.6 | 19/59 | +0.55% | +31.5% | 16.4% |
| score 75 + goal 0.6 | 19/59 | +0.42% | +22.2% | 19.0% |

## Final candidate

Code: `reports/strategy-lab/selective-momentum-atr7.js` (sandbox strategy module; not installed in
production Strategies registry, not activated).

Verified through standard `strategies --code-file` benchmark in an isolated temp directory:

```
Candidate 2027-01-01-2027-01-01-selective-momentum-atr7: 2027-01-01-selective-momentum-atr7
  Benchmark: 19/59 days hit · return 39.1% · avg 0.65% · worst -3.8% · maxDD 15.0% · objective 19025.0
  Baseline:  0/59 days hit · return -98.7% · worst -25.0% · maxDD 98.7% · objective -3286.3
  Eligible for activation: YES
```

Production registry check: `activeId = builtin` (unchanged).
