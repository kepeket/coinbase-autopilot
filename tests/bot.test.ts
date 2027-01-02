import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Adapter } from '../src/main/coinbase/adapter'
import { Db } from '../src/main/db'
import { Bot } from '../src/main/bot'
import type { Candle } from '../src/shared/indicators'
import type { ProductInfo } from '../src/shared/types'

function genCandles(n: number, granSec: number, endOffsetSec = 0): Candle[] {
  const out: Candle[] = []
  const now = Math.floor(Date.now() / 1000) - endOffsetSec
  let prev = 1
  for (let i = 0; i < n; i++) {
    const chg = i % 5 === 4 ? -0.002 : 0.0015
    const close = prev * (1 + chg)
    out.push({
      start: now - (n - i) * granSec,
      open: prev,
      high: Math.max(prev, close) * 1.012,
      low: Math.min(prev, close) * 0.988,
      close,
      volume: 1000
    })
    prev = close
  }
  return out
}

const PRODUCT: ProductInfo = {
  product_id: 'TEST-USDC',
  price: '1.085',
  price_percentage_change_24h: '10.5',
  volume_24h: '5000000',
  price_increment: '0.0001',
  base_increment: '1',
  base_min_size: '1',
  quote_min_size: '1',
  status: 'online',
  product_type: 'SPOT',
  quote_currency_id: 'USDC',
  base_currency_id: 'TEST'
}

class FakeAdapter implements Adapter {
  bid = 1.085
  ask = 1.086
  paper = true
  createCalls = 0
  cancelCalls = 0
  accounts: any[] = [{ currency: 'USDC', available_balance: { value: '1000' }, hold: { value: '0' } }]
  openOrdersList: any[] = []
  fillsList: any[] = []
  fillsRangeList: any[] = []
  async authStatus() {
    return { auth: 'oauth', state: 'active', granted_scope: 'test' }
  }
  async balances() {
    return { accounts: this.accounts }
  }
  async fees() {
    return { maker: 0.0025, taker: 0.005, tier: 'Intro' }
  }
  async products() {
    return [{ ...PRODUCT, price: String(this.bid), volume_24h: String(5_000_000 / this.bid) }]
  }
  async product() {
    return PRODUCT
  }
  async bestBidAsk(_product?: string) {
    return { bid: this.bid, ask: this.ask, mid: (this.bid + this.ask) / 2 }
  }
  async candles(_product: string, granularity: string) {
    const granSec = granularity === '1d' ? 86400 : granularity === '4h' ? 14400 : 3600
    return genCandles(260, granSec)
  }
  async openOrders() {
    return this.openOrdersList
  }
  async orders() {
    return []
  }
  async order() {
    return {}
  }
  async fills() {
    return this.fillsList
  }
  async fillsRange() {
    return this.fillsRangeList
  }
  async preview(): Promise<Record<string, any>> {
    return { order_total: '1' }
  }
  async create(): Promise<{ [k: string]: any; order_id?: string }> {
    this.createCalls++
    throw new Error('live create must not be called in paper/dry-run tests')
  }
  async cancel(): Promise<any> {
    this.cancelCalls++
    throw new Error('cancel must not be called in paper/dry-run tests')
  }
  async openLoginTerminal() {}
  async importKeyFile() {}
}

function makeBot() {
  const dir = mkdtempSync(join(tmpdir(), 'trader-bot-'))
  const db = new Db(join(dir, 'bot.db'))
  const adapter = new FakeAdapter()
  const lastClose = genCandles(260, 3600).slice(-1)[0].close
  adapter.bid = Number(lastClose.toFixed(4))
  adapter.ask = Number((adapter.bid * 1.0009).toFixed(4))
  const bot = new Bot(db, adapter, () => {})
  bot.updateSettings({
    mode: 'paper',
    policy: {
      ...bot.settings.policy,
      caps: { ...bot.settings.policy.caps, minRiskReward: 1.0, tpAtrMult: 2.5, minScore: 60, maxPositions: 2, trailPct: 0.08, trailMinStepPct: 0.001, trailThrottleSec: 0 }
    }
  })
  return { db, adapter, bot, lastClose }
}

describe('position exclusion from bot trading', () => {
  it('persists exclusion for held positions and prunes it when the position disappears', async () => {
    const { adapter, bot } = makeBot()
    bot.updateSettings({ mode: 'dryrun' })
    adapter.accounts = [
      { currency: 'USDC', available_balance: { value: '100' }, hold: { value: '0' } },
      { currency: 'TEST', available_balance: { value: '10' }, hold: { value: '0' } }
    ]
    await bot.reconcile()
    expect(bot.getState().positions.find((p) => p.product === 'TEST-USDC')?.excluded).toBeFalsy()

    bot.setPositionExcluded('TEST-USDC', true)
    expect(bot.excludedPositions()).toEqual(['TEST-USDC'])
    expect(bot.getState().positions.find((p) => p.product === 'TEST-USDC')?.excluded).toBe(true)

    bot.setPositionExcluded('TEST-USDC', false)
    expect(bot.excludedPositions()).toEqual([])
    expect(bot.getState().positions.find((p) => p.product === 'TEST-USDC')?.excluded).toBe(false)

    bot.setPositionExcluded('TEST-USDC', true)
    adapter.accounts = [{ currency: 'USDC', available_balance: { value: '100' }, hold: { value: '0' } }]
    await bot.reconcile()
    expect(bot.excludedPositions()).toEqual([])
  })
})

describe('bot end-to-end (paper mode, fake adapter)', () => {
  it('scans, requests approval, enters, ratchets the stop on strength and respects kill switch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trader-bot-'))
    const db = new Db(join(dir, 'bot.db'))
    const adapter = new FakeAdapter()
    const lastClose = genCandles(260, 3600).slice(-1)[0].close
    adapter.bid = Number(lastClose.toFixed(4))
    adapter.ask = Number((adapter.bid * 1.0009).toFixed(4))
    const bot = new Bot(db, adapter, () => {})
    // relax min R:R for the synthetic data
    bot.updateSettings({
      mode: 'paper',
      policy: {
        ...bot.settings.policy,
        caps: { ...bot.settings.policy.caps, minRiskReward: 1.0, tpAtrMult: 2.5, minScore: 60, maxPositions: 2, trailPct: 0.08, trailMinStepPct: 0.001, trailThrottleSec: 0 }
      }
    })

    await bot.reconcile()
    expect(bot.snapshot.connected).toBe(true)
    expect(bot.snapshot.paper).toBe(true)
    expect(bot.snapshot.usdc.available).toBeCloseTo(1000, 2)

    // cycle 1: scan + approval request
    await bot.runCycle()
    expect(bot.candidates.length).toBeGreaterThan(0)
    const cand = bot.candidates[0]
    expect(cand.product).toBe('TEST-USDC')
    expect(cand.score).toBeGreaterThanOrEqual(60)
    expect(cand.proposal.takeProfit).toBeGreaterThan(cand.proposal.entry)
    expect(cand.proposal.stop).toBeLessThan(cand.proposal.entry)

    const state1 = bot.getState()
    const pending = state1.approvals.filter((a) => a.status === 'pending')
    expect(pending.length).toBe(1)
    expect(pending[0].intent.kind).toBe('entry.new')
    expect(pending[0].intent.product).toBe('TEST-USDC')

    // second cycle should not duplicate the pending approval
    await bot.runCycle()
    expect(bot.getState().approvals.filter((a) => a.status === 'pending')).toHaveLength(1)

    // approve -> paper buy fills
    const decided = await bot.decideApproval(pending[0].id, 'approve')
    expect(decided.ok).toBe(true)
    const state2 = bot.getState()
    expect(state2.positions).toHaveLength(1)
    const pos = state2.positions[0]
    expect(pos.product).toBe('TEST-USDC')
    expect(pos.qty).toBeGreaterThan(0)
    expect(pos.stopPrice).toBeCloseTo(cand.proposal.stop, 4)
    expect(pos.tpPrice).toBeCloseTo(cand.proposal.takeProfit, 4)
    // equity curve snapshots must be TOTAL equity (cash + positions), not cash only
    const curve2 = state2.equityCurve
    expect(curve2.length).toBeGreaterThan(0)
    expect(curve2[curve2.length - 1].equity).toBeCloseTo(state2.day!.equity, 1)
    expect(curve2[curve2.length - 1].equity).toBeGreaterThan(900)

    // price rallies ~5.6% (below the ~6.35% ATR target) -> trailing stop ratchets AND the
    // trailing take-profit steps up above the new mark (paper)
    adapter.bid = Number((lastClose * 1.056).toFixed(4))
    adapter.ask = Number((adapter.bid * 1.0009).toFixed(4))
    bot.invalidateQuotes()
    await bot.runCycle()
    const state3 = bot.getState()
    const posAfter = state3.positions[0]
    expect(posAfter.stopPrice!).toBeGreaterThan(pos.stopPrice!)
    expect(posAfter.tpPrice!).toBeGreaterThan(pos.tpPrice!)
    expect(posAfter.trailing?.hwm).toBeGreaterThanOrEqual(adapter.bid - 1e-9)
    expect(state3.decisions.some((d) => d.kind === 'intent.executed' && String(d.summary).includes('Raise TEST-USDC stop'))).toBe(true)
    expect(state3.decisions.some((d) => d.kind === 'intent.executed' && String(d.summary).includes('take-profit'))).toBe(true)

    // kill switch blocks further actions (price still below TP so the position remains open)
    bot.updateSettings({ killSwitch: true })
    adapter.bid = Number((lastClose * 1.06).toFixed(4)) // would otherwise ratchet again
    adapter.ask = Number((adapter.bid * 1.0009).toFixed(4))
    bot.invalidateQuotes()
    await bot.runCycle()
    const state4 = bot.getState()
    expect(state4.positions).toHaveLength(1)
    expect(state4.positions[0].stopPrice).toBe(state3.positions[0].stopPrice)
    expect(state4.bot.killSwitch).toBe(true)

    db.close()
  }, 30000)
})

describe('approval single-flight', () => {
  it('executes an approval only once when two decide calls race (desktop + phone)', async () => {
    const { db, bot } = makeBot()
    await bot.reconcile()
    await bot.runCycle()
    const pending = bot.getState().approvals.filter((a) => a.status === 'pending')
    expect(pending).toHaveLength(1)

    const [first, second] = await Promise.all([
      bot.decideApproval(pending[0].id, 'approve'),
      bot.decideApproval(pending[0].id, 'approve')
    ])
    expect([first, second].filter((r) => r.ok)).toHaveLength(1)
    expect([first, second].some((r) => !r.ok && /already being processed/.test(r.message))).toBe(true)
    expect(bot.getState().positions).toHaveLength(1)
    db.close()
  }, 30000)
})

describe('cooldowns and market regime', () => {
  it('a single stop-loss no longer starts a cooldown; the bot can re-enter the rebound', async () => {
    const { db, adapter, bot, lastClose } = makeBot()
    bot.updateSettings({
      mode: 'paper',
      policy: {
        ...bot.settings.policy,
        caps: {
          ...bot.settings.policy.caps,
          minRiskReward: 1.0,
          tpAtrMult: 2.5,
          minScore: 50,
          maxPositions: 2,
          trailPct: 0.08,
          trailMinStepPct: 0.001,
          trailThrottleSec: 0,
          dailyLossPct: 50,
          cooldownMinutes: 60,
          highVolSharePct: 0
        }
      }
    })
    await bot.reconcile()
    await bot.runCycle()
    const pending = bot.getState().approvals.filter((a) => a.status === 'pending')
    expect(pending).toHaveLength(1)
    expect((await bot.decideApproval(pending[0].id, 'approve')).ok).toBe(true)
    const stop = bot.getState().positions[0].stopPrice!
    // stop-loss exit on the next mark
    adapter.bid = Number((stop * 0.95).toFixed(4))
    adapter.ask = Number((adapter.bid * 1.0009).toFixed(4))
    bot.invalidateQuotes()
    await bot.reconcile()
    const stAfterStop = bot.getState()
    expect(stAfterStop.positions).toHaveLength(0)
    expect(stAfterStop.cooldown.active).toBe(false)
    expect(stAfterStop.decisions.some((d) => d.kind === 'cooldown.start')).toBe(false)
    // price rebounds to a valid setup -> a fresh entry approval is created immediately (no 60m lockout)
    adapter.bid = Number(lastClose.toFixed(4))
    adapter.ask = Number((adapter.bid * 1.0009).toFixed(4))
    bot.invalidateQuotes()
    await bot.runCycle()
    const stRebound = bot.getState()
    expect(stRebound.cooldown.active).toBe(false)
    expect(stRebound.approvals.filter((a) => a.status === 'pending')).toHaveLength(1)
    db.close()
  }, 30000)

  it('the daily loss breaker still starts cooldown and blocks entries until it expires', async () => {
    const { db, adapter, bot, lastClose } = makeBot()
    bot.updateSettings({
      mode: 'paper',
      policy: {
        ...bot.settings.policy,
        caps: {
          ...bot.settings.policy.caps,
          minRiskReward: 1.0,
          tpAtrMult: 2.5,
          minScore: 50,
          maxPositions: 2,
          trailPct: 0.08,
          trailMinStepPct: 0.001,
          trailThrottleSec: 0,
          dailyLossPct: 0.5,
          cooldownMinutes: 60,
          highVolSharePct: 0
        }
      }
    })
    await bot.reconcile()
    await bot.runCycle()
    const pending = bot.getState().approvals.filter((a) => a.status === 'pending')
    expect(pending).toHaveLength(1)
    expect((await bot.decideApproval(pending[0].id, 'approve')).ok).toBe(true)
    const stop = bot.getState().positions[0].stopPrice!
    adapter.bid = Number((stop * 0.95).toFixed(4))
    adapter.ask = Number((adapter.bid * 1.0009).toFixed(4))
    bot.invalidateQuotes()
    await bot.reconcile()
    await bot.runCycle()
    const stBlocked = bot.getState()
    expect(stBlocked.approvals.filter((a) => a.status === 'pending')).toHaveLength(0)
    expect(stBlocked.cooldown.active).toBe(true)
    expect(stBlocked.cooldown.reason).toBe('daily loss breaker')
    expect(stBlocked.day?.breakerTriggered).toBe(true)
    expect(stBlocked.decisions.some((d) => d.kind === 'cooldown.start' && /daily loss breaker/.test(d.summary))).toBe(true)
    await bot.runCycle()
    expect(bot.getState().decisions.some((d) => d.kind === 'cooldown.active')).toBe(true)

    // Timer elapses -> automatic resume on the same UTC day.
    const bs = db.kvGet<any>('bot_state') || {}
    bs.cooldownUntil = Date.now() - 1000
    db.kvSet('bot_state', bs)
    adapter.bid = Number(lastClose.toFixed(4))
    adapter.ask = Number((adapter.bid * 1.0009).toFixed(4))
    bot.invalidateQuotes()
    await bot.runCycle()
    const st3 = bot.getState()
    expect(st3.cooldown.active).toBe(false)
    expect(st3.decisions.some((d) => d.kind === 'cooldown.end')).toBe(true)
    expect(st3.day?.breakerTriggered).toBe(true)
    expect(st3.approvals.filter((a) => a.status === 'pending')).toHaveLength(1)
    db.close()
  }, 30000)

  it('overdrive floor includes the estimated market-sell fee buffer', async () => {
    const { db, adapter, bot } = makeBot()
    const today = new Date().toISOString().slice(0, 10)
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
    db.upsertDayStats({
      date: yesterday,
      startEquity: 800,
      equity: 800,
      realized: 0,
      unrealized: 0,
      fees: 0,
      pnlNet: 0,
      pnlPct: 0,
      goalType: 'pct',
      goalValue: 6,
      goalUsdc: 48,
      status: 'missed',
      trades: 0
    })
    adapter.bid = 1
    adapter.ask = 1.001
    adapter.accounts = [
      { currency: 'USDC', available_balance: { value: '900' }, hold: { value: '0' } },
      { currency: 'TEST', available_balance: { value: '20' }, hold: { value: '0' } }
    ]
    bot.updateSettings({ mode: 'dryrun', goalType: 'pct', goalValue: 6 })
    bot.invalidateQuotes()
    await bot.reconcile()
    const d1 = bot.getState().day!
    expect(d1.overdrive).toBe(true)
    // Target = 800 + 6% (48) = 848; fee buffer = 20 TEST × $1 × 0.5% taker = $0.10;
    // default slippage cushion = 20 TEST × $1 × 0.25% = $0.05.
    expect(d1.equityFloor).toBeCloseTo(848.15, 2)
    expect(d1.floorArmed).toBe(true)
    expect(d1.floorTriggered).toBe(false)
    // With no positions the fee buffer disappears, floor returns to the target level, and the
    // floor stays armed so a dip can trigger it.
    adapter.accounts = [{ currency: 'USDC', available_balance: { value: '840' }, hold: { value: '0' } }]
    await bot.reconcile()
    const d2 = bot.getState().day!
    expect(d2.equity).toBeCloseTo(840, 2)
    expect(d2.equityFloor).toBeCloseTo(848, 2)
    expect(d2.floorArmed).toBe(true)
    expect(d2.floorTriggered).toBe(false)
    db.close()
  }, 30000)

  it('runs the protective floor on monitor ticks instead of waiting for the next 5-minute cycle', async () => {
    const { db, bot } = makeBot()
    await bot.reconcile()
    const today = new Date().toISOString().slice(0, 10)
    const bs = db.kvGet<any>('bot_state') || {}
    db.kvSet('bot_state', {
      ...bs,
      floorDate: today,
      floorTarget: 5000,
      floorEquity: 5000,
      floorArmed: true,
      floorTriggered: false
    })
    const runCycle = vi.spyOn(bot as any, 'runCycle').mockResolvedValue(undefined)
    await (bot as any).monitor()
    expect(runCycle).toHaveBeenCalledTimes(1)
    runCycle.mockRestore()
    db.close()
  }, 30000)

  it('manual cooldown pauses entries until UTC midnight, can be cancelled, and clears on rollover', async () => {
    const { db, bot } = makeBot()
    await bot.reconcile()
    bot.startManualCooldown()
    const now = new Date()
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
    const cd = bot.getState().cooldown
    expect(cd).toMatchObject({ active: true, manual: true, reason: 'manual cooldown' })
    expect(Date.parse(cd.until!)).toBe(midnight)
    await bot.runCycle()
    expect(bot.getState().approvals.filter((a) => a.status === 'pending')).toHaveLength(0)

    // Cancel with explicit action -> entries allowed again immediately.
    bot.cancelManualCooldown()
    expect(bot.getState().cooldown.active).toBe(false)
    await bot.runCycle()
    expect(bot.getState().approvals.filter((a) => a.status === 'pending')).toHaveLength(1)

    // UTC day rollover clears the manual cooldown automatically.
    bot.startManualCooldown()
    const bs = db.kvGet<any>('bot_state')
    bs.manualCooldownDate = '2026-12-29'
    db.kvSet('bot_state', bs)
    expect(bot.getState().cooldown.manual).not.toBe(true)
    await bot.reconcile()
    expect(db.kvGet<any>('bot_state').manualCooldownDate).toBeUndefined()
    db.close()
  }, 30000)

  it('live stop-loss and take-profit fills do not start a cooldown', async () => {
    for (const tp of [false, true]) {
      const b = makeBot()
      b.adapter.accounts = [{ currency: 'USDC', available_balance: { value: '100' }, hold: { value: '0' } }]
      b.adapter.openOrdersList = [
        {
          order_id: tp ? 'tp-1' : 'stop-1',
          product_id: 'TEST-USDC',
          side: 'SELL',
          order_type: tp ? 'TAKE_PROFIT_STOP_LOSS' : 'STOP_LIMIT',
          status: 'OPEN',
          order_configuration: tp
            ? { trigger_bracket_gtc: { base_size: '10', limit_price: '1.2', stop_trigger_price: '1.0' } }
            : { stop_limit_stop_limit_gtc: { base_size: '10', limit_price: '1.0', stop_price: '1.05', stop_direction: 'STOP_DIRECTION_STOP_DOWN' } }
        }
      ]
      b.adapter.fillsList = [
        {
          trade_id: tp ? 'fill-tp' : 'fill-stop',
          order_id: tp ? 'tp-1' : 'stop-1',
          product_id: 'TEST-USDC',
          side: 'SELL',
          price: tp ? '1.2' : '1.0',
          size: '10',
          commission: tp ? '0.03' : '0.05',
          trade_time: new Date().toISOString(),
          liquidity_indicator: tp ? 'MAKER' : 'TAKER'
        }
      ]
      b.bot.updateSettings({ mode: 'dryrun' })
      await b.bot.reconcile()
      const st = b.bot.getState()
      expect(st.cooldown.active).toBe(false)
      expect(st.decisions.some((d) => d.kind === 'cooldown.start')).toBe(false)
      b.db.close()
    }
  }, 30000)

  it('per-candidate regime: BTC below its 1h EMA50 does not block an uptrending candidate', async () => {
    const { db, adapter, bot } = makeBot()
    const origCandles = adapter.candles.bind(adapter)
    const now = Math.floor(Date.now() / 1000)
    const downCandles = Array.from({ length: 120 }, (_, i) => {
      const close = 2 * Math.pow(0.997, i)
      const open = i === 0 ? 2 : 2 * Math.pow(0.997, i - 1)
      return { start: now - (120 - i) * 3600, open, high: Math.max(open, close) * 1.001, low: Math.min(open, close) * 0.999, close, volume: 1000 }
    })
    adapter.candles = async (product: string, granularity: string) =>
      product === 'BTC-USDC' && granularity === '1h' ? downCandles : origCandles(product, granularity)
    await bot.reconcile()
    await bot.runCycle()
    const st = bot.getState()
    expect(st.decisions.some((d) => d.kind === 'market.risk_off')).toBe(false)
    expect(st.approvals.filter((a) => a.status === 'pending')).toHaveLength(1)
    db.close()
  }, 30000)

  it('blocks new entries when the candidate itself is below its 1h EMA50 and resumes on reclaim', async () => {
    const { db, adapter, bot, lastClose } = makeBot()
    const origCandles = adapter.candles.bind(adapter)
    const now = Math.floor(Date.now() / 1000)
    // Long-term 4h/1d candles stay bullish; only the candidate's 1h series declines below its EMA50.
    const down1h = Array.from({ length: 260 }, (_, i) => {
      const close = lastClose * (1.12 - (0.12 * i) / 259)
      return {
        start: now - (260 - i) * 3600,
        open: close * 1.001,
        high: close * 1.002,
        low: close * 0.999,
        close,
        volume: 1000
      }
    })
    adapter.candles = async (product: string, granularity: string) =>
      product === 'TEST-USDC' && granularity === '1h' ? down1h : origCandles(product, granularity)
    await bot.reconcile()
    await bot.runCycle()
    let st = bot.getState()
    expect(bot.candidates.length).toBeGreaterThan(0)
    expect(bot.candidates[0].metrics.ema50_1h).toBeGreaterThan(bot.candidates[0].proposal.entry)
    expect(st.approvals.filter((a) => a.status === 'pending')).toHaveLength(0)
    expect(st.decisions.some((d) => d.kind === 'market.risk_off' && /TEST-USDC/.test(d.summary))).toBe(true)

    // Candidate reclaims its own EMA50 -> risk-on and the next cycle can queue an entry approval.
    db.db.prepare("DELETE FROM candles WHERE product = 'TEST-USDC' AND granularity = '1h'").run()
    adapter.candles = origCandles
    await bot.runCycle()
    st = bot.getState()
    expect(st.decisions.some((d) => d.kind === 'market.risk_on' && /TEST-USDC/.test(d.summary))).toBe(true)
    expect(st.approvals.filter((a) => a.status === 'pending')).toHaveLength(1)
    db.close()
  }, 30000)
})

describe('dry-run mode and paper resync', () => {
  it('dry-run pulls production data, queues approvals but executes no action', async () => {
    const { db, adapter, bot, lastClose } = makeBot()
    adapter.accounts = [
      { currency: 'USDC', available_balance: { value: '500' }, hold: { value: '0' } },
      { currency: 'TEST', available_balance: { value: '0' }, hold: { value: '0' } }
    ]
    bot.updateSettings({ mode: 'dryrun' })
    await bot.reconcile()
    expect(bot.snapshot.connected).toBe(true)
    expect(bot.snapshot.paper).toBe(false)
    expect(bot.snapshot.dryRun).toBe(true)
    expect(bot.snapshot.usdc.available).toBeCloseTo(500, 2)

    await bot.runCycle()
    expect(bot.candidates.length).toBeGreaterThan(0)
    const pending = bot.getState().approvals.filter((a) => a.status === 'pending')
    expect(pending).toHaveLength(1)
    expect(pending[0].intent.kind).toBe('entry.new')
    expect(pending[0].intent.meta?.dryRun).toBe(true)

    const res = await bot.decideApproval(pending[0].id, 'approve')
    expect(res.ok).toBe(true)
    expect(res.message).toMatch(/dry-run/i)
    expect(adapter.createCalls).toBe(0)
    expect(adapter.cancelCalls).toBe(0)
    const st = bot.getState()
    expect(st.approvals.find((a) => a.id === pending[0].id)?.status).toBe('approved')
    expect(st.positions).toHaveLength(0)
    expect(st.decisions.some((d) => d.kind === 'approval.approved' && String(d.summary).includes('DRY-RUN'))).toBe(true)
    // day baseline should not have been reset by the dry-run approval (same production equity)
    expect(st.day?.startEquity).toBeGreaterThan(490)
    expect(lastClose).toBeGreaterThan(1)
    db.close()
  }, 30000)

  it('dry-run logs would-execute intents for auto actions without executing them', async () => {
    const { db, adapter, bot } = makeBot()
    bot.updateSettings({
      mode: 'dryrun',
      policy: {
        ...bot.settings.policy,
        matrix: { ...bot.settings.policy.matrix, 'entry.new': 'auto' }
      }
    })
    await bot.runCycle()
    expect(adapter.createCalls).toBe(0)
    expect(adapter.cancelCalls).toBe(0)
    const st = bot.getState()
    expect(st.positions).toHaveLength(0)
    expect(st.decisions.some((d) => d.kind === 'dryrun.intent' && String(d.summary).includes('DRY-RUN would execute'))).toBe(true)
    db.close()
  }, 30000)

  it('values holdings the CLI does not list (e.g. ICNT) via REST candle fallback so equity scope matches the portfolio', async () => {
    const { db, adapter, bot, lastClose } = makeBot()
    const origBestBidAsk = adapter.bestBidAsk.bind(adapter)
    adapter.bestBidAsk = async (product: string) => {
      if (product === 'ICNT-USDC') throw new Error('the requested product or currency is not supported for trading on this domain')
      return origBestBidAsk(product)
    }
    adapter.accounts = [
      { currency: 'USDC', available_balance: { value: '100' }, hold: { value: '0' }, type: 'ACCOUNT_TYPE_CRYPTO' },
      { currency: 'ICNT', available_balance: { value: '10' }, hold: { value: '0' }, type: 'ACCOUNT_TYPE_CRYPTO' }
    ]
    bot.updateSettings({ mode: 'dryrun' })
    await bot.reconcile()
    const st = bot.getState()
    const icnt = st.positions.find((p) => p.product === 'ICNT-USDC')
    expect(icnt).toBeTruthy()
    expect(icnt!.qty).toBeCloseTo(10, 8)
    expect(icnt!.mark!).toBeCloseTo(lastClose, 4)
    // total equity = USDC 100 + 10 ICNT priced via REST fallback
    expect(st.day!.equity).toBeGreaterThan(100 + 10 * (lastClose - 0.01))
    expect(st.day!.equity).toBeLessThan(100 + 10 * (lastClose + 0.01))
    db.close()
  }, 30000)

  it('switch dryrun -> live keeps the same production day baseline', async () => {
    const { db, adapter, bot } = makeBot()
    bot.updateSettings({ mode: 'dryrun' })
    await bot.reconcile()
    const startDry = bot.dayState!.startEquity
    bot.updateSettings({ mode: 'live' })
    await bot.reconcile()
    expect(bot.dayState!.startEquity).toBeCloseTo(startDry, 4)
    expect(adapter.createCalls).toBe(0)
    db.close()
  })

  it('paper resync mirrors production USDC + positions (with stops/TPs) and resets the paper baseline', async () => {
    const { db, adapter, bot } = makeBot()
    adapter.accounts = [
      { currency: 'USDC', available_balance: { value: '100' }, hold: { value: '50' } },
      { currency: 'TEST', available_balance: { value: '6' }, hold: { value: '4' } }
    ]
    adapter.openOrdersList = [
      {
        order_id: 'stop1',
        product_id: 'TEST-USDC',
        side: 'SELL',
        order_type: 'STOP_LIMIT',
        status: 'OPEN',
        order_configuration: {
          stop_limit_stop_limit_gtc: { base_size: '10', limit_price: '1.05', stop_price: '1.1', stop_direction: 'STOP_DIRECTION_STOP_DOWN' }
        }
      }
    ]
    bot.updateSettings({ mode: 'paper' })
    const res = await bot.syncPaperWithProduction()
    expect(res.ok).toBe(true)
    expect(res.message).toMatch(/1 position/i)
    const st = bot.getState()
    expect(st.positions).toHaveLength(1)
    const pos = st.positions[0]
    expect(pos.product).toBe('TEST-USDC')
    expect(pos.qty).toBeCloseTo(10, 8)
    expect(pos.avgEntry).toBeGreaterThan(1)
    expect(pos.stopPrice).toBeCloseTo(1.1, 6)
    expect(pos.stopLimit).toBeCloseTo(1.05, 6)
    // paper cash mirrors production USDC available + hold
    expect(st.usdc.available).toBeCloseTo(150, 6)
    expect(st.positions[0].marketValue).toBeGreaterThan(10)
    // baseline reset to the mirrored equity
    expect(bot.dayState!.startEquity).toBeCloseTo(150 + pos.marketValue, 4)
    expect(adapter.createCalls).toBe(0)
    expect(adapter.cancelCalls).toBe(0)
    expect(st.decisions.some((d) => d.kind === 'paper.resync')).toBe(true)
    // resync records a fresh total-equity point (cash + mirrored positions)
    const curve = st.equityCurve
    expect(curve.length).toBeGreaterThan(0)
    expect(curve[curve.length - 1].equity).toBeCloseTo(bot.getState().day!.equity, 1)
    expect(curve[curve.length - 1].equity).toBeGreaterThan(150) // includes the TEST position value
    db.close()
  }, 30000)
})

describe('history backfill', () => {
  it('syncs fills into tracked days without fabricating pre-tracking equity history', async () => {
    const { db, adapter, bot } = makeBot()
    const today = new Date().toISOString().slice(0, 10)
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
    adapter.accounts = [
      { currency: 'USDC', available_balance: { value: '50' }, hold: { value: '0' } },
      { currency: 'TEST', available_balance: { value: '20' }, hold: { value: '0' } }
    ]
    adapter.fillsRangeList = [
      {
        trade_id: 'f-today',
        order_id: 'o1',
        product_id: 'TEST-USDC',
        side: 'BUY',
        price: '1.08',
        size: '10',
        commission: '0.25',
        liquidity_indicator: 'MAKER',
        trade_time: `${today}T10:00:00.000Z`
      }
    ]
    bot.updateSettings({ mode: 'dryrun' })
    await bot.reconcile()
    const res = await bot.backfillHistory(3)
    expect(res.ok).toBe(true)
    expect(res.message).toMatch(/not fabricated/i)
    const rows = bot.getState().dayHistory
    // No synthetic past days/points from rolling current balances backwards.
    expect(rows.find((r) => r.date === yesterday)).toBeUndefined()
    expect(bot.getState().equityCurve.some((p) => p.ts.startsWith(yesterday))).toBe(false)
    // Existing tracked day still receives synced fill fee/trade counts.
    const todayRow = rows.find((r) => r.date === today)
    expect(todayRow?.trades).toBe(1)
    const dbToday = db.db.prepare('SELECT fees FROM day_stats WHERE date = ?').get(today) as { fees: number }
    expect(dbToday.fees).toBeCloseTo(0.25, 6)
    expect(db.db.prepare('SELECT COUNT(*) AS n FROM fills').get()).toMatchObject({ n: 1 })
    expect(bot.getState().decisions.some((d) => d.kind === 'history.backfill')).toBe(true)
    db.close()
  }, 30000)

  it('cleans up legacy synthetic backfill days on startup and resets the first real day baseline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trader-cleanup-'))
    const db = new Db(join(dir, 'bot.db'))
    const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10)
    const fakeDate = iso(-2)
    const firstReal = iso(-1)
    const backfillTs = new Date().toISOString()
    db.addDecision(null, 'history.backfill', 'Backfilled 1 day(s)', { rows: [{ date: fakeDate }] }, 'production')
    const insertDay = db.db.prepare(
      `INSERT INTO day_stats (date, start_equity, equity, realized, unrealized, fees, pnl_net, pnl_pct, goal_type, goal_value, goal_usdc, status, trades, updated_at)
       VALUES (?, ?, ?, ?, 0, 0, ?, ?, 'pct', 6, 3, ?, 0, ?)`
    )
    insertDay.run(fakeDate, 50, 55, 5, 5, 10, 'over', backfillTs)
    insertDay.run(firstReal, 55, 65, 10, 10, 18.18, 'over', new Date(Date.now() - 3600000).toISOString())
    db.addEquitySnapshot(`${fakeDate}T23:59:59.000Z`, 55)
    db.addEquitySnapshot(`${firstReal}T12:00:00.000Z`, 60)
    db.addEquitySnapshot(`${firstReal}T13:00:00.000Z`, 65)
    db.kvSet('settings', { mode: 'dryrun' })
    new Bot(db, new FakeAdapter(), () => {})
    const rows = db.listDayStats(60)
    expect(rows.find((r) => r.date === fakeDate)).toBeUndefined()
    const real = rows.find((r) => r.date === firstReal)!
    expect(real).toBeTruthy()
    expect(real.startEquity).toBeCloseTo(60, 2) // first real snapshot, not the fake prior close
    expect(real.equity).toBeCloseTo(65, 2)
    expect(real.pnlNet).toBeCloseTo(5, 2)
    expect(db.listEquity(100).some((p) => p.ts.startsWith(fakeDate))).toBe(false)
    db.close()
  })

  it('filters decision trail and approvals by account scope (paper vs production)', async () => {
    const { db, bot } = makeBot()
    db.addDecision(null, 'paper.resync', 'paper only decision', {}, 'paper')
    db.addDecision(null, 'history.backfill', 'production decision', {}, 'production')
    db.insertApproval({
      id: 'a-paper',
      intent: { kind: 'entry.new', product: 'TEST-USDC', params: {}, reason: 'paper' },
      scope: 'paper',
      status: 'pending',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString()
    })
    db.insertApproval({
      id: 'a-prod',
      intent: { kind: 'entry.new', product: 'TEST-USDC', params: {}, reason: 'prod' },
      scope: 'production',
      status: 'pending',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString()
    })
    bot.updateSettings({ mode: 'paper' })
    const paperState = bot.getState()
    expect(paperState.decisions.map((d) => d.summary)).toContain('paper only decision')
    expect(paperState.decisions.map((d) => d.summary)).not.toContain('production decision')
    expect(paperState.approvals.map((a) => a.id)).toEqual(['a-paper'])

    bot.updateSettings({ mode: 'dryrun' })
    const prodState = bot.getState()
    expect(prodState.decisions.map((d) => d.summary)).toContain('production decision')
    expect(prodState.decisions.map((d) => d.summary)).not.toContain('paper only decision')
    expect(prodState.approvals.map((a) => a.id)).toEqual(['a-prod'])
    // Approving a paper approval while in production mode is refused.
    const res = await bot.decideApproval('a-paper', 'approve')
    expect(res.ok).toBe(false)
    db.close()
  })

  it('blocks live mode in dev builds (separate DB / no interference with production)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trader-dev-'))
    const db = new Db(join(dir, 'dev.db'))
    db.kvSet('settings', { mode: 'live', killSwitch: false, goalType: 'pct', goalValue: 6 })
    const adapter = new FakeAdapter()
    const bot = new Bot(db, adapter, () => {}, { liveAllowed: false })
    expect(bot.liveAllowed).toBe(false)
    expect(bot.settings.mode).toBe('dryrun') // sanitized on startup
    expect(bot.status().liveAllowed).toBe(false)
    bot.updateSettings({ mode: 'live' })
    expect(bot.settings.mode).toBe('dryrun')
    bot.updateSettings({ mode: 'paper' })
    bot.updateSettings({ mode: 'live' })
    expect(bot.settings.mode).toBe('paper') // stays on previous non-live mode
    db.close()
  })

  it('builds the equity curve from tracked historical closes plus today\'s live snapshots', async () => {
    const { db, bot } = makeBot()
    const today = new Date().toISOString().slice(0, 10)
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
    db.upsertDayStats({
      date: yesterday,
      startEquity: 190,
      equity: 200,
      realized: 10,
      unrealized: 0,
      fees: 0,
      pnlNet: 10,
      pnlPct: 5.26,
      goalType: 'pct',
      goalValue: 6,
      goalUsdc: 11.4,
      status: 'hit',
      trades: 1
    })
    db.addEquitySnapshot(`${today}T10:00:00.000Z`, 205)
    db.addEquitySnapshot(`${today}T11:00:00.000Z`, 207)
    const curve = bot.getState().equityCurve
    expect(curve[0]).toEqual({ ts: `${yesterday}T23:59:59.000Z`, equity: 200 })
    expect(curve.some((p) => p.ts === `${today}T10:00:00.000Z` && p.equity === 205)).toBe(true)
    expect(curve.some((p) => p.ts === `${today}T11:00:00.000Z` && p.equity === 207)).toBe(true)
    db.close()
  })

  it('backfill returns an error when not connected', async () => {
    const { db, adapter, bot } = makeBot()
    adapter.authStatus = async () => ({ auth: 'oauth', state: 'expired', granted_scope: 'test' })
    const res = await bot.backfillHistory(3)
    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/not connected/i)
    db.close()
  })

  it('candidate target is ATR-based and does not change with the daily goal', async () => {
    const { db, bot } = makeBot()
    await bot.reconcile()
    const first = await bot.refreshCandidates()
    expect(first.length).toBeGreaterThan(0)
    const tp1 = first[0].proposal.takeProfit
    const rr1 = first[0].proposal.riskReward
    bot.updateSettings({ goalValue: 20 })
    const second = await bot.refreshCandidates()
    expect(second.length).toBeGreaterThan(0)
    expect(second[0].proposal.takeProfit).toBeCloseTo(tp1, 8)
    expect(second[0].proposal.riskReward).toBeCloseTo(rr1, 8)
    db.close()
  })

  it('refreshes limit price and preview before executing an approved entry', async () => {
    const { db, adapter, bot } = makeBot()
    adapter.accounts = [{ currency: 'USDC', available_balance: { value: '1000' }, hold: { value: '0' } }]
    bot.updateSettings({ mode: 'live' })
    const previews: any[] = []
    const creates: any[] = []
    let lastCreate: any = null
    ;(adapter as any).preview = async (p: any) => {
      previews.push(p)
      return { order_total: '1', limit_price: p.limit_price }
    }
    ;(adapter as any).create = async (p: any) => {
      lastCreate = p
      creates.push(p)
      return { order_id: 'entry-1' }
    }
    ;(adapter as any).order = async (id: string) => ({
      order_id: id,
      product_id: 'TEST-USDC',
      side: 'BUY',
      order_type: 'LIMIT',
      status: 'OPEN',
      order_configuration: {
        limit_limit_gtc: { base_size: String(lastCreate.base_size), limit_price: String(lastCreate.limit_price), post_only: true }
      }
    })
    await bot.reconcile()
    await bot.runCycle()
    const pending = bot.getState().approvals.find((x) => x.status === 'pending')!
    const origLimit = Number(pending.intent.params.limitPrice)
    // Price falls so a post-only BUY at the original limit would cross the ask.
    adapter.bid = Number((origLimit * 0.98).toFixed(4))
    adapter.ask = Number((adapter.bid * 1.0009).toFixed(5))
    bot.invalidateQuotes()
    previews.length = 0
    creates.length = 0
    const res = await bot.decideApproval(pending.id, 'approve')
    expect(res.ok).toBe(true)
    expect(previews).toHaveLength(1)
    expect(creates).toHaveLength(1)
    const newLimit = Number(creates[0].limit_price)
    expect(newLimit).toBeLessThan(origLimit)
    expect(newLimit).toBeLessThan(adapter.ask)
    expect(Number(previews[0].limit_price)).toBe(newLimit)
    expect(creates[0].post_only).toBe(true)
    const updated = db.getApproval(pending.id)!
    expect(updated.status).toBe('approved')
    expect(Number(updated.intent.params.limitPrice)).toBe(newLimit)
    expect(updated.preview!.limit_price).toBe(String(newLimit))
    expect(updated.decisionNote).toContain('refresh preview')
    db.close()
  }, 30000)

  it('clears a transient monitor error once reconcile recovers', async () => {
    const { db, adapter, bot } = makeBot()
    bot.updateSettings({ mode: 'dryrun' })
    await (bot as any).monitor()
    expect(bot.getState().bot.lastError).toBeUndefined()
    const origBalances = adapter.balances.bind(adapter)
    adapter.balances = async () => {
      throw new Error('fetch failed')
    }
    await (bot as any).monitor()
    expect(bot.getState().bot.lastError).toBe('fetch failed')
    adapter.balances = origBalances
    await (bot as any).monitor()
    expect(bot.getState().bot.lastError).toBeUndefined()
    db.close()
  })
})
