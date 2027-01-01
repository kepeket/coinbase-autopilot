import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  BadgeCheck,
  CheckCircle2,
  FlaskConical,
  LineChart,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  TrendingUp
} from 'lucide-react'
import type {
  StrategyBench,
  StrategyEntry,
  StrategyList,
  StrategyMetrics
} from '../../../shared/strategies'
import { futureValue } from '../../../shared/foresight'
import { Badge, Button, Card, EmptyState, fmtPct, fmtUsd, timeAgo } from '../ui'

interface Detail {
  activeId: string
  entry: StrategyEntry
  bench: StrategyBench | null
  code: string | null
}

function pct(v: number | null | undefined, d = 2): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`
}

function usd(v: number | null | undefined, d = 2): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return `${v >= 0 ? '' : '-'}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`
}

function EquityChart({ bench }: { bench: StrategyBench }) {
  const cand = bench.equityCurve || []
  const base = bench.baseline?.equityCurve || []
  if (!cand.length) return null
  const all = [...cand, ...base].map((p) => p.equity)
  const min = Math.min(...all)
  const max = Math.max(...all)
  const range = max - min || 1
  const W = 640
  const H = 170
  const P = 10
  const x = (i: number, n: number) => P + (i / Math.max(1, n - 1)) * (W - 2 * P)
  const y = (v: number) => H - P - ((v - min) / range) * (H - 2 * P)
  const toPath = (pts: { date: string; equity: number }[]) =>
    pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i, pts.length).toFixed(1)},${y(p.equity).toFixed(1)}`).join(' ')
  const lastCand = cand[cand.length - 1]
  const lastBase = base[base.length - 1]
  return (
    <div>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-4 rounded bg-emerald-400" /> Candidate {lastCand ? usd(lastCand.equity) : '—'}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-4 rounded bg-slate-500" /> Baseline {lastBase ? usd(lastBase.equity) : '—'}
          </span>
        </div>
        <span className="text-slate-600">
          condensed end-of-day equity · min {usd(min)} / max {usd(max)}
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-44 w-full rounded-xl border border-white/[0.05] bg-black/25" preserveAspectRatio="none">
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1={P} x2={W - P} y1={P + f * (H - 2 * P)} y2={P + f * (H - 2 * P)} stroke="rgba(255,255,255,0.05)" strokeWidth="1" />
        ))}
        {base.length ? <path d={toPath(base)} fill="none" stroke="#64748b" strokeWidth="1.5" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" /> : null}
        <path d={toPath(cand)} fill="none" stroke="#34d399" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="mt-1 flex justify-between text-[10px] text-slate-600">
        <span>{cand[0]?.date}</span>
        <span>{lastCand?.date}</span>
      </div>
    </div>
  )
}

function MetricsTable({ detail }: { detail: Detail }) {
  const bench = detail.bench
  if (!bench) return <div className="text-xs text-slate-500">No benchmark data for this strategy.</div>
  const c = bench.metrics
  const b = bench.baseline.metrics
  const a = bench.comparedTo?.metrics
  const rows: { label: string; c: string; b: string; a?: string }[] = [
    { label: 'Days hit target', c: `${c.hits}/${c.days} (${(c.hitRate * 100).toFixed(0)}%)`, b: `${b.hits}/${b.days} (${(b.hitRate * 100).toFixed(0)}%)`, a: a ? `${a.hits}/${a.days}` : undefined },
    { label: 'Total return', c: pct(c.totalReturnPct, 1), b: pct(b.totalReturnPct, 1), a: a ? pct(a.totalReturnPct, 1) : undefined },
    { label: 'Avg day', c: pct(c.avgDayPct), b: pct(b.avgDayPct), a: a ? pct(a.avgDayPct) : undefined },
    { label: 'Worst day', c: pct(c.worstDayPct), b: pct(b.worstDayPct), a: a ? pct(a.worstDayPct) : undefined },
    { label: 'Max drawdown', c: `${c.maxDrawdownPct.toFixed(1)}%`, b: `${b.maxDrawdownPct.toFixed(1)}%`, a: a ? `${a.maxDrawdownPct.toFixed(1)}%` : undefined },
    { label: 'Trades / fees', c: `${c.totalTrades} / $${c.totalFees.toFixed(1)}`, b: `${b.totalTrades} / $${b.totalFees.toFixed(1)}`, a: a ? `${a.totalTrades} / $${a.totalFees.toFixed(1)}` : undefined },
    { label: 'Objective score', c: c.objective.toFixed(1), b: b.objective.toFixed(1), a: a ? a.objective.toFixed(1) : undefined }
  ]
  const ch = bench.holdout
  const bh = bench.baseline.holdout
  const ah = bench.comparedTo?.holdout
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-[11px]">
        <thead>
          <tr className="border-b border-white/[0.06] text-slate-500">
            <th className="py-1.5 pr-3 font-medium">Metric</th>
            <th className="py-1.5 pr-3 font-medium text-emerald-300">Candidate</th>
            <th className="py-1.5 pr-3 font-medium">Built-in baseline</th>
            {a ? <th className="py-1.5 pr-3 font-medium text-sky-300">Active at generation</th> : null}
          </tr>
        </thead>
        <tbody className="text-slate-300">
          {rows.map((r) => (
            <tr key={r.label} className="border-b border-white/[0.04]">
              <td className="py-1.5 pr-3 text-slate-500">{r.label}</td>
              <td className="py-1.5 pr-3 font-medium tabular-nums text-slate-100">{r.c}</td>
              <td className="py-1.5 pr-3 tabular-nums text-slate-400">{r.b}</td>
              {a ? <td className="py-1.5 pr-3 tabular-nums text-slate-400">{r.a}</td> : null}
            </tr>
          ))}
          {ch ? (
            <tr className="border-b border-white/[0.04]">
              <td className="py-1.5 pr-3 text-slate-500">Holdout ({ch.days}d)</td>
              <td className="py-1.5 pr-3 font-medium tabular-nums text-slate-100">
                {ch.hits}/{ch.days} · {pct(ch.totalReturnPct, 1)}
              </td>
              <td className="py-1.5 pr-3 tabular-nums text-slate-400">{bh ? `${bh.hits}/${bh.days} · ${pct(bh.totalReturnPct, 1)}` : '—'}</td>
              {a ? <td className="py-1.5 pr-3 tabular-nums text-slate-400">{ah ? `${ah.hits}/${ah.days} · ${pct(ah.totalReturnPct, 1)}` : '—'}</td> : null}
            </tr>
          ) : null}
        </tbody>
      </table>
      <div className="mt-2 text-[10px] leading-relaxed text-slate-600">
        {bench.meta.products} tracked products · {bench.meta.dates.length} days ({bench.meta.dates[0]} → {bench.meta.dates[bench.meta.dates.length - 1]}) · each day starts from live
        day-start equity where recorded (else $200) and day-start settings · {bench.meta.settingsSource || 'settings snapshot'} · code {bench.meta.codeHash}
      </div>
    </div>
  )
}

function ForesightCard({ m }: { m: StrategyMetrics }) {
  const horizons = [
    { label: '30D', days: 30 },
    { label: '90D', days: 90 },
    { label: '1Y', days: 365 }
  ]
  const avg = m.avgDayPct
  return (
    <div className="rounded-xl border border-white/[0.06] bg-black/20 p-3">
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-300">
        <TrendingUp size={13} className="text-amber-300" /> Foresight · from $200 at backtest avg day {pct(avg)}
      </div>
      <div className="mt-2 grid grid-cols-3 gap-2">
        {horizons.map((h) => (
          <div key={h.label} className="rounded-lg border border-white/[0.05] bg-white/[0.02] px-2.5 py-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">{h.label}</div>
            <div className="mt-0.5 text-sm font-semibold tabular-nums text-slate-100">{usd(futureValue(200, avg, h.days))}</div>
          </div>
        ))}
      </div>
      <div className="mt-1.5 text-[10px] text-slate-600">Compound projection of the average backtest day — not a promise or a guarantee.</div>
    </div>
  )
}

export default function StrategiesPage() {
  const [list, setList] = useState<StrategyList | null>(null)
  const [selected, setSelected] = useState<string>('builtin')
  const [detail, setDetail] = useState<Detail | null>(null)
  const [loading, setLoading] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'err' | 'info'; text: string } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const loadList = useCallback(async () => {
    setLoading(true)
    setErr(null)
    try {
      const res: any = await window.api.strategies.list()
      if (res?.error) {
        setErr(String(res.error))
        return
      }
      setList(res)
      setSelected((prev) => {
        if (prev && res.entries.some((e: StrategyEntry) => e.id === prev)) return prev
        return res.activeId || 'builtin'
      })
    } catch (e: any) {
      setErr(String(e?.message || e))
    } finally {
      setLoading(false)
    }
  }, [])

  const loadDetail = useCallback(async (id: string) => {
    setDetailLoading(true)
    try {
      const res: any = await window.api.strategies.detail(id)
      if (res?.error) setErr(String(res.error))
      else setDetail(res)
    } catch (e: any) {
      setErr(String(e?.message || e))
    } finally {
      setDetailLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadList()
  }, [loadList])

  useEffect(() => {
    if (!selected) return
    void loadDetail(selected)
  }, [selected, loadDetail])

  async function activate(id: string) {
    const entry = list?.entries.find((e) => e.id === id)
    const label = id === 'builtin' ? 'the built-in strategy' : entry?.name || id
    const ok = window.confirm(
      id === 'builtin'
        ? 'Revert to the built-in strategy?\n\nThe bot will use the production StrategyEngine with your current settings on the next cycle.'
        : `Use "${label}" for live decisions?\n\nThe generated module will replace the built-in strategy on the next bot cycle (settings risk caps and order validation still apply). You can revert to the built-in strategy at any time.`
    )
    if (!ok) return
    setBusy(`activate:${id}`)
    setMsg(null)
    try {
      const res: any = await window.api.strategies.activate(id)
      if (res?.error) {
        setMsg({ tone: 'err', text: res.error })
        return
      }
      setMsg({ tone: 'ok', text: res.result?.message || 'Strategy updated' })
      setList((prev) => (prev ? { ...prev, activeId: res.activeId, entries: res.entries, runtime: res.runtime } : prev))
      void loadDetail(id)
    } catch (e: any) {
      setMsg({ tone: 'err', text: String(e?.message || e) })
    } finally {
      setBusy(null)
    }
  }

  const entries = useMemo(() => list?.entries || [], [list])
  const activeEntry = entries.find((e) => e.id === list?.activeId)

  return (
    <div className="space-y-4 pb-4">
      <Card className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-100">
              <FlaskConical size={16} className="text-cyan-300" /> Strategy lab
              <Badge tone={list?.activeId === 'builtin' ? 'slate' : 'green'}>
                active: {list?.activeId === 'builtin' ? 'built-in' : activeEntry?.name || list?.activeId || '—'}
              </Badge>
            </div>
            <p className="mt-1 max-w-3xl text-xs leading-relaxed text-slate-400">
              One generated strategy candidate per day is validated in a sandbox and benchmarked across <strong className="text-slate-300">all tracked crypto products</strong> using
              the replay simulator (day-start equity and settings). Candidate code and benchmarks are versioned locally. Activation is only allowed when a candidate is at least
              slightly better than the active strategy with drawdown guardrails, and can be reverted to the built-in strategy at any time.
            </p>
            {list?.runtime?.lastError ? (
              <div className="mt-2 rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
                Runtime: {list.runtime.lastError}
              </div>
            ) : null}
            {list?.runtime?.fallbackActive ? (
              <div className="mt-2 text-[11px] text-amber-300/85">Runtime is currently falling back to the built-in strategy.</div>
            ) : null}
          </div>
          <Button variant="outline" size="sm" onClick={() => void loadList()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
          </Button>
        </div>
        {msg ? (
          <div
            className={
              'mt-3 flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ' +
              (msg.tone === 'ok'
                ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-200'
                : msg.tone === 'err'
                  ? 'border-rose-400/25 bg-rose-500/10 text-rose-200'
                  : 'border-sky-400/25 bg-sky-500/10 text-sky-200')
            }
          >
            <span className="min-w-0 flex-1">{msg.text}</span>
            <button onClick={() => setMsg(null)} className="text-[11px] opacity-70 hover:opacity-100">
              Dismiss
            </button>
          </div>
        ) : null}
        {err ? (
          <div className="mt-3 flex items-center gap-2 rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            <AlertTriangle size={13} /> {err}
          </div>
        ) : null}
      </Card>

      {!list && loading ? (
        <div className="flex items-center gap-2 py-10 text-sm text-slate-400">
          <RefreshCw size={15} className="animate-spin text-emerald-400" /> Loading strategies…
        </div>
      ) : null}

      {list ? (
        <div className="grid gap-4 xl:grid-cols-[300px_1fr]">
          <div className="space-y-2">
            {entries.map((e) => {
              const isActive = e.id === list.activeId
              const m = e.metrics
              const isSel = selected === e.id
              return (
                <button
                  key={e.id}
                  type="button"
                  onClick={() => setSelected(e.id)}
                  className={
                    'w-full rounded-2xl border px-3.5 py-3 text-left transition ' +
                    (isSel
                      ? 'border-emerald-400/35 bg-emerald-500/[0.07]'
                      : 'border-white/[0.07] bg-white/[0.025] hover:border-white/[0.15] hover:bg-white/[0.045]')
                  }
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-slate-100">{e.name}</div>
                      <div className="mt-0.5 truncate text-[10px] text-slate-500">
                        {e.id === 'builtin' ? 'default' : `${e.date} · ${e.id}`}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      {isActive ? <Badge tone="green">active</Badge> : e.id === 'builtin' ? null : e.eligibility?.eligible ? <Badge tone="cyan">eligible</Badge> : <Badge tone="slate">not better</Badge>}
                    </div>
                  </div>
                  {m ? (
                    <div className="mt-2 grid grid-cols-3 gap-1.5 text-[10px] text-slate-500">
                      <div>
                        <span className="block text-[9px] uppercase tracking-wider text-slate-600">hits</span>
                        <span className="text-slate-200">
                          {m.hits}/{m.days}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[9px] uppercase tracking-wider text-slate-600">return</span>
                        <span className={m.totalReturnPct >= 0 ? 'text-emerald-300' : 'text-rose-300'}>{pct(m.totalReturnPct, 1)}</span>
                      </div>
                      <div>
                        <span className="block text-[9px] uppercase tracking-wider text-slate-600">max DD</span>
                        <span className="text-slate-200">{m.maxDrawdownPct.toFixed(1)}%</span>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-2 text-[10px] text-slate-600">Benchmark available after the first daily run</div>
                  )}
                </button>
              )
            })}
          </div>

          <div className="min-w-0 space-y-4">
            {detailLoading && !detail ? (
              <Card className="p-6 text-xs text-slate-500">Loading detail…</Card>
            ) : null}
            {detail ? (
              <>
                <Card className="p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="text-base font-semibold text-slate-100">{detail.entry.name}</div>
                        {detail.entry.id === detail.activeId ? <Badge tone="green">active strategy</Badge> : null}
                        {detail.entry.id !== 'builtin' ? (
                          detail.entry.eligibility?.eligible ? (
                            <Badge tone="cyan">
                              <BadgeCheck size={11} /> eligible
                            </Badge>
                          ) : (
                            <Badge tone="slate">not eligible</Badge>
                          )
                        ) : null}
                      </div>
                      <div className="mt-1 text-xs leading-relaxed text-slate-400">{detail.entry.description || '—'}</div>
                      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-slate-600">
                        {detail.entry.id !== 'builtin' ? <span>id {detail.entry.id}</span> : null}
                        {detail.entry.date ? <span>generated for {detail.entry.date}</span> : null}
                        {detail.entry.createdAt ? <span>{timeAgo(detail.entry.createdAt)}</span> : null}
                        {detail.bench?.meta.model ? <span>{detail.bench.meta.model}</span> : null}
                        {detail.entry.scanTopN ? <span>scanTopN {detail.entry.scanTopN}</span> : null}
                        {detail.entry.settingsPatch && Object.keys(detail.entry.settingsPatch).length ? <span>includes settings patch</span> : null}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {detail.entry.id === detail.activeId && detail.entry.id !== 'builtin' ? (
                        <Button variant="outline" size="sm" onClick={() => void activate('builtin')} disabled={busy !== null}>
                          {busy === 'activate:builtin' ? <RefreshCw size={13} className="animate-spin" /> : <RotateCcw size={13} />} Revert to built-in
                        </Button>
                      ) : null}
                      {detail.entry.id !== 'builtin' && detail.entry.id !== detail.activeId ? (
                        <Button
                          variant="success"
                          size="sm"
                          onClick={() => void activate(detail.entry.id)}
                          disabled={!detail.entry.eligibility?.eligible || busy !== null}
                          title={detail.entry.eligibility?.eligible ? 'Activate this strategy for live decisions' : detail.entry.eligibility?.reasons?.join('; ') || 'Not eligible'}
                        >
                          {busy === `activate:${detail.entry.id}` ? <RefreshCw size={13} className="animate-spin" /> : <Play size={13} />} Use this strategy
                        </Button>
                      ) : null}
                      {detail.entry.id === 'builtin' && detail.activeId !== 'builtin' ? (
                        <Button variant="outline" size="sm" onClick={() => void activate('builtin')} disabled={busy !== null}>
                          <RotateCcw size={13} /> Revert to built-in
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  {detail.entry.id !== 'builtin' && detail.entry.eligibility && !detail.entry.eligibility.eligible ? (
                    <div className="mt-3 rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2.5 text-[11px] leading-relaxed text-slate-400">
                      <div className="mb-1 flex items-center gap-1.5 font-medium text-slate-300">
                        <ShieldCheck size={12} className="text-slate-500" /> Activation gate (compared to {detail.entry.eligibility.comparedTo || 'built-in'})
                      </div>
                      <ul className="ml-4 list-disc space-y-0.5">
                        {(detail.entry.eligibility.reasons.length ? detail.entry.eligibility.reasons : ['Not better than the active strategy']).map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {detail.entry.error ? (
                    <div className="mt-3 rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">{detail.entry.error}</div>
                  ) : null}
                </Card>

                {detail.bench ? (
                  <>
                    <Card className="p-4">
                      <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200">
                        <LineChart size={15} className="text-emerald-400" /> Benchmark result
                      </div>
                      <MetricsTable detail={detail} />
                      <div className="mt-4">
                        <EquityChart bench={detail.bench} />
                      </div>
                    </Card>

                    <div className="grid gap-4 xl:grid-cols-2">
                      <ForesightCard m={detail.bench.metrics} />
                      <div className="rounded-xl border border-white/[0.06] bg-black/20 p-3">
                        <div className="text-[11px] font-medium text-slate-300">Take-away</div>
                        <div className="mt-1.5 space-y-1 text-[11px] leading-relaxed text-slate-400">
                          <div>
                            Hits: <strong className="text-slate-200">{detail.bench.metrics.hits}/{detail.bench.metrics.days}</strong> days vs baseline{' '}
                            {detail.bench.baseline.metrics.hits}/{detail.bench.baseline.metrics.days} · total return {pct(detail.bench.metrics.totalReturnPct, 1)} vs{' '}
                            {pct(detail.bench.baseline.metrics.totalReturnPct, 1)}.
                          </div>
                          <div>
                            Worst day {pct(detail.bench.metrics.worstDayPct)} · max drawdown {detail.bench.metrics.maxDrawdownPct.toFixed(1)}% · fees ${detail.bench.metrics.totalFees.toFixed(1)}.
                          </div>
                          <div className="text-slate-500">Day-by-day P&L is below; trades/fees/foresight come from the replay simulator, not live results.</div>
                        </div>
                      </div>
                    </div>

                    <Card className="p-4">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="text-sm font-medium text-slate-200">Day-by-day P&L</div>
                        <div className="text-[10px] text-slate-600">{detail.bench.days.length} completed days</div>
                      </div>
                      <div className="max-h-72 overflow-auto rounded-xl border border-white/[0.05]">
                        <table className="w-full text-left text-[11px]">
                          <thead className="sticky top-0 bg-[#0b1220]/95 text-slate-500 backdrop-blur">
                            <tr>
                              <th className="px-2.5 py-2 font-medium">Date</th>
                              <th className="px-2.5 py-2 font-medium">PnL %</th>
                              <th className="px-2.5 py-2 font-medium">Baseline PnL %</th>
                              <th className="px-2.5 py-2 font-medium">Status</th>
                              <th className="px-2.5 py-2 font-medium">Trades</th>
                              <th className="px-2.5 py-2 font-medium">Fees</th>
                              <th className="px-2.5 py-2 font-medium">Equity</th>
                            </tr>
                          </thead>
                          <tbody className="text-slate-300">
                            {detail.bench.days.map((d, i) => {
                              const b = detail.bench!.baseline.days[i]
                              const eq = detail.bench!.equityCurve[i]
                              return (
                                <tr key={d.date} className="border-t border-white/[0.04]">
                                  <td className="px-2.5 py-1.5 font-mono text-[10px] text-slate-400">{d.date}</td>
                                  <td className={'px-2.5 py-1.5 tabular-nums ' + (d.pnlPct >= 0 ? 'text-emerald-300' : 'text-rose-300')}>{pct(d.pnlPct)}</td>
                                  <td className={'px-2.5 py-1.5 tabular-nums text-slate-500 '}>{b ? pct(b.pnlPct) : '—'}</td>
                                  <td className="px-2.5 py-1.5">
                                    <Badge tone={d.status === 'over' ? 'gold' : d.hit ? 'green' : 'red'}>
                                      {d.status === 'over' ? 'over' : d.hit ? 'hit' : 'missed'}
                                    </Badge>
                                  </td>
                                  <td className="px-2.5 py-1.5 tabular-nums text-slate-400">{d.trades}</td>
                                  <td className="px-2.5 py-1.5 tabular-nums text-slate-400">${d.fees.toFixed(2)}</td>
                                  <td className="px-2.5 py-1.5 tabular-nums text-slate-300">{eq ? usd(eq.equity) : fmtUsd(d.endEquity)}</td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    </Card>
                  </>
                ) : (
                  <Card className="p-4 text-xs text-slate-500">No benchmark yet for this strategy. Benchmarks are produced by the daily strategy job.</Card>
                )}

                {detail.code ? (
                  <Card className="p-4">
                    <details>
                      <summary className="cursor-pointer text-sm font-medium text-slate-200">Strategy code ({detail.entry.codeFile})</summary>
                      <pre className="mt-2 max-h-72 overflow-auto rounded-xl border border-white/[0.06] bg-black/40 p-3 font-mono text-[10px] leading-relaxed text-slate-300">
                        {detail.code}
                      </pre>
                    </details>
                  </Card>
                ) : null}
              </>
            ) : null}

            {!detail && !detailLoading ? (
              <EmptyState icon={<FlaskConical size={22} />} title="Select a strategy" sub="Choose the built-in strategy or a generated candidate on the left." />
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
