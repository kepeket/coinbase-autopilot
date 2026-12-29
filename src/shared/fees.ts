import { ceilToIncrement } from './money'

/** Fee rates are fractions of notional: 0.0025 = 0.25% maker, 0.005 = 0.5% taker. */

export function feeDrag(feeIn: number, feeOut: number): number {
  return 1 - (1 - feeIn) * (1 - feeOut)
}

/** Gross fraction required so that after both fees you net `netFrac`. */
export function grossNeededForNet(netFrac: number, feeIn: number, feeOut: number): number {
  return (1 + netFrac) / ((1 - feeIn) * (1 - feeOut)) - 1
}

export function netPctFromGross(grossFrac: number, feeIn: number, feeOut: number): number {
  return (1 + grossFrac) * (1 - feeIn) * (1 - feeOut) - 1
}

export function netPct(entry: number, exit: number, feeIn: number, feeOut: number): number {
  if (!(entry > 0)) return 0
  return netPctFromGross(exit / entry - 1, feeIn, feeOut)
}

/** Target price (rounded UP to price increment) to net `netFrac` after fees. */
export function targetPriceForNet(
  entry: number,
  netFrac: number,
  feeIn: number,
  feeOut: number,
  priceInc: number | string
): number {
  const gross = grossNeededForNet(netFrac, feeIn, feeOut)
  return ceilToIncrement(entry * (1 + gross), priceInc)
}

export function netProceeds(qty: number, price: number, feeRate: number): number {
  return qty * price * (1 - feeRate)
}

export function costWithFee(qty: number, price: number, feeRate: number): number {
  return qty * price * (1 + feeRate)
}

/** Max base qty affordable for a buy at `price` with fee, aligned down to base increment. */
export function affordableQty(
  budgetUsdc: number,
  price: number,
  feeRate: number,
  baseInc: number | string
): number {
  const inc = Number(baseInc)
  if (!(price > 0) || !(inc > 0)) return 0
  const raw = budgetUsdc / (price * (1 + feeRate))
  const steps = Math.floor(raw / inc + 1e-9)
  return Number((steps * inc).toFixed(Math.max(0, Math.ceil(-Math.log10(inc)))))
}
