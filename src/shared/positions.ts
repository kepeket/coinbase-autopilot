import type { ProductInfo } from './types'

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
