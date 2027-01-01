import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Settings } from '../shared/types'
import {
  evaluateEligibility,
  type StrategyBench,
  type StrategyDayResult,
  type StrategyEntry,
  type StrategyEquityPoint,
  type StrategyMetrics
} from '../shared/strategies'
import { extractJson, runOpencode, sanitizeSettingsPatch } from '../main/services/llm'
import { STRATEGY_API_DOC, applyStrategySettingsPatch, compileStrategyModule, stripCodeFences } from '../main/services/strategy-sandbox'
import { StrategyEngine } from '../main/services/strategy'
import type { StrategyLike } from './simulator'
import {
  BUILTIN_ID,
  benchPathFor,
  builtinEntry,
  codeHash,
  readCode,
  readRegistry,
  strategiesDir,
  writeRegistry,
  writeStrategyBench,
  writeStrategyCode
} from '../main/services/strategy-store'
import { PROD_DB_PATH, REPLAY_DB_PATH, loadProdDayStats, loadProdFees, loadProdSettings } from './config'
import { buildSettingsHistory } from './settings-history'
import { ReplayDb } from './db'
import { DayMarket, loadMarketStore } from './market'
import { buildDayWindows, dayStartSec, isoDateFromSec, objectiveFor, summarizeRun, type BacktestRun, type BacktestSummary, type DayWindow } from './optimizer'
import { ReplaySim, type DayResult } from './simulator'
import { loadLessonsFromDir } from './learnings'

function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + n * 86400_000).toISOString().slice(0, 10)
}

/** Merge a candidate's sanitized settings patch onto the day-start settings. */
export function applySettingsPatch(base: Settings, patch: Partial<Settings> | null | undefined): Settings {
  return applyStrategySettingsPatch(base, patch)
}

function metricsFromSummary(s: BacktestSummary): StrategyMetrics {
  return {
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
  }
}

function toBenchDays(days: DayResult[]): StrategyDayResult[] {
  return days.map((d) => ({
    date: d.date,
    pnlPct: d.pnlPct,
    pnlNet: d.pnlNet,
    hit: d.hitGoal,
    status: d.goalStatus,
    trades: d.tradeCount,
    fees: d.fees,
    peakPct: d.peakPct,
    troughPct: d.troughPct,
    startEquity: d.startEquity,
    endEquity: d.endEquity
  }))
}

function equityCurveFromDays(days: StrategyDayResult[], startEquity = 200): StrategyEquityPoint[] {
  let eq = startEquity
  return days.map((d) => {
    eq = eq * (1 + d.pnlPct / 100)
    return { date: d.date, equity: Math.round(eq * 100) / 100 }
  })
}

interface StrategyRunResult {
  days: DayResult[]
  metrics: StrategyMetrics
  holdout: StrategyMetrics | null
  holdoutDays: string[]
  equityCurve: StrategyEquityPoint[]
  settingsSource: string
}

function runStrategyOnWindows(opts: {
  db: ReplayDb
  store: ReturnType<typeof loadMarketStore>
  windows: DayWindow[]
  fees: { maker: number; taker: number }
  strategy: StrategyLike
  patch?: Partial<Settings>
  settingsForDay: (date: string) => { settings: Settings; source: string }
  capitalForDay: (date: string) => number
  objectiveSettings: Settings
  log?: (msg: string) => void
}): StrategyRunResult {
  const days: DayResult[] = []
  let lastSettings = opts.objectiveSettings
  let settingsSource = ''
  const holdoutDates = opts.windows.slice(-Math.min(7, Math.max(3, Math.floor(opts.windows.length * 0.2)))).map((w) => w.date)
  for (const w of opts.windows) {
    const dayBase = opts.settingsForDay(w.date)
    const settings = applySettingsPatch(dayBase.settings, opts.patch)
    lastSettings = settings
    settingsSource = dayBase.source
    const market = new DayMarket(opts.store, opts.db, w.dayStart)
    const sim = new ReplaySim(opts.store, opts.db, {
      fees: opts.fees,
      settings,
      initialCapital: opts.capitalForDay(w.date),
      strategy: opts.strategy
    })
    const res = sim.runDay(w.dayStart, { endSec: w.endSec, market, recordCurve: false, recordTrades: false })
    days.push(res)
    opts.log?.(`  ${w.date} done`)
  }
  const run: BacktestRun = {
    name: 'bench',
    settings: lastSettings,
    hash: '',
    days
  }
  const summary = summarizeRun(run, { initialCapital: 200 })
  summary.objective = objectiveFor(summary, opts.objectiveSettings)
  const holdoutRun: BacktestRun = { ...run, days: days.filter((d) => holdoutDates.includes(d.date)) }
  const holdoutSummary = runStrategyHoldout(holdoutRun, opts.objectiveSettings)
  return {
    days,
    metrics: metricsFromSummary(summary),
    holdout: holdoutSummary ? metricsFromSummary(holdoutSummary) : null,
    holdoutDays: holdoutDates,
    equityCurve: equityCurveFromDays(toBenchDays(days)),
    settingsSource
  }
}

function runStrategyHoldout(run: BacktestRun, objectiveSettings: Settings): BacktestSummary | null {
  if (!run.days.length) return null
  const s = summarizeRun(run, { initialCapital: 200 })
  s.objective = objectiveFor(s, objectiveSettings)
  return s
}

/** Completed UTC days with at least 600 1m BTC candles and full-day coverage, oldest → newest. */
export function listCompletedBenchDays(db: ReplayDb, nowSec = Math.floor(Date.now() / 1000)): string[] {
  const bounds = db.candleBounds('BTC-USDC', '1m')
  if (!bounds.min || !bounds.max) return []
  const out: string[] = []
  const maxSec = Math.min(bounds.max, nowSec)
  let date = addDays(isoDateFromSec(bounds.min), 1)
  const endDate = isoDateFromSec(maxSec)
  while (date <= endDate) {
    const start = dayStartSec(date)
    if (start + 86400 <= maxSec + 60) {
      const rows = db.getCandles('BTC-USDC', '1m', start, start + 86400 - 60)
      if (rows.length >= 600 && rows[rows.length - 1].start >= start + 86400 - 300) out.push(date)
    }
    date = addDays(date, 1)
  }
  return out
}

function promptStrategyGeneration(opts: {
  date: string
  baselineMetrics?: StrategyMetrics
  baselineHoldout?: StrategyMetrics | null
  activeId: string
  productCount: number
  lessons: { date: string; title: string; summary: string }[]
  feedback?: string
}): string {
  const history = opts.lessons.length
    ? opts.lessons.map((l) => `- ${l.date}: ${l.title} — ${l.summary.slice(0, 160)}`).join('\n')
    : '(no lessons yet)'
  return [
    'You are improving an automated Coinbase spot trading strategy. Propose ONE new modular strategy as a JavaScript module.',
    'The goal is to maximize days that hit the daily net profit target (currently 6% of equity) while controlling drawdown, worst day and fees, across ALL tracked USDC crypto pairs (not only what live bought).',
    'The strategy controls: how candidates are selected/ranked/filtered, entry timing/order type, exits/take-profit/stop/trailing logic, position sizing/allocation, and optional settings overrides (settingsPatch). Exchange mechanics/fees and hard risk validation are fixed and cannot be bypassed.',
    '',
    'STRATEGY FILE CONTRACT:',
    STRATEGY_API_DOC,
    '',
    `UTC generation date: ${opts.date} · tracked products: ${opts.productCount}`,
    `Active strategy: ${opts.activeId}`,
    opts.baselineMetrics
      ? `Active/baseline benchmark on completed tracked days: hits ${opts.baselineMetrics.hits}/${opts.baselineMetrics.days}, total return ${opts.baselineMetrics.totalReturnPct.toFixed(1)}%, avg day ${opts.baselineMetrics.avgDayPct.toFixed(2)}%, worst day ${opts.baselineMetrics.worstDayPct.toFixed(2)}%, max DD ${opts.baselineMetrics.maxDrawdownPct.toFixed(1)}%, trades ${opts.baselineMetrics.totalTrades}.${opts.baselineHoldout ? ` Holdout: hits ${opts.baselineHoldout.hits}/${opts.baselineHoldout.days}, return ${opts.baselineHoldout.totalReturnPct.toFixed(1)}%.` : ''}`
      : 'Active/baseline benchmark metrics are not available yet.',
    'To be eligible for activation the candidate must be at least slightly better than the active strategy on the objective (more hits/return, lower drawdown penalties) with holdout not worse and max drawdown tolerance <= 2pp. Keep it robust and deterministic; avoid overfitting one day.',
    '',
    'Recent daily lessons to learn from:',
    history,
    '',
    'Reply ONLY with a JSON object (no prose, no markdown fences) of this exact shape:',
    '{"name":"short-kebab-name","description":"what it does and why","settingsPatch": null, "scanTopN": 24, "code":"full JavaScript module source as a JSON string"}',
    'The code string must be a complete module: module.exports = { meta: { name, description }, scanTopN, settingsPatch, decide(input, lib, base) { ... return { intents, trailing, overdrive, breaker, floorBreach } } }.',
    'Do not use require/import/process/fs/fetch/timers/Math.random/Date.now. Deterministic pure code only. You may start from `base` (the built-in plan) and modify it, or build intents from scratch using the documented shapes.',
    'When using settingsPatch, include only fields you intend to change; it will be layered on the day-start settings.',
    opts.feedback ? `\nPrevious attempt was rejected: ${opts.feedback}\nFix the problem and return a valid JSON object with working JavaScript code.` : ''
  ].join('\n')
}

export interface GenerateStrategyOptions {
  date?: string
  dir?: string
  model?: string
  dryRun?: boolean
  /** Local code file to validate/benchmark instead of asking opencode (manual testing / proposals). */
  codeFile?: string
  timeoutMs?: number
  rejectFeedbackLimit?: number
  log?: (msg: string) => void
}

export interface GenerateStrategyResult {
  date: string
  skipped?: boolean
  dryRun?: boolean
  prompt?: string
  id?: string
  benchPath?: string
  codePath?: string
  entry?: StrategyEntry
  attempts: number
  usage?: { promptTokens: number; completionTokens: number; costUsd: number }
}

function normalizeSlug(input: string): string {
  const s = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return s || 'strategy'
}

function uniqueId(dir: string, date: string, name: string): string {
  const base = `${date}-${normalizeSlug(name)}`
  const reg = readRegistry(dir)
  const ids = new Set(reg.entries.map((e) => e.id))
  let id = base
  let n = 2
  while (ids.has(id) || existsSync(join(dir, 'code', `${id}.js`))) id = `${base}-${n++}`
  return id
}

export async function generateDailyStrategy(opts: GenerateStrategyOptions = {}): Promise<GenerateStrategyResult> {
  const log = opts.log || (() => {})
  const dir = opts.dir || strategiesDir()
  const today = isoDateFromSec(Math.floor(Date.now() / 1000))
  const date = opts.date || today
  const reg = readRegistry(dir)
  const existingForDay = reg.entries.find((e) => e.status === 'candidate' && e.date === date)
  if (existingForDay && !opts.dryRun) {
    log(`Strategy candidate for ${date} already exists: ${existingForDay.id}`)
    return { date, skipped: true, id: existingForDay.id, entry: existingForDay, attempts: 0 }
  }
  const prodSettings = loadProdSettings(PROD_DB_PATH)
  const tradingFees = loadProdFees(PROD_DB_PATH)
  const model = opts.model || prodSettings.llm.model
  const lessons = loadLessonsFromDir().slice(0, 10).map((l) => ({ date: l.date, title: l.title, summary: l.summary }))
  const builtinEntryPrev = reg.entries.find((e) => e.id === BUILTIN_ID)
  const activeId = reg.activeId || BUILTIN_ID
  const activeEntry = activeId !== BUILTIN_ID ? reg.entries.find((e) => e.id === activeId) : undefined

  if (opts.dryRun) {
    const prompt = promptStrategyGeneration({
      date,
      baselineMetrics: builtinEntryPrev?.metrics,
      baselineHoldout: builtinEntryPrev?.baselineHoldoutMetrics ?? builtinEntryPrev?.holdoutMetrics,
      activeId,
      productCount: 0,
      lessons
    })
    return { date, dryRun: true, prompt, attempts: 0 }
  }

  const db = new ReplayDb(REPLAY_DB_PATH)
  try {
    const nowSec = Math.floor(Date.now() / 1000)
    const dates = listCompletedBenchDays(db, nowSec)
    if (dates.length < 3) throw new Error('Not enough completed replay days to benchmark a strategy; run backfill first')
    const windows = buildDayWindows(dates, nowSec)
    const store = loadMarketStore(db, dayStartSec(dates[0]), nowSec + 86400)
    const dayStartSettings = buildSettingsHistory(PROD_DB_PATH, prodSettings)
    const prodStats = new Map(loadProdDayStats().map((s) => [s.date, s]))
    const capitalForDay = (date: string): number => {
      const st = prodStats.get(date)
      const eq = st?.startEquity
      return eq && Number.isFinite(eq) && eq > 0 ? Math.round(eq * 100) / 100 : 200
    }
    const runStrategy = (code: string, patch: Partial<Settings> | undefined, name: string): StrategyRunResult => {
      const compiled = compileStrategyModule(code, { filename: `${name}.js` })
      if (!compiled.ok) throw new Error(compiled.error)
      return runStrategyOnWindows({
        db,
        store,
        windows,
        fees: tradingFees,
        strategy: compiled.strategy,
        patch: compiled.summary.settingsPatch || patch,
        settingsForDay: (d) => dayStartSettings.at(d),
        capitalForDay,
        objectiveSettings: prodSettings,
        log
      })
    }

    // Baseline: built-in engine with day-start settings (no patch).
    log(`Benchmarking built-in strategy across ${dates.length} days × ${store.products.length} tracked products…`)
    const baseline = runStrategyOnWindows({
      db,
      store,
      windows,
      fees: tradingFees,
      strategy: new StrategyEngine(),
      settingsForDay: (d) => dayStartSettings.at(d),
      capitalForDay,
      objectiveSettings: prodSettings,
      log
    })

    let usage = { promptTokens: 0, completionTokens: 0, costUsd: 0 }
    const rejected: string[] = []
    let attempts = 0
    let result: { code: string; meta: { name: string; description: string; settingsPatch?: Partial<Settings>; scanTopN?: number }; sourceHash: string; candidate: StrategyRunResult; activeRun: StrategyRunResult | null; eligibility: ReturnType<typeof evaluateEligibility> } | null = null

    const localCode = opts.codeFile ? readFileSync(opts.codeFile, 'utf8') : null
    for (let attempt = 1; attempt <= (localCode ? 1 : 2) && !result; attempt++) {
      attempts = attempt
      let parsed: any
      let rawCode: unknown
      if (localCode !== null) {
        const baseName = String(opts.codeFile || 'local-strategy').split('/').pop()!.replace(/\.(js|cjs|mjs|txt)$/i, '')
        parsed = { name: baseName, description: `Local strategy code from ${opts.codeFile}`, settingsPatch: null }
        rawCode = localCode
      } else {
        const prompt = promptStrategyGeneration({
          date,
          baselineMetrics: baseline.metrics,
          baselineHoldout: baseline.holdout,
          activeId,
          productCount: store.products.length,
          lessons,
          feedback: rejected.length ? rejected.slice(-2).join(' | ') : undefined
        })
        log(`Asking ${model} for a new strategy (attempt ${attempt}/2)…`)
        const res = await runOpencode(model, prompt, opts.timeoutMs ?? 240_000)
        usage = {
          promptTokens: usage.promptTokens + res.promptTokens,
          completionTokens: usage.completionTokens + res.completionTokens,
          costUsd: usage.costUsd + res.costUsd
        }
        if (!res.text) {
          rejected.push(`opencode returned no text${res.error ? `: ${res.error}` : ''}`)
          continue
        }
        parsed = extractJson(res.text)
        rawCode = parsed && (parsed.code || parsed.strategyCode || parsed.source)
        if (!parsed || typeof rawCode !== 'string') {
          rejected.push('response was not JSON with a "code" string')
          continue
        }
      }
      const code = stripCodeFences(String(rawCode))
      const compiled = compileStrategyModule(code, { filename: `${date}-candidate.js` })
      if (!compiled.ok) {
        rejected.push(`invalid code: ${compiled.error}`)
        log(`Rejected candidate: ${compiled.error}`)
        continue
      }
      let patch = compiled.summary.settingsPatch
      if (parsed.settingsPatch && typeof parsed.settingsPatch === 'object' && !patch) {
        const p = sanitizeSettingsPatch(parsed.settingsPatch)
        if (p) patch = p
      }
      const name = String(parsed.name || compiled.summary.meta.name || 'generated').slice(0, 60)
      const description = String(parsed.description || compiled.summary.meta.description || '').slice(0, 500)
      const scanTopN = Number(parsed.scanTopN ?? compiled.summary.scanTopN)
      const meta = { ...compiled.summary.meta, name, description, settingsPatch: patch, scanTopN: Number.isFinite(scanTopN) && scanTopN >= 1 ? Math.min(200, Math.round(scanTopN)) : undefined }
      try {
        const candidate = runStrategy(code, meta.settingsPatch, `${date}-candidate`)
        let activeRun: StrategyRunResult | null = null
        let comparedTo = activeId
        if (activeId !== BUILTIN_ID && activeEntry && activeId !== '__none__') {
          const activeCode = readCode(dir, activeEntry)
          if (activeCode) {
            try {
              activeRun = runStrategy(activeCode, activeEntry.settingsPatch, `${activeId}-active`)
            } catch {
              activeRun = null
            }
          }
          if (!activeRun) {
            comparedTo = BUILTIN_ID
          }
        }
        const activeMetrics = activeRun ? activeRun.metrics : baseline.metrics
        const activeHoldout = activeRun ? activeRun.holdout : baseline.holdout
        const eligibility = evaluateEligibility(candidate.metrics, activeMetrics, {
          comparedTo,
          candidateHoldout: candidate.holdout,
          activeHoldout
        })
        result = { code, meta, sourceHash: codeHash(code), candidate, activeRun, eligibility }
      } catch (e: any) {
        rejected.push(`candidate failed during benchmark: ${String(e?.message || e).slice(0, 240)}`)
        log(`Candidate failed during benchmark: ${e?.message || e}`)
      }
    }
    if (!result) throw new Error(`No valid strategy candidate generated for ${date}: ${rejected.join(' | ')}`)

    const id = uniqueId(dir, date, result.meta.name)
    const codeRel = writeStrategyCode(dir, id, result.code)
    const benchRel = benchPathFor(id)
    const meta = {
      id,
      name: result.meta.name,
      description: result.meta.description,
      generatedAt: new Date().toISOString(),
      date,
      model,
      codeHash: result.sourceHash,
      products: store.products.length,
      dates,
      settingsSource: result.candidate.settingsSource,
      notes: [
        'Benchmark: each day starts from the live day_stats starting equity where recorded (otherwise $200) and the day-start settings snapshot; flat fresh account per day, all tracked products, same fees/spread/approval model as replay.',
        'Compared to active strategy benchmarked on the same window/context.'
      ]
    }
    const candidateDays = toBenchDays(result.candidate.days)
    const baselineDays = toBenchDays(baseline.days)
    const bench: StrategyBench = {
      meta,
      days: candidateDays,
      metrics: result.candidate.metrics,
      holdout: result.candidate.holdout,
      equityCurve: equityCurveFromDays(candidateDays),
      baseline: {
        days: baselineDays,
        metrics: baseline.metrics,
        holdout: baseline.holdout,
        equityCurve: equityCurveFromDays(baselineDays)
      },
      comparedTo: result.activeRun
        ? { id: activeId, metrics: result.activeRun.metrics, holdout: result.activeRun.holdout }
        : undefined,
      eligibility: result.eligibility
    }
    writeStrategyBench(dir, id, bench)

    // Update built-in reference bench + entry from the same baseline run.
    const builtinBench: StrategyBench = {
      meta: {
        id: BUILTIN_ID,
        name: 'Built-in strategy',
        description: 'Production StrategyEngine driven by the current live settings.',
        generatedAt: new Date().toISOString(),
        date,
        codeHash: '',
        products: store.products.length,
        dates,
        settingsSource: baseline.settingsSource,
        notes: ['Built-in strategy re-benchmarked on the same days/day-start context as each generated candidate.']
      },
      days: baselineDays,
      metrics: baseline.metrics,
      holdout: baseline.holdout,
      equityCurve: equityCurveFromDays(baselineDays),
      baseline: {
        days: baselineDays,
        metrics: baseline.metrics,
        holdout: baseline.holdout,
        equityCurve: equityCurveFromDays(baselineDays)
      },
      eligibility: { eligible: false, reasons: ['Built-in strategy is the default fallback'] }
    }
    writeStrategyBench(dir, BUILTIN_ID, builtinBench)

    const entry: StrategyEntry = {
      id,
      name: result.meta.name,
      description: result.meta.description,
      date,
      createdAt: new Date().toISOString(),
      parentId: activeId,
      codeFile: codeRel,
      benchFile: benchRel,
      status: 'candidate',
      metrics: result.candidate.metrics,
      baselineMetrics: baseline.metrics,
      holdoutMetrics: result.candidate.holdout,
      baselineHoldoutMetrics: baseline.holdout,
      eligibility: result.eligibility,
      settingsPatch: result.meta.settingsPatch as any,
      scanTopN: result.meta.scanTopN
    }
    const builtinUpdated: StrategyEntry = {
      ...builtinEntry(false),
      benchFile: 'bench/builtin.json',
      metrics: baseline.metrics,
      baselineMetrics: baseline.metrics,
      holdoutMetrics: baseline.holdout,
      baselineHoldoutMetrics: baseline.holdout
    }
    const others = reg.entries.filter((e) => e.id !== BUILTIN_ID && e.id !== id)
    writeRegistry(dir, { activeId: reg.activeId || BUILTIN_ID, updatedAt: new Date().toISOString(), entries: [builtinUpdated, entry, ...others] })
    return {
      date,
      id,
      benchPath: join(dir, benchRel),
      codePath: join(dir, codeRel),
      entry,
      attempts,
      usage
    }
  } finally {
    db.close()
  }
}

export interface RebenchResult {
  baseline: StrategyMetrics
  entries: { id: string; eligibility: { eligible: boolean; reasons: string[] }; metrics?: StrategyMetrics; error?: string }[]
}

/**
 * Recompute the stored benchmarks (built-in baseline + every existing candidate) with the current
 * simulator/settings-history logic. Never changes `activeId` and never generates a new strategy.
 */
export async function rebenchmarkStoredStrategies(opts: { dir?: string; log?: (msg: string) => void } = {}): Promise<RebenchResult> {
  const log = opts.log || (() => {})
  const dir = opts.dir || strategiesDir()
  const reg = readRegistry(dir)
  const prodSettings = loadProdSettings(PROD_DB_PATH)
  const tradingFees = loadProdFees(PROD_DB_PATH)
  const db = new ReplayDb(REPLAY_DB_PATH)
  try {
    const nowSec = Math.floor(Date.now() / 1000)
    const dates = listCompletedBenchDays(db, nowSec)
    if (dates.length < 3) throw new Error('Not enough completed replay days to benchmark; run backfill first')
    const windows = buildDayWindows(dates, nowSec)
    const store = loadMarketStore(db, dayStartSec(dates[0]), nowSec + 86400)
    const history = buildSettingsHistory(PROD_DB_PATH, prodSettings)
    const prodStats = new Map(loadProdDayStats().map((s) => [s.date, s]))
    const capitalForDay = (date: string): number => {
      const st = prodStats.get(date)
      const eq = st?.startEquity
      return eq && Number.isFinite(eq) && eq > 0 ? Math.round(eq * 100) / 100 : 200
    }
    const run = (code: string | null, patch: Partial<Settings> | undefined, name: string): StrategyRunResult => {
      if (!code) {
        return runStrategyOnWindows({
          db,
          store,
          windows,
          fees: tradingFees,
          strategy: new StrategyEngine(),
          settingsForDay: (d) => history.at(d),
          capitalForDay,
          objectiveSettings: prodSettings,
          log
        })
      }
      const compiled = compileStrategyModule(code, { filename: `${name}.js` })
      if (!compiled.ok) throw new Error(compiled.error)
      return runStrategyOnWindows({
        db,
        store,
        windows,
        fees: tradingFees,
        strategy: compiled.strategy,
        patch: compiled.summary.settingsPatch || patch,
        settingsForDay: (d) => history.at(d),
        capitalForDay,
        objectiveSettings: prodSettings,
        log
      })
    }

    log(`Rebenchmarking built-in strategy across ${dates.length} days × ${store.products.length} tracked products…`)
    const baseline = run(null, undefined, 'builtin')
    const baselineDays = toBenchDays(baseline.days)
    const baselineCurve = equityCurveFromDays(baselineDays)
    const builtinBench: StrategyBench = {
      meta: {
        id: BUILTIN_ID,
        name: 'Built-in strategy',
        description: 'Production StrategyEngine benchmarked with the day-start settings history (audit log, legacy-normalized) and current entry/fee rules.',
        generatedAt: new Date().toISOString(),
        date: isoDateFromSec(nowSec),
        codeHash: '',
        products: store.products.length,
        dates,
        settingsSource: baseline.settingsSource,
        notes: [
          'Historical days use the settings in effect at UTC day start reconstructed from the audit_log settings.update history (legacy snapshots normalized: absent newer features stay disabled). Pre-live days fall back to current live settings.',
          'Each day starts from live day_stats.start_equity where recorded (otherwise $200) and a flat account; same strategy code/risk validation as live, 1m OHLC replay with spread proxy.'
        ]
      },
      days: baselineDays,
      metrics: baseline.metrics,
      holdout: baseline.holdout,
      equityCurve: baselineCurve,
      baseline: { days: baselineDays, metrics: baseline.metrics, holdout: baseline.holdout, equityCurve: baselineCurve },
      eligibility: { eligible: false, reasons: ['Built-in strategy is the default fallback'] }
    }
    writeStrategyBench(dir, BUILTIN_ID, builtinBench)

    const entries: StrategyEntry[] = []
    const summaries: RebenchResult['entries'] = []
    for (const entry of reg.entries) {
      if (entry.id === BUILTIN_ID) {
        const builtinUpdated: StrategyEntry = {
          ...builtinEntry(false),
          benchFile: 'bench/builtin.json',
          metrics: baseline.metrics,
          baselineMetrics: baseline.metrics,
          holdoutMetrics: baseline.holdout,
          baselineHoldoutMetrics: baseline.holdout,
          eligibility: { eligible: false, reasons: ['Built-in strategy is the default fallback'] }
        }
        entries.push(builtinUpdated)
        summaries.push({ id: BUILTIN_ID, eligibility: builtinUpdated.eligibility, metrics: baseline.metrics })
        continue
      }
      try {
        const code = readFileSync(join(dir, entry.codeFile), 'utf8')
        log(`Rebenchmarking ${entry.id}…`)
        const candidate = run(code, entry.settingsPatch, entry.id)
        const eligibility = evaluateEligibility(candidate.metrics, baseline.metrics, {
          comparedTo: BUILTIN_ID,
          candidateHoldout: candidate.holdout,
          activeHoldout: baseline.holdout
        })
        const candidateDays = toBenchDays(candidate.days)
        const bench: StrategyBench = {
          meta: {
            id: entry.id,
            name: entry.name,
            description: entry.description,
            generatedAt: new Date().toISOString(),
            date: entry.date,
            codeHash: codeHash(code),
            products: store.products.length,
            dates,
            settingsSource: candidate.settingsSource,
            notes: [
              'Rebenchmarked with day-start settings history from the live audit log (legacy snapshots normalized) and current entry/fee rules.',
              'Each day starts from live day_stats.start_equity where recorded (otherwise $200) and a flat account; built-in baseline benchmarked on the same window/context.'
            ]
          },
          days: candidateDays,
          metrics: candidate.metrics,
          holdout: candidate.holdout,
          equityCurve: equityCurveFromDays(candidateDays),
          baseline: { days: baselineDays, metrics: baseline.metrics, holdout: baseline.holdout, equityCurve: baselineCurve },
          eligibility
        }
        writeStrategyBench(dir, entry.id, bench)
        const updated: StrategyEntry = {
          ...entry,
          metrics: candidate.metrics,
          baselineMetrics: baseline.metrics,
          holdoutMetrics: candidate.holdout,
          baselineHoldoutMetrics: baseline.holdout,
          eligibility,
          error: undefined
        }
        entries.push(updated)
        summaries.push({ id: entry.id, eligibility, metrics: candidate.metrics })
      } catch (e: any) {
        const err = String(e?.message || e)
        const eligibility = { eligible: false, reasons: [`Rebenchmark failed: ${err}`] }
        entries.push({ ...entry, eligibility, error: err })
        summaries.push({ id: entry.id, eligibility, error: err })
      }
    }
    // Preserve activeId strictly: this operation never activates anything.
    writeRegistry(dir, { activeId: reg.activeId || BUILTIN_ID, updatedAt: new Date().toISOString(), entries })
    return { baseline: baseline.metrics, entries: summaries }
  } finally {
    db.close()
  }
}
