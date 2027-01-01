#!/bin/zsh
# Hourly trigger (:05) for the daily improvement loop:
#  1. Daily review: once per UTC day during the 00:xx UTC hour (the day that just closed).
#  2. Daily learnings: publishes one lesson for the UTC day that just closed; retries every
#     hour until that lesson exists (covers LLM/network failures and laptop sleep gaps).
#  3. Daily strategy improvement: generates one candidate for today, validates it, benchmarks
#     it across all tracked products and updates the strategy registry; retries hourly on failure.
set -u
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(dirname "$0")/.." || exit 1

mkdir -p reports logs
UTC_HOUR="$(date -u +%H)"
TODAY="$(date -u +%F)"
YESTERDAY="$(date -u -v-1d +%F 2>/dev/null || date -u -d 'yesterday' +%F)"

run_daily_review() {
  if [[ "$UTC_HOUR" != "00" ]]; then
    return 0
  fi
  if [[ -f reports/.last-daily-review && "$(cat reports/.last-daily-review 2>/dev/null)" == "$TODAY" ]]; then
    return 0
  fi
  # Single-flight guard (skip if a review is already running).
  if ! mkdir reports/.daily-review.lock 2>/dev/null; then
    return 0
  fi
  echo "=== daily review start $(date -u +%FT%TZ) ===" >> logs/daily-review.log
  # No --date: during 00:xx UTC the tool reviews the UTC day that just closed.
  if npm run daily-review >> logs/daily-review.log 2>&1; then
    echo "$TODAY" > reports/.last-daily-review
    echo "=== daily review ok $(date -u +%FT%TZ) ===" >> logs/daily-review.log
  else
    echo "=== daily review FAILED ($?) $(date -u +%FT%TZ) ===" >> logs/daily-review.log
  fi
  rmdir reports/.daily-review.lock 2>/dev/null
}

run_learnings() {
  local dir="$HOME/Library/Application Support/coinbase-trader-autopilot/learnings"
  if [[ -f "$dir/$YESTERDAY.json" ]]; then
    return 0
  fi
  if ! mkdir reports/.learnings.lock 2>/dev/null; then
    return 0
  fi
  echo "=== learnings start $(date -u +%FT%TZ) for $YESTERDAY ===" >> logs/learnings.log
  # Default target is yesterday UTC; opencode generates one lesson and rejects duplicates.
  if npm run learnings >> logs/learnings.log 2>&1; then
    echo "=== learnings ok $(date -u +%FT%TZ) ===" >> logs/learnings.log
  else
    echo "=== learnings FAILED ($?) $(date -u +%FT%TZ) — will retry next hour ===" >> logs/learnings.log
  fi
  rmdir reports/.learnings.lock 2>/dev/null
}

run_strategies() {
  local marker="reports/.last-strategy"
  if [[ -f "$marker" && "$(cat "$marker" 2>/dev/null)" == "$TODAY" ]]; then
    return 0
  fi
  if ! mkdir reports/.strategies.lock 2>/dev/null; then
    return 0
  fi
  echo "=== strategies start $(date -u +%FT%TZ) ===" >> logs/strategies.log
  # Generates one candidate for today, validates it, benchmarks it and updates the registry.
  if npm run strategies >> logs/strategies.log 2>&1; then
    echo "$TODAY" > "$marker"
    echo "=== strategies ok $(date -u +%FT%TZ) ===" >> logs/strategies.log
  else
    echo "=== strategies FAILED ($?) $(date -u +%FT%TZ) — will retry next hour ===" >> logs/strategies.log
  fi
  rmdir reports/.strategies.lock 2>/dev/null
}

run_daily_review
run_learnings
run_strategies
exit 0
