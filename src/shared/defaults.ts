import type { ActionKind, Policy, PolicyMode, Settings } from './types'
import { ACTION_KINDS } from './types'

export const DEFAULT_POLICY_MATRIX: Record<ActionKind, PolicyMode> = {
  'entry.new': 'approval',
  'position.add': 'approval',
  'tp.set': 'auto',
  'stop.ratchet': 'auto',
  'protect.position': 'auto',
  'exit.market': 'approval',
  'exit.toUsdc': 'auto',
  'policy.change': 'approval',
  'resume_after_breaker': 'approval'
}

export function createDefaultPolicy(): Policy {
  return {
    matrix: { ...DEFAULT_POLICY_MATRIX },
    caps: {
      maxPositions: 2,
      maxPositionPct: 60,
      dailyLossPct: 5,
      cooldownMinutes: 60,
      maxOrderUsdc: 0,
      autoEntryMaxUsdc: 0,
      minScore: 60,
      minRiskReward: 1.4,
      tpAtrMult: 2,
      tpTrailPct: 0.01,
      highVolSharePct: 10,
      highVolMinRR: 0.7,
      highVolAtrPct: 3,
      highVolScoreMin: 85,
      highVolAutoApprove: false,
      trailAtrMult: 1.5,
      trailMinPct: 0.02,
      trailMaxPct: 0.05,
      swingTrailMult: 1.5,
      swingTrailMinPct: 0.01,
      swingTrailMaxPct: 0.02,
      trailPct: 0.08,
      trailMinStepPct: 0.005,
      trailThrottleSec: 30,
      limitGapPct: 0.015,
      entryPriceMode: 'nearAsk',
      entryOrderTtlMinutes: 2
    },
    overdrive: { trailFactor: 0.5, sizeFactor: 0.5, floorEnabled: true, floorCushionPct: 0.0025 }
  }
}

export function createDefaultSettings(): Settings {
  return {
    goalType: 'pct',
    goalValue: 6,
    cycleMinutes: 5,
    monitorSeconds: 30,
    mode: 'paper',
    killSwitch: false,
    showMenuBarPnl: true,
    universe: {
      includeMajors: true,
      minVolumeUsd: 1_000_000,
      maxSpreadBps: 15,
      excludeStablecoins: true
    },
    llm: {
      enabled: true,
      model: 'opencode-go/deepseek-v4.1-flash',
      classifyEnabled: true
    },
    policy: createDefaultPolicy()
  }
}

/** Deep-ish merge saved settings onto defaults so new fields get sensible defaults. */
export function mergeSettings(saved: Partial<Settings> | null | undefined): Settings {
  const d = createDefaultSettings()
  if (!saved) return d
  return {
    ...d,
    ...saved,
    universe: { ...d.universe, ...(saved.universe || {}) },
    llm: { ...d.llm, ...(saved.llm || {}) },
    policy: {
      matrix: (() => {
        const m = { ...d.policy.matrix }
        const savedMatrix = saved.policy?.matrix as Record<string, PolicyMode> | undefined
        for (const k of ACTION_KINDS) {
          const mode = savedMatrix?.[k]
          if (mode === 'auto' || mode === 'approval' || mode === 'forbidden') m[k] = mode
        }
        return m
      })(),
      caps: { ...d.policy.caps, ...(saved.policy?.caps || {}) },
      overdrive: { ...d.policy.overdrive, ...(saved.policy?.overdrive || {}) }
    }
  }
}

export const STABLECOINS = new Set([
  'USDC',
  'USDT',
  'DAI',
  'PYUSD',
  'EURC',
  'GUSD',
  'USDS',
  'USDE',
  'XUSD',
  'RLUSD',
  'FDUSD',
  'TUSD',
  'USD1',
  'EUR'
])

export const MAJOR_BASES = new Set(['BTC', 'ETH', 'SOL'])

export const QUOTE_CURRENCY = 'USDC'

export function isValidActionKind(k: string): k is ActionKind {
  return (ACTION_KINDS as readonly string[]).includes(k)
}
