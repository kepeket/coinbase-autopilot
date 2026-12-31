import { randomUUID } from 'node:crypto'
import type { Db } from '../db'
import type { FeeRates, Intent, OrderView } from '../../shared/types'

export interface PaperPosition {
  product: string
  qty: number
  avgEntry: number
  stopPrice: number | null
  stopLimit: number | null
  tpPrice: number | null
  hwm: number
  lastMoveAt?: number
  trailPct?: number
  sleeve?: 'highVol' | 'standard'
}

export interface PaperState {
  initialized: boolean
  cash: number
  positions: Record<string, PaperPosition>
  orders: OrderView[]
}

export interface PaperEvent {
  product: string
  reason: 'tp' | 'stop'
  price: number
  qty: number
  pnl: number
}

const KEY = 'paper_state_v1'

export class PaperBroker {
  state: PaperState

  constructor(private db: Db) {
    this.state = this.db.kvGet<PaperState>(KEY) || { initialized: false, cash: 0, positions: {}, orders: [] }
  }

  private save(): void {
    this.db.kvSet(KEY, this.state)
  }

  ensureInit(cash: number): void {
    if (!this.state.initialized) {
      this.state = { initialized: true, cash, positions: {}, orders: [], }
      this.save()
    }
  }

  reset(cash: number): void {
    this.state = { initialized: true, cash, positions: {}, orders: [] }
    this.save()
  }

  /** Replace the paper account with a mirrored production portfolio. */
  replaceState(cash: number, positions: PaperPosition[]): void {
    const map: Record<string, PaperPosition> = {}
    for (const p of positions) {
      if (p.qty > 0) map[p.product] = { ...p }
    }
    this.state = { initialized: true, cash, positions: map, orders: [] }
    this.save()
  }

  getPositions(): PaperPosition[] {
    return Object.values(this.state.positions)
  }

  getOrders(): OrderView[] {
    return this.state.orders.filter((o) => o.status === 'OPEN')
  }

  async execute(
    intent: Intent,
    ctx: { fees: FeeRates; bestBid?: number; bestAsk?: number }
  ): Promise<{ ok: boolean; message: string; orderId?: string; paper: boolean; pnl?: number }> {
    const fees = ctx.fees
    const now = Date.now()
    switch (intent.kind) {
      case 'entry.new':
      case 'position.add': {
        const product = intent.product!
        const price = Number(intent.params.limitPrice)
        const qty = Number(intent.params.baseSize)
        if (!(price > 0) || !(qty > 0)) return { ok: false, message: 'invalid paper entry', paper: true }
        const cost = qty * price * (1 + fees.maker)
        if (cost > this.state.cash + 1e-9) return { ok: false, message: 'paper: insufficient USDC', paper: true }
        this.state.cash -= cost
        const existing = this.state.positions[product]
        const avgEntry = price * (1 + fees.maker)
        const sleeve = intent.meta?.sleeve === 'highVol' ? 'highVol' : 'standard'
        if (existing) {
          const totQty = existing.qty + qty
          existing.avgEntry = (existing.avgEntry * existing.qty + avgEntry * qty) / totQty
          existing.qty = totQty
          existing.sleeve = sleeve
        } else {
          this.state.positions[product] = {
            product,
            qty,
            avgEntry,
            stopPrice: intent.params.stopTriggerPrice ?? null,
            stopLimit: null,
            tpPrice: intent.params.takeProfitPrice ?? null,
            hwm: price,
            lastMoveAt: now,
            sleeve
          }
        }
        const orderId = `PAPER-${randomUUID().slice(0, 8)}`
        this.state.orders.unshift({
          orderId,
          productId: product,
          side: 'BUY',
          type: 'LIMIT',
          status: 'FILLED',
          baseSize: qty,
          limitPrice: price,
          filledSize: qty,
          completionPct: 100,
          avgFillPrice: price,
          createdAt: new Date().toISOString()
        })
        this.save()
        return { ok: true, message: `Paper filled BUY ${qty} ${product} @ ${price}`, orderId, paper: true }
      }
      case 'protect.position': {
        const product = intent.product!
        const pos = this.state.positions[product]
        if (!pos) return { ok: false, message: 'paper: no position to protect', paper: true }
        const stop = Number(intent.params.stopPrice)
        const tp = Number(intent.params.takeProfitPrice)
        if (!(stop > 0) || !(tp > stop)) return { ok: false, message: 'paper: invalid protective bracket', paper: true }
        pos.stopPrice = stop
        pos.stopLimit = null
        pos.tpPrice = tp
        this.save()
        return { ok: true, message: `Paper protective TP ${tp} / SL ${stop} restored`, paper: true }
      }
      case 'stop.ratchet': {
        const product = intent.product!
        const pos = this.state.positions[product]
        if (!pos) return { ok: false, message: 'paper: no position for stop', paper: true }
        pos.stopPrice = Number(intent.params.stopPrice)
        pos.stopLimit = Number(intent.params.limitPrice)
        pos.lastMoveAt = now
        if (intent.meta?.trailing) {
          pos.hwm = intent.meta.trailing.hwm ?? pos.hwm
          pos.trailPct = intent.meta.trailing.trailPct ?? pos.trailPct
        }
        this.save()
        return { ok: true, message: `Paper stop raised to ${pos.stopPrice} (limit ${pos.stopLimit})`, paper: true }
      }
      case 'tp.set': {
        const product = intent.product!
        const pos = this.state.positions[product]
        if (!pos) return { ok: false, message: 'paper: no position for take-profit', paper: true }
        const newTp = Number(intent.params.takeProfitPrice ?? intent.params.price)
        if (!(newTp > 0)) return { ok: false, message: 'paper: invalid take-profit price', paper: true }
        pos.tpPrice = newTp
        this.save()
        return { ok: true, message: `Paper take-profit raised to ${newTp}`, paper: true }
      }
      case 'exit.toUsdc':
      case 'exit.market': {
        const product = intent.product!
        const pos = this.state.positions[product]
        if (!pos) return { ok: false, message: 'paper: no position to exit', paper: true }
        const qty = Math.min(Number(intent.params.baseSize || pos.qty), pos.qty)
        const price = ctx.bestBid && ctx.bestBid > 0 ? ctx.bestBid : pos.avgEntry
        const proceeds = qty * price * (1 - fees.taker)
        const pnl = (price * (1 - fees.taker) - pos.avgEntry) * qty
        this.state.cash += proceeds
        pos.qty -= qty
        if (pos.qty <= 1e-12) delete this.state.positions[product]
        else this.state.positions[product] = pos
        const orderId = `PAPER-${randomUUID().slice(0, 8)}`
        this.state.orders.unshift({
          orderId,
          productId: product,
          side: 'SELL',
          type: 'MARKET',
          status: 'FILLED',
          baseSize: qty,
          filledSize: qty,
          completionPct: 100,
          avgFillPrice: price,
          createdAt: new Date().toISOString()
        })
        this.save()
        return { ok: true, message: `Paper sold ${qty} ${product} @ ${price} (net ${proceeds.toFixed(4)} USDC)`, orderId, paper: true, pnl }
      }
      default:
        return { ok: false, message: `paper: unsupported action ${intent.kind}`, paper: true }
    }
  }

  /** Update high-water marks and simulate TP/SL fills on live quotes. Returns events. */
  processMarks(quotes: Map<string, { bid: number; ask: number }>, fees: FeeRates): PaperEvent[] {
    const events: PaperEvent[] = []
    let changed = false
    for (const pos of Object.values(this.state.positions)) {
      const q = quotes.get(pos.product)
      if (!q || !(q.bid > 0)) continue
      if (q.bid > pos.hwm) {
        pos.hwm = q.bid
        changed = true
      }
      if (pos.tpPrice && q.bid >= pos.tpPrice) {
        const price = pos.tpPrice
        const qty = pos.qty
        const proceeds = qty * price * (1 - fees.maker)
        const pnl = (price * (1 - fees.maker) - pos.avgEntry) * qty
        this.state.cash += proceeds
        delete this.state.positions[pos.product]
        events.push({ product: pos.product, reason: 'tp', price, qty, pnl })
        this.state.orders.unshift({ orderId: `PAPER-${randomUUID().slice(0, 8)}`, productId: pos.product, side: 'SELL', type: 'LIMIT', status: 'FILLED', baseSize: qty, limitPrice: price, filledSize: qty, completionPct: 100, avgFillPrice: price, createdAt: new Date().toISOString() })
        changed = true
        continue
      }
      if (pos.stopPrice && q.bid <= pos.stopPrice) {
        const limit = pos.stopLimit ?? pos.stopPrice
        const price = q.bid <= limit ? q.bid : limit
        const qty = pos.qty
        const proceeds = qty * price * (1 - fees.taker)
        const pnl = (price * (1 - fees.taker) - pos.avgEntry) * qty
        this.state.cash += proceeds
        delete this.state.positions[pos.product]
        events.push({ product: pos.product, reason: 'stop', price, qty, pnl })
        this.state.orders.unshift({ orderId: `PAPER-${randomUUID().slice(0, 8)}`, productId: pos.product, side: 'SELL', type: 'STOP_LIMIT', status: 'FILLED', baseSize: qty, stopPrice: pos.stopPrice, limitPrice: limit, filledSize: qty, completionPct: 100, avgFillPrice: price, createdAt: new Date().toISOString() })
        changed = true
      }
    }
    if (changed) this.save()
    return events
  }
}
