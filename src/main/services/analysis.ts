import type { Candle } from '../../shared/indicators'
import { ema, rsi, atr, pctChange } from '../../shared/indicators'
import { ceilToIncrement, floorToIncrement } from '../../shared/money'
import { netPct } from '../../shared/fees'
import { MAJOR_BASES, STABLECOINS } from '../../shared/defaults'
import type { Candidate, FeeRates, ProductInfo, Settings } from '../../shared/types'
import type { MarketData } from './marketdata'

export interface AnalysisOptions {
  held?: string[]
  topN?: number
}

function lastNonNull(arr: (number | null)[]): number | null {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i] !== null && Number.isFinite(arr[i] as number)) return arr[i] as number
  }
  return null
}

export class AnalysisService {
  constructor(private market: MarketData, private fees: FeeRates) {}

  setFees(f: FeeRates): void {
    this.fees = f
  }

  getFees(): FeeRates {
    return this.fees
  }

  private async loadCandles(product: string, gran: '1h' | '4h' | '1d'): Promise<Candle[]> {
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
    const priceInc = p.price_increment || '0.000001'
    const quote = await this.market.quote(product)
    const [h1, h4, d1] = await Promise.all([
      this.loadCandles(product, '1h'),
      this.loadCandles(product, '4h'),
      this.loadCandles(product, '1d')
    ])
    if (h1.length < 20) return null

    const c1 = h1.map((x) => x.close)
    const c4 = h4.map((x) => x.close)
    const cd = d1.map((x) => x.close)

    const m = {
      ema20_1h: ema(c1, 20),
      ema50_1h: ema(c1, 50),
      ema200_1h: ema(c1, 200),
      ema20_4h: ema(c4, 20),
      ema50_4h: ema(c4, 50),
      ema200_4h: ema(c4, 200),
      ema20_1d: ema(cd, 20),
      ema50_1d: ema(cd, 50),
      ema200_1d: ema(cd, 200),
      rsi1h: rsi(c1, 14),
      rsi4h: rsi(c4, 14),
      rsi1d: rsi(cd, 14),
      atrPct1h: null as number | null,
      atrPct4h: null as number | null,
      atrPct1d: null as number | null,
      swingLow: null as number | null,
      swingHigh: null as number | null,
      range24Pct: null as number | null
    }

    const a1 = atr(h1, 14)
    const a4 = h4.length > 14 ? atr(h4, 14) : null
    const ad = d1.length > 14 ? atr(d1, 14) : null
    const last1 = h1[h1.length - 1].close
    const last4 = h4.length ? h4[h4.length - 1].close : last1
    const lastd = d1.length ? d1[d1.length - 1].close : last1
    m.atrPct1h = a1 ? (a1 / last1) * 100 : null
    m.atrPct4h = a4 ? (a4 / last4) * 100 : null
    m.atrPct1d = ad ? (ad / lastd) * 100 : null

    const last24 = h1.slice(-24)
    if (last24.length) {
      m.swingLow = Math.min(...last24.slice(-6).map((x) => x.low))
      m.swingHigh = Math.max(...last24.map((x) => x.high))
      const lo = Math.min(...last24.map((x) => x.low))
      const hi = Math.max(...last24.map((x) => x.high))
      m.range24Pct = lo > 0 ? ((hi - lo) / lo) * 100 : null
    }

    const entry = floorToIncrement(quote.bid, priceInc)
    const pct24 = Number(p.price_percentage_change_24h || 0) || 0
    const volUsd = Number(p.volume_24h || 0) * Number(p.price || 0)
    const spreadBps = ((quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2)) * 10000

    // ---- scoring ----
    let score = 0
    const reasons: string[] = []
    const flags: string[] = []

    const above = (v: number | null, ref: number | null) => v !== null && ref !== null && v > ref

    // trend 1h (18)
    if (m.ema20_1h && m.ema50_1h) {
      if (above(entry, m.ema20_1h)) score += 6
      if (m.ema20_1h > m.ema50_1h) score += 8
      if (above(entry, m.ema50_1h)) score += 4
      if (entry > m.ema20_1h && m.ema20_1h > m.ema50_1h) reasons.push('1h uptrend (price > EMA20 > EMA50)')
    }
    // trend 4h (18)
    if (m.ema20_4h && m.ema50_4h) {
      if (above(entry, m.ema20_4h)) score += 6
      if (m.ema20_4h > m.ema50_4h) score += 8
      if (above(entry, m.ema50_4h)) score += 4
      if (entry > m.ema20_4h && m.ema20_4h > m.ema50_4h) reasons.push('4h uptrend (price > EMA20 > EMA50)')
    }
    // trend 1d (20)
    if (m.ema20_1d && m.ema50_1d) {
      if (above(entry, m.ema20_1d)) score += 4
      if (m.ema20_1d > m.ema50_1d) score += 6
      if (above(entry, m.ema50_1d)) score += 4
      if (m.ema200_1d) {
        if (above(entry, m.ema200_1d)) score += 6
        else {
          score -= 4
          flags.push('below-ema200')
        }
      } else {
        flags.push('short-history')
      }
      if (entry > m.ema20_1d && above(entry, m.ema50_1d)) reasons.push('daily trend aligned above EMA20/50')
    }
    // momentum (16)
    if (m.rsi1h !== null && m.rsi4h !== null && m.rsi1d !== null) {
      if (m.rsi1h >= 50 && m.rsi1h <= 70) score += 6
      if (m.rsi4h >= 50 && m.rsi4h <= 70) score += 6
      if (m.rsi1d >= 45 && m.rsi1d <= 75) score += 4
      if (m.rsi1h > 80) {
        score -= 4
        flags.push('overbought-1h')
      }
      if (m.rsi4h > 80 || m.rsi1d > 80) flags.push('overbought')
      if (m.rsi1d > 78) score -= 5
      if (m.rsi1h < 40) score -= 4
      reasons.push(`RSI 1h ${m.rsi1h.toFixed(0)} / 4h ${m.rsi4h.toFixed(0)} / 1d ${m.rsi1d.toFixed(0)}`)
    }
    // liquidity (18)
    if (spreadBps <= 5) score += 10
    else if (spreadBps <= 10) score += 7
    else if (spreadBps <= 15) score += 4
    else {
      score -= 10
      flags.push('wide-spread')
    }
    if (volUsd >= 10_000_000) score += 8
    else if (volUsd >= 1_000_000) score += 4
    else score -= 6
    if (spreadBps <= 15 && volUsd >= 1_000_000) {
      reasons.push(`Liquidity: ${spreadBps.toFixed(0)} bps spread, $${(volUsd / 1e6).toFixed(1)}M 24h`)
    }
    // volatility fit (16)
    if (m.atrPct4h !== null) {
      if (m.atrPct4h >= 1.5 && m.atrPct4h <= 7) score += 10
      else if (m.atrPct4h > 10 || m.atrPct4h < 0.5) score -= 5
      reasons.push(`ATR 4h ${m.atrPct4h.toFixed(2)}%`)
    }
    if (m.atrPct1d !== null) {
      if (m.atrPct1d >= 3 && m.atrPct1d <= 15) score += 6
      else if (m.atrPct1d > 20) score -= 4
    }
    // extension (4 / penalties)
    if (pct24 > 60) {
      score -= 15
      flags.push('parabolic')
    } else if (pct24 > 40) {
      score -= 8
      flags.push('extended')
    } else if (pct24 >= 0 && pct24 <= 30) {
      score += 4
    }
    if (pct24 < -5) score -= 6

    if (h4.length < 60) flags.push('short-history-4h')

    score = Math.max(0, Math.min(100, Math.round(score)))

    // ---- proposal ----
    const atr1h = a1 ?? entry * 0.015
    const swingLowPx = m.swingLow ?? entry * 0.97
    let stopRaw = Math.min(swingLowPx, entry - 1.5 * atr1h)
    if (!(stopRaw > 0) || stopRaw >= entry) stopRaw = entry * 0.97
    const stop = floorToIncrement(stopRaw, priceInc)
    const stopLimit = floorToIncrement(stop * (1 - limitGapPct), priceInc)
    // Take-profit target comes from market volatility (ATR 4h), never from the daily goal:
    // the position needs to be appealing as a trade, not large enough to finish the day.
    const atr4h = a4 != null && a4 > 0 ? a4 : last4 > 0 ? last4 * 0.02 : entry * 0.02
    const atrMult = Math.min(10, Math.max(0.25, Number(settings.policy.caps.tpAtrMult) || 2))
    const tp = ceilToIncrement(entry + atrMult * atr4h, priceInc)
    const targetNet = netPct(entry, tp, this.fees.maker, this.fees.maker) * 100
    const grossMove = ((tp - entry) / entry) * 100
    const stopRiskPct = ((entry - stop) / entry) * 100
    const riskReward = (tp - entry) / Math.max(entry - stopLimit, 1e-12)
    if (riskReward < settings.policy.caps.minRiskReward) flags.push('low-rr')
    if (stopRiskPct > 12) flags.push('wide-stop')

    return {
      product,
      price: Number(p.price),
      pct24,
      volUsd,
      spreadBps,
      score,
      flags,
      metrics: m,
      proposal: {
        entry,
        stop,
        stopLimit,
        takeProfit: tp,
        targetNetPct: targetNet,
        grossNeededPct: grossMove,
        riskReward,
        stopRiskPct
      },
      reasons
    }
  }
}
