import { StrategyEngine } from '../main/services/strategy'
import type { StrategyInput, StrategyOutput } from '../main/services/strategy'
import { RiskService } from '../main/services/risk'
import { floorToIncrement } from '../shared/money'
import type { Candidate, DayState, FeeRates, Intent, OrderView, PositionView, ProductInfo, Settings } from '../shared/types'
import type { ReplayDb } from './db'
import { DayMarket, type MarketStore } from './market'

const DAY = 86400

export interface OpenBuyOrder {
  orderId: string
  productId: string
  side: 'BUY'
  type: 'LIMIT'
  status: 'OPEN'
  baseSize: number
  limitPrice: number
  takeProfitPrice: number
  stopTriggerPrice: number
  stopLimitPrice: number
  sleeve?: 'highVol'
  postOnly: boolean
  placedAt: number
}

export interface SimPosition {
  product: string
  base: string
  qty: number
  avgEntry: number
  stopPrice: number | null
  stopLimit: number | null
  tpPrice: number | null
  trailing?: { hwm: number; trailPct?: number; lastMoveAt?: number }
  sleeve?: 'highVol' | 'standard'
  openedAt?: number
}

export interface SimTrade {
  time: number
  product: string
  side: 'BUY' | 'SELL'
  reason: 'entry' | 'add' | 'tp' | 'stop' | 'exit'
  price: number
  qty: number
  fee: number
  pnl?: number
}

export interface PendingApproval {
  id: string
  intent: Intent
  createdAt: number
  readyAt: number
  expiresAt: number
  key: string
}

export interface SimAccount {
  cash: number
  positions: Map<string, SimPosition>
  pendingBuys: OpenBuyOrder[]
  pendingApprovals: PendingApproval[]
  cooldownUntil: number
  floorDate: string
  floorTarget: number
  floorEquity: number
  floorArmed: boolean
  floorTriggered: boolean
  breakerDate: string
  lastDayEndEquity: number | null
  hasHistory: boolean
}

export type SimIntentLog = { time: number; kind: string; product?: string; summary?: string; ok: boolean; detail?: string }

export interface DayResult {
  date: string
  dayStart: number
  startEquity: number
  endEquity: number
  pnlNet: number
  pnlPct: number
  goalUsdc: number
  goalStatus: 'hit' | 'over' | 'missed'
  hitGoal: boolean
  peakEquity: number
  troughEquity: number
  peakPct: number
  troughPct: number
  fees: number
  tradeCount: number
  trades: SimTrade[]
  intents: SimIntentLog[]
  openPositions: { product: string; qty: number; avgEntry: number; mark: number; value: number }[]
  cycles: number
  partial: boolean
  equityCurve: { t: number; equity: number }[]
}

/** Minimal strategy interface used by the replay simulator (production engine or an experiment). */
export interface StrategyLike {
  build(input: StrategyInput): StrategyOutput
  /** Optional replay-only scan breadth (production uses top 12 gainers). */
  scanTopN?: number
}

export interface SimOptions {
  fees: FeeRates
  settings: Settings
  initialCapital?: number
  /** Simulated human approval delay window (seconds) for policy 'approval' intents. */
  approvalDelay?: { minSec: number; maxSec: number; ttlSec?: number }
  /** Alternative strategy implementation (defaults to the production StrategyEngine). */
  strategy?: StrategyLike
}

const DEFAULT_APPROVAL_DELAY = { minSec: 30, maxSec: 300, ttlSec: 900 }

function hashStr(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export interface RunDayOptions {
  /** End of the simulated window (epoch sec, exclusive). Defaults to dayStart + 86400. */
  endSec?: number
  recordCurve?: boolean
  recordTrades?: boolean
  /** Shared day market (lets the optimizer reuse computed indicator snapshots across configs). */
  market?: DayMarket
}

function isoDate(utcSec: number): string {
  return new Date(utcSec * 1000).toISOString().slice(0, 10)
}

export function createAccount(initialCapital: number): SimAccount {
  return {
    cash: initialCapital,
    positions: new Map(),
    pendingBuys: [],
    pendingApprovals: [],
    cooldownUntil: 0,
    floorDate: '',
    floorTarget: 0,
    floorEquity: 0,
    floorArmed: false,
    floorTriggered: false,
    breakerDate: '',
    lastDayEndEquity: null,
    hasHistory: false
  }
}

export function cloneAccount(acc: SimAccount): SimAccount {
  return {
    ...acc,
    positions: new Map([...acc.positions.entries()].map(([k, v]) => [k, { ...v, trailing: v.trailing ? { ...v.trailing } : undefined }])),
    pendingBuys: acc.pendingBuys.map((o) => ({ ...o })),
    pendingApprovals: acc.pendingApprovals.map((a) => ({ ...a }))
  }
}

export class ReplaySim {
  readonly account: SimAccount
  private strategy: StrategyLike
  private risk = new RiskService()
  private seq = 0

  constructor(
    private store: MarketStore,
    private db: ReplayDb,
    private opts: SimOptions
  ) {
    this.account = createAccount(opts.initialCapital ?? 200)
    this.strategy = opts.strategy || new StrategyEngine()
  }

  private get settings(): Settings {
    return this.opts.settings
  }

  private markOf(market: DayMarket, product: string, t: number): number {
    return market.markAt(product, t)
  }

  private equityAt(market: DayMarket, t: number): number {
    let eq = this.account.cash
    for (const p of this.account.positions.values()) {
      if (p.qty > 0) eq += p.qty * this.markOf(market, p.product, t)
    }
    return eq
  }

  private usdcAvailable(): number {
    let held = 0
    for (const o of this.account.pendingBuys) held += o.baseSize * o.limitPrice * (1 + this.opts.fees.maker)
    return Math.max(0, this.account.cash - held)
  }

  private positionsView(market: DayMarket, t: number): PositionView[] {
    const out: PositionView[] = []
    for (const p of this.account.positions.values()) {
      if (!(p.qty > 0)) continue
      const mark = this.markOf(market, p.product, t)
      const marketValue = p.qty * mark
      const avg = p.avgEntry
      out.push({
        product: p.product,
        base: p.base,
        qty: p.qty,
        available: p.qty,
        avgEntry: avg,
        mark,
        marketValue,
        unrealized: avg > 0 ? (mark - avg) * p.qty : null,
        unrealizedPct: avg > 0 ? (mark / avg - 1) * 100 : null,
        stopPrice: p.stopPrice,
        stopLimit: p.stopLimit,
        tpPrice: p.tpPrice,
        trailing: p.trailing ? { hwm: p.trailing.hwm, lastMoveAt: p.trailing.lastMoveAt, trailPct: p.trailing.trailPct } : undefined,
        sleeve: p.sleeve
      })
    }
    return out
  }

  private openOrders(): OrderView[] {
    const out: OrderView[] = []
    for (const o of this.account.pendingBuys) {
      out.push({
        orderId: o.orderId,
        productId: o.productId,
        side: 'BUY',
        type: 'LIMIT',
        status: 'OPEN',
        baseSize: o.baseSize,
        limitPrice: o.limitPrice,
        stopPrice: o.stopTriggerPrice
      })
    }
    for (const p of this.account.positions.values()) {
      if (!(p.qty > 0)) continue
      if (p.stopPrice != null || p.tpPrice != null) {
        out.push({
          orderId: `pos-${p.product}`,
          productId: p.product,
          side: 'SELL',
          type: 'TAKE_PROFIT_STOP_LOSS',
          status: 'OPEN',
          baseSize: p.qty,
          limitPrice: p.tpPrice,
          stopPrice: p.stopPrice
        })
      }
    }
    return out
  }

  private computeDayState(equity: number, anchorEquity: number, dayStart: number, openPositionsValue: number): DayState {
    const settings = this.settings
    const date = isoDate(dayStart)
    const goalUsdc = settings.goalType === 'pct' ? (anchorEquity * settings.goalValue) / 100 : settings.goalValue
    const pnlNet = equity - anchorEquity
    const pnlPct = anchorEquity > 0 ? (pnlNet / anchorEquity) * 100 : 0
    let goalStatus: DayState['goalStatus'] = 'missed'
    if (goalUsdc > 0 && pnlNet >= goalUsdc) goalStatus = pnlNet >= goalUsdc * 1.5 ? 'over' : 'hit'
    const overdrive = goalUsdc > 0 && pnlNet >= goalUsdc
    const acc = this.account
    const floorEnabled = settings.policy.overdrive.floorEnabled
    if (overdrive && floorEnabled && acc.floorDate !== date) {
      acc.floorDate = date
      acc.floorTarget = anchorEquity + goalUsdc
      acc.floorEquity = acc.floorTarget
      acc.floorArmed = false
      acc.floorTriggered = false
    }
    let equityFloor: number | null = null
    let floorArmed = false
    let floorTriggered = false
    if (acc.floorDate === date) {
      if (!(acc.floorTarget > 0)) acc.floorTarget = acc.floorEquity || anchorEquity + goalUsdc
      const feeBuffer = Math.ceil(openPositionsValue * Math.max(0, this.opts.fees.taker) * 100) / 100
      const cushionPct = Math.max(0, Number(settings.policy.overdrive.floorCushionPct) || 0)
      const cushion = Math.ceil(openPositionsValue * cushionPct * 100) / 100
      equityFloor = Math.ceil((acc.floorTarget + feeBuffer + cushion) * 100) / 100
      acc.floorEquity = equityFloor
      floorTriggered = acc.floorTriggered === true
      if (!floorTriggered && acc.floorArmed !== true && equity >= equityFloor - 1e-9) acc.floorArmed = true
      floorArmed = !floorTriggered && acc.floorArmed === true
    }
    return {
      date,
      startEquity: anchorEquity,
      equity,
      realized: pnlNet,
      unrealized: 0,
      fees: 0,
      pnlNet,
      pnlPct,
      goalType: settings.goalType,
      goalValue: settings.goalValue,
      goalUsdc,
      goalStatus,
      overdrive,
      equityFloor,
      floorArmed,
      floorTriggered,
      breakerTriggered: acc.breakerDate === date
    }
  }

  private pendingKeys(): Set<string> {
    return new Set(this.account.pendingApprovals.map((a) => a.key))
  }

  private approvalDelaySec(intent: Intent, t: number): number {
    const cfg = this.opts.approvalDelay || DEFAULT_APPROVAL_DELAY
    const min = Math.max(0, cfg.minSec)
    const max = Math.max(min, cfg.maxSec)
    if (max === min) return min
    const span = max - min
    const h = hashStr(`${intent.kind}|${intent.product || ''}|${JSON.stringify(intent.params)}|${t}`)
    return min + (h % (span + 1))
  }

  private repriceIntent(intent: Intent, t: number, market: DayMarket): Intent {
    const product = intent.product!
    const q = market.quoteAt(product, t)
    if (!q) return intent
    const prod = this.store.byId.get(product)
    const priceInc = prod?.price_increment || '0.000001'
    const orig = Number(intent.params.limitPrice)
    let limit = orig
    if (intent.params.postOnly !== false && limit >= q.ask) {
      let candidate = floorToIncrement(q.bid, priceInc)
      let guard = 0
      while (candidate > 0 && candidate >= q.ask && guard++ < 10) candidate = floorToIncrement(candidate - Number(priceInc), priceInc)
      if (!(candidate > 0) || candidate >= q.ask) return intent
      if (candidate < limit) limit = candidate
    }
    if (Math.abs(limit - orig) < 1e-12) return intent
    const baseSize = Number(intent.params.baseSize)
    return {
      ...intent,
      params: {
        ...intent.params,
        limitPrice: limit,
        orderUsdc: baseSize * limit,
        sizeUsdc: baseSize * limit
      }
    }
  }

  private processApprovals(
    t: number,
    dayStart: number,
    market: DayMarket,
    intentsLog: SimIntentLog[],
    recordTrade: (tr: SimTrade) => void
  ): void {
    const acc = this.account
    if (!acc.pendingApprovals.length) return
    const nowMs = t * 1000
    const remaining: PendingApproval[] = []
    for (const a of acc.pendingApprovals) {
      if (a.expiresAt <= nowMs) {
        intentsLog.push({ time: t, kind: a.intent.kind, product: a.intent.product, summary: a.intent.summary, ok: false, detail: 'approval expired' })
        continue
      }
      if (a.readyAt > nowMs) {
        remaining.push(a)
        continue
      }
      let intent = a.intent
      if (intent.kind === 'entry.new' || intent.kind === 'position.add') intent = this.repriceIntent(intent, t, market)
      const positions = this.positionsView(market, t)
      const equity = this.equityAt(market, t)
      const dayState = this.computeDayState(
        equity,
        acc.hasHistory && acc.lastDayEndEquity != null ? acc.lastDayEndEquity : equity,
        dayStart,
        positions.reduce((s, p) => s + Math.max(0, p.marketValue), 0)
      )
      void dayState
      const riskCtx = {
        settings: this.settings,
        fees: this.opts.fees,
        usdcAvailable: this.usdcAvailable(),
        equity,
        positions,
        openOrders: this.openOrders(),
        products: this.store.byId,
        cooldownUntil: acc.cooldownUntil > nowMs ? acc.cooldownUntil : undefined,
        riskOffProducts:
          a.intent.product && market.productRiskOff(a.intent.product, t) ? new Set([a.intent.product]) : new Set<string>(),
        floorTriggered: acc.floorDate === isoDate(dayStart) && acc.floorTriggered,
        now: nowMs
      }
      const risk = this.risk.validate(intent, riskCtx)
      if (risk.decision === 'forbidden') {
        intentsLog.push({
          time: t,
          kind: intent.kind,
          product: intent.product,
          summary: intent.summary,
          ok: false,
          detail: `approval dropped: ${risk.reasons.join('; ')}`
        })
        continue
      }
      const res = this.executeIntent(intent, t, market, recordTrade)
      const waited = Math.round(((a.readyAt - a.createdAt) / 1000) | 0)
      intentsLog.push({
        time: t,
        kind: intent.kind,
        product: intent.product,
        summary: intent.summary,
        ok: res.ok,
        detail: `approval approved after ${waited}s${res.detail ? ` — ${res.detail}` : ''}`
      })
    }
    acc.pendingApprovals = remaining
  }

  private applyPlan(
    plan: { intents: Intent[]; trailing: Record<string, { hwm: number; trailPct: number; lastMoveAt?: number }> },
    t: number,
    day: DayState,
    positions: PositionView[],
    equity: number,
    market: DayMarket,
    intentsLog: SimIntentLog[],
    recordTrade: (tr: SimTrade) => void
  ): void {
    const settings = this.settings
    const fees = this.opts.fees
    const acc = this.account
    for (const [product, tr] of Object.entries(plan.trailing)) {
      const pos = acc.positions.get(product)
      if (!pos) continue
      pos.trailing = { ...(pos.trailing || {}), hwm: tr.hwm, trailPct: tr.trailPct }
    }
    const riskCtx = {
      settings,
      fees,
      usdcAvailable: this.usdcAvailable(),
      equity,
      positions,
      openOrders: this.openOrders(),
      products: this.store.byId,
      cooldownUntil: acc.cooldownUntil > t * 1000 ? acc.cooldownUntil : undefined,
      riskOffProducts: new Set(
        plan.intents
          .map((i) => i.product)
          .filter((p): p is string => !!p && market.productRiskOff(p, t))
      ),
      floorTriggered: day.floorTriggered,
      now: t * 1000
    }
    for (const intent of plan.intents) {
      const risk = this.risk.validate(intent, riskCtx)
      if (risk.decision === 'forbidden') {
        intentsLog.push({ time: t, kind: intent.kind, product: intent.product, summary: intent.summary, ok: false, detail: risk.reasons.join('; ') })
        continue
      }
      // LLM classifier excluded; policy approvals are assumed instantly granted in the replay.
      if (risk.decision === 'approval') {
        const delay = this.approvalDelaySec(intent, t)
        const ttl = this.opts.approvalDelay?.ttlSec ?? DEFAULT_APPROVAL_DELAY.ttlSec
        this.account.pendingApprovals.push({
          id: `appr-${++this.seq}`,
          intent,
          createdAt: t * 1000,
          readyAt: t * 1000 + delay * 1000,
          expiresAt: t * 1000 + ttl * 1000,
          key: `${intent.kind}:${intent.product || ''}`
        })
        intentsLog.push({
          time: t,
          kind: intent.kind,
          product: intent.product,
          summary: intent.summary,
          ok: true,
          detail: `approval queued (${delay}s)`
        })
        continue
      }
      const res = this.executeIntent(intent, t, market, recordTrade)
      intentsLog.push({ time: t, kind: intent.kind, product: intent.product, summary: intent.summary, ok: res.ok, detail: res.detail })
      riskCtx.usdcAvailable = this.usdcAvailable()
      riskCtx.positions = this.positionsView(market, t)
      riskCtx.openOrders = this.openOrders()
    }
  }

  private closePosition(
    pos: SimPosition,
    price: number,
    feeRate: number,
    t: number,
    reason: 'tp' | 'stop' | 'exit',
    recordTrade: (tr: SimTrade) => void,
    qtyOverride?: number
  ): void {
    const qty = qtyOverride != null ? Math.min(qtyOverride, pos.qty) : pos.qty
    const proceeds = qty * price * (1 - feeRate)
    const pnl = proceeds - qty * pos.avgEntry
    this.account.cash += proceeds
    if (qty >= pos.qty - 1e-12) this.account.positions.delete(pos.product)
    else pos.qty -= qty
    recordTrade({ time: t, product: pos.product, side: 'SELL', reason, price, qty, fee: qty * price * feeRate, pnl })
  }

  private executeIntent(intent: Intent, t: number, market: DayMarket, recordTrade: (tr: SimTrade) => void): { ok: boolean; detail?: string } {
    const acc = this.account
    const fees = this.opts.fees
    const product = intent.product!
    switch (intent.kind) {
      case 'entry.new':
      case 'position.add': {
        const baseSize = Number(intent.params.baseSize)
        const limitPrice = Number(intent.params.limitPrice)
        if (!(baseSize > 0) || !(limitPrice > 0)) return { ok: false, detail: 'invalid size/price' }
        acc.pendingBuys.push({
          orderId: `sim-${++this.seq}`,
          productId: product,
          side: 'BUY',
          type: 'LIMIT',
          status: 'OPEN',
          baseSize,
          limitPrice,
          takeProfitPrice: Number(intent.params.takeProfitPrice),
          stopTriggerPrice: Number(intent.params.stopTriggerPrice),
          stopLimitPrice: Number(intent.params.stopLimitPrice || 0),
          sleeve: intent.meta?.sleeve === 'highVol' ? 'highVol' : undefined,
          postOnly: intent.params.postOnly !== false,
          placedAt: t
        })
        return { ok: true, detail: 'limit order placed' }
      }
      case 'protect.position': {
        const pos = acc.positions.get(product)
        if (!pos || !(pos.qty > 0)) return { ok: false, detail: 'no position' }
        pos.stopPrice = Number(intent.params.stopPrice)
        pos.stopLimit = Number(intent.params.stopPrice)
        pos.tpPrice = Number(intent.params.takeProfitPrice)
        return { ok: true }
      }
      case 'stop.ratchet': {
        const pos = acc.positions.get(product)
        if (!pos || !(pos.qty > 0)) return { ok: false, detail: 'no position' }
        pos.stopPrice = Number(intent.params.stopPrice)
        pos.stopLimit = Number(intent.params.limitPrice)
        const tr = intent.meta?.trailing
        if (tr) {
          pos.trailing = {
            ...(pos.trailing || { hwm: 0 }),
            hwm: Number(tr.hwm) || pos.trailing?.hwm || 0,
            trailPct: Number(tr.trailPct) || pos.trailing?.trailPct,
            lastMoveAt: t
          }
        }
        return { ok: true }
      }
      case 'tp.set': {
        const pos = acc.positions.get(product)
        if (!pos || !(pos.qty > 0)) return { ok: false, detail: 'no position' }
        pos.tpPrice = Number(intent.params.takeProfitPrice ?? intent.params.price)
        return { ok: true }
      }
      case 'exit.toUsdc':
      case 'exit.market': {
        const pos = acc.positions.get(product)
        if (!pos || !(pos.qty > 0)) return { ok: false, detail: 'no position' }
        const mark = market.markAt(product, t)
        const price = mark * (1 - 0.0002) // ~2 bps half-spread assumption for market exits
        const qty = pos.qty
        this.closePosition(pos, price, fees.taker, t, 'exit', recordTrade, qty)
        return { ok: true }
      }
      default:
        return { ok: false, detail: `unsupported ${intent.kind}` }
    }
  }

  runDay(dayStart: number, options: RunDayOptions = {}): DayResult {
    const settings = this.settings
    const fees = this.opts.fees
    const marketEnd = Math.min(options.endSec ?? dayStart + DAY, dayStart + DAY)
    const date = isoDate(dayStart)
    const market = options.market || new DayMarket(this.store, this.db, dayStart)
    const acc = this.account
    // Anchor to the previous day's close (bot semantics), or current equity on the first day.
    const anchorEquity = acc.hasHistory && acc.lastDayEndEquity != null ? acc.lastDayEndEquity : this.equityAt(market, dayStart)
    const trades: SimTrade[] = []
    const intentsLog: SimIntentLog[] = []
    const equityCurve: { t: number; equity: number }[] = []
    let feesToday = 0
    let tradeCount = 0
    let lastCandidates: Candidate[] = []
    let peak = anchorEquity
    let trough = anchorEquity
    let cycles = 0
    let lastEquity = anchorEquity
    const cycleSec = Math.max(1, settings.cycleMinutes) * 60
    const totalMinutes = Math.floor((marketEnd - dayStart) / 60)

    const recordTrade = (tr: SimTrade) => {
      tradeCount++
      if (options.recordTrades !== false) trades.push(tr)
      feesToday += tr.fee
    }

    const fullCycle = (t: number): number => {
      // Cancel unfilled entry/add limit orders that survived past the configured minute TTL
      // (live bot checks the same TTL every monitor tick and full cycle, freeing held USDC).
      const ttlMinutes = Number(settings.policy.caps.entryOrderTtlMinutes ?? 2)
      if (ttlMinutes > 0) {
        const ttlSec = Math.max(15, Math.round(ttlMinutes * 60))
        for (const o of [...acc.pendingBuys]) {
          if (t - o.placedAt >= ttlSec) {
            acc.pendingBuys = acc.pendingBuys.filter((x) => x.orderId !== o.orderId)
            intentsLog.push({
              time: t,
              kind: 'entry.cancelled',
              product: o.productId,
              summary: `Cancelled unfilled entry ${o.productId} after ${ttlMinutes} min`,
              ok: true
            })
          }
        }
      }
      const equity = this.equityAt(market, t)
      const positions = this.positionsView(market, t)
      const openPosValue = positions.reduce((s, p) => s + Math.max(0, p.marketValue), 0)
      const dayState = this.computeDayState(equity, anchorEquity, dayStart, openPosValue)
      const candidates = market.candidatesAt(t, settings, positions.map((p) => p.product), fees, this.strategy.scanTopN ?? 12)
      lastCandidates = candidates
      const swingPctByProduct: Record<string, number> = {}
      const markSamplesByProduct: Record<string, { ts: number; price: number }[]> = {}
      for (const p of positions) {
        const sw = market.swingPct(p.product, t)
        if (sw != null) swingPctByProduct[p.product] = sw
        markSamplesByProduct[p.product] = market.markSamples(p.product, t, settings.cycleMinutes)
      }
      const plan = this.strategy.build({
        settings,
        fees,
        day: dayState,
        positions,
        openOrders: this.openOrders(),
        candidates,
        usdcAvailable: this.usdcAvailable(),
        equity,
        products: this.store.byId,
        pendingKeys: this.pendingKeys(),
        cooldownUntil: acc.cooldownUntil > t * 1000 ? acc.cooldownUntil : undefined,
        swingPctByProduct,
        markSamplesByProduct,
        now: t * 1000
      })
      if (plan.breaker || plan.floorBreach) {
        if (plan.breaker) acc.breakerDate = dayState.date
        if (plan.floorBreach) {
          acc.floorTriggered = true
          acc.floorArmed = false
        }
        const mins = Math.max(0, Number(settings.policy.caps.cooldownMinutes) || 0)
        acc.cooldownUntil = Math.max(acc.cooldownUntil, t * 1000 + mins * 60_000)
      }
      this.applyPlan(plan, t, dayState, positions, equity, market, intentsLog, recordTrade)
      return this.equityAt(market, t)
    }

    for (let m = 0; m < totalMinutes; m++) {
      const candleStart = dayStart + m * 60
      const t = candleStart + 60
      void candleStart

      // 1) Protective fills (TP/stop) using the minute's OHLC. Stops checked first (conservative).
      for (const pos of [...acc.positions.values()]) {
        if (!(pos.qty > 0) || pos.openedAt === t) continue
        const candle = market.candleEndingAt(pos.product, t)
        if (!candle) continue
        if (pos.stopPrice != null && pos.stopPrice > 0 && candle.low <= pos.stopPrice) {
          const limit = pos.stopLimit != null && pos.stopLimit > 0 ? pos.stopLimit : pos.stopPrice
          const price = candle.open < limit ? candle.open : limit
          this.closePosition(pos, price, fees.taker, t, 'stop', recordTrade)
          continue
        }
        if (pos.tpPrice != null && pos.tpPrice > 0 && candle.high >= pos.tpPrice) {
          this.closePosition(pos, pos.tpPrice, fees.maker, t, 'tp', recordTrade)
          continue
        }
      }

      // 2) Pending limit buy fills
      for (const order of [...acc.pendingBuys]) {
        if (order.placedAt === t) continue
        const candle = market.candleEndingAt(order.productId, t)
        if (!candle) continue
        if (candle.low <= order.limitPrice) {
          // A limit buy gapped below its limit fills at the better open price.
          const price = candle.open < order.limitPrice ? candle.open : order.limitPrice
          // Crossing the spread (post_only off) pays taker fees; resting limits pay maker fees.
          const feeRate = order.postOnly ? fees.maker : fees.taker
          const cost = order.baseSize * price * (1 + feeRate)
          if (cost > acc.cash + 1e-9) continue
          acc.cash -= cost
          const existing = acc.positions.get(order.productId)
          const unitCost = price * (1 + feeRate)
          const base = order.productId.split('-')[0]
          if (existing && existing.qty > 0) {
            const totalQty = existing.qty + order.baseSize
            existing.avgEntry = (existing.avgEntry * existing.qty + unitCost * order.baseSize) / totalQty
            existing.qty = totalQty
            existing.tpPrice = order.takeProfitPrice
            existing.stopPrice = order.stopTriggerPrice
            existing.stopLimit = order.stopLimitPrice
            existing.sleeve = order.sleeve === 'highVol' ? 'highVol' : existing.sleeve === 'highVol' ? 'highVol' : 'standard'
            recordTrade({ time: t, product: order.productId, side: 'BUY', reason: 'add', price, qty: order.baseSize, fee: order.baseSize * price * feeRate })
          } else {
            acc.positions.set(order.productId, {
              product: order.productId,
              base,
              qty: order.baseSize,
              avgEntry: unitCost,
              stopPrice: order.stopTriggerPrice,
              stopLimit: order.stopLimitPrice,
              tpPrice: order.takeProfitPrice,
              trailing: { hwm: price },
              sleeve: order.sleeve === 'highVol' ? 'highVol' : 'standard',
              openedAt: t
            })
            recordTrade({ time: t, product: order.productId, side: 'BUY', reason: 'entry', price, qty: order.baseSize, fee: order.baseSize * price * feeRate })
          }
          acc.pendingBuys = acc.pendingBuys.filter((o) => o.orderId !== order.orderId)
        }
      }

      // 2b) Human approvals that became due (reprice entries down if the book moved)
      this.processApprovals(t, dayStart, market, intentsLog, recordTrade)

      // 3) Mark-to-market
      const equity = this.equityAt(market, t)
      lastEquity = equity
      if (equity > peak) peak = equity
      if (equity < trough) trough = equity

      // 4) Fast monitor pass (trailing ratchet / TP trail / protection restore) each minute
      let ranCycle = false
      const positions = this.positionsView(market, t)
      if (positions.length) {
        const openPosValue = positions.reduce((s, p) => s + Math.max(0, p.marketValue), 0)
        const dayState = this.computeDayState(equity, anchorEquity, dayStart, openPosValue)
        const swingPctByProduct: Record<string, number> = {}
        const markSamplesByProduct: Record<string, { ts: number; price: number }[]> = {}
        for (const p of positions) {
          const sw = market.swingPct(p.product, t)
          if (sw != null) swingPctByProduct[p.product] = sw
          markSamplesByProduct[p.product] = market.markSamples(p.product, t, settings.cycleMinutes)
        }
        const plan = this.strategy.build({
          settings,
          fees,
          day: dayState,
          positions,
          openOrders: this.openOrders(),
          candidates: lastCandidates,
          usdcAvailable: this.usdcAvailable(),
          equity,
          products: this.store.byId,
          pendingKeys: this.pendingKeys(),
          cooldownUntil: acc.cooldownUntil > t * 1000 ? acc.cooldownUntil : undefined,
          swingPctByProduct,
          markSamplesByProduct,
          positionsOnly: true,
          now: t * 1000
        })
        this.applyPlan(plan, t, dayState, positions, equity, market, intentsLog, recordTrade)
        if (plan.breaker || plan.floorBreach) {
          // Protective breach on a fast pass escalates to a full cycle immediately (bot behavior);
          // the full cycle computes the day state and emits the protective exits itself.
          lastEquity = fullCycle(t)
          cycles++
          ranCycle = true
        }
      }

      // 5) Scheduled cycle
      if (!ranCycle && t % cycleSec === 0) {
        const eq = fullCycle(t)
        lastEquity = eq
        cycles++
        if (options.recordCurve !== false) equityCurve.push({ t, equity: eq })
      }
    }

    const endEquity = lastEquity
    const pnlNet = endEquity - anchorEquity
    const pnlPct = anchorEquity > 0 ? (pnlNet / anchorEquity) * 100 : 0
    const goalUsdc = settings.goalType === 'pct' ? (anchorEquity * settings.goalValue) / 100 : settings.goalValue
    let goalStatus: DayResult['goalStatus'] = 'missed'
    if (goalUsdc > 0 && pnlNet >= goalUsdc) goalStatus = pnlNet >= goalUsdc * 1.5 ? 'over' : 'hit'
    const endMarkT = Math.floor(marketEnd / 60) * 60
    const openPositions = [...acc.positions.values()]
      .filter((p) => p.qty > 0)
      .map((p) => {
        const mark = this.markOf(market, p.product, endMarkT)
        return { product: p.product, qty: p.qty, avgEntry: p.avgEntry, mark, value: p.qty * mark }
      })
    acc.lastDayEndEquity = endEquity
    acc.hasHistory = true
    return {
      date,
      dayStart,
      startEquity: anchorEquity,
      endEquity,
      pnlNet,
      pnlPct,
      goalUsdc,
      goalStatus,
      hitGoal: goalStatus !== 'missed',
      peakEquity: peak,
      troughEquity: trough,
      peakPct: anchorEquity > 0 ? ((peak - anchorEquity) / anchorEquity) * 100 : 0,
      troughPct: anchorEquity > 0 ? ((trough - anchorEquity) / anchorEquity) * 100 : 0,
      fees: feesToday,
      tradeCount,
      trades,
      intents: intentsLog,
      openPositions,
      cycles,
      partial: marketEnd < dayStart + DAY,
      equityCurve
    }
  }
}
