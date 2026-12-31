import type { DayState, GoalStatus } from './types'

export type DayDisplayStatus = GoalStatus | 'pending'

/**
 * Display status for a day row. The bot's persisted version of today still says "missed" until the
 * goal is hit — that means "in progress", not a failure. Only days before today can be missed.
 */
export function dayDisplayStatus(date: string, status: GoalStatus, todayUtc: string): DayDisplayStatus {
  return date === todayUtc && status === 'missed' ? 'pending' : status
}

export type DayResultTone = 'gold' | 'green' | 'red' | 'neutral'

/**
 * Color tone for a daily-result tile:
 *  - gold when the day's net P&L reaches/exceeds the day's target
 *  - green when net P&L is at least +0.5% of the target (but below target)
 *  - red when net P&L is below −0.5% of the target
 *  - neutral inside the ±0.5%-of-target noise band
 */
export function dayResultTone(day: { pnlNet: number; goalUsdc: number }): DayResultTone {
  const pnl = Number(day.pnlNet) || 0
  const target = Math.max(0, Number(day.goalUsdc) || 0)
  if (target > 0) {
    if (pnl >= target) return 'gold'
    if (pnl >= target * 0.005) return 'green'
    if (pnl < -target * 0.005) return 'red'
    return 'neutral'
  }
  return pnl > 0 ? 'green' : pnl < 0 ? 'red' : 'neutral'
}

/** True once the armed overdrive floor is breached and protective liquidation should run now. */
export function isProtectiveFloorBreached(
  day: Pick<DayState, 'equity' | 'equityFloor' | 'floorArmed' | 'floorTriggered'> | null | undefined
): boolean {
  if (!day || day.equityFloor == null) return false
  return day.floorArmed === true && day.floorTriggered !== true && day.equity < day.equityFloor
}
