# Changelog

All notable changes to **Autopilot — Coinbase Trader** are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses semantic versioning.

## [0.9.31] — 2027-01-02

### Changed
- Positions card: product title gets its own full-width row; badges (base, risky, manual only, bot off) moved below the title so long names no longer get truncated. Added a clear **Purchase / Avg / Mark** stat row on each card (purchase price = last BUY fill, fallback avg entry) and the same purchase price in the chart modal header; mobile position cards also show `buy` price.

## [0.9.30] — 2027-01-02

### Added
- **Position chart**: clicking a card on the Positions page opens a modal with the same candlestick/EMA20-50-200/RSI chart used in Candidates, for that coin. Overlays on the chart: green vertical bar at each BUY fill time, red vertical bar at each SELL fill time with a red × at the fill price, and a dotted amber horizontal line at the last purchase price. Range selector with **48h default** plus 7d, 30d and 1y (15m / 1h / 4h / 1d candles via new `positions:chart` IPC); legend and Escape/backdrop close. Card close/toggle controls don't trigger the modal.

## [0.9.29] — 2027-01-02

### Changed
- Positions card badges shortened and no longer wrap: `manual only` (not in Coinbase CLI universe) and `bot off` (excluded from bot trading), with tooltips; toggle row renamed to "Bot trading on / Bot trading off". Untradable-position banner hidden for positions the user already excluded. Mobile position badges match (`Manual only` / `Bot off`).

## [0.9.28] — 2027-01-02

### Added
- **Per-position "Bot manages this position" toggle** on the Positions page: switch a manual holding off to exclude it from bot trading (no auto exits, stop.ratchet/tp.set protection, position slots or new entries on that product). Persisted in `kv.excluded_positions` (audit `position.exclude`, decision `position.excluded` / `position.included`), pruned automatically when the position is closed; excluded badge shown on desktop position cards and mobile positions.
- **Untradable/manual position guard**: bot logs `position.untradable` once per holding not in the Coinbase CLI products list (e.g. TRUST-USDC, AST-USDC) with a warning decision, push alert and desktop banner, explaining that the bot cannot place stops/TPs or exit and it must be managed in Coinbase; logs `position.untradable_cleared` when gone or excluded.
- Positions card now shows `manual · CLI can't trade` for pairs outside the CLI universe and disables close for them; `PositionView.tradable` and `PositionView.excluded` expose this state to desktop/mobile.

### Changed
- Strategy-lab re-entry experiments after the daily loss stop (cooldowns 60/90m, breadth filters, stricter re-entry gate, half/full size over 60 days) all increased max drawdown from 15% to 22–25%; the live strategy keeps the rest-of-day halt unchanged.

## [0.9.27] — 2027-01-02

### Added
- **Phone PWA: Lessons, Lab and Chat tabs** (6-tab bottom nav): daily lessons with search/tags/markdown/evidence, read-only strategy candidates with metrics/eligibility/holdout/day-by-day benchmark/code, and the assistant chat (messages, send request, apply proposed settings patch with confirmation). New authenticated companion endpoints: `GET /api/learnings`, `GET /api/strategies`, `GET /api/strategies/:id`, `GET /api/chat`, `POST /api/chat/send` (CSRF, single-flight), `POST /api/chat/apply` (CSRF). Strategy activation stays desktop-only; patches still go through the same settings sanitizer (mode/kill switch never LLM-editable). Service worker cache bumped to v2.
- **Strategy lab harness** (`npm run replay -- strategy-lab --files a.js[,b.js...] [--no-baseline] [--days] [--out file.json]`): replay-only candidate benchmarking over the same completed days, settings history, fees, capital and holdout split as the production benchmark, sharing each day's market across candidates, without touching the production strategies registry. First lab strategy archived in `reports/strategy-lab/` (`selective-momentum-atr7.js`, 19/59 hits, +39.1% total, maxDD 15.0%) — now the active production strategy.
- **`strategies --rebench`**: recomputes the stored built-in and candidate benchmarks with the current simulator/settings-history logic without changing `activeId`.

### Changed
- Day-start settings for replay/benchmarks are reconstructed from production `audit_log` `settings.update` snapshots + partial patches (`src/replay/settings-history.ts`), normalized to the current schema without retroactively enabling newer features.
- Candidate eligibility now also requires the candidate to be profitable over the benchmark window (total return > 0).
- Phone companion docs/README updated with the new screens and API surface; `tests/strategy-lab.test.ts` and companion tests cover settings reconstruction and learnings/strategies/chat endpoints.

## [0.9.26] — 2027-01-01

### Added
- **Menu-bar (status bar) app**: the app now lives in the macOS menu bar with a template icon and a live title showing today's P&L % (`+1.2%`). Left-click opens a rich popup rendered with the app's styling (today's equity, P&L and daily goal progress; monthly compound goal with pace marker, surplus vs pace, required daily rate and day counts; quick Kill switch / Cooldown buttons; Open app and Approvals shortcuts). Right-click opens a native menu with **Cooldown** (start manual cooldown until 00:00 UTC / cancel it / shows an active loss cooldown), **Kill switch** (engage/resume), Start at login, Show today's P&L in menu bar, and Quit.
- **Background operation**: closing the main window keeps the bot running in the menu bar; opening from the tray recreates the window. Optional **Start at login** (Settings) launches hidden into the menu bar without opening a window.
- New `showMenuBarPnl` setting (default on) and `src/shared/tray.ts` helpers with `tests/tray.test.ts`.

### Changed
- Tray template icons generated by `npm run icon` (`build/trayTemplate.png`, `build/trayTemplate@2x.png`, `build/trayTemplate.svg`) and packaged in the app bundle.
- Settings page adds toggles for the menu-bar P&L text and Start at login.

## [0.9.25] — 2027-01-01

### Added
- **Daily Learnings** (new **Learnings** nav page): every UTC day the LLM reads the previous day's live logs (fills, decisions/ratchets, approvals, audit/settings changes, day stats, daily report) and publishes one plain-language lesson with evidence. Duplicate topics are rejected deterministically (normalized topic key + title-similarity check; retried once with feedback), lessons live in `<userData>/learnings/<date>.json` (no git mirror), seeded with the 2026-12-31 ratchet post-mortem. The hourly LaunchAgent retries until yesterday's lesson is published.
- **Strategy lab** (new **Strategies** nav page): one generated strategy candidate per UTC day via opencode, stored under `<userData>/strategies/` (`code/<id>.js`, `bench/<id>.json`, `registry.json`). Modules run in a sandboxed `node:vm` (`decide(input, lib, base)`, optional `settingsPatch`/`scanTopN`), are benchmarked with the replay simulator across all tracked products (day-start equity from live `day_stats` where recorded, day-start settings snapshots, flat account per day), with built-in baseline, holdout split, condensed equity curve, day-by-day P&L, foresight projection and code view. Activation is gated (objective better than active, max drawdown within 2pp, holdout not worse), audited, hot-swapped by the bot, and can be reverted to built-in; runtime errors fall back to built-in and are audited.
- **Offline replay & daily review tooling** (`src/replay/`): 60-day backfill of 1m/1h/4h/1d Coinbase candles for the top **50** USDC products + majors into `data/replay/replay.db`; CLI commands `backfill`, `replay`, `daily-review`, `learnings`, `strategies`, `experiment`, `configs`; daily review reports (`reports/daily/`), config snapshots (`reports/configs/`), strategy experiments (`reports/experiments/`), LaunchAgent scripts (`scripts/daily-review-cron.sh`, `scripts/install-daily-review.sh`) and docs (`docs/daily-review.md`, `docs/strategy-ideas.md`). Combined with Learnings and Strategies in the hourly cron.
- **App-supervised ngrok tunnel** (Phone page): the app spawns/supervises the ngrok agent for a saved ngrok custom URL (passing `~/.config/ngrok/autopilot-policy.yml` when present), probes `/api/health` every 15s, treats ngrok OAuth redirects/401/403 as a healthy edge, restarts with backoff on crashes/failed probes, adopts an already-healthy externally started agent instead of spawning a duplicate, recovers immediately on system resume/unlock (no caffeinate/power blockers), notifies on outages, and exposes status/log tail/restart button (`companion:restartTunnel`).
- **Entry execution improvements**: new `policy.caps.entryPriceMode` (default `'nearAsk'` = post-only one tick below best ask, top of book, still maker; `'bid'` legacy) and `entryOrderTtlMinutes` (default 2 min; checked every 30s monitor tick and cycle) which cancels unfilled BUY entry/add limit orders (logged as `entry.cancelled`) and frees locked USDC. Replay simulator mirrors near-ask pricing and the TTL. Both settings exposed in Settings → Risk caps; added helper tests.
- **Live fee tier sync**: the app persists the fetched Coinbase fee tier in `kv['fees_current']`; replay CLI/daily review/experiments/strategies read `loadProdFees()` so when the account moves from Intro (0.25% maker / 0.50% taker) to Advanced 1 (0.20% / 0.40%) live break-even/TP math and replay benchmarks update automatically.
- Shared analysis/scoring extracted (`src/main/services/analyze.ts`, `src/shared/entry.ts`) so live and replay run the same logic; `docs/strategy-ideas.md` records the VVV post-mortem, per-coin volatility bucket strategy idea and the 30-minute LLM portfolio review idea.

### Changed
- **Per-product risk-off gate**: each product is now paused individually for new entries/adds while its own price trades below its 1h EMA50 (replaces the BTC-USDC-wide risk-off gate); it resumes automatically when it reclaims its EMA50 while other products remain tradeable. Replay/experiments follow the same semantics (`isCandidateRiskOff`, `riskOffProducts`).
- Entry/add sizing, risk validation and replay use the effective entry limit price (near-ask when configured).
- Settings/LLM patch sanitizer and replay config snapshots know the new entry-pricing/TTL settings; README updated for per-product risk-off and risk-bucket behavior.
- `daily-review` default product universe raised from 36 to 50; backfilled data expanded to 50 products × 60 days.

### Fixed
- **Tunnel duplicate-agent loop**: health probe treated an OAuth-login redirect from the ngrok edge as unhealthy, causing repeated `ERR_NGROK_334` restarts while an external agent was already serving the domain; auth-gated responses now count as online and an existing agent is adopted/watched, with takeover only if it stops responding. App-managed agents inherit the configured ngrok traffic policy (OAuth gate).
- **Stale unfilled entry orders**: post-only buy orders could stay open for hours locking USDC (e.g. NEAR 09:31, VVV add 14:53) and delaying later signals; they are now cancelled after the 2-minute TTL on the next monitor tick/cycle.
- **Fee-aware replay drift**: replay previously hardcoded Intro fees; it now reads the live fee tier persisted by the app.
- Replay/tests: risk cooldown checks use the simulation clock (`RiskContext.now`), keeping replay behavior deterministic.

## [0.9.21] — 2026-12-31

### Removed
- Removed the dormant `stop.widen` policy action (label, default matrix entry, policy evaluation case and settings UI row). Stored settings matrices drop the legacy key when merged. Unknown action kinds remain forbidden.

## [0.9.20] — 2026-12-31

### Changed
- **New-position sizing:** new entries are now capped at `(equity − risky equity bucket) ÷ max open positions` (with 12 max positions and a 10% risky bucket, 7.5% of equity per slot) instead of opening at the full `maxPositionPct` cap. `maxPositionPct` remains the hard ceiling and is still enforced by risk validation (and caps the resulting position on adds).
- **Winning-position widening:** a position that is in profit and whose mark rose across the last 3 cycles (5-minute cycle samples) can extend by one slot-sized chunk per cycle (no same-cycle ratchet/tp churn), keeping total exposure ≤ `maxPositionPct` of equity, available USDC and order-size/overdrive caps. High-vol sleeve adds also obey the bucket cap and risk-parity budget. New `position.add` intents flow through the existing policy/approval flow.
- **Multiple protective brackets:** adding to a winner attaches a bracket for the added lot; stop ratchets and take-profit moves now consolidate all protective brackets into one bracket sized for the full position (with rollback to all previous orders if replacement creation fails), and reconciliation aggregates stop/take-profit levels across brackets.

## [0.9.19] — 2026-12-31

### Changed
- **Daily-results list tone simplified:** the calendar squares keep the ±0.5pp-of-target rule (and today stays striped), while the daily list/numbers now use: **> 0 green**, **> target gold**, **<= 0 red**.

## [0.9.18] — 2026-12-31

### Changed
- **Daily results coloring (final rule):** today stays the dashed blue striped in-progress tile. Completed days: **gold** when PnL % > target + 0.5pp, **green** when within ±0.5pp of target (and ≥ −0.5% return), **red** when below target − 0.5pp or below −0.5% return. (With a 6% daily goal: green 5.5%–6.5%, gold > 6.5%, red < 5.5%.)

## [0.9.17] — 2026-12-31

### Fixed
- **In-progress daily tile:** today's open day keeps its dashed blue striped "in progress" tile style (and legend swatch) instead of taking the result tone; completed days use the gold ≥ target / green ≥ +0.5% of target / neutral ±0.5% / red < −0.5% coloring.

## [0.9.16] — 2026-12-31

### Changed
- **Daily results coloring:** day tiles and the day list now use a result-tone scale based on the day's target: **gold** at/above target, **green** at least +0.5% of target (but below target), **red** below −0.5% of target, and neutral slate inside the ±0.5% noise band. Today's in-progress tile keeps its ring. Legend updated.
- Includes the full 0.9.8–0.9.15 fixes: CDP-key reconnect, post-only entry race retries, cost-basis rebuild, CLI history leakage fix, self-healing protective brackets, 30s position maintenance, adaptive swing trail (1.5×, 1–2%), tight-step risk validation, and order-lookup race retry.

## [0.9.15] — 2026-12-31

### Changed
- **Swing trail retuned from the last-6h replay:** `swingTrailMult = 1.5`, `swingTrailMinPct = 1.0%` (was 0.5%), `swingTrailMaxPct = 2.0%` (was 3%). One-time migration `swing_trail_v2` applies these to existing installs; defaults updated for new ones. The 0.5% floor was whipsawing on normal 30s noise; 1% was the stable optimum in the replay.

## [0.9.14] — 2026-12-31

### Fixed
- **Tight ratchet step validation:** `RiskService` still enforced the old fixed 0.5% minimum stop step, so tight swing-trail ratchets (smaller incremental moves) were rejected as `stop move smaller than minimum step`. Risk validation now uses the same 25%-of-trail-width step as the strategy (via the intent's trailPct).
- **Order lookup race after create:** Coinbase can briefly 404 a just-created order; the bot treated the whole entry/exit as failed even though the order existed and filled. Order lookups now retry (4×350ms) and, if still pending, report success with "confirmation pending" instead of a false failure.

## [0.9.13] — 2026-12-31

### Added
- **30-second position maintenance:** when the monitor tick (_30s) reconciles, it now restores missing protection, ratchets trailing stops and trails take-profits immediately (positions only — entries/scans still run on the 5-min cycle). Previously stop ratchets only ran on the 5-min cycle.
- **Adaptive swing trail:** the monitor records one mark sample per held product per tick and computes the average absolute 30s move over the last ~10 min (normalized by sample spacing). The live trail is tightened to `swingTrailMult × avg30sSwing` clamped to `swingTrailMinPct..swingTrailMaxPct` (defaults 1.5×, 0.5%–3%, never inside 2× the spread), taking the tighter of the ATR trail and the swing trail. Example: average 0.5% giveback in 30s → 0.75% trail window.
- **Finer ratchet step under a tight trail:** the minimum stop step is capped at 25% of the trail width (instead of a fixed 0.5% step that left tight trails lagging). Default ratchet throttle lowered from 60s to 30s; stored high-water marks reset once so the new trail starts from current marks.

## [0.9.12] — 2026-12-31

### Fixed
- **Coinbase CLI request-history leakage (root cause of failed ratchets / exits with CDP keys):** with CDP API-key auth, the `coinbase` CLI automatically merges saved field values from the previous call of the same command (`orders create`/`orders preview`). A limit BUY's `post_only=true`, `attached_take_profit_price` and `attached_stop_loss_price` were silently injected into later bracket SELL ratchets (and market exits), making Coinbase reject them (`attached_take_profit_price/attached_stop_loss_price cannot be combined with type=bracket`). ALL CLI calls now run with `COINBASE_NO_HISTORY=1`, and the stored CLI history was cleared.
- **Self-healing protection:** if a position ends up with no protective SELL order (e.g. a failed bracket replacement after the old one was cancelled), the strategy now emits an auto `protect.position` bracket with the candidate's stop/take-profit (or a trail/3% fallback). New action kind is in the policy matrix (auto by default) and paper mode.
- **Bracket replacement rollback:** if creating a replacement bracket/stop fails after cancelling the old order, execution attempts to restore the previous protective order and reports whether it succeeded.
- **Activity:** auto-executed entries (high-vol sleeve) now have an explicit `AUTO (high-vol sleeve):` prefix in their logged summary.

## [0.9.11] — 2026-12-31

### Fixed
- **Cost basis for re-entered tokens:** average entry price used to average every historical BUY fill for a product and ignore SELLs. After a full exit and re-entry (e.g. STRK, ZEC), the positions page blended old closed lots into the new position, showing a much lower average entry and inflated unrealized P&L (e.g. STRK showed +13 USDC instead of about −3.9). Cost basis is now rebuilt from chronological fills using the average-cost method (buys add fees; sells reduce qty/cost proportionally), and only when the reconstructed quantity reconciles with the live holding. Existing stored averages are cleared once (`cost_basis_v2`) and recomputed on the next reconcile; holdings with no tracked buy history (pre-existing balances) show "—" instead of a fabricated average.

## [0.9.10] — 2026-12-31

### Fixed
- **Stale post-only previews on approval requests:** when the book moved between the candidate scan (limit = bid) and the preview call, the approval was created with a failed preview (`invalid limit price post only`). Approvals now re-quote, lower the entry limit to the live bid, re-validate risk, and re-preview in a bounded loop before the approval is presented.
- **Preview retries:** the pre-execution refresh retries with a fresh quote if the ask moves during the preview itself (up to 3 attempts), lowering to the bid for a cushion instead of sitting one tick below the ask.

## [0.9.9] — 2026-12-31

### Fixed
- **Post-only entry race:** a post-only BUY limit could cross the ask between the pre-execution quote/preview and `orders create` (the book moved while the CLI spawned), failing the approved order with `invalid limit price post only`. The bot now detects that rejection, re-quotes, lowers the limit below the ask (never raises it), re-validates risk and retries placement up to twice, for both manual approvals and auto-executed entries.

## [0.9.8] — 2026-12-31

### Fixed
- **Reconnect with CDP API key profiles:** `coinbase env live --status` prints plain `key: value` lines (`auth: cdp_key`, `key_id: …`) instead of JSON for CDP API key credentials, so the app treated a valid key connection as disconnected and stayed on the Connect Coinbase screen. Auth status parsing now recognizes CDP key profiles as active and shows the key id on the onboarding card.

## [0.9.7] — 2026-12-30

### Fixed
- **Stable macOS code signing:** releases now sign with the installed `Developer ID Application` identity instead of a fresh ad-hoc signature every build. macOS Keychain permissions for the companion/VAPID safeStorage item persist across updates, so the phone PWA no longer re-prompts for Keychain access after each release. (One final prompt is expected on the first Developer ID-signed launch because the Keychain item was created by the previous ad-hoc-signed version.) The release script falls back to ad-hoc signing only when no Developer ID identity exists.

## [0.9.6] — 2026-12-30

### Added
- **ATR-adaptive trailing stop:** trail distance is now `clamp(1.5 × ATR(1h), 2%, 5%)` below the high-water mark instead of a fixed 8%, with Settings controls for the ATR multiple, min/max, and fallback. The stop-limit gap stays at 1.5%.
- **Fee-aware break-even guard:** once the trail would move above entry, the stop must clear the fee-inclusive break-even price. High-risk sizing/bucket risk now uses the worst-case stop-limit price plus both fees.
- **Overdrive floor slippage cushion:** triggers at goal target + estimated exit fee + a configurable cushion (default 0.25% of open position value), giving reaction time and market-sell slippage room before the target is at risk. Configurable in Settings → Overdrive.

### Fixed
- **Protective floor now checks on every monitor tick** (default 30s) instead of waiting for the 5-minute cycle. On a fast drop the bot previously detected the breach several minutes late, after equity was already below the goal target.
- Reduced default minimum trailing-stop ratchet step from 1% to 0.5% (one-time update for existing installs still on the old default).
- Fee-aware stop-risk display on Positions cards.

## [0.9.5] — 2026-12-30

### Fixed
- Manual cooldown is no longer displayed as a loss cooldown: Desktop Dashboard, header badge and mobile PWA now show distinct **Manual cooldown** copy with snowflake/sky-blue styling, while automatic breaker/floor cooldowns keep the amber styling and “after loss/trigger” wording.
- Removed duplicated cooldown badge from the Dashboard header; sidebar Kill switch / Cooldown controls now share a clean stacked grid with non-wrapping labels.

## [0.9.4] — 2026-12-30

### Added
- **Manual Cooldown button** (sidebar): pauses new entries/adds until the next UTC midnight, keeps trailing stop/take-profit ratchets and exits active, auto-resets at UTC day rollover, and can be cancelled early with a confirmation window.

### Fixed
- **Overdrive floor / daily breaker separation:** `breakerDate` (once-per-day daily loss breaker) no longer suppresses overdrive floor breaches later in the day. The floor has its own armed/triggered state and independent trigger.
- **Protective exits:** exit quantities are floored to the product base increment, untradable/unknown/dust positions are skipped instead of generating rejected exits, and a forbidden exit now marks the protective sequence incomplete.
- **Floor now includes liquidation fees:** overdrive floor = day goal target + estimated taker fee to market-sell all open positions (rounded up to cents). The floor is armed once equity reaches it; a breach exits tradable positions to USDC and halts new entries for the rest of the UTC day so fees/extra trades can’t pull the day below its target.
- Manual `exit.toUsdc` approvals no longer mark the daily breaker as triggered; only protective exits do.

## [0.9.3] — 2026-12-30

### Added
- **Risk-weighted high-risk equity bucket:** the combined stop-loss risk of high-risk positions (`qty × (mark − stop)`) may never exceed the combined stop-loss risk of open normal R:R positions. New risky entries are sized down to fit the remaining risk budget, and are blocked when no normal positions are open or the remaining budget is too small. Enforced in both strategy sizing and risk validation.
- **Grouped Positions view:** holdings are split into **Normal positions** and **High-risk equity**, with per-group stop risk, weighted budget/remaining, per-card `Risk $`, and a `risky` badge on bucket positions.
- Risk-weight cards in **Settings → Risky equity bucket**: bucket size, deployed value, free bucket, and weighted stop-risk used / budget / remaining.
- Clear warning in Settings when auto-approval of risky bucket entries is OFF.

### Changed
- High-risk entries now also show the weighted stop-risk state in the LLM state summary.

## [0.9.2] — 2026-12-30

### Changed
- Historical equity snapshots are compacted to one point per hour plus the day-end close instead of deleting all past intraday points.
- The equity curve merges stored historical snapshots with tracked daily closes and today’s live snapshots.

## [0.9.1] — 2026-12-30

### Fixed
- Removed the legacy history backfill that rolled current balances backwards through fills while ignoring deposits/withdrawals/transfers, which fabricated pre-tracking equity history.
- Added a one-time cleanup that removes synthetic backfill day rows and closes and resets the first real tracked day’s baseline.
- **Backfill** is now **Sync fills**: it imports fills for fees/cost basis and never creates synthetic equity days.
- Equity curve and daily history are forward-only and based on real recorded data.

## [0.9.0] — 2026-12-30

### Added
- **Risky equity bucket** settings group with bucket size (% of equity), min R:R, min ATR(4h), min score, dollar bucket size, deployed/free budget and usage bar.
- **Auto-approve new orders from this bucket** toggle (`highVolAutoApprove`), allowing bucket-routed new entries to bypass manual approval while preserving `forbidden`, caps, cooldown, market risk-off and daily breaker rules.
- **macOS dock badge** showing pending approval count.
- **Native macOS notifications** for new approvals; clicking focuses the app and opens the Approvals inbox.
- Tests for bucket auto-approval guardrails and settings sanitization.

## [0.8.1] — 2026-12-30

### Fixed
- Serialized all Coinbase CLI calls to avoid rotating refresh-token races between monitor/cycle calls.
- Normalized replacement bracket orders returned as `BRACKET` to `TAKE_PROFIT_STOP_LOSS` so positions keep their stop/take-profit association.

## [0.8.0] — 2026-12-30

### Added
- **Market risk-off gate:** pauses new entries/adds while BTC-USDC 1h is below EMA50, with automatic resume.
- **High-volatility sleeve** with 10% equity default, lower R:R gate, min ATR(4h) and min score, plus sleeve tracking.

### Changed
- Removed the per-trade post-loss cooldown; only the daily breaker / overdrive floor start a cooldown.

## [0.7.2] — 2026-12-30

### Changed
- Approving an entry now refreshes the live quote/preview first and re-prices a stale post-only buy limit down to the live bid (never up), revalidating risk before execution.

## [0.7.1] — 2026-12-30

### Fixed
- Pinned Coinbase CLI product/order calls to `product_type=SPOT`.
- Clarified breaker/cooldown wording in the LLM state summary.

## [0.7.0] — 2026-12-30

### Added
- ATR-based take-profit target (`entry + k × ATR(4h)`) decoupled from the daily goal.
- Trailing take-profit ratchet (`tp.set`) independent from the trailing stop.

## [0.6.3] — 2026-12-30

### Fixed
- Cleared transient monitor-originated errors on the next successful monitor.

## [0.6.2] — 2026-12-30

### Fixed
- Dust positions below exchange minimums no longer count as open positions or block fresh entries in the same product.

## [0.6.1] — 2026-12-29

### Added
- Initial public source release: Electron + React desktop cockpit, paper/dry-run/live modes, deterministic policy matrix and risk caps, approvals inbox with advisory LLM classifier, monthly compound goal tracker, overdrive, trailing stop/take-profit, native Coinbase resting orders, SQLite history, phone companion PWA with push notifications and phone approvals, macOS release pipeline.
