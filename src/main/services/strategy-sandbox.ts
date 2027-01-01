import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { STABLECOINS, isValidActionKind } from '../../shared/defaults'
import { ACTION_KINDS } from '../../shared/types'
import { affordableQty, costWithFee, feeDrag, grossNeededForNet, netPct, netPctFromGross, netProceeds, targetPriceForNet } from '../../shared/fees'
import {
  atr,
  atrSeries,
  ema,
  emaSeries,
  pctChange,
  rsi,
  rsiSeries,
  swingHigh,
  swingLow
} from '../../shared/indicators'
import { ceilToIncrement, clamp, decimalsOf, floorToIncrement, round, roundToIncrement } from '../../shared/money'
import { entryRiskPerUnit, isDustPosition, summarizeSleeveRisk } from '../../shared/positions'
import { isCandidateRiskOff, isTrendRisingOverCycles } from '../../shared/trend'
import type { Intent, Settings } from '../../shared/types'
import { mergeSettings } from '../../shared/defaults'
import { StrategyEngine, type StrategyInput, type StrategyOutput } from './strategy'
import { sanitizeSettingsPatch } from './llm'

/** Layer a strategy's settingsPatch onto a base Settings copy (used by live runtime and replay benchmark). */
export function applyStrategySettingsPatch(base: Settings, patch?: Partial<Settings> | null): Settings {
  if (!patch || !Object.keys(patch).length) return mergeSettings(base)
  const p: any = patch
  const merged: any = {
    ...base,
    ...p,
    universe: { ...base.universe, ...(p.universe || {}) },
    llm: { ...base.llm, ...(p.llm || {}) },
    policy: {
      matrix: { ...base.policy.matrix, ...(p.policy?.matrix || {}) },
      caps: { ...base.policy.caps, ...(p.policy?.caps || {}) },
      overdrive: { ...base.policy.overdrive, ...(p.policy?.overdrive || {}) }
    }
  }
  return mergeSettings(merged)
}

export interface StrategyMeta {
  name: string
  description: string
  settingsPatch?: Partial<Settings>
  scanTopN?: number
}

export interface CompiledStrategySummary {
  meta: StrategyMeta
  scanTopN?: number
  settingsPatch?: Partial<Settings>
  sourceHash: string
}

const FORBIDDEN_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /\brequire\s*\(/, label: 'require()' },
  { re: /\bimport\s*(?:\(|[\w*{'"])/, label: 'import' },
  { re: /\bexport\s+default\b|\bexport\s+(?:const|function|let|var)\b/, label: 'ES module export' },
  { re: /\bprocess\s*\./, label: 'process' },
  { re: /\bglobalThis\b|\bglobal\b/, label: 'global object' },
  { re: /\bfetch\s*\(/, label: 'fetch()' },
  { re: /\beval\s*\(/, label: 'eval()' },
  { re: /\bnew\s+Function\b|\bFunction\s*\(/, label: 'Function()' },
  { re: /\bchild_process\b|\bnode:fs\b|\bnode:net\b|\bnode:http\b|\bnode:child_process\b/, label: 'Node module' },
  { re: /\bsetTimeout\s*\(|\bsetInterval\s*\(/, label: 'timers' },
  { re: /\bMath\s*\.\s*random\b/, label: 'Math.random' },
  { re: /\bDate\s*\.\s*now\s*\(/, label: 'Date.now()' }
]

/** Static guard against non-deterministic / host-accessing code. The vm context is the main barrier. */
export function staticValidateStrategyCode(code: string): string | null {
  if (!code || code.length < 30) return 'strategy code is empty or too short'
  if (code.length > 120_000) return 'strategy code is too long (max 120k chars)'
  const stripped = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  for (const p of FORBIDDEN_PATTERNS) {
    if (p.re.test(stripped)) return `forbidden pattern in strategy code: ${p.label}`
  }
  return null
}

export function stripCodeFences(raw: string): string {
  let s = String(raw || '').trim()
  const fence = s.match(/^```(?:js|javascript|ts|tsx)?\s*\n([\s\S]*?)\n```\s*$/i)
  if (fence) s = fence[1].trim()
  else {
    const inner = s.match(/```(?:js|javascript)?\s*\n([\s\S]*?)```/i)
    if (inner) s = inner[1].trim()
  }
  return s
}

function cloneJson<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T)
}

function buildLib(input: StrategyInput): Record<string, any> {
  const productMap = input.products
  return {
    // indicators
    ema,
    emaSeries,
    rsi,
    rsiSeries,
    atr,
    atrSeries,
    swingLow,
    swingHigh,
    pctChange,
    // fees / money
    feeDrag,
    grossNeededForNet,
    netPctFromGross,
    netPct,
    targetPriceForNet,
    netProceeds,
    costWithFee,
    affordableQty,
    decimalsOf,
    roundToIncrement,
    floorToIncrement,
    ceilToIncrement,
    clamp,
    round,
    // positions / trend / universe
    isDustPosition: (p: any) => {
      const prod = p && productMap.get(p.product)
      return prod ? isDustPosition(p, prod) : true
    },
    entryRiskPerUnit,
    summarizeSleeveRisk: (positions: any, opts: any) => summarizeSleeveRisk(positions, productMap, opts),
    isCandidateRiskOff,
    isTrendRisingOverCycles,
    product: (id: string) => {
      const p = productMap.get(id)
      return p ? cloneJson(p) : null
    },
    STABLECOINS: [...STABLECOINS],
    ACTION_KINDS: [...ACTION_KINDS]
  }
}

const ALLOWED_OUTPUT_KEYS = new Set(['intents', 'trailing', 'overdrive', 'breaker', 'floorBreach'])

function normalizeOutput(result: any): StrategyOutput {
  if (!result || typeof result !== 'object') throw new Error('decide() must return an object')
  if (!Array.isArray(result.intents)) throw new Error('decide() result.intents must be an array')
  const intents: Intent[] = []
  for (const raw of result.intents) {
    if (!raw || typeof raw !== 'object') throw new Error('intent must be an object')
    const kind = String(raw.kind || '')
    if (!isValidActionKind(kind)) throw new Error(`unsupported intent kind: ${kind || '(empty)'}`)
    const product = raw.product != null ? String(raw.product) : undefined
    intents.push({
      kind,
      product,
      params: raw.params && typeof raw.params === 'object' ? cloneJson(raw.params) : {},
      reason: String(raw.reason ?? raw.summary ?? kind).slice(0, 500),
      summary: String(raw.summary ?? raw.reason ?? kind).slice(0, 300),
      meta: raw.meta && typeof raw.meta === 'object' ? cloneJson(raw.meta) : undefined
    })
  }
  const trailing: StrategyOutput['trailing'] = {}
  if (result.trailing && typeof result.trailing === 'object') {
    for (const [product, raw] of Object.entries(result.trailing as Record<string, any>)) {
      if (!raw || typeof raw !== 'object') continue
      const hwm = Number(raw.hwm)
      const trailPct = Number(raw.trailPct)
      if (!Number.isFinite(hwm) || hwm <= 0 || !Number.isFinite(trailPct) || trailPct <= 0) continue
      trailing[product] = {
        hwm,
        trailPct,
        lastMoveAt: Number.isFinite(Number(raw.lastMoveAt)) ? Number(raw.lastMoveAt) : undefined
      }
    }
  }
  // ignore unknown keys silently; require at least one recognized field to catch wrong return shapes
  if (!intents.length && !Object.keys(result).some((k) => ALLOWED_OUTPUT_KEYS.has(k))) {
    throw new Error('decide() returned an unrecognized object (return { intents, trailing, overdrive, breaker, floorBreach })')
  }
  return {
    intents,
    trailing,
    overdrive: Boolean(result.overdrive),
    breaker: Boolean(result.breaker),
    floorBreach: Boolean(result.floorBreach)
  }
}

/**
 * Strategy backed by sandboxed JS code. `build(input)` computes the built-in base plan and
 * calls the generated module's `decide(inputView, lib, base)` inside the vm context with a
 * timeout. Intent validation/risk/execution remain enforced by RiskService/ExecutionService.
 */
export class SandboxedStrategy {
  readonly scanTopN?: number
  private builtin = new StrategyEngine()
  private callScript: vm.Script

  constructor(
    private ctx: any,
    readonly meta: StrategyMeta,
    opts: { timeoutMs?: number; filename?: string } = {}
  ) {
    this.scanTopN = meta.scanTopN
    this.callScript = new vm.Script('module.exports.decide(__strategyInput, __strategyLib, __strategyBase)', {
      filename: opts.filename || 'strategy-call.js'
    })
  }

  build(input: StrategyInput): StrategyOutput {
    const base = this.builtin.build(input)
    const safeInput = {
      settings: cloneJson(input.settings),
      fees: { ...input.fees },
      day: cloneJson(input.day),
      positions: cloneJson(input.positions),
      openOrders: cloneJson(input.openOrders),
      candidates: cloneJson(input.candidates),
      usdcAvailable: input.usdcAvailable,
      equity: input.equity,
      products: Object.fromEntries([...input.products.entries()].map(([id, p]) => [id, cloneJson(p)])),
      pendingKeys: [...input.pendingKeys],
      cooldownUntil: input.cooldownUntil,
      swingPctByProduct: input.swingPctByProduct ? { ...input.swingPctByProduct } : undefined,
      markSamplesByProduct: input.markSamplesByProduct ? cloneJson(input.markSamplesByProduct) : undefined,
      positionsOnly: input.positionsOnly,
      now: input.now
    }
    const lib = buildLib(input)
    this.ctx.__strategyInput = safeInput
    this.ctx.__strategyLib = lib
    this.ctx.__strategyBase = cloneJson(base)
    let result: any
    try {
      result = this.callScript.runInContext(this.ctx, { timeout: 250 })
    } catch (e: any) {
      throw new Error(`strategy decide() failed: ${String(e?.message || e).slice(0, 300)}`)
    }
    return normalizeOutput(result)
  }
}

export function compileStrategyModule(
  rawCode: string,
  opts: { filename?: string } = {}
): { ok: true; strategy: SandboxedStrategy; summary: CompiledStrategySummary } | { ok: false; error: string } {
  const code = stripCodeFences(rawCode)
  const staticErr = staticValidateStrategyCode(code)
  if (staticErr) return { ok: false, error: staticErr }
  const exportsObj: any = {}
  const sandbox: any = {
    module: { exports: exportsObj },
    exports: exportsObj,
    console: { log() {}, warn() {}, error() {}, info() {} }
  }
  const ctx: any = vm.createContext(sandbox)
  try {
    new vm.Script(code, { filename: opts.filename || 'strategy.js' }).runInContext(ctx, { timeout: 1500 })
  } catch (e: any) {
    return { ok: false, error: `strategy code failed to evaluate: ${String(e?.message || e).slice(0, 300)}` }
  }
  const exported = sandbox.module.exports
  if (!exported || typeof exported !== 'object') return { ok: false, error: 'strategy module must export an object via module.exports' }
  if (typeof exported.decide !== 'function') return { ok: false, error: 'strategy module must export a decide(input, lib, base) function' }
  const metaRaw = exported.meta && typeof exported.meta === 'object' ? exported.meta : {}
  const name = String(exported.name || metaRaw.name || 'generated-strategy').trim().slice(0, 80) || 'generated-strategy'
  const description = String(exported.description || metaRaw.description || '').trim().slice(0, 500)
  let settingsPatch: Partial<Settings> | undefined
  const rawPatch = exported.settingsPatch ?? metaRaw.settingsPatch
  if (rawPatch && typeof rawPatch === 'object') {
    const sanitized = sanitizeSettingsPatch(cloneJson(rawPatch))
    if (sanitized && Object.keys(sanitized).length) settingsPatch = sanitized
  }
  let scanTopN: number | undefined
  const rawScan = Number(exported.scanTopN ?? metaRaw.scanTopN)
  if (Number.isFinite(rawScan) && rawScan >= 1) scanTopN = Math.min(200, Math.round(rawScan))
  const meta: StrategyMeta = { name, description, settingsPatch, scanTopN }
  const strategy = new SandboxedStrategy(ctx, meta, { filename: opts.filename || 'strategy.js' })
  const summary: CompiledStrategySummary = {
    meta,
    scanTopN,
    settingsPatch,
    sourceHash: createHash('sha256').update(code).digest('hex').slice(0, 12)
  }
  return { ok: true, strategy, summary }
}

export function validateStrategyCode(code: string): { ok: boolean; error?: string; summary?: CompiledStrategySummary } {
  const res = compileStrategyModule(code)
  if (!res.ok) return { ok: false, error: res.error }
  return { ok: true, summary: res.summary }
}

/** Concise contract documentation injected into the daily strategy-generation prompt. */
export const STRATEGY_API_DOC = `Custom strategy module contract (JavaScript, evaluated in a sandboxed vm; no imports/require/process/fetch/timers/Math.random/Date.now):
module.exports = {
  meta: { name: "short-name", description: "one paragraph" },
  scanTopN: 24,                        // optional; how many top candidates from the scanned universe to pass to decide (default 12, max up to 200)
  settingsPatch: { /* optional partial Settings overrides applied on top of the day-start settings, e.g. { goalValue: 6, policy: { caps: { trailAtrMult: 2, minScore: 65 }, overdrive: { trailFactor: 1 } } } */ },
  decide(input, lib, base) { return base; }   // must return { intents, trailing, overdrive, breaker, floorBreach }
}

decide() receives:
- input.settings: effective Settings for the day (safe to read; do not rely on mutating it)
- input.day: { date, startEquity, equity, realized, unrealized, fees, pnlNet, pnlPct, goalType, goalValue, goalUsdc, goalStatus, overdrive, equityFloor, floorArmed, floorTriggered, breakerTriggered }
- input.positions: PositionView[] (product, base, qty, avgEntry, mark, marketValue, unrealized, unrealizedPct, stopPrice, stopLimit, tpPrice, trailing, sleeve)
- input.openOrders, input.candidates (each: product, price, pct24, volUsd, spreadBps, score, flags, metrics{ema20_1h, ema50_1h, rsi1h, atrPct1h, atrPct4h, ...}, proposal{entry, stop, stopLimit, takeProfit, riskReward, stopRiskPct...}, reasons), input.usdcAvailable, input.equity, input.pendingKeys, input.cooldownUntil, input.swingPctByProduct, input.markSamplesByProduct, input.positionsOnly, input.now
- input.products: plain object map productId -> ProductInfo (use lib.product(id) too)
- base: the built-in strategy's StrategyOutput for this exact input. Easiest safe start: return base unchanged or tweak it:
    const out = { ...base, intents: [...base.intents] }; ... return out;
- lib: pure helpers: affordableQty, targetPriceForNet, netPct, feeDrag, floorToIncrement, ceilToIncrement, roundToIncrement, clamp, round, ema, emaSeries, rsi, rsiSeries, atr, atrSeries, swingLow, swingHigh, pctChange, isDustPosition, entryRiskPerUnit, summarizeSleeveRisk, isCandidateRiskOff, isTrendRisingOverCycles, product(id), STABLECOINS, ACTION_KINDS

Return shape: { intents: Intent[], trailing: { [product]: { hwm, trailPct, lastMoveAt? } }, overdrive: boolean, breaker: boolean, floorBreach: boolean }
Intent kinds allowed: ${ACTION_KINDS.join(', ')}. Intent shape: { kind, product?, params, reason, summary?, meta? }.
Intent params used by the engine:
- entry.new / position.add: { baseSize, limitPrice, postOnly, takeProfitPrice, stopTriggerPrice, stopLimitPrice, orderUsdc, sizeUsdc }
- exit.toUsdc / exit.market: { baseSize }
- stop.ratchet: { baseSize, stopPrice, limitPrice }; tp.set: { basePrice?, baseSize, takeProfitPrice, stopPrice? }; protect.position: { baseSize, stopPrice, takeProfitPrice }
You may build intents from scratch using the same shapes (for example passive limit entries, market-style exits, wider ATR brackets, no trailing by omitting trailing entries and returning no stop.ratchet intents). Hard risk caps and order validation still run after your output — invalid intents are blocked, not executed.
Never use random numbers or wall-clock time: rely on input.now and input data for deterministic behaviour.`
