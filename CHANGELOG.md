# Changelog

All notable changes to **Autopilot — Coinbase Trader** are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses semantic versioning.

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
