import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileStrategyModule, staticValidateStrategyCode, stripCodeFences } from '../src/main/services/strategy-sandbox'
import { createDefaultSettings } from '../src/shared/defaults'
import type { DayState } from '../src/shared/types'
import type { StrategyInput } from '../src/main/services/strategy'
import { evaluateEligibility, type StrategyMetrics } from '../src/shared/strategies'
import {
  BUILTIN_ID,
  codePathFor,
  readBench,
  readCode,
  readRegistry,
  writeRegistry,
  writeStrategyBench,
  writeStrategyCode
} from '../src/main/services/strategy-store'
import { StrategyRuntime } from '../src/main/services/strategy-runtime'

function inputFixture(): StrategyInput {
  const day: DayState = {
    date: '2027-01-01',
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
  }
  return {
    settings: createDefaultSettings(),
    fees: { maker: 0.0025, taker: 0.005 },
    day,
    positions: [],
    openOrders: [],
    candidates: [],
    usdcAvailable: 200,
    equity: 200,
    products: new Map(),
    pendingKeys: new Set(),
    now: 1798761600000
  }
}

function metrics(over: Partial<StrategyMetrics> = {}): StrategyMetrics {
  return {
    days: 30,
    hits: 10,
    hitRate: 10 / 30,
    totalReturnPct: 20,
    avgDayPct: 0.5,
    medianDayPct: 0.4,
    worstDayPct: -5,
    bestDayPct: 8,
    maxDrawdownPct: 20,
    totalTrades: 100,
    totalFees: 12,
    objective: 1000,
    ...over
  }
}

const VALID_CODE = `module.exports = {
  meta: { name: 'test-pass', description: 'returns base unchanged' },
  scanTopN: 24,
  decide(input, lib, base) {
    return { ...base, intents: [...base.intents] };
  }
};`

const TWEAK_CODE = `module.exports = {
  meta: { name: 'no-trades', description: 'drops base intents' },
  settingsPatch: { policy: { caps: { minScore: 75 } } },
  decide(input, lib, base) {
    return { intents: [], trailing: {}, overdrive: base.overdrive, breaker: false, floorBreach: false };
  }
};`

describe('strategy sandbox', () => {
  it('strips fences and rejects forbidden host/non-deterministic APIs', () => {
    expect(stripCodeFences('```js\n' + VALID_CODE + '\n```')).toContain('module.exports')
    expect(staticValidateStrategyCode(VALID_CODE)).toBeNull()
    expect(staticValidateStrategyCode('const fs = require("fs"); module.exports={decide(){}}')).toMatch(/require/)
    expect(staticValidateStrategyCode('module.exports={decide(){ return Math.random() }}')).toMatch(/Math.random/)
    expect(staticValidateStrategyCode('module.exports={decide(){ return Date.now() }}')).toMatch(/Date.now/)
    expect(staticValidateStrategyCode('module.exports={decide(){ return process.env }}')).toMatch(/process/)
    expect(staticValidateStrategyCode('module.exports={decide(){ return fetch("x") }}')).toMatch(/fetch/)
    expect(staticValidateStrategyCode('// require("fs") is banned\nmodule.exports={decide(){return {intents:[]}}}')).toBeNull()
  })

  it('compiles a valid module and runs decide(input, lib, base) in the sandbox', () => {
    const compiled = compileStrategyModule(VALID_CODE)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    expect(compiled.summary.meta.name).toBe('test-pass')
    expect(compiled.summary.scanTopN).toBe(24)
    const out = compiled.strategy.build(inputFixture())
    expect(out).toMatchObject({ intents: [], overdrive: false, breaker: false, floorBreach: false })
    expect(compiled.strategy.scanTopN).toBe(24)
  })

  it('sanitizes settingsPatch and validates output shape', () => {
    const compiled = compileStrategyModule(TWEAK_CODE)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    expect(compiled.summary.settingsPatch?.policy?.caps?.minScore).toBe(75)
    const out = compiled.strategy.build(inputFixture())
    expect(out.intents).toEqual([])
    const bad = compileStrategyModule(`module.exports={meta:{name:'x'},decide(){return {nope:true}}}`)
    expect(bad.ok).toBe(true)
    if (bad.ok) expect(() => bad.strategy.build(inputFixture())).toThrow(/intents must be an array|unrecognized object/)
    const badIntent = compileStrategyModule(`module.exports={meta:{name:'x'},decide(){return {intents:[{kind:'evil.hack'}]}}}`)
    expect(badIntent.ok).toBe(true)
    if (badIntent.ok) expect(() => badIntent.strategy.build(inputFixture())).toThrow(/unsupported intent kind/)
    const throwing = compileStrategyModule(`module.exports={meta:{name:'x'},decide(){throw new Error('boom')}}`)
    expect(throwing.ok).toBe(true)
    if (throwing.ok) expect(() => throwing.strategy.build(inputFixture())).toThrow(/boom/)
    expect(compileStrategyModule('module.exports = { meta: {} }').ok).toBe(false)
    expect(compileStrategyModule('this is not js').ok).toBe(false)
  })
})

describe('strategy activation gate', () => {
  it('requires objective improvement, drawdown tolerance and not-worse holdout', () => {
    const active = metrics()
    expect(evaluateEligibility(metrics({ objective: 1000.005 }), active).eligible).toBe(false)
    const better = evaluateEligibility(metrics({ objective: 1001 }), active)
    expect(better.eligible).toBe(true)
    expect(better.reasons).toEqual([])
    const worseDd = evaluateEligibility(metrics({ objective: 1001, maxDrawdownPct: 23 }), active)
    expect(worseDd.eligible).toBe(false)
    expect(worseDd.reasons.join(' ')).toMatch(/drawdown/i)
    const worseHoldout = evaluateEligibility(metrics({ objective: 1001 }), active, {
      candidateHoldout: metrics({ objective: 50, totalReturnPct: 1, hits: 1, days: 5 }),
      activeHoldout: metrics({ objective: 60, totalReturnPct: 3, hits: 2, days: 5 })
    })
    expect(worseHoldout.eligible).toBe(false)
    expect(worseHoldout.reasons.join(' ')).toMatch(/Holdout/)
    expect(evaluateEligibility(metrics({ objective: 1001 }), null).eligible).toBe(false)
  })

  it('rejects a candidate that is not profitable over the window', () => {
    const active = metrics({ totalReturnPct: -98, objective: -3000 })
    const res = evaluateEligibility(metrics({ objective: 1001, totalReturnPct: -5 }), active)
    expect(res.eligible).toBe(false)
    expect(res.reasons.join(' ')).toMatch(/not profitable/i)
    const ok = evaluateEligibility(metrics({ objective: 1001, totalReturnPct: 39.1 }), active)
    expect(ok.eligible).toBe(true)
  })
})

describe('strategy store + runtime activation', () => {
  it('stores code/bench/registry and allows activating only eligible candidates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strategies-'))
    try {
      mkdirSync(join(dir, 'code'), { recursive: true })
      mkdirSync(join(dir, 'bench'), { recursive: true })
      const codeRel = writeStrategyCode(dir, '2027-01-01-demo', VALID_CODE)
      expect(codeRel).toBe(codePathFor('2027-01-01-demo'))
      const bench = {
        meta: {
          id: '2027-01-01-demo',
          name: 'demo',
          description: 'demo',
          generatedAt: new Date().toISOString(),
          date: '2027-01-01',
          codeHash: 'abc',
          products: 50,
          dates: ['2026-12-30']
        },
        days: [],
        metrics: metrics({ objective: 2000 }),
        holdout: null,
        equityCurve: [],
        baseline: { days: [], metrics: metrics(), holdout: null, equityCurve: [] },
        eligibility: { eligible: true, reasons: [] }
      }
      const benchRel = writeStrategyBench(dir, '2027-01-01-demo', bench)
      expect(benchRel).toContain('bench/2027-01-01-demo.json')
      const eligibleEntry: any = {
        id: '2027-01-01-demo',
        name: 'demo',
        description: 'demo',
        date: '2027-01-01',
        createdAt: new Date().toISOString(),
        parentId: BUILTIN_ID,
        codeFile: codeRel,
        benchFile: benchRel,
        status: 'candidate',
        eligibility: { eligible: true, reasons: [] }
      }
      const ineligibleEntry: any = { ...eligibleEntry, id: '2027-01-01-worse', eligibility: { eligible: false, reasons: ['Objective lower'] } }
      writeStrategyCode(dir, '2027-01-01-worse', VALID_CODE)
      const reg = readRegistry(dir)
      writeRegistry(dir, {
        activeId: BUILTIN_ID,
        updatedAt: new Date().toISOString(),
        entries: [reg.entries[0], eligibleEntry, ineligibleEntry]
      })
      const fresh = readRegistry(dir)
      expect(fresh.activeId).toBe(BUILTIN_ID)
      expect(fresh.entries.map((e) => e.id)).toContain('builtin')
      expect(readCode(dir, eligibleEntry)).toContain('module.exports')
      expect(readBench(dir, eligibleEntry)?.metrics.objective).toBe(2000)

      const errors: string[] = []
      const runtime = new StrategyRuntime({ dir, onError: (m) => errors.push(m) })
      expect(runtime.status().activeId).toBe(BUILTIN_ID)
      expect(runtime.activate('2027-01-01-worse').ok).toBe(false)
      expect(runtime.activate('2027-01-01-demo').ok).toBe(true)
      expect(runtime.status().activeId).toBe('2027-01-01-demo')
      expect(readRegistry(dir).activeId).toBe('2027-01-01-demo')
      // decide() runs through the runtime
      const out = runtime.build(inputFixture())
      expect(out.intents).toEqual([])
      expect(runtime.activate(BUILTIN_ID).ok).toBe(true)
      expect(runtime.status().activeId).toBe(BUILTIN_ID)
      expect(errors).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to the built-in strategy when active code is broken at runtime', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strategies-'))
    try {
      mkdirSync(join(dir, 'code'), { recursive: true })
      writeFileSync(join(dir, 'code', 'bad.js'), `module.exports={meta:{name:'bad'},decide(){throw new Error('kaboom')}}`)
      writeRegistry(dir, {
        activeId: 'bad-id',
        updatedAt: new Date().toISOString(),
        entries: [
          {
            id: BUILTIN_ID,
            name: 'Built-in strategy',
            description: '',
            date: '',
            createdAt: '',
            parentId: '',
            codeFile: '',
            benchFile: 'bench/builtin.json',
            status: 'builtin',
            eligibility: { eligible: false, reasons: [] }
          },
          {
            id: 'bad-id',
            name: 'bad',
            description: '',
            date: '2027-01-01',
            createdAt: '',
            parentId: BUILTIN_ID,
            codeFile: 'code/bad.js',
            benchFile: '',
            status: 'candidate',
            eligibility: { eligible: true, reasons: [] }
          }
        ]
      })
      const errors: string[] = []
      const runtime = new StrategyRuntime({ dir, onError: (m) => errors.push(m) })
      expect(runtime.status().activeId).toBe('bad-id')
      const out = runtime.build(inputFixture())
      expect(out.intents).toEqual([])
      expect(runtime.status().fallbackActive).toBe(true)
      expect(errors[0]).toMatch(/kaboom/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
