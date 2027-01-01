import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Settings } from '../shared/types'
import type { BacktestRun, BacktestSummary, DayWindow, NamedSettings } from './optimizer'
import type { DayResult } from './simulator'
import { diffSettings, REPORTS_DIR, type ConfigSnapshot, type ProdDayStats } from './config'

export interface DailyReportInput {
  date: string
  generatedAt: string
  cutoffSec: number
  dataDays: number
  productCount: number
  configHash: string
  baselineSnapshot: ConfigSnapshot
  recommendedSnapshot: ConfigSnapshot | null
  baselineSettings: Settings
  bestSettings: Settings | null
  changes: { path: string; from: unknown; to: unknown }[]
  // Full-window runs (completed eval days + target day)
  baselineRun: BacktestRun
  bestRun: BacktestRun | null
  baselineSummary: BacktestSummary
  bestSummary: BacktestSummary | null
  // Train / holdout summaries
  baselineTrain?: BacktestSummary
  bestTrain?: BacktestSummary
  baselineHoldout?: BacktestSummary
  bestHoldout?: BacktestSummary
  trainDays: string[]
  holdoutDays: string[]
  evalCount: number
  history: { pass: number; accepted: boolean; candidate: string; objective: number; changes: string[] }[]
  prodDayStats: ProdDayStats[]
  prodDecisionKinds: { kind: string; count: number }[]
}

function pct(v: number, digits = 2): string {
  const s = v >= 0 ? '+' : ''
  return `${s}${v.toFixed(digits)}%`
}

function usd(v: number): string {
  const s = v >= 0 ? '+' : '-'
  return `${s}$${Math.abs(v).toFixed(2)}`
}

function hhmm(sec: number): string {
  return new Date(sec * 1000).toISOString().slice(11, 16)
}

function statusEmoji(status: string): string {
  return status === 'over' ? '🚀' : status === 'hit' ? '✅' : '❌'
}

function dayRow(d: DayResult): string {
  const cutoff = d.equityCurve.length ? hhmm(d.equityCurve[d.equityCurve.length - 1].t) : ''
  return `| ${d.date}${d.partial && cutoff ? ` (to ${cutoff} UTC)` : ''} | ${pct(d.pnlPct)} | ${statusEmoji(d.goalStatus)} ${d.goalStatus} | ${usd(d.pnlNet)} | ${d.tradeCount} | $${d.fees.toFixed(2)} | ${pct(d.peakPct, 1)} / ${pct(d.troughPct, 1)} |`
}

function summaryLine(label: string, s: BacktestSummary | undefined): string {
  if (!s) return ''
  return `| ${label} | ${s.hits}/${s.days} (${(s.hitRate * 100).toFixed(0)}%) | ${pct(s.totalReturnPct, 1)} | ${pct(s.avgDayPct)} | ${pct(s.worstDayPct)} | ${s.maxDrawdownPct.toFixed(1)}% | ${s.totalTrades} | $${s.totalFees.toFixed(2)} |`
}

function summaryHeader(): string {
  return `| Config | Days hit | Total return | Avg day | Worst day | Max DD | Trades | Fees |
|---|---|---|---|---|---|---|---|`
}

function tradeTable(d: DayResult, limit = 40): string {
  const trades = d.trades
  if (!trades.length) return '_No simulated fills today._\n'
  const lines = ['| Time | Product | Side | Reason | Price | Qty | PnL |', '|---|---|---|---|---|---|---|']
  for (const t of trades.slice(0, limit)) {
    lines.push(
      `| ${new Date(t.time * 1000).toISOString().slice(11, 16)} | ${t.product} | ${t.side} | ${t.reason} | ${t.price} | ${t.qty} | ${t.pnl != null ? usd(t.pnl) : '—'} |`
    )
  }
  if (trades.length > limit) lines.push(`| … | | | _${trades.length - limit} more_ | | | |`)
  return lines.join('\n')
}

export function buildReportMarkdown(input: DailyReportInput): string {
  const targetDay = input.baselineRun.days[input.baselineRun.days.length - 1]
  const actualTarget = input.prodDayStats.find((r) => r.date === input.date)
  const completedDays = input.baselineRun.days.filter((d) => !d.partial)
  const lines: string[] = []
  lines.push(`# Daily review — ${input.date}`)
  lines.push('')
  lines.push(
    `Generated ${input.generatedAt} · data cutoff ${hhmm(input.cutoffSec)} UTC · ${input.productCount} products · ${input.dataDays} days of 1m history`
  )
  lines.push(`Config in use: \`${input.configHash}\` (snapshot \`${input.baselineSnapshot.id}\`)`)
  lines.push('')
  lines.push(
    '> Replay assumptions: 1m OHLC path (stops evaluated before TPs within a bar, gap fills at open), spread proxy by 24h volume (4/7/12 bps), approval-required intents queued for a simulated human delay of 30–300s with entry repricing, LLM classifier excluded, fixed maker/taker fees, each day starts from the same flat capital. Live history may have run under different settings (settings are versioned in `reports/configs/`), so compare configs relatively rather than expecting exact PnL replication.'
  )
  lines.push('')

  lines.push(`## Today (${input.date}${targetDay.partial ? `, as of ${hhmm(input.cutoffSec)} UTC` : ''})`)
  lines.push('')
  if (actualTarget) {
    lines.push(
      `- **Live (production day_stats)**: PnL ${usd(actualTarget.pnlNet)} (${pct(actualTarget.pnlPct)}) · goal $${actualTarget.goalUsdc.toFixed(2)} · ${statusEmoji(actualTarget.status)} ${actualTarget.status} · ${actualTarget.trades} fills`
    )
  } else {
    lines.push('- **Live (production day_stats)**: no row for this date yet')
  }
  lines.push(
    `- **Replay baseline**: PnL ${usd(targetDay.pnlNet)} (${pct(targetDay.pnlPct)}) on $${targetDay.startEquity.toFixed(2)} · goal $${targetDay.goalUsdc.toFixed(2)} · ${statusEmoji(targetDay.goalStatus)} ${targetDay.goalStatus} · ${targetDay.tradeCount} fills · fees $${targetDay.fees.toFixed(2)}`
  )
  lines.push(
    `- **Replay peak / trough**: ${pct(targetDay.peakPct)} / ${pct(targetDay.troughPct)} · open positions at cutoff: ${targetDay.openPositions.length ? targetDay.openPositions.map((p) => `${p.product} (${usd(p.value)})`).join(', ') : 'none'}`
  )
  if (input.prodDecisionKinds.length) {
    lines.push(`- **Live decision log today**: ${input.prodDecisionKinds.map((k) => `${k.kind}×${k.count}`).join(', ')}`)
  }
  lines.push('')
  const intentCounts: Record<string, { ok: number; blocked: number }> = {}
  for (const i of targetDay.intents) {
    const e = (intentCounts[i.kind] ||= { ok: 0, blocked: 0 })
    if (i.ok) e.ok++
    else e.blocked++
  }
  const blockedSamples = targetDay.intents.filter((i) => !i.ok).slice(0, 8)
  if (Object.keys(intentCounts).length) {
    lines.push('**Replay intents today:** ' + Object.entries(intentCounts).map(([k, v]) => `${k} ok=${v.ok} blocked=${v.blocked}`).join(' · '))
  }
  if (blockedSamples.length) {
    lines.push('')
    lines.push('Blocked intents (sample):')
    for (const b of blockedSamples) lines.push(`- ${new Date(b.time * 1000).toISOString().slice(11, 16)} ${b.kind} ${b.product || ''} — ${b.detail || ''}`)
  }
  lines.push('')
  lines.push('### Simulated fills today (baseline config)')
  lines.push('')
  lines.push(tradeTable(targetDay))
  lines.push('')

  lines.push('## Validation vs live history')
  lines.push('')
  const prodByDate = new Map(input.prodDayStats.map((r) => [r.date, r]))
  lines.push('| Date | Live PnL % | Replay % | Δ | Live fills | Replay fills | Live status | Replay status |')
  lines.push('|---|---|---|---|---|---|---|---|')
  let validated = 0
  for (const d of input.baselineRun.days) {
    const live = prodByDate.get(d.date)
    if (!live) continue
    validated++
    lines.push(
      `| ${d.date}${d.partial ? ' (partial)' : ''} | ${pct(live.pnlPct)} | ${pct(d.pnlPct)} | ${pct(d.pnlPct - live.pnlPct)} | ${live.trades} | ${d.tradeCount} | ${live.status} | ${d.goalStatus} |`
    )
  }
  if (!validated) lines.push('| _no overlapping live day_stats in eval window_ | | | | | | | |')
  lines.push('')

  lines.push('## Parameter search')
  lines.push('')
  lines.push(`- Train days (${input.trainDays.length}): ${input.trainDays.join(', ') || '—'}`)
  lines.push(`- Holdout days (${input.holdoutDays.length}): ${input.holdoutDays.join(', ') || '—'}`)
  lines.push(`- Configs evaluated: ${input.evalCount} (coordinate descent; objective = 1000×days hitting goal + total return % − 3×max drawdown % − 25×excess-loss points)`)
  if (input.history.length) {
    lines.push('')
    lines.push('Accepted steps:')
    for (const h of input.history) {
      lines.push(
        h.accepted
          ? `- pass ${h.pass}: **${h.candidate}** (objective ${h.objective.toFixed(1)})`
          : `- pass ${h.pass}: no improving neighbour (best objective ${h.objective.toFixed(1)})`
      )
    }
  }
  lines.push('')
  lines.push('### Summaries')
  lines.push('')
  lines.push(summaryHeader())
  lines.push(summaryLine('Baseline — all eval days', input.baselineSummary))
  if (input.baselineTrain) lines.push(summaryLine('Baseline — train', input.baselineTrain))
  if (input.baselineHoldout) lines.push(summaryLine('Baseline — holdout', input.baselineHoldout))
  if (input.bestSummary) lines.push(summaryLine('Recommended — all eval days', input.bestSummary))
  if (input.bestTrain) lines.push(summaryLine('Recommended — train', input.bestTrain))
  if (input.bestHoldout) lines.push(summaryLine('Recommended — holdout', input.bestHoldout))
  lines.push('')

  lines.push('## Recommendation (NOT applied automatically)')
  lines.push('')
  if (!input.bestSettings || !input.changes.length) {
    lines.push('No parameter change improved the objective on the training window. Keep the current configuration.')
  } else {
    if (input.bestSummary && input.bestSummary.hits === 0) {
      lines.push(
        '> ⚠️ **No configuration evaluated hit the daily target on any training or holdout day.** The best candidate below only reduces drawdown/losses relative to the current settings — it is not a strategy that reaches the goal. Treat it as a risk-reduction candidate, not a solution.'
      )
      lines.push('')
    }
    lines.push('Changed parameters vs current settings:')
    lines.push('')
    lines.push('| Setting | Current | Recommended |')
    lines.push('|---|---|---|')
    for (const c of input.changes) lines.push(`| \`${c.path}\` | \`${JSON.stringify(c.from)}\` | \`${JSON.stringify(c.to)}\` |`)
    lines.push('')
    if (input.recommendedSnapshot) {
      lines.push(`Recommended config snapshot: \`${input.recommendedSnapshot.id}\` (\`reports/configs/${input.recommendedSnapshot.id}.json\`)`)
    }
    lines.push('')
    lines.push('This is a hypothesis for the next day(s), validated on the holdout days above; it was **not** applied to the app. To adopt it manually, copy the snapshot settings into Settings (or restore it later via the snapshot file in `reports/configs/` to revert).')
  }
  lines.push('')

  lines.push('## Day-by-day: baseline vs recommended')
  lines.push('')
  if (input.bestRun) {
    const bestByDate = new Map(input.bestRun.days.map((d) => [d.date, d]))
    lines.push('| Date | Baseline PnL % | Baseline status | Recommended PnL % | Recommended status | Δ PnL % |')
    lines.push('|---|---|---|---|---|---|')
    for (const d of input.baselineRun.days) {
      const b = bestByDate.get(d.date)
      lines.push(
        `| ${d.date}${d.partial ? ' (partial)' : ''} | ${pct(d.pnlPct)} | ${statusEmoji(d.goalStatus)} ${d.goalStatus} | ${b ? pct(b.pnlPct) : '—'} | ${b ? `${statusEmoji(b.goalStatus)} ${b.goalStatus}` : '—'} | ${b ? pct(b.pnlPct - d.pnlPct) : '—'} |`
      )
    }
  } else {
    lines.push('| Date | PnL % | Status | Trades | Fees | Peak / trough |')
    lines.push('|---|---|---|---|---|---|')
    for (const d of input.baselineRun.days) lines.push(dayRow(d))
  }
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('_Generated by `npm run daily-review`. Replay data lives in `data/replay/`; config snapshots in `reports/configs/`._')
  lines.push('')
  void completedDays
  return lines.join('\n')
}

export function writeDailyReport(input: DailyReportInput): { mdPath: string; jsonPath: string; markdown: string } {
  const dir = join(REPORTS_DIR, 'daily')
  mkdirSync(dir, { recursive: true })
  const markdown = buildReportMarkdown(input)
  const mdPath = join(dir, `${input.date}.md`)
  const jsonPath = join(dir, `${input.date}.json`)
  writeFileSync(mdPath, markdown)
  const json = {
    date: input.date,
    generatedAt: input.generatedAt,
    cutoffSec: input.cutoffSec,
    configHash: input.configHash,
    baselineConfigId: input.baselineSnapshot.id,
    recommendedConfigId: input.recommendedSnapshot?.id ?? null,
    changes: input.changes,
    evalCount: input.evalCount,
    history: input.history,
    baselineSummary: input.baselineSummary,
    bestSummary: input.bestSummary,
    baselineDays: input.baselineRun.days.map((d) => ({
      date: d.date,
      partial: d.partial,
      pnlPct: d.pnlPct,
      pnlNet: d.pnlNet,
      status: d.goalStatus,
      trades: d.tradeCount,
      fees: d.fees,
      peakPct: d.peakPct,
      troughPct: d.troughPct
    })),
    bestDays: input.bestRun?.days.map((d) => ({
      date: d.date,
      partial: d.partial,
      pnlPct: d.pnlPct,
      status: d.goalStatus,
      trades: d.tradeCount
    })),
    targetTrades: input.baselineRun.days[input.baselineRun.days.length - 1]?.trades,
    targetIntents: input.baselineRun.days[input.baselineRun.days.length - 1]?.intents
  }
  writeFileSync(jsonPath, JSON.stringify(json, null, 2) + '\n')
  return { mdPath, jsonPath, markdown }
}
