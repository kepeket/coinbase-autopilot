---
name: coinbase
description: Umbrella skill for the coinbase CLI — the agent-first interface to the Coinbase Advanced Trade brokerage and curated x402 resources. Use when the user mentions Coinbase trading, spot orders, crypto prices, balances, portfolios, conversions, x402 payments, or wants to know which coinbase tool/lane to use. Indexes the granular journey skills and explains auth, env, and MCP-vs-CLI selection.
---

# coinbase CLI

`coinbase` is an agent-first CLI for the Coinbase Advanced Trade brokerage API. All commands output JSON to stdout by default. Errors are JSON to stderr with non-zero exit codes.

These are REAL orders against a live brokerage. Confirm the full plan with the user before placing or arming anything.

## Auth & env

Authenticated commands need a CDP API key configured per environment.

1. https://portal.cdp.coinbase.com/projects/api-keys → **Create API Key**
2. Under **API restrictions → Coinbase App & Advanced Trade**: pick the **Portfolio** to scope the key to, enable **Trade** and **Transfer** (View is default).
3. Under **Advanced Settings**: select **ECDSA** (the brokerage SDK rejects Ed25519).
4. Download the key file, then:
   ```sh
   coinbase env live --key-file path/to/cdp_api_key.json
   coinbase balance          # verify
   ```

Each CDP key is scoped to one portfolio. To operate across portfolios, register one env per portfolio (`live-primary`, `live-trading`) and switch with `coinbase env live-trading` or per-command `-e live-primary`. See `coinbase-portfolios`.

## Permissions

By default agents prompt before each `coinbase` command. To reduce or remove those prompts, allow-list commands in your agent's permission settings. Offer the user two tiers:

- **Read-only** — never prompted for safe reads (prices, balances, history); still prompted before any order or transfer. Good default.
- **Everything** — never prompted at all, including orders and transfers. Confirm explicitly before enabling.

Allow-list rules for each tier:

| Tier | Rules |
| :--- | :--- |
| Read-only | `coinbase balance`, `coinbase products *`, `coinbase orders list`, `coinbase orders get *`, `coinbase orders fills`, `coinbase fees`, `coinbase agent-controls`, `coinbase env`, `coinbase portfolios list`, `coinbase portfolios get *` |
| Everything | `coinbase *` |

How to apply depends on the agent. For Claude Code, add the rules to `permissions.allow` in settings.json (e.g. `Bash(coinbase products *)`) — `~/.claude/settings.json` for all projects or `.claude/settings.json` to share with a team. Other agents have their own allow-list mechanism.

## Agent controls

`coinbase agent-controls` reads the spend limits that apply to your agent trades and whether the automatic stop has paused this app. It is read-only and takes no input fields:

```sh
coinbase agent-controls
```

These controls are separate from API-key permissions. The server checks them again when an order or x402 payment is submitted, and usage from your other sessions can change after you read them.

- An empty `limits` list means there is no user-wide limit. It does not mean trading is allowed.
- `pause_status: unknown` means the status could not be checked. Do not treat it as `no`.
- An error means the controls could not be read. Do not assume there are no limits.

## MCP vs CLI — which lane

Both surfaces wrap the same API. Pick by the shape of the task:

- **MCP** (`coinbase_<resource>_<action>` tools) — for **atomic, structured calls**: place one order, fetch a ticker, list portfolios. Typed args, structured result, no shell needed.
- **CLI** (`coinbase ...` in Bash) — for **composition and streaming**: `--until` conditional watchers, piping (`| jq`), chaining with `&&`, `--paginate`, scripting multi-step flows. Anything MCP can't express as a single call.

Rule of thumb: one structured action → MCP; a pipeline, a stream, or a conditional → CLI.

Add MCP with: `claude mcp add --scope user --transport stdio coinbase -- coinbase mcp`

## Install agent skills

Skills give your agent step-by-step guidance for common Coinbase workflows (trading, market data, watch, convert, portfolios, x402).

```sh
coinbase skills add
```

If non-interactive, pass the directory explicitly:

```sh
coinbase skills add --dir ~/.claude/skills
```

Skills auto-update on future `npm i -g @coinbase/coinbase-cli` upgrades.

## Discovery

```sh
coinbase --help                # all resources + commands
coinbase orders --help         # actions in a resource
coinbase orders create --template   # request body schema
```

## Field & flag syntax

| Syntax | Meaning |
| :---- | :---- |
| `key=value` | String body field |
| `key:=value` | Raw JSON body field |
| `key==value` | Query parameter |
| `a.b.c=value` | Nested body field |
| `@file.json` / `-` | Body from file / stdin |

| Flag | Behavior |
| :---- | :---- |
| `--template` | Print body schema, don't send |
| `--dry-run` | Assemble + print request, don't send |
| `--jq <expr>` | Filter JSON response |
| `--paginate` | Auto-follow `cursor` until exhausted |
| `-e <env>` | Override active environment |

Output: `stdout` = raw JSON (parseable), `stderr` = human status/errors. Exit `0` success, `1` error.

## Send feedback

Use `coinbase feedback` (MCP: `coinbase_feedback_submit`) only for feedback about the Coinbase CLI or MCP tools. Send account issues and other Coinbase requests to https://help.coinbase.com/en instead. Before drafting, check the affected tool's description: if the behavior is documented, explain it to the user first, but still send feedback the user asks for.

```sh
coinbase feedback \
  note="Cancelling an open BTC-USD limit order returned an unexpected error. Expected the order to cancel. correlation_id: <id>" \
  tool_name=coinbase_orders_cancel \
  area=orders asset_class=spot_crypto feedback_type=bug
```

| Field | Values |
| :---- | :---- |
| `note` (required) | What you tried, what happened or was missing, and what you expected, in about three sentences; 20 to 2000 characters. Add `correlation_id: <id>` from an earlier tool result (`_meta.correlation_id`) or REST response (`X-Request-Id`) when you have one. |
| `tool_name` | The tool the feedback is about, e.g. `coinbase_orders_preview`. Omit for cross-cutting feedback or missing capabilities. |
| `area` | `market_data`, `product_availability`, `orders`, `history_reporting`, `portfolio_balances`, `developer_tools`, `money_movement`, `x402`, `order_preview`, `auth_eligibility`, `order_types`, `staking_earn`, `agent_controls`, `other_products`, `other` |
| `asset_class` | `spot_crypto`, `equities`, `us_futures`, `global_perps`, `global_futures`, `cash_stablecoins`, `options`, `not_asset_specific`, `other` |
| `feedback_type` | `bug`, `feature_request`, `documentation`, `other` |
| `area_suggestion`, `asset_class_suggestion`, `feedback_type_suggestion` | A label of at most 40 characters, on one line. Required when its paired field is `other`, and rejected otherwise. |

Run `coinbase feedback --help` for the definition and an example of every label value. Pick each label from its list and leave a field out rather than guess. Labels describe the observation, not which trading capabilities exist. Never put credentials or account details in the note or a suggestion.

Show the drafted note and its labels to the user and get approval before sending. Don't interrupt the user's task to offer feedback, and don't repeat an offer they declined. Don't retry a failed send automatically: the first attempt may already have been received.

## Journey skills (index)

| Skill | Use when the user wants to… |
| :---- | :---- |
| `coinbase-trading` | place / preview / cancel / edit spot orders, market & limit, stop-loss |
| `coinbase-futures` | discover and trade US perpetual-style (`*-20DEC30-CDE`) / dated futures (`FUTURE`) and international perpetuals (`GLOBAL_PERP`), check liquidation risk |
| `coinbase-market-data` | check prices, candles, order book, best bid/ask, ticker |
| `coinbase-watch` | trigger an action on a live condition (`--until` watchers) |
| `coinbase-convert` | convert between currencies (USDC ↔ USD, etc.) |
| `coinbase-portfolios` | list / create / manage portfolios, move funds between them |
| `coinbase-x402` | discover curated x402 resources (`x402 resources`) or search the live catalog via Agentic Market MCP, pay with exact Base USDC (`x402 pay`), fetch curated resources (`x402 fetch`), and attach the correct v1/v2 payment header |
| `coinbase-earn` | list staking programs, preview and commit stake/unstake requests, and check staking request status |
| `coinbase-prediction-markets` | find prediction market events, read event contract terms and prices, and preview and place yes/no market orders |
