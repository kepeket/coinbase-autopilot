import type { GoalStatus } from './types'

export type DayDisplayStatus = GoalStatus | 'pending'

/**
 * Display status for a day row. The bot's persisted version of today still says "missed" until the
 * goal is hit — that means "in progress", not a failure. Only days before today can be missed.
 */
export function dayDisplayStatus(date: string, status: GoalStatus, todayUtc: string): DayDisplayStatus {
  return date === todayUtc && status === 'missed' ? 'pending' : status
}
