---
name: coinbase-futures
description: Discovers, places, and manages US perpetual-style (`*-20DEC30-CDE`) and dated futures on Coinbase Derivatives (`product_type=FUTURE`) and international perpetuals (`product_type=GLOBAL_PERP`) — liquidation risk. Use when the user wants to trade perpetuals or futures, discover perpetual contracts or international option contracts (`product_type=GLOBAL_OPTIONS`, discovery only), or check liquidation risk. Uses the same `coinbase orders`/`coinbase portfolios` commands as spot (see `coinbase-trading`). These are real orders — losses can occur.
requires: coinbase env configured with Trade permission (see `coinbase` skill)
---

# coinbase-futures

Futures and perpetuals orders use the same `coinbase orders create` / `orders preview` commands as spot (see `coinbase-trading` for shared market/limit/stop_limit mechanics and order-management commands). This skill covers product discovery and what differs from spot.

## Choosing the right perpetual or futures product

Perpetuals use different `product_type` values depending on account region:

- **US accounts (Coinbase Derivatives / CFM)** — go straight to `product_type=FUTURE` (do not use `GLOBAL_PERP` for US accounts). Coinbase Derivatives lists `-CDE` contracts for both **perpetual-style futures** (`*-20DEC30-CDE`, e.g. `BIP-20DEC30-CDE` for Bitcoin — note the ticker root is `BIP`, not `BTC`) and **dated futures** (`<BASE>-<DDMMMYY>-CDE`, e.g. `BIT-28AUG26-CDE`).
- **Non-US accounts (international perpetuals & dated futures)** — use `product_type=GLOBAL_PERP` for international perpetuals (e.g. `BTC-PERPETUAL`, `BTC_USDC-PERPETUAL`) and `product_type=GLOBAL_FUTURE` for international dated futures.

```sh
# US perpetual-style (*-20DEC30-CDE) and dated (*-CDE) futures on Coinbase Derivatives
coinbase products list product_type=FUTURE

# International perpetuals (non-US accounts)
coinbase products list product_type=GLOBAL_PERP
```

Always discover live contract codes from `products list product_type=FUTURE` (filter by the `-CDE` suffix) rather than hardcoding date-coded tickers, and pass discovery's `product_id` unchanged. To tell US perpetual-style contracts apart from dated ones, match `*-20DEC30-CDE` or inspect `future_product_details`: perpetual-style contracts populate funding metadata (`funding_rate`, `funding_interval`, `funding_time`, also returned by `coinbase products get <product_id>`), whereas dated contracts do not.

## US futures on Coinbase Derivatives (`product_type=FUTURE`)

**Portfolio scope**: CFM futures are available only in the caller's default portfolio for now. Pass the default portfolio_uuid (equal to the user's UUID — see `coinbase-trading`) rather than a named sub-portfolio for any CFM order.

**Sizing and market orders (can fail after acceptance)**: Prefer `base_size` (number of contracts) for CFM orders — CFM market BUYs require `base_size` (unlike spot market BUYs, `quote_size` is rejected), and `stop_limit`, `bracket`, `twap`, and `scaled` orders require `base_size`. For CFM limit and market SELL orders, `quote_size` is accepted as dollar notional and converted to contracts (`quote_size / (underlying price × contract_size)`, rounded down to `base_increment`). A market order can also be accepted (an `order_id` is returned) and then transition to `FAILED` asynchronously — not something the CLI can detect at submission time. For a reliable, immediate-fill order, prefer an IOC limit at/above the ask (buy) or at/below the bid (sell) instead of a plain market order:

```sh
coinbase orders create product_id=BIP-20DEC30-CDE side=BUY type=limit base_size=1 limit_price=65000 \
  time_in_force=IOC
```

CFM's margin/leverage is fixed by the exchange per contract, not user-selectable per order — there's no `leverage`/`margin_type` param for orders. `reduce_only` is not supported for CFM orders through this tool.

**Before placing an order, preview it and read back `predicted_liquidation_price`** — check current position risk from `portfolios get` alongside it, and confirm with the user if margin looks tight:

```sh
coinbase orders preview product_id=BIP-20DEC30-CDE side=BUY type=limit base_size=1 limit_price=65000
```

## International perpetuals (`product_type=GLOBAL_PERP`)

For non-US accounts, pass `product_type=GLOBAL_PERP` explicitly on reads and writes. Supported order types are `market`, `limit`, and `stop_limit` sized in contracts (`base_size` only; `quote_size` and `orders preview` are unavailable for `GLOBAL_*`).

```sh
# Funding rate history (GLOBAL_PERP only)
coinbase products funding BTC-PERPETUAL product_type=GLOBAL_PERP \
  start_time=2026-11-01T00:00:00Z end_time=2026-11-02T00:00:00Z

# Place an international perpetual limit order
coinbase orders create product_id=BTC-PERPETUAL product_type=GLOBAL_PERP \
  side=BUY type=limit base_size=1 limit_price=65000
```

Positions and collateral live in an authorized `INTX` / Global Derivatives portfolio (not `DEFAULT`), returned by `portfolios get` under `futures_positions` and `derivatives_summary`. For live `GLOBAL_PERP` streams, use `coinbase derivatives updates product_type=GLOBAL_PERP ... --watch` instead of `--watch` on REST commands.

## International options (`product_type=GLOBAL_OPTIONS`): discovery only

For eligible non-US accounts, `product_type=GLOBAL_OPTIONS` selects international single-leg options. This skill covers reading them only; it does not cover placing option orders.

```sh
# Discover option contracts (also filter with option_type, expiry_start and expiry_end)
coinbase products list product_type=GLOBAL_OPTIONS strike_min=60000 strike_max=70000
```

`coinbase products get <product_id>` returns the contract terms under `option_product_details` (strike, expiry, call or put, contract size and settlement currency). Pass `product_type=GLOBAL_OPTIONS` with it, and pass discovery's `product_id` unchanged. Open option positions are returned under `option_positions` by `coinbase portfolios get <portfolio_uuid>` for the authorized `INTX` / Global Derivatives portfolio (not `DEFAULT`).

## Checking liquidation risk

`coinbase portfolios get <portfolio_uuid>` includes `futures_positions` alongside spot (and `derivatives_summary` for Global Derivatives portfolios).

```sh
coinbase portfolios get <portfolio_uuid> --jq '.futures_positions'
```

## Everything else

Order edit, cancel, fills, and close-position commands work as for spot (pass `product_type=GLOBAL_PERP` for international perpetuals) — see `coinbase-trading`.
