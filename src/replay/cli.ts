import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ReplayDb } from './db'
import { backfillHistory } from './fetch'
import { loadMarketStore } from './market'
import { ReplaySim } from './simulator'
import { buildDayWindows, isoDateFromSec, runBacktests, summarizeRun, dayStartSec, type DayWindow } from './optimizer'
import { addDays, loadSettingsFromArg, openReplayDb, runDailyReview } from './daily'
import { runGoalLockExperiment } from './experiments'
import { generateDailyLesson, learningsDir } from './learnings'
import { generateDailyStrategy, rebenchmarkStoredStrategies } from './strategies'
import { formatLabResult, loadLabCandidateFile, runStrategyLab } from './strategy-lab'
import {
  REPLAY_DB_PATH,
  REPORTS_DIR,
  diffSettings,
  hashSettings,
  listConfigs,
  loadConfigSnapshot,
  loadProdFees,
  loadProdSettings
} from './config'

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | boolean>; rest: string[] } {
  const cmd = argv[0] || 'help'
  const flags: Record<string, string | boolean> = {}
  const rest: string[] = []
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i++
      } else flags[key] = true
    } else rest.push(a)
  }
  return { cmd, flags, rest }
}

function num(flags: Record<string, string | boolean>, key: string, def: number): number {
  const v = flags[key]
  if (v === undefined || v === true) return def
  const n = Number(v)
  return Number.isFinite(n) ? n : def
}

function bool(flags: Record<string, string | boolean>, key: string, def: boolean): boolean {
  if (!(key in flags)) return def
  const v = flags[key]
  if (v === false || v === 'false' || v === '0') return false
  return true
}

function log(msg: string): void {
  process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${msg}\n`)
}

async function cmdBackfill(flags: Record<string, string | boolean>): Promise<void> {
  const db = new ReplayDb(REPLAY_DB_PATH)
  try {
    await backfillHistory(db, {
      days: num(flags, 'days', 60),
      productLimit: num(flags, 'products', 50),
      extraProducts: typeof flags.extra === 'string' ? flags.extra.split(',') : [],
      concurrency: num(flags, 'concurrency', 4),
      log
    })
  } finally {
    db.close()
  }
}

async function cmdReplay(flags: Record<string, string | boolean>): Promise<void> {
  const db = openReplayDb()
  try {
    const nowSec = Math.floor(Date.now() / 1000)
    const settings = loadSettingsFromArg(typeof flags.settings === 'string' ? flags.settings : 'prod')
    const capital = num(flags, 'capital', 200)
    let dates: string[]
    if (typeof flags.dates === 'string') dates = flags.dates.split(',').map((s) => s.trim()).filter(Boolean)
    else if (typeof flags.date === 'string') dates = [flags.date]
    else if (typeof flags.from === 'string' && typeof flags.to === 'string') {
      dates = []
      for (let d = flags.from; d <= flags.to; d = addDays(d, 1)) dates.push(d)
    } else {
      const n = num(flags, 'days', 1)
      dates = []
      for (let i = n - 1; i >= 0; i--) dates.push(addDays(isoDateFromSec(nowSec), -i))
    }
    const first = dayStartSec(dates[0])
    const store = loadMarketStore(db, first, nowSec + 86400)
    const windows: DayWindow[] = buildDayWindows(dates, nowSec)
    const run = runBacktests(db, store, [{ name: 'replay', settings }], windows, {
      fees: loadProdFees(),
      initialCapital: capital,
      recordTrades: true,
      recordCurve: true,
      log
    })[0]
    const summary = summarizeRun(run, { initialCapital: capital })
    console.log(`\nConfig ${hashSettings(settings)} · capital $${capital} · ${dates.length} day(s)`)
    console.log('| Date | Start | End | PnL | PnL % | Status | Trades | Fees | Peak % | Trough % |')
    console.log('|---|---|---|---|---|---|---|---|---|---|')
    for (const d of run.days) {
      console.log(
        `| ${d.date}${d.partial ? '*' : ''} | $${d.startEquity.toFixed(2)} | $${d.endEquity.toFixed(2)} | ${d.pnlNet >= 0 ? '+' : ''}$${d.pnlNet.toFixed(2)} | ${d.pnlPct >= 0 ? '+' : ''}${d.pnlPct.toFixed(2)}% | ${d.goalStatus} | ${d.tradeCount} | $${d.fees.toFixed(2)} | ${d.peakPct.toFixed(1)}% | ${d.troughPct.toFixed(1)}% |`
      )
    }
    console.log(
      `\nHits ${summary.hits}/${summary.days} · total return ${summary.totalReturnPct.toFixed(2)}% · worst day ${summary.worstDayPct.toFixed(2)}% · max DD ${summary.maxDrawdownPct.toFixed(1)}% · trades ${summary.totalTrades}`
    )
    if (bool(flags, 'verbose', false)) {
      for (const d of run.days) {
        console.log(`\n--- ${d.date} fills ---`)
        for (const t of d.trades) {
          console.log(
            `${new Date(t.time * 1000).toISOString().slice(11, 16)} ${t.product} ${t.side} ${t.reason} @ ${t.price} qty ${t.qty}${t.pnl != null ? ` pnl ${t.pnl.toFixed(2)}` : ''}`
          )
        }
        const blocked = d.intents.filter((i) => !i.ok)
        if (blocked.length) {
          console.log(`blocked intents: ${blocked.length} (showing first 5)`)
          for (const b of blocked.slice(0, 5)) console.log(`  ${b.kind} ${b.product || ''} — ${b.detail}`)
        }
      }
    }
    if (typeof flags.out === 'string') {
      writeFileSync(flags.out, JSON.stringify({ summary, days: run.days }, null, 2) + '\n')
      console.log(`Wrote ${flags.out}`)
    }
  } finally {
    db.close()
  }
}

async function cmdDailyReview(flags: Record<string, string | boolean>): Promise<void> {
  const res = await runDailyReview({
    date: typeof flags.date === 'string' ? flags.date : undefined,
    evalDays: num(flags, 'eval-days', 14),
    holdout: num(flags, 'holdout', 4),
    maxEvals: num(flags, 'max-evals', 500),
    maxPasses: num(flags, 'max-passes', 4),
    capital: num(flags, 'capital', 200),
    backfillDays: num(flags, 'backfill-days', 60),
    products: num(flags, 'products', 50),
    fetch: flags['no-fetch'] ? false : bool(flags, 'fetch', true),
    optimize: bool(flags, 'optimize', true),
    settings: typeof flags.settings === 'string' ? flags.settings : 'prod',
    log
  })
  console.log(`\nBaseline: ${res.baselineSummary.hits}/${res.baselineSummary.days} days hit · return ${res.baselineSummary.totalReturnPct.toFixed(1)}% · worst ${res.baselineSummary.worstDayPct.toFixed(1)}% · maxDD ${res.baselineSummary.maxDrawdownPct.toFixed(1)}%`)
  if (res.bestSummary) {
    console.log(`Recommended: ${res.bestSummary.hits}/${res.bestSummary.days} days hit · return ${res.bestSummary.totalReturnPct.toFixed(1)}% · worst ${res.bestSummary.worstDayPct.toFixed(1)}% · maxDD ${res.bestSummary.maxDrawdownPct.toFixed(1)}%`)
    for (const c of res.changes) console.log(`  - ${c.path}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`)
  } else {
    console.log('No config change improved the objective.')
  }
  console.log(`Configs evaluated: ${res.evalCount}`)
  console.log(`Report: ${res.mdPath}\n        ${res.jsonPath}`)
}

function cmdConfigs(argv: string[], flags: Record<string, string | boolean>): void {
  const sub = argv[1] || 'list'
  if (sub === 'list') {
    const list = listConfigs()
    if (!list.length) {
      console.log('No config snapshots yet.')
      return
    }
    for (const c of list) console.log(`${c.createdAt}  ${c.label.padEnd(11)} ${c.hash}  ${c.id}${c.note ? `  — ${c.note}` : ''}`)
    return
  }
  const id = argv[2]
  if (!id) throw new Error('usage: configs show <id|hash>')
  const snap = loadConfigSnapshot(id)
  if (!snap) throw new Error(`config snapshot not found: ${id}`)
  if (sub === 'show') {
    console.log(JSON.stringify(snap, null, 2))
    return
  }
  if (sub === 'diff') {
    const otherArg = argv[3]
    const other = otherArg === 'prod' || !otherArg ? loadProdSettings() : loadConfigSnapshot(otherArg)?.settings
    if (!other) throw new Error(`config not found: ${otherArg}`)
    const a = otherArg === 'prod' || !otherArg ? snap.settings : other
    const b = otherArg === 'prod' || !otherArg ? other : snap.settings
    for (const c of diffSettings(a, b)) console.log(`${c.path}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`)
    return
  }
  throw new Error(`unknown configs subcommand: ${sub}`)
}

async function cmdLearnings(flags: Record<string, string | boolean>): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000)
  // Default to the UTC day that just closed (the scheduled job runs hourly until it succeeds).
  const date = typeof flags.date === 'string' ? flags.date : addDays(isoDateFromSec(nowSec), -1)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid --date (expected YYYY-MM-DD): ${date}`)
  const res = await generateDailyLesson({
    date,
    dir: typeof flags.dir === 'string' ? flags.dir : undefined,
    model: typeof flags.model === 'string' ? flags.model : undefined,
    prodDbPath: typeof flags['prod-db'] === 'string' ? flags['prod-db'] : undefined,
    dryRun: bool(flags, 'dry-run', false),
    force: bool(flags, 'force', false),
    log
  })
  if (res.dryRun) {
    console.log(res.prompt)
    return
  }
  if (res.skipped) {
    console.log(`Lesson for ${date} already exists: ${res.path}`)
    return
  }
  const lesson = res.lesson!
  console.log(`\nLesson ${date}: [${lesson.key}] ${lesson.title}`)
  console.log(lesson.summary)
  console.log(`File: ${res.path}`)
  console.log(`Attempts: ${res.attempts}${res.usage ? ` · tokens ${res.usage.promptTokens}/${res.usage.completionTokens} · cost $${res.usage.costUsd.toFixed(4)}` : ''}`)
}

async function cmdStrategies(flags: Record<string, string | boolean>): Promise<void> {
  if (bool(flags, 'rebench', false)) {
    const out = await rebenchmarkStoredStrategies({
      dir: typeof flags.dir === 'string' ? flags.dir : undefined,
      log
    })
    const b = out.baseline
    console.log(`\nBuilt-in baseline: ${b.hits}/${b.days} hits · return ${b.totalReturnPct.toFixed(1)}% · avg ${b.avgDayPct.toFixed(2)}% · worst ${b.worstDayPct.toFixed(1)}% · maxDD ${b.maxDrawdownPct.toFixed(1)}% · trades ${b.totalTrades} · fees $${b.totalFees.toFixed(1)}`)
    for (const e of out.entries) {
      console.log(`- ${e.id}: ${e.eligibility.eligible ? 'ELIGIBLE' : 'not eligible'}${e.eligibility.reasons.length ? ` — ${e.eligibility.reasons.join('; ')}` : ''}${e.metrics ? ` · ${e.metrics.hits}/${e.metrics.days} hits · ${e.metrics.totalReturnPct.toFixed(1)}%` : ''}`)
    }
    return
  }
  const nowSec = Math.floor(Date.now() / 1000)
  const date = typeof flags.date === 'string' ? flags.date : isoDateFromSec(nowSec)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid --date (expected YYYY-MM-DD): ${date}`)
  const res = await generateDailyStrategy({
    date,
    dir: typeof flags.dir === 'string' ? flags.dir : undefined,
    model: typeof flags.model === 'string' ? flags.model : undefined,
    codeFile: typeof flags['code-file'] === 'string' ? flags['code-file'] : undefined,
    dryRun: bool(flags, 'dry-run', false),
    log
  })
  if (res.dryRun) {
    console.log(res.prompt)
    return
  }
  if (res.skipped) {
    console.log(`Strategy for ${date} already generated: ${res.id}`)
    return
  }
  const e = res.entry!
  const m = e.metrics!
  console.log(`\nCandidate ${e.id}: ${e.name}`)
  console.log(`  Benchmark: ${m.hits}/${m.days} days hit · return ${m.totalReturnPct.toFixed(1)}% · avg ${m.avgDayPct.toFixed(2)}% · worst ${m.worstDayPct.toFixed(1)}% · maxDD ${m.maxDrawdownPct.toFixed(1)}% · objective ${m.objective.toFixed(1)}`)
  if (e.baselineMetrics) {
    console.log(`  Baseline:  ${e.baselineMetrics.hits}/${e.baselineMetrics.days} days hit · return ${e.baselineMetrics.totalReturnPct.toFixed(1)}% · worst ${e.baselineMetrics.worstDayPct.toFixed(1)}% · maxDD ${e.baselineMetrics.maxDrawdownPct.toFixed(1)}% · objective ${e.baselineMetrics.objective.toFixed(1)}`)
  }
  console.log(`  Eligible for activation: ${e.eligibility.eligible ? 'YES' : 'NO'}${e.eligibility.reasons.length ? ` — ${e.eligibility.reasons.join('; ')}` : ''}`)
  console.log(`  Code:  ${res.codePath}\n  Bench: ${res.benchPath}`)
}

async function cmdStrategyLab(flags: Record<string, string | boolean>): Promise<void> {
  const filesArg = typeof flags.files === 'string' ? flags.files : typeof flags.file === 'string' ? flags.file : ''
  const paths = filesArg.split(',').map((s) => s.trim()).filter(Boolean)
  if (!paths.length) throw new Error('usage: strategy-lab --files candidate1.js[,candidate2.js...] [--no-baseline]')
  const candidates = paths.map(loadLabCandidateFile)
  const res = runStrategyLab({ candidates, includeBaseline: !flags['no-baseline'], log })
  console.log(`\nStrategy lab · ${res.dates.length} days · ${res.productCount} products`)
  if (res.baseline) console.log(formatLabResult(res.baseline))
  for (const c of res.candidates) {
    console.log(formatLabResult(c))
    if (bool(flags, 'days', false)) {
      for (const d of c.days) {
        console.log(
          `  ${d.date} ${d.pnlPct >= 0 ? '+' : ''}${d.pnlPct.toFixed(2)}% ${d.hitGoal ? 'HIT' : d.goalStatus} trades ${d.tradeCount} fees $${d.fees.toFixed(2)} peak ${d.peakPct.toFixed(1)}% trough ${d.troughPct.toFixed(1)}%`
        )
      }
    }
  }
  if (typeof flags.out === 'string') {
    writeFileSync(
      flags.out,
      JSON.stringify(
        {
          dates: res.dates,
          baseline: res.baseline ? res.baseline.metrics : null,
          candidates: res.candidates.map((c) => ({
            name: c.name,
            path: c.path,
            metrics: c.metrics,
            holdout: c.holdout,
            days: c.days.map((d) => ({
              date: d.date,
              pnlPct: d.pnlPct,
              hit: d.hitGoal,
              status: d.goalStatus,
              trades: d.tradeCount,
              fees: d.fees,
              peakPct: d.peakPct,
              troughPct: d.troughPct
            }))
          }))
        },
        null,
        2
      ) + '\n'
    )
    console.log(`Wrote ${flags.out}`)
  }
}

async function cmdExperiment(flags: Record<string, string | boolean>): Promise<void> {
  const res = await runGoalLockExperiment({
    name: typeof flags.name === 'string' ? flags.name : undefined,
    from: typeof flags.from === 'string' ? flags.from : undefined,
    to: typeof flags.to === 'string' ? flags.to : undefined,
    log
  })
  console.log(`\nExperiment report:\n  ${res.mdPath}\n  ${res.jsonPath}`)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const { cmd, flags, rest } = parseArgs(argv)
  switch (cmd) {
    case 'backfill':
      await cmdBackfill(flags)
      break
    case 'replay':
      await cmdReplay(flags)
      break
    case 'daily-review':
      await cmdDailyReview(flags)
      break
    case 'configs':
      cmdConfigs(argv, flags)
      break
    case 'experiment':
      await cmdExperiment(flags)
      break
    case 'learnings':
      await cmdLearnings(flags)
      break
    case 'strategies':
      await cmdStrategies(flags)
      break
    case 'strategy-lab':
      await cmdStrategyLab(flags)
      break
    default:
      console.log(`coinbase-trader replay / daily improvement loop

Commands:
  backfill [--days 60] [--products 50] [--extra BTC-USDC,ETH-USDC]
  replay [--date YYYY-MM-DD | --days N | --from A --to B] [--settings prod|<snapshotId>|<file>] [--capital 200] [--verbose]
  daily-review [--date YYYY-MM-DD (default: today, or yesterday during 00:xx UTC)] [--eval-days 14] [--holdout 4] [--max-evals 500] [--max-passes 4]
               [--backfill-days 60] [--products 50] [--no-fetch] [--no-optimize] [--settings prod|<snapshotId>|<file>]
  learnings [--date YYYY-MM-DD (default: yesterday UTC)] [--dry-run] [--force] [--model <id>]
  strategies [--date YYYY-MM-DD (default: today UTC)] [--dry-run] [--dir <dir>] [--model <id>] [--rebench]
  strategy-lab --files candidate1.js[,candidate2.js...] [--no-baseline]
  configs list | show <id|hash> | diff <id|hash> [prod|<otherId>]
  experiment [--name goal-lock-v1] [--from 2026-11-03] [--to YYYY-MM-DD]

Data: ${REPLAY_DB_PATH}
Reports: ${join(REPORTS_DIR, 'daily')}
Configs: ${join(REPORTS_DIR, 'configs')}
Learnings: ${learningsDir()}
Strategies: ${join(REPORTS_DIR, '..', 'strategies')} (default userData/strategies)
`)
  }
}

main().catch((e) => {
  console.error(e?.stack || e?.message || String(e))
  process.exit(1)
})
