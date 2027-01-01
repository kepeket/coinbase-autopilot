import type { Candle } from '../shared/indicators'
import { ema } from '../shared/indicators'
import { MAJOR_BASES, STABLECOINS } from '../shared/defaults'
import type { Candidate, FeeRates, ProductInfo, Settings } from '../shared/types'
import type { ReplayDb } from './db'
import { GRAN_SECONDS } from './fetch'
import {
  candidateFromSnapshot,
  snapshotFromCandles,
  type AnalysisSnapshot,
  type CandidateParams
} from '../main/services/analyze'

const DAY = 86400
const MAX_BARS = 300

export interface MarketStore {
  products: ProductInfo[]
  byId: Map<string, ProductInfo>
  h1: Map<string, Candle[]>
  h4: Map<string, Candle[]>
  d1: Map<string, Candle[]>
}

export function loadMarketStore(db: ReplayDb, fromSec: number, toSec: number): MarketStore {
  const products = db.getProducts()
  const h1 = new Map<string, Candle[]>()
  const h4 = new Map<string, Candle[]>()
  const d1 = new Map<string, Candle[]>()
  for (const p of products) {
    h1.set(p.product_id, db.getCandles(p.product_id, '1h', fromSec - 320 * 3600, toSec))
    h4.set(p.product_id, db.getCandles(p.product_id, '4h', fromSec - 320 * 14400, toSec))
    d1.set(p.product_id, db.getCandles(p.product_id, '1d', fromSec - 320 * 86400, toSec))
  }
  return { products, byId: new Map(products.map((p) => [p.product_id, p])), h1, h4, d1 }
}

/** Last completed 1m close strictly before `t` (for the opening mark of a day). */
function prevClose(db: ReplayDb, product: string, dayStart: number): number | null {
  const rows = db
    .db.prepare('SELECT close FROM candles WHERE product = ? AND gran = ? AND start < ? AND start + 60 <= ? ORDER BY start DESC LIMIT 1')
    .get(product, '1m', dayStart, dayStart) as any
  return rows ? Number(rows.close) : null
}

/** Index of last element with start <= value. */
function upperIndex(arr: Candle[], value: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid].start <= value) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}

function floorToGran(t: number, granSec: number): number {
  return Math.floor(t / granSec) * granSec
}

export interface DayMarketOptions {
  /** Assumed spread in bps for scoring/fills (historical order books are unavailable). */
  spreadBpsFor?: (product: string, volUsd: number) => number
  /** Stress multiplier applied to the spread proxy (default 1). */
  spreadMultiplier?: number
}

const defaultSpread = (_product: string, volUsd: number): number => (volUsd >= 10_000_000 ? 4 : volUsd >= 1_000_000 ? 7 : 12)

export class DayMarket {
  readonly dayStart: number
  readonly dayEnd: number
  private m1: Map<string, Map<number, Candle>> = new Map()
  private dayM1List: Map<string, Candle[]> = new Map()
  private starts: Map<string, Map<number, number>> = new Map()
  private prevClose: Map<string, number> = new Map()
  private snapshots: Map<number, Map<string, AnalysisSnapshot | null>> = new Map()
  private spreads: (product: string, volUsd: number) => number
  private swingCache: Map<string, number | null> = new Map()

  constructor(
    private store: MarketStore,
    private db: ReplayDb,
    dayStart: number,
    opts: DayMarketOptions = {}
  ) {
    this.dayStart = dayStart
    this.dayEnd = dayStart + DAY
    const baseSpread = opts.spreadBpsFor || defaultSpread
    const mult = opts.spreadMultiplier ?? 1
    this.spreads = (product, volUsd) => baseSpread(product, volUsd) * mult
    for (const p of store.products) {
      const list = db.getCandles(p.product_id, '1m', dayStart, dayStart + DAY - 60)
      const map = new Map<number, Candle>()
      for (const c of list) map.set(c.start, c)
      this.m1.set(p.product_id, map)
      this.dayM1List.set(p.product_id, list)
      this.prevClose.set(p.product_id, prevClose(db, p.product_id, dayStart) ?? list[0]?.open ?? 0)
    }
  }

  /** Close of the 1m candle covering [t-60, t); forward-fills from the previous known close. */
  markAt(product: string, t: number): number {
    const map = this.m1.get(product)
    if (!map) return 0
    const s = floorToGran(t, 60) - 60
    let cur = s
    for (let i = 0; i < 180; i++) {
      const c = map.get(cur)
      if (c) return c.close
      cur -= 60
      if (cur < this.dayStart) break
    }
    return this.prevClose.get(product) || 0
  }

  /** Return the 1m candle whose close is at `t` (or null if none). */
  candleEndingAt(product: string, t: number): Candle | null {
    return this.m1.get(product)?.get(t - 60) || null
  }

  private partialBar(product: string, barStart: number, t: number): Candle | null {
    const list = this.dayM1List.get(product)
    if (!list || t <= barStart) return null
    const from = Math.max(barStart, this.dayStart)
    let o = 0
    let h = 0
    let l = 0
    let c = 0
    let v = 0
    for (const bar of list) {
      if (bar.start < from) continue
      if (bar.start + 60 > t) break
      if (!o) {
        o = bar.open
        h = bar.high
        l = bar.low
      } else {
        if (bar.high > h) h = bar.high
        if (bar.low < l) l = bar.low
      }
      c = bar.close
      v += bar.volume
    }
    if (!o) {
      const prev = this.markAt(product, from)
      if (!(prev > 0)) return null
      return { start: barStart, open: prev, high: prev, low: prev, close: prev, volume: 0 }
    }
    return { start: barStart, open: o, high: h, low: l, close: c, volume: v }
  }

  /** Candles up to time t, including the live in-progress bar (matching live Coinbase data). */
  candlesUpTo(product: string, gran: string, t: number): Candle[] {
    const gsec = GRAN_SECONDS[gran]
    const arr = gran === '1h' ? this.store.h1.get(product) : gran === '4h' ? this.store.h4.get(product) : this.store.d1.get(product)
    if (!arr) return []
    // Completed bars: barStart + gsec <= t
    const lastCompletedIdx = upperIndex(arr, t - gsec)
    const startIdx = Math.max(0, lastCompletedIdx - (MAX_BARS - 2))
    const out: Candle[] = lastCompletedIdx >= 0 ? arr.slice(startIdx, lastCompletedIdx + 1) : []
    // Current partial bar (barStart = floor(t/gsec)*gsec), unless t is exactly on a boundary
    const barStart = floorToGran(t, gsec)
    if (t > barStart) {
      const partial = this.partialBar(product, barStart, t)
      if (partial) out.push(partial)
    }
    if (out.length > MAX_BARS) out.splice(0, out.length - MAX_BARS)
    return out
  }

  private derivedProduct(p: ProductInfo, t: number, h1: Candle[]): ProductInfo {
    const mark = this.markAt(p.product_id, t)
    const price = mark > 0 ? mark : Number(p.price) || 0
    const last24 = h1.slice(-24)
    const volBase = last24.reduce((s, c) => s + c.volume, 0)
    let pct24 = 0
    if (h1.length >= 25) {
      const ref = h1[h1.length - 25].close
      if (ref > 0) pct24 = (price / ref - 1) * 100
    }
    return {
      ...p,
      price: String(price),
      volume_24h: String(volBase),
      price_percentage_change_24h: String(pct24)
    }
  }

  snapshot(product: string, t: number): AnalysisSnapshot | null {
    let byProduct = this.snapshots.get(t)
    if (!byProduct) {
      byProduct = new Map()
      this.snapshots.set(t, byProduct)
    }
    if (byProduct.has(product)) return byProduct.get(product) ?? null
    const meta = this.store.byId.get(product)
    let snap: AnalysisSnapshot | null = null
    if (meta) {
      const h1 = this.candlesUpTo(product, '1h', t)
      const h4 = this.candlesUpTo(product, '4h', t)
      const d1 = this.candlesUpTo(product, '1d', t)
      const p = this.derivedProduct(meta, t, h1)
      const mark = Number(p.price) || 0
      const volUsd = Number(p.volume_24h || 0) * mark
      const spreadBps = this.spreads(product, volUsd)
      const half = spreadBps / 20000
      const bid = mark * (1 - half)
      const ask = mark * (1 + half)
      snap = snapshotFromCandles({
        p,
        bid,
        ask,
        h1,
        h4,
        d1,
        fees: { maker: 0, taker: 0 },
        tpAtrMult: 2,
        minRiskReward: 0,
        limitGapPct: 0
      })
    }
    byProduct.set(product, snap)
    return snap
  }

  candidatesAt(t: number, settings: Settings, held: string[], fees: FeeRates, topN = 12): Candidate[] {
    const u = settings.universe
    const caps = settings.policy.caps
    const params: CandidateParams = {
      fees,
      tpAtrMult: caps.tpAtrMult,
      minRiskReward: caps.minRiskReward,
      limitGapPct: caps.limitGapPct
    }
    const tradable: { snap: AnalysisSnapshot; pct: number; volUsd: number; product: string }[] = []
    for (const p of this.store.products) {
      const base = p.product_id.split('-')[0]
      if ((p.product_type || 'SPOT') !== 'SPOT') continue
      if (p.status !== 'online') continue
      if (!p.product_id.endsWith('-USDC')) continue
      if (base === 'USDC' || base === 'USD') continue
      if (u.excludeStablecoins && STABLECOINS.has(base)) continue
      if (!u.includeMajors && MAJOR_BASES.has(base)) continue
      const snap = this.snapshot(p.product_id, t)
      if (!snap) continue
      if (!(snap.price > 0)) continue
      if (snap.volUsd < u.minVolumeUsd) continue
      tradable.push({ snap, pct: snap.pct24, volUsd: snap.volUsd, product: p.product_id })
    }
    tradable.sort((a, b) => b.pct - a.pct)
    const shortlist = new Map<string, AnalysisSnapshot>()
    for (const r of tradable.slice(0, topN)) shortlist.set(r.product, r.snap)
    const heldSet = new Set(held)
    for (const h of heldSet) {
      const r = tradable.find((x) => x.product === h)
      if (r) shortlist.set(h, r.snap)
    }
    const out: Candidate[] = []
    for (const snap of shortlist.values()) {
      const c = candidateFromSnapshot(snap, params)
      if (c.spreadBps <= u.maxSpreadBps * 2) out.push(c)
    }
    return out.sort((a, b) => b.score - a.score)
  }

  /** Proxy quote at time t (mid = 1m close, spread from the volume-based proxy). */
  quoteAt(product: string, t: number): { bid: number; ask: number; mid: number; spreadBps: number } | null {
    const mark = this.markAt(product, t)
    if (!(mark > 0)) return null
    const h1 = this.candlesUpTo(product, '1h', t)
    const meta = this.store.byId.get(product)
    const volBase = h1.slice(-24).reduce((s, c) => s + c.volume, 0)
    const volUsd = volBase * mark
    const spreadBps = this.spreads(product, volUsd)
    const half = spreadBps / 20000
    return { bid: mark * (1 - half), ask: mark * (1 + half), mid: mark, spreadBps }
  }

  btcRegime(t: number): { riskOff: boolean; close: number | null; ema50: number | null } {
    const h1 = this.candlesUpTo('BTC-USDC', '1h', t)
    if (!h1.length) return { riskOff: false, close: null, ema50: null }
    const closes = h1.map((c) => c.close)
    const e = ema(closes, 50)
    const close = closes[closes.length - 1]
    return { riskOff: e != null && close < e, close, ema50: e }
  }

  /** Per-product regime: latest 1h close below its own EMA50. */
  productRiskOff(product: string, t: number): boolean {
    const h1 = this.candlesUpTo(product, '1h', t)
    if (!h1.length) return false
    const closes = h1.map((c) => c.close)
    const e = ema(closes, 50)
    const close = closes[closes.length - 1] ?? null
    return e != null && close != null && close < e
  }

  /** Avg abs 1m move over the last ~10 min, normalized to a 30s horizon (bot's swing sampler proxy). */
  swingPct(product: string, t: number): number | null {
    const key = `${product}@${t}`
    if (this.swingCache.has(key)) return this.swingCache.get(key) ?? null
    const list = this.dayM1List.get(product)
    if (!list || !list.length) {
      this.swingCache.set(key, null)
      return null
    }
    const upto = upperIndex(list, t - 60)
    const from = Math.max(1, upto - 10)
    if (upto < 1 || upto - from < 3) {
      this.swingCache.set(key, null)
      return null
    }
    let sum = 0
    let n = 0
    for (let i = from; i <= upto; i++) {
      const prev = list[i - 1].close
      const cur = list[i].close
      if (!(prev > 0)) continue
      const pct = Math.abs(cur / prev - 1) * 100
      sum += pct * Math.sqrt(30 / 60)
      n++
    }
    const out = n >= 3 ? sum / n : null
    this.swingCache.set(key, out)
    return out
  }

  markSamples(product: string, t: number, cycleMinutes: number): { ts: number; price: number }[] {
    const cycleMs = Math.max(1, cycleMinutes) * 60_000
    const out: { ts: number; price: number }[] = []
    for (let k = 2; k >= 0; k--) {
      const target = t * 1000 - k * cycleMs
      const price = this.markAt(product, Math.floor(target / 1000))
      if (price > 0) out.push({ ts: target, price })
    }
    return out
  }
}
