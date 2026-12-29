---
name: coinbase-prediction-markets
description: Finds prediction market events and their event contracts on Coinbase, reads contract terms and prices, and previews and places market orders that buy or sell yes/no contracts. Use when the user asks about prediction markets, event contracts, odds on an outcome (sports, economics, politics, weather, crypto prices), or wants to buy or sell a yes or no position. Orders are real.
requires: coinbase env configured with View (for reads and previews) and Trade (for orders) permissions (see `coinbase` skill)
---

# coinbase-prediction-markets

An event (for example, a game or a rate decision) lists one or more event contracts. Each contract has a `yes` and a `no` outcome. A contract pays $1 if its outcome wins and $0 if it does not, so its price is between $0 and $1.

**Orders are REAL and a filled order cannot be reversed by canceling.** Confirm the contract, outcome, side and size with the user before placing.

## Find an event

Start with a search of a few keywords. If nothing fits, browse with discover or the event list.

```sh
# Search: a few keywords work best; semantic matching also accepts a short question
coinbase markets search query=="fed rate cut" types==prediction pageSize==5

# Discover: open events ranked by popularity, optionally filtered by sector
coinbase markets discover type==prediction
coinbase markets discover type==prediction sector==SECTOR_SPORTS pageSize==10

# Event list: open events in one sector, without ranking
coinbase markets events list category==SECTOR_ECONOMICS status==open

# One event: when it closes and resolves
coinbase markets events get <event>
```

Each match carries an `event` key; search results are grouped by type, so a search match is in `results[].items[]`. A search or discover match does not mean the user can trade it.

Discover, the event list and the products list page with a top-level `nextPageToken`: pass it unchanged as `pageToken==<token>` with the same filters, or add `--paginate`. Search pages each group separately and does not take `--paginate`: to continue one group, pass that group's `nextPageToken` as `pageToken==<token>` with only that group's type in `types`, and the same `query` and `intent`.

## Read contracts and prices

```sh
# The contracts on one event, each with its symbol
coinbase markets products list event==<event>

# One contract: its terms, trading rules, expiry and how it settles
coinbase markets products get <symbol>

# Last trade price and when it was taken
coinbase markets products ticker get <symbol>
```

Read how and when a contract settles from `markets products get`, not from the event: the product carries the settlement terms. Pass `symbol` exactly as the products list returns it.

## Orders (preview → confirm → create)

Only market orders are accepted (`orderType=market`). Size depends on the side:

- **Buy uses `orderQuoteQty`** in dollars: the most the order may spend, fees included. Fills may be fractional contracts.
- **Sell uses `orderQty`** in contracts.

The fee is charged per contract, not as a share of the amount, so on a low-priced contract it can be a large share of the cost. Read `fee` and the estimated `cost` from the preview and show both to the user before placing; do not compute them.

```sh
# 1. Preview a $10 buy of "yes" (read-only; returns the estimated cost and fee)
coinbase trading orders preview symbol=<symbol> side=buy outcome=yes orderType=market orderQuoteQty=10.00

# 2. After the user confirms, place it with a new clientOrderId
coinbase trading orders create symbol=<symbol> side=buy outcome=yes orderType=market orderQuoteQty=10.00 clientOrderId=<unique_id>

# Sell 5 "no" contracts the user holds: preview, confirm, create
coinbase trading orders preview symbol=<symbol> side=sell outcome=no orderType=market orderQty=5
coinbase trading orders create symbol=<symbol> side=sell outcome=no orderType=market orderQty=5 clientOrderId=<unique_id>
```

A preview that would be refused (for example, insufficient funds) returns `valid: false` with the reasons in `validationMessage`; show them to the user rather than placing the order.

`clientOrderId` is required on create, and the server refuses one it has already seen with `409 duplicate_client_order_id`. Use a new value for each new order. If a create fails or times out, do not send it again with a new `clientOrderId`: the first order may have been placed. Tell the user instead.

Buys draw from USD and USDC buying power, and event orders settle in USD.
