import type { Adapter } from '../coinbase/adapter'
import type { Db } from '../db'
import type { Candle } from '../../shared/indicators'
import type { ProductInfo } from '../../shared/types'

const GRAN_MS: Record<string, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '2h': 7_200_000,
  '4h': 14_400_000,
  '6h': 21_600_000,
  '1d': 86_400_000
}

export interface Quote {
  bid: number
  ask: number
  mid: number
  time?: string
}

export class MarketData {
  private productsCache: { ts: number; list: ProductInfo[] } | null = null
  private quoteCache = new Map<string, { ts: number; q: Quote }>()
  private lastCandleFetch = new Map<string, number>()

  constructor(private adapter: Adapter, private db: Db) {}

  async products(force = false): Promise<ProductInfo[]> {
    if (!force && this.productsCache && Date.now() - this.productsCache.ts < 300_000) {
      return this.productsCache.list
    }
    const list = await this.adapter.products()
    this.productsCache = { ts: Date.now(), list }
    return list
  }

  async product(id: string): Promise<ProductInfo | null> {
    const list = await this.products()
    const hit = list.find((p) => p.product_id === id)
    if (hit) return hit
    try {
      return await this.adapter.product(id)
    } catch {
      return null
    }
  }

  async quote(product: string, maxAgeMs = 3000): Promise<Quote> {
    const hit = this.quoteCache.get(product)
    if (hit && Date.now() - hit.ts < maxAgeMs) return hit.q
    try {
      const q = await this.adapter.bestBidAsk(product)
      this.quoteCache.set(product, { ts: Date.now(), q })
      return q
    } catch (e) {
      // Fallback for holdings the CLI does not list on this domain (e.g. ICNT-USDC, EURC-USDC):
      // value at the latest 1h candle close from public REST candles.
      const candles = await this.adapter.candles(product, '1h', 2).catch(() => [])
      const last = candles.length ? candles[candles.length - 1].close : null
      if (last && last > 0) {
        const q: Quote = { bid: last, ask: last, mid: last, time: new Date().toISOString() }
        this.quoteCache.set(product, { ts: Date.now(), q })
        return q
      }
      throw e
    }
  }

  invalidateQuotes(): void {
    this.quoteCache.clear()
  }

  async candles(
    product: string,
    granularity: string,
    opts: { minBars?: number; limit?: number; maxAgeMs?: number } = {}
  ): Promise<Candle[]> {
    const gms = GRAN_MS[granularity] ?? 3_600_000
    const existing = this.db.getCandles(product, granularity)
    const newest = existing.length ? existing[existing.length - 1].start * 1000 : 0
    const stale = Date.now() - newest > gms * 1.5
    const needMore = existing.length < (opts.minBars ?? 1)
    const key = `${product}|${granularity}`
    const lastFetch = this.lastCandleFetch.get(key) ?? 0
    if (!stale && !needMore) return existing
    if (existing.length && Date.now() - lastFetch < (opts.maxAgeMs ?? 60_000)) return existing
    this.lastCandleFetch.set(key, Date.now())
    try {
      const fetched = await this.adapter.candles(product, granularity, opts.limit ?? 300)
      if (fetched.length) {
        this.db.upsertCandles(product, granularity, fetched)
        return this.db.getCandles(product, granularity)
      }
    } catch {
      /* keep existing cache on failure */
    }
    return existing
  }
}
