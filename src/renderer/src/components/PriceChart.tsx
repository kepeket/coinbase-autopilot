import React, { useEffect, useRef, useState } from 'react'
import { createChart, CandlestickSeries, LineSeries, ColorType, LineStyle, type IChartApi, type UTCTimestamp } from 'lightweight-charts'
import { RefreshCw } from 'lucide-react'
import type { ChartPayload, PositionChartFill } from '../../../shared/types'
import { Badge, Button } from '../ui'

const GRANS = ['1h', '4h', '1d'] as const
const RANGES = ['48h', '7d', '30d', '1y'] as const
type RangeKey = (typeof RANGES)[number]
const RANGE_GRAN: Record<RangeKey, string> = { '48h': '15m', '7d': '1h', '30d': '4h', '1y': '1d' }
const RANGE_SEC: Record<RangeKey, number> = { '48h': 48 * 3600, '7d': 7 * 86400, '30d': 30 * 86400, '1y': 365 * 86400 }

function toLineData(times: number[], values: (number | null)[]) {
  const out: { time: UTCTimestamp; value: number }[] = []
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    if (v !== null && Number.isFinite(v)) out.push({ time: times[i] as UTCTimestamp, value: v })
  }
  return out
}

function fmtVal(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return Number(v.toPrecision(5)).toLocaleString('en-US', { maximumFractionDigits: 8 })
}

export default function PriceChart({ product, ranges = false }: { product: string; ranges?: boolean }) {
  const [gran, setGran] = useState<(typeof GRANS)[number]>('1h')
  const [range, setRange] = useState<RangeKey>('48h')
  const [data, setData] = useState<ChartPayload | null>(null)
  const [fills, setFills] = useState<PositionChartFill[]>([])
  const [lastBuyPrice, setLastBuyPrice] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const mainRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<SVGSVGElement>(null)
  const rsiRef = useRef<HTMLDivElement>(null)

  const effectiveGran = ranges ? RANGE_GRAN[range] : gran

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setLoading(true)
      setErr(null)
      try {
        if (ranges) {
          const res = await window.api.positions.chart(product, range)
          if (cancelled) return
          setData(res.chart)
          setFills(res.fills || [])
          setLastBuyPrice(res.lastBuyPrice ?? null)
        } else {
          const payload = await window.api.chart.get(product, gran)
          if (cancelled) return
          setData(payload)
          setFills([])
          setLastBuyPrice(null)
        }
      } catch (e: any) {
        if (!cancelled) setErr(e?.message || String(e))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [product, gran, range, ranges, reloadTick])

  // main chart
  useEffect(() => {
    const el = mainRef.current
    if (!el || !data || !data.candles.length) return
    const chart: IChartApi = createChart(el, {
      height: el.clientHeight || 300,
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: '#7c8aa5',
        fontSize: 10,
        attributionLogo: false
      },
      grid: {
        vertLines: { color: 'rgba(148,163,184,0.06)' },
        horzLines: { color: 'rgba(148,163,184,0.06)' }
      },
      rightPriceScale: { borderColor: 'rgba(148,163,184,0.12)' },
      timeScale: { borderColor: 'rgba(148,163,184,0.12)', timeVisible: true, secondsVisible: false },
      crosshair: { vertLine: { color: 'rgba(148,163,184,0.25)', labelBackgroundColor: '#1e293b' }, horzLine: { color: 'rgba(148,163,184,0.25)', labelBackgroundColor: '#1e293b' } }
    })
    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#34d399',
      downColor: '#fb7185',
      borderVisible: false,
      wickUpColor: '#34d399',
      wickDownColor: '#fb7185'
    })
    const times = data.candles.map((c) => c.time)
    candleSeries.setData(
      data.candles.map((c) => ({ time: c.time as UTCTimestamp, open: c.open, high: c.high, low: c.low, close: c.close }))
    )

    // Horizontal dotted line at the most recent purchase price (position chart only).
    if (ranges && lastBuyPrice != null && Number.isFinite(lastBuyPrice) && lastBuyPrice > 0) {
      candleSeries.createPriceLine({
        price: lastBuyPrice,
        color: '#fbbf24',
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: 'Last buy'
      })
    }

    const lines: [string, string, (number | null)[]][] = [
      ['EMA20', '#38bdf8', data.ema20],
      ['EMA50', '#f59e0b', data.ema50],
      ['EMA200', '#a78bfa', data.ema200]
    ]
    for (const [, color, series] of lines) {
      const d = toLineData(times, series)
      if (!d.length) continue
      const ls = chart.addSeries(LineSeries, { color, lineWidth: 1, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false })
      ls.setData(d)
    }

    if (ranges) {
      const last = times[times.length - 1]
      const cutoff = last - RANGE_SEC[range]
      let idx = times.findIndex((t) => t >= cutoff)
      if (idx < 0) idx = 0
      chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, idx - 0.5), to: times.length - 1 + 2 })
    } else {
      chart.timeScale().fitContent()
    }

    // Buy/sell trade markers overlay (green/red vertical bars + red cross at sell price).
    const drawOverlay = () => {
      const svg = overlayRef.current
      if (!svg) return
      while (svg.firstChild) svg.removeChild(svg.firstChild)
      if (!ranges || !fills.length) return
      const width = el.clientWidth
      const height = el.clientHeight
      svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
      const bottom = Math.max(0, height - 28)
      const NS = 'http://www.w3.org/2000/svg'
      const addLine = (x1: number, y1: number, x2: number, y2: number, stroke: string, sw: number, opacity = 1) => {
        const line = document.createElementNS(NS, 'line')
        line.setAttribute('x1', String(x1))
        line.setAttribute('y1', String(y1))
        line.setAttribute('x2', String(x2))
        line.setAttribute('y2', String(y2))
        line.setAttribute('stroke', stroke)
        line.setAttribute('stroke-width', String(sw))
        line.setAttribute('stroke-opacity', String(opacity))
        line.setAttribute('stroke-linecap', 'round')
        svg.appendChild(line)
      }
      const snapTime = (tSec: number): number | null => {
        let lo = 0
        let hi = times.length - 1
        let ans = -1
        while (lo <= hi) {
          const mid = (lo + hi) >> 1
          if (times[mid] <= tSec) {
            ans = mid
            lo = mid + 1
          } else hi = mid - 1
        }
        return ans >= 0 ? times[ans] : null
      }
      for (const f of fills) {
        const snapped = snapTime(f.time / 1000)
        if (snapped == null) continue
        const x = chart.timeScale().timeToCoordinate(snapped as UTCTimestamp)
        if (x == null || x < -2 || x > width + 2) continue
        if (f.side === 'BUY') {
          addLine(x, 0, x, bottom, '#34d399', 2, 0.85)
        } else if (f.side === 'SELL') {
          addLine(x, 0, x, bottom, '#fb7185', 2, 0.85)
          const y = candleSeries.priceToCoordinate(f.price)
          if (y != null && y >= 0 && y <= bottom) {
            const r = 5
            addLine(x - r, y - r, x + r, y + r, '#fb7185', 2.2)
            addLine(x - r, y + r, x + r, y - r, '#fb7185', 2.2)
          }
        }
      }
    }
    drawOverlay()
    chart.timeScale().subscribeVisibleLogicalRangeChange(drawOverlay)

    const ro = new ResizeObserver(() => {
      if (mainRef.current) chart.applyOptions({ width: mainRef.current.clientWidth, height: mainRef.current.clientHeight })
      drawOverlay()
    })
    ro.observe(el)
    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(drawOverlay)
      ro.disconnect()
      chart.remove()
    }
  }, [data, fills, lastBuyPrice, range, ranges])

  // RSI pane
  useEffect(() => {
    const el = rsiRef.current
    if (!el || !data || !data.candles.length) return
    const chart = createChart(el, {
      height: el.clientHeight || 100,
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: '#7c8aa5', fontSize: 10, attributionLogo: false },
      grid: { vertLines: { color: 'rgba(148,163,184,0.05)' }, horzLines: { color: 'rgba(148,163,184,0.05)' } },
      rightPriceScale: { borderColor: 'rgba(148,163,184,0.12)', scaleMargins: { top: 0.1, bottom: 0.1 } },
      timeScale: { visible: false },
      crosshair: { vertLine: { visible: false }, horzLine: { visible: false } }
    })
    const times = data.candles.map((c) => c.time)
    const rsiData = toLineData(times, data.rsi)
    if (rsiData.length) {
      const ls = chart.addSeries(LineSeries, { color: '#c084fc', lineWidth: 1, lastValueVisible: true, priceLineVisible: false, crosshairMarkerVisible: false })
      ls.setData(rsiData)
      ls.createPriceLine({ price: 70, color: 'rgba(251,113,133,0.45)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' })
      ls.createPriceLine({ price: 30, color: 'rgba(52,211,153,0.45)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' })
      ls.createPriceLine({ price: 50, color: 'rgba(148,163,184,0.25)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' })
    }
    if (ranges) {
      const last = times[times.length - 1]
      const cutoff = last - RANGE_SEC[range]
      let idx = times.findIndex((t) => t >= cutoff)
      if (idx < 0) idx = 0
      chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, idx - 0.5), to: times.length - 1 + 2 })
    } else {
      chart.timeScale().fitContent()
    }
    const ro = new ResizeObserver(() => {
      if (rsiRef.current) chart.applyOptions({ width: rsiRef.current.clientWidth, height: rsiRef.current.clientHeight })
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      chart.remove()
    }
  }, [data, range, ranges])

  const lastIdx = data ? data.candles.length - 1 : -1
  const atrNow = data && lastIdx >= 0 ? data.atr[lastIdx] : null
  const closeNow = data && lastIdx >= 0 ? data.candles[lastIdx].close : null
  const atrPct = atrNow && closeNow ? (atrNow / closeNow) * 100 : null

  return (
    <div className="flex h-full flex-col">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border border-white/10 bg-black/20 p-0.5">
          {ranges
            ? RANGES.map((r) => (
                <button
                  key={r}
                  onClick={() => setRange(r)}
                  className={'rounded-md px-2.5 py-1 text-[11px] font-medium transition ' + (range === r ? 'bg-white/10 text-white' : 'text-slate-400 hover:text-slate-200')}
                >
                  {r}
                </button>
              ))
            : GRANS.map((g) => (
                <button
                  key={g}
                  onClick={() => setGran(g)}
                  className={'rounded-md px-2.5 py-1 text-[11px] font-medium transition ' + (gran === g ? 'bg-white/10 text-white' : 'text-slate-400 hover:text-slate-200')}
                >
                  {g}
                </button>
              ))}
        </div>
        {ranges ? (
          <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-400">
            <span className="inline-flex items-center gap-1"><span className="inline-block h-3 w-0.5 rounded bg-emerald-400" /> buy</span>
            <span className="inline-flex items-center gap-1"><span className="inline-block h-3 w-0.5 rounded bg-rose-400" /> sell <span className="font-semibold text-rose-300">×</span></span>
            <span className="inline-flex items-center gap-1"><span className="inline-block w-3 border-t border-dotted border-amber-300" /> last buy</span>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
          {data ? (
            <>
              <Badge tone="blue">EMA20 {fmtVal(data.ema20[lastIdx])}</Badge>
              <Badge tone="amber">EMA50 {fmtVal(data.ema50[lastIdx])}</Badge>
              <Badge tone="violet">EMA200 {fmtVal(data.ema200[lastIdx])}</Badge>
              <Badge tone="cyan">RSI {data.rsi[lastIdx] != null ? data.rsi[lastIdx]!.toFixed(1) : '—'}</Badge>
              <Badge tone="slate">ATR {atrPct != null ? atrPct.toFixed(2) + '%' : '—'}</Badge>
            </>
          ) : null}
        </div>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setReloadTick((n) => n + 1)} disabled={loading}>
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
        </Button>
      </div>
      {err ? <div className="mb-2 rounded-lg border border-rose-400/20 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{err}</div> : null}
      {!data && loading ? <div className="flex flex-1 items-center justify-center text-xs text-slate-500">Loading chart…</div> : null}
      <div className="relative">
        <div ref={mainRef} className="h-[290px] w-full" />
        <svg ref={overlayRef} className="pointer-events-none absolute inset-0 h-full w-full overflow-visible" />
      </div>
      <div className="mt-1 flex items-center justify-between">
        <span className="text-[10px] uppercase tracking-wider text-slate-500">RSI(14)</span>
        <span className="text-[10px] text-slate-500">{data ? `${data.candles.length} bars · ${effectiveGran}` : ''}</span>
      </div>
      <div ref={rsiRef} className="h-[95px] w-full" />
    </div>
  )
}
