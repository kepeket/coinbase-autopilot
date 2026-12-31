import React, { useMemo, useState } from 'react'
import { ArrowUpRight, ArrowDownRight, Target, Activity, CalendarDays, BrainCircuit, Wallet, TrendingUp, RefreshCw, Trophy, Snowflake } from 'lucide-react'
import type { DashboardState } from '../../../shared/types'
import { computeMonthlyProgress } from '../../../shared/goal'
import { dayDisplayStatus, dayResultTone } from '../../../shared/day'
import { Badge, Card, EmptyState, Progress, Stat, fmtPct, fmtUsd, timeAgo } from '../ui'
import EquityCurve from '../components/EquityCurve'

const statusTone: Record<string, 'green' | 'gold' | 'red' | 'amber' | 'blue'> = {
  hit: 'green',
  over: 'gold',
  missed: 'red',
  pending: 'blue'
}

function signedUsd(n: number): string {
  return (n > 0 ? '+' : '') + fmtUsd(n)
}

export default function Dashboard({ state, refresh }: { state: DashboardState; refresh: () => Promise<void> }) {
  const [backfilling, setBackfilling] = useState(false)
  const [bfMsg, setBfMsg] = useState<string | null>(null)

  async function backfill() {
    setBackfilling(true)
    setBfMsg(null)
    try {
      const res = await window.api.bot.backfillHistory(14)
      setBfMsg(res.message)
      await refresh()
    } catch (e: any) {
      setBfMsg(e?.message || String(e))
    } finally {
      setBackfilling(false)
    }
  }

  const todayUtc = new Date().toISOString().slice(0, 10)
  const day = state.day
  const dayStatus = day ? dayDisplayStatus(day.date, day.goalStatus, todayUtc) : null
  const progress = day && day.goalUsdc > 0 ? (day.pnlNet / day.goalUsdc) * 100 : 0
  const pnlPositive = (day?.pnlNet ?? 0) >= 0
  const overAchieved = (day?.goalUsdc ?? 0) > 0 && (day?.pnlNet ?? 0) >= (day?.goalUsdc ?? 0)
  const overStatus = day?.goalStatus === 'over'
  const history = state.dayHistory.slice(0, 21).reverse()
  const pending = state.approvals.filter((a) => a.status === 'pending').length
  const llm = state.bot.llm
  const monthly = useMemo(
    () => computeMonthlyProgress(state.dayHistory, { goalType: state.settings.goalType, goalValue: state.settings.goalValue }),
    [state.dayHistory, state.settings.goalType, state.settings.goalValue]
  )
  const monthlyTargetGain = monthly ? monthly.targetEquity - monthly.baseline : 0
  const monthlyActualProgress =
    monthly && monthlyTargetGain > 0 ? ((monthly.actualEquity - monthly.baseline) / monthlyTargetGain) * 100 : 0
  const monthlyPaceProgress =
    monthly && monthlyTargetGain > 0 ? ((monthly.paceEquity - monthly.baseline) / monthlyTargetGain) * 100 : 0

  return (
    <div className="space-y-4">
      {/* Hero */}
      <Card className="relative overflow-hidden p-5">
        <div className="pointer-events-none absolute -right-24 -top-24 h-64 w-64 rounded-full bg-emerald-400/10 blur-3xl" />
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="text-xs uppercase tracking-widest text-slate-500">Today · {day?.date ?? '—'} UTC</div>
            <div className="mt-1 flex items-baseline gap-3">
              <span className="text-4xl font-semibold tabular-nums tracking-tight text-white">{fmtUsd(day?.equity ?? 0)}</span>
              <span
                className={
                  'flex items-center gap-1 text-sm font-medium ' +
                  (overStatus ? 'text-amber-300' : pnlPositive ? 'text-emerald-400' : 'text-rose-400')
                }
              >
                {pnlPositive ? <ArrowUpRight size={16} /> : <ArrowDownRight size={16} />}
                {fmtUsd(day?.pnlNet ?? 0)} ({fmtPct(day?.pnlPct ?? 0)})
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-400">
              {day && dayStatus ? (
                <Badge tone={statusTone[dayStatus] ?? 'slate'}>
                  {dayStatus === 'over' ? 'Overperformed' : dayStatus === 'hit' ? 'Goal reached' : dayStatus === 'pending' ? 'Goal in progress' : 'Goal missed'}
                </Badge>
              ) : null}
              {day?.overdrive ? <Badge tone="violet">Overdrive · tighter trail</Badge> : null}
              {day?.breakerTriggered ? <Badge tone="red">Daily loss breaker triggered</Badge> : null}
              {day?.equityFloor != null ? (
                <span title="Goal target plus estimated taker fee to liquidate open positions">
                  <Badge tone="amber">
                    Floor {fmtUsd(day.equityFloor)}
                    {day.floorTriggered ? ' · triggered' : ''}
                  </Badge>
                </span>
              ) : null}
              <span>
                {state.settings.goalType === 'pct' ? `${state.settings.goalValue}%` : fmtUsd(state.settings.goalValue)} daily goal → <strong className="text-slate-200">{fmtUsd(day?.goalUsdc ?? 0)}</strong>
              </span>
            </div>
            <div className="mt-1.5 text-[10px] text-slate-500">
              Marked in USDC/USD · day rolls at 00:00 UTC (anchored to previous close) · Coinbase UI shows EUR, so FX &amp; local-midnight boundary can differ
            </div>
            {state.cooldown?.active ? (
              state.cooldown.manual ? (
                <div className="mt-2 flex items-start gap-2 rounded-lg border border-sky-400/25 bg-sky-500/[0.08] px-2.5 py-1.5 text-[11px] leading-snug text-sky-200/90">
                  <Snowflake size={13} className="mt-0.5 shrink-0 text-sky-300" />
                  <span>
                    <strong className="text-sky-100">Manual cooldown</strong> — new entries paused until{' '}
                    <strong className="text-sky-100">{(state.cooldown.until || '').slice(11, 16)} UTC</strong>{' '}
                    ({state.cooldown.minutesRemaining != null && state.cooldown.minutesRemaining >= 60
                      ? `${Math.floor(state.cooldown.minutesRemaining / 60)}h ${state.cooldown.minutesRemaining % 60}m`
                      : `${state.cooldown.minutesRemaining ?? 0}m`}{' '}
                    left). Trailing stops, take-profits and exits stay active; cancel from the sidebar.
                  </span>
                </div>
              ) : (
                <div className="mt-2 rounded-lg border border-amber-300/25 bg-amber-400/[0.07] px-2.5 py-1.5 text-[11px] leading-snug text-amber-200/90">
                  Cooldown active{state.cooldown.reason ? ` — ${state.cooldown.reason}${state.cooldown.product ? ` · ${state.cooldown.product}` : ''}` : ' after a loss'}: new entries paused until{' '}
                  <strong className="text-amber-100">{(state.cooldown.until || '').slice(11, 16)} UTC</strong>{' '}
                  ({state.cooldown.minutesRemaining}m left). Trading resumes automatically; exits and stop ratchets stay active.
                </div>
              )
            ) : null}
          </div>

          <div className="w-full max-w-xs rounded-xl border border-white/10 bg-black/20 p-4">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">Progress to daily goal</span>
              <span className={'tabular-nums font-semibold ' + (overAchieved ? 'text-amber-200' : 'text-slate-100')}>
                {Math.max(0, progress).toFixed(1)}%
              </span>
            </div>
            <div className="mt-2">
              <Progress value={progress} tone={overAchieved ? 'gold' : 'green'} />
            </div>
            <div className="mt-2 flex justify-between gap-2 text-[11px] text-slate-500">
              <span>Start {fmtUsd(day?.startEquity ?? 0)}</span>
              {overAchieved ? (
                <span className="text-amber-300">+{fmtUsd((day?.pnlNet ?? 0) - (day?.goalUsdc ?? 0))} over goal</span>
              ) : (
                <span>Goal {fmtUsd(day?.goalUsdc ?? 0)}</span>
              )}
            </div>
          </div>
        </div>
      </Card>

      {/* 30-day compound goal tracker */}
      {monthly ? (
        <Card className="relative overflow-hidden p-5">
          <div
            className={
              'pointer-events-none absolute -right-24 -top-24 h-56 w-56 rounded-full blur-3xl ' +
              (monthly.onTrack ? 'bg-amber-400/10' : 'bg-rose-500/10')
            }
          />
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-200">
                <Trophy size={15} className="text-amber-300" /> Monthly compound goal
                {monthly.onTrack ? <Badge tone="gold">On track</Badge> : <Badge tone="red">Behind pace</Badge>}
                <span className="text-[11px] font-normal text-slate-500">
                  {monthly.monthKey} · month cycle {monthly.cycleStart} → {monthly.cycleEnd} · day {monthly.dayOfMonth} of{' '}
                  {monthly.daysInMonth}
                  {monthly.trackedStart !== monthly.cycleStart ? ` · tracking since ${monthly.trackedStart}` : ''}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-slate-500">
                Daily goal {monthly.dailyRatePct.toFixed(2)}%/day compounded over {monthly.trackedDaysTotal} tracked day
                {monthly.trackedDaysTotal === 1 ? '' : 's'} to month end from {fmtUsd(monthly.baseline)}
                {state.settings.goalType === 'amount' ? ' (fixed USDC goal ÷ baseline)' : ''}
              </div>
            </div>
            <div className="text-right">
              <div className="text-[10px] uppercase tracking-widest text-slate-500">Month-end target</div>
              <div className="text-2xl font-semibold tabular-nums tracking-tight text-amber-200">{fmtUsd(monthly.targetEquity)}</div>
              <div className="text-[11px] text-slate-400">+{fmtUsd(monthly.targetGain)} target gain</div>
            </div>
          </div>

          <div className="mt-4">
            <Progress
              value={monthlyActualProgress}
              marker={monthlyPaceProgress}
              tone={monthly.onTrack ? 'gold' : 'red'}
            />
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
              <span>{fmtUsd(monthly.baseline)} start</span>
              <span>
                Now <strong className="tabular-nums text-white">{fmtUsd(monthly.actualEquity)}</strong> · pace{' '}
                <strong className="tabular-nums text-slate-200">{fmtUsd(monthly.paceEquity)}</strong> · white marker = compounded pace
              </span>
              <span className="tabular-nums">{fmtUsd(monthly.targetEquity)} target</span>
            </div>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
              <div className="text-[10px] uppercase tracking-widest text-slate-500">Surplus vs pace</div>
              <div
                className={
                  'mt-1 text-lg font-semibold tabular-nums ' +
                  (monthly.onTrack ? 'text-amber-200' : 'text-rose-400')
                }
              >
                {signedUsd(monthly.surplusUsdc)}{' '}
                <span className="text-xs font-normal opacity-80">({fmtPct(monthly.surplusPct)})</span>
              </div>
              <div className="mt-0.5 text-[10px] leading-snug text-slate-500">
                Actual vs compounded target through yesterday ({monthly.completedDays} tracked day
                {monthly.completedDays === 1 ? '' : 's'} completed)
              </div>
            </div>
            <div className="rounded-xl border border-amber-300/15 bg-amber-400/[0.04] p-3">
              <div className="text-[10px] uppercase tracking-widest text-slate-500">Overperformance carried</div>
              <div className="mt-1 text-lg font-semibold tabular-nums text-amber-200">
                +{fmtUsd(monthly.overperformanceUsdc)}
              </div>
              <div className="mt-0.5 text-[10px] leading-snug text-slate-500">
                {monthly.daysOver} over · {monthly.daysHit} hit · {monthly.daysMissed} missed day
                {monthly.daysOver + monthly.daysHit + monthly.daysMissed === 1 ? '' : 's'} this month
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
              <div className="text-[10px] uppercase tracking-widest text-slate-500">Missed-goal drag</div>
              <div className="mt-1 text-lg font-semibold tabular-nums text-rose-400">{fmtUsd(monthly.missedUsdc)}</div>
              <div className="mt-0.5 text-[10px] leading-snug text-slate-500">
                Net vs daily goals:{' '}
                <span className={monthly.netVsDailyGoalsUsdc >= 0 ? 'text-amber-200' : 'text-rose-300'}>
                  {signedUsd(monthly.netVsDailyGoalsUsdc)}
                </span>
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
              <div className="text-[10px] uppercase tracking-widest text-slate-500">Rate needed from here</div>
              <div
                className={
                  'mt-1 text-lg font-semibold tabular-nums ' +
                  (monthly.onTrack ? 'text-emerald-300' : 'text-rose-400')
                }
              >
                {fmtPct(monthly.requiredDailyPct)} <span className="text-xs font-normal text-slate-500">/ day</span>
              </div>
              <div className="mt-0.5 text-[10px] leading-snug text-slate-500">
                vs {monthly.dailyRatePct.toFixed(2)}%/day target · {monthly.remainingDays} day
                {monthly.remainingDays === 1 ? '' : 's'} left in month incl. today
              </div>
            </div>
          </div>
        </Card>
      ) : null}

      {/* Stats */}
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Stat
          label="Realized P&L"
          value={<span className={(day?.realized ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}>{fmtUsd(day?.realized ?? 0)}</span>}
          sub="Closed + fee-adjusted (approx.)"
          icon={<TrendingUp size={15} />}
        />
        <Stat
          label="Unrealized P&L"
          value={<span className={(day?.unrealized ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}>{fmtUsd(day?.unrealized ?? 0)}</span>}
          sub={`${state.positions.length} open position${state.positions.length === 1 ? '' : 's'}`}
          icon={<Activity size={15} />}
        />
        <Stat label="USDC" value={fmtUsd(state.usdc.available)} sub={`${fmtUsd(state.usdc.hold)} on hold in orders`} icon={<Wallet size={15} />} />
        <Stat
          label="Fees paid today"
          value={fmtUsd(day?.fees ?? 0)}
          sub={`Maker ${(state.fees.maker * 100).toFixed(2)}% · Taker ${(state.fees.taker * 100).toFixed(2)}%`}
          icon={<Target size={15} />}
        />
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        {/* Equity curve */}
        <Card className="p-4 xl:col-span-2">
          <div className="mb-2 flex items-center justify-between">
            <div className="text-sm font-medium text-slate-200">Equity curve</div>
            <span className="text-[11px] text-slate-500" title="Only real tracked data is plotted — Coinbase deposits/transfers are not available via the CLI">
              tracked since first run · deposits/transfers excluded
            </span>
          </div>
          <EquityCurve points={state.equityCurve} />
        </Card>

        {/* Day history */}
        <Card className="p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
              <CalendarDays size={15} className="text-sky-400" /> Daily results
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-slate-500">last {history.length} days</span>
              <button
                onClick={backfill}
                disabled={backfilling}
                title="Sync Coinbase fills to refresh fees/cost basis (14 days). Equity history is only recorded while Autopilot runs."
                className="flex items-center gap-1 rounded-lg border border-white/10 bg-black/20 px-2 py-1 text-[10px] text-slate-300 transition hover:border-sky-400/30 hover:text-sky-200 disabled:opacity-40"
              >
                <RefreshCw size={10} className={backfilling ? 'animate-spin' : ''} /> {backfilling ? 'Syncing…' : 'Sync fills'}
              </button>
            </div>
          </div>
          {bfMsg ? <div className="mb-2 rounded-lg border border-sky-400/20 bg-sky-500/10 px-2 py-1.5 text-[10px] text-sky-200">{bfMsg}</div> : null}
          {history.length === 0 ? (
            <EmptyState title="No days recorded yet" sub="Results appear after the first UTC day rollover." />
          ) : (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {history.map((d) => {
                  const ds = dayDisplayStatus(d.date, d.status, todayUtc)
                  const tone = dayResultTone(d)
                  return (
                    <div
                      key={d.date}
                      title={`${d.date}: ${fmtUsd(d.pnlNet)} (${fmtPct(d.pnlPct)}) — ${ds === 'pending' ? 'in progress' : ds}`}
                      className={
                        'flex h-8 w-8 items-center justify-center rounded-lg border text-[10px] font-semibold ' +
                        (ds === 'pending'
                          ? 'day-pending'
                          : tone === 'gold'
                            ? 'border-amber-300/50 bg-amber-400/20 text-amber-200 shadow-[0_0_10px_rgba(251,191,36,0.12)]'
                            : tone === 'green'
                              ? 'border-emerald-400/40 bg-emerald-400/20 text-emerald-200'
                              : tone === 'red'
                                ? 'border-rose-400/25 bg-rose-500/10 text-rose-300/80'
                                : 'border-slate-400/20 bg-slate-500/10 text-slate-300/80')
                      }
                    >
                      {d.date.slice(8)}
                    </div>
                  )
                })}
              </div>
              <div className="flex flex-wrap items-center gap-3 px-0.5 text-[10px] text-slate-500">
                <span className="flex items-center gap-1">
                  <span className="h-2 w-2 rounded-sm bg-amber-300/80" /> ≥ target
                </span>
                <span className="flex items-center gap-1">
                  <span className="h-2 w-2 rounded-sm bg-emerald-400/80" /> ≥ +0.5% of target
                </span>
                <span className="flex items-center gap-1">
                  <span className="h-2 w-2 rounded-sm bg-slate-400/50" /> within ±0.5%
                </span>
                <span className="flex items-center gap-1">
                  <span className="h-2 w-2 rounded-sm bg-rose-400/70" /> &lt; −0.5% of target
                </span>
                <span className="flex items-center gap-1">
                  <span className="day-pending-swatch h-2 w-2 rounded-sm" /> in progress
                </span>
              </div>
              <div className="max-h-28 space-y-1 overflow-y-auto pr-1 text-[11px]">
                {[...state.dayHistory].slice(0, 7).map((d) => {
                  const ds = dayDisplayStatus(d.date, d.status, todayUtc)
                  const tone = dayResultTone(d)
                  return (
                    <div key={d.date} className="flex items-center justify-between rounded-md px-1.5 py-1 hover:bg-white/[0.03]">
                      <span className="flex items-center gap-1.5 text-slate-400">
                        {d.date}
                        {ds === 'pending' ? (
                          <span className="rounded border border-sky-400/25 bg-sky-500/10 px-1 py-px text-[9px] font-medium text-sky-300">in progress</span>
                        ) : null}
                      </span>
                      <span
                        className={
                          'tabular-nums ' +
                          (tone === 'gold'
                            ? 'text-amber-300'
                            : tone === 'green'
                              ? 'text-emerald-400'
                              : tone === 'red'
                                ? 'text-rose-400'
                                : 'text-slate-400')
                        }
                      >
                        {fmtUsd(d.pnlNet)} · {fmtPct(d.pnlPct)}
                      </span>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        {/* Open positions mini */}
        <Card className="p-4 xl:col-span-2">
          <div className="mb-3 flex items-center justify-between">
            <div className="text-sm font-medium text-slate-200">Positions</div>
            <span className="text-[11px] text-slate-500">{state.positions.length} open</span>
          </div>
          {state.positions.length === 0 ? (
            <EmptyState title="No open positions" sub="The bot opens positions once candidates pass the screen and you approve them." />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-slate-500">
                  <tr>
                    <th className="pb-2 font-medium">Product</th>
                    <th className="pb-2 text-right font-medium">Qty</th>
                    <th className="pb-2 text-right font-medium">Mark</th>
                    <th className="pb-2 text-right font-medium">Unrealized</th>
                    <th className="pb-2 text-right font-medium">Stop / TP</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {state.positions.map((p) => (
                    <tr key={p.product}>
                      <td className="py-2 font-medium text-slate-200">{p.product}</td>
                      <td className="py-2 text-right tabular-nums text-slate-300">{p.qty.toLocaleString('en-US', { maximumFractionDigits: 6 })}</td>
                      <td className="py-2 text-right tabular-nums text-slate-300">{p.mark ?? '—'}</td>
                      <td className={'py-2 text-right tabular-nums font-medium ' + ((p.unrealized ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
                        {p.unrealized == null ? '—' : fmtUsd(p.unrealized)}
                        {p.unrealizedPct != null ? <span className="ml-1 text-[10px] opacity-70">({fmtPct(p.unrealizedPct)})</span> : null}
                      </td>
                      <td className="py-2 text-right tabular-nums text-slate-400">
                        {p.stopPrice ?? '—'} / {p.tpPrice ?? '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        {/* LLM usage + quick info */}
        <Card className="p-4">
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
              <BrainCircuit size={15} className="text-violet-400" /> LLM usage
            </div>
            <Badge tone="violet">{state.settings.llm.model.split('/').pop()}</Badge>
          </div>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
              <div className="text-slate-500">Calls today</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums text-slate-100">{llm.callsToday}</div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
              <div className="text-slate-500">Tokens today</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums text-slate-100">{(llm.promptTokensToday + llm.completionTokensToday).toLocaleString()}</div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
              <div className="text-slate-500">Cost today</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums text-slate-100">${llm.costTodayUsd.toFixed(4)}</div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
              <div className="text-slate-500">Cost total</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums text-slate-100">${llm.costTotalUsd.toFixed(4)}</div>
            </div>
          </div>
          <div className="mt-3 space-y-1 text-[11px] text-slate-500">
            <div>Pending approvals: <span className="text-amber-300">{pending}</span></div>
            <div>Last cycle: {timeAgo(state.bot.lastCycleAt)} · monitor {timeAgo(state.bot.lastMonitorAt)}</div>
            <div>Next cycle: {state.bot.nextCycleAt ? new Date(state.bot.nextCycleAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}</div>
          </div>
        </Card>
      </div>
    </div>
  )
}
