---
name: coinbase-equities
description: Places and manages equity (stock) orders on Coinbase Advanced Trade — market/limit orders, trading sessions (pre-market, regular, after-hours, overnight, multi-session), and halted-symbol handling. Use when the user wants to buy or sell a stock/ETF, or asks about equity trading sessions, market hours, or halts. Uses the same `coinbase orders`/`coinbase products` commands as crypto (see `coinbase-trading`), plus equity-only fields covered here. These are real orders.
requires: coinbase env configured with Trade permission (see `coinbase` skill)
---

# coinbase-equities

Equity (stock) orders use the same `coinbase orders create` command as crypto (see `coinbase-trading` for the shared market/limit/stop_limit mechanics, sizing, and order-management commands). This skill covers what's different for equities: **product IDs use the TICKER-QUOTE form** (e.g. `AAPL-USD` or `AAPL-USDC`, same shape as crypto pairs) — many tickers have separate USD and USDC listings, so a bare ticker like `AAPL` is rejected; you must pick the exact listing. Orders are also subject to **trading sessions** and **halts** — concepts that don't exist for 24/7 crypto.

**`orders preview` is not available for equities** — it's rejected upstream regardless of product or session. Go straight to `orders create` for equities (still preview first for crypto/futures).

## Trading sessions

`equity_trading_session` is required on every equity order:

- `NORMAL` — standard market hours. Only session that accepts market orders. Rejected (`untradable product`) if the market is currently closed.
- `PRE_MARKET` — pre-market hours. Whole-share limit orders only.
- `AFTER_HOURS` — after-hours session. Whole-share limit orders only.
- `OVERNIGHT` — overnight session. Whole-share limit orders only.
- `MULTI_SESSION` — spans pre-market + regular + after-hours in one order. Whole-share limit orders only.

"Whole-share limit orders only" means: `type=limit`, no `quote_size`, no fractional `base_size` — no market orders.

```sh
# Regular-hours market buy of $500 of AAPL
coinbase orders create product_id=AAPL-USD side=BUY type=market quote_size=500 \
  equity_trading_session=NORMAL

# Pre-market limit buy — must be a whole-share limit order
coinbase orders create product_id=AAPL-USD side=BUY type=limit base_size=2 limit_price=195.00 \
  equity_trading_session=PRE_MARKET

# Multi-session (pre-market + regular + after-hours) — must be a whole-share limit order
coinbase orders create product_id=AAPL-USD side=BUY type=limit base_size=2 limit_price=195.00 \
  equity_trading_session=MULTI_SESSION
```

`equity_order_date` (format `YYYY-MM-DD`) is optional and only needed if the user is scheduling an order for a specific trading day rather than today.

## Halts and closed markets

An order against a halted symbol or submitted when the requested session isn't open is rejected — market orders are also prohibited outside the core session for a symbol. If `coinbase orders create` fails, **report the rejection reason to the user rather than silently retrying** (e.g. with a different session or order type) — a different session may not be what they intended.

If the user wants to know whether a symbol is currently tradable, check `coinbase products get <TICKER-QUOTE>` before placing a market order during a session that might not be open.

## Everything else

Sizing (`quote_size`/`base_size`), preview, edit, cancel, fills, and portfolio scope work exactly as for crypto — see `coinbase-trading`. Equity positions and cash balance appear in `coinbase portfolios get` alongside crypto positions (`equity_positions`, `total_equities_balance`).
