/** Decimal/increment helpers. All money math stays in number + explicit increment rounding. */

export function decimalsOf(increment: number | string): number {
  const s = typeof increment === 'number' ? increment.toFixed(12).replace(/0+$/, '') : increment.trim()
  const i = s.indexOf('.')
  return i < 0 ? 0 : s.length - i - 1
}

export function roundToIncrement(value: number, increment: number | string): number {
  const inc = Number(increment)
  if (!(inc > 0)) return value
  const d = decimalsOf(increment)
  return Number((Math.round(value / inc) * inc).toFixed(d))
}

export function floorToIncrement(value: number, increment: number | string): number {
  const inc = Number(increment)
  if (!(inc > 0)) return value
  const d = decimalsOf(increment)
  // guard against fp noise making floor lose a step on exact multiples
  return Number((Math.floor(value / inc + 1e-9) * inc).toFixed(d))
}

export function ceilToIncrement(value: number, increment: number | string): number {
  const inc = Number(increment)
  if (!(inc > 0)) return value
  const d = decimalsOf(increment)
  return Number((Math.ceil(value / inc - 1e-9) * inc).toFixed(d))
}

export function fmtIncrement(value: number, increment: number | string): string {
  return roundToIncrement(value, increment).toFixed(decimalsOf(increment))
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

export function round(v: number, digits = 6): number {
  const f = Math.pow(10, digits)
  return Math.round(v * f) / f
}
