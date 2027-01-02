# Strategy ideas & research notes

Living planning notes from live observations and replay analysis. Nothing here is auto-applied;
strategy changes are proposed/benchmarked by the daily loop and activated manually from the
Strategies page.

---

## 2027-01-01 — VVV case study & "one strategy per coin type"

### What happened with VVV-USDC

Profile at entry (from the live entry decision + public candles):

- Liquid high-beta alt: ~$10.2M–12.1M 24h volume, ~5 bps spread; ATR(1h) **1.53%**, ATR(4h)
  **3.63%**, ATR(1d) **8.06%**.
- Trend: above EMA20/50/200 on 4h and 1d (1d RSI ~64); 1h was choppy and below its 1h EMA50 for
  most of the prior 24h.
- Jan 1 UTC path: open 34.82, low 34.36 (01:18), flat 35.0–35.5 until ~13:00, then 35.06 (13:00)
  → 35.85 (13:17) → 36.67 (13:31) → high **38.00** (14:16).

Entry chain (why it was late):

1. **Per-product 1h EMA50 risk-off** blocked new entries from Dec 31 evening onward; logged
   risk-off 11:51:45 (close 35.2777 vs EMA50 35.4752), only logged risk-on at **13:17:46**
   (35.8515 vs 35.4685). The whole 35.06 → 35.85 leg was untradeable by rule.
2. **Scan shortlist = top 12 by 24h % change**: at 13:17 VVV's 24h change was about **−0.76%**
   (rank ~16/50, cutoff ~−0.14%), so it was not analysed even after risk-on. It only re-entered
   the shortlist around 13:20 when 24h change turned positive (rank ~9–10).
3. **No free USDC (cash locked by a stale unfilled buy order)**: a post-only NEAR entry from
   09:31 (5.796 NEAR @2.5824, **~$15 hold**) was never filled/cancelled and tied up USDC.
   Sequence: PUMP TP filled 13:29:02 (~$15.9 freed) → same 2-min cycle 13:29:48 PUMP (score 100,
   high-vol sleeve) re-entered (~$15.17 consumed) → STRK exit 13:30:06 freed ~$14.84 →
   **13:31:48 VVV (score 99) finally got ~$15.13**.
4. **Marginal RR**: VVV risk/reward was **1.3278** vs minimum **1.30** (passed by ~2%).
   Entry was passive post-only at the bid 36.5506, filled 13:34:42 (36.55, ~5% above day open).

Outcome / giveback:

- Initial 0.414 VVV @36.5506; then 3 `position.add` fills at 37.51 (0.397), 37.6773 (0.397),
  37.7024 (0.374) at 14:39–14:46 → **1.582 VVV**, avg **37.44** (~$59, ~30% of equity).
- Trailing stop ratcheted to 36.9185; TP 39.1147; HWM 37.80.
- Stopped out at **14:52:30** (1.582 sold around 36.90) → **≈ −$1.14 net** on the round trip.
- A new resting VVV add bid (0.403 @36.7001, ~$14.83 hold) was placed at 14:53 before/around the
  stop-out window — another example of cash sitting in unfilled post-only orders.
- Previous VVV round trip Dec 29: 0.944 @38.2299 → 36.7212 (16:05) → ≈ **−$1.69 net (−4.7%)**.

### Today's market (2027-01-01, ~15:36 UTC)

- Low-growth / choppy tape: tracked 50 products median 24h change **~+0.03%**, only 25/50
  positive; best BICO +39.5%, FARTCOIN +20.4%; worst AMP −11.3%, USELESS −5.8%. Most alts flat.
- Bot: day peak equity **202.93 at 13:29 UTC**, gave back to **199.27** by 15:36 (start 200.50),
  day net **−$1.23 (−0.61%)**, **62 trades**, **$2.48 fees**. Early gains were not protected.
- Pattern to study: in low-growth markets, re-entries after TP (PUMP), chasing adds after
  breakout (VVV), and trailing exits on chop turn small wins into givebacks and fee drag.

### Idea: one strategy (profile) per coin type

Instead of one parameter set for every asset, classify the tracked universe into volatility /
liquidity buckets and let each bucket use its own entry/exit/sizing profile (and let the daily
strategy generator propose candidates per bucket or with bucket-aware logic).

Proposed buckets (thresholds to calibrate with the 60-day replay DB):

- **Super volatile** — e.g. ATR(4h) > ~6–7% or ATR(1d) > ~12–15%, wide 24h range, high wick risk
  (PUMP-like, some new listings/memes). Profile: smaller per-trade risk budget, wider ATR stops
  or no trailing until target, earlier partial TP / day goal lock, fewer adds (or no adds),
  higher score/RR gate, longer post-loss cooldown, avoid chasing vertical extensions.
- **Volatile** — mid ATR band (~2–6% 4h), liquid alts (VVV/HYPE/STRK/ZEC/AAVE/...). Profile:
  current momentum/breakout core, ATR brackets, noise-aware trailing (current widened settings),
  adds allowed only under tight conditions.
- **Stable-ish** — low ATR, tight spread, deep liquidity, majors/stable-correlated (BTC/ETH/PAXG/
  maybe large caps). Profile: mean-reversion or slower trend entries, tighter costs-aware TP,
  larger size allowed within risk caps, tighter stops or grid-like scaling, faster goal lock.

Design questions to settle:

1. **Classification**: dynamic per cycle from ATR%(1h/4h/1d), range24, spread bps, volume, realized
   vol, trend alignment, or static list refreshed daily? Probably data-driven with hysteresis so
   coins don't flip buckets every cycle.
2. **Where it lives**: a `bucket` field on `Candidate`/`ProductInfo` (computed by analysis, shared
   by live + replay) so strategy modules can branch (`input.candidates[i].bucket` or
   `lib.bucket(candidate)`), plus per-bucket caps/size rules in Settings or strategy `settingsPatch`.
3. **Benchmarking**: benchmark each candidate across all tracked products, and also report
   per-bucket slice metrics (hits, return, drawdown, fees) so a strategy can't win by only
   trading one type while hiding losses in another.
4. **Market regime layer** (orthogonal to coin type): low-growth/choppy tape detector from
   breadth (% above 1h EMA50), median 24h change, realized vol, BTC trend → slow down: higher
   score/RR gate, smaller size, fewer re-entries, harder goal lock after green day.

### Entry-order mechanics: passive bid vs reaction time (2027-01-01 observation)

> **Implemented 2027-01-01 (v0.9.24):** default `policy.caps.entryPriceMode = 'nearAsk'`
> (post-only one tick below best ask, becomes top bid, still maker) and
> `entryOrderTtlMinutes = 2` (checked every 30s monitor tick + cycle; unfilled BUY entry/add
> limit orders older than TTL are cancelled/logged as `entry.cancelled`). Both configurable in
> Settings → Risk caps; replay simulator mirrors the TTL and near-ask pricing. Remaining idea:
> optional 3-slice ladder (low/mid/near-ask) if near-ask fills still leave gaps.

`entry.new` / `position.add` use a **post-only limit at the bid** (`floorToIncrement(bid)`), so the
bot is a passive maker: it does not cross the spread, pays maker fee instead of taker, and only
fills if price comes down to its bid. On a reprice it can only move the limit **downward** (to stay
below ask), never upward — it never chases a rising coin; there is also no TTL/cancel for unfilled
entries.

Measured on 2027-01-01 entries/adds (31 orders): 29 filled, **2 never filled** (NEAR 09:31 entry
still open 5h+; VVV 14:53 add bid), median fill delay **18s**, but **9 took >60s** and 4 took >3
min; ATOM entry filled **3.6h later** and ETH **2.9h later** when price returned to the old limit.
All fills were exactly at the limit price. So the intuition is right for momentum names: passive
bids trade fill probability/speed for a better price + maker fee — good for mean-reversion/stable
buckets, potentially "too slow/misses the move" for fast breakout buckets. Ideas: bucket-specific
entry style (aggressive/taker with slippage budget for super-volatile momentum; passive bid for
others), order TTL/cancel-replace if not filled within N minutes or if thesis/candidate changes,
and reserve budget so stale orders don't lock cash.

### Fast operational fixes suggested by this case

- **Cancel/replace stale unfilled entry/add orders** (e.g., older than 15–30 min or when price
  drifts away) so USDC is not locked for hours (NEAR 09:31 order; VVV 14:53 add bid). Consider
  reserving ≥ one slot of free USDC for fresh signals.
- **Shortlist ranking**: top-12 by raw 24h change lags early breakouts (VVV was rank 16 at the
  moment its 1h trend reclaimed EMA50, while 4h/1d trend was already strong). Consider ranking by
  a blend of 24h change + 4h relative strength/trend + volume, or widening the shortlist.
- **Risk-off confirmation**: 1h close/EMA50 uses the live forming hourly candle and flips fast;
  evaluate whether last-closed-candle EMA50 or a 4h trend allowance reduces late entries/whipsaw.
- **Entry/exit latency**: passive post-only entry adds 3–4 minutes in fast moves; consider
  aggressive entry for high-confidence breakout bucket, with ATR-based slippage budget.
- **Giveback guard**: after a good day early (e.g., +1–2%), tighten trail on gains / lock a
  portion of day profit to avoid round-tripping in a choppy market.

---

## Idea: 30-minute LLM portfolio review ("LLM portfolio manager")

Have a separate **every-30-minutes LLM cycle** that looks at everything the app knows and can
make a portfolio-level decision (hold / reduce / exit / take partial profit / pause new entries /
re-enter), in addition to the deterministic 30s monitor and 2-min strategy cycle.

Why it could help:

- The strategy loop is myopic per cycle and per candidate; a 30-min review can see the whole book
  (exposure per bucket, correlated positions, cash locked in open orders, day P&L vs goal, fees,
  recent stops/givebacks) and act like a portfolio manager.
- It can combine signals current code handles with separate rules: VVV-style late chase + adds,
  giveback after a green day, choppy breadth, stale resting orders, cluster of positions in the
  same high-vol bucket.
- It could also steer which bucket strategy applies (super volatile / volatile / stable-ish) or
  temporarily de-risk in a low-growth regime.

Proposed shape (keep it safe and auditable):

1. **Inputs (compact, fresh snapshot each run)**: day stats/equity/realized/unrealized/fees/goal,
   cash available + holds, positions with avg/stop/TP/trailing/bucket, open orders (including stale
   unfilled), current candidates with scores/metrics/reasons/all 50 tracked products if useful,
   market regime summary (breadth, median 24h change, ATR/vol, BTC/ETH trend), settings/caps,
   recent fills/decisions (last 30–60 min), recent daily lessons and last LLM decision + outcome.
2. **Output**: strict JSON: `{ decision: "no_op" | "de_risk" | "trim" | "exit" | "pause_entries" | "resume" | ..., intents?: Intent[], rationale: string, ttlMinutes: number }` — or let it choose among
   known safe portfolio actions rather than free-form orders. Reuse existing Intent shapes.
3. **Guardrails**: every output validated by `RiskService` + policy matrix + hard caps/kill switch;
   never override kill switch / cooldown / protective orders without explicit action; restrict to
   position adjustment and entry gating (no transfers, no leverage, no mode switching, no settings
   edits beyond bounded portfolio parameters); max N actions/turnover per 30-min window; expire
   stale suggestions after TTL; if LLM fails/times out/malformed → no-op fallback; rate-limit
   calls and track cost in `llm_usage` (purpose `portfolio_review`); audit every prompt decision
   and execution with `strategyId`/`llmReviewId`.
4. **Rollout**: start in shadow/advisory mode (log suggestion vs what bot did, show on Dashboard/
   Activity, no orders), evaluate offline against replay or paper account, then allow paper/dry-run
   actions, then live with approvals/limits. Add a UI toggle, cadence setting (e.g. 30 min),
   model setting, and manual "run review now" button.
5. **Open questions**: does the LLM pick actions itself or only rank/choose among strategies per
   coin bucket? How to avoid flip-flopping (hysteresis, min interval between opposing actions,
   decision TTL)? Cost budget per day? Does it see raw tabular state or the same summaries the
   strategy/runtime uses? How to benchmark non-deterministic decisions (record snapshots + shadow
   outcomes)? How to make it aware of locked cash/stale orders?

---

## Live observation — 2027-01-02: manual micro-trades (TRUST / HIGH / AST)

Manual Coinbase-app buys in tokens outside the bot's normal flow:

- **TRUST-USDC** (not in CLI spot universe): bought 147.1 @ 0.0674183 at 09:59 UTC (taker,
  $9.92 notional + $0.0496 fee), sold 147.1 @ 0.07126 at 14:33 UTC (maker, $10.48 notional −
  $0.0262 fee) → **net +$0.49 (+4.91%)** in ~4.5h; gross +$0.57, fees $0.076 (≈15% of the gross
  profit).
- **HIGH-USDC** (in CLI universe, limit-only orderbook) and **AST-USDC** (not in CLI universe):
  manual entries later the same day; HIGH/AST marks plus fees dragged the day to −5.96% even
  though TRUST closed green. Manual positions also count in equity/day P&L, so they influence the
  strategy's daily-loss stop and goal tracking.

What "getting good at micro-transactions" needs:

- **Fee-aware round trips**: with current fees a taker entry + maker exit costs ~0.75% (maker/maker
  ~0.5%, taker/taker ~1%); a $10 position earning $0.50 has $0.08 eaten by fees. Prefer maker
  entries/exits and demand a minimum expected move after fees (already in `fees.ts` math).
- **Tradable universe first**: check `coinbase products list product_type==SPOT` before planning a
  setup — CLI can't trade unsupported pairs (TRUST/AST) and limit-only books (HIGH) reject market
  exits. The Positions page toggle marks excluded manual positions, and the bot warns for
  untradable holdings.
- **Momentum profile mismatch**: current selective-momentum strategy caps `pct24` at 30% and scores
  top-12 by blend; spikes like HIGH (+57% 24h) are filtered out, while TRUST/AST-like picks are
  often outside the scan. A separate "micro momentum" bucket would need its own entry/exit rules
  (higher volatility tolerance, smaller size, mandatory maker exit, hard day-loss cap) and should
  be tested in the strategy lab before any live use.
- **Position size vs. risk**: $10 trades cannot move equity meaningfully; same percentage edge on
  larger size has proportionally more fee dollars but same % cost — size should follow the
  strategy's risk budget, not ad-hoc app buys.

---

## Idea: Multi-branch strategy + buy-the-dip branch (regime router, diversity, crisis survival)

Premise: no single rule set wins in every regime. Instead of one monolithic strategy, run a small
**portfolio of branches** with explicit risk budgets, routed by a market-regime detector, so the book
keeps some exposure in trends, participates in sharp dips, and stays mostly cash in broad risk-off
washouts. All branches share the same hard risk layer (`RiskService`, caps, cooldowns, day loss
brakes, kill switch) and are versioned/benchmarked like today's strategy-lab modules.

### 1. Buy-dip / mean-reversion branch

- **Entry setup**: liquid spot pairs (CLI-tradable, not limit-only) after a short-term flush — e.g.
  daily/24h drop ≥ X% or 1h/4h capitulation candle — with quality filters: above long-term trend
  (1d EMA200 or 30d baseline), volume spike, no stablecoin/untradable/dust, spread and depth OK.
- **Confirmation required** before buying (never catch the first knife): reclaim of a short EMA/VWAP
  on 15m/1h, higher low, and/or market breadth turning (positive share of top-N rising, median 24h
  improving, BTC/ETH reclaiming 1h EMA50). Could be one or two confirmations for a probe, more for
  follow-up tranches.
- **Staged entries, hard invalidation**: 2–3 tranches max, each small (e.g. 15–25% of the normal
  position), maker limits where possible; fixed invalidation below the flush low / X ATR; no
  unlimited averaging down. Time stop if no bounce within N hours.
- **Exit**: mean-revert target (EMA20/VWAP/previous support), or fixed net target after fees, or
  trailing once in profit; hard stop always attached. Prioritise maker exits to keep fee drag low.
- **Budget**: separate dip risk bucket (e.g. 20–35% of risk budget, max 2–3 concurrent dip trades,
  smaller size than trend entries) so it can't dominate the book or blow the day.
- **Default market state**: allowed only when regime is choppy/bullish or breadth is washed out but
  stabilising; disabled in free-fall regime (see router below).

### 2. Branch catalogue (each branch a modular strategy + settingsPatch)

| Branch | Regime it fits | Core rule |
|---|---|---|
| **Trend / selective momentum** (current `selective-momentum-atr7`) | Broad uptrends, rising breadth | Strong 24h/RSI/ATR filters, one position at a time, daily goal lock & loss stop |
| **Dip-buy / mean reversion** (new) | Sharp pullbacks inside a longer uptrend, high-vol days with stabilising breadth | Staged confirmation entries, tight invalidation, quick mean-revert targets |
| **Range / mean-reversion grid** (optional) | Sideways chop, low trend | Buy lower range / sell upper range, smaller size, hard range break stop |
| **Volatility bucket variants** | One strategy per coin vol bucket (super-volatile / volatile / stable-ish) | Separate sizing, trail and TP multiples by bucket |
| **Defensive / cash** (always available) | Broad risk-off, negative breadth, high correlation | Hold cash/USDC, no new entries (current risk-off + day-halt behaviour) |

### 3. Regime router / portfolio allocator

Inputs (compact, computed each cycle):
- **Market breadth**: % of liquid USDC pairs green over 24h, median 24h change, dispersion; progress
  of candidate scores; number of names above 1h/4h/1d EMA50/EMA200.
- **Leader trend**: BTC/ETH/SOL relative to EMA20/50/200 on 1h/4h/1d, ATR% and realized vol, drawdown
  from ATH/recent high.
- **Correlation/risk**: average pairwise correlation proxy, share of total equity in one bucket/coin,
  open risk (sum of stop-risk), free USDC, locked cash, recent realized P&L, streak/cooldown state.

Router output:
- Active branches + **capital/risk budget per branch** (e.g. trend 50%, dip 25%, range 15%, cash 10%;
  scaled down in high-vol/risk-off).
- Per-branch enable/disable with **hysteresis** (enter regime only after N confirmations, exit after
  M; minimum dwell time) to avoid flip-flopping on one candle.
- Diversification caps: max % equity per coin, per volatility bucket and per correlated cluster;
  max concurrent positions per branch; global risk budget (sum stop-risk ≤ X% equity); cash floor.
- Circuit breakers: daily loss stop (existing), portfolio drawdown brake (e.g. soft brake −3%, hard
  brake −5% of equity), cooldown; consult `bot_state`/`audit_log` for persistence across restarts.

### 4. Mainstream portfolio construction

- **Risk parity / fractional sizing**: size each trade so stop-risk is a small fixed % of equity
  (e.g. 0.25–0.5%), not full-available-USDC; cap per-coin weight (e.g. ≤15–20%) and per-bucket.
- **No single point of failure**: never let one branch or one coin exceed its share; keep part of
  equity in cash/USDC (dry powder) as a strategic buffer.
- **Rebalance on regime change, not per tick**: trim weak branches, pause new risk, never chase
  after a spike; rotate into cash when breadth median turns deeply negative.
- **Fees/latency**: maker-first entry/exit preference, avoid illiquid/limit-only/untradable pairs;
  minimum expected move after fees; limit resting entries TTL.

### 5. How to evaluate before going live

1. Implement branches as strategy-lab modules and replay over the 60-day window (and extend history
   where data allows), splitting by regime labels (bull / chop / drawdown).
2. Compare:
   - current single strategy,
   - each branch alone,
   - static mix (fixed weights),
   - regime router (hysteresis).
   Metrics: total return, max drawdown, worst day, Calmar, hit rate, daily P&L volatility, turnover &
   fees, exposure (% time in market), tail risk (5th percentile day), holdout consistency.
3. Stress tests: 2027-01-02-style broad dump, 2026-12-31 loss day, low-liquidity days; ensure the
   router's defensive branch actually cuts risk and no branch exceeds its budget.
4. Rollout: shadow/advisory (log router intent vs current), then paper, then dry-run, then live with
   approvals/caps; monitor `llm`/decision logs for misroutes and keep per-branch audit metadata.

### 6. Open questions

- Does the router live at the bot level (selects branch + settingsPatch per cycle) or inside one
  combined strategy module? Bot-level is cleaner for risk budgets/audit; module-level is faster to
  iterate in the lab.
- How to avoid overfitting regime thresholds on only ~60 days of replay? Keep few parameters, use
  economic priors, test sensitivity; prefer coarse regimes + hysteresis.
- Should dip-buy entries require user approval initially? Likely yes for the first live phase.
- How to handle manual/excluded positions in risk budgets? They consume real equity but should not
  be traded or counted in strategy slots (already excluded from strategy inputs); still count their
  mark-to-market in day P&L — decide if manual holdings should be excluded from day goal/loss math.
