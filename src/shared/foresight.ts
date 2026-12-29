/** Pure projection math for the Foresight tab (compound daily rates derived from target settings). */

export type ForesightScenario = 'pessimistic' | 'realistic' | 'optimistic'

export interface ForesightRates {
  /** daily net % rates */
  pessimistic: number
  realistic: number
  optimistic: number
}

export interface ForesightMultipliers {
  pessimistic: number
  optimistic: number
}

export const DEFAULT_FORESIGHT_MULTIPLIERS: ForesightMultipliers = { pessimistic: 0.5, optimistic: 1.25 }

export const FORESIGHT_HORIZONS = [
  { key: '30d', label: '30D', days: 30 },
  { key: '90d', label: '90D', days: 90 },
  { key: '1y', label: '1Y', days: 365 }
] as const

/** Daily target as a % of equity, from the saved goal settings (pct or amount). */
export function dailyTargetPct(settings: { goalType: 'pct' | 'amount'; goalValue: number }, equity: number): number {
  if (settings.goalType === 'pct') return Math.max(0, Number(settings.goalValue) || 0)
  return equity > 0 ? Math.max(0, (settings.goalValue / equity) * 100) : 0
}

/** Scenario daily rates derived from the target: realistic = target, pessimistic/optimistic = target × mult. */
export function scenarioRates(targetDailyPct: number, mult: Partial<ForesightMultipliers> = {}): ForesightRates {
  const p = mult.pessimistic ?? DEFAULT_FORESIGHT_MULTIPLIERS.pessimistic
  const o = mult.optimistic ?? DEFAULT_FORESIGHT_MULTIPLIERS.optimistic
  const t = Math.max(0, Number(targetDailyPct) || 0)
  return {
    pessimistic: t * p,
    realistic: t,
    optimistic: t * o
  }
}

/** Compound future value after `days` at `dailyPct` net daily rate. */
export function futureValue(principal: number, dailyPct: number, days: number): number {
  const r = dailyPct / 100
  return principal * Math.pow(1 + r, days)
}

export interface ProjectionPoint {
  day: number
  /** ISO date (UTC) for this point */
  date: string
  pessimistic: number
  realistic: number
  optimistic: number
}

export function projectSeries(principal: number, rates: ForesightRates, days: number, startDate: Date = new Date()): ProjectionPoint[] {
  const base = Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate())
  const out: ProjectionPoint[] = []
  for (let i = 0; i <= days; i++) {
    out.push({
      day: i,
      date: new Date(base + i * 86400000).toISOString().slice(0, 10),
      pessimistic: futureValue(principal, rates.pessimistic, i),
      realistic: futureValue(principal, rates.realistic, i),
      optimistic: futureValue(principal, rates.optimistic, i)
    })
  }
  return out
}

export interface ScenarioSummary {
  scenario: ForesightScenario
  ratePct: number
  value: number
  gain: number
  multiple: number
}

export function horizonSummary(principal: number, rates: ForesightRates, days: number): ScenarioSummary[] {
  const scenarios: ForesightScenario[] = ['pessimistic', 'realistic', 'optimistic']
  return scenarios.map((s) => {
    const ratePct = rates[s]
    const value = futureValue(principal, ratePct, days)
    return { scenario: s, ratePct, value, gain: value - principal, multiple: principal > 0 ? value / principal : 0 }
  })
}

export function totalNetGainPct(dailyPct: number, days: number): number {
  return (Math.pow(1 + dailyPct / 100, days) - 1) * 100
}

/** Compact $ formatter for huge compounded numbers: $1.23K, $4.56M, $7.89B, $1.23T, $4.56e15 */
export function fmtCompactUsd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  if (abs < 1000) return `${sign}$${abs.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
  const units = [
    { v: 1e15, s: 'Q' },
    { v: 1e12, s: 'T' },
    { v: 1e9, s: 'B' },
    { v: 1e6, s: 'M' },
    { v: 1e3, s: 'K' }
  ]
  for (const u of units) {
    if (abs >= u.v) {
      const val = abs / u.v
      if (val >= 1000) return `${sign}$${val.toExponential(2)}`
      return `${sign}$${val.toLocaleString('en-US', { maximumFractionDigits: 2 })}${u.s}`
    }
  }
  return `${sign}$${abs.toFixed(2)}`
}
