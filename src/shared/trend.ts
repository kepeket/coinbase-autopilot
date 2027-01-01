import type { Candidate } from './types'

export interface MarkSample {
  ts: number
  price: number
}

/**
 * Per-candidate market regime: the candidate's own price is below its 1h EMA50.
 * Missing metrics/price never classify a product as risk-off.
 */
export function isCandidateRiskOff(
  c: Pick<Candidate, 'metrics' | 'proposal'> | { metrics?: Candidate['metrics']; proposal?: Candidate['proposal']; price?: number } | null | undefined
): boolean {
  const ema50 = c?.metrics?.ema50_1h
  const price = c?.proposal?.entry ?? (c as { price?: number } | null | undefined)?.price
  return (
    typeof ema50 === 'number' &&
    Number.isFinite(ema50) &&
    ema50 > 0 &&
    typeof price === 'number' &&
    Number.isFinite(price) &&
    price > 0 &&
    price < ema50
  )
}

/**
 * True when a product's mark rose across each of the last `cycles` cycles (default 3, i.e. two
 * consecutive rising cycle-to-cycle moves). Samples are matched to cycle lookback targets relative
 * to `now`; missing/stale samples return false rather than inventing a trend.
 */
export function isTrendRisingOverCycles(
  samples: MarkSample[] | null | undefined,
  now: number,
  cycleMinutes: number,
  cycles = 3
): boolean {
  if (!samples || samples.length < cycles) return false
  const cycleMs = Math.max(1, Number(cycleMinutes) || 5) * 60_000
  const sorted = samples
    .filter((s) => Number.isFinite(s.ts) && Number.isFinite(s.price) && s.price > 0 && s.ts <= now + cycleMs)
    .sort((a, b) => a.ts - b.ts)
  if (sorted.length < cycles) return false
  const tolerance = Math.max(5_000, cycleMs * 0.5)
  const points: number[] = []
  for (let k = cycles - 1; k >= 0; k--) {
    const target = now - k * cycleMs
    let best: MarkSample | null = null
    let bestDiff = Infinity
    for (const s of sorted) {
      const diff = Math.abs(s.ts - target)
      if (diff <= tolerance && diff < bestDiff) {
        best = s
        bestDiff = diff
      }
    }
    if (!best) return false
    points.push(best.price)
  }
  for (let i = 1; i < points.length; i++) {
    if (!(points[i] > points[i - 1])) return false
  }
  return true
}
