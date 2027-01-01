import { evaluatePolicy } from '../../shared/policy'
import { STABLECOINS } from '../../shared/defaults'
import { ceilToIncrement, floorToIncrement } from '../../shared/money'
import { entryRiskPerUnit, isDustPosition, summarizeSleeveRisk } from '../../shared/positions'
import type { FeeRates, Intent, OrderView, PositionView, ProductInfo, Settings } from '../../shared/types'

export interface RiskContext {
  settings: Settings
  fees: FeeRates
  usdcAvailable: number
  equity: number
  positions: PositionView[]
  openOrders: OrderView[]
  products: Map<string, ProductInfo>
  /** epoch ms; blocks new entry/add intents while active */
  cooldownUntil?: number
  /** products whose own price is below their 1h EMA50: blocks new entries/adds for those products */
  riskOffProducts?: ReadonlySet<string>
  /** overdrive floor already triggered today: entries/adds paused until next UTC day */
  floorTriggered?: boolean
  /** epoch ms reference time for cooldown checks (defaults to Date.now(); replay passes the sim clock) */
  now?: number
}

export interface RiskResult {
  decision: 'auto' | 'approval' | 'forbidden'
  reasons: string[]
  orderUsdc?: number
  previewParams?: Record<string, any> | null
}

function aligned(value: number, inc: number): boolean {
  if (!(inc > 0)) return true
  const steps = value / inc
  return Math.abs(steps - Math.round(steps)) < 1e-6
}

export class RiskService {
  validate(intent: Intent, ctx: RiskContext): RiskResult {
    const { settings, fees } = ctx
    const caps = settings.policy.caps
    const product = intent.product
    const policy = (extra: Parameters<typeof evaluatePolicy>[2] = {}) => evaluatePolicy(settings, intent, extra)
    const forbid = (reason: string): RiskResult => ({ decision: 'forbidden', reasons: [reason] })

    switch (intent.kind) {
      case 'entry.new':
      case 'position.add': {
        if (!product) return forbid('missing product')
        const now = ctx.now ?? Date.now()
        if (ctx.cooldownUntil && now < ctx.cooldownUntil) {
          return forbid(`cooldown active until ${new Date(ctx.cooldownUntil).toISOString().slice(11, 16)} UTC`)
        }
        if (ctx.floorTriggered) return forbid('overdrive floor triggered — trading paused for the rest of the day')
        if (product && ctx.riskOffProducts?.has(product)) return forbid(`market risk-off: ${product} below its 1h EMA50`)
        const prod = ctx.products.get(product)
        if (!prod) return forbid(`unknown product ${product}`)
        const priceInc = Number(prod.price_increment)
        const baseInc = Number(prod.base_increment)
        const baseSize = Number(intent.params.baseSize)
        const limitPrice = Number(intent.params.limitPrice)
        const tp = Number(intent.params.takeProfitPrice)
        const stop = Number(intent.params.stopTriggerPrice)
        if (!(baseSize > 0) || !(limitPrice > 0)) return forbid('invalid size or price')
        if (!(tp > limitPrice)) return forbid('take-profit must be above entry')
        if (!(stop > 0) || !(stop < limitPrice)) return forbid('stop must be below entry')
        if (priceInc && !aligned(limitPrice, priceInc)) return forbid('limit price off increment')
        if (baseInc && !aligned(baseSize, baseInc)) return forbid('base size off increment')
        if (baseSize < Number(prod.base_min_size || baseInc)) return forbid('below minimum size')
        const orderUsdc = baseSize * limitPrice
        if (orderUsdc < Number(prod.quote_min_size || 1)) return forbid('below minimum notional')
        if (orderUsdc > ctx.usdcAvailable + 1e-6) return forbid('insufficient available USDC')
        const holding = ctx.positions.find((p) => p.product === product && p.qty > 0)
        const maxPositionUsdc = caps.maxPositionPct > 0 ? (ctx.equity * caps.maxPositionPct) / 100 : 0
        if (maxPositionUsdc > 0) {
          if (intent.kind === 'entry.new' && orderUsdc > maxPositionUsdc + 1e-6) {
            return forbid(
              `order ${orderUsdc.toFixed(2)} USDC exceeds ${caps.maxPositionPct}% of equity per position (${maxPositionUsdc.toFixed(2)} USDC)`
            )
          }
          if (intent.kind === 'position.add' && holding) {
            const currentValue =
              Number.isFinite(holding.marketValue) && holding.marketValue > 0
                ? holding.marketValue
                : holding.qty * (holding.mark ?? limitPrice)
            if (currentValue + orderUsdc > maxPositionUsdc + 1e-6) {
              return forbid(
                `resulting position ${(currentValue + orderUsdc).toFixed(2)} USDC exceeds ${caps.maxPositionPct}% of equity per position (${maxPositionUsdc.toFixed(2)} USDC)`
              )
            }
          }
        }
        if (
          (intent.kind === 'entry.new' || intent.kind === 'position.add') &&
          intent.meta?.sleeve === 'highVol'
        ) {
          const sleeveRisk = summarizeSleeveRisk(ctx.positions, ctx.products, {
            exitFeeRate: fees.taker,
            limitGapPct: caps.limitGapPct
          })
          const stopLimitRaw = Number(intent.params.stopLimitPrice)
          const stopLimit =
            stopLimitRaw > 0
              ? stopLimitRaw
              : priceInc > 0
                ? floorToIncrement(stop * (1 - caps.limitGapPct), priceInc)
                : stop * (1 - caps.limitGapPct)
          const orderRisk = baseSize * entryRiskPerUnit(limitPrice, stopLimit, fees)
          if (orderRisk > sleeveRisk.highVolRiskRemainingUsdc + 1e-6) {
            return forbid(
              `high-risk stop risk ${orderRisk.toFixed(2)} USDC exceeds remaining regular-position risk budget ${sleeveRisk.highVolRiskRemainingUsdc.toFixed(2)} USDC (${sleeveRisk.regularCount} normal position(s))`
            )
          }
        }
        const realHolding = holding && !isDustPosition(holding, prod)
        if (intent.kind === 'entry.new') {
          // Dust is untradable on its own — allow a fresh entry that merges with it.
          if (realHolding) return forbid('already holding position')
          const managedCount = ctx.positions.filter(
            (p) =>
              p.qty > 0 &&
              ctx.products.has(p.product) &&
              !STABLECOINS.has(p.product.split('-')[0]) &&
              !isDustPosition(p, ctx.products.get(p.product))
          ).length
          if (managedCount >= caps.maxPositions) return forbid('max positions reached')
          if (ctx.openOrders.some((o) => o.productId === product && o.side === 'BUY' && o.status === 'OPEN')) return forbid('open buy order already exists')
        } else if (!holding) {
          return forbid('no existing position to add to')
        }
        const p = policy({ orderUsdc })
        if (p.mode === 'forbidden') return { decision: 'forbidden', reasons: p.reasons }
        return {
          decision: p.mode,
          reasons: p.reasons,
          orderUsdc,
          previewParams: {
            product_id: product,
            side: 'BUY',
            type: 'limit',
            base_size: String(baseSize),
            limit_price: String(limitPrice),
            post_only: true,
            attached_take_profit_price: String(tp),
            attached_stop_loss_price: String(stop)
          }
        }
      }
      case 'protect.position': {
        if (!product) return forbid('missing product')
        const prod = ctx.products.get(product)
        if (!prod) return forbid(`unknown product ${product}`)
        const pos = ctx.positions.find((p) => p.product === product && p.qty > 0)
        if (!pos) return forbid('no position')
        const priceInc = Number(prod.price_increment)
        const baseInc = Number(prod.base_increment)
        const baseSize = Number(intent.params.baseSize)
        const stopPrice = Number(intent.params.stopPrice)
        const takeProfit = Number(intent.params.takeProfitPrice)
        if (!(baseSize > 0) || !(stopPrice > 0) || !(takeProfit > stopPrice)) return forbid('invalid protective bracket params')
        if (priceInc && (!aligned(stopPrice, priceInc) || !aligned(takeProfit, priceInc))) return forbid('price off increment')
        if (baseInc && !aligned(baseSize, baseInc)) return forbid('size off increment')
        if (baseSize > pos.qty + 1e-9) return forbid('protective size exceeds position')
        if (pos.mark == null || !(pos.mark > 0)) return forbid('no mark price')
        if (!(stopPrice < pos.mark)) return forbid('protective stop must be below mark')
        if (!(takeProfit > pos.mark)) return forbid('protective take-profit must be above mark')
        const p = policy({})
        if (p.mode === 'forbidden') return { decision: 'forbidden', reasons: p.reasons }
        return { decision: p.mode, reasons: p.reasons, previewParams: null }
      }
      case 'stop.ratchet': {
        if (!product) return forbid('missing product')
        const prod = ctx.products.get(product)
        if (!prod) return forbid(`unknown product ${product}`)
        const pos = ctx.positions.find((p) => p.product === product && p.qty > 0)
        if (!pos) return forbid('no position')
        if (pos.stopPrice === null || pos.stopPrice === undefined) return forbid('no existing stop to ratchet')
        const priceInc = Number(prod.price_increment)
        const baseInc = Number(prod.base_increment)
        const baseSize = Number(intent.params.baseSize)
        const stopPrice = Number(intent.params.stopPrice)
        const limitPrice = Number(intent.params.limitPrice)
        if (!(stopPrice > 0) || !(limitPrice > 0)) return forbid('invalid stop/limit price')
        if (!(limitPrice < stopPrice)) return forbid('stop limit must be below stop trigger')
        if (priceInc && (!aligned(stopPrice, priceInc) || !aligned(limitPrice, priceInc))) return forbid('price off increment')
        if (baseInc && !aligned(baseSize, baseInc)) return forbid('size off increment')
        if (baseSize > pos.qty + 1e-9) return forbid('stop size exceeds position')
        if (pos.mark === null || pos.mark === undefined) return forbid('no mark price')
        const trailPct = Number(intent.meta?.trailing?.trailPct) || caps.trailPct
        const minStepPct = Math.min(caps.trailMinStepPct, Math.max(0.0015, trailPct * 0.25))
        const minStep = Math.max(priceInc, ceilToIncrement(pos.mark * minStepPct, priceInc))
        const p = policy({ currentStop: pos.stopPrice, newStop: stopPrice, mark: pos.mark, minStep })
        if (p.mode === 'forbidden') return { decision: 'forbidden', reasons: p.reasons }
        return {
          decision: p.mode,
          reasons: p.reasons,
          previewParams: {
            product_id: product,
            side: 'SELL',
            type: 'stop_limit',
            base_size: String(baseSize),
            limit_price: String(limitPrice),
            stop_price: String(stopPrice),
            stop_direction: 'down'
          }
        }
      }
      case 'tp.set': {
        if (!product) return forbid('missing product')
        const prod = ctx.products.get(product)
        if (!prod) return forbid(`unknown product ${product}`)
        const pos = ctx.positions.find((p) => p.product === product && p.qty > 0)
        if (!pos) return forbid('no position')
        const priceInc = Number(prod.price_increment)
        const newTp = Number(intent.params.takeProfitPrice ?? intent.params.price)
        if (!(newTp > 0)) return forbid('invalid take-profit price')
        if (priceInc && !aligned(newTp, priceInc)) return forbid('price off increment')
        if (pos.mark != null && pos.mark > 0 && newTp <= pos.mark) return forbid('take-profit must be above mark')
        const p = policy({ currentTp: pos.tpPrice ?? null, newTp })
        if (p.mode === 'forbidden') return { decision: 'forbidden', reasons: p.reasons }
        return { decision: p.mode, reasons: p.reasons, previewParams: null }
      }
      case 'exit.toUsdc':
      case 'exit.market': {
        if (!product) return forbid('missing product')
        const prod = ctx.products.get(product)
        if (!prod) return forbid(`unknown product ${product}`)
        const pos = ctx.positions.find((p) => p.product === product && p.qty > 0)
        if (!pos) return forbid('no position')
        const baseSize = Number(intent.params.baseSize || pos.qty)
        if (!(baseSize > 0) || baseSize > pos.qty + 1e-9) return forbid('invalid exit size')
        if (prod.base_increment && !aligned(baseSize, Number(prod.base_increment))) return forbid('size off increment')
        const p = policy({})
        if (p.mode === 'forbidden') return { decision: 'forbidden', reasons: p.reasons }
        return {
          decision: p.mode,
          reasons: p.reasons,
          previewParams: { product_id: product, side: 'SELL', type: 'market', base_size: String(baseSize) }
        }
      }
      default: {
        const p = policy({})
        return { decision: p.mode, reasons: p.reasons, previewParams: null }
      }
    }
  }
}
