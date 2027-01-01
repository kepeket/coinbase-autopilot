# Daily review: replay + strategy search

An offline tool that replays trading days on historical 1-minute Coinbase candles using the
**exact same strategy/risk code** as the app, then searches policy parameters to understand which
settings would have hit the daily goal. Reports are written to `reports/daily/` and parameter
changes are archived in `reports/configs/`. **Nothing is ever applied automatically.**

## Commands

```sh
# One-off history sync into data/replay/replay.db (safe to re-run; incremental)
npm run replay:backfill -- --days 60 --products 36

# Replay a single day / range with the production settings (read-only snapshot)
npm run replay -- replay --date 2026-12-31 --verbose
npm run replay -- replay --from 2026-12-28 --to 2026-12-31 --settings prod

# Full daily review: incremental sync → replay → parameter search → report
npm run daily-review -- --date 2026-12-31
npm run daily-review -- --eval-days 14 --holdout 4 --max-evals 120 --max-passes 3

# Replay-only strategy-code experiment (proposal, never wired into the app)
npm run experiment -- --to 2026-12-31

# Daily lesson: one plain-language lesson for the UTC day that just closed (LLM, deduped)
npm run learnings -- --date 2026-12-31
npm run learnings -- --date 2026-12-31 --dry-run   # build the live-log digest + prompt, no LLM call

# Inspect / compare config snapshots (for revert)
npm run replay -- configs list
npm run replay -- configs show <id|hash>
npm run replay -- configs diff <id|hash> prod
```

Useful flags: `--no-fetch` (skip market data sync), `--no-optimize` (baseline report only),
`--capital 200`, `--products 36`, `--settings prod|<snapshotId>|<file.json>`.

Environment overrides: `REPLAY_DATA_DIR` (default `data/replay/`), `REPLAY_REPORTS_DIR`
(default `reports/`), `PROD_DB` (default production `trader.db`, opened **read-only**),
`LEARNINGS_DIR` (default production userData `.../coinbase-trader-autopilot/learnings/`).

## Daily learnings

`npm run learnings` reads the previous UTC day's **live logs** from the production DB (read-only):
day stats, fills, decisions (including trailing-stop ratchets), approvals, audit/settings changes
and the daily report markdown if present. It calls the configured opencode model
(`settings.llm.model`) and asks for 3 candidate lessons in strict JSON, each with a stable topic
`key`, title, summary, plain-language markdown body, tags and evidence.

- **Dedup:** a candidate is rejected when its normalized `key` matches an existing lesson or its
  title is ≥70% token-similar to an existing title. The prompt lists all prior lessons; if every
  candidate is rejected the call is retried once with the rejection reasons, and the job fails
  (no lesson published) rather than writing a duplicate.
- **Storage:** one file per UTC day at `<userData>/learnings/<date>.json` (canonical, no git
  mirror). The desktop app reads this directory via the `learnings:list` IPC for the **Learnings**
  nav page; it never writes there.
- **Scheduling:** the hourly LaunchAgent trigger runs `learnings` every hour at :05 and only skips
  once `<yesterday>.json` exists, so LLM/network failures or laptop-sleep gaps retry automatically.
  Logs go to `logs/learnings.log`.

## Daily strategy improvement

`npm run strategies` asks opencode for one modular strategy candidate per UTC day, validates it in a
sandboxed `node:vm` module (`decide(input, lib, base)`), benchmarks it with the replay simulator
across **all tracked products** over all completed full days, and saves `code/<id>.js`,
`bench/<id>.json` and `registry.json` under `<userData>/strategies/` (override with `STRATEGY_DIR`).
Each replay day starts from the live `day_stats.start_equity` when recorded (otherwise $200) and the
day-start settings reconstructed from production `audit_log` `settings.update` history
(`src/replay/settings-history.ts`: full snapshots + partial patches, normalized to the current schema
without retroactively enabling newer features; falls back to live settings before the earliest live
history); a candidate's `settingsPatch` is layered on top. The benchmark stores the built-in
baseline, holdout split and condensed daily equity curve. Activation is gated (objective slightly
better than active, candidate profitable over the window, drawdown tolerance ≤ 2pp, holdout not
worse) and happens only from the desktop **Strategies** page; the running bot hot-swaps the active
module and falls back to the built-in strategy if the module errors. The hourly cron retries until
today's candidate is stored (`logs/strategies.log`). Manual testing:
`npm run strategies -- --date YYYY-MM-DD --code-file path.js` (or `--dry-run` to print the prompt);
`npm run strategies -- --rebench` recomputes all stored benchmarks (baseline + every candidate, same
settings history) without changing `activeId` or generating anything.

### Strategy lab (fast replay-only iteration)

`npm run replay -- strategy-lab --files candidate1.js[,candidate2.js...] [--no-baseline] [--days] [--out file.json]`
benchmarks one or more candidate modules against the same completed days, settings history, fees,
capital and holdout split as the production benchmark, sharing each day's market across candidates,
without touching the production strategies directory or registry. This is the harness used to build
and compare candidates before storing/activating one. The first lab strategy is archived in
`reports/strategy-lab/` (`selective-momentum-atr7.js` + `results.md`, 19/59 hits, +39.1% total,
maxDD 15.0%). Default backfill universe is now 50 products
(`npm run replay:backfill -- --days 60 --products 50`).

## Data

- `data/replay/replay.db` (gitignored): public Coinbase candles (1m/1h/4h/1d) for the top-volume
  USDC products + majors + optionally held products; product metadata snapshot; fetch coverage.
  The production database is never written to.
- `reports/configs/`: every review archives the config in use (`current`) and, when the search finds
  an improvement, the candidate (`recommended`, linked to the current hash via `parentHash`).
  `index.json` lists them chronologically.
- `reports/daily/<date>.md` / `.json`: the report (today's diagnosis, validation vs live,
  parameter search log, recommended diff, day-by-day comparison).

## How the replay works

- 1-minute loop over the UTC day. At each minute: conservative TP/stop checks (stop first if a bar
  touches both; stop-limit gaps fill at the bar open), then pending post-only limit entry fills,
  mark-to-market, the fast monitor pass (trailing stop / trailing TP / protection restore), and on
  `cycleMinutes` boundaries a full strategy cycle (scan → `StrategyEngine.build` → `RiskService.validate`
  → simulated execution). Risk/strategy/analysis code is shared with the app (`src/main/services/analyze.ts`,
  `strategy.ts`, `risk.ts`), not reimplemented.
- Account semantics match the paper broker: maker fee on entries/TPs, taker on stops/market exits,
  cost basis includes entry fee. Pending buys lock USDC like Coinbase holds. Day anchoring is
  close-to-close (previous day's final equity = today's `startEquity`), goal/overdrive/equity
  floor/daily-loss breaker/cooldown replicate `Bot.computeDay`.

### Known simplifications (read before trusting absolute PnL)

- **Historical order book/spreads are unavailable.** Spread is a volume-based proxy (4 bps above
  $10M 24h volume, 7 bps above $1M, 12 bps below); bids/asks are derived from the 1m close.
- **Approvals** (LLM classifier excluded, as decided): intents that require approval under the
  policy matrix are queued for a simulated human delay of 30–300s (calibrated from production
  approval latency, median ~3 min), then re-validated and entries repriced downward if the book
  moved. Auto/forbidden decisions are immediate. Approval denial/expiry is not modelled (all queued
  approvals eventually decide); the classifier's review prompts are ignored.
- **Each day starts from the same flat capital** (default $200), independent of previous days, so
  a hit is measured on a clean day account. This isolates "which settings would have hit the daily
  goal on day D" but does not model overnight positions or compounding.
- 1m OHLC can't resolve intra-minute path; when both stop and TP sit inside one 1m bar the stop is
  assumed first. Partial fills, queue position and exchange latency are not modeled.
- The replay starts from a flat account (`--capital`, default $200) at the beginning of the eval
  window, not from the live portfolio.

Because of the approval difference, validation against live `day_stats` will not match
trade-for-trade. Use the replay for **relative** comparison between configs, and the holdout days
to check that a recommendation is not just fitting one regime.

## Optimizer

- Objective: `1000 × days hitting the daily goal + total return % − 3 × max drawdown % − 25 × excess
  loss points` (excess loss = amount below `dailyLossPct + 2%` on completed days). Hits dominate;
  drawdown and tail losses act as guardrails.
- Search: coordinate descent over `policy.caps`, `policy.overdrive` and universe filters
  (`SEARCH_SPACE` in `src/replay/optimizer.ts`). Each pass evaluates one-parameter neighbours of the
  current config on the **train** days; the best improving neighbour is accepted and the next pass
  starts from it. Budget: `--max-evals`, `--max-passes`.
- Walk-forward: the last `--holdout` completed days are excluded from training and reported
  separately, together with the target day (partial when run mid-day).
- If no neighbour improves the objective on the training days, the report recommends keeping the
  current configuration.

## Strategy-code experiments (replay only)

`src/replay/experiment-strategy.ts` contains an experimental strategy implementation that is
**not imported by the production app**; `npm run experiment` evaluates it over the backfilled
candles and writes `reports/experiments/goal-lock-v1.md` (+ `.json` / `.params.json`). The current
proposal (`goal-lock-v1`) adds a hard daily goal lock (exit everything once day PnL reaches the goal
plus fee cushion and halt entries), a hard daily loss stop, passive entries with volatility/quality
filters, wider ATR-based brackets with no trailing stop, and per-product EMA50 risk-off filtering.
See the report for split-by-split evidence and stress tests. Adopting any part of it requires
separate review and explicit consent; nothing in production was changed or restarted by the loop.

## Adopting / reverting a recommendation

The tool only writes reports and config snapshots. To adopt a recommendation manually, open
`reports/configs/<recommended-id>.json` and apply its `settings` fields in the app (or via the
existing settings UI / approved policy change). To revert, take the earlier `current` snapshot
(`parentHash` points to it) and restore its values. `npm run replay -- configs diff <id> prod`
shows exactly what differs from the settings currently stored in the production database.

## Scheduling (UTC 00:00 daily)

```sh
./scripts/install-daily-review.sh
```

Installs a LaunchAgent (`com.kevinprettre.coinbase-trader.daily-review`) that fires hourly at :05
local time. `scripts/daily-review-cron.sh` acts only during the 00:xx UTC hour, once per UTC date
(guarded by `reports/.last-daily-review` and a lock directory), runs `npm run daily-review` with
incremental market-data sync (during 00:xx UTC no `--date` is passed, so the tool reviews the UTC
day that just closed), and logs to `logs/daily-review.log`. Reports land in `reports/daily/`,
snapshots in `reports/configs/`.
