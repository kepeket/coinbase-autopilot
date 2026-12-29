# Coinbase Trader Agent

## Autopilot desktop app (V1)

An Electron + React + TypeScript desktop app that runs a fairly autonomous spot/USDC trading bot
on top of the same `coinbase` CLI (OAuth/device login, credentials stay in the OS keychain).

**Run it**

```sh
npm install
npm run dev        # dev with HMR
# or
npm run build && npm start   # builds the mobile PWA (out/mobile) + main/preload/renderer
npm run build:mobile         # only rebuild the phone PWA
npm run typecheck  # main + desktop renderer + mobile PWA TS checks
npm test           # vitest: fee math, indicators, policy rails, DB, bot e2e, companion security
```

**What it does**

- **Daily goal** (default 6% or a USDC amount, UTC day, mark-to-market net of fees). When the goal
  is reached, *overdrive* keeps trading with a tighter trail, smaller new entries and an equity
  floor; the daily loss breaker exits all tradable positions to USDC and starts a configurable
  **cooldown** (default 60 min) — new entries/adds pause, then resume automatically the same day.
- **Post-loss cooldown** (`Cooldown after loss`, 0 = off): triggered by the daily breaker / equity
  floor, a losing exit, a paper stop-loss, or a live stop-loss fill detected from Coinbase fills
  (take-profit fills don't trigger it). Blocks only `entry.new`/`position.add` — exits, stop
  ratchets and take-profits stay active. Shown on Dashboard/header with countdown and logged in the
  decision trail (`cooldown.start`, `cooldown.active`, `cooldown.end`).
- **Phone companion (PWA over Tailscale Serve or an HTTPS tunnel)** — desktop **Phone** page. Off
  by default. When enabled, Electron main runs a small HTTP companion bound to **127.0.0.1** (port
  `4780`; dev `4781` or `AUTOPILOT_COMPANION_PORT`). Pick one transport:
  - **Tailscale Serve (private):** `tailscale serve --bg http://127.0.0.1:4780` after enabling
    MagicDNS + HTTPS certificates, then open `https://<mac>.<tailnet>.ts.net` on Android Chrome
    with Tailscale connected.
  - **Custom HTTPS tunnel (ngrok / Cloudflare Tunnel):** for corporate VPN conflicts on the Mac.
    Save the reserved HTTPS origin (e.g. `https://your-name.ngrok-free.app`) under Phone → Custom
    tunnel, then run the outbound agent: `ngrok http 4780 --url https://your-name.ngrok-free.app`
    (authenticate once with `ngrok config add-authtoken <token>`; use a reserved domain — random
    quick-tunnel URLs change origin and break PWA sessions/push). A custom URL takes precedence over
    Tailscale, becomes the pairing host and is the only extra Host/Origin the companion accepts; no
    VPN interface or router port is needed. It is publicly reachable, so use Serve when possible and
    disable Phone access when done; app pairing/session/CSRF still gate every API call.
  Pair with the one-time QR/code (5 min, single-use), then install to the home screen.
  - Screens: **Overview** (mode, equity, day P&L/goal, cooldown, monthly goal pace, compact
    positions with portfolio share, bot status/errors), **Approvals** (pending + recent, two-step
    confirm/deny; server re-validates policy/expiry/scope and the bot single-flights each approval),
    **Alerts** (curated approval, protective/cooldown, execution and error events).
  - **Web Push** via service worker + VAPID (private key encrypted with macOS Keychain via
    `safeStorage`): new approvals, protective actions/cooldowns, bot/order errors, daily goal.
    Notifications are generic (no amounts) and never execute trades themselves. Test from the
    desktop Phone page once the phone enables notifications.
  - **Security**: loopback bind, exact Tailscale host allowlist, per-device `HttpOnly; SameSite=Strict`
    session cookie (hash in DB, 30 days, revocable), CSRF header on mutations, strict Origin/CSP,
    single-use pairing codes with attempt lockout, no CORS. The phone never gets Coinbase keys,
    settings, chat, raw decisions, cycle controls, or position closing.
  - Live updates over SSE (`/api/events`) while open + 15s polling fallback; offline/unreachable
    states never lose pairing. The companion keeps working while the desktop app is running (Mac
    must be awake); if the app quits, approvals can’t execute and Coinbase’s resting stops stay live.
- **Monthly compound goal tracker** (Dashboard): compounds the daily goal to month end (calendar
  months, UTC, aligned to the 1st) and tracks whether over-performance on prior days is
  compensating missed days. Shows day of month, live equity vs compounded pace, surplus/deficit,
  over-performance buffer vs missed-goal drag, and the daily rate needed from here to stay on
  target. Over-achieved days use a golden accent. Decision trail and approvals are scoped to
  paper vs production so paper activity never appears in live/dry-run mode. Positions are a
  compact grid with portfolio share per card.
- **Control cycle every 5 min** (configurable) + ~30s monitor loop; resting stops/TPs are native
  server-side orders so protection survives app restarts or a dead follower process.
- **Candidate screen**: USDC spot pairs, liquidity/spread filter, EMA20/50/200, RSI14, ATR14 across
  1h/4h/1d, structure highs/lows, fee-aware entry/stop/target/R:R. Candles come from Coinbase public
  REST (up to 300 bars, enough for EMA200); the CLI is used for account/orders.
- **Execution**: maker (`post_only`) limit entries with attached take-profit + stop-loss, trailing
  stop ratchet (cancel → verify → replace, never widens). Three modes (Settings):
  - **Paper** (default): live market data, simulated fills on a simulated account.
  - **Dry-run (production)**: reads your real Coinbase portfolio/orders/balances + live market data,
    runs the full scan/strategy/risk/approval pipeline, but **executes no action** (no orders, no
    cancels). Auto intents are logged as `DRY-RUN would execute`; approvals can be approved to log
    the decision (no order placed).
  - **Live**: real orders through the Coinbase CLI when policy allows, otherwise approval.
  - **Resync paper with production** (Settings → Trading mode → button): mirrors your real USDC
    (available + hold) and crypto positions (adopting live stop/TP levels) into the paper account
    and resets today's paper baseline.
- **Autonomy policy matrix** (editable in Settings): per-action `auto` / `approval` / `forbidden`,
  plus risk caps (positions, % equity, daily loss, throttle, min score/R:R, auto-entry cap).
- **Foresight tab**: compound earning projections from the target settings — pessimistic (×0.5),
  realistic (×1), optimistic (×1.25) daily rates — for 30D / 90D / 1Y, with a log/linear chart and
  all-horizon table. Two modes: **Real projections** (read-only, derived from saved goal settings +
  current equity) and **Playground** (live sliders for starting capital, daily target, pessimistic
  and optimistic factors).
- **History backfill**: on first launch (once) — and manually via Dashboard → Daily results →
  **Backfill** — the app reconstructs the last 14 days of day stats + equity curve from paginated
  Coinbase fills and daily closes (rolls current positions/cash backwards through fills; assumes no
  deposits/withdrawals/transfers in the window).
- **Approvals inbox**: risky moves wait for a click with a live preview and an LLM classifier
  verdict (advisory; can only raise scrutiny, never lower deterministic policy).
- **Chat**: steer settings in natural language via `opencode-go`; proposed patches are validated,
  shown as a card and only applied on Apply (`mode`/`killSwitch` are never LLM-editable).
- **UI**: Auth/onboarding (device OAuth via Terminal or CDP key import), Dashboard (equity, goal
  progress, calendar of hit/over/missed days, LLM token/cost usage), Positions (stops/TP/trailing,
  close), Candidates (ranked table + lightweight-charts candlestick/EMA/RSI chart), Approvals,
  Activity log, Chat, Settings.

**Packaging, dev isolation & upgrades**

- Production app: `/Applications/Coinbase Trader.app` (LIVE). Its database lives outside the bundle
  at `~/Library/Application Support/coinbase-trader-autopilot/trader.db`, so upgrading the app never
  loses data. `npm run release` (see `scripts/release.mjs`) typechecks, tests, builds, packages,
  ad-hoc signs, creates a DMG, backs up the DB (`backups/`), quits the running app, installs with
  `ditto`, verifies the signature, writes `update.json`, relaunches and verifies the DB.
  Flags: `--skip-tests`, `--no-install`, `--no-restart`.
- Unpackaged dev runs (`npm run dev`, `npm start`, `electron .`) use a separate
  `coinbase-trader-autopilot-dev` data dir and **cannot switch to live mode**, so they never
  conflict with production's DB, single-instance lock or real orders. `AUTOPILOT_USER_DATA=<dir>`
  overrides the data dir (useful for smoke tests against a temp copy of the DB).
- If a newer bundle is installed while an older instance is still running, the app detects it
  (installed `Info.plist` version / `update.json`) and shows a golden
  **"New version vX is installed — click to reload"** banner that relaunches into the new bundle.
- App icon: `npm run icon` regenerates `build/icon.icns`/`build/icon.png` from `build/icon.svg`.
- The full release/upgrade workflow is implemented in `scripts/release.mjs`; database backups are
  kept under the app's data directory (`backups/`, last 20 kept).

**Architecture** (`src/`)

- `shared/` — money/increment rounding, fee math (`grossNeededForNet`, target price, sizing),
  indicators, policy evaluation, types, defaults, foresight projections, 30-day compound goal
  tracker (`goal.ts`), version compare (`version.ts`).
- `main/` — `coinbase/adapter.ts` (CLI wrapper + REST candles), `db.ts` (`node:sqlite`),
  `services/` (market data, analysis, strategy, risk, execution, paper broker, approvals, LLM),
  `bot.ts` orchestrator (reconcile, cycle, day stats, approvals, chat), `ipc.ts`, `index.ts`.
- `preload/` — typed `contextBridge` API. `renderer/` — React UI (Tailwind v4, lightweight-charts).

**Safety notes**: default mode is **Paper**. Live mode requires switching in Settings (with a
confirmation). The LLM never has order tools; all orders go through the deterministic risk engine.
Device OAuth via the CLI covers the default portfolio only (use a CDP key for a scoped portfolio).

## License

This repository is **source-available**, not open source. It is licensed under the
[**PolyForm Noncommercial License 1.0.0**](./LICENSE): you may use, study, modify and share the code
for noncommercial purposes only.

**Commercial use — including providing a paid product or service, incorporating the code into a
commercial offering, or otherwise exploiting it commercially — requires prior written permission
from the copyright holder.** See [COMMERCIAL-LICENSING.md](./COMMERCIAL-LICENSING.md) for how to
request a commercial license.

Copyright (c) 2026 Kevin Prettre.

---

## Original OpenCode agent setup

Local OpenCode agent for Coinbase, built from the
[Coinbase for Agents guide](https://docs.cdp.coinbase.com/coinbase-for-agents/skill.md)
(retrieved 2026-12-28).

## What is set up

- **Coinbase CLI** `0.0.15` installed globally (`@coinbase/coinbase-cli`, Node >= 22).
- **OpenCode project config** (`opencode.json`):
  - Local MCP server `coinbase` running `coinbase mcp` over stdio.
  - `default_agent` set to `coinbase-trader` for new sessions in this project.
- **Agent** `.opencode/agents/coinbase-trader.md`:
  - Read-only Coinbase MCP tools and CLI reads are allow-listed.
  - Writes (orders, transfers, conversions, staking commits, x402 payments,
    portfolio changes, env/auth changes) prompt for approval.
  - System prompt enforces the guide's safety rules: preview first, explicit
    approval for every money-moving action, unique client order IDs, no retries
    on uncertain writes, x402 budgets and idempotency, equity/futures session
    rules, and no secrets in chat.
- **Skills** in `.opencode/skills/`:
  - `coinbase-for-agents` — saved copy of the guide with source URL/date.
  - Bundled Coinbase CLI skills: `coinbase`, `coinbase-market-data`,
    `coinbase-portfolios`, `coinbase-trading`, `coinbase-equities`,
    `coinbase-futures`, `coinbase-prediction-markets`, `coinbase-convert`,
    `coinbase-x402`, `coinbase-watch`, `coinbase-earn`.

## Authentication (still required — do this yourself)

No Coinbase credentials are configured yet. Device OAuth and secret entry must
be done by you in an interactive terminal; never paste passwords, one-time
codes, device codes, or API secrets into chat.

### Option 1 — Device OAuth (default portfolio)

Uses your **default portfolio** and cannot be limited to a separate spot
portfolio. Requires an unlocked OS keychain and an interactive terminal:

```sh
coinbase env live --login
```

Follow the printed URL and short-lived code in your browser, sign in, and
approve the requested permissions.

### Option 2 — CDP API key (dedicated/scoped portfolio)

Recommended if you want to isolate the agent to a dedicated portfolio or use
headless/authenticated streaming.

1. Create a portfolio (optional): Portfolio > Spot at
   <https://www.coinbase.com/advanced-portfolio/spot> > **All portfolios** >
   **New portfolio**.
2. Create an API key at <https://portal.cdp.coinbase.com/api-keys/secret>:
   - Under **Coinbase App & Advanced Trade > Accounts**, select only the
     portfolio(s) the agent may use.
   - Enable **Trade** and **Transfer** (View is the default).
   - Use ECDSA; allowlist IPs or allow any IP.
3. Register the downloaded key file locally:

```sh
coinbase env live --key-file /path/to/cdp_api_key.json
```

## Verify the connection

After you authenticate, run:

```sh
coinbase env live --status   # auth: oauth / api-key, state: active, granted_scope
coinbase balance
coinbase portfolios list
```

Or in OpenCode, ask the `coinbase-trader` agent to verify the connection; it
will call the read-only portfolio list and report success without dumping
account details. Do not trade, transfer, or pay for x402 data until you have
explicitly requested and approved the specific action.

## Useful commands

```sh
# Market data (read-only)
coinbase products get BTC-USD --jq '.price'
coinbase products list symbol==USD

# Preview an order (does not place it)
coinbase orders preview product_id=BTC-USD side=BUY type=market quote_size=100

# View agent spend limits and pause status
coinbase agent-controls

# Reinstall/update bundled skills after CLI upgrades
npm i -g @coinbase/coinbase-cli
coinbase skills add --dir .opencode/skills

# Disconnect Device OAuth session
coinbase env live --logout
```

To revoke access at Coinbase: Account > Security > Connections
(<https://accounts.coinbase.com/security/connections>).

## Using the agent

OpenCode picks up config/skills/agents live. Start a new session in this
project (or select the `coinbase-trader` agent) and ask, for example:

- "Verify my Coinbase connection."
- "Show my portfolios and balances."
- "What's the current price of ETH-USD?"
- "Preview a $100 market buy of BTC-USD and explain the fees."
- "Find x402 research resources about smart money flows."

The agent loads the relevant skill before non-trivial work.
