import { floorToIncrement } from './money'

export type EntryPriceMode = 'bid' | 'nearAsk'

/**
 * Compute the limit price for a new entry/add order.
 * - 'bid': the historical passive post-only at the best bid.
 * - 'nearAsk': post-only one tick below the best ask — becomes the top bid and fills much faster
 *   in rising markets while still avoiding taker fees and never crossing the spread.
 */
export function computeEntryLimit(opts: {
  mode?: EntryPriceMode | string | null
  bid?: number | null
  ask?: number | null
  priceInc: string | number
  /** fallback when bid/ask are unavailable (usually the candidate proposal entry / mark) */
  fallback: number
}): number {
  const inc = opts.priceInc
  let fallback = floorToIncrement(Math.max(0, Number(opts.fallback) || 0), inc)
  if (!(fallback > 0)) {
    const bid = Number(opts.bid)
    if (bid > 0) fallback = floorToIncrement(bid, inc)
  }
  if (!(fallback > 0)) return 0
  if (opts.mode !== 'nearAsk') return fallback
  const ask = Number(opts.ask)
  const bid = Number(opts.bid)
  if (!(ask > 0) || !Number.isFinite(ask)) return fallback
  const tick = Number(inc) || 0
  let lim = floorToIncrement(ask - tick, inc)
  let guard = 0
  while (lim > 0 && lim >= ask && guard++ < 12) lim = floorToIncrement(lim - tick, inc)
  if (!(lim > 0) || lim >= ask) return fallback
  // If the quote is odd/stale and near-ask sits below the bid, don't bid below ask unnecessarily.
  if (bid > 0 && lim < floorToIncrement(bid, inc)) {
    const b = floorToIncrement(bid, inc)
    if (b > 0 && b < ask) return b
  }
  return lim
}

/** TTL in milliseconds for unfilled entry/add orders (minutes-based, 0 = disabled). */
export function entryOrderTtlMs(ttlMinutes: number): number {
  const m = Number(ttlMinutes)
  if (!Number.isFinite(m) || m <= 0) return 0
  return Math.max(15_000, m * 60_000)
}
