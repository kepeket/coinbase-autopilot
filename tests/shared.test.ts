import { describe, expect, it } from 'vitest'
import { affordableQty, grossNeededForNet, netPct, targetPriceForNet } from '../src/shared/fees'
import { ceilToIncrement, floorToIncrement, roundToIncrement } from '../src/shared/money'
import { atrSeries, ema, emaSeries, normalizeCandles, rsi, rsiSeries, swingLow, type Candle } from '../src/shared/indicators'
import { createDefaultSettings, createDefaultPolicy, mergeSettings } from '../src/shared/defaults'
import { evaluatePolicy } from '../src/shared/policy'
import { sanitizeSettingsPatch } from '../src/main/services/llm'
import { Db } from '../src/main/db'
import { normalizeOrder, parseAuthStatus } from '../src/main/coinbase/adapter'
import { isPostOnlyCrossError } from '../src/main/bot'
import { dayDisplayStatus, dayListTone, dayResultTone, isProtectiveFloorBreached } from '../src/shared/day'
import { averageCostBasis, entryRiskPerUnit, isDustPosition } from '../src/shared/positions'
import { isTrendRisingOverCycles } from '../src/shared/trend'
import { StrategyEngine } from '../src/main/services/strategy'
import { RiskService } from '../src/main/services/risk'
import type { Candidate, DayState, PositionView, ProductInfo, Settings } from '../src/shared/types'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('cost basis reconstruction', () => {
  it('ignores closed lots when a token is bought again', () => {
    const fills = [
      { side: 'BUY', price: 0.07, size: 1000, commission: 0.1, time: '2026-12-30T10:00:00Z' },
      { side: 'SELL', price: 0.075, size: 1000, commission: 0.1, time: '2026-12-30T12:00:00Z' },
      { side: 'BUY', price: 0.08, size: 500, commission: 0.2, time: '2026-12-31T08:00:00Z' }
    ]
    const avg = averageCostBasis(fills, 500)
    expect(avg).toBeCloseTo((500 * 0.08 + 0.2) / 500, 10)
  })
  it('reduces cost proportionally on partial sells and adds buy fees', () => {
    const fills = [
      { side: 'BUY', price: 1, size: 100, commission: 1, time: '2026-12-30T10:00:00Z' },
      { side: 'SELL', price: 1.2, size: 50, commission: 1, time: '2026-12-30T11:00:00Z' },
      { side: 'BUY', price: 2, size: 50, commission: 2, time: '2026-12-30T12:00:00Z' }
    ]
    expect(averageCostBasis(fills, 100)).toBeCloseTo(1.525, 10)
  })
  it('returns null when fills do not reconcile with the current quantity', () => {
    const fills = [{ side: 'SELL', price: 1, size: 10, commission: 0, time: '2026-12-30T10:00:00Z' }]
    expect(averageCostBasis(fills, 5)).toBeNull()
  })
})

describe('post-only crossing detection', () => {
  it('matches Coinbase post-only price rejections only', () => {
    const msg =
      'order rejected: preview invalid limit price post only: post_only limit orders are rejected when the price would execute immediately (a BUY at or above the best ask, a SELL at or below the best bid). Current best bid 4.9096, best ask 4.9122'
    expect(isPostOnlyCrossError(msg)).toBe(true)
    expect(isPostOnlyCrossError('insufficient balance')).toBe(false)
    expect(isPostOnlyCrossError('post_only rejected: insufficient balance')).toBe(false)
  })
})

describe('daily result tone', () => {
  const base = { goalType: 'pct', goalValue: 6 }
  it('gold above target +0.5pp, green within ±0.5pp, red below', () => {
    expect(dayResultTone({ ...base, pnlPct: 13.47 })).toBe('gold')
    expect(dayResultTone({ ...base, pnlPct: 4.94 })).toBe('red')
    expect(dayResultTone({ ...base, pnlPct: 1.21 })).toBe('red')
    expect(dayResultTone({ ...base, pnlPct: -2.01 })).toBe('red')
    expect(dayResultTone({ ...base, pnlPct: 6.5 })).toBe('green')
    expect(dayResultTone({ ...base, pnlPct: 6.51 })).toBe('gold')
    expect(dayResultTone({ ...base, pnlPct: 5.5 })).toBe('green')
    expect(dayResultTone({ ...base, pnlPct: 5.49 })).toBe('red')
    expect(dayResultTone({ goalType: 'amount', goalValue: 10, goalUsdc: 10, startEquity: 200, pnlPct: 5.2 })).toBe('green')
    expect(dayResultTone({ goalType: 'pct', goalValue: 0, pnlPct: -0.6 })).toBe('red')
  })
  it('list tone is simpler: >0 green, >target gold, <=0 red', () => {
    expect(dayListTone({ pnlNet: 15, goalUsdc: 10 })).toBe('gold')
    expect(dayListTone({ pnlNet: 10, goalUsdc: 10 })).toBe('green')
    expect(dayListTone({ pnlNet: 0.01, goalUsdc: 10 })).toBe('green')
    expect(dayListTone({ pnlNet: 0, goalUsdc: 10 })).toBe('red')
    expect(dayListTone({ pnlNet: -3, goalUsdc: 10 })).toBe('red')
  })
})

describe('Coinbase CLI auth status', () => {
  it('treats CDP API key profiles as connected', () => {
    const raw = 'env: live\nbrokerage_api: https://api.coinbase.com\nagent_api: https://agents.coinbase.com/api\nauth: cdp_key\nkey_id: organiza…c8b5\n'
    expect(parseAuthStatus(raw)).toEqual({ auth: 'cdp_key', state: 'active', key_id: 'organiza…c8b5' })
  })
  it('keeps device OAuth JSON status and rejects non-active/empty', () => {
    expect(parseAuthStatus({ auth: 'oauth', state: 'active', granted_scope: 'x' })).toEqual({ auth: 'oauth', state: 'active', granted_scope: 'x' })
    expect(parseAuthStatus({ auth: 'oauth', state: 'logged_out' })?.state).toBe('logged_out')
    expect(parseAuthStatus('Environment "live" has no stored credentials.')).toBeNull()
    expect(parseAuthStatus(null)).toBeNull()
  })
})

describe('money increments', () => {
  it('rounds to price increments', () => {
    expect(roundToIncrement(0.00349149, '0.000001')).toBe(0.003491)
    expect(floorToIncrement(0.0034919, '0.000001')).toBe(0.003491)
    expect(ceilToIncrement(0.0034911, '0.000001')).toBe(0.003492)
    expect(roundToIncrement(1234.5678, '1')).toBe(1235)
    expect(floorToIncrement(0.99999999, '0.00000001')).toBe(0.99999999)
  })
})

describe('fee-aware math', () => {
  it('computes gross needed for +6% net', () => {
    expect(grossNeededForNet(0.06, 0.0025, 0.0025)).toBeCloseTo(0.06534, 4)
    expect(grossNeededForNet(0.06, 0.005, 0.005)).toBeCloseTo(0.07066, 4)
    expect(grossNeededForNet(0.06, 0.0025, 0.005)).toBeCloseTo(0.0680, 3)
  })
  it('target price for +6% net actually nets >= 6%', () => {
    const entry = 0.003491
    const tp = targetPriceForNet(entry, 0.06, 0.0025, 0.0025, '0.000001')
    expect(netPct(entry, tp, 0.0025, 0.0025)).toBeGreaterThanOrEqual(0.06)
    expect(netPct(entry, tp, 0.0025, 0.0025)).toBeLessThan(0.061)
  })
  it('sizes affordable quantity aligned to base increment', () => {
    // PUMP example: 7.7993 USDC, price 0.003491, maker 0.25%, whole units
    expect(affordableQty(7.7993, 0.003491, 0.0025, 1)).toBe(2228)
    expect(affordableQty(7.7993, 0.003491, 0.005, 1)).toBe(2223)
    expect(affordableQty(100, 48000, 0.0025, '0.00000001')).toBe(0.00207813)
  })
})

function synthCandles(n: number, granSec: number): Candle[] {
  const out: Candle[] = []
  const now = Math.floor(Date.now() / 1000)
  let prev = 1
  for (let i = 0; i < n; i++) {
    const chg = i % 5 === 4 ? -0.002 : 0.0015
    const close = prev * (1 + chg)
    const open = prev
    out.push({
      start: now - (n - i) * granSec,
      open,
      high: Math.max(open, close) * 1.012,
      low: Math.min(open, close) * 0.988,
      close,
      volume: 1000
    })
    prev = close
  }
  return out
}

describe('indicators', () => {
  const candles = synthCandles(260, 3600)
  const closes = candles.map((c) => c.close)
  it('normalizes newest-first string candles into ascending numbers', () => {
    const raw = candles
      .slice(0, 3)
      .reverse()
      .map((c) => ({ ...c, open: String(c.open), close: String(c.close) }))
    const norm = normalizeCandles(raw)
    expect(norm[0].start).toBeLessThan(norm[2].start)
    expect(typeof norm[0].close).toBe('number')
  })
  it('EMA is defined only after enough bars and rises on an uptrend', () => {
    const s = emaSeries(closes, 20)
    expect(s[18]).toBeNull()
    expect(s[19]).not.toBeNull()
    expect(ema(closes, 20)!).toBeGreaterThan(ema(closes, 50)!)
    expect(ema(closes, 50)!).toBeGreaterThan(ema(closes, 200) ?? 0)
  })
  it('RSI stays in 0..100 and reflects an uptrend', () => {
    const r = rsi(closes, 14)
    expect(r).not.toBeNull()
    expect(r!).toBeGreaterThan(50)
    expect(r!).toBeLessThanOrEqual(100)
    expect(rsiSeries(closes, 14)[14]).not.toBeNull()
  })
  it('ATR and swing low are positive / below price', () => {
    const atr = atrSeries(candles, 14)
    expect(atr[candles.length - 1]!).toBeGreaterThan(0)
    const low = swingLow(candles, 6)
    expect(low!).toBeLessThan(closes[closes.length - 1])
  })
})

describe('policy matrix & guardrails', () => {
  const settings = createDefaultSettings()
  it('defaults: entries need approval, ratchets auto, widen-stop action removed', () => {
    expect(settings.policy.matrix['entry.new']).toBe('approval')
    expect(settings.policy.matrix['stop.ratchet']).toBe('auto')
    expect(settings.policy.matrix).not.toHaveProperty('stop.widen')
  })
  it('ratchet guardrails: only up, below mark, min step', () => {
    const ok = evaluatePolicy(settings, { kind: 'stop.ratchet', product: 'X-USDC', params: { stopPrice: 1.05 }, reason: '' }, { currentStop: 1.0, newStop: 1.05, mark: 1.1, minStep: 0.02 })
    expect(ok.mode).toBe('auto')
    const lower = evaluatePolicy(settings, { kind: 'stop.ratchet', product: 'X-USDC', params: { stopPrice: 0.9 }, reason: '' }, { currentStop: 1.0, newStop: 0.9, mark: 1.1, minStep: 0.02 })
    expect(lower.mode).toBe('forbidden')
    const tooSmall = evaluatePolicy(settings, { kind: 'stop.ratchet', product: 'X-USDC', params: { stopPrice: 1.005 }, reason: '' }, { currentStop: 1.0, newStop: 1.005, mark: 1.1, minStep: 0.02 })
    expect(tooSmall.mode).toBe('forbidden')
    const aboveMark = evaluatePolicy(settings, { kind: 'stop.ratchet', product: 'X-USDC', params: { stopPrice: 1.2 }, reason: '' }, { currentStop: 1.0, newStop: 1.2, mark: 1.1, minStep: 0.02 })
    expect(aboveMark.mode).toBe('forbidden')
  })
  it('entry approval vs caps', () => {
    const base = evaluatePolicy(settings, { kind: 'entry.new', product: 'X-USDC', params: {}, reason: '' }, { orderUsdc: 50 })
    expect(base.mode).toBe('approval')
    const auto = mergeSettings({ policy: { ...settings.policy, matrix: { ...settings.policy.matrix, 'entry.new': 'auto' }, caps: { ...settings.policy.caps, maxOrderUsdc: 100 } } })
    expect(evaluatePolicy(auto, { kind: 'entry.new', product: 'X-USDC', params: {}, reason: '' }, { orderUsdc: 50 }).mode).toBe('auto')
    expect(evaluatePolicy(auto, { kind: 'entry.new', product: 'X-USDC', params: {}, reason: '' }, { orderUsdc: 500 }).mode).toBe('forbidden')
  })
  it('can auto-approve new entries routed to the risky equity bucket without weakening guardrails', () => {
    const baseCaps = settings.policy.caps
    expect(baseCaps.highVolAutoApprove).toBe(false)
    const hvIntent = { kind: 'entry.new' as const, product: 'X-USDC', params: {}, reason: '', meta: { sleeve: 'highVol' } }
    const stdIntent = { kind: 'entry.new' as const, product: 'X-USDC', params: {}, reason: '' }
    // Off by default: bucket entries still wait for approval.
    expect(evaluatePolicy(settings, hvIntent, { orderUsdc: 5 }).mode).toBe('approval')
    const bucketAuto = mergeSettings({
      policy: { ...settings.policy, caps: { ...baseCaps, highVolAutoApprove: true, maxOrderUsdc: 100, autoEntryMaxUsdc: 0 } }
    })
    expect(evaluatePolicy(bucketAuto, hvIntent, { orderUsdc: 5 }).mode).toBe('auto')
    // Only entry.new routed to the bucket: standard entries and adds still need approval.
    expect(evaluatePolicy(bucketAuto, stdIntent, { orderUsdc: 5 }).mode).toBe('approval')
    expect(evaluatePolicy(bucketAuto, { ...hvIntent, kind: 'position.add' }, { orderUsdc: 5 }).mode).toBe('approval')
    // Explicit forbidden policy and order caps are never bypassed.
    const forbidden = mergeSettings({
      policy: {
        ...bucketAuto.policy,
        matrix: { ...bucketAuto.policy.matrix, 'entry.new': 'forbidden' }
      }
    })
    expect(evaluatePolicy(forbidden, hvIntent, { orderUsdc: 5 }).mode).toBe('forbidden')
    expect(evaluatePolicy(bucketAuto, hvIntent, { orderUsdc: 500 }).mode).toBe('forbidden')
    const entryCap = mergeSettings({
      policy: { ...bucketAuto.policy, caps: { ...bucketAuto.policy.caps, autoEntryMaxUsdc: 3 } }
    })
    expect(evaluatePolicy(entryCap, hvIntent, { orderUsdc: 5 }).mode).toBe('approval')
  })
  it('lowering take-profit asks for approval even if auto', () => {
    const r = evaluatePolicy(settings, { kind: 'tp.set', product: 'X-USDC', params: { price: 1.0 }, reason: '' }, { currentTp: 1.1, newTp: 1.0 })
    expect(r.mode).toBe('approval')
  })
  it('removed/unknown actions are forbidden', () => {
    const r = evaluatePolicy(settings, { kind: 'stop.widen' as any, product: 'X-USDC', params: {}, reason: '' })
    expect(r.mode).toBe('forbidden')
  })
  it('mergeSettings drops legacy stop.widen entries from saved matrices', () => {
    const merged = mergeSettings({ policy: { ...settings.policy, matrix: { ...settings.policy.matrix, 'stop.widen': 'approval' } as any } })
    expect(merged.policy.matrix).not.toHaveProperty('stop.widen')
  })
})

describe('chat patch sanitizer', () => {
  it('accepts safe settings and rejects mode/kill switch', () => {
    const p = sanitizeSettingsPatch({
      goalValue: 4,
      mode: 'live',
      killSwitch: true,
      policy: { matrix: { 'entry.new': 'auto' }, caps: { trailPct: 0.05, highVolAutoApprove: true, bogus: 5 } },
      universe: { maxSpreadBps: 12 },
      evil: 'x'
    }) as any
    expect(p.goalValue).toBe(4)
    expect(p.mode).toBeUndefined()
    expect(p.killSwitch).toBeUndefined()
    expect(p.evil).toBeUndefined()
    expect(p.policy.matrix['entry.new']).toBe('auto')
    expect(p.policy.caps.trailPct).toBe(0.05)
    expect(p.policy.caps.highVolAutoApprove).toBe(true)
    expect(p.policy.caps.bogus).toBeUndefined()
    expect(p.universe.maxSpreadBps).toBe(12)
  })
  it('rejects empty/garbage patches', () => {
    expect(sanitizeSettingsPatch(null)).toBeNull()
    expect(sanitizeSettingsPatch({ mode: 'live' })).toBeNull()
    expect(sanitizeSettingsPatch({ goalValue: 'abc' })).toBeNull()
  })
})

describe('database', () => {
  it('persists core entities', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trader-db-'))
    const db = new Db(join(dir, 'test.db'))
    db.kvSet('settings', { goalValue: 6 })
    expect(db.kvGet<any>('settings').goalValue).toBe(6)

    db.upsertCandles('X-USDC', '1h', [{ start: 100, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }])
    db.upsertCandles('X-USDC', '1h', [{ start: 100, open: 1, high: 2, low: 0.5, close: 1.6, volume: 11 }])
    expect(db.getCandles('X-USDC', '1h')).toHaveLength(1)
    expect(db.getCandles('X-USDC', '1h')[0].close).toBe(1.6)

    db.saveFills([
      { tradeId: 't1', productId: 'X-USDC', side: 'BUY', price: 1, size: 10, commission: 0.0025, time: '2026-12-29T10:00:00.000Z' },
      { tradeId: 't1', productId: 'X-USDC', side: 'BUY', price: 1, size: 10, commission: 0.0025, time: '2026-12-29T10:00:00.000Z' }
    ])
    expect(db.fillsForProduct('X-USDC')).toHaveLength(1)
    expect(db.feesSince('2026-12-29T00:00:00.000Z')).toBeCloseTo(0.0025)

    db.addDecision('c1', 'test', 'hello', { a: 1 })
    expect(db.listDecisions(5)[0].summary).toBe('hello')

    const cid = db.addChat({ ts: new Date().toISOString(), role: 'user', content: 'hi' })
    expect(db.listChat(5).some((m) => m.id === cid)).toBe(true)

    db.close()
  })

  it('separates paper vs production decisions and approvals, and migrates legacy rows', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const dir = mkdtempSync(join(tmpdir(), 'trader-db-scope-'))
    const path = join(dir, 'legacy.db')
    // Simulate an old production DB created before the scope columns existed.
    const raw = new DatabaseSync(path)
    raw.exec(`
      CREATE TABLE approvals (id TEXT PRIMARY KEY, created_at TEXT, expires_at TEXT, intent TEXT NOT NULL,
        status TEXT NOT NULL, preview TEXT, classifier TEXT, decision_note TEXT, error TEXT, decided_at TEXT);
      CREATE TABLE decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, cycle_id TEXT, kind TEXT, summary TEXT, data TEXT);
    `)
    const paperApprovalId = 'appr-paper'
    raw.prepare('INSERT INTO approvals (id, created_at, expires_at, intent, status, preview) VALUES (?,?,?,?,?,?)').run(
      paperApprovalId,
      '2026-12-29T18:00:00Z',
      '2026-12-29T18:15:00Z',
      JSON.stringify({ kind: 'entry.new', product: 'X-USDC', params: {}, reason: 'test' }),
      'expired',
      JSON.stringify({ paper: true, baseSize: 1 })
    )
    raw.prepare('INSERT INTO decisions (ts, cycle_id, kind, summary, data) VALUES (?,?,?,?,?)').run(
      '2026-12-29T18:00:01Z',
      null,
      'approval.requested',
      'paper buy',
      JSON.stringify({ approvalId: paperApprovalId })
    )
    raw.prepare('INSERT INTO decisions (ts, cycle_id, kind, summary, data) VALUES (?,?,?,?,?)').run(
      '2026-12-29T18:01:00Z',
      null,
      'paper.resync',
      'Paper resynced',
      '{}'
    )
    raw.prepare('INSERT INTO decisions (ts, cycle_id, kind, summary, data) VALUES (?,?,?,?,?)').run(
      '2026-12-29T18:02:00Z',
      null,
      'history.backfill',
      'Backfilled history',
      '{}'
    )
    raw.close()

    const db = new Db(path)
    const paperDecisions = db.listDecisions(20, 'paper')
    const prodDecisions = db.listDecisions(20, 'production')
    expect(paperDecisions.map((d) => d.kind).sort()).toEqual(['approval.requested', 'paper.resync'])
    expect(prodDecisions.map((d) => d.kind)).toEqual(['history.backfill'])
    expect(db.listApprovals(undefined, 20, 'paper').map((a) => a.id)).toEqual([paperApprovalId])
    expect(db.listApprovals(undefined, 20, 'production')).toHaveLength(0)

    // New writes keep filtering correct.
    db.addDecision(null, 'paper.exit', 'paper tp', {}, 'paper')
    db.addDecision(null, 'intent.executed', 'live fill', {}, 'production')
    expect(db.listDecisions(20, 'production').map((d) => d.summary)).toEqual(['live fill', 'Backfilled history'])
    expect(db.listDecisions(20, 'paper').map((d) => d.kind)).toContain('paper.exit')
    db.close()
  })
})

describe('normalizeOrder — active attached bracket', () => {
  it('parses TAKE_PROFIT_STOP_LOSS (trigger_bracket_gtc) into stop + take-profit', () => {
    const raw = {
      order_id: 'fa4f67d3-1de6-4c2e-a75a-e616ec3f1de8',
      product_id: 'PUMP-USDC',
      side: 'SELL',
      order_type: 'TAKE_PROFIT_STOP_LOSS',
      status: 'OPEN',
      order_configuration: {
        trigger_bracket_gtc: { base_size: '2228', limit_price: '0.00372', stop_trigger_price: '0.00338' }
      }
    }
    const o = normalizeOrder(raw)
    expect(o.type).toBe('TAKE_PROFIT_STOP_LOSS')
    expect(o.baseSize).toBe(2228)
    expect(o.stopPrice).toBeCloseTo(0.00338, 8)
    expect(o.limitPrice).toBeCloseTo(0.00372, 8)
    expect(o.attached?.takeProfitPrice).toBeCloseTo(0.00372, 8)
    expect(o.attached?.stopTriggerPrice).toBeCloseTo(0.00338, 8)
  })
  it('normalizes replacement BRACKET orders as TAKE_PROFIT_STOP_LOSS so positions keep TP/SL', () => {
    const raw = {
      order_id: 'bracket-1',
      product_id: 'STRK-USDC',
      side: 'SELL',
      order_type: 'BRACKET',
      status: 'OPEN',
      order_configuration: {
        trigger_bracket_gtc: { base_size: '1654.41', limit_price: '0.07042', stop_trigger_price: '0.06411' }
      }
    }
    const o = normalizeOrder(raw)
    expect(o.type).toBe('TAKE_PROFIT_STOP_LOSS')
    expect(o.baseSize).toBeCloseTo(1654.41, 6)
    expect(o.limitPrice).toBeCloseTo(0.07042, 8)
    expect(o.stopPrice).toBeCloseTo(0.06411, 8)
  })
  it('still parses stop_limit and limit orders', () => {
    const stop = normalizeOrder({
      order_id: 's',
      product_id: 'X-USDC',
      side: 'SELL',
      order_type: 'STOP_LIMIT',
      status: 'OPEN',
      order_configuration: { stop_limit_stop_limit_gtc: { base_size: '10', limit_price: '0.0134', stop_price: '0.0136', stop_direction: 'STOP_DIRECTION_STOP_DOWN' } }
    })
    expect(stop.stopPrice).toBeCloseTo(0.0136, 8)
    expect(stop.limitPrice).toBeCloseTo(0.0134, 8)
    const lim = normalizeOrder({
      order_id: 'l',
      product_id: 'X-USDC',
      side: 'BUY',
      order_type: 'LIMIT',
      status: 'OPEN',
      order_configuration: { limit_limit_gtc: { base_size: '1', limit_price: '2', post_only: true } }
    })
    expect(lim.limitPrice).toBe(2)
    expect(lim.postOnly).toBe(true)
    expect(lim.stopPrice).toBeNull()
  })
})

describe('foresight projections', () => {
  it('derives daily target %, scenario rates and compound values', async () => {
    const f = await import('../src/shared/foresight')
    expect(f.dailyTargetPct({ goalType: 'pct', goalValue: 6 }, 200)).toBe(6)
    expect(f.dailyTargetPct({ goalType: 'amount', goalValue: 12 }, 200)).toBeCloseTo(6, 8)
    expect(f.dailyTargetPct({ goalType: 'amount', goalValue: 12 }, 0)).toBe(0)
    const r = f.scenarioRates(6)
    expect(r.pessimistic).toBeCloseTo(3, 8)
    expect(r.realistic).toBe(6)
    expect(r.optimistic).toBeCloseTo(7.5, 8)
    expect(f.futureValue(100, 6, 30)).toBeCloseTo(100 * Math.pow(1.06, 30), 6)
    const series = f.projectSeries(100, r, 30, new Date('2026-12-29T00:00:00Z'))
    expect(series).toHaveLength(31)
    expect(series[0].realistic).toBe(100)
    expect(series[30].realistic).toBeCloseTo(f.futureValue(100, 6, 30), 6)
    expect(series[30].optimistic).toBeGreaterThan(series[30].realistic)
    expect(series[30].pessimistic).toBeLessThan(series[30].realistic)
    const sum = f.horizonSummary(100, r, 365)
    expect(sum.map((s) => s.scenario)).toEqual(['pessimistic', 'realistic', 'optimistic'])
    expect(sum[1].multiple).toBeCloseTo(Math.pow(1.06, 365), 4)
    expect(f.totalNetGainPct(6, 30)).toBeCloseTo((Math.pow(1.06, 30) - 1) * 100, 6)
  })
  it('compact formats huge compounded values', async () => {
    const f = await import('../src/shared/foresight')
    expect(f.fmtCompactUsd(1234.56)).toBe('$1.23K')
    expect(f.fmtCompactUsd(1_500_000)).toBe('$1.5M')
    expect(f.fmtCompactUsd(2_400_000_000)).toBe('$2.4B')
    expect(f.fmtCompactUsd(1_100_000_000_000)).toBe('$1.1T')
    expect(f.fmtCompactUsd(45.678)).toBe('$45.68')
    expect(f.fmtCompactUsd(null)).toBe('—')
  })
})

describe('version compare', () => {
  it('compares dotted versions', async () => {
    const v = await import('../src/shared/version')
    expect(v.isNewerVersion('0.2.0', '0.1.0')).toBe(true)
    expect(v.isNewerVersion('0.1.0', '0.1.0')).toBe(false)
    expect(v.isNewerVersion('0.1.0', '0.1.1')).toBe(false)
    expect(v.isNewerVersion('v1.10.0', '1.9.9')).toBe(true)
    expect(v.compareVersions('1.2.3', '1.2.3')).toBe(0)
    expect(v.compareVersions('1.2.4', '1.2.3')).toBe(1)
    expect(v.compareVersions('1.2.3', '1.2.4')).toBe(-1)
  })
})

describe('monthly compound goal tracker', () => {
  type Row = import('../src/shared/types').DayHistoryRow
  const row = (date: string, startEquity: number, pnlNet: number, goalValue = 6): Row => ({
    date,
    startEquity,
    equity: startEquity + pnlNet,
    pnlNet,
    pnlPct: (pnlNet / startEquity) * 100,
    goalUsdc: (startEquity * goalValue) / 100,
    status: 'missed',
    goalType: 'pct',
    goalValue,
    trades: 0
  })

  it('overperformance on prior days compensates missed days and keeps the monthly path on track', async () => {
    const g = await import('../src/shared/goal')
    // calendar month Dec 2026 (31 days), tracked from Dec 1, today is day 3 (2 completed days)
    const rows: Row[] = [
      row('2026-12-01', 100, 50), // over (+50 vs goal 10)
      row('2026-12-02', 150, -24) // missed (-33 vs goal 15)
    ]
    const today: Row = { ...row('2026-12-03', 126, 0), equity: 126 }
    const p = g.computeMonthlyProgress([...rows, today], { goalType: 'pct', goalValue: 10 }, '2026-12-03')!
    expect(p.monthKey).toBe('2026-12')
    expect(p.cycleStart).toBe('2026-12-01')
    expect(p.cycleEnd).toBe('2026-12-31')
    expect(p.daysInMonth).toBe(31)
    expect(p.dayOfMonth).toBe(3)
    expect(p.trackedStart).toBe('2026-12-01')
    expect(p.trackedDaysTotal).toBe(31)
    expect(p.completedDays).toBe(2)
    expect(p.remainingDays).toBe(29) // Dec 3..31 inclusive
    expect(p.baseline).toBe(100)
    expect(p.dailyRatePct).toBeCloseTo(10, 8)
    expect(p.paceEquity).toBeCloseTo(100 * Math.pow(1.1, 2), 6) // 121
    expect(p.actualEquity).toBe(126)
    expect(p.surplusUsdc).toBeCloseTo(5, 6)
    expect(p.onTrack).toBe(true)
    expect(p.targetEquity).toBeCloseTo(100 * Math.pow(1.1, 31), 6) // month end
    expect(p.overperformanceUsdc).toBeCloseTo(40, 6)
    expect(p.missedUsdc).toBeCloseTo(-39, 6) // pnl -24 - goal 15
    expect(p.netVsDailyGoalsUsdc).toBeCloseTo(1, 6)
    expect(p.daysOver).toBe(1)
    expect(p.daysMissed).toBe(1)
    expect(p.requiredDailyPct).toBeLessThan(10)
    // live today row
    const pToday = g.computeMonthlyProgress([...rows, { ...row('2026-12-03', 126, 12.6), equity: 138.6 }], { goalType: 'pct', goalValue: 10 }, '2026-12-03')!
    expect(pToday.actualEquity).toBeCloseTo(138.6, 6)
    expect(pToday.surplusUsdc).toBeCloseTo(17.6, 6)
    // missed days without overperformance -> behind pace
    const behind = g.computeMonthlyProgress([row('2026-12-01', 100, -10), row('2026-12-02', 90, 0)], { goalType: 'pct', goalValue: 10 }, '2026-12-02')!
    expect(behind.onTrack).toBe(false)
    expect(behind.surplusUsdc).toBeLessThan(0)
    expect(behind.requiredDailyPct).toBeGreaterThan(10)
  })

  it('aligns to calendar months and only compounds tracked days when history starts mid-month', async () => {
    const g = await import('../src/shared/goal')
    const rows: Row[] = [row('2026-12-15', 100, 0)]
    const p = g.computeMonthlyProgress(rows, { goalType: 'pct', goalValue: 10 }, '2026-12-29')!
    expect(p.cycleStart).toBe('2026-12-01')
    expect(p.cycleEnd).toBe('2026-12-31')
    expect(p.dayOfMonth).toBe(29)
    expect(p.trackedStart).toBe('2026-12-15')
    expect(p.trackedDaysTotal).toBe(17) // Dec 15..31 inclusive
    expect(p.completedDays).toBe(14) // Dec 15..28 completed
    expect(p.remainingDays).toBe(3) // Dec 29..31 inclusive
    expect(p.paceEquity).toBeCloseTo(100 * Math.pow(1.1, 14), 6)
    expect(p.targetEquity).toBeCloseTo(100 * Math.pow(1.1, 17), 6)
  })

  it('rolls over to a new calendar month and handles fixed USDC goals', async () => {
    const g = await import('../src/shared/goal')
    const rows: Row[] = [
      row('2026-12-31', 300, 0), // prior month ignored for January cycle
      row('2027-01-01', 300, 0)
    ]
    const p = g.computeMonthlyProgress(rows, { goalType: 'amount', goalValue: 12 }, '2027-01-01')!
    expect(p.monthKey).toBe('2027-01')
    expect(p.cycleStart).toBe('2027-01-01')
    expect(p.cycleEnd).toBe('2027-01-31')
    expect(p.dayOfMonth).toBe(1)
    expect(p.trackedStart).toBe('2027-01-01')
    expect(p.trackedDaysTotal).toBe(31)
    expect(p.completedDays).toBe(0)
    expect(p.remainingDays).toBe(31)
    expect(p.baseline).toBe(300)
    expect(p.dailyRatePct).toBeCloseTo(4, 8) // 12 / 300
    expect(p.targetEquity).toBeCloseTo(300 * Math.pow(1.04, 31), 6)
    expect(p.onTrack).toBe(true)
  })
})

describe('dust positions', () => {
  const product = {
    product_id: 'HOME-USDC',
    price: '0.01564',
    price_increment: '0.0000001',
    base_increment: '1',
    base_min_size: '1',
    quote_min_size: '1',
    status: 'online',
    product_type: 'SPOT'
  } as ProductInfo
  const products = new Map<string, ProductInfo>([['HOME-USDC', product]])
  const dust = {
    product: 'HOME-USDC',
    base: 'HOME',
    qty: 0.766,
    available: 0.766,
    avgEntry: null,
    mark: 0.01564,
    marketValue: 0.012,
    unrealized: null,
    unrealizedPct: null
  } as PositionView
  const real = { ...dust, qty: 100, available: 100, marketValue: 1.564 } as PositionView
  const fees = { maker: 0.0025, taker: 0.005, tier: 'Intro' }
  const day = {
    date: '2026-12-30',
    startEquity: 200,
    equity: 200,
    realized: 0,
    unrealized: 0,
    fees: 0,
    pnlNet: 0,
    pnlPct: 0,
    goalType: 'pct',
    goalValue: 6,
    goalUsdc: 12,
    goalStatus: 'missed',
    overdrive: false,
    equityFloor: null,
    floorArmed: false,
    floorTriggered: false,
    breakerTriggered: false
  } as DayState
  const candidate = {
    product: 'HOME-USDC',
    price: 0.01564,
    pct24: 10,
    volUsd: 5_000_000,
    spreadBps: 0,
    score: 80,
    flags: [],
    metrics: {},
    proposal: {
      entry: 0.0156,
      stop: 0.015,
      stopLimit: 0.0148,
      takeProfit: 0.016,
      targetNetPct: 2,
      grossNeededPct: 2.5,
      riskReward: 0.5,
      stopRiskPct: 3.8
    },
    reasons: ['test']
  } as unknown as Candidate
  const cappedSettings = mergeSettings({
    policy: {
      ...createDefaultPolicy(),
      caps: { ...createDefaultPolicy().caps, minRiskReward: 0.4, maxPositions: 1 }
    }
  }) as Settings

  it('classifies below-minimum base size and below-minimum notional as dust', () => {
    expect(isDustPosition(dust, product)).toBe(true)
    expect(isDustPosition({ qty: 0.5, mark: 20 }, product)).toBe(true) // qty < base_min_size
    expect(isDustPosition({ qty: 5, mark: 0.1 }, product)).toBe(true) // value $0.50 < quote_min $1
    expect(isDustPosition(real, product)).toBe(false)
    expect(isDustPosition(dust, null)).toBe(false) // unknown product: untradable, not dust logic
    expect(isDustPosition({ ...dust, qty: 0 }, product)).toBe(true)
  })

  it('strategy ignores dust for held-products and the position cap, allowing a fresh entry', () => {
    const strategy = new StrategyEngine()
    const base = {
      settings: cappedSettings,
      fees,
      day,
      openOrders: [],
      candidates: [candidate],
      usdcAvailable: 100,
      equity: 200,
      products,
      pendingKeys: new Set<string>(),
      now: Date.now()
    }
    const withDust = strategy.build({ ...base, positions: [dust] })
    expect(withDust.intents.map((i) => `${i.kind}:${i.product}`)).toContain('entry.new:HOME-USDC')
    expect(withDust.intents.filter((i) => i.kind === 'protect.position')).toHaveLength(0)
    const withReal = strategy.build({ ...base, positions: [real] })
    expect(withReal.intents.filter((i) => i.kind === 'entry.new' && i.product === 'HOME-USDC')).toHaveLength(0)
  })

  it('adaptive swing trail tightens the stop from the average 30s swing', () => {
    const strategy = new StrategyEngine()
    const withStop = {
      ...real,
      mark: 0.01595,
      stopPrice: 0.014,
      stopLimit: 0.0138,
      tpPrice: 0.02,
      trailing: { hwm: 0.016, lastMoveAt: 0 }
    } as PositionView
    const intents = strategy.build({
      settings: cappedSettings,
      fees,
      day,
      openOrders: [],
      candidates: [candidate],
      usdcAvailable: 100,
      equity: 200,
      products,
      pendingKeys: new Set<string>(),
      swingPctByProduct: { 'HOME-USDC': 1.0 },
      now: Date.now() + 60_000,
      positions: [withStop]
    }).intents
    const ratchet = intents.find((i) => i.kind === 'stop.ratchet')
    expect(ratchet).toBeDefined()
    expect(ratchet!.reason).toContain('swing 1.00%/30s ×1.5')
    // Trail = 1.5 × 1.0% = 1.5% (within 1%–2%); stop = floor(0.016 × 0.985) = 0.01576.
    expect(Number(ratchet!.params.stopPrice)).toBe(0.01576)
  })

  it('strategy restores protection for an unprotected real position', () => {
    const strategy = new StrategyEngine()
    const unprotected = { ...real, stopPrice: null, stopLimit: null, tpPrice: null }
    const intents = strategy.build({
      settings: cappedSettings,
      fees,
      day,
      openOrders: [],
      candidates: [candidate],
      usdcAvailable: 100,
      equity: 200,
      products,
      pendingKeys: new Set<string>(),
      now: Date.now(),
      positions: [unprotected]
    }).intents
    const protect = intents.find((i) => i.kind === 'protect.position')
    expect(protect).toBeDefined()
    expect(protect!.product).toBe('HOME-USDC')
    expect(Number(protect!.params.stopPrice)).toBeLessThan(real.mark!)
    expect(Number(protect!.params.takeProfitPrice)).toBeGreaterThan(real.mark!)
  })

  it('risk allows entry.new over dust (and adding to dust) but still blocks a real holding', () => {
    const risk = new RiskService()
    const intent = {
      kind: 'entry.new' as const,
      product: 'HOME-USDC',
      params: { baseSize: 100, limitPrice: 0.0156, takeProfitPrice: 0.016, stopTriggerPrice: 0.015 },
      reason: 'test',
      summary: 'test'
    }
    const ctx = {
      settings: cappedSettings,
      fees,
      usdcAvailable: 100,
      equity: 200,
      products,
      openOrders: [],
      positions: [dust]
    }
    expect(risk.validate(intent, ctx).decision).toBe('approval')
    expect(risk.validate({ ...intent, kind: 'position.add' }, ctx).decision).toBe('approval')
    expect(risk.validate(intent, { ...ctx, positions: [real] })).toMatchObject({
      decision: 'forbidden',
      reasons: expect.arrayContaining(['already holding position'])
    })
    // Dust does not consume a maxPositions slot; a real position does (cap = 1)
    const otherReal = { ...real, product: 'SOL-USDC', base: 'SOL' }
    const products2 = new Map(products)
    products2.set('SOL-USDC', { ...product, product_id: 'SOL-USDC' })
    expect(risk.validate(intent, { ...ctx, positions: [dust, otherReal], products: products2 })).toMatchObject({
      decision: 'forbidden',
      reasons: expect.arrayContaining(['max positions reached'])
    })
    expect(risk.validate(intent, { ...ctx, positions: [dust, { ...otherReal, qty: 0 }], products: products2 }).decision).toBe(
      'approval'
    )
  })

  it('trails with ATR(1h) clamped and applies a fee-aware break-even floor only above entry', () => {
    const strategy = new StrategyEngine()
    const settings = mergeSettings({
      policy: { ...createDefaultPolicy(), caps: { ...createDefaultPolicy().caps, trailThrottleSec: 0 } }
    }) as Settings
    const nearProd = {
      ...product,
      product_id: 'NEAR-USDC',
      price_increment: '0.0001',
      base_increment: '0.001',
      base_min_size: '0.001'
    } as ProductInfo
    const nearProducts = new Map(products)
    nearProducts.set('NEAR-USDC', nearProd)
    const nearCandidate = {
      ...candidate,
      product: 'NEAR-USDC',
      metrics: { atrPct1h: 2.14 }
    } as unknown as Candidate
    const build = (pos: PositionView, atrPct1h = 2.14) =>
      strategy.build({
        settings,
        fees,
        day,
        positions: [pos],
        openOrders: [],
        candidates: [{ ...nearCandidate, metrics: { atrPct1h } } as Candidate],
        usdcAvailable: 0,
        equity: 200,
        products: nearProducts,
        pendingKeys: new Set<string>(),
        now: Date.now()
      })

    // 1.5 × ATR1h 2.14% = 3.21% trail from the HWM; 1.5% limit gap is preserved.
    const nearPos = {
      ...real,
      product: 'NEAR-USDC',
      base: 'NEAR',
      qty: 42.045,
      available: 42.045,
      avgEntry: 2.4648,
      mark: 2.51,
      stopPrice: 2.3419,
      stopLimit: null,
      tpPrice: 2.5663,
      trailing: { hwm: 2.5455434782608695, trailPct: 0.08, lastMoveAt: 0 }
    } as PositionView
    const nearOut = build(nearPos)
    const nearIntent = nearOut.intents.find((i) => i.kind === 'stop.ratchet')
    expect(nearIntent?.params.stopPrice).toBe(2.4638)
    expect(nearIntent?.params.limitPrice).toBe(2.4268)
    expect(nearIntent?.reason).toContain('1.5× ATR1h 2.14%')

    // Once the trail would rise above entry, it must clear the fee-inclusive break-even price.
    const beOut = build(
      {
        ...nearPos,
        qty: 10,
        available: 10,
        avgEntry: 1,
        mark: 1.025,
        stopPrice: 0.95,
        tpPrice: null,
        trailing: { hwm: 1.021, trailPct: 0.02, lastMoveAt: 0 }
      },
      0.5 // clamped to the 2% trail floor
    )
    const beIntent = beOut.intents.find((i) => i.kind === 'stop.ratchet')
    expect(beIntent?.params.stopPrice).toBe(1.0076) // ceil(1 × 1.0025 / 0.995) at 0.0001 tick

    // Never propose a stop at or above the current mark.
    const aboveMark = build(
      {
        ...nearPos,
        qty: 10,
        available: 10,
        avgEntry: 1,
        mark: 1,
        stopPrice: 0.9,
        tpPrice: null,
        trailing: { hwm: 1.021, trailPct: 0.02, lastMoveAt: 0 }
      },
      0.5
    )
    expect(aboveMark.intents.some((i) => i.kind === 'stop.ratchet')).toBe(false)
  })

  it('ratchets take-profit up with mark and validates tp.set above market', () => {
    const strategy = new StrategyEngine()
    const settings = mergeSettings({
      policy: {
        ...createDefaultPolicy(),
        caps: { ...createDefaultPolicy().caps, tpTrailPct: 0.01, trailThrottleSec: 0 }
      }
    }) as Settings
    const pos = {
      ...real,
      qty: 100,
      avgEntry: 1,
      mark: 1.015,
      stopPrice: 0.8,
      tpPrice: 1.02,
      trailing: { hwm: 1.015, lastMoveAt: Date.now(), trailPct: 0.08 }
    } as PositionView
    const out = strategy.build({
      settings,
      fees,
      day,
      positions: [pos],
      openOrders: [],
      candidates: [],
      usdcAvailable: 100,
      equity: 200,
      products,
      pendingKeys: new Set<string>(),
      now: Date.now()
    })
    const tpIntent = out.intents.find((i) => i.kind === 'tp.set' && i.product === 'HOME-USDC')
    expect(tpIntent).toBeTruthy()
    expect(Number(tpIntent!.params.takeProfitPrice)).toBeGreaterThan(1.02)
    expect(Number(tpIntent!.params.takeProfitPrice)).toBeGreaterThan(1.015)

    const risk = new RiskService()
    const ctx = { settings, fees, usdcAvailable: 100, equity: 200, products, openOrders: [], positions: [pos] }
    expect(risk.validate(tpIntent!, ctx).decision).toBe('auto')
    expect(
      risk.validate({ ...tpIntent!, params: { takeProfitPrice: 1.0 } }, ctx).decision
    ).toBe('forbidden') // below mark
    expect(
      risk.validate({ ...tpIntent!, params: { takeProfitPrice: 1.01501005 } }, ctx).decision
    ).toBe('forbidden') // off price increment
    expect(
      risk.validate({ ...tpIntent!, params: { takeProfitPrice: 1.019 } }, ctx).decision
    ).toBe('approval') // lowering TP requires approval
  })

  it('routes low-R:R high-volatility candidates through a capped aggressive sleeve', () => {
    const strategy = new StrategyEngine()
    const basePolicy = createDefaultPolicy()
    const hvSettings = mergeSettings({
      policy: {
        ...basePolicy,
        caps: {
          ...basePolicy.caps,
          minRiskReward: 1.4,
          minScore: 60,
          maxPositions: 12,
          maxPositionPct: 50,
          highVolSharePct: 10,
          highVolMinRR: 0.7,
          highVolAtrPct: 3,
          highVolScoreMin: 85
        }
      }
    }) as Settings
    const hvCandidate = {
      ...candidate,
      score: 92,
      flags: ['low-rr'],
      metrics: { atrPct4h: 3.5 },
      proposal: { ...candidate.proposal, riskReward: 0.8 }
    } as unknown as Candidate
    const productsWithSol = new Map(products)
    productsWithSol.set('SOL-USDC', { ...product, product_id: 'SOL-USDC' })
    const inputBase = {
      fees,
      day: { ...day, startEquity: 100, equity: 100, goalUsdc: 6 },
      positions: [],
      openOrders: [],
      candidates: [hvCandidate],
      usdcAvailable: 100,
      equity: 100,
      products,
      pendingKeys: new Set<string>(),
      now: Date.now()
    }
    // Risk-parity rule: with zero normal R:R positions there is no high-risk risk budget.
    expect(strategy.build({ ...inputBase, settings: hvSettings }).intents).toHaveLength(0)
    const regularPos = {
      ...real,
      product: 'SOL-USDC',
      base: 'SOL',
      qty: 10,
      mark: 1,
      marketValue: 10,
      stopPrice: 0.9, // $1 stop risk
      sleeve: 'standard' as const
    }
    const out = strategy.build({ ...inputBase, settings: hvSettings, products: productsWithSol, positions: [regularPos] })
    const intent = out.intents.find((i) => i.kind === 'entry.new' && i.product === 'HOME-USDC')
    expect(intent).toBeTruthy()
    expect(intent!.meta?.sleeve).toBe('highVol')
    expect(Number(intent!.params.orderUsdc)).toBeLessThanOrEqual(7.5 + 1e-9) // (100 − 10% risky bucket) / 12 slots, not 50%
    // Sized so the risky entry's stop risk cannot exceed the normal position's $1 risk budget.
    const orderRisk = Number(intent!.params.baseSize) * (Number(intent!.params.limitPrice) - Number(intent!.params.stopTriggerPrice))
    expect(orderRisk).toBeLessThanOrEqual(1 + 1e-9)
    // The enforced risk uses the stop-limit price plus both fees, so it stays within the normal
    // position's own fee/limit-gap-aware risk budget (not merely the trigger-notional $1).
    const feeAwareOrderRisk =
      Number(intent!.params.baseSize) *
      entryRiskPerUnit(Number(intent!.params.limitPrice), Number(intent!.params.stopLimitPrice), fees)
    expect(feeAwareOrderRisk).toBeLessThanOrEqual(1.1794)

    // Sleeve disabled -> the same low-R:R candidate is blocked.
    const offSettings = mergeSettings({
      policy: { ...hvSettings.policy, caps: { ...hvSettings.policy.caps, highVolSharePct: 0 } }
    }) as Settings
    expect(
      strategy.build({ ...inputBase, settings: offSettings, products: productsWithSol, positions: [regularPos] }).intents.filter(
        (i) => i.kind === 'entry.new'
      )
    ).toHaveLength(0)

    // Sleeve already full -> aggressive candidate is blocked.
    const solPos = {
      ...real,
      product: 'SOL-USDC',
      base: 'SOL',
      qty: 10,
      mark: 1,
      marketValue: 10,
      sleeve: 'highVol' as const
    }
    const fullOut = strategy.build({
      ...inputBase,
      settings: hvSettings,
      products: productsWithSol,
      positions: [regularPos, solPos]
    })
    expect(fullOut.intents.filter((i) => i.kind === 'entry.new')).toHaveLength(0)

    // Risk service enforces the same rule on any high-risk entry (even manually approved).
    const risk = new RiskService()
    const riskCtx = {
      settings: hvSettings,
      fees,
      usdcAvailable: 100,
      equity: 100,
      products: productsWithSol,
      openOrders: [],
      positions: [] as PositionView[]
    }
    const hvIntent = {
      kind: 'entry.new' as const,
      product: 'HOME-USDC',
      params: { baseSize: 640, limitPrice: 0.0156, takeProfitPrice: 0.016, stopTriggerPrice: 0.015 },
      reason: 'test',
      summary: 'test',
      meta: { sleeve: 'highVol' }
    }
    expect(risk.validate(hvIntent, riskCtx).decision).toBe('forbidden')
    expect(risk.validate(hvIntent, { ...riskCtx, positions: [regularPos] }).decision).toBe('approval')
    expect(
      risk.validate(hvIntent, {
        ...riskCtx,
        positions: [{ ...regularPos, stopPrice: 0.999 }] // only $0.01 risk budget
      }).decision
    ).toBe('forbidden')
  })

  it('cooldown blocks new entries while stop and take-profit ratchets continue', () => {
    const strategy = new StrategyEngine()
    const settings = mergeSettings({
      policy: {
        ...createDefaultPolicy(),
        caps: { ...createDefaultPolicy().caps, minRiskReward: 0.4, minScore: 50, maxPositions: 5, trailThrottleSec: 0 }
      }
    }) as Settings
    const products2 = new Map(products)
    products2.set('SOL-USDC', { ...product, product_id: 'SOL-USDC' })
    const pos = {
      ...real,
      product: 'SOL-USDC',
      base: 'SOL',
      qty: 100,
      avgEntry: 1,
      mark: 1.015,
      marketValue: 101.5,
      stopPrice: 0.8,
      tpPrice: 1.02,
      trailing: { hwm: 1.0, trailPct: 0.08 }
    } as PositionView
    const out = strategy.build({
      settings,
      fees,
      day,
      positions: [pos],
      openOrders: [],
      candidates: [candidate],
      usdcAvailable: 100,
      equity: 200,
      products: products2,
      pendingKeys: new Set<string>(),
      cooldownUntil: Date.now() + 3_600_000,
      now: Date.now()
    })
    expect(out.intents.some((i) => i.kind === 'entry.new')).toBe(false)
    expect(out.intents.some((i) => i.kind === 'stop.ratchet')).toBe(true)
    expect(out.intents.some((i) => i.kind === 'tp.set')).toBe(true)
  })

  it('overdrive floor breach is independent of the daily breaker, aligns exit size and skips untradable positions', () => {
    const strategy = new StrategyEngine()
    const settings = createDefaultSettings() as Settings
    const pos = {
      ...real,
      qty: 100.766,
      available: 100.766,
      mark: 0.01564,
      marketValue: 100.766 * 0.01564,
      stopPrice: 0.014,
      sleeve: 'standard' as const
    } as PositionView
    const untradable = { ...real, product: 'ICNT-USDC', base: 'ICNT', qty: 7.656 } as PositionView
    const out = strategy.build({
      settings,
      fees,
      day: {
        ...day,
        overdrive: true,
        equity: 199,
        equityFloor: 200,
        floorArmed: true,
        floorTriggered: false,
        breakerTriggered: true // daily breaker already fired — floor must still trigger
      },
      positions: [pos, untradable],
      openOrders: [],
      candidates: [],
      usdcAvailable: 0,
      equity: 199,
      products,
      pendingKeys: new Set<string>(),
      now: Date.now()
    })
    expect(out.floorBreach).toBe(true)
    const exits = out.intents.filter((i) => i.kind === 'exit.toUsdc')
    expect(exits.map((i) => i.product)).toEqual(['HOME-USDC']) // untradable ICNT skipped, not emitted as forbidden
    expect(exits[0].params.baseSize).toBe(100) // floored to base_increment 1

    // Once the floor has triggered, new entries stay halted for the rest of the day.
    const halted = strategy.build({
      settings: { ...settings, policy: { ...settings.policy, caps: { ...settings.policy.caps, maxPositions: 5 } } },
      fees,
      day: { ...day, overdrive: true, equityFloor: 200, floorArmed: false, floorTriggered: true },
      positions: [],
      openOrders: [],
      candidates: [candidate],
      usdcAvailable: 100,
      equity: 199,
      products,
      pendingKeys: new Set<string>(),
      now: Date.now()
    })
    expect(halted.intents.filter((i) => i.kind === 'entry.new')).toHaveLength(0)
  })

  it('risk forbids new entries once the overdrive floor has triggered', () => {
    const risk = new RiskService()
    const intent = {
      kind: 'entry.new' as const,
      product: 'HOME-USDC',
      params: { baseSize: 100, limitPrice: 0.0156, takeProfitPrice: 0.016, stopTriggerPrice: 0.015 },
      reason: 'test',
      summary: 'test'
    }
    const ctx = {
      settings: cappedSettings,
      fees,
      usdcAvailable: 100,
      equity: 200,
      products,
      openOrders: [],
      positions: [],
      floorTriggered: true
    }
    expect(risk.validate(intent, ctx)).toMatchObject({
      decision: 'forbidden',
      reasons: expect.arrayContaining(['overdrive floor triggered — trading paused for the rest of the day'])
    })
  })

  it('risk rejects entries when the product itself is in market risk-off', () => {
    const risk = new RiskService()
    const ctx = {
      settings: cappedSettings,
      fees,
      usdcAvailable: 100,
      equity: 200,
      products,
      openOrders: [],
      positions: [],
      riskOffProducts: new Set(['HOME-USDC'])
    }
    const intent = {
      kind: 'entry.new' as const,
      product: 'HOME-USDC',
      params: { baseSize: 100, limitPrice: 0.0156, takeProfitPrice: 0.016, stopTriggerPrice: 0.015 },
      reason: 'test',
      summary: 'test'
    }
    expect(risk.validate(intent, ctx)).toMatchObject({
      decision: 'forbidden',
      reasons: expect.arrayContaining(['market risk-off: HOME-USDC below its 1h EMA50'])
    })
  })

  it('risk allows entries in a product that is not risk-off even when another product is', () => {
    const risk = new RiskService()
    const intent = {
      kind: 'entry.new' as const,
      product: 'HOME-USDC',
      params: { baseSize: 100, limitPrice: 0.0156, takeProfitPrice: 0.016, stopTriggerPrice: 0.015 },
      reason: 'test',
      summary: 'test'
    }
    const res = risk.validate(intent, {
      settings: cappedSettings,
      fees,
      usdcAvailable: 100,
      equity: 200,
      products,
      openOrders: [],
      positions: [],
      riskOffProducts: new Set(['OTHER-USDC'])
    })
    expect(res.decision).not.toBe('forbidden')
  })
})

describe('day display status', () => {
  it('shows today as pending while its goal is still open, but keeps past misses red', () => {
    expect(dayDisplayStatus('2026-12-29', 'missed', '2026-12-29')).toBe('pending')
    expect(dayDisplayStatus('2026-12-29', 'hit', '2026-12-29')).toBe('hit')
    expect(dayDisplayStatus('2026-12-29', 'over', '2026-12-29')).toBe('over')
    expect(dayDisplayStatus('2026-12-28', 'missed', '2026-12-29')).toBe('missed')
    expect(dayDisplayStatus('2026-12-29', 'missed', '2026-12-30')).toBe('missed')
  })
  it('only breaches the protective floor when armed, untriggered, and equity is below the fee-inclusive floor', () => {
    const base = { equity: 90, equityFloor: 100, floorArmed: true, floorTriggered: false }
    expect(isProtectiveFloorBreached(base)).toBe(true)
    expect(isProtectiveFloorBreached({ ...base, floorArmed: false })).toBe(false)
    expect(isProtectiveFloorBreached({ ...base, floorTriggered: true })).toBe(false)
    expect(isProtectiveFloorBreached({ ...base, equity: 100 })).toBe(false)
    expect(isProtectiveFloorBreached({ ...base, equityFloor: null })).toBe(false)
  })
})

describe('position sizing and winner extension', () => {
  const product = {
    product_id: 'HOME-USDC',
    price: '0.01564',
    price_increment: '0.0000001',
    base_increment: '1',
    base_min_size: '1',
    quote_min_size: '1',
    status: 'online',
    product_type: 'SPOT'
  } as ProductInfo
  const products = new Map<string, ProductInfo>([['HOME-USDC', product]])
  const fees = { maker: 0.0025, taker: 0.005, tier: 'Intro' }
  const day = {
    date: '2026-12-31',
    startEquity: 200,
    equity: 200,
    realized: 0,
    unrealized: 0,
    fees: 0,
    pnlNet: 0,
    pnlPct: 0,
    goalType: 'pct',
    goalValue: 6,
    goalUsdc: 12,
    goalStatus: 'missed',
    overdrive: false,
    equityFloor: null,
    floorArmed: false,
    floorTriggered: false,
    breakerTriggered: false
  } as DayState
  const candidate = {
    product: 'HOME-USDC',
    price: 0.01564,
    pct24: 10,
    volUsd: 5_000_000,
    spreadBps: 0,
    score: 80,
    flags: [],
    metrics: {},
    proposal: {
      entry: 0.0156,
      stop: 0.015,
      stopLimit: 0.0148,
      takeProfit: 0.016,
      targetNetPct: 2,
      grossNeededPct: 2.5,
      riskReward: 0.5,
      stopRiskPct: 3.8
    },
    reasons: ['test']
  } as unknown as Candidate
  const baseSettings = (over: Partial<Settings['policy']['caps']> = {}) =>
    mergeSettings({
      policy: {
        ...createDefaultPolicy(),
        caps: {
          ...createDefaultPolicy().caps,
          minRiskReward: 0.4,
          minScore: 60,
          maxPositions: 12,
          maxPositionPct: 50,
          highVolSharePct: 10,
          ...over
        }
      }
    }) as Settings
  const pos = {
    product: 'HOME-USDC',
    base: 'HOME',
    qty: 100,
    available: 100,
    avgEntry: 0.01,
    mark: 0.01564,
    marketValue: 1.564,
    unrealized: 0.564,
    unrealizedPct: 56.4,
    stopPrice: 0.0145,
    tpPrice: 0.02,
    trailing: { hwm: 0.01564, lastMoveAt: 0 }
  } as PositionView
  const cycleMs = 5 * 60_000
  const risingSamples = (now: number) => [
    { ts: now - 2 * cycleMs, price: 0.015 },
    { ts: now - cycleMs, price: 0.0153 },
    { ts: now, price: 0.01564 }
  ]

  it('sizes a new position as (equity - risky bucket) / max positions, capped by max % and cash', () => {
    const strategy = new StrategyEngine()
    const build = (settings: Settings, usdcAvailable = 1000, equity = 120) =>
      strategy.build({
        settings,
        fees,
        day: { ...day, equity },
        positions: [],
        openOrders: [],
        candidates: [candidate],
        usdcAvailable,
        equity,
        products,
        pendingKeys: new Set<string>(),
        now: Date.now()
      })
    // equity 120, risky bucket 10% = 12, normal equity 108 / 12 slots = 9
    const out12 = build(baseSettings({ maxPositions: 12 }))
    const entry12 = out12.intents.find((i) => i.kind === 'entry.new')
    expect(entry12).toBeTruthy()
    expect(Number(entry12!.params.orderUsdc)).toBeLessThanOrEqual(9 + 1e-9)
    expect(Number(entry12!.params.orderUsdc)).toBeGreaterThan(8)

    // maxPositions 2 -> (108)/2 = 54, still under 50% of equity (60)
    const out2 = build(baseSettings({ maxPositions: 2 }))
    const entry2 = out2.intents.find((i) => i.kind === 'entry.new')
    expect(entry2).toBeTruthy()
    expect(Number(entry2!.params.orderUsdc)).toBeLessThanOrEqual(54 + 1e-9)
    expect(Number(entry2!.params.orderUsdc)).toBeGreaterThan(53)

    // maxPositionPct is still a hard ceiling: 5% of 120 = 6 < 9 slot cap
    const outTight = build(baseSettings({ maxPositions: 12, maxPositionPct: 5 }))
    const entryTight = outTight.intents.find((i) => i.kind === 'entry.new')
    expect(entryTight).toBeTruthy()
    expect(Number(entryTight!.params.orderUsdc)).toBeLessThanOrEqual(6 + 1e-9)

    // available cash caps the entry too
    const outCash = build(baseSettings({ maxPositions: 12 }), 5)
    const entryCash = outCash.intents.find((i) => i.kind === 'entry.new')
    expect(entryCash).toBeTruthy()
    expect(Number(entryCash!.params.orderUsdc)).toBeLessThanOrEqual(5 + 1e-9)
  })

  it('extends a winning position in chunks when mark trend rises over recent cycles', () => {
    const strategy = new StrategyEngine()
    const now = Date.now()
    const build = (over: Record<string, any> = {}) =>
      strategy.build({
        settings: baseSettings(),
        fees,
        day,
        positions: [pos],
        openOrders: [],
        candidates: [],
        usdcAvailable: 100,
        equity: 200,
        products,
        pendingKeys: new Set<string>(),
        markSamplesByProduct: { 'HOME-USDC': risingSamples(now) },
        now,
        ...over
      })

    const out = build()
    const add = out.intents.find((i) => i.kind === 'position.add')
    expect(add).toBeTruthy()
    expect(add!.product).toBe('HOME-USDC')
    // Chunk ≤ one slot = (200 - 20) / 12 = 15 USDC, and keeps TP/SL attached to the add.
    expect(Number(add!.params.orderUsdc)).toBeLessThanOrEqual(15 + 1e-9)
    expect(Number(add!.params.orderUsdc)).toBeGreaterThan(14)
    expect(Number(add!.params.takeProfitPrice)).toBe(0.02)
    expect(Number(add!.params.stopTriggerPrice)).toBe(0.0145)
    expect(add!.reason).toContain('Add to winner')
    expect(add!.meta?.addToWinner).toBe(true)

    // Flat or falling marks do not trigger widening.
    const flat = [{ ts: now - 2 * cycleMs, price: 0.01564 }, { ts: now - cycleMs, price: 0.01564 }, { ts: now, price: 0.01564 }]
    expect(build({ markSamplesByProduct: { 'HOME-USDC': flat } }).intents.some((i) => i.kind === 'position.add')).toBe(false)
    const falling = [{ ts: now - 2 * cycleMs, price: 0.01564 }, { ts: now - cycleMs, price: 0.0153 }, { ts: now, price: 0.015 }]
    expect(build({ markSamplesByProduct: { 'HOME-USDC': falling } }).intents.some((i) => i.kind === 'position.add')).toBe(false)
    expect(build({ markSamplesByProduct: {} }).intents.some((i) => i.kind === 'position.add')).toBe(false)

    // Losing positions are not extended, even while their mark rises.
    expect(
      build({ positions: [{ ...pos, avgEntry: 0.02 }] }).intents.some((i) => i.kind === 'position.add')
    ).toBe(false)

    // Already at/above maxPositionPct of equity: no room left to widen.
    const atCap = { ...pos, qty: 7000, marketValue: 7000 * 0.01564, avgEntry: 0.01 }
    expect(build({ positions: [atCap] }).intents.some((i) => i.kind === 'position.add')).toBe(false)

    // Remaining room below one slot caps the chunk to the room (200*50% = 100 cap; value 90 -> 10).
    const nearCap = { ...pos, qty: 5754, marketValue: 90, avgEntry: 0.01 }
    const roomAdd = build({ positions: [nearCap] }).intents.find((i) => i.kind === 'position.add')
    expect(roomAdd).toBeTruthy()
    expect(Number(roomAdd!.params.orderUsdc)).toBeLessThanOrEqual(10 + 1e-9)

    // Open BUY already in flight blocks another add for the same product.
    const openBuy = {
      orderId: 'buy-1',
      productId: 'HOME-USDC',
      side: 'BUY',
      type: 'LIMIT',
      status: 'OPEN',
      baseSize: 100,
      limitPrice: 0.0156
    }
    expect(build({ openOrders: [openBuy] }).intents.some((i) => i.kind === 'position.add')).toBe(false)
  })

  it('risk enforces maxPositionPct on new entries and additions', () => {
    const risk = new RiskService()
    const settings = baseSettings({ maxPositionPct: 10 })
    const intent = {
      kind: 'position.add' as const,
      product: 'HOME-USDC',
      params: { baseSize: 100, limitPrice: 0.0156, takeProfitPrice: 0.016, stopTriggerPrice: 0.015 },
      reason: 'test',
      summary: 'test'
    }
    const ctx = {
      settings,
      fees,
      usdcAvailable: 100,
      equity: 100,
      products,
      openOrders: [],
      positions: [{ ...pos, qty: 600, marketValue: 600 * 0.01564 }] // value ~9.38 of 10 cap
    }
    expect(risk.validate(intent, ctx)).toMatchObject({
      decision: 'forbidden',
      reasons: expect.arrayContaining([expect.stringContaining('exceeds 10% of equity per position')])
    })
    // Same add fits when the existing position leaves enough room under the cap.
    expect(
      risk.validate(intent, {
        ...ctx,
        positions: [{ ...pos, qty: 531, marketValue: 531 * 0.01564 }] // value ~8.30 of 10 cap
      }).decision
    ).not.toBe('forbidden')
    // New entries above max % of equity are rejected too.
    expect(
      risk.validate(
        {
          kind: 'entry.new',
          product: 'HOME-USDC',
          params: { baseSize: 1000, limitPrice: 0.0156, takeProfitPrice: 0.016, stopTriggerPrice: 0.015 },
          reason: 'test',
          summary: 'test'
        },
        { ...ctx, positions: [] }
      ).decision
    ).toBe('forbidden')
  })

  it('detects rising marks over cycles from samples', () => {
    const now = 10_000_000
    expect(isTrendRisingOverCycles(risingSamples(now), now, 5)).toBe(true)
    expect(
      isTrendRisingOverCycles(
        [
          { ts: now - 10 * 60_000, price: 1 },
          { ts: now - 5 * 60_000, price: 1 },
          { ts: now, price: 1 }
        ],
        now,
        5
      )
    ).toBe(false)
    expect(
      isTrendRisingOverCycles(
        [
          { ts: now - 10 * 60_000, price: 1 },
          { ts: now - 5 * 60_000, price: 2 },
          { ts: now, price: 3 }
        ],
        now,
        5
      )
    ).toBe(true)
    expect(isTrendRisingOverCycles([{ ts: now, price: 1 }], now, 5)).toBe(false)
    expect(isTrendRisingOverCycles([], now, 5)).toBe(false)
    // Stale samples from long ago cannot fake an uptrend.
    expect(
      isTrendRisingOverCycles(
        [
          { ts: now - 40 * 60_000, price: 1 },
          { ts: now - 35 * 60_000, price: 2 },
          { ts: now - 30 * 60_000, price: 3 }
        ],
        now,
        5
      )
    ).toBe(false)
  })
})
