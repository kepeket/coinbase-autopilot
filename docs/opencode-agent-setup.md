# OpenCode agent setup (optional)

Autopilot does not require OpenCode to trade: the desktop app calls the Coinbase CLI and the public
Coinbase REST API directly. This document preserves the optional OpenCode setup that ships with the
repository — useful if you want to use OpenCode as a trading assistant or inspect the same skills.

The local agent is built from the
[Coinbase for Agents guide](https://docs.cdp.coinbase.com/coinbase-for-agents/skill.md)
(retrieved 2026-12-28).

## What is set up

- **Coinbase CLI** `0.0.15` (global: `@coinbase/coinbase-cli`, Node ≥ 22).
- **OpenCode project config** (`opencode.json`):
  - Local MCP server `coinbase` running `coinbase mcp` over stdio.
  - `default_agent` set to `coinbase-trader` for new sessions in this project.
- **Agent** `.opencode/agents/coinbase-trader.md`:
  - Read-only Coinbase MCP tools and CLI reads are allow-listed.
  - Writes (orders, transfers, conversions, staking commits, x402 payments, portfolio changes,
    env/auth changes) prompt for approval.
  - The system prompt enforces the guide's safety rules: preview first, explicit approval for every
    money-moving action, unique client order IDs, no retries on uncertain writes, x402 budgets and
    idempotency, session rules for equities/futures, and no secrets in chat.
- **Skills** in `.opencode/skills/`:
  - `coinbase-for-agents` — saved copy of the guide with source URL/date.
  - Bundled Coinbase CLI skills: `coinbase`, `coinbase-market-data`, `coinbase-portfolios`,
    `coinbase-trading`, `coinbase-equities`, `coinbase-futures`, `coinbase-prediction-markets`,
    `coinbase-convert`, `coinbase-x402`, `coinbase-watch`, `coinbase-earn`.

## Authentication (do this yourself)

Device OAuth and secret entry must be done by you in an interactive terminal. Never paste passwords,
one-time codes, device codes or API secrets into chat, and never commit them.

### Option 1 — Device OAuth (default portfolio)

Uses your **default portfolio** and cannot be limited to a separate spot portfolio. Requires an
unlocked OS keychain and an interactive terminal:

```sh
coinbase env live --login
```

Follow the printed URL and short-lived code in your browser, sign in, and approve the requested
permissions.

### Option 2 — CDP API key (dedicated/scoped portfolio)

Recommended if you want to isolate the agent to a dedicated portfolio or use headless/authenticated
streaming.

1. Create a portfolio (optional): Portfolio > Spot at
   <https://www.coinbase.com/advanced-portfolio/spot> > **All portfolios** > **New portfolio**.
2. Create an API key at <https://portal.cdp.coinbase.com/api-keys/secret>:
   - Under **Coinbase App & Advanced Trade > Accounts**, select only the portfolio(s) the agent may
     use.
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

Or in OpenCode, ask the `coinbase-trader` agent to verify the connection; it will call the read-only
portfolio list and report success without dumping account details. Do not trade, transfer, or pay
for x402 data until you have explicitly requested and approved the specific action.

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

OpenCode picks up config/skills/agents live. Start a new session in this project (or select the
`coinbase-trader` agent) and ask, for example:

- "Verify my Coinbase connection."
- "Show my portfolios and balances."
- "What's the current price of ETH-USD?"
- "Preview a $100 market buy of BTC-USD and explain the fees."
- "Find x402 research resources about smart money flows."

The agent loads the relevant skill before non-trivial work.
