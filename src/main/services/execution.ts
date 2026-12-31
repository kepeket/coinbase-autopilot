import { randomUUID } from 'node:crypto'
import type { Adapter } from '../coinbase/adapter'
import { normalizeOrder } from '../coinbase/adapter'
import type { Db } from '../db'
import type { FeeRates, Intent, OrderView } from '../../shared/types'
import type { PaperBroker } from './paper'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const isCanceled = (status: string) => status.toUpperCase().startsWith('CANCEL') || status.toUpperCase() === 'EXPIRED'
const isFilled = (status: string) => ['FILLED', 'DONE'].includes(status.toUpperCase())

export interface ExecResult {
  ok: boolean
  message: string
  orderId?: string
  paper?: boolean
  /** realized P&L for paper exits (used for post-loss cooldown) */
  pnl?: number
}

export interface ExecContext {
  fees: FeeRates
  paper: boolean
  bestBid?: number
  bestAsk?: number
}

export class ExecutionService {
  constructor(private db: Db, private adapter: Adapter, private paper: PaperBroker) {}

  /** Coinbase can briefly 404 a just-created order (eventual consistency); retry before giving up. */
  private async lookupOrder(id: string, attempts = 4): Promise<OrderView | null> {
    for (let i = 0; i < attempts; i++) {
      try {
        return normalizeOrder(await this.adapter.order(id))
      } catch {
        if (i < attempts - 1) await sleep(350)
      }
    }
    return null
  }

  private async cancelVerified(id: string): Promise<OrderView> {
    await this.adapter.cancel([id])
    let o = normalizeOrder(await this.adapter.order(id))
    for (let i = 0; i < 4 && o.status.toUpperCase() === 'OPEN'; i++) {
      await sleep(350)
      o = normalizeOrder(await this.adapter.order(id))
    }
    this.db.saveOrder(o)
    return o
  }

  async execute(intent: Intent, ctx: ExecContext): Promise<ExecResult> {
    if (ctx.paper) return this.paper.execute(intent, ctx)
    try {
      switch (intent.kind) {
        case 'entry.new':
        case 'position.add':
          return await this.execEntry(intent)
        case 'protect.position':
          return await this.execProtect(intent)
        case 'stop.ratchet':
          return await this.execRatchet(intent)
        case 'tp.set':
          return await this.execTpSet(intent)
        case 'exit.toUsdc':
        case 'exit.market':
          return await this.execExit(intent)
        default:
          return { ok: false, message: `unsupported intent ${intent.kind}` }
      }
    } catch (e: any) {
      return { ok: false, message: e?.message || String(e) }
    }
  }

  private async execEntry(intent: Intent): Promise<ExecResult> {
    const product = intent.product!
    const params: Record<string, any> = {
      product_id: product,
      side: 'BUY',
      type: 'limit',
      base_size: String(intent.params.baseSize),
      limit_price: String(intent.params.limitPrice),
      post_only: true,
      attached_take_profit_price: String(intent.params.takeProfitPrice),
      attached_stop_loss_price: String(intent.params.stopTriggerPrice),
      client_order_id: randomUUID()
    }
    const res = await this.adapter.create(params)
    if (!res?.order_id) throw new Error(`create returned no order_id: ${JSON.stringify(res).slice(0, 200)}`)
    const o = await this.lookupOrder(res.order_id)
    if (!o) return { ok: true, message: `Entry order submitted (${res.order_id}) — confirmation pending`, orderId: res.order_id }
    this.db.saveOrder(o)
    return { ok: true, message: `Entry order ${o.status} (${res.order_id})`, orderId: res.order_id }
  }

  private async execProtect(intent: Intent): Promise<ExecResult> {
    const product = intent.product!
    const tp = Number(intent.params.takeProfitPrice)
    const stop = Number(intent.params.stopPrice)
    const baseSize = Number(intent.params.baseSize)
    if (!(baseSize > 0) || !(stop > 0) || !(tp > stop)) return { ok: false, message: 'invalid protective bracket params' }
    const params: Record<string, any> = {
      product_id: product,
      side: 'SELL',
      type: 'bracket',
      base_size: String(baseSize),
      limit_price: String(tp),
      stop_price: String(stop),
      client_order_id: randomUUID()
    }
    const res = await this.adapter.create(params)
    if (!res?.order_id) throw new Error(`protective bracket returned no order_id: ${JSON.stringify(res).slice(0, 200)}`)
    const o = await this.lookupOrder(res.order_id)
    if (!o) return { ok: true, message: `Protective bracket submitted (${res.order_id}) — confirmation pending`, orderId: res.order_id }
    this.db.saveOrder(o)
    if (o.status.toUpperCase() !== 'OPEN') return { ok: false, message: `protective bracket ${res.order_id} is ${o.status} (expected OPEN)`, orderId: res.order_id }
    return { ok: true, message: `Protective bracket TP ${tp} / SL ${stop} OPEN (${res.order_id})`, orderId: res.order_id }
  }

  private async execRatchet(intent: Intent): Promise<ExecResult> {
    const product = intent.product!
    const open = (await this.adapter.openOrders()).map(normalizeOrder)
    const sellOrders = open.filter((o) => o.productId === product && o.side === 'SELL')
    // Prefer the active attached bracket (TP+SL in one order); otherwise a standalone stop_limit.
    const cur = sellOrders.find((o) => o.type === 'TAKE_PROFIT_STOP_LOSS') || sellOrders.find((o) => o.type === 'STOP_LIMIT' || o.stopPrice != null) || null
    if (!cur) return { ok: false, message: 'no open stop order found to replace' }
    const isBracket = cur.type === 'TAKE_PROFIT_STOP_LOSS'
    const after = await this.cancelVerified(cur.orderId)
    if (isFilled(after.status)) return { ok: false, message: 'stop filled during move — position exited' }
    if (!isCanceled(after.status)) {
      return { ok: false, message: `cancel of ${cur.orderId} not confirmed (status ${after.status}); no replacement created` }
    }
    let params: Record<string, any>
    if (isBracket) {
      // Cancelling the bracket also removes the take-profit, so recreate a bracket with the same TP
      // and the higher stop trigger.
      if (cur.limitPrice == null) return { ok: false, message: 'bracket order has no take-profit price to preserve' }
      params = {
        product_id: product,
        side: 'SELL',
        type: 'bracket',
        base_size: String(intent.params.baseSize),
        limit_price: String(cur.limitPrice),
        stop_price: String(intent.params.stopPrice),
        client_order_id: randomUUID()
      }
    } else {
      params = {
        product_id: product,
        side: 'SELL',
        type: 'stop_limit',
        base_size: String(intent.params.baseSize),
        limit_price: String(intent.params.limitPrice),
        stop_price: String(intent.params.stopPrice),
        stop_direction: 'down',
        client_order_id: randomUUID()
      }
    }
    let res: any
    try {
      res = await this.adapter.create(params)
    } catch (e: any) {
      // Never leave the position unprotected after cancelling its old exit orders: try to restore them.
      let restoreMsg = 'previous protection could NOT be restored'
      try {
        const restore: Record<string, any> = isBracket
          ? {
              product_id: product,
              side: 'SELL',
              type: 'bracket',
              base_size: String(cur.baseSize || intent.params.baseSize),
              limit_price: String(cur.limitPrice),
              stop_price: String(cur.stopPrice),
              client_order_id: randomUUID()
            }
          : {
              product_id: product,
              side: 'SELL',
              type: 'stop_limit',
              base_size: String(cur.baseSize || intent.params.baseSize),
              limit_price: String(cur.limitPrice),
              stop_price: String(cur.stopPrice),
              stop_direction: 'down',
              client_order_id: randomUUID()
            }
        if (cur.baseSize > 0 && cur.limitPrice != null && cur.stopPrice != null) {
          const restored = await this.adapter.create(restore)
          if (restored?.order_id) {
            this.db.saveOrder(normalizeOrder(await this.adapter.order(restored.order_id)))
            restoreMsg = `previous protection restored (${restored.order_id})`
          }
        }
      } catch {
        /* keep restoreMsg */
      }
      throw new Error(`${e?.message || String(e)} — ${restoreMsg}`)
    }
    if (!res?.order_id) throw new Error(`replacement create returned no order_id: ${JSON.stringify(res).slice(0, 200)}`)
    const o = await this.lookupOrder(res.order_id)
    if (!o) return { ok: true, message: `Stop raised to ${intent.params.stopPrice} (order ${res.order_id}; confirmation pending)`, orderId: res.order_id }
    this.db.saveOrder(o)
    if (o.status.toUpperCase() !== 'OPEN') return { ok: false, message: `replacement ${res.order_id} is ${o.status} (expected OPEN)`, orderId: res.order_id }
    const note = isBracket
      ? `Stop raised to ${intent.params.stopPrice} (take-profit kept at ${cur.limitPrice}), order ${res.order_id}`
      : `Stop raised to ${intent.params.stopPrice} (limit ${intent.params.limitPrice}), order ${res.order_id}`
    return { ok: true, message: note, orderId: res.order_id }
  }

  private async execTpSet(intent: Intent): Promise<ExecResult> {
    const product = intent.product!
    const newTp = Number(intent.params.takeProfitPrice ?? intent.params.price)
    if (!(newTp > 0)) return { ok: false, message: 'invalid take-profit price' }
    const open = (await this.adapter.openOrders()).map(normalizeOrder)
    const sells = open.filter((o) => o.productId === product && o.side === 'SELL')
    const bracket = sells.find((o) => o.type === 'TAKE_PROFIT_STOP_LOSS') || null
    if (bracket) {
      if (bracket.stopPrice == null) return { ok: false, message: 'bracket order has no stop price to preserve' }
      if (bracket.limitPrice != null && newTp <= bracket.limitPrice + 1e-12) {
        return { ok: false, message: `take-profit already at ${bracket.limitPrice}` }
      }
      const after = await this.cancelVerified(bracket.orderId)
      if (isFilled(after.status)) return { ok: false, message: 'position exited while moving take-profit' }
      if (!isCanceled(after.status)) {
        return { ok: false, message: `cancel of ${bracket.orderId} not confirmed (status ${after.status}); no replacement created` }
      }
      const params: Record<string, any> = {
        product_id: product,
        side: 'SELL',
        type: 'bracket',
        base_size: String(bracket.baseSize),
        limit_price: String(newTp),
        stop_price: String(bracket.stopPrice),
        client_order_id: randomUUID()
      }
      const res = await this.adapter.create(params)
      if (!res?.order_id) throw new Error(`replacement create returned no order_id: ${JSON.stringify(res).slice(0, 200)}`)
      const o = await this.lookupOrder(res.order_id)
      if (!o) return { ok: true, message: `Take-profit raised to ${newTp} (order ${res.order_id}; confirmation pending)`, orderId: res.order_id }
      this.db.saveOrder(o)
      if (o.status.toUpperCase() !== 'OPEN') return { ok: false, message: `replacement ${res.order_id} is ${o.status} (expected OPEN)`, orderId: res.order_id }
      return { ok: true, message: `Take-profit raised to ${newTp} (stop kept at ${bracket.stopPrice}), order ${res.order_id}`, orderId: res.order_id }
    }
    // Legacy separate TP limit order (no attached bracket): move just the limit, keep the stop.
    const tpOrder = sells.find((o) => o.type === 'LIMIT') || null
    if (!tpOrder) return { ok: false, message: 'no open take-profit order found to raise' }
    if (tpOrder.limitPrice != null && newTp <= tpOrder.limitPrice + 1e-12) {
      return { ok: false, message: `take-profit already at ${tpOrder.limitPrice}` }
    }
    const after = await this.cancelVerified(tpOrder.orderId)
    if (isFilled(after.status)) return { ok: false, message: 'position exited while moving take-profit' }
    if (!isCanceled(after.status)) {
      return { ok: false, message: `cancel of ${tpOrder.orderId} not confirmed (status ${after.status}); no replacement created` }
    }
    const params: Record<string, any> = {
      product_id: product,
      side: 'SELL',
      type: 'limit',
      base_size: String(tpOrder.baseSize),
      limit_price: String(newTp),
      client_order_id: randomUUID()
    }
    const res = await this.adapter.create(params)
    if (!res?.order_id) throw new Error(`replacement create returned no order_id: ${JSON.stringify(res).slice(0, 200)}`)
    const o = await this.lookupOrder(res.order_id)
    if (!o) return { ok: true, message: `Take-profit raised to ${newTp} (order ${res.order_id}; confirmation pending)`, orderId: res.order_id }
    this.db.saveOrder(o)
    if (o.status.toUpperCase() !== 'OPEN') return { ok: false, message: `replacement ${res.order_id} is ${o.status} (expected OPEN)`, orderId: res.order_id }
    return { ok: true, message: `Take-profit raised to ${newTp}, order ${res.order_id}`, orderId: res.order_id }
  }

  private async execExit(intent: Intent): Promise<ExecResult> {
    const product = intent.product!
    const open = (await this.adapter.openOrders()).map(normalizeOrder)
    const sells = open.filter((o) => o.productId === product && o.side === 'SELL')
    for (const s of sells) {
      const after = await this.cancelVerified(s.orderId)
      if (isFilled(after.status)) return { ok: false, message: 'position closed while cancelling protective orders' }
      if (!isCanceled(after.status)) {
        return { ok: false, message: `could not cancel ${s.orderId} (status ${after.status}); aborting exit` }
      }
    }
    const params: Record<string, any> = {
      product_id: product,
      side: 'SELL',
      type: 'market',
      base_size: String(intent.params.baseSize),
      client_order_id: randomUUID()
    }
    const res = await this.adapter.create(params)
    if (!res?.order_id) throw new Error(`sell returned no order_id: ${JSON.stringify(res).slice(0, 200)}`)
    const o = await this.lookupOrder(res.order_id)
    if (!o) return { ok: true, message: `Exit order submitted (${res.order_id}) — confirmation pending`, orderId: res.order_id }
    this.db.saveOrder(o)
    return { ok: true, message: `Exit order ${o.status} (${res.order_id})`, orderId: res.order_id }
  }
}
