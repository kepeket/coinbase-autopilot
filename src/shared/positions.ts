import { STABLECOINS } from './defaults'
import type { PositionView, ProductInfo, SleeveRiskSummary } from './types'

/**
 * A position is "dust" when it is too small to sell on its own (below the product's
 * minimum base size or minimum quote notional). Dust must not count as an open position:
 * it should not consume a position slot and must not block a fresh entry in the same product.
 */
export function isDustPosition(
  pos: { qty: number; mark?: number | null },
  prod: ProductInfo | null | undefined
): boolean {
  if (!(pos.qty > 0)) return true
  if (!prod) return false
  const baseInc = Number(prod.base_increment) || 0
  const baseMin = Number(prod.base_min_size) || baseInc
  if (baseMin > 0 && pos.qty < baseMin - 1e-12) return true
  if (baseInc > 0 && pos.qty < baseInc - 1e-12) return true
  const quoteMin = Number(prod.quote_min_size) || 0
  if (quoteMin > 0 && pos.mark != null && Number.isFinite(pos.mark) && pos.qty * pos.mark < quoteMin - 1e-12) return true
  return false
}

export interface StopRiskOptions {
  /** Exit fee rate (fraction); deducted from the stop-limit proceeds. */
  exitFeeRate?: number
  /** Fallback stop-limit gap when the position has no explicit stopLimit price. */
  limitGapPct?: number
}

/**
 * USDC loss between the current mark and the worst-case stop-limit exit, including exit fee.
 * With no options this is the legacy trigger-only, fee-free risk.
 */
export function stopRiskUsdc(
  pos: { qty: number; mark?: number | null; stopPrice?: number | null; stopLimit?: number | null },
  opts: StopRiskOptions = {}
): number {
  if (!(pos.qty > 0) || pos.mark == null || pos.stopPrice == null) return 0
  if (!(pos.mark > 0) || !(pos.stopPrice > 0)) return 0
  const gap = Math.max(0, opts.limitGapPct ?? 0)
  const limit = pos.stopLimit != null && pos.stopLimit > 0 ? pos.stopLimit : pos.stopPrice * (1 - gap)
  const exitFee = Math.min(0.99, Math.max(0, opts.exitFeeRate ?? 0))
  return pos.qty * Math.max(0, pos.mark - limit * (1 - exitFee))
}

/** Worst-case loss per unit bought at entry and stopped out at stopLimit, including fees. */
export function entryRiskPerUnit(
  entry: number,
  stopLimit: number,
  fees: { maker: number; taker: number }
): number {
  if (!(entry > 0) || !(stopLimit > 0)) return 0
  return Math.max(0, entry * (1 + fees.maker) - stopLimit * (1 - fees.taker))
}

export interface CostBasisFill {
  side: string
  price: number
  size: number
  commission?: number | null
  time: string
}

/**
 * Reconstruct the average cost basis of the CURRENT lot from chronological fills using the
 * average-cost method (buy fees added to cost; sells reduce qty and cost proportionally so the
 * per-unit average is unchanged). Old closed lots must not leak into a re-entered position.
 * When `expectedQty` is given, returns null unless the reconstructed quantity matches it
 * (e.g. pre-existing holdings with no buy history cannot be reconstructed reliably).
 */
export function averageCostBasis(fills: CostBasisFill[], expectedQty?: number): number | null {
  const ordered = [...fills].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
  let qty = 0
  let cost = 0
  for (const f of ordered) {
    const size = Number(f.size) || 0
    const price = Number(f.price) || 0
    if (!(size > 0) || !(price > 0)) continue
    const side = String(f.side).toUpperCase()
    if (side === 'BUY') {
      qty += size
      cost += size * price + (Number(f.commission) || 0)
    } else if (side === 'SELL') {
      if (!(qty > 0)) continue
      const sold = Math.min(size, qty)
      cost -= (cost * sold) / qty
      qty -= sold
      if (qty <= 1e-12) {
        qty = 0
        cost = 0
      }
    }
  }
  if (!(qty > 1e-12) || !(cost > 0)) return null
  if (expectedQty != null) {
    const tol = Math.max(1e-9, Math.abs(expectedQty) * 1e-6)
    if (Math.abs(qty - expectedQty) > tol) return null
  }
  return cost / qty
}

/**
 * Risk weight between normal R:R positions and the high-risk equity bucket:
 * the bucket's total stop-loss risk (open + new) may not exceed the combined stop-loss risk
 * of normal positions. Fewer/looser normal positions shrink the risky weight; none block it.
 */
export function summarizeSleeveRisk(
  positions: PositionView[],
  products: Map<string, ProductInfo>,
  riskOpts?: StopRiskOptions
): SleeveRiskSummary {
  let regularCount = 0
  let highVolCount = 0
  let regularRiskUsdc = 0
  let highVolRiskUsdc = 0
  for (const p of positions) {
    if (!(p.qty > 0)) continue
    const prod = products.get(p.product)
    if (!prod) continue
    if (STABLECOINS.has(p.product.split('-')[0])) continue
    if (isDustPosition(p, prod)) continue
    const risk = stopRiskUsdc(p, riskOpts)
    if (p.sleeve === 'highVol') {
      highVolCount++
      highVolRiskUsdc += risk
    } else {
      regularCount++
      regularRiskUsdc += risk
    }
  }
  return {
    regularCount,
    highVolCount,
    regularRiskUsdc,
    highVolRiskUsdc,
    highVolRiskBudgetUsdc: regularRiskUsdc,
    highVolRiskRemainingUsdc: Math.max(0, regularRiskUsdc - highVolRiskUsdc)
  }
}
