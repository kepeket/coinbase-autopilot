import { STABLECOINS, MAJOR_BASES } from '../../shared/defaults'
import type { Candidate, FeeRates, ProductInfo, Settings } from '../../shared/types'
import type { MarketData } from './marketdata'
import { analyzeCandles } from './analyze'

export interface AnalysisOptions {
  held?: string[]
  topN?: number
}

export class AnalysisService {
  constructor(private market: MarketData, private fees: FeeRates) {}

  setFees(f: FeeRates): void {
    this.fees = f
  }

  getFees(): FeeRates {
    return this.fees
  }

  private async loadCandles(product: string, gran: '1h' | '4h' | '1d') {
    return this.market.candles(product, gran, { minBars: 200, limit: 300 })
  }

  async runScan(settings: Settings, opts: AnalysisOptions): Promise<Candidate[]> {
    const products = await this.market.products()
    const u = settings.universe
    const caps = settings.policy.caps

    const tradable = products.filter((p) => {
      if ((p.product_type || 'SPOT') !== 'SPOT') return false
      if (p.status !== 'online') return false
      if (!p.product_id.endsWith('-USDC')) return false
      const base = p.product_id.split('-')[0]
      if (base === 'USDC' || base === 'USD') return false
      if (u.excludeStablecoins && STABLECOINS.has(base)) return false
      if (!u.includeMajors && MAJOR_BASES.has(base)) return false
      const price = Number(p.price || 0)
      const vol = Number(p.volume_24h || 0) * price
      if (!(price > 0) || vol < u.minVolumeUsd) return false
      return true
    })

    const ranked = tradable
      .map((p) => ({
        p,
        pct: Number(p.price_percentage_change_24h || 0) || 0,
        volUsd: Number(p.volume_24h || 0) * Number(p.price || 0)
      }))
      .sort((a, b) => b.pct - a.pct)

    const held = new Set(opts.held || [])
    const shortlistMap = new Map<string, ProductInfo>()
    for (const r of ranked.slice(0, opts.topN ?? 12)) shortlistMap.set(r.p.product_id, r.p)
    for (const h of held) {
      const p = tradable.find((x) => x.product_id === h)
      if (p) shortlistMap.set(p.product_id, p)
    }

    const out: Candidate[] = []
    for (const p of shortlistMap.values()) {
      try {
        const c = await this.analyzeProduct(p, settings, caps.limitGapPct)
        if (c && c.spreadBps <= u.maxSpreadBps * 2) out.push(c)
      } catch {
        /* skip product on data error */
      }
    }
    return out.sort((a, b) => b.score - a.score)
  }

  async analyzeProduct(p: ProductInfo, settings: Settings, limitGapPct: number): Promise<Candidate | null> {
    const product = p.product_id
    const quote = await this.market.quote(product)
    const [h1, h4, d1] = await Promise.all([
      this.loadCandles(product, '1h'),
      this.loadCandles(product, '4h'),
      this.loadCandles(product, '1d')
    ])
    return analyzeCandles({
      p,
      bid: quote.bid,
      ask: quote.ask,
      h1,
      h4,
      d1,
      fees: this.fees,
      tpAtrMult: settings.policy.caps.tpAtrMult,
      minRiskReward: settings.policy.caps.minRiskReward,
      limitGapPct
    })
  }
}
