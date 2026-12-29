export interface Candle {
  start: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

/** Normalize CLI candle rows (strings, newest first) into oldest→newest numeric candles. */
export function normalizeCandles(raw: any[]): Candle[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((c) => ({
      start: Number(c.start),
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
      volume: Number(c.volume)
    }))
    .filter((c) => [c.open, c.high, c.low, c.close].every(Number.isFinite))
    .sort((a, b) => a.start - b.start)
}

export function emaSeries(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null)
  if (period <= 0 || values.length < period) return out
  const k = 2 / (period + 1)
  let seed = 0
  for (let i = 0; i < period; i++) seed += values[i]
  let e = seed / period
  out[period - 1] = e
  for (let i = period; i < values.length; i++) {
    e = values[i] * k + e * (1 - k)
    out[i] = e
  }
  return out
}

export function ema(values: number[], period: number): number | null {
  const s = emaSeries(values, period)
  return s.length ? s[s.length - 1] : null
}

export function rsiSeries(closes: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null)
  if (period <= 0 || closes.length <= period) return out
  let gain = 0
  let loss = 0
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1]
    if (d >= 0) gain += d
    else loss -= d
  }
  gain /= period
  loss /= period
  out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss)
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1]
    gain = (gain * (period - 1) + Math.max(d, 0)) / period
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss)
  }
  return out
}

export function rsi(closes: number[], period = 14): number | null {
  const s = rsiSeries(closes, period)
  return s.length ? s[s.length - 1] : null
}

export function atrSeries(candles: Candle[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(candles.length).fill(null)
  if (period <= 0 || candles.length <= period) return out
  const trs: number[] = [0]
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high
    const l = candles[i].low
    const pc = candles[i - 1].close
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)))
  }
  let a = 0
  for (let i = 1; i <= period; i++) a += trs[i]
  a /= period
  out[period] = a
  for (let i = period + 1; i < candles.length; i++) {
    a = (a * (period - 1) + trs[i]) / period
    out[i] = a
  }
  return out
}

export function atr(candles: Candle[], period = 14): number | null {
  const s = atrSeries(candles, period)
  return s.length ? s[s.length - 1] : null
}

export function swingLow(candles: Candle[], lookback: number): number | null {
  if (!candles.length) return null
  const slice = candles.slice(-lookback)
  return Math.min(...slice.map((c) => c.low))
}

export function swingHigh(candles: Candle[], lookback: number): number | null {
  if (!candles.length) return null
  const slice = candles.slice(-lookback)
  return Math.max(...slice.map((c) => c.high))
}

export function pctChange(from: number, to: number): number {
  return from > 0 ? (to / from - 1) * 100 : 0
}
