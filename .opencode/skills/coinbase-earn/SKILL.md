---
name: coinbase-earn
description: Lists staking programs, previews and commits stake/unstake requests, and checks staking request status on Coinbase. Use when the user asks about staking rates, eligibility, staking or unstaking crypto, or checking a staking request.
requires: coinbase env configured with View (for reads) and Transfer (for stake/unstake) permissions (see `coinbase` skill)
---

# coinbase-earn

Discover staking programs, preview and commit staking or unstaking requests, and track request progress.

## Discover programs

```sh
# List all staking programs (optional asset filter)
coinbase earn staking programs list
coinbase earn staking programs list asset==ETH

# Get one asset's staking program (rate, minimum, unbonding period, eligibility)
coinbase earn staking programs get ETH
```

## Stake (preview → confirm → commit)

```sh
# 1. Preview a stake (read-only; returns a previewId valid for 10 minutes)
coinbase earn staking stake preview program=earn/staking/programs/ETH amount=1.0

# 2. Commit the previewed stake after user confirmation
coinbase earn staking stake previewId=<preview_id> program=earn/staking/programs/ETH amount=1.0
```

## Unstake (preview → confirm → commit)

```sh
# 1. Preview an unstake (read-only; returns a previewId valid for 10 minutes)
coinbase earn staking unstake preview program=earn/staking/programs/ETH amount=1.0

# 2. Commit the previewed unstake after user confirmation
coinbase earn staking unstake previewId=<preview_id> program=earn/staking/programs/ETH amount=1.0
```

## Track requests

```sh
# List staking and unstaking requests
coinbase earn staking requests list

# Check one request's status
coinbase earn staking requests get <request_id>
```

Always preview first, show the user the program, amount, resulting balances, and any warnings or fees, and get explicit confirmation before committing `stake` or `unstake`.
