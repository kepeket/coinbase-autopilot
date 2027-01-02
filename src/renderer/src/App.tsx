import React, { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  Bot,
  FlaskConical,
  LayoutDashboard,
  Lightbulb,
  ListFilter,
  MessageSquare,
  Power,
  RefreshCw,
  Settings as SettingsIcon,
  ShieldCheck,
  Smartphone,
  Snowflake,
  Sparkles,
  TrendingUp,
  Wallet,
  Wifi,
  WifiOff
} from 'lucide-react'
import type { AppInfo, DashboardState } from '../../shared/types'
import Onboarding from './pages/Onboarding'
import Dashboard from './pages/Dashboard'
import Positions from './pages/Positions'
import Candidates from './pages/Candidates'
import Foresight from './pages/Foresight'
import Approvals from './pages/Approvals'
import ActivityLog from './pages/Activity'
import LearningsPage from './pages/Learnings'
import StrategiesPage from './pages/Strategies'
import Chat from './pages/Chat'
import SettingsPage from './pages/Settings'
import PhonePage from './pages/Phone'
import { Badge, Button, fmtPct, fmtUsd, timeAgo } from './ui'

type NavKey = 'overview' | 'positions' | 'candidates' | 'foresight' | 'approvals' | 'activity' | 'learnings' | 'strategies' | 'chat' | 'phone' | 'settings'

const NAV: { key: NavKey; label: string; icon: React.ComponentType<any>; desc: string }[] = [
  { key: 'overview', label: 'Overview', icon: LayoutDashboard, desc: 'Equity, goal progress, daily results and live status' },
  { key: 'positions', label: 'Positions', icon: Wallet, desc: 'Open exposure, protective orders and trailing state' },
  { key: 'candidates', label: 'Candidates', icon: ListFilter, desc: 'Screened opportunities with fee-aware trade plans' },
  { key: 'foresight', label: 'Foresight', icon: TrendingUp, desc: 'Compound earning projections: real target vs playground scenarios' },
  { key: 'approvals', label: 'Approvals', icon: ShieldCheck, desc: 'Risky moves waiting for your decision' },
  { key: 'activity', label: 'Activity', icon: Activity, desc: 'Every decision, order and audit event' },
  { key: 'learnings', label: 'Learnings', icon: Lightbulb, desc: 'One plain-language lesson per day, generated from the live logs' },
  { key: 'strategies', label: 'Strategies', icon: FlaskConical, desc: 'Daily generated strategy candidates, benchmarks and activation' },
  { key: 'chat', label: 'Chat', icon: MessageSquare, desc: 'Steer the bot’s settings in natural language' },
  { key: 'phone', label: 'Phone', icon: Smartphone, desc: 'Phone access for alerts, approvals and push — over Tailscale Serve or a private HTTPS tunnel' },
  { key: 'settings', label: 'Settings', icon: SettingsIcon, desc: 'Goal, autonomy policy, risk caps, universe and LLM' }
]

export default function App() {
  const [state, setState] = useState<DashboardState | null>(null)
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null)
  const [nav, setNav] = useState<NavKey>('overview')
  const [running, setRunning] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const s = await window.api.getState()
      setState(s)
    } catch (e) {
      console.error('state fetch failed', e)
    }
  }, [])

  useEffect(() => {
    void refresh()
    const unsub = window.api.onUpdate(() => {
      void refresh()
    })
    return unsub
  }, [refresh])

  useEffect(() => {
    const unsub = window.api.onNavigateApprovals(() => {
      setNav('approvals')
      void refresh()
    })
    return unsub
  }, [refresh])

  useEffect(() => {
    let alive = true
    const load = () => {
      void window.api.app
        .info()
        .then((info) => {
          if (!alive) return
          setAppInfo(info)
          document.title = info.isDev ? 'Coinbase Trader DEV — live blocked' : 'Coinbase Trader — Autopilot'
        })
        .catch(() => {})
    }
    load()
    const unsubUpdate = window.api.app.onUpdateAvailable(() => load())
    return () => {
      alive = false
      unsubUpdate()
    }
  }, [])

  async function reloadApp() {
    try {
      await window.api.app.relaunch()
    } catch (e) {
      console.error('relaunch failed', e)
    }
  }

  async function runCycle() {
    setRunning(true)
    try {
      const s = await window.api.bot.runCycle()
      setState(s)
    } catch (e) {
      console.error(e)
    } finally {
      setRunning(false)
    }
  }

  async function toggleKill() {
    if (!state) return
    const next = !state.settings.killSwitch
    if (next) {
      const ok = window.confirm('Engage kill switch?\n\nThe bot stops all new actions immediately. Resting exchange orders (stops, limit orders) remain active until cancelled. You can resume from here at any time.')
      if (!ok) return
    }
    const s = await window.api.settings.update({ killSwitch: next })
    setState(s)
  }

  async function toggleManualCooldown() {
    if (!state) return
    const active = state.cooldown?.manual === true
    if (active) {
      const ok = window.confirm(
        'Cancel the manual cooldown?\n\nNew entries and adds will be allowed again immediately. Trailing stops, take-profits and exits keep running as usual.'
      )
      if (!ok) return
    }
    const s = await window.api.bot.manualCooldown(!active)
    setState(s)
  }

  if (!state) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="flex items-center gap-3 text-sm text-slate-400">
          <RefreshCw size={16} className="animate-spin text-emerald-400" /> Loading trader…
        </div>
      </div>
    )
  }

  if (!state.connected) {
    return <Onboarding state={state} refresh={refresh} />
  }

  const pending = state.approvals.filter((a) => a.status === 'pending').length
  const active = NAV.find((n) => n.key === nav)!
  const day = state.day
  const pnlUp = (day?.pnlNet ?? 0) >= 0
  const dayTone = day?.goalStatus === 'over' ? 'text-amber-300' : pnlUp ? 'text-emerald-400' : 'text-rose-400'
  const liveBlocked = appInfo?.isDev === true && state.settings.mode === 'live'
  const modeTone = liveBlocked ? 'red' : state.settings.mode === 'live' ? 'green' : state.settings.mode === 'dryrun' ? 'blue' : 'amber'
  const modeLabel = liveBlocked ? 'DEV · BLOCKED' : state.settings.mode === 'live' ? 'LIVE' : state.settings.mode === 'dryrun' ? 'DRY-RUN' : 'PAPER'
  const update = appInfo?.update

  return (
    <div className="flex h-screen w-screen overflow-hidden">
      {/* Sidebar */}
      <aside className="flex w-[232px] shrink-0 flex-col border-r border-white/[0.06] bg-black/30 pb-4 pl-3 pr-3 pt-12">
        <div className="mb-5 flex items-center gap-2.5 px-2">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-400 to-sky-500 text-slate-950 shadow-[0_0_24px_rgba(52,211,153,0.3)]">
            <Bot size={19} />
          </div>
          <div>
            <div className="text-sm font-semibold tracking-tight text-white">Autopilot</div>
            <div className="text-[10px] uppercase tracking-widest text-slate-500">Coinbase spot</div>
          </div>
        </div>

        <nav className="flex flex-1 flex-col gap-0.5">
          {NAV.map((item) => {
            const Icon = item.icon
            const isActive = nav === item.key
            return (
              <button
                key={item.key}
                onClick={() => setNav(item.key)}
                className={
                  'group flex items-center justify-between rounded-xl px-3 py-2 text-sm transition ' +
                  (isActive ? 'bg-white/[0.08] text-white shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)]' : 'text-slate-400 hover:bg-white/[0.04] hover:text-slate-200')
                }
              >
                <span className="flex items-center gap-2.5">
                  <Icon size={16} className={isActive ? 'text-emerald-400' : 'text-slate-500 group-hover:text-slate-300'} />
                  {item.label}
                </span>
                {item.key === 'approvals' && pending > 0 ? (
                  <span className="rounded-full bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">{pending}</span>
                ) : null}
              </button>
            )
          })}
        </nav>

        <div className="mt-4 space-y-2 rounded-2xl border border-white/[0.07] bg-white/[0.03] p-3">
          <div className="flex items-center justify-between text-[11px]">
            <span className="flex items-center gap-1.5 text-slate-400">
              {state.connected ? <Wifi size={12} className="text-emerald-400" /> : <WifiOff size={12} className="text-rose-400" />}
              Coinbase
            </span>
            <Badge tone={modeTone}>{modeLabel}</Badge>
          </div>
          <div className="text-[10px] text-slate-500">
            next cycle {state.bot.nextCycleAt ? new Date(state.bot.nextCycleAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}
          </div>
          <div className="flex items-center justify-between text-[10px] text-slate-500">
            <span>v{appInfo?.version ?? '—'}</span>
            {appInfo?.isDev ? <span className="font-semibold text-amber-300">DEV · live blocked</span> : <span>Production</span>}
          </div>
          <div className="mt-1 grid grid-cols-1 gap-1.5">
            <button
              onClick={toggleKill}
              className={
                'flex w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ' +
                (state.settings.killSwitch
                  ? 'border-rose-400/40 bg-rose-500/20 text-rose-200 hover:bg-rose-500/30'
                  : 'border-white/10 bg-black/20 text-slate-300 hover:border-rose-400/30 hover:text-rose-200')
              }
            >
              <Power size={12} /> {state.settings.killSwitch ? 'KILL ON — resume' : 'Kill switch'}
            </button>
            <button
              onClick={toggleManualCooldown}
              title={
                state.cooldown?.manual
                  ? 'New entries paused until UTC midnight — ratchets and exits stay active. Click to cancel.'
                  : 'Pause new entries until the end of the UTC day; trailing stops/take-profits stay active.'
              }
              className={
                'flex w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ' +
                (state.cooldown?.manual
                  ? 'border-sky-400/40 bg-sky-500/20 text-sky-200 hover:bg-sky-500/30'
                  : 'border-white/10 bg-black/20 text-slate-300 hover:border-sky-400/30 hover:text-sky-200')
              }
            >
              <Snowflake size={12} /> {state.cooldown?.manual ? 'Cooldown ON · cancel' : 'Cooldown · to 00:00 UTC'}
            </button>
          </div>
        </div>
      </aside>

      {/* Main */}
      <div className="flex min-w-0 flex-1 flex-col">
        {appInfo?.isDev ? (
          <div className="flex items-center justify-center gap-2 border-b border-amber-300/25 bg-amber-400/10 px-4 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-200">
            <ShieldCheck size={12} /> Dev build · separate dev database · live trading disabled
          </div>
        ) : null}
        <header className="drag-region flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.05] px-6 py-3.5">
          <div className="min-w-0">
            <div className="text-base font-semibold tracking-tight text-white">{active.label}</div>
            <div className="truncate text-[11px] text-slate-500">{active.desc}</div>
          </div>
          <div className="no-drag flex flex-wrap items-center gap-2">
            {day ? (
              <div className="flex items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-1.5 text-xs">
                <span className="text-slate-500">Day</span>
                <span className={'font-semibold tabular-nums ' + dayTone}>
                  {fmtUsd(day.pnlNet)} · {fmtPct(day.pnlPct)}
                </span>
              </div>
            ) : null}
            {state.cooldown?.active ? (
              <Badge tone={state.cooldown.manual ? 'blue' : 'amber'} className={state.cooldown.manual ? 'border-sky-400/40' : 'border-amber-300/40'}>
                {state.cooldown.manual ? <Snowflake size={11} /> : null}
                {state.cooldown.manual ? 'Manual cooldown' : 'Cooldown'} ·{' '}
                {state.cooldown.minutesRemaining != null && state.cooldown.minutesRemaining >= 60
                  ? `${Math.floor(state.cooldown.minutesRemaining / 60)}h ${state.cooldown.minutesRemaining % 60}m`
                  : `${state.cooldown.minutesRemaining ?? 0}m`}
              </Badge>
            ) : null}
            {state.settings.mode === 'dryrun' ? <Badge tone="blue">Dry-run · production data, no actions</Badge> : null}
            {state.settings.killSwitch ? <Badge tone="red">Kill switch engaged</Badge> : null}
            <Button variant="outline" size="sm" onClick={runCycle} disabled={running || state.settings.killSwitch}>
              <RefreshCw size={13} className={running ? 'animate-spin' : ''} /> {running ? 'Running cycle…' : 'Run cycle'}
            </Button>
          </div>
        </header>

        {update?.available ? (
          <div className="mx-6 mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300/35 bg-gradient-to-r from-amber-400/15 via-yellow-300/10 to-transparent px-3.5 py-2.5 text-xs text-amber-100 shadow-[0_0_24px_rgba(251,191,36,0.08)]">
            <span className="flex items-center gap-2">
              <Sparkles size={14} className="text-amber-300" />
              <span>
                <strong>New version v{update.version}</strong> is installed (running v{update.currentVersion}). Your database and
                live settings are kept.
              </span>
            </span>
            <Button variant="gold" size="sm" onClick={reloadApp}>
              <RefreshCw size={13} /> Click to reload
            </Button>
          </div>
        ) : null}

        {state.bot.lastError ? (
          <div className="mx-6 mt-3 rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            Last issue: {state.bot.lastError}
          </div>
        ) : null}

        {(() => {
          const untradable = state.positions.filter((p) => p.tradable === false && !p.excluded)
          if (!untradable.length) return null
          return (
            <div className="mx-6 mt-3 flex items-start gap-2 rounded-xl border border-amber-300/30 bg-amber-400/[0.08] px-3 py-2 text-xs text-amber-100">
              <ShieldCheck size={14} className="mt-0.5 shrink-0 text-amber-300" />
              <span>
                <strong>Manual holding outside the tradable universe:</strong>{' '}
                {untradable.map((p) => `${p.product} (${p.qty})`).join(', ')} — the Coinbase CLI doesn't list{' '}
                {untradable.length === 1 ? 'this pair' : 'these pairs'}, so the bot can't place stops/TPs or exit; manage in Coinbase.
              </span>
            </div>
          )
        })()}

        <main className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {nav === 'overview' ? <Dashboard state={state} refresh={refresh} /> : null}
          {nav === 'positions' ? <Positions state={state} refresh={refresh} /> : null}
          {nav === 'candidates' ? <Candidates state={state} refresh={refresh} /> : null}
          {nav === 'foresight' ? <Foresight state={state} /> : null}
          {nav === 'approvals' ? <Approvals state={state} refresh={refresh} /> : null}
          {nav === 'activity' ? <ActivityLog state={state} /> : null}
          {nav === 'learnings' ? <LearningsPage /> : null}
          {nav === 'strategies' ? <StrategiesPage /> : null}
          {nav === 'chat' ? <Chat state={state} refresh={refresh} /> : null}
          {nav === 'phone' ? <PhonePage /> : null}
          {nav === 'settings' ? <SettingsPage state={state} refresh={refresh} /> : null}
          <div className="mt-4 text-center text-[10px] text-slate-600">
            last monitor {timeAgo(state.bot.lastMonitorAt)} · cycle {state.bot.cycleCount} · fees maker {(state.fees.maker * 100).toFixed(2)}% / taker {(state.fees.taker * 100).toFixed(2)}%
          </div>
        </main>
      </div>
    </div>
  )
}
