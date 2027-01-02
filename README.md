<p align="center">
  <img src="build/icon.png" alt="Autopilot icon" width="112" />
</p>

<h1 align="center">Autopilot</h1>

<p align="center"><strong>A risk-first autonomous spot trading desk for Coinbase Advanced Trade — on your Mac and in your pocket.</strong></p>

<p align="center">
  <a href="./LICENSE"><img alt="License: PolyForm Noncommercial 1.0.0" src="https://img.shields.io/badge/license-PolyForm%20Noncommercial%201.0.0-f59e0b?style=flat-square" /></a>
  <img alt="Platform: macOS" src="https://img.shields.io/badge/platform-macOS-111827?style=flat-square&logo=apple&logoColor=white" />
  <img alt="Stack: Electron, React, TypeScript" src="https://img.shields.io/badge/stack-Electron%20%7C%20React%20%7C%20TypeScript-0ea5e9?style=flat-square" />
  <img alt="Status: experimental" src="https://img.shields.io/badge/status-experimental-f97316?style=flat-square" />
</p>

> [!WARNING]
> **Experimental software. Use at your own risk.** This is not financial advice, and crypto trading can lead to loss of capital. Start in **Paper** mode, then **Dry-run**, before considering live trading. Scope: **spot / USDC** on Coinbase Advanced Trade — no leverage, futures, staking or transfers.

Autopilot watches the market, turns fee-aware signals into trade proposals, and routes every action through a policy you control. Some actions can be automatic, risky ones wait for your approval, and protective actions always stay active. A companion PWA gives you the important signals — and lets you approve or deny trades — from your phone.

---

## Why Autopilot

- **Risk first, automation second.** A deterministic policy matrix, position/size caps, a risky equity bucket, a daily loss breaker, cooldowns and an overdrive mode sit between every signal and every order.
- **Fee-aware by design.** Break-even, targets and R:R account for maker/taker fees from the start — not as an afterthought.
- **Human override where it matters.** Entering or adding to a position can require approval with a live preview and an advisory LLM risk note; exits and protective ratchets stay available.
- **Your keys stay yours.** Authentication uses the official `coinbase` CLI (device OAuth or a scoped CDP key in your OS keychain). No exchange credentials are stored in the app database or this repository.
- **Desktop depth, phone reach.** A full Electron cockpit for research and configuration, plus a focused mobile PWA for approvals, alerts and status.

---

## A look inside

> **Demo data only.** Every screenshot below is generated from synthetic data in Dry-run mode — no real balances, positions or account information are shown.

<p align="center">
  <img src="docs/screenshots/desktop-dashboard.png" alt="Autopilot desktop dashboard with synthetic demo data" width="100%" />
</p>

<p align="center">
  <sub><strong>Overview</strong> — live equity, daily goal, monthly compound pace, equity curve and daily results in one view.</sub>
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/desktop-approvals.png" alt="Autopilot approvals inbox" width="100%" /><br />
      <sub><strong>Approvals inbox</strong> — order preview, fee-aware sizing and an advisory classifier verdict before anything executes.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/desktop-positions.png" alt="Autopilot positions and resting orders" width="100%" /><br />
      <sub><strong>Positions &amp; resting orders</strong> — portfolio share, trailing highs, stops and targets, plus what is resting on Coinbase.</sub>
    </td>
  </tr>
</table>

<table>
  <tr>
    <td align="center" width="33%" valign="top">
      <img src="docs/screenshots/mobile-overview.png" alt="Autopilot phone overview" width="230" /><br />
      <sub><strong>Phone · Overview</strong><br />goal pace, cooldown and positions</sub>
    </td>
    <td align="center" width="33%" valign="top">
      <img src="docs/screenshots/mobile-approvals.png" alt="Autopilot phone approvals" width="230" /><br />
      <sub><strong>Phone · Approvals</strong><br />review and decide from your pocket</sub>
    </td>
    <td align="center" width="33%" valign="top">
      <img src="docs/screenshots/mobile-alerts.png" alt="Autopilot phone alerts" width="230" /><br />
      <sub><strong>Phone · Alerts</strong><br />approvals, cooldowns and protective events</sub>
    </td>
  </tr>
</table>

---

## Feature tour

### Trading engine

- Scans liquid **USDC spot pairs** using EMA 20/50/200, RSI, ATR and swing structure across 1h / 4h / 1d timeframes.
- Ranks candidates with a transparent score and proposes fee-aware entry, stop, target and size.
- Maker-first (`post_only`) limit entries with attached **take-profit and stop-loss**; the entry target is volatility-based (`entry + k × ATR(4h)`) gated at a constant R:R (not tied to the daily goal), and both the trailing take-profit and trailing stop only ratchet in the favourable direction.
- Stops and take-profits are native exchange orders, so protection survives app restarts or a disconnected laptop.
- Configurable scan cycle (5 min default) plus a lightweight monitor loop for marks, fills and paper exits.

### Risk, goals & cooldowns

- **Policy matrix** per action: `auto`, `approval` or `forbidden`.
- **Risk caps** on positions, % equity per position, order size, daily loss, minimum score and R:R. New entries are sized to `(equity − risky bucket) ÷ max positions`; a winning position with a rising multi-cycle trend can add one slot-sized chunk per cycle up to the max % of equity cap.
- **Risky equity bucket:** a separate settings group with a capped slice of equity (% of equity) allowed to take high-score, high-ATR, lower-R:R setups; shows bucket size in USDC, deployed exposure and free budget. An optional **auto-approve new orders from this bucket** toggle lets new entries routed through the bucket execute under the entry policy’s `approval` mode without waiting (never bypasses `forbidden`, the bucket cap, position/order caps, cooldown, per-product 1h EMA50 risk-off or the daily breaker).
- **Risk-weighted bucket:** combined high-risk stop-loss risk (mark − stop) may never exceed the combined stop-loss risk of open normal R:R positions, and new risky entries are sized to fit the remaining budget. Normal positions therefore weight the high-risk cap; with none open, risky entries are blocked.
- **Grouped positions view:** Positions splits holdings into **Normal positions** and **High-risk equity**, showing each group’s stop-loss risk, the weighted risk budget/remaining, and per-card risk.
- **Daily goal** (default 6% of equity or a fixed USDC amount) measured mark-to-market, net of fees, on a UTC day.
- **Overdrive** after the goal: tighter trail, smaller new entries and an optional equity floor. The floor is the day’s goal target **plus the estimated taker fee to liquidate all open positions**; a breach exits tradable positions to USDC and halts new entries for the rest of the UTC day.
- **Daily loss breaker:** exits tradable positions to USDC and starts a cooldown instead of writing off the whole day.
- **Per-candidate market risk-off gate:** each product is paused individually for new entries/adds while its own price trades below its 1h EMA50; that product resumes automatically when it reclaims its EMA50 while other products remain tradeable. Ordinary stop-loss fills no longer trigger a trade-level cooldown — the breaker/floor cooldown remains.
- **Manual Cooldown button:** pauses new entries/adds until the next UTC midnight, keeps trailing stops/take-profits and exits active, auto-resets at UTC rollover, and can be cancelled early (with confirmation).
- **Monthly compound tracker:** calendar-month pace, surplus/deficit versus plan, and how prior over-performance offsets missed days.

### Approvals, assistant & audit

- **Approvals inbox** with expiry, order preview, account scope and an advisory LLM classifier.
- **macOS attention:** the dock badge shows the number of pending approvals and a native notification fires when a new approval arrives; clicking it focuses the app and opens the Approvals inbox.
- Approving re-validates policy limits, cooldown, market regime, mode and expiry, refreshes the quote/preview (re-pricing a stale post-only limit to the live bid) on the backend before executing — and each approval is single-flight locked, even across desktop and phone.
- Optional **natural-language chat** (via `opencode`) proposes settings changes as inspectable patches; `mode` and `killSwitch` are never LLM-editable.
- Local **SQLite** stores settings, snapshots, orders, fills, decisions and audit history. Paper and production trails are isolated by account scope.
- **Forward-only equity history:** day stats and the equity curve are recorded from real live snapshots while Autopilot runs (plus fills sync for fees/cost basis). Because the Coinbase CLI does not expose deposits, withdrawals or transfers, earlier days are never fabricated by rolling current balances backwards.

### Phone companion

- Dedicated mobile PWA with **Overview**, **Approvals**, **Alerts**, **Lessons**, **Lab** (strategy candidates) and **Chat**.
- **Web Push** for new approvals, protective/cooldown events, bot errors and the daily goal; notifications never contain trade amounts and never execute trades themselves.
- Live updates while open (SSE + polling fallback), offline handling, and a **two-step confirmation sheet** for approve/deny.
- Exposed only through **Tailscale Serve** (private) or your own **HTTPS tunnel** (ngrok / Cloudflare Tunnel) when a corporate VPN conflicts. The companion server itself binds to `127.0.0.1`.
- One-time pairing code/QR, revocable device sessions, CSRF protection and strict Host/Origin checks. The phone never receives keys, settings dumps, raw decisions or position-closing controls; learnings, strategy candidates and chat are exposed explicitly, and strategy activation stays on the desktop.
- For a public tunnel, put **ngrok OAuth / Cloudflare Access** in front so only your identity can even load the page.

### Three modes, one workflow

| Mode | Data | Executes? | Best for |
|---|---|---|---|
| **Paper** | Live market data, simulated account | Simulated fills only | Testing the full pipeline safely |
| **Dry-run** | Real Coinbase balances, positions and orders | **Never** — logs what it would do | Validating your live setup |
| **Live** | Real Coinbase account | Real orders via the CLI when policy allows | Experienced use with small size |

Live mode requires an explicit confirmation in Settings. Development builds use a separate database and **cannot** switch to live mode, so they never interfere with production.

---

## Quick start

**Requirements**

- macOS (packaged releases target Apple Silicon; development uses macOS)
- Node.js **22.12+** (24 LTS recommended) and npm
- [Coinbase CLI](https://www.npmjs.com/package/@coinbase/coinbase-cli) for authentication and orders
- Optional: [OpenCode CLI](https://opencode.ai) for LLM classification and chat

```sh
git clone https://github.com/kepeket/coinbase-autopilot.git
cd coinbase-autopilot
npm install
```

Authenticate the Coinbase CLI yourself in a terminal. Never paste credentials, one-time codes or API secrets into chat or commit them:

```sh
npm install -g @coinbase/coinbase-cli
coinbase env live --login       # device OAuth (default portfolio)
coinbase env live --status      # verify: state should be active
```

For a scoped portfolio or headless setup, use a CDP API key instead — see [OpenCode agent setup](./docs/opencode-agent-setup.md#authentication-do-this-yourself).

Then start the app:

```sh
npm run dev                     # Electron + HMR
# or
npm run build && npm start      # production-like preview
```

The app starts in **Paper** mode. Reconcile your account, explore Candidates and Approvals, then switch modes in **Settings** when you are ready.

> [!NOTE]
> `npm run dev` does not rebuild the phone PWA. Run `npm run build:mobile` once (or `npm run build`) if you want to use the Phone tab from a dev run.

---

## Phone companion

Phone access is **off by default**. Open **Phone** in Autopilot to enable it:

1. Turn **Phone access** on — the companion server starts on `127.0.0.1:4780`.
2. Pick a transport:
   - **Tailscale Serve** (most private): `tailscale serve --bg http://127.0.0.1:4780`, then open `https://<mac>.<tailnet>.ts.net` on Android Chrome with Tailscale connected.
   - **Custom HTTPS tunnel** (for corporate-VPN conflicts): save a reserved `https://…` origin under **Custom tunnel** and run, for example, `ngrok http 4780 --url https://your-name.ngrok-free.app`. Add [ngrok OAuth](https://ngrok.com/docs/gateway/traffic-policy/actions/oauth) or Cloudflare Access in front of any public tunnel.
3. Generate a **pairing code**, scan the QR on your phone, and confirm pairing.
4. Install the PWA to your home screen, enable **Lock-screen notifications** in Overview, and use **Send test notification** on the desktop.

The Mac must be awake and Autopilot running while you use the phone; if the app stops, approvals cannot execute, though exchange-side stops and take-profits remain live.

Full setup, the ngrok OAuth policy, security model and API surface: **[docs/phone-companion.md](./docs/phone-companion.md)**.

---

## How it fits together

```text
 Coinbase CLI + public REST candles
                │
                ▼
        Market data ──► Analysis ──► Strategy ──► Risk & policy
                                                      │
                           ┌──────────────────────────┴───────────────────────┐
                           ▼ auto                                             ▼ approval
                   Execution (paper / live)                          Approvals inbox / phone
                           │                                                  │
                           └──────────────────────┬───────────────────────────┘
                                                  ▼
                     SQLite (orders, fills, decisions, stats) + Electron UI + PWA
```

```text
src/
  main/        Electron main process: bot, strategy/risk/execution services,
               Coinbase CLI adapter, SQLite, companion server + push
  preload/     Typed contextBridge API
  renderer/    Desktop UI — React, Tailwind v4, lightweight-charts
  mobile/      Phone PWA — separate Vite build → out/mobile
  shared/      Fee math, indicators, policy, goal tracker, types, fees
tests/         Vitest suites (fee math, bot e2e, companion security)
scripts/       Release pipeline and icon generation
```

The shared modules in `src/shared/` contain no Electron or browser dependencies, so the exact same fee, policy, indicator and goal math runs on the desktop, in tests and on the phone.

---

## Development

| Command | What it does |
|---|---|
| `npm run dev` | Run Electron with HMR |
| `npm run build:mobile` | Build the phone PWA into `out/mobile` |
| `npm run build` | Build mobile PWA + main/preload/renderer |
| `npm start` | Preview the production build |
| `npm run typecheck` | TypeScript checks for main, desktop renderer and mobile PWA |
| `npm test` | Vitest: fee math, indicators, policy, goal tracker, DB, bot e2e, companion security |
| `npm run release` | macOS pipeline: checks → build → package/sign → DMG → DB backup → install → relaunch |
| `npm run icon` | Regenerate `build/icon.*` from `build/icon.svg` |

**Release flow:** `scripts/release.mjs` builds the macOS app and DMG, signs it with a stable `Developer ID Application` identity when one is present in the login Keychain (falling back to ad-hoc on machines without one), backs up the production database outside the bundle (`backups/`), replaces the installed app, writes `update.json` and relaunches. A running older instance shows a "New version is installed — click to reload" banner. Stable signing keeps macOS Keychain permissions across updates, so the companion PWA does not re-prompt for the safeStorage/VAPID key after every release.

**Dev isolation:** unpackaged runs use a separate data directory and block live trading. `AUTOPILOT_USER_DATA=<dir>` can point smoke tests at a temporary copy of the database; never run dev builds against the production data directory.

---

## Safety & security

- **Non-custodial:** Coinbase auth lives in the OS keychain via the official CLI. Nothing in this repository contains exchange credentials or account data.
- **Paper by default:** live trading is opt-in, requires confirmation, and is disabled in unpackaged builds.
- **Deterministic execution:** the LLM has no order tools and its classifier is advisory only. Orders must pass the policy matrix and risk caps.
- **Defense in depth on the phone:** loopback-only companion, one-time pairing, revocable session cookies, CSRF, strict Host/Origin allowlists and approval re-validation. A custom tunnel is public-facing — protect it with an identity layer (ngrok OAuth / Cloudflare Access) and turn Phone access off when not needed.
- **Keep secrets out of git:** `.env*`, databases, keys and certificates are ignored; keep it that way.

---

## License

**Source-available — not open source.**

This project is licensed under the **[PolyForm Noncommercial License 1.0.0](./LICENSE)**. You may use, study, modify and share the code for **noncommercial purposes only**.

**Any commercial use — including offering a paid product or service, incorporating the code into a commercial offering, or otherwise exploiting it commercially — requires prior written permission from the copyright holder.** See [COMMERCIAL-LICENSING.md](./COMMERCIAL-LICENSING.md) for how to request a commercial license.

Copyright © 2026 Kevin Prettre.

---

## Further reading

- [Changelog](./CHANGELOG.md) · [GitHub Releases](https://github.com/kepeket/coinbase-autopilot/releases)
- [Phone companion setup, OAuth policy & security model](./docs/phone-companion.md)
- [OpenCode agent setup, Coinbase CLI authentication & useful commands](./docs/opencode-agent-setup.md)
- [Commercial licensing](./COMMERCIAL-LICENSING.md)
- [PolyForm Noncommercial License 1.0.0](./LICENSE)
