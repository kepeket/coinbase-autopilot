import { evaluateEligibility } from '../../shared/strategies'
import type { StrategyInput, StrategyOutput } from './strategy'
import { StrategyEngine } from './strategy'
import { applyStrategySettingsPatch, compileStrategyModule, type SandboxedStrategy } from './strategy-sandbox'
import { BUILTIN_ID, readCode, readRegistry, writeRegistry } from './strategy-store'

export interface StrategyRuntimeStatus {
  activeId: string
  fallbackActive: boolean
  lastError?: string
}

/**
 * Loads the active strategy for the live bot: either the built-in StrategyEngine or a versioned
 * generated module from userData/strategies. A runtime failure falls back to the built-in plan
 * for the cycle and reports the error (audit + alert) — it never blocks trading or silently swaps.
 */
export class StrategyRuntime {
  private builtin = new StrategyEngine()
  private engine: SandboxedStrategy | null = null
  activeId = BUILTIN_ID
  lastError?: string
  private failed = false

  constructor(private opts: { dir?: string | null; onError?: (message: string, detail?: Record<string, unknown>) => void } = {}) {
    this.reload()
  }

  reload(): void {
    this.engine = null
    this.failed = false
    this.activeId = BUILTIN_ID
    this.lastError = undefined
    const dir = this.opts.dir
    if (!dir) return
    const reg = readRegistry(dir)
    const id = reg.activeId || BUILTIN_ID
    if (id === BUILTIN_ID) return
    const entry = reg.entries.find((e) => e.id === id)
    if (!entry) {
      this.lastError = `Active strategy ${id} not found in registry — using built-in strategy`
      this.opts.onError?.(this.lastError, { requested: id })
      return
    }
    const code = readCode(dir, entry)
    if (!code) {
      this.lastError = `Active strategy ${id} code file is missing — using built-in strategy`
      this.opts.onError?.(this.lastError, { requested: id })
      return
    }
    const compiled = compileStrategyModule(code, { filename: entry.codeFile })
    if (!compiled.ok) {
      this.lastError = `Active strategy ${id} failed to load (${compiled.error}) — using built-in strategy`
      this.opts.onError?.(this.lastError, { requested: id })
      return
    }
    this.engine = compiled.strategy
    this.activeId = id
  }

  activeSettingsPatch() {
    return this.engine?.meta.settingsPatch
  }

  activeScanTopN(): number | undefined {
    return this.engine?.scanTopN
  }

  private tag(plan: StrategyOutput, strategyId: string): StrategyOutput {
    for (const intent of plan.intents) {
      intent.meta = { ...(intent.meta || {}), strategyId }
    }
    return plan
  }

  build(input: StrategyInput): StrategyOutput {
    if (!this.engine) return this.tag(this.builtin.build(input), BUILTIN_ID)
    if (this.failed) return this.tag(this.builtin.build(input), `${BUILTIN_ID}-fallback`)
    try {
      const patch = this.engine.meta.settingsPatch
      const effectiveInput = patch && Object.keys(patch).length ? { ...input, settings: applyStrategySettingsPatch(input.settings, patch) } : input
      return this.tag(this.engine.build(effectiveInput), this.activeId)
    } catch (e: any) {
      this.failed = true
      this.lastError = `Custom strategy ${this.activeId} failed at runtime (${String(e?.message || e).slice(0, 240)}) — falling back to built-in`
      this.opts.onError?.(this.lastError, { strategyId: this.activeId })
      return this.tag(this.builtin.build(input), `${BUILTIN_ID}-fallback`)
    }
  }

  status(): StrategyRuntimeStatus {
    return {
      activeId: this.activeId,
      fallbackActive: this.failed || (this.activeId !== BUILTIN_ID && !this.engine),
      lastError: this.lastError
    }
  }

  activate(id: string): { ok: boolean; message: string } {
    const dir = this.opts.dir
    if (!dir) return { ok: false, message: 'Strategies directory is not configured for this build' }
    const reg = readRegistry(dir)
    if (id !== BUILTIN_ID) {
      const entry = reg.entries.find((e) => e.id === id)
      if (!entry) return { ok: false, message: `Strategy ${id} was not found` }
      if (entry.status === 'rejected') return { ok: false, message: `Strategy ${id} was rejected: ${entry.error || 'invalid candidate'}` }
      if (!entry.eligibility?.eligible) {
        return { ok: false, message: `Strategy ${id} is not eligible: ${entry.eligibility?.reasons?.join('; ') || 'did not beat the active strategy'}` }
      }
      // If the active strategy changed since this candidate was generated, re-check the gate
      // against the current active strategy's metrics as well.
      const currentActive = reg.activeId || BUILTIN_ID
      if (currentActive !== id && currentActive !== entry.parentId && entry.metrics) {
        const activeEntry = reg.entries.find((e) => e.id === currentActive)
        const activeMetrics = currentActive === BUILTIN_ID ? entry.baselineMetrics : activeEntry?.metrics
        const activeHoldout = currentActive === BUILTIN_ID ? entry.baselineHoldoutMetrics : activeEntry?.holdoutMetrics
        if (activeMetrics) {
          const gate = evaluateEligibility(entry.metrics, activeMetrics, {
            comparedTo: currentActive,
            candidateHoldout: entry.holdoutMetrics,
            activeHoldout
          })
          if (!gate.eligible) {
            return { ok: false, message: `Strategy ${id} is not better than the current active strategy (${currentActive}): ${gate.reasons.join('; ')}` }
          }
        }
      }
      const code = readCode(dir, entry)
      if (!code) return { ok: false, message: `Code file for ${id} is missing` }
      const compiled = compileStrategyModule(code, { filename: entry.codeFile })
      if (!compiled.ok) return { ok: false, message: `Strategy ${id} failed validation: ${compiled.error}` }
    }
    reg.activeId = id
    writeRegistry(dir, reg)
    this.reload()
    if (this.activeId !== id) return { ok: false, message: this.lastError || `Failed to load strategy ${id}` }
    return { ok: true, message: id === BUILTIN_ID ? 'Reverted to the built-in strategy' : `Activated ${id}` }
  }
}
