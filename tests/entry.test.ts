import { describe, expect, it } from 'vitest'
import { computeEntryLimit, entryOrderTtlMs } from '../src/shared/entry'

describe('entry limit pricing', () => {
  it('uses the fallback/bid in bid mode', () => {
    expect(computeEntryLimit({ mode: 'bid', bid: 100, ask: 100.1, priceInc: '0.01', fallback: 100 })).toBe(100)
    expect(computeEntryLimit({ mode: undefined, bid: 100, ask: 100.1, priceInc: '0.01', fallback: 100 })).toBe(100)
  })

  it('prices near ask one tick below ask in nearAsk mode without crossing', () => {
    // spread 10 ticks: ask 100.10 -> one tick below 100.09
    expect(computeEntryLimit({ mode: 'nearAsk', bid: 100, ask: 100.1, priceInc: '0.01', fallback: 100 })).toBe(100.09)
    // tight spread 1 tick: ask 100.01 -> ask - tick = 100.00 = bid
    expect(computeEntryLimit({ mode: 'nearAsk', bid: 100, ask: 100.01, priceInc: '0.01', fallback: 100 })).toBe(100)
    // fractional increments
    expect(computeEntryLimit({ mode: 'nearAsk', bid: 2.49, ask: 2.5, priceInc: '0.005', fallback: 2.49 })).toBe(2.495)
    // fallback when ask missing/invalid
    expect(computeEntryLimit({ mode: 'nearAsk', bid: 100, ask: null, priceInc: '0.01', fallback: 99.99 })).toBe(99.99)
    expect(computeEntryLimit({ mode: 'nearAsk', bid: 100, ask: 0, priceInc: '0.01', fallback: 99.99 })).toBe(99.99)
    // 2-tick spread: near ask sits one tick above the bid (still not crossing)
    expect(computeEntryLimit({ mode: 'nearAsk', bid: 100, ask: 100.02, priceInc: '0.01', fallback: 100 })).toBe(100.01)
  })

  it('computes order TTL in minutes independent of cycle length', () => {
    expect(entryOrderTtlMs(2)).toBe(2 * 60_000)
    expect(entryOrderTtlMs(1)).toBe(60_000)
    expect(entryOrderTtlMs(0)).toBe(0)
    expect(entryOrderTtlMs(-1)).toBe(0)
    expect(entryOrderTtlMs(0.1)).toBe(15_000)
  })
})
