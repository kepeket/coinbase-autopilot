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

/** USDC loss between the current mark and the resting stop price (0 if no stop / stop above mark). */
export function stopRiskUsdc(pos: { qty: number; mark?: number | null; stopPrice?: number | null }): number {
  if (!(pos.qty > 0) || pos.mark == null || pos.stopPrice == null) return 0
  if (!(pos.mark > 0) || !(pos.stopPrice > 0)) return 0
  return pos.qty * Math.max(0, pos.mark - pos.stopPrice)
}

/**
 * Risk weight between normal R:R positions and the high-risk equity bucket:
 * the bucket's total stop-loss risk (open + new) may not exceed the combined stop-loss risk
 * of normal positions. Fewer/looser normal positions shrink the risky weight; none block it.
 */
export function summarizeSleeveRisk(
  positions: PositionView[],
  products: Map<string, ProductInfo>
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
    const risk = stopRiskUsdc(p)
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
