import { affordableQty, targetPriceForNet } from '../../shared/fees'
import { STABLECOINS } from '../../shared/defaults'
import { ceilToIncrement, floorToIncrement } from '../../shared/money'
import { entryRiskPerUnit, isDustPosition, summarizeSleeveRisk } from '../../shared/positions'
import { isCandidateRiskOff, isTrendRisingOverCycles, type MarkSample } from '../../shared/trend'
import { computeEntryLimit } from '../../shared/entry'
import type { Candidate, DayState, FeeRates, Intent, OrderView, PositionView, ProductInfo, Settings } from '../../shared/types'

export interface StrategyInput {
  settings: Settings
  fees: FeeRates
  day: DayState
  positions: PositionView[]
  openOrders: OrderView[]
  candidates: Candidate[]
  usdcAvailable: number
  equity: number
  products: Map<string, ProductInfo>
  pendingKeys: Set<string>
  /** epoch ms; new entries/adds are skipped while now < cooldownUntil */
  cooldownUntil?: number
  /** average absolute 30s mark move in % per product (from the monitor tick sampler) */
  swingPctByProduct?: Record<string, number>
  /** recent mark samples per product (from the monitor tick sampler) for winner-extension trend checks */
  markSamplesByProduct?: Record<string, MarkSample[]>
  /** fast monitor pass: only restore protection / ratchet stops / trail TPs, never open entries */
  positionsOnly?: boolean
  now: number
}

export interface StrategyOutput {
  intents: Intent[]
  trailing: Record<string, { hwm: number; trailPct: number; lastMoveAt?: number }>
  overdrive: boolean
  breaker: boolean
  floorBreach: boolean
}

export class StrategyEngine {
  build(input: StrategyInput): StrategyOutput {
    const { settings, fees, day, positions, openOrders, products } = input
    const caps = settings.policy.caps
    const intents: Intent[] = []
    const trailing: StrategyOutput['trailing'] = {}
    const candidateByProduct = new Map(input.candidates.map((c) => [c.product, c]))
    const overdrive = day.overdrive
    const breaker = day.pnlPct <= -Math.abs(caps.dailyLossPct) && !day.breakerTriggered
    // Floor is independent of the once-per-day daily-loss breaker: it triggers whenever an armed
    // floor dips below target + liquidation-fee buffer, and re-arms after recovering above it.
    const floorBreach =
      day.equityFloor !== null && day.floorArmed && !day.floorTriggered && day.equity < day.equityFloor

    if (settings.killSwitch) {
      return { intents, trailing, overdrive, breaker: false, floorBreach: false }
    }
    // Fast monitor pass never handles protective exits; the monitor calls runCycle() on a breach.
    if (input.positionsOnly && (breaker || floorBreach)) {
      return { intents, trailing, overdrive, breaker, floorBreach }
    }

    // 1. Protective exits: daily loss breaker or overdrive equity floor breach
    if (breaker || floorBreach) {
      for (const p of positions) {
        const prod = products.get(p.product)
        // Unknown/untradable products and dust cannot be sold — skip them instead of emitting an
        // exit that risk validation would reject and leave the protective state half-applied.
        if (!(p.qty > 0) || !prod || isDustPosition(p, prod)) continue
        const baseInc = Number(prod.base_increment) || 0
        const baseSize = baseInc > 0 ? floorToIncrement(p.qty, String(baseInc)) : p.qty
        const baseMin = Number(prod.base_min_size || baseInc)
        const quoteMin = Number(prod.quote_min_size || 0)
        if (!(baseSize > 0)) continue
        if (baseMin > 0 && baseSize < baseMin - 1e-12) continue
        if (quoteMin > 0 && p.mark != null && baseSize * p.mark < quoteMin - 1e-12) continue
        intents.push({
          kind: 'exit.toUsdc',
          product: p.product,
          params: { baseSize },
          reason: breaker
            ? `Daily loss breaker: day P&L ${day.pnlPct.toFixed(2)}% <= -${Math.abs(caps.dailyLossPct)}%`
            : `Overdrive floor breached: equity ${day.equity.toFixed(2)} < floor ${(day.equityFloor ?? 0).toFixed(2)} (incl. liquidation fee)`,
          summary: `Exit ${p.product} to USDC`,
          meta: { breaker, floorBreach }
        })
      }
      return { intents, trailing, overdrive, breaker, floorBreach }
    }

    // 2. Position management — restore missing protection, then ratchet trailing stops up
    for (const p of positions) {
      if (!(p.qty > 0) || p.mark === null || p.mark === undefined) continue
      const prod = products.get(p.product)
      if (!prod) continue
      if (isDustPosition(p, prod)) continue
      const priceInc = prod.price_increment || '0.000001'
      const baseInc = prod.base_increment || '1'
      if (p.stopPrice === null || p.stopPrice === undefined) {
        // Self-heal: a position with no protective SELL orders (e.g. a failed bracket replacement)
        // must get a fresh TP/SL bracket instead of sitting unprotected.
        const hasSell = openOrders.some((o) => o.productId === p.product && o.side === 'SELL' && o.status === 'OPEN')
        if (hasSell) continue
        const c = candidateByProduct.get(p.product)
        let stop = c?.proposal.stop ? floorToIncrement(c.proposal.stop, priceInc) : 0
        let tp = c?.proposal.takeProfit ? ceilToIncrement(c.proposal.takeProfit, priceInc) : 0
        if (!(stop > 0) || !(stop < p.mark)) stop = floorToIncrement(p.mark * (1 - caps.trailPct), priceInc)
        if (!(tp > p.mark)) tp = ceilToIncrement(p.mark * (1 + Math.max(0.03, caps.tpTrailPct)), priceInc)
        const baseSize = Number((Math.floor(p.qty / Number(baseInc) + 1e-9) * Number(baseInc)).toFixed(10))
        if (!(baseSize > 0) || !(stop > 0) || !(tp > stop)) continue
        intents.push({
          kind: 'protect.position',
          product: p.product,
          params: { baseSize, stopPrice: stop, takeProfitPrice: tp },
          reason: 'Position has no protective TP/SL order — restoring bracket',
          summary: `Restore TP/SL for ${p.product}: TP ${tp}, stop ${stop}`,
          meta: { previousStop: p.stopPrice ?? null, previousTp: p.tpPrice ?? null }
        })
        continue
      }
      const prev = p.trailing
      const c = candidateByProduct.get(p.product)
      const atrPct = c?.metrics.atrPct1h
      const trailFactor = overdrive ? settings.policy.overdrive.trailFactor : 1
      const atrTrail =
        atrPct != null && Number.isFinite(atrPct) && atrPct > 0
          ? Math.min(caps.trailMaxPct, Math.max(caps.trailMinPct, (atrPct / 100) * caps.trailAtrMult))
          : null
      const swingPct = input.swingPctByProduct?.[p.product]
      let swingTrail: number | null = null
      if (swingPct != null && Number.isFinite(swingPct) && swingPct > 0) {
        // Keep the stop outside the spread noise, then scale the observed 30s swing (pct → fraction).
        const spreadFloor = c?.spreadBps ? (c.spreadBps / 10000) * 2 : 0
        const swingMin = Math.max(caps.swingTrailMinPct, spreadFloor)
        swingTrail = Math.min(caps.swingTrailMaxPct, Math.max(swingMin, (swingPct / 100) * caps.swingTrailMult))
      }
      // Tighten the ATR trail with the short-term swing trail when the monitor sampler has data.
      const baseTrail = swingTrail != null ? Math.min(atrTrail ?? caps.trailPct, swingTrail) : (atrTrail ?? caps.trailPct)
      const trailPct = Math.max(0.003, baseTrail * trailFactor)
      const hwm = Math.max(prev?.hwm ?? 0, p.mark)
      trailing[p.product] = { hwm, trailPct, lastMoveAt: prev?.lastMoveAt }

      // Trailing take-profit: ratchet the TP up to stay tpTrailPct above the mark. It never moves
      // down, so a sudden upward burst still fills the resting limit and locks the spike.
      if (caps.tpTrailPct > 0 && p.tpPrice != null && p.tpPrice > 0) {
        const desiredTp = ceilToIncrement(p.mark * (1 + caps.tpTrailPct), priceInc)
        if (desiredTp > p.tpPrice && desiredTp > p.mark) {
          const baseSize = Number((Math.floor(p.qty / Number(baseInc) + 1e-9) * Number(baseInc)).toFixed(10))
          intents.push({
            kind: 'tp.set',
            product: p.product,
            params: { takeProfitPrice: desiredTp, baseSize, stopPrice: p.stopPrice },
            reason: `Trail take-profit ${(caps.tpTrailPct * 100).toFixed(2)}% above mark`,
            summary: `Raise ${p.product} take-profit ${p.tpPrice} -> ${desiredTp}`,
            meta: { previousTp: p.tpPrice }
          })
        }
      }

      let desiredStop = floorToIncrement(hwm * (1 - trailPct), priceInc)
      // Fee-aware break-even guard: once the trail would move above entry, make sure the stop
      // locks at least the fee-inclusive break-even exit price instead of a net loss.
      if (p.avgEntry != null && p.avgEntry > 0 && desiredStop >= p.avgEntry) {
        const breakEven = targetPriceForNet(p.avgEntry, 0, fees.maker, fees.taker, priceInc)
        desiredStop = Math.max(desiredStop, breakEven)
      }
      // With a tight swing trail, a fixed 0.5% minimum step would leave the stop lagging badly;
      // cap the step at 25% of the trail width (never below the configured percent).
      const minStepPct = Math.min(caps.trailMinStepPct, Math.max(0.0015, trailPct * 0.25))
      const minStep = Math.max(Number(priceInc), ceilToIncrement(p.mark * minStepPct, priceInc))
      const throttled = input.now - (prev?.lastMoveAt ?? 0) >= caps.trailThrottleSec * 1000
      if (!throttled) continue
      if (!(desiredStop > 0 && desiredStop >= p.stopPrice + minStep && desiredStop < p.mark)) continue

      const limit = floorToIncrement(desiredStop * (1 - caps.limitGapPct), priceInc)
      // Always size the replacement stop for the FULL position: adding to a winner can leave
      // multiple attached brackets, and consolidation must protect every unit.
      const baseSize = Number((Math.floor(p.qty / Number(baseInc) + 1e-9) * Number(baseInc)).toFixed(10))
      if (!(baseSize > 0) || !(limit > 0)) continue
      const trailBits: string[] = []
      if (atrTrail != null) trailBits.push(`${caps.trailAtrMult}× ATR1h ${atrPct!.toFixed(2)}%`)
      if (swingTrail != null && swingPct != null) trailBits.push(`swing ${swingPct.toFixed(2)}%/30s ×${caps.swingTrailMult}`)
      if (overdrive) trailBits.push(`overdrive ×${trailFactor}`)
      const trailDetail = trailBits.length ? ` (${trailBits.join(', ')})` : ''
      intents.push({
        kind: 'stop.ratchet',
        product: p.product,
        params: { baseSize, stopPrice: desiredStop, limitPrice: limit },
        reason: `Trail ${(trailPct * 100).toFixed(1)}%${trailDetail} below ${hwm.toPrecision(6)} high`,
        summary: `Raise ${p.product} stop ${p.stopPrice} -> ${desiredStop} (limit ${limit})`,
        meta: { trailing: trailing[p.product], previousStop: p.stopPrice }
      })
    }

    if (input.positionsOnly) return { intents, trailing, overdrive, breaker, floorBreach }

    // 3. New entries — at most one per cycle, best candidate first.
    // Only tradable, non-stable positions count toward the position cap (untradable holdings
    // like ICNT or stablecoins like EURC still count in equity but must not block new trades).
    const managedCount = positions.filter(
      (p) =>
        p.qty > 0 &&
        products.has(p.product) &&
        !STABLECOINS.has(p.product.split('-')[0]) &&
        !isDustPosition(p, products.get(p.product))
    ).length
    const coolingDown = (!!input.cooldownUntil && input.now < input.cooldownUntil) || day.floorTriggered
    const hvShare = Math.max(0, Number(caps.highVolSharePct) || 0)
    const maxPositionValueUsdc = (input.equity * caps.maxPositionPct) / 100
    // A new position gets one normal-equity slot: risky-equity bucket is carved out first, then
    // remaining equity is split across the configured max open positions.
    const maxSlots = Math.max(1, Math.floor(Number(caps.maxPositions) || 1))
    const riskyEquity = (input.equity * hvShare) / 100
    const newPositionCapUsdc = Math.max(0, input.equity - riskyEquity) / maxSlots
    const hvExposure = positions
      .filter((p) => p.qty > 0 && p.sleeve === 'highVol' && !isDustPosition(p, products.get(p.product)))
      .reduce((s, p) => s + (p.mark != null ? p.qty * p.mark : 0), 0)
    const hvRemaining = Math.max(0, riskyEquity - hvExposure)
    const sleeveRisk = summarizeSleeveRisk(positions, products, {
      exitFeeRate: fees.taker,
      limitGapPct: caps.limitGapPct
    })
    // Risk-parity weight: the high-risk bucket may only carry as much stop-loss risk as the
    // normal R:R positions currently carry together (scales with open normal positions).
    const hvRiskRemaining = sleeveRisk.highVolRiskRemainingUsdc
    const sizeFactor = overdrive ? settings.policy.overdrive.sizeFactor : 1
    const capBudget = (raw: number) => {
      let b = raw
      if (caps.maxOrderUsdc > 0) b = Math.min(b, caps.maxOrderUsdc)
      return b * sizeFactor
    }
    const openBuyProducts = new Set(openOrders.filter((o) => o.side === 'BUY' && o.status === 'OPEN').map((o) => o.productId))
    let emittedEntry = false
    if (input.candidates.length && managedCount < caps.maxPositions && !coolingDown) {
      // Dust does not block re-entry in the same product: a fresh entry merges with it.
      const held = new Set(
        positions.filter((p) => p.qty > 0 && !isDustPosition(p, products.get(p.product))).map((p) => p.product)
      )
      const stdBudget = capBudget(Math.min(input.usdcAvailable, maxPositionValueUsdc, newPositionCapUsdc))
      const hvBudget =
        hvShare > 0 && hvRiskRemaining > 0
          ? capBudget(Math.min(input.usdcAvailable, maxPositionValueUsdc, newPositionCapUsdc, hvRemaining))
          : 0
      for (const c of input.candidates) {
        if (c.score < caps.minScore) break
        if (held.has(c.product) || openBuyProducts.has(c.product)) continue
        if (isCandidateRiskOff(c)) continue
        if (input.pendingKeys.has(`entry.new:${c.product}`)) continue
        if (c.flags.includes('wide-stop') || c.flags.includes('parabolic')) continue
        const atr4 = Number(c.metrics.atrPct4h) || 0
        const standard =
          !c.flags.includes('low-rr') && c.proposal.riskReward >= caps.minRiskReward && stdBudget >= 1
        const highVol =
          !standard &&
          hvBudget >= 1 &&
          c.score >= (Number(caps.highVolScoreMin) || 0) &&
          atr4 >= (Number(caps.highVolAtrPct) || 0) &&
          c.proposal.riskReward >= (Number(caps.highVolMinRR) || 0)
        if (!standard && !highVol) continue
        const route: 'standard' | 'highVol' = standard ? 'standard' : 'highVol'
        const budget = route === 'highVol' ? hvBudget : stdBudget
        const prod = products.get(c.product)
        if (!prod) continue
        const priceInc = prod.price_increment || '0.000001'
        const baseInc = prod.base_increment || '1'
        const entry = computeEntryLimit({
          mode: caps.entryPriceMode,
          bid: c.bid ?? c.proposal.entry,
          ask: c.ask,
          priceInc,
          fallback: floorToIncrement(c.proposal.entry, priceInc)
        })
        const takeProfit = c.proposal.takeProfit
        if (!(entry > 0) || !(entry < takeProfit)) continue
        const stop = c.proposal.stop
        let size = affordableQty(budget, entry, fees.maker, baseInc)
        if (route === 'highVol') {
          // Worst-case loss is at the stop-limit price, not the trigger, and includes both fees.
          const stopLimit =
            c.proposal.stopLimit > 0 ? c.proposal.stopLimit : floorToIncrement(stop * (1 - caps.limitGapPct), priceInc)
          const riskPerUnit = entryRiskPerUnit(entry, stopLimit, fees)
          if (!(riskPerUnit > 0)) continue
          const riskMaxSize = floorToIncrement(hvRiskRemaining / riskPerUnit, baseInc)
          size = Math.min(size, riskMaxSize)
        }
        const baseMin = Number(prod.base_min_size || baseInc)
        const quoteMin = Number(prod.quote_min_size || 1)
        if (size < baseMin) continue
        if (size * entry < quoteMin) continue
        const notional = size * entry
        intents.push({
          kind: 'entry.new',
          product: c.product,
          params: {
            baseSize: size,
            limitPrice: entry,
            postOnly: true,
            takeProfitPrice: takeProfit,
            stopTriggerPrice: stop,
            stopLimitPrice: c.proposal.stopLimit,
            orderUsdc: notional,
            sizeUsdc: notional
          },
          reason: `${route === 'highVol' ? '[High-vol sleeve] ' : ''}Score ${c.score}: ${c.reasons.slice(0, 4).join('; ')}`,
          summary: `Buy ${size} ${c.product.split('-')[0]} @ ${entry} (TP ${takeProfit}, SL ${stop})`,
          meta: { candidate: c, score: c.score, ...(route === 'highVol' ? { sleeve: 'highVol' } : {}) }
        })
        emittedEntry = true
        break
      }
    }

    // 3b. Extend a winning position: if the position is in profit and its mark rose over the last
    // cycles, add one slot-sized chunk while keeping the resulting position ≤ maxPositionPct of
    // equity. At most one add per cycle, and only when no new entry was issued this cycle.
    if (!emittedEntry && !coolingDown) {
      const addCandidates = positions
        .filter((p) => {
          if (!(p.qty > 0) || p.mark == null || !(p.mark > 0)) return false
          if (p.avgEntry == null || !(p.avgEntry > 0) || !(p.mark > p.avgEntry)) return false
          if (p.stopPrice == null || p.stopPrice <= 0 || p.tpPrice == null || p.tpPrice <= 0) return false
          if (STABLECOINS.has(p.product.split('-')[0])) return false
          if (!products.has(p.product) || isDustPosition(p, products.get(p.product))) return false
          if (openBuyProducts.has(p.product)) return false
          if (isCandidateRiskOff(candidateByProduct.get(p.product))) return false
          if (input.pendingKeys.has(`position.add:${p.product}`)) return false
          if (intents.some((i) => i.product === p.product)) return false
          if (!isTrendRisingOverCycles(input.markSamplesByProduct?.[p.product], input.now, settings.cycleMinutes)) return false
          return true
        })
        .sort((a, b) => (b.unrealizedPct ?? -Infinity) - (a.unrealizedPct ?? -Infinity) || a.product.localeCompare(b.product))
      for (const p of addCandidates.slice(0, 1)) {
        const prod = products.get(p.product)
        if (!prod) continue
        const priceInc = prod.price_increment || '0.000001'
        const baseInc = prod.base_increment || '1'
        const addCandidate = candidateByProduct.get(p.product)
        const markBid = floorToIncrement(p.mark!, priceInc)
        const nearAsk = computeEntryLimit({
          mode: caps.entryPriceMode,
          bid: p.mark!,
          ask: addCandidate?.ask,
          priceInc,
          fallback: markBid
        })
        const stop = p.stopPrice!
        const tp = p.tpPrice!
        const entry = nearAsk > stop && nearAsk < tp ? nearAsk : markBid
        if (!(entry > stop && entry < tp)) continue
        const currentValue = Number.isFinite(p.marketValue) && p.marketValue > 0 ? p.marketValue : p.qty * p.mark!
        const room = maxPositionValueUsdc - currentValue
        if (!(room > 0)) continue
        const isHighVol = p.sleeve === 'highVol'
        if (isHighVol && !(hvShare > 0 && hvRiskRemaining > 0)) continue
        let rawBudget = Math.min(input.usdcAvailable, room, newPositionCapUsdc)
        if (isHighVol) rawBudget = Math.min(rawBudget, hvRemaining)
        const budget = Math.min(room, capBudget(rawBudget))
        if (budget < 1) continue
        let size = affordableQty(budget, entry, fees.maker, baseInc)
        const roomSize = floorToIncrement(room / p.mark!, baseInc)
        size = Math.min(size, roomSize)
        const stopLimit =
          p.stopLimit != null && p.stopLimit > 0
            ? p.stopLimit
            : floorToIncrement(stop * (1 - caps.limitGapPct), priceInc)
        if (isHighVol) {
          const riskPerUnit = entryRiskPerUnit(entry, stopLimit, fees)
          if (!(riskPerUnit > 0)) continue
          const riskMaxSize = floorToIncrement(hvRiskRemaining / riskPerUnit, baseInc)
          size = Math.min(size, riskMaxSize)
        }
        const baseMin = Number(prod.base_min_size || baseInc)
        const quoteMin = Number(prod.quote_min_size || 1)
        if (size < baseMin) continue
        const notional = size * entry
        if (notional < quoteMin) continue
        intents.push({
          kind: 'position.add',
          product: p.product,
          params: {
            baseSize: size,
            limitPrice: entry,
            postOnly: true,
            takeProfitPrice: tp,
            stopTriggerPrice: stop,
            stopLimitPrice: stopLimit,
            orderUsdc: notional,
            sizeUsdc: notional
          },
          reason: `Add to winner: mark ${p.mark} > avg ${p.avgEntry} (${(p.unrealizedPct ?? 0).toFixed(1)}%) and trend rising over last cycles — extending toward ${caps.maxPositionPct}% of equity`,
          summary: `Add ${size} ${p.base} @ ${entry} (TP ${tp}, SL ${stop})`,
          meta: { addToWinner: true, ...(isHighVol ? { sleeve: 'highVol' } : {}) }
        })
        break
      }
    }

    return { intents, trailing, overdrive, breaker, floorBreach }
  }
}
