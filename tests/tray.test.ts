import { describe, expect, it } from 'vitest'
import { buildTrayMenuModel, formatTrayPnlTitle } from '../src/shared/tray'
import { createDefaultSettings } from '../src/shared/defaults'
import type { DayHistoryRow, DayState } from '../src/shared/types'

function day(pnlPct: number, pnlNet = 1): DayState {
  return {
    date: '2027-01-01',
    startEquity: 200,
    equity: 200 + pnlNet,
    realized: pnlNet,
    unrealized: 0,
    fees: 0,
    pnlNet,
    pnlPct,
    goalType: 'pct',
    goalValue: 6,
    goalUsdc: 12,
    goalStatus: pnlNet > 0 ? 'hit' : 'missed',
    overdrive: false,
    equityFloor: null,
    floorArmed: false,
    floorTriggered: false,
    breakerTriggered: false
  }
}

describe('tray title formatting', () => {
  it('formats signed one-decimal P&L %', () => {
    expect(formatTrayPnlTitle(day(1.234))).toBe('+1.2%')
    expect(formatTrayPnlTitle(day(-0.46))).toBe('-0.5%')
    expect(formatTrayPnlTitle(day(0))).toBe('0.0%')
    expect(formatTrayPnlTitle(day(12))).toBe('+12.0%')
  })

  it('returns empty string without a day or pct', () => {
    expect(formatTrayPnlTitle(null)).toBe('')
    expect(formatTrayPnlTitle(undefined)).toBe('')
    expect(formatTrayPnlTitle({ ...day(0), pnlPct: NaN })).toBe('')
  })
})

describe('tray menu model', () => {
  const settings = createDefaultSettings()
  const history: DayHistoryRow[] = [
    { date: '2026-12-31', startEquity: 200, equity: 212, pnlNet: 12, pnlPct: 6, goalUsdc: 12, status: 'hit', goalType: 'pct', goalValue: 6, trades: 2 },
    { date: '2027-01-01', startEquity: 212, equity: 215, pnlNet: 3, pnlPct: 1.4, goalUsdc: 12.72, status: 'missed', goalType: 'pct', goalValue: 6, trades: 1 }
  ]

  it('exposes cooldown start/open states', () => {
    const idle = buildTrayMenuModel({
      day: day(1.4, 3),
      cooldown: { active: false },
      settings,
      dayHistory: history,
      approvalsCount: 0,
      liveAllowed: true,
      today: '2027-01-01'
    })
    expect(idle.pnlTitle).toBe('+1.4%')
    expect(idle.cooldownActive).toBe(false)
    expect(idle.cooldownLabel).toBe('Start cooldown until 00:00 UTC')
    expect(idle.killSwitchLabel).toBe('Engage kill switch')
    expect(idle.modeLabel).toBe('PAPER')

    const manual = buildTrayMenuModel({
      day: day(1.4, 3),
      cooldown: { active: true, manual: true, minutesRemaining: 125, until: '2027-01-02T00:00:00.000Z' } as any,
      settings,
      dayHistory: history,
      approvalsCount: 2,
      liveAllowed: true,
      today: '2027-01-01'
    })
    expect(manual.cooldownManual).toBe(true)
    expect(manual.cooldownLabel).toBe('Cancel manual cooldown (2h 5m left)')
    expect(manual.approvalsCount).toBe(2)

    const loss = buildTrayMenuModel({
      day: day(-1.4, -3),
      cooldown: { active: true, manual: false, minutesRemaining: 42, reason: 'stop-loss fill' } as any,
      settings: { ...settings, killSwitch: true, mode: 'live' },
      dayHistory: history,
      approvalsCount: 0,
      liveAllowed: false,
      today: '2027-01-01'
    })
    expect(loss.cooldownLabel).toBe('Cooldown active — stop-loss fill (42m left)')
    expect(loss.killSwitchOn).toBe(true)
    expect(loss.killSwitchLabel).toBe('Kill switch ON — resume')
    expect(loss.modeLabel).toBe('DEV · BLOCKED')
    expect(loss.pnlTitle).toBe('-1.4%')
  })

  it('computes monthly goal progress from day history', () => {
    const model = buildTrayMenuModel({
      day: day(1.4, 3),
      cooldown: { active: false },
      settings,
      dayHistory: history,
      approvalsCount: 0,
      liveAllowed: true,
      today: '2027-01-01'
    })
    expect(model.monthly?.monthKey).toBe('2027-01')
    expect(model.monthly?.trackedStart).toBe('2027-01-01')
    expect(model.monthly?.baseline).toBe(212)
    expect(model.monthly?.actualEquity).toBe(215)
  })
})
