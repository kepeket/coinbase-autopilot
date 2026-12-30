import type { DayState, GoalStatus } from './types'

export type DayDisplayStatus = GoalStatus | 'pending'

/**
 * Display status for a day row. The bot's persisted version of today still says "missed" until the
 * goal is hit — that means "in progress", not a failure. Only days before today can be missed.
 */
export function dayDisplayStatus(date: string, status: GoalStatus, todayUtc: string): DayDisplayStatus {
  return date === todayUtc && status === 'missed' ? 'pending' : status
}

/** True once the armed overdrive floor is breached and protective liquidation should run now. */
export function isProtectiveFloorBreached(
  day: Pick<DayState, 'equity' | 'equityFloor' | 'floorArmed' | 'floorTriggered'> | null | undefined
): boolean {
  if (!day || day.equityFloor == null) return false
  return day.floorArmed === true && day.floorTriggered !== true && day.equity < day.equityFloor
}
