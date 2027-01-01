import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { mergeSettings } from '../shared/defaults'
import type { Settings } from '../shared/types'
import { ReplayDb } from './db'
import { backfillHistory } from './fetch'
import { loadMarketStore } from './market'
import {
  buildDayWindows,
  isoDateFromSec,
  optimize,
  runBacktests,
  summarizeRun,
  objectiveFor,
  type BacktestRun,
  type BacktestSummary,
  type DayWindow
} from './optimizer'
import type { DayResult } from './simulator'
import {
  REPLAY_DB_PATH,
  REPORTS_DIR,
  diffSettings,
  hashSettings,
  loadConfigSnapshot,
  loadProdDayStats,
  loadProdDecisionKinds,
  loadProdFees,
  loadProdSettings,
  saveConfigSnapshot,
  type ProdDayStats
} from './config'
import { writeDailyReport } from './report'

export function addDays(date: string, n: number): string {
  const t = Date.parse(`${date}T00:00:00.000Z`) + n * 86400_000
  return new Date(t).toISOString().slice(0, 10)
}

export function loadSettingsFromArg(arg: string | undefined): Settings {
  if (!arg || arg === 'prod') return loadProdSettings()
  if (existsSync(arg)) {
    const raw = JSON.parse(readFileSync(arg, 'utf8'))
    return mergeSettings(raw.settings || raw)
  }
  const snap = loadConfigSnapshot(arg)
  if (snap) return mergeSettings(snap.settings)
  throw new Error(`Unknown settings source: ${arg}`)
}

export function openReplayDb(): ReplayDb {
  return new ReplayDb(REPLAY_DB_PATH)
}

function hasDay(db: ReplayDb, date: string): boolean {
  const start = Math.floor(Date.parse(`${date}T00:00:00.000Z`) / 1000)
  const n = db.candleBounds('BTC-USDC', '1m').count
  if (!n) return false
  const rows = db.getCandles('BTC-USDC', '1m', start, start + 86400 - 60)
  return rows.length >= 600
}

function sliceRun(run: BacktestRun, dates: Set<string>): BacktestRun {
  return { ...run, days: run.days.filter((d) => dates.has(d.date)) }
}

function summarizeSlice(run: BacktestRun, dates: string[], initialCapital: number): BacktestSummary {
  return summarizeRun(sliceRun(run, new Set(dates)), { initialCapital })
}

export interface DailyReviewOptions {
  date?: string
  evalDays?: number
  holdout?: number
  maxEvals?: number
  maxPasses?: number
  // defaults applied below: 500 evals / 4 passes
  capital?: number
  backfillDays?: number
  products?: number
  fetch?: boolean
  optimize?: boolean
  settings?: string
  fees?: { maker: number; taker: number }
  log?: (msg: string) => void
}

export interface DailyReviewResult {
  mdPath: string
  jsonPath: string
  date: string
  baselineSummary: BacktestSummary
  bestSummary: BacktestSummary | null
  changes: { path: string; from: unknown; to: unknown }[]
  evalCount: number
  markdown: string
}

export async function runDailyReview(opts: DailyReviewOptions): Promise<DailyReviewResult> {
  const log = opts.log || (() => {})
  const nowSec = Math.floor(Date.now() / 1000)
  const today = isoDateFromSec(nowSec)
  // The scheduled run fires shortly after UTC midnight: review the day that just closed, not
  // the first few minutes of the new one. An explicit --date always wins.
  const utcHour = new Date(nowSec * 1000).getUTCHours()
  const date = opts.date || (utcHour === 0 ? addDays(today, -1) : today)
  const evalDays = opts.evalDays ?? 14
  const holdout = opts.holdout ?? 4
  const capital = opts.capital ?? 200
  const fees = opts.fees || loadProdFees()
  const targetStart = Math.floor(Date.parse(`${date}T00:00:00.000Z`) / 1000)
  const targetPartial = date === today
  const db = openReplayDb()
  try {
    const baselineSettings = loadSettingsFromArg(opts.settings)
    if (opts.fetch !== false) {
      log('Syncing historical market data (incremental)…')
      await backfillHistory(db, {
        days: opts.backfillDays ?? 60,
        productLimit: opts.products ?? 50,
        log,
        concurrency: 4
      })
    }
    // Available completed days before the target date (newest first, up to evalDays).
    const completed: string[] = []
    for (let i = 1; i <= evalDays + 10 && completed.length < evalDays; i++) {
      const d = addDays(date, -i)
      if (hasDay(db, d)) completed.push(d)
    }
    completed.reverse()
    if (!completed.length) throw new Error(`No replay market data available before ${date}; run backfill first.`)
    const store = loadMarketStore(db, Math.floor(Date.parse(`${completed[0]}T00:00:00.000Z`) / 1000), nowSec + 86400)
    const completedWindows: DayWindow[] = buildDayWindows(completed, nowSec)
    const targetWindow: DayWindow = {
      date,
      dayStart: targetStart,
      endSec: targetPartial ? Math.max(targetStart + 60, Math.floor(nowSec / 60) * 60) : targetStart + 86400,
      partial: targetPartial
    }
    const holdN = Math.min(holdout, Math.max(0, completedWindows.length - 3))
    const trainWindows = completedWindows.slice(0, completedWindows.length - holdN)
    const holdoutWindows = completedWindows.slice(completedWindows.length - holdN)
    const allWindows = [...completedWindows, targetWindow]
    log(
      `Eval window: ${completed[0]} → ${date} (${completedWindows.length} completed days + target${targetPartial ? ' partial' : ''}); train ${trainWindows.length}, holdout ${holdoutWindows.length}`
    )

    // Baseline full run with detailed trades/curve (used for the report and validation).
    const baselineRun = runBacktests(db, store, [{ name: 'baseline', settings: baselineSettings }], allWindows, {
      fees,
      initialCapital: capital,
      recordTrades: true,
      recordCurve: true,
      log
    })[0]
    const baselineSummary = summarizeRun(baselineRun, { initialCapital: capital })
    baselineSummary.objective = objectiveFor(baselineSummary, baselineSettings)

    let bestSettings: Settings | null = null
    let changes: { path: string; from: unknown; to: unknown }[] = []
    let bestRun: BacktestRun | null = null
    let bestSummary: BacktestSummary | null = null
    let history: { pass: number; accepted: boolean; candidate: string; objective: number; changes: string[] }[] = []
    let evalCount = 0
    let bestTrain: BacktestSummary | undefined
    let bestHoldout: BacktestSummary | undefined
    if (opts.optimize !== false && trainWindows.length >= 1) {
      log(`Optimizing on ${trainWindows.length} train day(s) (max ${opts.maxEvals ?? 120} configs, ${opts.maxPasses ?? 3} passes)…`)
      const opt = optimize(db, store, baselineSettings, trainWindows, {
        fees,
        initialCapital: capital,
        maxEvals: opts.maxEvals ?? 500,
        maxPasses: opts.maxPasses ?? 4,
        log
      })
      evalCount = opt.evalCount
      history = opt.history
      if (opt.changes.length) {
        bestSettings = opt.best.settings
        changes = opt.changes
        bestRun = runBacktests(db, store, [{ name: 'best', settings: bestSettings }], allWindows, {
          fees,
          initialCapital: capital,
          recordTrades: true,
          recordCurve: true,
          log
        })[0]
        bestSummary = summarizeRun(bestRun, { initialCapital: capital })
        bestSummary.objective = objectiveFor(bestSummary, bestSettings)
        bestTrain = summarizeSlice(bestRun, trainWindows.map((w) => w.date), capital)
        bestHoldout = holdoutWindows.length ? summarizeSlice(bestRun, holdoutWindows.map((w) => w.date), capital) : undefined
      }
    }

    const baselineTrain = summarizeSlice(baselineRun, trainWindows.map((w) => w.date), capital)
    const baselineHoldout = holdoutWindows.length ? summarizeSlice(baselineRun, holdoutWindows.map((w) => w.date), capital) : undefined

    // Config versioning: snapshot the config in use and the recommendation (never applied).
    const baselineSnapshot = saveConfigSnapshot(baselineSettings, 'current', {
      date,
      note: 'settings in use when this daily review ran'
    })
    let recommendedSnapshot = null
    if (bestSettings) {
      const bestHash = hashSettings(bestSettings)
      const existing = saveConfigSnapshot(bestSettings, 'recommended', {
        date,
        parentHash: baselineSnapshot.hash,
        note: `recommended by daily review ${date} (${changes.length} change(s))`
      })
      recommendedSnapshot = existing
      void bestHash
    }

    const prodStats: ProdDayStats[] = loadProdDayStats()
    const prodDecisionKinds = loadProdDecisionKinds(date)
    const dataDays = store.d1.get('BTC-USDC')?.length ? Math.max(0, Math.round((nowSec - (db.candleBounds('BTC-USDC', '1m').min ?? nowSec)) / 86400)) : 0

    const { mdPath, jsonPath, markdown } = writeDailyReport({
      date,
      generatedAt: new Date().toISOString(),
      cutoffSec: targetPartial ? targetWindow.endSec : targetStart + 86400,
      dataDays,
      productCount: store.products.length,
      configHash: baselineSnapshot.hash,
      baselineSnapshot,
      recommendedSnapshot,
      baselineSettings,
      bestSettings,
      changes,
      baselineRun,
      bestRun,
      baselineSummary,
      bestSummary,
      baselineTrain,
      bestTrain,
      baselineHoldout,
      bestHoldout,
      trainDays: trainWindows.map((w) => w.date),
      holdoutDays: holdoutWindows.map((w) => w.date),
      evalCount,
      history,
      prodDayStats: prodStats,
      prodDecisionKinds
    })
    // Add a small run index for the daily loop.
    const dailyDir = join(REPORTS_DIR, 'daily')
    mkdirSync(dailyDir, { recursive: true })
    const indexPath = join(dailyDir, 'index.json')
    let index: any[] = []
    if (existsSync(indexPath)) {
      try {
        index = JSON.parse(readFileSync(indexPath, 'utf8'))
      } catch {
        index = []
      }
    }
    index = index.filter((r) => r.date !== date)
    index.unshift({
      date,
      generatedAt: new Date().toISOString(),
      configHash: baselineSnapshot.hash,
      recommendedConfigId: recommendedSnapshot?.id ?? null,
      changes: changes.map((c) => `${c.path}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`),
      baseline: { hits: baselineSummary.hits, days: baselineSummary.days, totalReturnPct: baselineSummary.totalReturnPct },
      recommended: bestSummary ? { hits: bestSummary.hits, days: bestSummary.days, totalReturnPct: bestSummary.totalReturnPct } : null
    })
    writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n')
    return { mdPath, jsonPath, date, baselineSummary, bestSummary, changes, evalCount, markdown }
  } finally {
    db.close()
  }
}

export { loadProdSettings, diffSettings, loadProdDayStats, loadProdDecisionKinds }
export type { DayResult, ProdDayStats }
