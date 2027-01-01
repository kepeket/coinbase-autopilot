import type { DayResult, ReplaySim, StrategyLike } from './simulator'
import { ReplaySim as Sim } from './simulator'
import { DayMarket, type MarketStore } from './market'
import type { ReplayDb } from './db'
import { hashSettings } from './config'
import type { FeeRates, Settings } from '../shared/types'

export interface DayWindow {
  date: string
  dayStart: number
  endSec: number
  partial: boolean
}

export interface NamedSettings {
  name: string
  settings: Settings
}

export interface BacktestRun {
  name: string
  settings: Settings
  hash: string
  days: DayResult[]
}

export interface BacktestSummary {
  name: string
  hash: string
  days: number
  hits: number
  hitRate: number
  overDays: number
  hitDays: number
  missedDays: number
  totalReturnPct: number
  avgDayPct: number
  medianDayPct: number
  worstDayPct: number
  bestDayPct: number
  maxDrawdownPct: number
  totalTrades: number
  totalFees: number
  objective: number
  perDay: { date: string; pnlPct: number; status: string; hit: boolean; trades: number; fees: number; partial: boolean }[]
}

export interface OptimizeResult {
  baseline: NamedSettings
  best: NamedSettings
  changes: { path: string; from: unknown; to: unknown }[]
  baselineSummary: BacktestSummary
  bestSummary: BacktestSummary
  history: { pass: number; accepted: boolean; candidate: string; objective: number; changes: string[] }[]
  evalCount: number
  trainDays: string[]
  holdoutDays: string[]
}

export function dayStartSec(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00.000Z`) / 1000)
}

export function isoDateFromSec(sec: number): string {
  return new Date(sec * 1000).toISOString().slice(0, 10)
}

export function buildDayWindows(dates: string[], nowSec: number): DayWindow[] {
  const today = isoDateFromSec(nowSec)
  const out: DayWindow[] = []
  for (const date of dates) {
    const start = dayStartSec(date)
    const isToday = date === today
    const end = isToday ? Math.max(start + 60, Math.floor(nowSec / 60) * 60) : start + 86400
    out.push({ date, dayStart: start, endSec: Math.min(end, start + 86400), partial: isToday })
  }
  return out
}

export interface BacktestOptions {
  fees: FeeRates
  initialCapital: number
  recordTrades?: boolean
  recordCurve?: boolean
  log?: (msg: string) => void
  /** Optional experimental strategy factory (replay-only; defaults to production StrategyEngine). */
  strategyFactory?: (settings: Settings) => StrategyLike
  /** Stress multiplier on the spread proxy (default 1). */
  spreadMultiplier?: number
  /** Approval delay override (e.g. faster/slower human approval simulation). */
  approvalDelay?: { minSec: number; maxSec: number; ttlSec?: number }
}

/**
 * Evaluate several settings configs over the same day windows. Day markets (and their indicator
 * snapshots) are shared across configs so the expensive analysis runs once per timestamp.
 */
export function runBacktests(db: ReplayDb, store: MarketStore, configs: NamedSettings[], windows: DayWindow[], opts: BacktestOptions): BacktestRun[] {
  const results: DayResult[][] = configs.map(() => [])
  for (const w of windows) {
    // Each day is evaluated independently from the same starting capital (flat account): the
    // review asks "which settings would have hit the daily goal on day D", so previous days'
    // compounding/losses must not distort later days. The day market is shared across configs.
    const market = new DayMarket(store, db, w.dayStart, { spreadMultiplier: opts.spreadMultiplier })
    for (let i = 0; i < configs.length; i++) {
      const sim = new Sim(store, db, {
        fees: opts.fees,
        settings: configs[i].settings,
        initialCapital: opts.initialCapital,
        strategy: opts.strategyFactory?.(configs[i].settings),
        approvalDelay: opts.approvalDelay
      })
      const res = sim.runDay(w.dayStart, {
        endSec: w.endSec,
        market,
        recordCurve: opts.recordCurve === true,
        recordTrades: opts.recordTrades === true
      })
      results[i].push(res)
    }
    opts.log?.(`  day ${w.date}${w.partial ? ' (partial)' : ''} done`)
  }
  return configs.map((c, i) => ({ name: c.name, settings: c.settings, hash: hashSettings(c.settings), days: results[i] }))
}

export function summarizeRun(run: BacktestRun, opts: { initialCapital?: number } = {}): BacktestSummary {
  const days = run.days
  const startCap = opts.initialCapital ?? (days[0]?.startEquity || 1)
  const pcts = days.map((d) => d.pnlPct)
  // Days are independent (fresh capital each day), so chain them virtually for return/drawdown.
  let eq = startCap
  let peak = startCap
  let maxDD = 0
  for (const d of days) {
    const dayStart = eq
    const trough = dayStart * (1 + d.troughPct / 100)
    if (peak > 0) maxDD = Math.max(maxDD, ((peak - trough) / peak) * 100)
    eq = dayStart * (1 + d.pnlPct / 100)
    if (eq > peak) peak = eq
  }
  const totalReturnPct = startCap > 0 ? (eq / startCap - 1) * 100 : 0
  const sorted = [...pcts].sort((a, b) => a - b)
  const median = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : 0
  const avg = pcts.length ? pcts.reduce((s, x) => s + x, 0) / pcts.length : 0
  const hits = days.filter((d) => d.hitGoal).length
  const overDays = days.filter((d) => d.goalStatus === 'over').length
  const totalTrades = days.reduce((s, d) => s + d.tradeCount, 0)
  const totalFees = days.reduce((s, d) => s + d.fees, 0)
  return {
    name: run.name,
    hash: run.hash,
    days: days.length,
    hits,
    hitRate: days.length ? hits / days.length : 0,
    overDays,
    hitDays: hits - overDays,
    missedDays: days.length - hits,
    totalReturnPct,
    avgDayPct: avg,
    medianDayPct: median,
    worstDayPct: sorted.length ? sorted[0] : 0,
    bestDayPct: sorted.length ? sorted[sorted.length - 1] : 0,
    maxDrawdownPct: maxDD,
    totalTrades,
    totalFees,
    objective: 0,
    perDay: days.map((d) => ({
      date: d.date,
      pnlPct: d.pnlPct,
      status: d.goalStatus,
      hit: d.hitGoal,
      trades: d.tradeCount,
      fees: d.fees,
      partial: d.partial
    }))
  }
}

export function objectiveFor(summary: BacktestSummary, settings: Settings): number {
  const limit = Math.abs(Number(settings.policy.caps.dailyLossPct) || 0)
  let excessLoss = 0
  let tradedDays = 0
  for (const d of summary.perDay) {
    if (d.partial) continue
    excessLoss += Math.max(0, -d.pnlPct - (limit + 2))
    if (d.trades > 0) tradedDays++
  }
  // Reject degenerate do-nothing configs: a config that sits out most days cannot be the
  // "improvement" for a goal of hitting a positive return target each day.
  const completed = summary.perDay.filter((d) => !d.partial).length
  const requiredActive = Math.ceil(completed * 0.5)
  const inactivityPenalty = completed > 0 ? Math.max(0, requiredActive - tradedDays) * 500 : 0
  const completedTrades = summary.perDay.filter((d) => !d.partial).reduce((s, d) => s + d.trades, 0)
  const requiredTrades = completed * 2
  const lowActivityPenalty = completed > 0 && completedTrades < requiredTrades ? ((requiredTrades - completedTrades) / requiredTrades) * 500 : 0
  const goal = Math.abs(Number(settings.goalValue) || 0)
  let nearGoal = 0
  for (const d of summary.perDay) {
    if (d.partial) continue
    if (d.pnlPct > 0) nearGoal += Math.min(d.pnlPct, goal)
  }
  return (
    summary.hits * 1000 +
    summary.totalReturnPct +
    0.5 * nearGoal -
    3 * summary.maxDrawdownPct -
    25 * excessLoss -
    inactivityPenalty -
    lowActivityPenalty
  )
}

export interface ParamSpec {
  path: string
  values: (number | boolean | string)[]
}

/** Discrete neighbourhood explored by coordinate descent around the current settings. */
export const SEARCH_SPACE: ParamSpec[] = [
  { path: 'policy.caps.minScore', values: [50, 55, 60, 65, 70, 75, 80, 85] },
  { path: 'policy.caps.minRiskReward', values: [1.0, 1.1, 1.3, 1.5, 1.8, 2.2] },
  { path: 'policy.caps.tpAtrMult', values: [1, 1.5, 2, 2.5, 3, 4, 5] },
  { path: 'policy.caps.tpTrailPct', values: [0, 0.005, 0.01, 0.015, 0.02, 0.03] },
  { path: 'policy.caps.trailAtrMult', values: [0.5, 1, 1.5, 2, 3] },
  { path: 'policy.caps.trailMinPct', values: [0.005, 0.01, 0.015, 0.02, 0.03, 0.04] },
  { path: 'policy.caps.trailMaxPct', values: [0.02, 0.03, 0.05, 0.08] },
  { path: 'policy.caps.swingTrailMult', values: [0, 1, 1.5, 2, 3] },
  { path: 'policy.caps.swingTrailMinPct', values: [0.005, 0.01, 0.015, 0.02] },
  { path: 'policy.caps.swingTrailMaxPct', values: [0.01, 0.02, 0.03, 0.05] },
  { path: 'policy.caps.trailThrottleSec', values: [0, 15, 30, 60, 120] },
  { path: 'policy.caps.limitGapPct', values: [0.003, 0.005, 0.01, 0.015, 0.02, 0.03] },
  { path: 'policy.caps.cooldownMinutes', values: [0, 15, 30, 60, 120, 240] },
  { path: 'policy.caps.dailyLossPct', values: [2, 3, 4, 5, 7, 10] },
  { path: 'policy.caps.maxPositions', values: [1, 2, 3, 4, 6, 10] },
  { path: 'policy.caps.maxPositionPct', values: [20, 30, 40, 50, 60, 75, 100] },
  { path: 'policy.caps.highVolSharePct', values: [0, 5, 10, 20, 30, 50] },
  { path: 'policy.caps.highVolMinRR', values: [0.5, 0.7, 1.0, 1.3, 1.5] },
  { path: 'policy.caps.highVolAtrPct', values: [1.5, 2, 3, 4, 5] },
  { path: 'policy.caps.highVolScoreMin', values: [70, 75, 80, 85, 90, 95] },
  { path: 'policy.overdrive.trailFactor', values: [0.25, 0.5, 0.75, 1] },
  { path: 'policy.overdrive.sizeFactor', values: [0.25, 0.5, 0.75, 1] },
  { path: 'policy.overdrive.floorEnabled', values: [true, false] },
  { path: 'policy.overdrive.floorCushionPct', values: [0, 0.0025, 0.005, 0.01] },
  { path: 'universe.minVolumeUsd', values: [250_000, 500_000, 1_000_000, 2_500_000, 5_000_000] },
  { path: 'universe.maxSpreadBps', values: [10, 15, 20, 30] },
  // Policy matrix keys contain dots (e.g. 'entry.new'); addressed as policy.matrix.<action>.
  { path: 'policy.matrix.entry.new', values: ['approval', 'auto'] },
  { path: 'policy.matrix.position.add', values: ['approval', 'auto'] },
  { path: 'policy.caps.highVolAutoApprove', values: [true, false] }
]

function pathKeys(path: string): string[] {
  const prefix = 'policy.matrix.'
  if (path.startsWith(prefix)) return ['policy', 'matrix', path.slice(prefix.length)]
  return path.split('.')
}

export function getPath(obj: any, path: string): any {
  return pathKeys(path).reduce((o, k) => (o == null ? undefined : o[k]), obj)
}

export function setPath(obj: any, path: string, value: any): void {
  const keys = pathKeys(path)
  let cur = obj
  for (let i = 0; i < keys.length - 1; i++) cur = cur[keys[i]]
  cur[keys[keys.length - 1]] = value
}

export function withChanges(settings: Settings, changes: { path: string; value: unknown }[]): Settings {
  const copy = structuredClone(settings)
  for (const c of changes) setPath(copy, c.path, c.value)
  return copy
}

export function describeChange(path: string, from: unknown, to: unknown): string {
  return `${path}: ${JSON.stringify(from)} → ${JSON.stringify(to)}`
}

export interface OptimizeOptions {
  fees: FeeRates
  initialCapital: number
  maxPasses?: number
  maxEvals?: number
  log?: (msg: string) => void
  specs?: ParamSpec[]
}

/**
 * Coordinate descent over policy caps, scored by days hitting the daily goal (with drawdown and
 * excess-loss penalties). Returns the best config found plus the accepted step history.
 */
export function optimize(
  db: ReplayDb,
  store: MarketStore,
  baseline: Settings,
  trainWindows: DayWindow[],
  opts: OptimizeOptions
): OptimizeResult {
  const specs = opts.specs || SEARCH_SPACE
  const maxPasses = opts.maxPasses ?? 4
  const maxEvals = opts.maxEvals ?? 150
  const log = opts.log || (() => {})
  let evals = 0

  const evalConfigs = (configs: NamedSettings[]): BacktestSummary[] => {
    const runs = runBacktests(db, store, configs, trainWindows, {
      fees: opts.fees,
      initialCapital: opts.initialCapital,
      log: (m) => log(`  eval: ${m}`)
    })
    evals += configs.length
    return runs.map((r) => {
      const s = summarizeRun(r, { initialCapital: opts.initialCapital })
      s.objective = objectiveFor(s, configs.find((c) => c.name === r.name)!.settings)
      return s
    })
  }

  let current = structuredClone(baseline)
  const baseRun = evalConfigs([{ name: 'baseline', settings: current }])[0]
  let currentSummary = baseRun
  log(`baseline on ${trainWindows.length} train day(s): hits=${baseRun.hits}/${baseRun.days} return=${baseRun.totalReturnPct.toFixed(1)}% dd=${baseRun.maxDrawdownPct.toFixed(1)}% obj=${baseRun.objective.toFixed(1)}`)
  const history: OptimizeResult['history'] = []

  for (let pass = 1; pass <= maxPasses; pass++) {
    if (evals >= maxEvals) break
    const candidates: NamedSettings[] = []
    const changesByCandidate = new Map<string, { path: string; from: unknown; to: unknown }[]>()
    const seen = new Set<string>([hashSettings(current)])
    for (const spec of specs) {
      const curVal = getPath(current, spec.path)
      for (const val of spec.values) {
        if (val === curVal) continue
        if (evals + candidates.length + 1 > maxEvals) break
        const next = withChanges(current, [{ path: spec.path, value: val }])
        const h = hashSettings(next)
        if (seen.has(h)) continue
        seen.add(h)
        const name = `${spec.path}=${val}`
        candidates.push({ name, settings: next })
        changesByCandidate.set(name, [{ path: spec.path, from: curVal, to: val }])
      }
    }
    if (!candidates.length) break
    log(`pass ${pass}: evaluating ${candidates.length} neighbours…`)
    const summaries = evalConfigs(candidates)
    let bestIdx = -1
    for (let i = 0; i < summaries.length; i++) {
      if (summaries[i].objective > (bestIdx < 0 ? currentSummary.objective + 1e-6 : summaries[bestIdx].objective)) bestIdx = i
    }
    if (bestIdx < 0) {
      history.push({ pass, accepted: false, candidate: '—', objective: currentSummary.objective, changes: [] })
      log(`pass ${pass}: no improvement — stopping`)
      break
    }
    const best = summaries[bestIdx]
    const bestCand = candidates[bestIdx]
    const ch = changesByCandidate.get(bestCand.name) || []
    current = bestCand.settings
    currentSummary = best
    history.push({
      pass,
      accepted: true,
      candidate: bestCand.name,
      objective: best.objective,
      changes: ch.map((c) => describeChange(c.path, c.from, c.to))
    })
    log(`pass ${pass}: accepted ${bestCand.name} (obj ${best.objective.toFixed(1)}, hits=${best.hits}/${best.days}, return=${best.totalReturnPct.toFixed(1)}%)`)
  }

  const diff: { path: string; from: unknown; to: unknown }[] = []
  const baseJson = baseline as any
  const curJson = current as any
  for (const spec of specs) {
    const a = getPath(baseJson, spec.path)
    const b = getPath(curJson, spec.path)
    if (a !== b) diff.push({ path: spec.path, from: a, to: b })
  }
  const finalRun = runBacktests(db, store, [{ name: 'best', settings: current }], trainWindows, {
    fees: opts.fees,
    initialCapital: opts.initialCapital
  })[0]
  const finalSummary = summarizeRun(finalRun, { initialCapital: opts.initialCapital })
  finalSummary.objective = objectiveFor(finalSummary, current)

  return {
    baseline: { name: 'baseline', settings: baseline },
    best: { name: 'best', settings: current },
    changes: diff,
    baselineSummary: baseRun,
    bestSummary: finalSummary,
    history,
    evalCount: evals,
    trainDays: trainWindows.map((w) => w.date),
    holdoutDays: []
  }
}
