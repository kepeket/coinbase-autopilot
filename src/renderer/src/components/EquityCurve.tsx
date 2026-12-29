import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createChart, AreaSeries, ColorType, LineStyle, type IChartApi, type UTCTimestamp } from 'lightweight-charts'
import { fmtUsd } from '../ui'

interface EquityPoint {
  ts: string
  equity: number
}

function fmtTsUtc(ts: string): string {
  const d = new Date(ts)
  if (!Number.isFinite(d.getTime())) return ts
  return (
    d.toLocaleString('en-US', {
      timeZone: 'UTC',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }) + ' UTC'
  )
}

export default function EquityCurve({ points }: { points: EquityPoint[] }) {
  const ref = useRef<HTMLDivElement>(null)
  const [tip, setTip] = useState<{ left: number; top: number; ts: string; equity: number; pct: number } | null>(null)

  const dataKey = points.map((p) => `${p.ts}|${p.equity}`).join(';')
  const series = useMemo(() => {
    const byTime = new Map<number, EquityPoint & { time: number }>()
    for (const p of points) {
      const t = Math.floor(new Date(p.ts).getTime() / 1000)
      if (!Number.isFinite(t)) continue
      byTime.set(t, { ...p, time: t })
    }
    return [...byTime.values()].sort((a, b) => a.time - b.time)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataKey])

  useEffect(() => {
    const el = ref.current
    if (!el || series.length < 2) return
    setTip(null)
    const up = series[series.length - 1].equity >= series[0].equity
    const line = up ? '#34d399' : '#fb7185'
    const chart: IChartApi = createChart(el, {
      width: el.clientWidth || undefined,
      height: el.clientHeight || 160,
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: '#64748b', fontSize: 10, attributionLogo: false },
      grid: { vertLines: { visible: false }, horzLines: { color: 'rgba(148,163,184,0.05)' } },
      rightPriceScale: { visible: false },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
      crosshair: {
        vertLine: { visible: true, color: 'rgba(148,163,184,0.35)', width: 1, labelVisible: false, style: LineStyle.Dashed },
        horzLine: { visible: true, color: 'rgba(148,163,184,0.2)', width: 1, labelVisible: false }
      },
      handleScroll: false,
      handleScale: false
    })

    const area = chart.addSeries(AreaSeries, {
      lineColor: line,
      topColor: up ? 'rgba(52,211,153,0.22)' : 'rgba(251,113,133,0.22)',
      bottomColor: up ? 'rgba(52,211,153,0)' : 'rgba(251,113,133,0)',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: true,
      crosshairMarkerRadius: 4,
      crosshairMarkerBorderColor: '#0b1220',
      crosshairMarkerBackgroundColor: line
    })

    const byTime = new Map<number, EquityPoint>()
    for (const p of series) byTime.set(p.time, p)
    area.setData(series.map((p) => ({ time: p.time as UTCTimestamp, value: p.equity })))
    chart.timeScale().fitContent()

    const firstEq = series[0].equity
    chart.subscribeCrosshairMove((param) => {
      if (
        !param.point ||
        param.time === undefined ||
        param.point.x < 0 ||
        param.point.y < 0 ||
        param.point.x > el.clientWidth ||
        param.point.y > el.clientHeight
      ) {
        setTip(null)
        return
      }
      const p = byTime.get(Number(param.time))
      if (!p) {
        setTip(null)
        return
      }
      const w = el.clientWidth
      setTip({
        left: Math.max(84, Math.min(w - 84, param.point.x)),
        top: Math.max(2, param.point.y - 12),
        ts: p.ts,
        equity: p.equity,
        pct: firstEq > 0 ? (p.equity / firstEq - 1) * 100 : 0
      })
    })

    const ro = new ResizeObserver(() => {
      if (ref.current) chart.applyOptions({ width: ref.current.clientWidth, height: ref.current.clientHeight })
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      chart.remove()
    }
  }, [series])

  if (series.length < 2) {
    return <div className="flex h-40 items-center justify-center text-xs text-slate-500">Equity curve appears after a few cycles</div>
  }

  return (
    <div className="relative">
      <div ref={ref} className="h-40 w-full" />
      {tip ? (
        <div
          className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-lg border border-white/10 bg-[#0b1220]/95 px-2.5 py-1.5 text-[11px] shadow-xl backdrop-blur"
          style={{ left: tip.left, top: tip.top }}
        >
          <div className="text-slate-400">{fmtTsUtc(tip.ts)}</div>
          <div className="mt-0.5 flex items-baseline gap-1.5">
            <span className="font-semibold tabular-nums text-white">{fmtUsd(tip.equity)}</span>
            <span className={'tabular-nums text-[10px] ' + (tip.pct >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
              {tip.pct >= 0 ? '+' : ''}
              {tip.pct.toFixed(2)}%
            </span>
          </div>
        </div>
      ) : null}
      <div className="mt-0.5 flex justify-between text-[10px] text-slate-500">
        <span>{fmtTsUtc(series[0].ts).replace(/ UTC$/, '')}</span>
        <span>{fmtUsd(series[series.length - 1].equity)}</span>
      </div>
    </div>
  )
}
