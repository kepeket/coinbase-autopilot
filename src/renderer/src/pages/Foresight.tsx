import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createChart, LineSeries, ColorType, PriceScaleMode, type IChartApi, type UTCTimestamp } from 'lightweight-charts'
import { Sparkles, SlidersHorizontal, RotateCcw, Lock, AlertTriangle } from 'lucide-react'
import type { DashboardState } from '../../../shared/types'
import {
  DEFAULT_FORESIGHT_MULTIPLIERS,
  FORESIGHT_HORIZONS,
  dailyTargetPct,
  fmtCompactUsd,
  futureValue,
  horizonSummary,
  projectSeries,
  scenarioRates,
  type ForesightRates,
  type ForesightScenario,
  type ProjectionPoint
} from '../../../shared/foresight'
import { Badge, Button, Card, fmtPct, fmtUsd } from '../ui'

const SCENARIOS: { key: ForesightScenario; label: string; color: string; tone: 'amber' | 'green' | 'blue'; desc: string }[] = [
  { key: 'pessimistic', label: 'Pessimistic', color: '#f59e0b', tone: 'amber', desc: 'Target × pessimistic factor' },
  { key: 'realistic', label: 'Realistic', color: '#34d399', tone: 'green', desc: 'Daily target as configured' },
  { key: 'optimistic', label: 'Optimistic', color: '#38bdf8', tone: 'blue', desc: 'Target × optimistic factor' }
]

function ForesightChart({ series, logScale }: { series: ProjectionPoint[]; logScale: boolean }) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el || series.length < 2) return
    const chart: IChartApi = createChart(el, {
      height: el.clientHeight || 300,
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: '#7c8aa5', fontSize: 10, attributionLogo: false },
      grid: { vertLines: { color: 'rgba(148,163,184,0.06)' }, horzLines: { color: 'rgba(148,163,184,0.06)' } },
      rightPriceScale: {
        borderColor: 'rgba(148,163,184,0.12)',
        mode: logScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal
      },
      timeScale: { borderColor: 'rgba(148,163,184,0.12)', timeVisible: false, secondsVisible: false },
      crosshair: {
        vertLine: { color: 'rgba(148,163,184,0.25)', labelBackgroundColor: '#1e293b' },
        horzLine: { color: 'rgba(148,163,184,0.25)', labelBackgroundColor: '#1e293b' }
      }
    })
    const prefix = (p: number) => fmtCompactUsd(p)
    for (const s of SCENARIOS) {
      const line = chart.addSeries(LineSeries, {
        color: s.color,
        lineWidth: 2,
        lastValueVisible: true,
        priceLineVisible: false,
        crosshairMarkerVisible: true,
        priceFormat: { type: 'custom', formatter: prefix, minMove: 0.00000001 }
      })
      line.setData(
        series.map((pt) => ({
          time: Math.floor(Date.parse(`${pt.date}T00:00:00Z`) / 1000) as UTCTimestamp,
          value: pt[s.key]
        }))
      )
    }
    chart.timeScale().fitContent()
    const ro = new ResizeObserver(() => {
      if (ref.current) chart.applyOptions({ width: ref.current.clientWidth, height: ref.current.clientHeight })
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      chart.remove()
    }
  }, [series, logScale])

  return <div ref={ref} className="h-[320px] w-full" />
}

function Slider({
  label,
  hint,
  value,
  min,
  max,
  step,
  display,
  onChange
}: {
  label: string
  hint?: string
  value: number
  min: number
  max: number
  step: number
  display: string
  onChange: (v: number) => void
}) {
  return (
    <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-slate-200">{label}</span>
        <span className="tabular-nums text-sm font-semibold text-emerald-300">{display}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={Math.min(max, Math.max(min, value))}
        onChange={(e) => onChange(Number(e.target.value))}
        className="mt-2 w-full accent-emerald-400"
      />
      {hint ? <div className="mt-0.5 text-[10px] text-slate-500">{hint}</div> : null}
    </div>
  )
}

export default function Foresight({ state }: { state: DashboardState }) {
  const [mode, setMode] = useState<'real' | 'playground'>('real')
  const [horizonDays, setHorizonDays] = useState<number>(90)
  const [logScale, setLogScale] = useState(true)

  const realEquity = state.day?.equity ?? 0
  const realTargetPct = dailyTargetPct(state.settings, realEquity)
  const goalText =
    state.settings.goalType === 'pct' ? `${state.settings.goalValue}% daily` : `${fmtUsd(state.settings.goalValue)}/day`

  const [play, setPlay] = useState({
    principal: Math.max(0, realEquity),
    targetPct: Math.max(0.1, realTargetPct),
    pessimisticMult: DEFAULT_FORESIGHT_MULTIPLIERS.pessimistic,
    optimisticMult: DEFAULT_FORESIGHT_MULTIPLIERS.optimistic
  })
  const [touched, setTouched] = useState(false)

  function openPlayground() {
    if (!touched) {
      setPlay({
        principal: Math.max(1, realEquity || 100),
        targetPct: Math.max(0.1, realTargetPct || 1),
        pessimisticMult: DEFAULT_FORESIGHT_MULTIPLIERS.pessimistic,
        optimisticMult: DEFAULT_FORESIGHT_MULTIPLIERS.optimistic
      })
    }
    setMode('playground')
  }

  function resetPlayground() {
    setPlay({
      principal: Math.max(1, realEquity || 100),
      targetPct: Math.max(0.1, realTargetPct || 1),
      pessimisticMult: DEFAULT_FORESIGHT_MULTIPLIERS.pessimistic,
      optimisticMult: DEFAULT_FORESIGHT_MULTIPLIERS.optimistic
    })
    setTouched(false)
  }

  const principal = mode === 'real' ? realEquity : play.principal
  const targetPct = mode === 'real' ? realTargetPct : play.targetPct
  const rates: ForesightRates =
    mode === 'real'
      ? scenarioRates(realTargetPct, DEFAULT_FORESIGHT_MULTIPLIERS)
      : scenarioRates(play.targetPct, { pessimistic: play.pessimisticMult, optimistic: play.optimisticMult })

  const summaryByHorizon = useMemo(
    () => FORESIGHT_HORIZONS.map((h) => ({ ...h, summary: horizonSummary(principal, rates, h.days) })),
    [principal, rates.pessimistic, rates.realistic, rates.optimistic]
  )
  const series = useMemo(
    () => projectSeries(principal, rates, horizonDays),
    [principal, rates.pessimistic, rates.realistic, rates.optimistic, horizonDays]
  )
  const selected = summaryByHorizon.find((h) => h.days === horizonDays) ?? summaryByHorizon[1]
  const capitalMax = Math.max(1000, Math.ceil((realEquity || 100) * 5))
  const canProject = principal > 0

  return (
    <div className="space-y-4 pb-4">
      {/* Mode + horizon controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex rounded-xl border border-white/10 bg-black/20 p-1">
          <button
            onClick={() => setMode('real')}
            className={
              'flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium transition ' +
              (mode === 'real' ? 'bg-white/10 text-white' : 'text-slate-400 hover:text-slate-200')
            }
          >
            <Lock size={13} /> Real projections
          </button>
          <button
            onClick={openPlayground}
            className={
              'flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium transition ' +
              (mode === 'playground' ? 'bg-emerald-500/15 text-emerald-300' : 'text-slate-400 hover:text-slate-200')
            }
          >
            <SlidersHorizontal size={13} /> Playground
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-xl border border-white/10 bg-black/20 p-1">
            {FORESIGHT_HORIZONS.map((h) => (
              <button
                key={h.key}
                onClick={() => setHorizonDays(h.days)}
                className={
                  'rounded-lg px-3 py-1.5 text-xs font-semibold transition ' +
                  (horizonDays === h.days ? 'bg-sky-500/20 text-sky-200' : 'text-slate-400 hover:text-slate-200')
                }
              >
                {h.label}
              </button>
            ))}
          </div>
          <Button variant="ghost" size="sm" onClick={() => setLogScale((v) => !v)}>
            {logScale ? 'Log scale' : 'Linear scale'}
          </Button>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        {/* Controls / source */}
        <Card className="p-4">
          {mode === 'real' ? (
            <>
              <div className="mb-2 flex items-center gap-2 text-sm font-medium text-slate-200">
                <Lock size={14} className="text-slate-400" /> Rates from your target settings
              </div>
              <div className="space-y-2 text-xs text-slate-400">
                <div className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2">
                  <span>Daily goal</span>
                  <span className="font-medium text-slate-200">{goalText}</span>
                </div>
                <div className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2">
                  <span>Daily target rate</span>
                  <span className="font-medium text-emerald-300">{realTargetPct.toFixed(2)}% / day</span>
                </div>
                <div className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2">
                  <span>Starting equity ({state.settings.mode === 'paper' ? 'paper' : 'production'})</span>
                  <span className="font-medium text-slate-200">{fmtUsd(realEquity)}</span>
                </div>
                <div className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2">
                  <span>Pessimistic / Optimistic</span>
                  <span className="font-medium text-slate-200">
                    ×{DEFAULT_FORESIGHT_MULTIPLIERS.pessimistic} / ×{DEFAULT_FORESIGHT_MULTIPLIERS.optimistic}
                  </span>
                </div>
              </div>
              <div className="mt-3 text-[11px] leading-relaxed text-slate-500">
                Read-only projection. Rates: optimistic {rates.optimistic.toFixed(2)}%, realistic {rates.realistic.toFixed(2)}%, pessimistic {rates.pessimistic.toFixed(2)}% per day, compounded daily.
                Switch to <strong className="text-slate-300">Playground</strong> to test other targets.
              </div>
            </>
          ) : (
            <>
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
                  <SlidersHorizontal size={14} className="text-emerald-400" /> Playground
                </div>
                <Button variant="ghost" size="sm" onClick={resetPlayground}>
                  <RotateCcw size={12} /> Reset to target
                </Button>
              </div>
              <div className="space-y-2.5">
                <Slider
                  label="Starting capital"
                  hint="Principal compounded daily"
                  value={play.principal}
                  min={10}
                  max={capitalMax}
                  step={1}
                  display={fmtUsd(play.principal)}
                  onChange={(v) => {
                    setTouched(true)
                    setPlay((p) => ({ ...p, principal: v }))
                  }}
                />
                <Slider
                  label="Daily target rate"
                  hint={state.settings.goalType === 'pct' ? 'Realistic scenario (per day, net of fees)' : 'Realistic scenario derived from your amount goal'}
                  value={play.targetPct}
                  min={0.1}
                  max={20}
                  step={0.1}
                  display={`${play.targetPct.toFixed(1)}% / day`}
                  onChange={(v) => {
                    setTouched(true)
                    setPlay((p) => ({ ...p, targetPct: v }))
                  }}
                />
                <Slider
                  label="Pessimistic factor"
                  hint={`× target → ${rates.pessimistic.toFixed(2)}% / day`}
                  value={play.pessimisticMult}
                  min={0}
                  max={1}
                  step={0.05}
                  display={`×${play.pessimisticMult.toFixed(2)}`}
                  onChange={(v) => {
                    setTouched(true)
                    setPlay((p) => ({ ...p, pessimisticMult: v }))
                  }}
                />
                <Slider
                  label="Optimistic factor"
                  hint={`× target → ${rates.optimistic.toFixed(2)}% / day`}
                  value={play.optimisticMult}
                  min={1}
                  max={3}
                  step={0.05}
                  display={`×${play.optimisticMult.toFixed(2)}`}
                  onChange={(v) => {
                    setTouched(true)
                    setPlay((p) => ({ ...p, optimisticMult: v }))
                  }}
                />
              </div>
              <div className="mt-3 text-[11px] leading-relaxed text-slate-500">
                Live preview: pessimistic <strong className="text-amber-300">{rates.pessimistic.toFixed(2)}%</strong>, realistic{' '}
                <strong className="text-emerald-300">{rates.realistic.toFixed(2)}%</strong>, optimistic{' '}
                <strong className="text-sky-300">{rates.optimistic.toFixed(2)}%</strong> per day compounded over {selected.label}.
              </div>
            </>
          )}
        </Card>

        {/* Scenario cards */}
        <div className="grid gap-4 sm:grid-cols-3 xl:col-span-2">
          {selected.summary.map((s) => {
            const meta = SCENARIOS.find((x) => x.key === s.scenario)!
            return (
              <Card key={s.scenario} className="relative overflow-hidden p-4">
                <div className="pointer-events-none absolute -right-10 -top-10 h-28 w-28 rounded-full opacity-15 blur-2xl" style={{ background: meta.color }} />
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-medium text-slate-200">
                    <span className="h-2 w-2 rounded-full" style={{ background: meta.color }} />
                    {meta.label}
                  </div>
                  <Badge tone={meta.tone}>{s.ratePct.toFixed(2)}%/day</Badge>
                </div>
                <div className="mt-3 text-2xl font-semibold tracking-tight text-white tabular-nums">{fmtCompactUsd(s.value)}</div>
                <div className="mt-1 text-[11px] text-slate-400">in {selected.label}</div>
                <div className="mt-3 space-y-1 text-[11px]">
                  <div className="flex justify-between">
                    <span className="text-slate-500">Gain</span>
                    <span className="tabular-nums text-emerald-300">+{fmtCompactUsd(s.gain)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Multiple</span>
                    <span className="tabular-nums text-slate-200">×{fmtCompactUsd(s.multiple).replace('$', '')}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Net total</span>
                    <span className="tabular-nums text-slate-300">{fmtPct((Math.pow(1 + s.ratePct / 100, horizonDays) - 1) * 100, 1)}</span>
                  </div>
                </div>
              </Card>
            )
          })}
        </div>
      </div>

      {/* Chart + all horizons table */}
      <div className="grid gap-4 xl:grid-cols-3">
        <Card className="p-4 xl:col-span-2">
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
              <Sparkles size={15} className="text-emerald-400" /> Compound projection — next {selected.label}
            </div>
            <span className="text-[11px] text-slate-500">starting {fmtUsd(principal)} · {logScale ? 'log' : 'linear'} scale</span>
          </div>
          {canProject ? (
            <ForesightChart series={series} logScale={logScale} />
          ) : (
            <div className="flex h-[320px] items-center justify-center text-xs text-slate-500">Set a positive starting capital to project.</div>
          )}
        </Card>

        <Card className="p-4">
          <div className="mb-3 text-sm font-medium text-slate-200">All horizons</div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-slate-500">
                <tr>
                  <th className="pb-2 font-medium">Scenario</th>
                  {FORESIGHT_HORIZONS.map((h) => (
                    <th key={h.key} className="pb-2 text-right font-medium">
                      {h.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {SCENARIOS.map((sc) => (
                  <tr key={sc.key}>
                    <td className="py-2">
                      <div className="flex items-center gap-1.5 text-slate-200">
                        <span className="h-1.5 w-1.5 rounded-full" style={{ background: sc.color }} />
                        {sc.label}
                      </div>
                      <div className="text-[10px] text-slate-500">{rates[sc.key].toFixed(2)}%/day</div>
                    </td>
                    {FORESIGHT_HORIZONS.map((h) => {
                      const v = futureValue(principal, rates[sc.key], h.days)
                      return (
                        <td key={h.key} className="py-2 text-right tabular-nums text-slate-200">
                          {fmtCompactUsd(v)}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-3 space-y-1 border-t border-white/[0.06] pt-3 text-[11px] text-slate-500">
            <div className="flex justify-between">
              <span>Daily target</span>
              <span className="text-slate-300">{targetPct.toFixed(2)}%</span>
            </div>
            <div className="flex justify-between">
              <span>30-day multiple (realistic)</span>
              <span className="text-slate-300">×{(Math.pow(1 + rates.realistic / 100, 30)).toFixed(2)}</span>
            </div>
            <div className="flex justify-between">
              <span>1-year multiple (realistic)</span>
              <span className="text-slate-300">×{(Math.pow(1 + rates.realistic / 100, 365)).toExponential(2)}</span>
            </div>
          </div>
        </Card>
      </div>

      <div className="flex items-start gap-2 rounded-xl border border-amber-400/15 bg-amber-500/[0.05] px-3 py-2.5 text-[11px] leading-relaxed text-amber-100/70">
        <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-400/80" />
        <div>
          These are deterministic compound projections from the rates above, not forecasts or guarantees. They assume every calendar day compounds at the same net rate — losing days, fees beyond the net rate, slippage and taxes are not modelled. A high daily rate compounds to extreme numbers (e.g. +6%/day ≈ ×5.7 in 30 days, ×185 in 90 days, millions of times in a year).
        </div>
      </div>
    </div>
  )
}
