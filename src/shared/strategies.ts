/** Shared types + pure eligibility rules for the daily strategy-improvement loop. */

export interface StrategyMetrics {
  days: number
  hits: number
  hitRate: number
  totalReturnPct: number
  avgDayPct: number
  medianDayPct: number
  worstDayPct: number
  bestDayPct: number
  maxDrawdownPct: number
  totalTrades: number
  totalFees: number
  objective: number
}

export interface StrategyDayResult {
  date: string
  pnlPct: number
  pnlNet: number
  hit: boolean
  status: string
  trades: number
  fees: number
  peakPct: number
  troughPct: number
  startEquity: number
  endEquity: number
}

export interface StrategyEquityPoint {
  date: string
  equity: number
}

export interface StrategyBenchMeta {
  id: string
  name: string
  description: string
  generatedAt: string
  date: string
  model?: string
  codeHash: string
  products: number
  dates: string[]
  settingsSource?: string
  notes?: string[]
}

export interface StrategyBench {
  meta: StrategyBenchMeta
  days: StrategyDayResult[]
  metrics: StrategyMetrics
  holdout: StrategyMetrics | null
  equityCurve: StrategyEquityPoint[]
  baseline: {
    days: StrategyDayResult[]
    metrics: StrategyMetrics
    holdout: StrategyMetrics | null
    equityCurve: StrategyEquityPoint[]
  }
  comparedTo?: {
    id: string
    metrics: StrategyMetrics
    holdout: StrategyMetrics | null
  }
  eligibility: StrategyEligibility
}

export interface StrategyEligibility {
  eligible: boolean
  reasons: string[]
  comparedTo?: string
}

export type StrategyEntryStatus = 'builtin' | 'candidate' | 'rejected'

export interface StrategyEntry {
  id: string
  name: string
  description: string
  /** UTC date the strategy was generated for / about */
  date: string
  createdAt: string
  /** active strategy id when this candidate was generated */
  parentId: string
  /** relative paths under the strategies dir */
  codeFile: string
  benchFile: string
  status: StrategyEntryStatus
  /** metrics at generation time (from the benchmark) */
  metrics?: StrategyMetrics
  baselineMetrics?: StrategyMetrics
  holdoutMetrics?: StrategyMetrics | null
  baselineHoldoutMetrics?: StrategyMetrics | null
  eligibility: StrategyEligibility
  error?: string
  settingsPatch?: Record<string, any>
  scanTopN?: number
}

export interface StrategyRegistry {
  activeId: string
  updatedAt: string
  entries: StrategyEntry[]
}

export interface StrategyList {
  dir: string
  activeId: string
  entries: StrategyEntry[]
  runtime?: { activeId: string; fallbackActive: boolean; lastError?: string }
  error?: string
}

/** Constants used by the activation gate ("at least slightly better" than the active strategy). */
export const STRATEGY_GATE = {
  minObjectiveGain: 0.01,
  maxDrawdownTolerancePp: 2,
  requireHoldoutNotWorse: true
}

export function evaluateEligibility(
  candidate: Pick<StrategyMetrics, 'objective' | 'maxDrawdownPct' | 'hits' | 'totalReturnPct'>,
  active: Pick<StrategyMetrics, 'objective' | 'maxDrawdownPct' | 'hits' | 'totalReturnPct'> | null | undefined,
  opts: {
    comparedTo?: string
    candidateHoldout?: Pick<StrategyMetrics, 'objective' | 'totalReturnPct' | 'hits' | 'days'> | null
    activeHoldout?: Pick<StrategyMetrics, 'objective' | 'totalReturnPct' | 'hits' | 'days'> | null
  } = {}
): StrategyEligibility {
  const reasons: string[] = []
  const comparedTo = opts.comparedTo
  if (!active) {
    return { eligible: false, reasons: ['No active baseline benchmark to compare against'], comparedTo }
  }
  if (!(candidate.totalReturnPct > 0)) {
    reasons.push(`Candidate is not profitable over the window (total return ${candidate.totalReturnPct.toFixed(1)}%)`)
  }
  if (!(candidate.objective > active.objective + STRATEGY_GATE.minObjectiveGain)) {
    reasons.push(
      `Objective ${candidate.objective.toFixed(2)} is not better than active ${active.objective.toFixed(2)} (hits ${candidate.hits} vs ${active.hits}, return ${candidate.totalReturnPct.toFixed(1)}% vs ${active.totalReturnPct.toFixed(1)}%)`
    )
  }
  if (candidate.maxDrawdownPct > active.maxDrawdownPct + STRATEGY_GATE.maxDrawdownTolerancePp) {
    reasons.push(
      `Max drawdown ${candidate.maxDrawdownPct.toFixed(1)}% is worse than active ${active.maxDrawdownPct.toFixed(1)}% by more than ${STRATEGY_GATE.maxDrawdownTolerancePp}pp`
    )
  }
  if (STRATEGY_GATE.requireHoldoutNotWorse && opts.candidateHoldout && opts.activeHoldout && opts.candidateHoldout.days >= 3) {
    const ch = opts.candidateHoldout
    const ah = opts.activeHoldout
    if (ch.totalReturnPct < ah.totalReturnPct || ch.hits < ah.hits) {
      reasons.push(
        `Holdout (${ch.days} days) is worse than active: return ${ch.totalReturnPct.toFixed(1)}% vs ${ah.totalReturnPct.toFixed(1)}%, hits ${ch.hits} vs ${ah.hits}`
      )
    }
  }
  return { eligible: reasons.length === 0, reasons, comparedTo }
}
