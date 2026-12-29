import type { DayHistoryRow, Settings } from './types'

/**
 * Calendar-month compound goal tracker.
 *
 * The daily goal (set in Settings) is the daily compound rate. Cycles are aligned to UTC
 * calendar months (1st → last day of month). If history only starts mid-month, we compound
 * from the first tracked day to month end (we never assume an unknown pre-history baseline).
 *
 *   paceEquity = baseline × (1 + r)^completedDays
 *   target     = baseline × (1 + r)^trackedDaysTotal
 *
 * Surplus/deficit vs pace tells you whether prior over-performance is compensating missed days.
 */
export interface MonthlyGoalProgress {
  /** YYYY-MM */
  monthKey: string
  /** calendar month bounds (UTC) */
  cycleStart: string
  cycleEnd: string
  daysInMonth: number
  /** 1-based day of the calendar month (today counts as a day in progress) */
  dayOfMonth: number
  /** first day with recorded history in this month */
  trackedStart: string
  /** tracked compounding days from trackedStart to cycleEnd (inclusive) */
  trackedDaysTotal: number
  /** completed tracked days before today */
  completedDays: number
  /** calendar days left in the month, including today */
  remainingDays: number
  /** daily compound target in % (for fixed-USDC goals derived from the cycle baseline) */
  dailyRatePct: number
  baseline: number
  actualEquity: number
  /** compounded target at the start of today (after completedDays) */
  paceEquity: number
  paceGain: number
  targetEquity: number
  targetGain: number
  /** actualEquity − paceEquity */
  surplusUsdc: number
  surplusPct: number
  onTrack: boolean
  /** daily rate needed from current equity over remainingDays to still hit targetEquity */
  requiredDailyPct: number
  daysOver: number
  daysHit: number
  daysMissed: number
  /** sum of (pnlNet − dayGoal) over positive days in this month */
  overperformanceUsdc: number
  /** sum of (pnlNet − dayGoal) over negative days in this month (<= 0) */
  missedUsdc: number
  /** overperformanceUsdc + missedUsdc */
  netVsDailyGoalsUsdc: number
}

function utcMs(date: string): number {
  return Date.parse(`${date}T00:00:00.000Z`)
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

export function addUtcDays(date: string, days: number): string {
  return isoDate(utcMs(date) + days * 86400000)
}

export function daysBetweenUtc(a: string, b: string): number {
  return Math.round((utcMs(b) - utcMs(a)) / 86400000)
}

export function computeMonthlyProgress(
  rows: DayHistoryRow[],
  settings: Pick<Settings, 'goalType' | 'goalValue'>,
  today: string = isoDate(Date.now())
): MonthlyGoalProgress | null {
  // Unique by date, ascending, up to today.
  const byDate = new Map<string, DayHistoryRow>()
  for (const r of rows) {
    if (!r?.date || r.date > today) continue
    if (!Number.isFinite(r.startEquity) || !Number.isFinite(r.equity)) continue
    byDate.set(r.date, r)
  }
  const sorted = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
  if (!sorted.length) return null

  const year = Number(today.slice(0, 4))
  const monthIdx = Number(today.slice(5, 7)) // 1-12
  const monthKey = today.slice(0, 7)
  const daysInMonth = new Date(Date.UTC(year, monthIdx, 0)).getUTCDate()
  const cycleStart = `${monthKey}-01`
  const cycleEnd = addUtcDays(`${monthKey}-01`, daysInMonth - 1)

  const monthRows = sorted.filter((r) => r.date >= cycleStart && r.date <= today)
  if (!monthRows.length) return null

  const trackedStart = monthRows[0].date
  const baseline = monthRows[0].startEquity
  const dayOfMonth = Math.min(daysInMonth, Math.max(1, daysBetweenUtc(cycleStart, today) + 1))
  const trackedDaysTotal = Math.max(1, daysBetweenUtc(trackedStart, cycleEnd) + 1)
  const completedDays = Math.min(trackedDaysTotal, Math.max(0, daysBetweenUtc(trackedStart, today)))
  const completedRows = monthRows.filter((r) => r.date < today)
  const todayRow = monthRows.find((r) => r.date === today) ?? null
  const lastRow = monthRows[monthRows.length - 1]
  const actualEquity = todayRow ? todayRow.equity : lastRow ? lastRow.equity : baseline

  const goalValue = Math.max(0, Number(settings.goalValue) || 0)
  const goalType = settings.goalType === 'amount' ? 'amount' : 'pct'
  const rate = goalType === 'pct' ? goalValue / 100 : baseline > 0 ? goalValue / baseline : 0
  const dailyRatePct = rate * 100

  const paceEquity = baseline * Math.pow(1 + rate, completedDays)
  const targetEquity = baseline * Math.pow(1 + rate, trackedDaysTotal)
  const remainingDays = Math.max(1, daysInMonth - dayOfMonth + 1)
  const requiredDailyPct =
    actualEquity > 0 && targetEquity > 0
      ? (Math.pow(targetEquity / actualEquity, 1 / remainingDays) - 1) * 100
      : dailyRatePct

  const surplusUsdc = actualEquity - paceEquity
  const surplusPct = paceEquity > 0 ? (surplusUsdc / paceEquity) * 100 : 0
  const onTrack = surplusUsdc >= -1e-9

  let daysOver = 0
  let daysHit = 0
  let daysMissed = 0
  let overperformanceUsdc = 0
  let missedUsdc = 0
  for (const row of completedRows) {
    const dayGoal = goalType === 'pct' ? (row.startEquity * goalValue) / 100 : goalValue
    const delta = row.pnlNet - dayGoal
    if (delta > 0) overperformanceUsdc += delta
    else missedUsdc += delta
    if (dayGoal > 0 && row.pnlNet >= dayGoal) {
      if (row.pnlNet >= dayGoal * 1.5) daysOver++
      else daysHit++
    } else {
      daysMissed++
    }
  }

  return {
    monthKey,
    cycleStart,
    cycleEnd,
    daysInMonth,
    dayOfMonth,
    trackedStart,
    trackedDaysTotal,
    completedDays,
    remainingDays,
    dailyRatePct,
    baseline,
    actualEquity,
    paceEquity,
    paceGain: paceEquity - baseline,
    targetEquity,
    targetGain: targetEquity - baseline,
    surplusUsdc,
    surplusPct,
    onTrack,
    requiredDailyPct,
    daysOver,
    daysHit,
    daysMissed,
    overperformanceUsdc,
    missedUsdc,
    netVsDailyGoalsUsdc: overperformanceUsdc + missedUsdc
  }
}
