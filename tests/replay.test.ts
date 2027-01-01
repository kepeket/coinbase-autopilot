import { describe, expect, it } from 'vitest'
import { ReplayDb } from '../src/replay/db'
import { ReplaySim } from '../src/replay/simulator'
import { DayMarket, type MarketStore } from '../src/replay/market'
import { createDefaultSettings, mergeSettings } from '../src/shared/defaults'
import { RiskService } from '../src/main/services/risk'
import type { Candle } from '../src/shared/indicators'
import type { ProductInfo, Settings } from '../src/shared/types'
import { diffSettings, hashSettings } from '../src/replay/config'
import { objectiveFor, summarizeRun, buildDayWindows } from '../src/replay/optimizer'

const DAY = 86400
const DAY_START = Date.UTC(2027, 0, 5) / 1000

function product(id = 'TST-USDC'): ProductInfo {
  return {
    product_id: id,
    price: '100',
    price_percentage_change_24h: '0',
    volume_24h: '1200',
    price_increment: '0.0001',
    base_increment: '0.01',
    base_min_size: '0.01',
    quote_min_size: '1',
    status: 'online',
    product_type: 'SPOT'
  }
}

function flatHist(granSec: number, count: number, end: number, close: number, highLowPct = 2): Candle[] {
  const out: Candle[] = []
  for (let i = 0; i < count; i++) {
    const start = end - (count - i) * granSec
    out.push({
      start,
      open: close,
      high: close * (1 + highLowPct / 100),
      low: close * (1 - highLowPct / 100),
      close,
      volume: 1200
    })
  }
  return out
}

interface ScenarioResult {
  run: ReturnType<ReplaySim['runDay']>
  settings: Settings
}

function runScenario(pricePath: (m: number) => { open: number; high: number; low: number; close: number }): ScenarioResult {
  const db = new ReplayDb(':memory:')
  const p = product()
  // 1h: last 24h flat around 100 (pct24 ≈ 0, EMAs aligned because earlier bars rose from 60)
  const h1: Candle[] = []
  for (let i = 0; i < 300; i++) {
    const start = DAY_START - (300 - i) * 3600
    const rising = i < 260
    const close = rising ? 60 + (40 * i) / 260 : 100
    h1.push({ start, open: close * 0.999, high: close * 1.005, low: close * 0.995, close, volume: 1200 })
  }
  const h4 = flatHist(4 * 3600, 120, DAY_START, 100, 2)
  const d1 = flatHist(DAY, 80, DAY_START, 100, 2)
  const store: MarketStore = {
    products: [p],
    byId: new Map([[p.product_id, p]]),
    h1: new Map([[p.product_id, h1]]),
    h4: new Map([[p.product_id, h4]]),
    d1: new Map([[p.product_id, d1]])
  }
  // 1m candles for the day
  const m1: Candle[] = []
  for (let m = 0; m < 30; m++) {
    const c = pricePath(m)
    m1.push({ start: DAY_START + m * 60, open: c.open, high: c.high, low: c.low, close: c.close, volume: 2000 })
  }
  db.upsertCandles(p.product_id, '1m', m1)
  const settings = mergeSettings({
    goalType: 'pct',
    goalValue: 6,
    cycleMinutes: 5,
    monitorSeconds: 30,
    policy: {
      ...createDefaultSettings().policy,
      matrix: { ...createDefaultSettings().policy.matrix, 'entry.new': 'auto', 'position.add': 'auto' },
      caps: {
        ...createDefaultSettings().policy.caps,
        maxPositions: 2,
        maxPositionPct: 50,
        minScore: 0,
        minRiskReward: 0,
        tpAtrMult: 2,
        tpTrailPct: 0,
        trailAtrMult: 1.5,
        trailMinPct: 0.05,
        trailMaxPct: 0.2,
        swingTrailMult: 0,
        trailPct: 0.1,
        highVolSharePct: 0,
        cooldownMinutes: 0
      }
    }
  })
  const sim = new ReplaySim(store, db, { fees: { maker: 0.0025, taker: 0.005 }, settings, initialCapital: 200 })
  const run = sim.runDay(DAY_START, { endSec: DAY_START + 20 * 60 })
  db.close()
  return { run, settings }
}

describe('replay simulator', () => {
  it('places an entry at the cycle and fills it on a dip, then takes profit', () => {
    const { run } = runScenario((m) => {
      if (m < 5) return { open: 100, high: 100.02, low: 99.98, close: 100 }
      if (m === 5) return { open: 100, high: 100, low: 99.5, close: 99.8 }
      if (m === 6) return { open: 99.9, high: 108.5, low: 99.8, close: 108 } // jump through TP
      return { open: 108, high: 108.2, low: 107.8, close: 108 }
    })
    expect(run.tradeCount).toBeGreaterThanOrEqual(2)
    const entry = run.trades.find((t) => t.side === 'BUY')
    expect(entry).toBeTruthy()
    expect(entry!.time).toBe(DAY_START + 360) // first 5-min cycle closes at 00:05
    expect(entry!.reason).toBe('entry')
    const exit = run.trades.find((t) => t.side === 'SELL')
    expect(exit?.reason).toBe('tp')
    expect(run.endEquity).toBeGreaterThan(run.startEquity)
  })

  it('stops out at the stop-limit when price craters below the stop', () => {
    const { run } = runScenario((m) => {
      if (m < 5) return { open: 100, high: 100.02, low: 99.98, close: 100 }
      if (m === 5) return { open: 100, high: 100, low: 99.5, close: 99.8 }
      if (m === 6) return { open: 99.5, high: 99.6, low: 90, close: 92 }
      return { open: 92, high: 92.2, low: 91.8, close: 92 }
    })
    const exit = run.trades.find((t) => t.side === 'SELL')
    expect(exit?.reason).toBe('stop')
    expect(exit!.pnl!).toBeLessThan(0)
    expect(run.endEquity).toBeLessThan(run.startEquity)
  })

  it('evaluates bars only up to the simulation time (no lookahead in indicators)', () => {
    const db = new ReplayDb(':memory:')
    const p = product()
    const h1 = flatHist(3600, 100, DAY_START, 100, 1)
    const h4 = flatHist(14400, 80, DAY_START, 100, 1)
    const d1 = flatHist(DAY, 60, DAY_START, 100, 1)
    const store: MarketStore = {
      products: [p],
      byId: new Map([[p.product_id, p]]),
      h1: new Map([[p.product_id, h1]]),
      h4: new Map([[p.product_id, h4]]),
      d1: new Map([[p.product_id, d1]])
    }
    const m1: Candle[] = []
    for (let m = 0; m < 120; m++) {
      const close = m < 60 ? 100 : 105
      m1.push({ start: DAY_START + m * 60, open: close, high: close, low: close, close, volume: 1000 })
    }
    db.upsertCandles(p.product_id, '1m', m1)
    const market = new DayMarket(store, db, DAY_START)
    const early = market.snapshot(p.product_id, DAY_START + 1800)!
    const later = market.snapshot(p.product_id, DAY_START + 7200)!
    expect(early.price).toBeCloseTo(100, 5)
    expect(later.price).toBeCloseTo(105, 5)
    expect(market.markAt(p.product_id, DAY_START + 1800)).toBeCloseTo(100, 5)
    expect(market.markAt(p.product_id, DAY_START + 7200)).toBeCloseTo(105, 5)
    db.close()
  })
})

describe('risk cooldown uses injected clock', () => {
  it('blocks before cooldownUntil and allows after, independent of wall clock', () => {
    const risk = new RiskService()
    const settings = createDefaultSettings()
    const prod = product()
    const now = 1_800_000_000_000 // far future epoch ms
    const intent = {
      kind: 'entry.new' as const,
      product: prod.product_id,
      params: {
        baseSize: 0.5,
        limitPrice: 100,
        takeProfitPrice: 110,
        stopTriggerPrice: 95,
        stopLimitPrice: 94
      },
      reason: ''
    }
    const base = {
      settings,
      fees: { maker: 0.0025, taker: 0.005 },
      usdcAvailable: 1000,
      equity: 1000,
      positions: [],
      openOrders: [],
      products: new Map([[prod.product_id, prod]]),
      cooldownUntil: now + 60_000,
      now
    }
    expect(risk.validate(intent, base).decision).toBe('forbidden')
    expect(risk.validate(intent, { ...base, now: now + 61_000 }).decision).not.toBe('forbidden')
  })
})

describe('config versioning helpers', () => {
  it('hash changes only when trading settings change and diff lists nested paths', () => {
    const a = createDefaultSettings()
    const b = structuredClone(a)
    b.mode = 'live'
    b.killSwitch = true
    b.llm.enabled = false
    expect(hashSettings(a)).toBe(hashSettings(b))
    b.policy.caps.minScore = 72
    expect(hashSettings(a)).not.toBe(hashSettings(b))
    const diff = diffSettings(a, b)
    expect(diff.some((d) => d.path === 'policy.caps.minScore' && d.from === 60 && d.to === 72)).toBe(true)
    expect(diff.some((d) => d.path === 'mode')).toBe(false)
  })
})

describe('optimizer summaries', () => {
  it('computes hits, drawdown and objective penalties', () => {
    const run = {
      name: 'x',
      settings: createDefaultSettings(),
      hash: 'h',
      days: [
        { date: '2027-01-01', partial: false, pnlPct: 6.5, troughPct: -1, hitGoal: true, goalStatus: 'hit', tradeCount: 4, fees: 1, startEquity: 100, endEquity: 106.5, troughEquity: 99, peakEquity: 106.5 },
        { date: '2027-01-02', partial: false, pnlPct: -8, troughPct: -8, hitGoal: false, goalStatus: 'missed', tradeCount: 6, fees: 2, startEquity: 106.5, endEquity: 97.98, troughEquity: 97.98, peakEquity: 107 }
      ]
    } as any
    const summary = summarizeRun(run, { initialCapital: 100 })
    expect(summary.hits).toBe(1)
    expect(summary.days).toBe(2)
    expect(summary.worstDayPct).toBe(-8)
    const obj = objectiveFor(summary, createDefaultSettings())
    expect(obj).toBeLessThan(1000)
    expect(buildDayWindows(['2027-01-02'], Date.UTC(2027, 0, 2, 12) / 1000)[0].partial).toBe(true)
  })
})
