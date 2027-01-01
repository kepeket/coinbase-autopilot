/**
 * Replay-only experimental strategy. This file lives under src/replay and is NEVER imported by
 * the production app: it exists to test code-level strategy changes against the backfilled
 * candle history before anything is proposed for the app.
 */
import { affordableQty } from '../shared/fees'
import { floorToIncrement } from '../shared/money'
import { isDustPosition } from '../shared/positions'
import { STABLECOINS } from '../shared/defaults'
import { isCandidateRiskOff } from '../shared/trend'
import type { StrategyInput, StrategyOutput } from '../main/services/strategy'
import type { Candidate, Intent, PositionView, ProductInfo } from '../shared/types'
import type { StrategyLike } from './simulator'

export interface ExperimentParams {
  /** entry filter */
  minScore: number
  minPct24: number
  maxPct24: number
  minRsi1h: number
  maxRsi1h: number
  minAtr4hPct: number
  maxAtr4hPct: number
  /** entry price extension above EMA20 1h (fraction, e.g. 0.02 = 2% above) */
  minExtension1h: number
  maxExtension1h: number
  requireTrend1h: boolean
  requireTrend4h: boolean
  requireTrend1d: boolean
  excludeFlags: string[]
  /** sizing */
  sizePct: number
  maxPositions: number
  /** entry order: aggressive (cross the spread, fills near next open) or passive (at bid) */
  entryOrder: 'aggressive' | 'passive'
  /** take-profit / stop levels */
  tpMode: 'pct' | 'atr1h' | 'atr4h'
  tpPct: number
  tpAtrMult: number
  slMode: 'pct' | 'atr1h' | 'atr4h'
  slPct: number
  slAtrMult: number
  /** stop-limit offset below trigger (0 = stop-limit at trigger) */
  stopLimitGapPct: number
  /** optional trailing stop after position is in profit */
  trailPct: number
  trailStartPct: number
  /** optional partial profit taking: sell this fraction once gain >= partialGainPct */
  partialTakeFrac: number
  partialGainPct: number
  /** risk / day management */
  lockGoal: boolean
  goalCushionPct: number
  dailyStopPct: number
  reentryCooldownMin: number
  startUtcHour: number
  cutoffUtcHour: number
  /** number of top-pct24 products scanned per cycle (production uses 12) */
  scanTopN: number
  respectMarketRiskOff: boolean
  maxEntriesPerDay: number
  /** sort candidates by */
  sortBy: 'score' | 'pct24' | 'atr4h' | 'extension1h'
}

export const DEFAULT_EXPERIMENT_PARAMS: ExperimentParams = {
  minScore: 70,
  minPct24: -5,
  maxPct24: 40,
  minRsi1h: 45,
  maxRsi1h: 78,
  minAtr4hPct: 1.5,
  maxAtr4hPct: 9,
  minExtension1h: -1,
  maxExtension1h: 1000,
  requireTrend1h: true,
  requireTrend4h: false,
  requireTrend1d: false,
  excludeFlags: ['parabolic', 'wide-spread'],
  sizePct: 50,
  maxPositions: 2,
  entryOrder: 'aggressive',
  tpMode: 'pct',
  tpPct: 0.06,
  tpAtrMult: 2,
  slMode: 'pct',
  slPct: 0.035,
  slAtrMult: 1.5,
  stopLimitGapPct: 0,
  trailPct: 0,
  trailStartPct: 0,
  partialTakeFrac: 0,
  partialGainPct: 0.03,
  lockGoal: true,
  goalCushionPct: 0.6,
  dailyStopPct: 5,
  reentryCooldownMin: 30,
  startUtcHour: 0,
  cutoffUtcHour: 24,
  scanTopN: 12,
  respectMarketRiskOff: false,
  maxEntriesPerDay: 10,
  sortBy: 'score'
}

function passes(c: Candidate, p: ExperimentParams): boolean {
  if (c.score < p.minScore) return false
  if (c.pct24 < p.minPct24 || c.pct24 > p.maxPct24) return false
  if (c.metrics.rsi1h != null && (c.metrics.rsi1h < p.minRsi1h || c.metrics.rsi1h > p.maxRsi1h)) return false
  const atr4 = c.metrics.atrPct4h
  if (atr4 != null && (atr4 < p.minAtr4hPct || atr4 > p.maxAtr4hPct)) return false
  if (c.metrics.ema20_1h && c.metrics.ema20_1h > 0) {
    const ext = c.proposal.entry / c.metrics.ema20_1h - 1
    if (ext < p.minExtension1h || ext > p.maxExtension1h) return false
  }
  if (p.excludeFlags.some((f) => c.flags.includes(f))) return false
  if (p.requireTrend1h) {
    const e20 = c.metrics.ema20_1h
    const e50 = c.metrics.ema50_1h
    if (e20 == null || e50 == null || !(c.proposal.entry > e20 && e20 > e50)) return false
  }
  if (p.requireTrend4h) {
    const e20 = c.metrics.ema20_4h
    const e50 = c.metrics.ema50_4h
    if (e20 == null || e50 == null || !(c.proposal.entry > e20 && e20 > e50)) return false
  }
  if (p.requireTrend1d) {
    const e20 = c.metrics.ema20_1d
    const e50 = c.metrics.ema50_1d
    if (e20 == null || e50 == null || !(c.proposal.entry > e20 && e20 > e50)) return false
  }
  return true
}

function sortValue(c: Candidate, p: ExperimentParams): number {
  switch (p.sortBy) {
    case 'pct24':
      return c.pct24
    case 'atr4h':
      return c.metrics.atrPct4h ?? 0
    case 'extension1h':
      return c.metrics.ema20_1h && c.metrics.ema20_1h > 0 ? c.proposal.entry / c.metrics.ema20_1h - 1 : 0
    default:
      return c.score
  }
}

export class ExperimentStrategy implements StrategyLike {
  private dayKey = ''
  private locked = false
  private halted = false
  private entriesToday = 0
  private lastHeld = new Set<string>()
  private bannedUntil = new Map<string, number>()
  private lastTrailMove = new Map<string, number>()
  private partialDone = new Set<string>()

  constructor(private params: ExperimentParams = DEFAULT_EXPERIMENT_PARAMS) {}

  get scanTopN(): number {
    return this.params.scanTopN
  }

  build(input: StrategyInput): StrategyOutput {
    const p = this.params
    const intents: Intent[] = []
    const trailing: StrategyOutput['trailing'] = {}
    const now = input.now
    const day = input.day
    const dateKey = day.date
    if (dateKey !== this.dayKey) {
      this.dayKey = dateKey
      this.locked = false
      this.halted = false
      this.entriesToday = 0
      this.lastHeld = new Set()
      this.bannedUntil = new Map()
      this.lastTrailMove = new Map()
      this.partialDone = new Set()
    }
    const products = input.products
    const positions = input.positions.filter((x) => x.qty > 0)
    const heldProducts = new Set(positions.map((x) => x.product))

    // Detect positions that disappeared since the last cycle → treat as closed (usually a stop).
    for (const prod of this.lastHeld) {
      if (!heldProducts.has(prod)) {
        this.partialDone.delete(prod)
        const cooldown = Math.max(0, p.reentryCooldownMin) * 60_000
        if (cooldown > 0) this.bannedUntil.set(prod, now + cooldown)
      }
    }
    this.lastHeld = new Set(heldProducts)

    // Daily risk locks: stop trading once the day target is reached or the loss limit is hit.
    const openValue = positions.reduce((s, x) => s + (x.mark != null ? x.qty * x.mark : 0), 0)
    const exitCost = openValue * (input.fees.taker + 0.0015) + 0.002 * day.startEquity
    const goalThreshold = day.goalUsdc * (1 + p.goalCushionPct / 100) + exitCost
    if (p.lockGoal && !this.locked && day.goalUsdc > 0 && day.pnlNet >= goalThreshold) {
      this.locked = true
    }
    const stopLossUsdc = (p.dailyStopPct / 100) * day.startEquity
    if (!this.halted && p.dailyStopPct > 0 && day.pnlNet <= -stopLossUsdc) {
      this.halted = true
    }
    if (day.floorTriggered) this.halted = true

    if (this.locked || this.halted) {
      for (const pos of positions) {
        const prod = products.get(pos.product)
        if (!prod || isDustPosition(pos, prod)) continue
        const baseInc = Number(prod.base_increment) || 0
        const baseSize = baseInc > 0 ? floorToIncrement(pos.qty, String(baseInc)) : pos.qty
        const baseMin = Number(prod.base_min_size || baseInc)
        if (!(baseSize > 0) || (baseMin > 0 && baseSize < baseMin - 1e-12)) continue
        intents.push({
          kind: 'exit.toUsdc',
          product: pos.product,
          params: { baseSize },
          reason: this.locked ? 'Daily goal locked — exit to USDC' : 'Daily loss limit — flat for the day',
          summary: `Exit ${pos.product} to USDC`
        })
      }
      return { intents, trailing, overdrive: false, breaker: false, floorBreach: false }
    }

    // Optional partial profit taking: bank a fraction of a winner once it reaches a gain threshold.
    if (p.partialTakeFrac > 0) {
      for (const pos of positions) {
        if (this.partialDone.has(pos.product)) continue
        if (pos.mark == null || pos.avgEntry == null || !(pos.mark > 0) || !(pos.avgEntry > 0)) continue
        const gain = pos.mark / pos.avgEntry - 1
        if (gain < p.partialGainPct) continue
        const prod = products.get(pos.product)
        if (!prod) continue
        const baseInc = Number(prod.base_increment) || 0
        const qty = floorToIncrement(pos.qty * Math.min(1, p.partialTakeFrac), String(baseInc || '1'))
        const baseMin = Number(prod.base_min_size || baseInc)
        const quoteMin = Number(prod.quote_min_size || 0)
        if (!(qty > 0) || (baseMin > 0 && qty < baseMin - 1e-12) || (quoteMin > 0 && qty * pos.mark < quoteMin * 1.1)) continue
        if (qty >= pos.qty - 1e-12) continue
        this.partialDone.add(pos.product)
        intents.push({
          kind: 'exit.toUsdc',
          product: pos.product,
          params: { baseSize: qty },
          reason: `Partial take-profit ${(p.partialTakeFrac * 100).toFixed(0)}% at +${(gain * 100).toFixed(1)}%`,
          summary: `Sell ${qty} ${pos.base} (partial profit)`
        })
      }
    }

    // Optional trailing stop for open positions.
    for (const pos of positions) {
      if (!(p.trailPct > 0) || pos.mark == null || pos.avgEntry == null || pos.stopPrice == null) continue
      const profitPct = pos.mark / pos.avgEntry - 1
      if (profitPct < p.trailStartPct) continue
      const prod = products.get(pos.product)
      if (!prod) continue
      const priceInc = prod.price_increment || '0.000001'
      const last = this.lastTrailMove.get(pos.product) ?? 0
      if (now - last < 30_000) continue
      const desired = floorToIncrement(pos.mark * (1 - p.trailPct), priceInc)
      const minStep = Math.max(Number(priceInc), floorToIncrement(pos.mark * 0.002, priceInc))
      if (!(desired > pos.stopPrice + minStep && desired < pos.mark)) continue
      const baseInc = Number(prod.base_increment) || 1
      const baseSize = Number((Math.floor(pos.qty / baseInc + 1e-9) * baseInc).toFixed(10))
      if (!(baseSize > 0)) continue
      const limit = floorToIncrement(desired * (1 - p.stopLimitGapPct), priceInc)
      this.lastTrailMove.set(pos.product, now)
      intents.push({
        kind: 'stop.ratchet',
        product: pos.product,
        params: { baseSize, stopPrice: desired, limitPrice: limit },
        reason: `Trail ${(p.trailPct * 100).toFixed(1)}% below mark after ${(profitPct * 100).toFixed(1)}% profit`,
        summary: `Raise ${pos.product} stop ${pos.stopPrice} -> ${desired}`,
        meta: { trailing: { hwm: Math.max(pos.trailing?.hwm ?? 0, pos.mark), trailPct: p.trailPct } }
      })
    }

    // The simulator's minute-level "monitor" pass only manages open positions (locks, partials,
    // trailing); new entries happen on the strategy cycle (every cycleMinutes).
    if (input.positionsOnly) {
      return { intents, trailing, overdrive: false, breaker: false, floorBreach: false }
    }

    // Entries.
    const coolingDown = input.cooldownUntil != null && now < input.cooldownUntil
    const openBuyOrders = input.openOrders.filter((o) => o.side === 'BUY' && o.status === 'OPEN')
    if (
      coolingDown ||
      this.entriesToday >= p.maxEntriesPerDay ||
      positions.length + openBuyOrders.length >= p.maxPositions ||
      !input.candidates.length ||
      input.usdcAvailable < 1
    ) {
      return { intents, trailing, overdrive: false, breaker: false, floorBreach: false }
    }
    const utcHour = new Date(now).getUTCHours()
    if (utcHour < p.startUtcHour || utcHour >= p.cutoffUtcHour) {
      return { intents, trailing, overdrive: false, breaker: false, floorBreach: false }
    }

    const openBuyProducts = new Set(
      input.openOrders.filter((o) => o.side === 'BUY' && o.status === 'OPEN').map((o) => o.productId)
    )
    const candidates = input.candidates
      .filter((c) => passes(c, p))
      .filter((c) => !(p.respectMarketRiskOff && isCandidateRiskOff(c)))
      .filter((c) => !heldProducts.has(c.product) && !openBuyProducts.has(c.product))
      .filter((c) => !input.pendingKeys.has(`entry.new:${c.product}`))
      .filter((c) => {
        const until = this.bannedUntil.get(c.product)
        return until == null || now >= until
      })
      .sort((a, b) => sortValue(b, p) - sortValue(a, p) || b.score - a.score)

    for (const c of candidates) {
      if (this.entriesToday >= p.maxEntriesPerDay) break
      if (positions.length + openBuyOrders.length >= p.maxPositions) break
      const prod = products.get(c.product)
      if (!prod) continue
      const base = prod.product_id.split('-')[0]
      if (STABLECOINS.has(base)) continue
      const priceInc = prod.price_increment || '0.000001'
      const baseInc = Number(prod.base_increment) || 1
      const mark = c.price > 0 ? c.price : c.proposal.entry
      if (!(mark > 0)) continue
      const spreadFrac = Math.min(0.01, Math.max(0, c.spreadBps / 10000))
      const ask = mark * (1 + spreadFrac / 2)
      const bid = mark * (1 - spreadFrac / 2)
      const limitPrice =
        p.entryOrder === 'aggressive'
          ? flexFloor(ask, priceInc)
          : flexFloor(bid, priceInc)
      if (!(limitPrice > 0)) continue
      const equity = input.equity
      const maxByPct = (equity * Math.min(p.sizePct, input.settings.policy.caps.maxPositionPct)) / 100
      const budget = Math.min(input.usdcAvailable, maxByPct)
      if (budget < 1) continue
      const size = affordableQty(budget, limitPrice, input.fees.maker, baseInc)
      const baseMin = Number(prod.base_min_size || baseInc)
      const quoteMin = Number(prod.quote_min_size || 1)
      if (!(size > 0) || size < baseMin - 1e-12 || size * limitPrice < quoteMin - 1e-12) continue
      // Target / stop levels relative to the expected fill price.
      const atr1h = c.metrics.atrPct1h != null ? (c.metrics.atrPct1h / 100) * limitPrice : 0
      const atr4h = c.metrics.atrPct4h != null ? (c.metrics.atrPct4h / 100) * limitPrice : 0
      const tpDist = p.tpMode === 'atr1h' ? atr1h * p.tpAtrMult : p.tpMode === 'atr4h' ? atr4h * p.tpAtrMult : limitPrice * p.tpPct
      const slDist = p.slMode === 'atr1h' ? atr1h * p.slAtrMult : p.slMode === 'atr4h' ? atr4h * p.slAtrMult : limitPrice * p.slPct
      if (!(tpDist > 0) || !(slDist > 0)) continue
      const takeProfit = flexCeil(limitPrice + Math.max(tpDist, limitPrice * 0.005), priceInc)
      const stopTrigger = flexFloor(Math.max(limitPrice - slDist, limitPrice * 0.5), priceInc)
      const stopLimit = flexFloor(stopTrigger * (1 - p.stopLimitGapPct), priceInc)
      if (!(takeProfit > limitPrice && stopTrigger > 0 && stopTrigger < limitPrice)) continue
      const notional = size * limitPrice
      intents.push({
        kind: 'entry.new',
        product: c.product,
        params: {
          baseSize: size,
          limitPrice,
          postOnly: p.entryOrder === 'passive',
          takeProfitPrice: takeProfit,
          stopTriggerPrice: stopTrigger,
          stopLimitPrice: stopLimit,
          orderUsdc: notional,
          sizeUsdc: notional
        },
        reason: `Experiment: score ${c.score}, pct24 ${c.pct24.toFixed(1)}%, ATR4h ${(c.metrics.atrPct4h ?? 0).toFixed(2)}%, RSI1h ${(c.metrics.rsi1h ?? 0).toFixed(0)}`,
        summary: `Buy ${size} ${base} @ ${limitPrice} (TP ${takeProfit}, SL ${stopTrigger})`
      })
      this.entriesToday++
      break
    }
    return { intents, trailing, overdrive: false, breaker: false, floorBreach: false }
  }
}

function flexFloor(value: number, inc: string): number {
  return floorToIncrement(value, inc)
}
function flexCeil(value: number, inc: string): number {
  const v = Number(inc)
  if (!(v > 0)) return value
  return Math.ceil(value / v - 1e-9) * v
}

/** Build permissive experiment settings from the production snapshot (auto entries, no slot cap). */
export function experimentSettings(base: import('../shared/types').Settings, params: ExperimentParams): import('../shared/types').Settings {
  const s = structuredClone(base)
  s.policy.matrix = {
    ...s.policy.matrix,
    'entry.new': 'auto',
    'position.add': 'auto',
    'exit.toUsdc': 'auto',
    'exit.market': 'auto',
    'stop.ratchet': 'auto',
    'tp.set': 'auto',
    'protect.position': 'auto'
  }
  s.policy.caps.maxPositions = Math.max(12, params.maxPositions + 1)
  s.policy.caps.maxPositionPct = Math.max(s.policy.caps.maxPositionPct, Math.min(100, params.sizePct))
  s.policy.caps.maxOrderUsdc = 0
  s.policy.caps.autoEntryMaxUsdc = 0
  s.policy.caps.highVolSharePct = 0
  s.policy.overdrive.floorEnabled = false
  // The experimental strategy implements its own day locks / stops.
  s.policy.caps.dailyLossPct = Math.max(Number(s.policy.caps.dailyLossPct) || 5, 100)
  s.policy.caps.cooldownMinutes = 0
  s.policy.caps.trailMinStepPct = 0.001
  s.policy.caps.trailThrottleSec = 0
  return s
}
