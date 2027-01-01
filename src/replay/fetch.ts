import type { Candle } from '../shared/indicators'
import { STABLECOINS, MAJOR_BASES } from '../shared/defaults'
import type { ProductInfo } from '../shared/types'
import type { ReplayDb } from './db'

const BROKERAGE = 'https://api.coinbase.com/api/v3/brokerage/market'

export const GRAN_SECONDS: Record<string, number> = {
  '1m': 60,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400
}

const GRAN_API: Record<string, string> = {
  '1m': 'ONE_MINUTE',
  '1h': 'ONE_HOUR',
  '4h': 'FOUR_HOUR',
  '1d': 'ONE_DAY'
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Global pacing for public market-data requests (Coinbase public limit ≈ 10 req/s per IP).
let nextSlot = 0
const MIN_INTERVAL_MS = 140

async function pace(): Promise<void> {
  const now = Date.now()
  const slot = Math.max(now, nextSlot)
  nextSlot = slot + MIN_INTERVAL_MS
  if (slot > now) await sleep(slot - now)
}

async function fetchJson(url: string, attempts = 5): Promise<any> {
  let lastErr: any = null
  for (let i = 0; i < attempts; i++) {
    await pace()
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 20000)
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json' } })
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after') || 0)
        lastErr = new Error(`HTTP ${res.status}`)
        clearTimeout(timer)
        await sleep(Math.max(retryAfter * 1000, 500 * Math.pow(2, i)))
        continue
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
      const data = await res.json()
      clearTimeout(timer)
      return data
    } catch (e: any) {
      lastErr = e
      clearTimeout(timer)
      if (i < attempts - 1) await sleep(400 * Math.pow(2, i))
    }
  }
  throw lastErr || new Error('request failed')
}

export async function fetchUsdcProducts(): Promise<ProductInfo[]> {
  const out: ProductInfo[] = []
  let cursor: string | undefined
  for (let page = 0; page < 20; page++) {
    const url = `${BROKERAGE}/products?product_type=SPOT&limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
    const data = await fetchJson(url)
    const list = Array.isArray(data?.products) ? data.products : []
    for (const p of list) out.push(p as ProductInfo)
    cursor = data?.pagination?.next_cursor
    if (!cursor || !list.length) break
  }
  return out
}

function selectUniverseProducts(all: ProductInfo[], limit: number, extra: string[] = []): ProductInfo[] {
  const eligible = all.filter((p) => {
    if ((p.product_type || 'SPOT') !== 'SPOT') return false
    if (p.status !== 'online') return false
    if (!p.product_id.endsWith('-USDC')) return false
    const base = p.product_id.split('-')[0]
    if (base === 'USDC' || base === 'USD') return false
    if (STABLECOINS.has(base)) return false
    if (!(Number(p.price) > 0)) return false
    return true
  })
  const byVol = [...eligible].sort(
    (a, b) => Number(b.volume_24h || 0) * Number(b.price || 0) - Number(a.volume_24h || 0) * Number(a.price || 0)
  )
  const chosen = new Map<string, ProductInfo>()
  for (const p of byVol.slice(0, limit)) chosen.set(p.product_id, p)
  for (const p of eligible) {
    const base = p.product_id.split('-')[0]
    if (MAJOR_BASES.has(base)) chosen.set(p.product_id, p)
  }
  for (const id of extra) {
    const p = eligible.find((x) => x.product_id === id)
    if (p) chosen.set(p.product_id, p)
  }
  return [...chosen.values()]
}

function rangeKey(product: string, gran: string): string {
  return `ranges:${product}:${gran}`
}

interface Range {
  s: number
  e: number
}

function isCovered(ranges: Range[], s: number, e: number): boolean {
  return ranges.some((r) => r.s <= s && r.e >= e)
}

function addCovered(ranges: Range[], s: number, e: number): Range[] {
  const out = [...ranges, { s, e }].sort((a, b) => a.s - b.s)
  const merged: Range[] = []
  for (const r of out) {
    const last = merged[merged.length - 1]
    if (last && r.s <= last.e + 1) last.e = Math.max(last.e, r.e)
    else merged.push({ ...r })
  }
  return merged
}

async function fetchCandlesRange(
  db: ReplayDb,
  product: string,
  gran: string,
  fromSec: number,
  toSec: number,
  opts: { log?: (msg: string) => void; nowSec?: number } = {}
): Promise<{ fetched: number; requests: number }> {
  const gsec = GRAN_SECONDS[gran]
  if (!gsec) throw new Error(`unsupported granularity ${gran}`)
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
  const hardEnd = Math.min(toSec, nowSec - gsec) // only fully closed candles
  let start = Math.floor(fromSec / gsec) * gsec
  if (start > hardEnd) return { fetched: 0, requests: 0 }
  let ranges = db.metaGet<Range[]>(rangeKey(product, gran)) || []
  let fetched = 0
  let requests = 0
  const chunkSec = 300 * gsec
  while (start <= hardEnd) {
    const chunkEnd = Math.min(start + chunkSec - 1, hardEnd)
    if (isCovered(ranges, start, chunkEnd)) {
      start += chunkSec
      continue
    }
    const url = `${BROKERAGE}/products/${encodeURIComponent(product)}/candles?granularity=${GRAN_API[gran]}&start=${start}&end=${chunkEnd}`
    const data = await fetchJson(url)
    requests++
    const raw = Array.isArray(data?.candles) ? data.candles : []
    const candles: Candle[] = raw
      .map((c: any) => ({
        start: Number(c.start),
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close),
        volume: Number(c.volume)
      }))
      .filter((c: Candle) => Number.isFinite(c.start) && c.start >= start && c.start <= chunkEnd && c.start + gsec <= nowSec)
    if (candles.length) {
      db.upsertCandles(product, gran, candles)
      fetched += candles.length
    }
    // Even an empty response covers the interval (no trades / not listed yet) — record it so
    // re-runs don't hammer the API for delisted or empty ranges.
    ranges = addCovered(ranges, start, chunkEnd)
    db.metaSet(rangeKey(product, gran), ranges)
    start += chunkSec
  }
  return { fetched, requests }
}

export interface BackfillOptions {
  days: number
  productLimit?: number
  extraProducts?: string[]
  log?: (msg: string) => void
  concurrency?: number
}

export async function backfillHistory(db: ReplayDb, opts: BackfillOptions): Promise<void> {
  const log = opts.log || (() => {})
  const all = await fetchUsdcProducts()
  const chosen = selectUniverseProducts(all, opts.productLimit ?? 50, opts.extraProducts || [])
  db.saveProducts(chosen)
  db.metaSet('products_updated_at', new Date().toISOString())
  log(`Universe: ${chosen.length} USDC products (top volume + majors)`)

  const nowSec = Math.floor(Date.now() / 1000)
  const dayStart = Math.floor(nowSec / 86400) * 86400
  const fromSec = dayStart - (opts.days - 1) * 86400
  const lookback: Record<string, number> = {
    '1m': 0,
    '1h': 320 * 3600,
    '4h': 320 * 14400,
    '1d': 320 * 86400
  }

  let doneProducts = 0
  const total = chosen.length
  const worker = async () => {
    while (true) {
      const idx = doneProducts++
      if (idx >= total) return
      const p = chosen[idx]
      const t0 = Date.now()
      let totalFetched = 0
      try {
        for (const gran of ['1d', '4h', '1h', '1m']) {
          const r = await fetchCandlesRange(db, p.product_id, gran, fromSec - lookback[gran], nowSec, {
            log,
            nowSec
          })
          totalFetched += r.fetched
        }
        log(`[${idx + 1}/${total}] ${p.product_id}: +${totalFetched} candles in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
      } catch (e: any) {
        // Keep going: uncovered chunks stay unmarked and will be retried on the next run.
        log(`[${idx + 1}/${total}] ${p.product_id}: FAILED after ${totalFetched} candles — ${e?.message || e}`)
      }
    }
  }
  const n = Math.max(1, opts.concurrency ?? 4)
  await Promise.all(Array.from({ length: n }, () => worker()))
  db.metaSet('backfill', { days: opts.days, fromSec, toSec: nowSec, at: new Date().toISOString(), products: chosen.map((p) => p.product_id) })
  log(`Backfill complete: ${total} products, ${opts.days} days`)
}
