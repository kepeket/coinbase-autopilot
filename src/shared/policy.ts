import type { ActionKind, Intent, Policy, PolicyMode, Settings } from './types'

export interface PolicyDecision {
  mode: PolicyMode
  reasons: string[]
}

/**
 * Deterministic policy evaluation for an intent, including non-negotiable guardrails.
 * The LLM classifier may only upgrade scrutiny (auto -> approval), never downgrade.
 */
export function evaluatePolicy(
  settings: Settings,
  intent: Intent,
  ctx: {
    orderUsdc?: number
    mark?: number
    currentStop?: number | null
    currentTp?: number | null
    newStop?: number
    newTp?: number
    minStep?: number
    breakerActive?: boolean
  } = {}
): PolicyDecision {
  const policy = settings.policy
  const matrix = policy.matrix
  const caps = policy.caps
  const reasons: string[] = []
  let mode: PolicyMode = matrix[intent.kind] || 'forbidden'

  const guard = (cond: boolean, reason: string) => {
    if (!cond) {
      mode = 'forbidden'
      reasons.push(reason)
    }
  }

  switch (intent.kind) {
    case 'stop.ratchet': {
      const cur = ctx.currentStop ?? null
      const next = ctx.newStop ?? Number(intent.params.stopPrice)
      const mark = ctx.mark
      guard(next > 0, 'stop price must be positive')
      guard(cur === null || next > cur, 'ratchet may only raise the stop')
      guard(mark === undefined || next < mark, 'stop must stay below mark')
      if (cur !== null && ctx.minStep !== undefined) {
        guard(next - cur >= ctx.minStep - 1e-12, 'stop move smaller than minimum step')
      }
      break
    }
    case 'protect.position': {
      const stop = Number(intent.params.stopPrice)
      const tp = Number(intent.params.takeProfitPrice)
      guard(stop > 0, 'protective stop must be positive')
      guard(tp > stop, 'protective take-profit must be above stop')
      break
    }
    case 'stop.widen': {
      mode = matrix['stop.widen'] === 'auto' ? 'approval' : matrix['stop.widen']
      reasons.push('widening a stop always needs explicit approval')
      break
    }
    case 'tp.set': {
      const cur = ctx.currentTp ?? null
      const next = ctx.newTp ?? Number(intent.params.price)
      guard(next > 0, 'tp price must be positive')
      if (cur !== null && next < cur) {
        if (mode === 'auto') {
          mode = 'approval'
          reasons.push('lowering take-profit requires approval')
        }
      }
      break
    }
    case 'entry.new':
    case 'position.add': {
      const usdc = ctx.orderUsdc ?? 0
      // Risky-equity bucket: when enabled, NEW entries explicitly routed to the high-vol bucket
      // may execute without manual approval. Forbidden stays forbidden; every other guardrail
      // (bucket budget, max positions, cooldown, market regime, order caps) still applies.
      if (
        intent.kind === 'entry.new' &&
        mode === 'approval' &&
        caps.highVolAutoApprove === true &&
        intent.meta?.sleeve === 'highVol'
      ) {
        mode = 'auto'
      }
      if (mode === 'auto' && caps.autoEntryMaxUsdc > 0 && usdc > caps.autoEntryMaxUsdc) {
        mode = 'approval'
        reasons.push(`order ${usdc.toFixed(2)} USDC exceeds auto-entry cap ${caps.autoEntryMaxUsdc}`)
      }
      if (caps.maxOrderUsdc > 0 && usdc > caps.maxOrderUsdc) {
        mode = 'forbidden'
        reasons.push(`order ${usdc.toFixed(2)} USDC exceeds max order cap ${caps.maxOrderUsdc}`)
      }
      if (mode === 'forbidden' && reasons.length === 0) reasons.push('policy forbids this action')
      break
    }
    case 'exit.market': {
      if (mode === 'forbidden') reasons.push('policy forbids market exits')
      break
    }
    case 'exit.toUsdc': {
      // protective exit: usually auto; respect explicit forbidden only
      if (mode === 'forbidden') reasons.push('policy forbids protective exits')
      break
    }
    case 'policy.change': {
      if (mode === 'forbidden') reasons.push('policy change forbidden')
      break
    }
    case 'resume_after_breaker': {
      break
    }
    default:
      mode = 'forbidden'
      reasons.push('unknown action')
  }

  if (mode === 'forbidden' && reasons.length === 0) reasons.push('policy forbids this action')
  if (mode === 'approval' && reasons.length === 0) reasons.push('policy requires approval')
  return { mode, reasons }
}
