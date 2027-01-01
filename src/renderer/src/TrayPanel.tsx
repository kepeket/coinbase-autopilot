import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ArrowDownRight,
  ArrowUpRight,
  Bot,
  ExternalLink,
  Power,
  RefreshCw,
  ShieldCheck,
  Snowflake,
  Target,
  Trophy
} from 'lucide-react'
import type { AppInfo, DashboardState } from '../../shared/types'
import { computeMonthlyProgress } from '../../shared/goal'
import { dayDisplayStatus } from '../../shared/day'
import { Badge, Button, Card, Progress, fmtPct, fmtUsd, timeAgo } from './ui'

const statusTone: Record<string, 'green' | 'gold' | 'red' | 'amber' | 'blue'> = {
  hit: 'green',
  over: 'gold',
  missed: 'red',
  pending: 'blue'
}

function signedUsd(n: number): string {
  return (n > 0 ? '+' : '') + fmtUsd(n)
}

/** Rich menu-bar popup (loaded in a small frameless window with #tray). */
export default function TrayPanel() {
  const [state, setState] = useState<DashboardState | null>(null)
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null)

  const refresh = useCallback(async () => {
    try {
      setState(await window.api.getState())
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => {
    void refresh()
    void window.api.app.info().then(setAppInfo).catch(() => {})
    const unsub = window.api.onUpdate(() => void refresh())
    const onFocus = () => void refresh()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void window.api.tray.hide()
    }
    window.addEventListener('focus', onFocus)
    window.addEventListener('keydown', onKey)
    const timer = window.setInterval(() => void refresh(), 15_000)
    return () => {
      unsub()
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('keydown', onKey)
      window.clearInterval(timer)
    }
  }, [refresh])

  const monthly = useMemo(
    () =>
      state
        ? computeMonthlyProgress(state.dayHistory, { goalType: state.settings.goalType, goalValue: state.settings.goalValue })
        : null,
    [state?.dayHistory, state?.settings.goalType, state?.settings.goalValue]
  )

  async function toggleKill() {
    if (!state) return
    const next = !state.settings.killSwitch
    if (next) {
      const ok = window.confirm('Engage kill switch?\n\nThe bot stops all new actions immediately. Resting exchange orders remain active. You can resume at any time.')
      if (!ok) return
    }
    setState(await window.api.settings.update({ killSwitch: next }))
  }

  async function toggleCooldown() {
    if (!state) return
    const active = state.cooldown?.manual === true
    if (active) {
      const ok = window.confirm('Cancel the manual cooldown?\n\nNew entries and adds will be allowed again immediately. Exits and stops keep running.')
      if (!ok) return
    }
    setState(await window.api.bot.manualCooldown(!active))
  }

  if (!state) {
    return (
      <div className="tray-frame">
        <div className="tray-panel items-center justify-center">
          <RefreshCw size={16} className="animate-spin text-emerald-400" />
        </div>
      </div>
    )
  }

  const day = state.day
  const todayUtc = new Date().toISOString().slice(0, 10)
  const dayStatus = day ? dayDisplayStatus(day.date, day.goalStatus, todayUtc) : null
  const progress = day && day.goalUsdc > 0 ? (day.pnlNet / day.goalUsdc) * 100 : 0
  const pnlPositive = (day?.pnlNet ?? 0) >= 0
  const overAchieved = (day?.goalUsdc ?? 0) > 0 && (day?.pnlNet ?? 0) >= (day?.goalUsdc ?? 0)
  const pending = state.approvals.filter((a) => a.status === 'pending').length
  const liveBlocked = appInfo?.isDev === true && state.settings.mode === 'live'
  const modeTone = liveBlocked ? 'red' : state.settings.mode === 'live' ? 'green' : state.settings.mode === 'dryrun' ? 'blue' : 'amber'
  const modeLabel = liveBlocked ? 'DEV · BLOCKED' : state.settings.mode === 'live' ? 'LIVE' : state.settings.mode === 'dryrun' ? 'DRY-RUN' : 'PAPER'
  const monthlyTargetGain = monthly ? monthly.targetEquity - monthly.baseline : 0
  const monthlyActualProgress = monthly && monthlyTargetGain > 0 ? ((monthly.actualEquity - monthly.baseline) / monthlyTargetGain) * 100 : 0
  const monthlyPaceProgress = monthly && monthlyTargetGain > 0 ? ((monthly.paceEquity - monthly.baseline) / monthlyTargetGain) * 100 : 0

  return (
    <div className="tray-frame">
      <div className="tray-panel">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-400 to-sky-500 text-slate-950 shadow-[0_0_18px_rgba(52,211,153,0.3)]">
              <Bot size={17} />
            </div>
            <div>
              <div className="text-sm font-semibold leading-tight tracking-tight text-white">Autopilot</div>
              <div className="text-[10px] uppercase tracking-widest text-slate-500">Coinbase spot</div>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {state.cooldown?.active ? (
              <Badge tone={state.cooldown.manual ? 'blue' : 'amber'}>
                {state.cooldown.manual ? <Snowflake size={10} /> : null}
                {state.cooldown.manual ? 'Cooldown' : 'Cooldown'} · {state.cooldown.minutesRemaining ?? 0}m
              </Badge>
            ) : null}
            {state.settings.killSwitch ? <Badge tone="red">Kill switch</Badge> : null}
            <Badge tone={modeTone}>{modeLabel}</Badge>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3.5">
          {/* Today */}
          <Card className="relative overflow-hidden p-3.5">
            <div className="pointer-events-none absolute -right-16 -top-16 h-40 w-40 rounded-full bg-emerald-400/10 blur-3xl" />
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="text-[10px] uppercase tracking-widest text-slate-500">Today · {day?.date ?? todayUtc} UTC</div>
                <div className="mt-1 flex items-baseline gap-2">
                  <span className="text-2xl font-semibold tabular-nums tracking-tight text-white">{fmtUsd(day?.equity ?? 0)}</span>
                  <span
                    className={
                      'flex items-center gap-0.5 text-xs font-medium ' +
                      (day?.goalStatus === 'over' ? 'text-amber-300' : pnlPositive ? 'text-emerald-400' : 'text-rose-400')
                    }
                  >
                    {pnlPositive ? <ArrowUpRight size={14} /> : <ArrowDownRight size={14} />}
                    {fmtUsd(day?.pnlNet ?? 0)} ({fmtPct(day?.pnlPct ?? 0)})
                  </span>
                </div>
              </div>
              {day && dayStatus ? (
                <Badge tone={statusTone[dayStatus] ?? 'slate'}>
                  {dayStatus === 'over' ? 'Over goal' : dayStatus === 'hit' ? 'Goal hit' : dayStatus === 'pending' ? 'In progress' : 'Missed'}
                </Badge>
              ) : null}
            </div>

            <div className="mt-3">
              <div className="flex items-center justify-between text-[11px]">
                <span className="flex items-center gap-1.5 text-slate-400">
                  <Target size={12} className="text-emerald-400/80" /> Progress to daily goal
                </span>
                <span className={'font-semibold tabular-nums ' + (overAchieved ? 'text-amber-200' : 'text-slate-100')}>
                  {Math.max(0, progress).toFixed(1)}%
                </span>
              </div>
              <div className="mt-1.5">
                <Progress value={progress} tone={overAchieved ? 'gold' : 'green'} />
              </div>
              <div className="mt-1.5 flex justify-between gap-2 text-[10px] text-slate-500">
                <span>Start {fmtUsd(day?.startEquity ?? 0)}</span>
                {overAchieved ? (
                  <span className="text-amber-300">+{fmtUsd((day?.pnlNet ?? 0) - (day?.goalUsdc ?? 0))} over goal</span>
                ) : (
                  <span>Goal {fmtUsd(day?.goalUsdc ?? 0)}</span>
                )}
              </div>
            </div>

            {state.cooldown?.active ? (
              <div
                className={
                  'mt-2.5 rounded-lg border px-2.5 py-1.5 text-[10px] leading-snug ' +
                  (state.cooldown.manual
                    ? 'border-sky-400/25 bg-sky-500/[0.08] text-sky-200/90'
                    : 'border-amber-300/25 bg-amber-400/[0.07] text-amber-200/90')
                }
              >
                {state.cooldown.manual ? 'Manual cooldown' : 'Cooldown'} — new entries paused until{' '}
                <strong>{(state.cooldown.until || '').slice(11, 16)} UTC</strong> ({state.cooldown.minutesRemaining ?? 0}m left).
                Exits and stops stay active.
              </div>
            ) : null}
          </Card>

          {/* Monthly compound goal */}
          {monthly ? (
            <Card className="relative overflow-hidden p-3.5">
              <div
                className={
                  'pointer-events-none absolute -right-16 -top-16 h-36 w-36 rounded-full blur-3xl ' +
                  (monthly.onTrack ? 'bg-amber-400/10' : 'bg-rose-500/10')
                }
              />
              <div className="flex items-start justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-slate-200">
                  <Trophy size={13} className="text-amber-300" /> Monthly compound goal
                  {monthly.onTrack ? <Badge tone="gold">On track</Badge> : <Badge tone="red">Behind pace</Badge>}
                </div>
                <div className="text-right">
                  <div className="text-[9px] uppercase tracking-widest text-slate-500">Month-end target</div>
                  <div className="text-base font-semibold tabular-nums leading-tight text-amber-200">{fmtUsd(monthly.targetEquity)}</div>
                </div>
              </div>
              <div className="mt-1 text-[10px] text-slate-500">
                {monthly.monthKey} · day {monthly.dayOfMonth} of {monthly.daysInMonth} · daily goal {monthly.dailyRatePct.toFixed(2)}%
              </div>
              <div className="mt-2.5">
                <Progress value={monthlyActualProgress} marker={monthlyPaceProgress} tone={monthly.onTrack ? 'gold' : 'red'} />
                <div className="mt-1.5 flex items-center justify-between text-[10px] text-slate-500">
                  <span>{fmtUsd(monthly.baseline)} start</span>
                  <span>
                    Now <strong className="tabular-nums text-white">{fmtUsd(monthly.actualEquity)}</strong> · pace{' '}
                    <strong className="tabular-nums text-slate-200">{fmtUsd(monthly.paceEquity)}</strong>
                  </span>
                </div>
              </div>
              <div className="mt-2.5 grid grid-cols-3 gap-2">
                <div className="rounded-lg border border-white/[0.07] bg-black/20 p-2">
                  <div className="text-[9px] uppercase tracking-widest text-slate-500">vs pace</div>
                  <div className={'mt-0.5 text-xs font-semibold tabular-nums ' + (monthly.onTrack ? 'text-amber-200' : 'text-rose-400')}>
                    {signedUsd(monthly.surplusUsdc)}
                  </div>
                  <div className="text-[9px] tabular-nums text-slate-500">{fmtPct(monthly.surplusPct)}</div>
                </div>
                <div className="rounded-lg border border-white/[0.07] bg-black/20 p-2">
                  <div className="text-[9px] uppercase tracking-widest text-slate-500">Need / day</div>
                  <div className={'mt-0.5 text-xs font-semibold tabular-nums ' + (monthly.onTrack ? 'text-emerald-300' : 'text-rose-400')}>
                    {fmtPct(monthly.requiredDailyPct)}
                  </div>
                  <div className="text-[9px] text-slate-500">{monthly.remainingDays}d left</div>
                </div>
                <div className="rounded-lg border border-white/[0.07] bg-black/20 p-2">
                  <div className="text-[9px] uppercase tracking-widest text-slate-500">Days</div>
                  <div className="mt-0.5 text-xs font-semibold tabular-nums">
                    <span className="text-amber-200">{monthly.daysOver}</span>
                    <span className="text-slate-600"> / </span>
                    <span className="text-emerald-300">{monthly.daysHit}</span>
                    <span className="text-slate-600"> / </span>
                    <span className="text-rose-400">{monthly.daysMissed}</span>
                  </div>
                  <div className="text-[9px] text-slate-500">over · hit · miss</div>
                </div>
              </div>
            </Card>
          ) : null}

          {/* Quick controls */}
          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={toggleKill}
              className={
                'flex items-center justify-center gap-1.5 rounded-xl border px-2 py-2 text-[11px] font-medium transition ' +
                (state.settings.killSwitch
                  ? 'border-rose-400/40 bg-rose-500/20 text-rose-200 hover:bg-rose-500/30'
                  : 'border-white/10 bg-black/20 text-slate-300 hover:border-rose-400/30 hover:text-rose-200')
              }
            >
              <ShieldCheck size={12} /> {state.settings.killSwitch ? 'Kill ON — resume' : 'Kill switch'}
            </button>
            <button
              onClick={toggleCooldown}
              className={
                'flex items-center justify-center gap-1.5 rounded-xl border px-2 py-2 text-[11px] font-medium transition ' +
                (state.cooldown?.manual
                  ? 'border-sky-400/40 bg-sky-500/20 text-sky-200 hover:bg-sky-500/30'
                  : 'border-white/10 bg-black/20 text-slate-300 hover:border-sky-400/30 hover:text-sky-200')
              }
            >
              <Snowflake size={12} /> {state.cooldown?.manual ? 'Cooldown ON — cancel' : 'Cooldown to 00 UTC'}
            </button>
          </div>
        </div>

        {/* Footer */}
        <div className="border-t border-white/[0.06] bg-black/20 px-3.5 py-2.5">
          <div className="mb-2 flex items-center justify-between gap-2 text-[10px] text-slate-500">
            <span>
              {state.positions.length} position{state.positions.length === 1 ? '' : 's'} · {pending} approval{pending === 1 ? '' : 's'} · cycle{' '}
              {timeAgo(state.bot.lastMonitorAt)}
            </span>
            <span>{state.settings.killSwitch ? 'paused' : state.bot.running ? 'running' : 'stopped'}</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Button variant="outline" size="sm" onClick={() => void window.api.app.showMain()}>
              <ExternalLink size={12} /> Open app
            </Button>
            <Button
              variant={pending > 0 ? 'gold' : 'outline'}
              size="sm"
              onClick={() => void window.api.app.showMain('approvals')}
            >
              Approvals{pending > 0 ? ` (${pending})` : ''}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
