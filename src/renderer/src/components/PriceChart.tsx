import React, { useEffect, useRef, useState } from 'react'
import { createChart, CandlestickSeries, LineSeries, ColorType, type IChartApi, type UTCTimestamp } from 'lightweight-charts'
import { RefreshCw } from 'lucide-react'
import type { ChartPayload } from '../../../shared/types'
import { Badge, Button } from '../ui'

const GRANS = ['1h', '4h', '1d'] as const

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

export default function PriceChart({ product }: { product: string }) {
  const [gran, setGran] = useState<(typeof GRANS)[number]>('1h')
  const [data, setData] = useState<ChartPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const mainRef = useRef<HTMLDivElement>(null)
  const rsiRef = useRef<HTMLDivElement>(null)

  async function load(p = product, g = gran) {
    setLoading(true)
    setErr(null)
    try {
      const payload = await window.api.chart.get(p, g)
      setData(payload)
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load(product, gran)
  }, [product, gran])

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
    chart.timeScale().fitContent()

    const ro = new ResizeObserver(() => {
      if (mainRef.current) chart.applyOptions({ width: mainRef.current.clientWidth, height: mainRef.current.clientHeight })
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      chart.remove()
    }
  }, [data])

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
    chart.timeScale().fitContent()
    const ro = new ResizeObserver(() => {
      if (rsiRef.current) chart.applyOptions({ width: rsiRef.current.clientWidth, height: rsiRef.current.clientHeight })
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      chart.remove()
    }
  }, [data])

  const lastIdx = data ? data.candles.length - 1 : -1
  const atrNow = data && lastIdx >= 0 ? data.atr[lastIdx] : null
  const closeNow = data && lastIdx >= 0 ? data.candles[lastIdx].close : null
  const atrPct = atrNow && closeNow ? (atrNow / closeNow) * 100 : null

  return (
    <div className="flex h-full flex-col">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border border-white/10 bg-black/20 p-0.5">
          {GRANS.map((g) => (
            <button
              key={g}
              onClick={() => setGran(g)}
              className={'rounded-md px-2.5 py-1 text-[11px] font-medium transition ' + (gran === g ? 'bg-white/10 text-white' : 'text-slate-400 hover:text-slate-200')}
            >
              {g}
            </button>
          ))}
        </div>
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
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => load()} disabled={loading}>
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
        </Button>
      </div>
      {err ? <div className="mb-2 rounded-lg border border-rose-400/20 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{err}</div> : null}
      {!data && loading ? <div className="flex flex-1 items-center justify-center text-xs text-slate-500">Loading chart…</div> : null}
      <div ref={mainRef} className="h-[290px] w-full" />
      <div className="mt-1 flex items-center justify-between">
        <span className="text-[10px] uppercase tracking-wider text-slate-500">RSI(14)</span>
        <span className="text-[10px] text-slate-500">{data ? `${data.candles.length} bars · ${gran}` : ''}</span>
      </div>
      <div ref={rsiRef} className="h-[95px] w-full" />
    </div>
  )
}
