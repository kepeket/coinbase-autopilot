import type { CooldownState, DayHistoryRow, DayState, Settings } from './types'
import { computeMonthlyProgress, type MonthlyGoalProgress } from './goal'

/** Compact P&L label shown as the tray title (menu bar text) on macOS. */
export function formatTrayPnlTitle(day: DayState | null | undefined): string {
  if (!day || !Number.isFinite(day.pnlPct)) return ''
  const pct = day.pnlPct
  const sign = pct > 0 ? '+' : ''
  // Keep it short: one decimal is enough for the menu bar.
  const text = `${sign}${pct.toFixed(1)}%`
  if (text === '-0.0%' || text === '+0.0%') return '0.0%'
  return text
}

export interface TrayMenuModel {
  pnlTitle: string
  modeLabel: string
  cooldownLabel: string
  cooldownActive: boolean
  cooldownManual: boolean
  killSwitchLabel: string
  killSwitchOn: boolean
  approvalsCount: number
  monthly: MonthlyGoalProgress | null
}

function modeLabel(settings: Pick<Settings, 'mode'>, liveAllowed: boolean): string {
  if (settings.mode === 'live' && !liveAllowed) return 'DEV · BLOCKED'
  if (settings.mode === 'live') return 'LIVE'
  if (settings.mode === 'dryrun') return 'DRY-RUN'
  return 'PAPER'
}

function cooldownLabel(cooldown: CooldownState | null | undefined): string {
  if (!cooldown?.active) return 'Start cooldown until 00:00 UTC'
  const mins = cooldown.minutesRemaining ?? 0
  const left = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`
  if (cooldown.manual) return `Cancel manual cooldown (${left} left)`
  return `Cooldown active${cooldown.reason ? ` — ${cooldown.reason}` : ''} (${left} left)`
}

/** Build the labels used by the right-click tray menu (pure, for tests). */
export function buildTrayMenuModel(input: {
  day: DayState | null
  cooldown: CooldownState | null | undefined
  settings: Pick<Settings, 'mode' | 'killSwitch' | 'goalType' | 'goalValue'>
  dayHistory: DayHistoryRow[]
  approvalsCount: number
  liveAllowed: boolean
  today?: string
}): TrayMenuModel {
  return {
    pnlTitle: formatTrayPnlTitle(input.day),
    modeLabel: modeLabel(input.settings, input.liveAllowed),
    cooldownLabel: cooldownLabel(input.cooldown),
    cooldownActive: input.cooldown?.active === true,
    cooldownManual: input.cooldown?.manual === true,
    killSwitchLabel: input.settings.killSwitch ? 'Kill switch ON — resume' : 'Engage kill switch',
    killSwitchOn: input.settings.killSwitch,
    approvalsCount: input.approvalsCount,
    monthly: computeMonthlyProgress(input.dayHistory, input.settings, input.today)
  }
}
