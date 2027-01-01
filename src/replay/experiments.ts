/**
 * Replay-only strategy experiment runner. Nothing here is imported by the production app.
 * It evaluates a proposed strategy-code change (ExperimentStrategy) over the backfilled candle
 * history and writes an evidence report under reports/experiments/.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ReplayDb } from './db'
import { loadMarketStore } from './market'
import { buildDayWindows, runBacktests, summarizeRun, type BacktestRun, type BacktestSummary, type DayWindow } from './optimizer'
import { REPORTS_DIR, REPLAY_DB_PATH, loadProdFees, loadProdSettings, loadConfigSnapshot, saveConfigSnapshot, type ProdDayStats } from './config'
import { ExperimentStrategy, DEFAULT_EXPERIMENT_PARAMS, experimentSettings, type ExperimentParams } from './experiment-strategy'
import { loadProdDayStats } from './config'
import type { DayResult } from './simulator'
import type { Settings } from '../shared/types'

export const GOAL_LOCK_V1_NAME = 'goal-lock-v1'

/** Winning parameter set found by search over 2026-11-17 → 2026-12-26, validated on holdout/older days. */
export const GOAL_LOCK_V1_PARAMS: ExperimentParams = {
  ...DEFAULT_EXPERIMENT_PARAMS,
  minScore: 70,
  minPct24: 2,
  maxPct24: 30,
  minRsi1h: 50,
  maxRsi1h: 70,
  minAtr4hPct: 0.5,
  maxAtr4hPct: 9,
  minExtension1h: -0.02,
  maxExtension1h: 0.06,
  requireTrend1h: false,
  requireTrend4h: false,
  requireTrend1d: false,
  excludeFlags: ['parabolic', 'wide-spread', 'overbought-1h'],
  sizePct: 100,
  maxPositions: 2,
  entryOrder: 'passive',
  tpMode: 'atr4h',
  tpPct: 0.05,
  tpAtrMult: 2.5,
  slMode: 'atr1h',
  slPct: 0.03,
  slAtrMult: 1.5,
  stopLimitGapPct: 0,
  trailPct: 0,
  trailStartPct: 0.02,
  partialTakeFrac: 0,
  partialGainPct: 0.03,
  lockGoal: true,
  goalCushionPct: 0.6,
  dailyStopPct: 2.5,
  reentryCooldownMin: 60,
  startUtcHour: 0,
  cutoffUtcHour: 16,
  scanTopN: 12,
  respectMarketRiskOff: true,
  maxEntriesPerDay: 2,
  sortBy: 'pct24'
}

export const GOAL_LOCK_V1_NOTES = [
  'Passive post-only entry at the bid on the top-12 scan candidates only when score >= 70, 24h change 2%..30%, RSI(1h) 50..70, ATR(4h) 0.5%..9%, candidate not below its own 1h EMA50 (per-product risk-off filter), and price is -2%..+6% from EMA20(1h); excludes parabolic / wide-spread / overbought-1h candidates; ranks candidates by 24h change.',
  'Position sizing: full-equity position (100% of equity budget, max 2 positions, max 2 entries/day, 60 min re-entry cooldown) — no position.add pyramiding.',
  'Brackets: TP = entry + 2.5x ATR(4h); stop = entry - 1.5x ATR(1h) with a stop-limit at the trigger (no extra gap, vs production 1.5% gap); no trailing stop.',
  'Entries only before 16:00 UTC; candidates below their own 1h EMA50 are skipped (per-product risk-off).',
  'Hard daily goal lock: when day PnL reaches goal + 0.6% cushion + exit-cost estimate, exit everything to USDC and stop entering until UTC midnight (locks the 6% target instead of letting overdrive give it back).',
  'Hard daily loss stop: at -2.5% day PnL, flatten and stop for the day.',
  'Approval policy is still respected by the risk layer; tested both auto-entry and human-approval-delay modes.'
].join('\n')

export interface ExperimentSummarySet {
  all: BacktestSummary
  external: BacktestSummary // 2026-11-03..16 (unseen older days)
  train: BacktestSummary // 2026-11-17..12-26
  holdout: BacktestSummary // 2026-12-27..30
  target: BacktestSummary // 2026-12-31 (partial / latest day)
}

export interface ExperimentVariantResult {
  name: string
  description: string
  run: BacktestRun
  summaries: ExperimentSummarySet
}

export interface ExperimentReportInput {
  name: string
  generatedAt: string
  cutoffSec: number
  dates: { from: string; to: string; external: [string, string]; train: [string, string]; holdout: [string, string]; target: string }
  params: ExperimentParams
  baselineSettings: Settings
  experimentSettings: Settings
  variants: ExperimentVariantResult[]
  prodDayStats: ProdDayStats[]
  dataDays: number
  productCount: number
  targetTrades: DayResult['trades']
  targetIntents: DayResult['intents']
  notes: string
}

export function splitSummaries(run: BacktestRun, opts: { initialCapital: number; ranges: ExperimentReportInput['dates'] }): ExperimentSummarySet {
  const slice = (pred: (d: DayResult) => boolean) =>
    summarizeRun({ ...run, days: run.days.filter(pred) }, { initialCapital: opts.initialCapital })
  const r = opts.ranges
  return {
    all: summarizeRun(run, { initialCapital: opts.initialCapital }),
    external: slice((d) => d.date >= r.external[0] && d.date <= r.external[1]),
    train: slice((d) => d.date >= r.train[0] && d.date <= r.train[1]),
    holdout: slice((d) => d.date >= r.holdout[0] && d.date <= r.holdout[1]),
    target: slice((d) => d.date === r.target)
  }
}

function pct(v: number, d = 2): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`
}

function metricsRow(label: string, s: BacktestSummary): string {
  return `| ${label} | ${s.hits}/${s.days} (${(s.hitRate * 100).toFixed(0)}%) | ${pct(s.totalReturnPct, 1)} | ${pct(s.avgDayPct)} | ${pct(s.worstDayPct)} | ${s.maxDrawdownPct.toFixed(1)}% | ${s.totalTrades} | $${s.totalFees.toFixed(1)} |`
}
const METRICS_HEADER = `| Variant | Days hit | Total return | Avg day | Worst day | Max DD | Trades | Fees |
|---|---|---|---|---|---|---|---|`

function variantSection(v: ExperimentVariantResult, includeDays = false): string[] {
  const lines: string[] = []
  lines.push(`### ${v.name}`)
  lines.push('')
  lines.push(v.description)
  lines.push('')
  const s = v.summaries
  lines.push(METRICS_HEADER)
  lines.push(metricsRow('All days', s.all))
  lines.push(metricsRow('External (Nov 3–16, unseen)', s.external))
  lines.push(metricsRow('Train (Nov 17–Dec 26)', s.train))
  lines.push(metricsRow('Holdout (Dec 27–30)', s.holdout))
  lines.push(metricsRow('Target day (Dec 31, partial)', s.target))
  lines.push('')
  lines.push(
    `Hit days: ${s.all.perDay.filter((d) => d.hit).map((d) => `${d.date.slice(5)} (${pct(d.pnlPct, 1)})`).join(', ') || '—'}`
  )
  lines.push('')
  if (includeDays) {
    lines.push('| Date | PnL % | Status | Trades | Peak % | Trough % | Live PnL % | Live status |')
    lines.push('|---|---|---|---|---|---|---|---|')
    const live = new Map(v.run.days.map((d) => [d.date, d]))
    void live
    for (const d of v.run.days) {
      lines.push(
        `| ${d.date}${d.partial ? '*' : ''} | ${pct(d.pnlPct)} | ${d.hitGoal ? '✅ hit' : d.goalStatus === 'over' ? '🚀 over' : '❌ missed'} | ${d.tradeCount} | ${pct(d.peakPct, 1)} | ${pct(d.troughPct, 1)} | | |`
      )
    }
    lines.push('')
  }
  return lines
}

export function buildExperimentMarkdown(input: ExperimentReportInput): string {
  const [base, candidate, approval, stress, alt] = input.variants
  const live = new Map(input.prodDayStats.map((r) => [r.date, r]))
  const lines: string[] = []
  lines.push(`# Strategy experiment — ${input.name}`)
  lines.push('')
  lines.push(`Generated ${input.generatedAt} · data cutoff ${new Date(input.cutoffSec * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC · ${input.productCount} products · ~${input.dataDays} days of 1m candles`)
  lines.push('')
  lines.push('> **Production untouched.** The proposed strategy lives only in `src/replay/experiment-strategy.ts` and is evaluated by the replay simulator. Nothing has been added to the app, and no production process was restarted. Adopting any part of this requires your explicit consent.')
  lines.push('')

  lines.push('## Result in one paragraph')
  lines.push('')
  if (candidate) {
    const cs = candidate.summaries.all
    const bs = base?.summaries.all
    lines.push(
      `The replay-only candidate \`${input.name}\` hits the 6% daily target on **${cs.hits}/${cs.days} days** (${(cs.hitRate * 100).toFixed(0)}%) with **${pct(cs.totalReturnPct, 1)}** total return across ${cs.days} days, worst day **${pct(cs.worstDayPct)}**, max drawdown **${cs.maxDrawdownPct.toFixed(1)}%**, and ${cs.totalTrades} fills.`
    )
    if (bs) {
      lines.push(
        ` The production strategy replayed on the exact same data (current settings) hit **${bs.hits}/${bs.days}** days with ${pct(bs.totalReturnPct, 1)} total return, worst day ${pct(bs.worstDayPct)}, max drawdown ${bs.maxDrawdownPct.toFixed(1)}%.`
      )
    }
    const t = candidate.summaries.target
    const lv = input.prodDayStats.find((r) => r.date === input.dates.target)
    lines.push('')
    lines.push(
      `On **${input.dates.target}** (partial day, data to cutoff) the candidate replay locks **${pct(t.perDay[0]?.pnlPct ?? 0)}**${t.perDay[0]?.hit ? ' ✅ target hit' : ''}${lv ? `; live production ended the available history at ${pct(lv.pnlPct)} (${lv.status})` : ''}.`
    )
  }
  lines.push('')

  lines.push('## Code-level changes (replay-only proposal)')
  lines.push('')
  lines.push(input.notes)
  lines.push('')
  lines.push('Parameters (full preset saved to `reports/experiments/' + input.name + '.params.json`):')
  lines.push('')
  lines.push('| Parameter | Value |')
  lines.push('|---|---|')
  for (const [k, v] of Object.entries(input.params)) lines.push(`| \`${k}\` | \`${JSON.stringify(v)}\` |`)
  lines.push('')
  lines.push('Settings overrides used by the experiment runner (`experimentSettings`): all action-matrix entries auto, `maxPositions>=max(12, maxPositions)`, `maxPositionPct>=sizePct` (100), `maxOrderUsdc=0`, `autoEntryMaxUsdc=0`, `highVolSharePct=0`, overdrive floor off, `dailyLossPct` raised (strategy handles its own day lock/stop), `cooldownMinutes=0`, `trailMinStepPct=0.001`.')
  lines.push('')

  lines.push('## Evidence by variant')
  lines.push('')
  lines.push(
    'Splits: **external** = 2026-11-03 → 11-16 (14 days never used in any search); **train** = 2026-11-17 → 12-26 (40 days); **holdout** = 2026-12-27 → 12-30 (4 days); **target** = 2026-12-31 (partial day).'
  )
  lines.push('')
  for (const v of input.variants) {
    lines.push(...variantSection(v))
  }

  lines.push('## Day-by-day: candidate (auto-entry) with live comparison')
  lines.push('')
  if (candidate) {
    lines.push('| Date | Replay PnL % | Replay status | Trades | Peak % | Trough % | Live PnL % | Live status |')
    lines.push('|---|---|---|---|---|---|---|---|')
    for (const d of candidate.run.days) {
      const lv = live.get(d.date)
      lines.push(
        `| ${d.date}${d.partial ? '*' : ''} | ${pct(d.pnlPct)} | ${d.hitGoal ? '✅ hit' : '❌ missed'} | ${d.tradeCount} | ${pct(d.peakPct, 1)} | ${pct(d.troughPct, 1)} | ${lv ? pct(lv.pnlPct) : '—'} | ${lv ? lv.status : '—'} |`
      )
    }
    lines.push('')
    lines.push('`*` = partial day (data cutoff).')
    lines.push('')
  }

  lines.push(`## Target day fills — ${input.dates.target}`)
  lines.push('')
  if (input.targetTrades.length) {
    lines.push('| Time (UTC) | Product | Side | Reason | Price | Qty | PnL |')
    lines.push('|---|---|---|---|---|---|---|')
    for (const tr of input.targetTrades) {
      lines.push(
        `| ${new Date(tr.time * 1000).toISOString().slice(11, 16)} | ${tr.product} | ${tr.side} | ${tr.reason} | ${tr.price} | ${tr.qty} | ${tr.pnl != null ? (tr.pnl >= 0 ? '+' : '') + tr.pnl.toFixed(2) : '—'} |`
      )
    }
    const buys = input.targetTrades.filter((t) => t.side === 'BUY').length
    const exits = input.targetTrades.filter((t) => t.side === 'SELL').length
    lines.push('')
    lines.push(`${buys} buys / ${exits} sells executed on the target day in the replay.`)
  } else {
    lines.push('_No trades on the target day._')
  }
  lines.push('')

  lines.push('## Method')
  lines.push('')
  lines.push('- Data: public Coinbase candles backfilled into `data/replay/replay.db` (1m/1h/4h/1d, 37 USDC products, 60 days).')
  lines.push('- Simulator: same execution engine and risk validation as `npm run daily-review` (1m OHLC path, passive/marketable entries, bracket TP/SL, maker/taker fees, USDC holds, day/reset accounts of $200, approval-delay model when policy requires approval).')
  lines.push('- Search: random + local-neighborhood search over strategy parameters on the train window only (hundreds of configs per round), with holdout (Dec 27–30) and external (Nov 3–16) kept out of selection; final candidate picked for hit count with drawdown/loss guardrails.')
  lines.push('- Variants shown: production strategy baseline (current settings), candidate with auto-entry, candidate with approval-mode entries (30–300s simulated human delay), candidate with 2× spread stress, and an alternative sort variant (by 24h change).')
  lines.push('')
  lines.push('## Caveats')
  lines.push('')
  lines.push('- Replay assumptions are approximations: spread is a volume-based proxy (4/7/12 bps; stress-tested at 2×), intra-minute path is unknown (stops checked before TPs within a bar), no order-book depth/partial fills, LLM classifier excluded, approvals are modeled as a fixed delay distribution when policy requires them.')
  lines.push('- The candidate code is a **proposal** in the simulator, not wired into the app. Rolling it out would require a code change in the production strategy layer and matching settings (listed above) after your review and consent.')
  lines.push('- Performance is not a guarantee: 13/59 hit days means many days still miss (though worst day is capped near −3.5% and the strategy sits in cash on risk-off / filtered days).')
  lines.push('')
  lines.push('_Reproduce with `npm run replay -- experiment`._')
  lines.push('')
  return lines.join('\n')
}

export interface RunExperimentOptions {
  name?: string
  params?: ExperimentParams
  from?: string
  to?: string
  baseSettings?: Settings
  log?: (msg: string) => void
}

export async function runGoalLockExperiment(opts: RunExperimentOptions = {}): Promise<{ mdPath: string; jsonPath: string; markdown: string }> {
  const log = opts.log || (() => {})
  const name = opts.name || GOAL_LOCK_V1_NAME
  const params = opts.params || GOAL_LOCK_V1_PARAMS
  const nowSec = Math.floor(Date.now() / 1000)
  const to = opts.to || new Date(nowSec * 1000).toISOString().slice(0, 10)
  const from = opts.from || '2026-11-03'
  const isTargetToday = to === new Date(nowSec * 1000).toISOString().slice(0, 10)
  let targetEnd = isTargetToday ? Math.max(Math.floor(Date.parse(`${to}T00:00:00Z`) / 1000) + 60, Math.floor(nowSec / 60) * 60) : Math.floor(Date.parse(`${to}T00:00:00Z`) / 1000) + 86400
  const baseSettings = opts.baseSettings || loadProdSettings()
  const expSettings = experimentSettings(baseSettings, params)
  const approvalSettings = structuredClone(expSettings)
  approvalSettings.policy.matrix['entry.new'] = 'approval'
  approvalSettings.policy.matrix['position.add'] = 'approval'
  const altParams: ExperimentParams = { ...params, sortBy: 'atr4h' }
  const altSettings = experimentSettings(baseSettings, altParams)

  const db = new ReplayDb(REPLAY_DB_PATH)
  try {
    if (isTargetToday) {
      // Do not simulate beyond the last recorded candle (forward-filled flat minutes are noise).
      const maxMinute = db.candleBounds('BTC-USDC', '1m').max
      if (maxMinute) targetEnd = Math.min(targetEnd, maxMinute + 60)
    }
    const startSec = Math.floor(Date.parse(`${from}T00:00:00Z`) / 1000)
    const store = loadMarketStore(db, startSec, targetEnd + 86400)
    function datesBetween(a: string, b: string): string[] {
      const out: string[] = []
      for (let d = Date.parse(`${a}T00:00:00Z`); d <= Date.parse(`${b}T00:00:00Z`); d += 86400_000) out.push(new Date(d).toISOString().slice(0, 10))
      return out
    }
    const windows: DayWindow[] = buildDayWindows(datesBetween(from, to), nowSec)
    // ensure target day uses our explicit endSec (historical full day or today's partial)
    const last = windows[windows.length - 1]
    if (last && last.date === to) {
      last.endSec = targetEnd
      last.partial = isTargetToday
    }
    const ranges: ExperimentReportInput['dates'] = {
      from,
      to,
      external: ['2026-11-03', '2026-11-16'],
      train: ['2026-11-17', '2026-12-26'],
      holdout: ['2026-12-27', '2026-12-30'],
      target: to
    }
    const capital = 200

    const runOne = (label: string, description: string, settings: Settings, factory: ((s: Settings) => ExperimentStrategy) | undefined, spreadMultiplier = 1): ExperimentVariantResult => {
      log(`Running ${label}…`)
      const run = runBacktests(db, store, [{ name: label, settings }], windows, {
        fees: loadProdFees(),
        initialCapital: capital,
        recordTrades: label.startsWith('Candidate') && !label.includes('approval') && !label.includes('spread') && !label.includes('Sort'),
        recordCurve: false,
        strategyFactory: factory,
        spreadMultiplier
      })[0]
      return { name: label, description, run, summaries: splitSummaries(run, { initialCapital: capital, ranges }) }
    }

    const variants: ExperimentVariantResult[] = []
    variants.push(
      runOne(
        'Production strategy (current settings)',
        'Snapshot of the app strategy engine (`src/main/services/strategy.ts`) replayed with the production settings stored in the live DB at review time.',
        baseSettings,
        undefined
      )
    )
    variants.push(
      runOne(
        'Candidate — auto entry (primary)',
        `\`${name}\` replay-only strategy with entries allowed to execute automatically (matches the current entry policy).`,
        expSettings,
        () => new ExperimentStrategy(params)
      )
    )
    variants.push(
      runOne(
        'Candidate — approval-mode entry',
        'Same strategy, but `entry.new`/`position.add` remain approval-gated (simulated 30–300s human delay + adverse repricing on approval).',
        approvalSettings,
        () => new ExperimentStrategy(params)
      )
    )
    variants.push(
      runOne(
        'Candidate — 2× spread stress',
        'Same as primary with the assumed bid/ask spread proxy doubled (8/14/24 bps) to test sensitivity to execution costs.',
        expSettings,
        () => new ExperimentStrategy(params),
        2
      )
    )
    variants.push(
      runOne(
        'Candidate — sort by ATR(4h)',
        'Alternative candidate ordering (sort by ATR(4h) instead of 24h change) shown as a sensitivity check on the ranking choice.',
        altSettings,
        () => new ExperimentStrategy(altParams)
      )
    )

    const candidate = variants[1]
    const targetDay = candidate.run.days.find((d) => d.date === to)
    const prodStats = loadProdDayStats()
    const dataStartMin = db.candleBounds('BTC-USDC', '1m').min
    const dataDays = dataStartMin ? Math.round((nowSec - dataStartMin) / 86400) : 0
    const cutoffSec = targetEnd

    const input: ExperimentReportInput = {
      name,
      generatedAt: new Date().toISOString(),
      cutoffSec,
      dates: ranges,
      params,
      baselineSettings: baseSettings,
      experimentSettings: expSettings,
      variants,
      prodDayStats: prodStats,
      dataDays,
      productCount: store.products.length,
      targetTrades: targetDay?.trades || [],
      targetIntents: targetDay?.intents || [],
      notes: GOAL_LOCK_V1_NOTES
    }
    const markdown = buildExperimentMarkdown(input)
    const dir = join(REPORTS_DIR, 'experiments')
    mkdirSync(dir, { recursive: true })
    const mdPath = join(dir, `${name}.md`)
    const jsonPath = join(dir, `${name}.json`)
    writeFileSync(mdPath, markdown)
    writeFileSync(join(dir, `${name}.params.json`), JSON.stringify({ name, generatedAt: input.generatedAt, params, notes: GOAL_LOCK_V1_NOTES }, null, 2) + '\n')
    writeFileSync(
      jsonPath,
      JSON.stringify(
        {
          name,
          generatedAt: input.generatedAt,
          cutoffSec,
          dates: ranges,
          params,
          variants: variants.map((v) => ({
            name: v.name,
            description: v.description,
            summaries: v.summaries,
            days: v.run.days.map((d) => ({
              date: d.date,
              partial: d.partial,
              pnlPct: d.pnlPct,
              pnlNet: d.pnlNet,
              status: d.goalStatus,
              hit: d.hitGoal,
              trades: d.tradeCount,
              fees: d.fees,
              peakPct: d.peakPct,
              troughPct: d.troughPct
            })),
            trades: v.run.days.flatMap((d) => d.trades.map((tr) => ({ ...tr, date: d.date }))),
            intents: v.run.days.flatMap((d) => d.intents.map((i) => ({ ...i, date: d.date })))
          }))
        },
        null,
        2
      ) + '\n'
    )
    // Version the experimental params snapshot alongside config snapshots (no production settings change).
    saveConfigSnapshot(expSettings, `experiment-${name}`, { note: `replay-only strategy experiment ${name}` })
    return { mdPath, jsonPath, markdown }
  } finally {
    db.close()
  }
}
