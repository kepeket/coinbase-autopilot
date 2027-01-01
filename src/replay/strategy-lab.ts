import { readFileSync } from 'node:fs'
import type { Settings } from '../shared/types'
import type { StrategyMetrics } from '../shared/strategies'
import { compileStrategyModule } from '../main/services/strategy-sandbox'
import { StrategyEngine } from '../main/services/strategy'
import { PROD_DB_PATH, REPLAY_DB_PATH, loadProdDayStats, loadProdFees, loadProdSettings } from './config'
import { buildSettingsHistory } from './settings-history'
import { ReplayDb } from './db'
import { DayMarket, loadMarketStore } from './market'
import {
  buildDayWindows,
  dayStartSec,
  isoDateFromSec,
  objectiveFor,
  summarizeRun,
  type BacktestRun,
  type BacktestSummary,
  type DayWindow
} from './optimizer'
import { ReplaySim, type DayResult, type StrategyLike } from './simulator'
import { applySettingsPatch, listCompletedBenchDays } from './strategies'

export interface LabCandidateInput {
  path?: string
  name?: string
  code: string
}

export interface LabCandidateResult {
  name: string
  path?: string
  settingsPatch?: Partial<Settings>
  metrics: StrategyMetrics
  holdout: StrategyMetrics | null
  summary: BacktestSummary
  days: DayResult[]
}

export interface StrategyLabResult {
  dates: string[]
  productCount: number
  baseline: LabCandidateResult | null
  candidates: LabCandidateResult[]
}

function metricsOf(run: BacktestRun, objectiveSettings: Settings, holdoutDates: string[]): { metrics: StrategyMetrics; holdout: StrategyMetrics | null; summary: BacktestSummary } {
  const summary = summarizeRun(run, { initialCapital: 200 })
  summary.objective = objectiveFor(summary, objectiveSettings)
  const holdoutRun: BacktestRun = { ...run, days: run.days.filter((d) => holdoutDates.includes(d.date)) }
  const hs = holdoutRun.days.length ? summarizeRun(holdoutRun, { initialCapital: 200 }) : null
  if (hs) hs.objective = objectiveFor(hs, objectiveSettings)
  const toMetrics = (s: BacktestSummary): StrategyMetrics => ({
    days: s.days,
    hits: s.hits,
    hitRate: s.hitRate,
    totalReturnPct: s.totalReturnPct,
    avgDayPct: s.avgDayPct,
    medianDayPct: s.medianDayPct,
    worstDayPct: s.worstDayPct,
    bestDayPct: s.bestDayPct,
    maxDrawdownPct: s.maxDrawdownPct,
    totalTrades: s.totalTrades,
    totalFees: s.totalFees,
    objective: s.objective
  })
  return { metrics: toMetrics(summary), holdout: hs ? toMetrics(hs) : null, summary }
}

/**
 * Replay-only experiment harness: benchmark candidate strategy modules over the same completed
 * days / day-start settings history / fees / capital as the production Strategies benchmark,
 * sharing each day's DayMarket across all candidates so iterations are fast. Never writes to the
 * production strategies directory and never activates anything.
 */
export function runStrategyLab(opts: {
  candidates: LabCandidateInput[]
  includeBaseline?: boolean
  log?: (msg: string) => void
}): StrategyLabResult {
  const log = opts.log || (() => {})
  const prodSettings = loadProdSettings(PROD_DB_PATH)
  const tradingFees = loadProdFees(PROD_DB_PATH)
  const db = new ReplayDb(REPLAY_DB_PATH)
  try {
    const nowSec = Math.floor(Date.now() / 1000)
    const dates = listCompletedBenchDays(db, nowSec)
    if (dates.length < 3) throw new Error('Not enough completed replay days to benchmark; run backfill first')
    const windows: DayWindow[] = buildDayWindows(dates, nowSec)
    const store = loadMarketStore(db, dayStartSec(dates[0]), nowSec + 86400)
    const history = buildSettingsHistory(PROD_DB_PATH, prodSettings)
    const prodStats = new Map(loadProdDayStats().map((s) => [s.date, s]))
    const capitalForDay = (date: string): number => {
      const st = prodStats.get(date)
      const eq = st?.startEquity
      return eq && Number.isFinite(eq) && eq > 0 ? Math.round(eq * 100) / 100 : 200
    }
    const holdoutDates = windows.slice(-Math.min(7, Math.max(3, Math.floor(windows.length * 0.2)))).map((w) => w.date)

    type Runner = {
      name: string
      path?: string
      patch?: Partial<Settings>
      strategy: StrategyLike
      days: DayResult[]
    }
    const runners: Runner[] = []
    if (opts.includeBaseline !== false) {
      runners.push({ name: 'builtin-baseline', strategy: new StrategyEngine(), days: [] })
    }
    for (const c of opts.candidates) {
      const compiled = compileStrategyModule(c.code, { filename: c.name || c.path || 'candidate.js' })
      if (!compiled.ok) throw new Error(`invalid candidate code${c.path ? ` (${c.path})` : ''}: ${compiled.error}`)
      runners.push({
        name: c.name || compiled.summary.meta.name,
        path: c.path,
        patch: compiled.summary.settingsPatch,
        strategy: compiled.strategy,
        days: []
      })
    }

    log(`Strategy lab: ${dates.length} days × ${store.products.length} products · ${runners.length} strategy run(s)`)
    for (const w of windows) {
      const market = new DayMarket(store, db, w.dayStart)
      for (const r of runners) {
        const dayBase = history.at(w.date)
        const settings = applySettingsPatch(dayBase.settings, r.patch)
        const sim = new ReplaySim(store, db, {
          fees: tradingFees,
          settings,
          initialCapital: capitalForDay(w.date),
          strategy: r.strategy
        })
        r.days.push(sim.runDay(w.dayStart, { endSec: w.endSec, market, recordCurve: false, recordTrades: false }))
      }
      log(`  ${w.date} done`)
    }

    const toResult = (r: Runner): LabCandidateResult => {
      const lastDate = dates[dates.length - 1]
      const settings = applySettingsPatch(history.at(lastDate).settings, r.patch)
      const run: BacktestRun = { name: r.name, settings, hash: '', days: r.days }
      const { metrics, holdout, summary } = metricsOf(run, prodSettings, holdoutDates)
      return { name: r.name, path: r.path, settingsPatch: r.patch, metrics, holdout, summary, days: r.days }
    }
    const results = runners.map(toResult)
    const hasBaseline = opts.includeBaseline !== false
    return {
      dates,
      productCount: store.products.length,
      baseline: hasBaseline ? results[0] : null,
      candidates: hasBaseline ? results.slice(1) : results
    }
  } finally {
    db.close()
  }
}

/** Load candidate code from a file path (local iteration helper). */
export function loadLabCandidateFile(path: string): LabCandidateInput {
  return { path, code: readFileSync(path, 'utf8') }
}

/** Convenience formatting shared by CLI and scripts. */
export function formatLabResult(r: LabCandidateResult): string {
  const m = r.metrics
  const h = r.holdout
  return [
    `${r.name}: ${m.hits}/${m.days} hits · avg ${m.avgDayPct >= 0 ? '+' : ''}${m.avgDayPct.toFixed(2)}%/day · total ${m.totalReturnPct >= 0 ? '+' : ''}${m.totalReturnPct.toFixed(1)}% · worst ${m.worstDayPct.toFixed(2)}% · maxDD ${m.maxDrawdownPct.toFixed(1)}% · trades ${m.totalTrades} · fees $${m.totalFees.toFixed(1)} · objective ${m.objective.toFixed(1)}`,
    h ? `  holdout (${h.days}d): ${h.hits}/${h.days} hits · avg ${h.avgDayPct >= 0 ? '+' : ''}${h.avgDayPct.toFixed(2)}%/day · total ${h.totalReturnPct >= 0 ? '+' : ''}${h.totalReturnPct.toFixed(1)}% · worst ${h.worstDayPct.toFixed(2)}% · maxDD ${h.maxDrawdownPct.toFixed(1)}%` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

void isoDateFromSec
