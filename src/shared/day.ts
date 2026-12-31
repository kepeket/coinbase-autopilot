import type { DayState, GoalStatus } from './types'

export type DayDisplayStatus = GoalStatus | 'pending'

/**
 * Display status for a day row. The bot's persisted version of today still says "missed" until the
 * goal is hit — that means "in progress", not a failure. Only days before today can be missed.
 */
export function dayDisplayStatus(date: string, status: GoalStatus, todayUtc: string): DayDisplayStatus {
  return date === todayUtc && status === 'missed' ? 'pending' : status
}

export type DayResultTone = 'gold' | 'green' | 'red'

/**
 * Color tone for a completed daily-result tile, relative to the day's target % return:
 *  - gold when the day's PnL % is more than +0.5 percentage points above target
 *  - green when it is within ±0.5 pp of the target (and not below −0.5% return)
 *  - red otherwise (below target − 0.5 pp, or below −0.5% return)
 */
export function dayResultTone(day: {
  pnlPct: number
  goalType?: string
  goalValue?: number
  goalUsdc?: number
  startEquity?: number
}): DayResultTone {
  const pct = Number(day.pnlPct) || 0
  const targetPct =
    day.goalType === 'amount'
      ? Number(day.startEquity) > 0
        ? ((Number(day.goalUsdc) || 0) / Number(day.startEquity)) * 100
        : 0
      : Number(day.goalValue) || 0
  if (pct > targetPct + 0.5) return 'gold'
  if (pct >= targetPct - 0.5 && pct >= -0.5) return 'green'
  return 'red'
}

/** Simpler tone for the daily-results list/numbers: > 0 green, > target gold, <= 0 red. */
export function dayListTone(day: { pnlNet: number; goalUsdc: number }): DayResultTone {
  const pnl = Number(day.pnlNet) || 0
  const target = Number(day.goalUsdc) || 0
  if (target > 0 && pnl > target) return 'gold'
  if (pnl > 0) return 'green'
  return 'red'
}

/** True once the armed overdrive floor is breached and protective liquidation should run now. */
export function isProtectiveFloorBreached(
  day: Pick<DayState, 'equity' | 'equityFloor' | 'floorArmed' | 'floorTriggered'> | null | undefined
): boolean {
  if (!day || day.equityFloor == null) return false
  return day.floorArmed === true && day.floorTriggered !== true && day.equity < day.equityFloor
}
