import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Bell,
  Bot,
  BrainCircuit,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FlaskConical,
  House,
  Inbox,
  Info,
  Lightbulb,
  LoaderCircle,
  Lock,
  MessageSquare,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Snowflake,
  Sparkles,
  TrendingDown,
  TrendingUp,
  User,
  Wifi,
  WifiOff,
  X
} from 'lucide-react'
import { ACTION_LABELS } from '@shared/types'
import type { ApprovalView, ChatMessage } from '@shared/types'
import type { Lesson } from '@shared/learnings'
import type { StrategyBench, StrategyDayResult, StrategyEntry } from '@shared/strategies'
import { dayDisplayStatus } from '@shared/day'
import type {
  CompanionAlertSeverity,
  CompanionAlertView,
  CompanionAlertsPayload,
  CompanionApprovalsPayload,
  CompanionChatPayload,
  CompanionLearningsPayload,
  CompanionOverview,
  CompanionPosition,
  CompanionSessionInfo,
  CompanionStrategyDetailPayload,
  CompanionStrategyListPayload
} from '@shared/companion'
import { api, ApiError, onUnauthorized, setCsrfToken, type SessionResponse } from './api'
import { clamp, clockTime, fmtPct, fmtPrice, fmtQty, fmtUsd, timeAgo, utcTime } from './format'

type Tab = 'overview' | 'approvals' | 'alerts' | 'learnings' | 'strategies' | 'chat'
type Toast = { tone: 'ok' | 'err' | 'info'; text: string }

function Card({ className = '', children }: { className?: string; children: React.ReactNode }) {
  return <div className={`rounded-2xl border border-white/[0.07] bg-white/[0.04] shadow-[0_8px_30px_rgba(0,0,0,0.22)] backdrop-blur-xl ${className}`}>{children}</div>
}

type Tone = 'slate' | 'green' | 'red' | 'amber' | 'blue' | 'violet' | 'gold'
const TONE_BADGE: Record<Tone, string> = {
  slate: 'bg-slate-500/15 text-slate-300 border-slate-400/20',
  green: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/25',
  red: 'bg-rose-500/15 text-rose-300 border-rose-400/25',
  amber: 'bg-amber-500/15 text-amber-300 border-amber-400/25',
  blue: 'bg-sky-500/15 text-sky-300 border-sky-400/25',
  violet: 'bg-violet-500/15 text-violet-300 border-violet-400/25',
  gold: 'bg-amber-400/15 text-amber-200 border-amber-300/40'
}
const TONE_BAR: Record<string, string> = {
  green: 'from-emerald-400 to-teal-300',
  blue: 'from-sky-400 to-indigo-400',
  amber: 'from-amber-400 to-yellow-300',
  gold: 'from-amber-300 via-yellow-300 to-amber-400',
  red: 'from-rose-500 to-orange-400'
}

function Badge({ tone = 'slate', children, className = '' }: { tone?: Tone; children: React.ReactNode; className?: string }) {
  return <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase leading-none tracking-wide ${TONE_BADGE[tone]} ${className}`}>{children}</span>
}

function ProgressBar({ pct, tone = 'green', marker }: { pct: number; tone?: string; marker?: number }) {
  const width = clamp(pct, 0, 100)
  const markerPct = marker === undefined ? null : clamp(marker, 0, 100)
  return (
    <div className="relative h-2 w-full rounded-full bg-white/[0.07]">
      <div className={`h-full rounded-full bg-gradient-to-r transition-all duration-500 ${TONE_BAR[tone] || TONE_BAR.green}`} style={{ width: `${width}%` }} />
      {markerPct !== null ? <div className="absolute -top-1 h-4 w-0.5 -translate-x-1/2 rounded-full bg-white/85 shadow-[0_0_6px_rgba(255,255,255,0.7)]" style={{ left: `${markerPct}%` }} /> : null}
    </div>
  )
}

function modeMeta(ov: Pick<CompanionOverview, 'mode' | 'dryRun' | 'liveAllowed'>): { label: string; tone: Tone } {
  if (ov.mode === 'live' && ov.liveAllowed) return { label: 'Live', tone: 'green' }
  if (ov.mode === 'paper') return { label: 'Paper', tone: 'amber' }
  return { label: 'Dry-run', tone: 'blue' }
}

// ---------------------------------------------------------------------------
// Pairing / session
// ---------------------------------------------------------------------------

function PairScreen({ initialCode, initialError, onPaired }: { initialCode: string; initialError: string | null; onPaired: (s: CompanionSessionInfo) => void }) {
  const [code, setCode] = useState(initialCode)
  const [name, setName] = useState(() => (/Android/i.test(navigator.userAgent) ? 'Android phone' : /iPhone|iPad/i.test(navigator.userAgent) ? 'iPhone' : 'Phone'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(initialError)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!code.trim()) {
      setError('Enter the pairing code from the desktop app.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const res = await api.pair(code, name)
      setCsrfToken(res.csrfToken)
      onPaired(res)
    } catch (err: any) {
      setError(err?.message || 'Pairing failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto flex min-h-[100dvh] w-full max-w-[520px] flex-col justify-center px-5 py-10">
      <div className="mb-6 flex flex-col items-center text-center">
        <img src="/icon-192.png" alt="" className="h-16 w-16 rounded-2xl shadow-[0_0_36px_rgba(52,211,153,0.3)]" />
        <h1 className="mt-4 text-2xl font-semibold tracking-tight text-white">Pair this phone</h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-400">Open Autopilot on your Mac → <strong className="text-slate-200">Phone</strong> → <strong className="text-slate-200">Connect phone</strong>, then scan the QR or type the one-time code.</p>
      </div>

      {error ? (
        <div className="mb-4 flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-rose-200">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      ) : null}

      <form onSubmit={submit} className="space-y-3">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-300">Pairing code</span>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12))}
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            placeholder="ABCD2345"
            className="w-full rounded-xl border border-white/10 bg-black/35 px-4 py-3 text-center font-mono text-2xl font-semibold tracking-[0.3em] text-white outline-none placeholder:text-slate-600 focus:border-emerald-400/50 focus:ring-2 focus:ring-emerald-400/10"
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-300">Device name</span>
          <input value={name} onChange={(e) => setName(e.target.value.slice(0, 40))} className="w-full rounded-xl border border-white/10 bg-black/35 px-3.5 py-3 text-sm text-white outline-none focus:border-emerald-400/50 focus:ring-2 focus:ring-emerald-400/10" />
        </label>
        <button type="submit" disabled={busy} className="tap flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-300/40 bg-emerald-500/90 px-4 py-3 text-sm font-semibold text-emerald-950 transition active:scale-[0.99] disabled:opacity-50">
          {busy ? <LoaderCircle size={16} className="animate-spin" /> : <Lock size={15} />}
          {busy ? 'Pairing…' : 'Pair this phone'}
        </button>
      </form>

      <div className="mt-6 flex items-start gap-2.5 rounded-xl border border-white/[0.06] bg-white/[0.025] px-3.5 py-3 text-[11px] leading-relaxed text-slate-500">
        <ShieldCheck size={15} className="mt-0.5 shrink-0 text-emerald-400/80" />
        <span>Private access only: open this page through Tailscale on your tailnet. The code is single-use and expires after 5 minutes. This phone gets a revocable session; your Coinbase keys and settings never leave the desktop.</span>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function PositionCard({ p }: { p: CompanionPosition }) {
  const hasPnl = p.unrealized != null && p.unrealizedPct != null
  const up = (p.unrealized ?? 0) >= 0
  const share = clamp(p.sharePct, 0, 100)
  return (
    <Card className="p-3.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-white">{p.base}</span>
            <span className="text-[10px] text-slate-500">{p.product}</span>
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400">
            {fmtQty(p.qty)}{p.avgEntry != null ? ` @ ${fmtPrice(p.avgEntry)}` : ''} · buy {fmtPrice(p.lastBuyPrice ?? p.avgEntry)} · mark {fmtPrice(p.mark)}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-sm font-semibold tabular-nums text-slate-100">{fmtUsd(p.marketValue)}</div>
          <div className={`text-xs font-medium tabular-nums ${hasPnl ? (up ? 'text-emerald-400' : 'text-rose-400') : 'text-slate-500'}`}>
            {fmtUsd(p.unrealized, 2, true)} · {fmtPct(p.unrealizedPct)}
          </div>
        </div>
      </div>
      <div className="mt-2.5 flex items-center gap-2.5">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/[0.07]">
          <div className="h-full rounded-full bg-gradient-to-r from-sky-400 to-emerald-400" style={{ width: `${share}%` }} />
        </div>
        <span className="w-[92px] shrink-0 whitespace-nowrap text-right text-[10px] tabular-nums text-slate-400">{share.toFixed(1)}% of equity</span>
      </div>
      <div className="mt-2.5 flex flex-wrap gap-1.5">
        {p.tradable === false ? <Badge tone="red">Manual only</Badge> : null}
        {p.excluded ? <Badge tone="amber">Bot off</Badge> : null}
        {p.stopPrice != null ? <Badge tone="amber">Stop {fmtPrice(p.stopPrice)}</Badge> : <Badge tone="slate">No stop</Badge>}
        {p.trailing?.hwm ? <Badge tone="violet">HWM {fmtPrice(p.trailing.hwm)}{p.trailing.trailPct ? ` · ${(p.trailing.trailPct * 100).toFixed(1)}%` : ''}</Badge> : null}
        {p.tpPrice != null ? <Badge tone="green">TP {fmtPrice(p.tpPrice)}</Badge> : null}
      </div>
    </Card>
  )
}

function OverviewView({ ov, lastUpdated, onUnpair, refreshing }: { ov: CompanionOverview; lastUpdated: number | null; onUnpair: () => void; refreshing: boolean }) {
  const mode = modeMeta(ov)
  const day = ov.day
  const todayUtc = ov.generatedAt.slice(0, 10)
  const dayStatus = day ? dayDisplayStatus(day.date, day.goalStatus, todayUtc) : null
  const pendingToday = dayStatus === 'pending'
  const pnlUp = (day?.pnlNet ?? 0) >= 0
  const dayTone = dayStatus === 'over' ? 'text-amber-300' : pnlUp ? 'text-emerald-400' : 'text-rose-400'
  const goalPct = day && day.goalUsdc > 0 ? clamp((day.pnlNet / day.goalUsdc) * 100, 0, 100) : 0
  const goalTone = dayStatus === 'over' ? 'gold' : dayStatus === 'hit' ? 'green' : pendingToday ? 'blue' : pnlUp ? 'amber' : 'red'
  const goalLabel = dayStatus === 'over' ? 'Over-achieved' : dayStatus === 'hit' ? 'Goal hit' : pendingToday ? 'In progress' : 'Missed goal'
  const m = ov.monthly
  const mSpan = m ? m.targetEquity - m.baseline : 0
  const mProgress = m && mSpan > 0 ? clamp(((m.actualEquity - m.baseline) / mSpan) * 100, 0, 100) : 0
  const mMarker = m && mSpan > 0 ? clamp(((m.paceEquity - m.baseline) / mSpan) * 100, 0, 100) : undefined

  return (
    <div className="space-y-3.5">
      <Card className="relative overflow-hidden p-4">
        <div className="pointer-events-none absolute -right-16 -top-16 h-40 w-40 rounded-full bg-emerald-400/10 blur-3xl" />
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-slate-400">Total equity</span>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Badge tone={mode.tone}>{mode.label}</Badge>
            {ov.dryRun ? <Badge tone="blue">No actions</Badge> : null}
            {!ov.connected ? <Badge tone="red">Disconnected</Badge> : null}
            {ov.killSwitch ? <Badge tone="red">Kill switch on</Badge> : null}
          </div>
        </div>
        <div className="mt-1 text-[32px] font-semibold leading-tight tracking-tight tabular-nums text-white">{fmtUsd(ov.equity)}</div>
        {day ? (
          <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className={`text-base font-semibold tabular-nums ${dayTone}`}>{fmtUsd(day.pnlNet, 2, true)}</span>
            <span className={`text-sm font-medium tabular-nums ${dayTone}`}>{fmtPct(day.pnlPct)}</span>
            <span className="text-[11px] text-slate-500">today · {day.date} UTC</span>
          </div>
        ) : (
          <div className="mt-1 text-xs text-slate-500">No day stats yet — waiting for the first cycle.</div>
        )}
        {day ? (
          <div className="mt-3">
            <div className="mb-1.5 flex items-center justify-between text-[11px]">
              <span className="text-slate-400">Daily goal · {fmtUsd(day.goalUsdc)}</span>
              <span className={dayStatus === 'over' ? 'font-medium text-amber-300' : dayStatus === 'hit' ? 'font-medium text-emerald-300' : pendingToday ? 'font-medium text-sky-300' : 'text-slate-400'}>{goalLabel}</span>
            </div>
            <ProgressBar pct={goalPct} tone={goalTone} />
          </div>
        ) : null}
      </Card>

      {ov.cooldown.active ? (
        <div
          className={
            'rounded-2xl border px-3.5 py-3 text-xs leading-relaxed ' +
            (ov.cooldown.manual
              ? 'border-sky-400/30 bg-sky-500/[0.08] text-sky-100'
              : 'border-amber-300/30 bg-amber-400/[0.08] text-amber-100')
          }
        >
          <div className={'flex items-center gap-2 font-semibold ' + (ov.cooldown.manual ? 'text-sky-200' : 'text-amber-200')}>
            {ov.cooldown.manual ? <Snowflake size={14} /> : <Clock size={14} />} {ov.cooldown.manual ? 'Manual cooldown' : 'Cooldown'} ·{' '}
            {ov.cooldown.minutesRemaining ?? 0} min left
          </div>
          <div className={'mt-1 ' + (ov.cooldown.manual ? 'text-sky-100/85' : 'text-amber-100/85')}>
            {ov.cooldown.manual ? (
              <>
                New entries are paused until <strong>{utcTime(ov.cooldown.until)} UTC</strong>; trailing stops, take-profits and exits stay active. Cancel it from the desktop sidebar.
              </>
            ) : (
              <>
                Cooling down after {ov.cooldown.reason || 'a loss'}
                {ov.cooldown.product ? ` (${ov.cooldown.product})` : ''}. New entries are paused until{' '}
                <strong>{utcTime(ov.cooldown.until)} UTC</strong>; exits and stops stay active.
              </>
            )}
          </div>
        </div>
      ) : null}

      {!ov.connected ? (
        <div className="flex items-start gap-2 rounded-2xl border border-amber-300/25 bg-amber-400/[0.07] px-3.5 py-2.5 text-xs leading-relaxed text-amber-100">
          <WifiOff size={15} className="mt-0.5 shrink-0" /> Coinbase is not connected on the desktop. Open Autopilot on your Mac to reconnect.
        </div>
      ) : null}
      {ov.killSwitch ? (
        <div className="flex items-start gap-2 rounded-2xl border border-rose-400/25 bg-rose-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-rose-200">
          <ShieldAlert size={15} className="mt-0.5 shrink-0" /> Kill switch is engaged on the desktop. The bot takes no new actions; resting exchange orders remain active.
        </div>
      ) : null}
      {ov.bot.lastError ? (
        <div className="flex items-start gap-2 rounded-2xl border border-rose-400/25 bg-rose-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-rose-200">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span><strong>Last issue:</strong> {ov.bot.lastError}</span>
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-2.5">
        <Card className="p-3">
          <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-slate-500"><Bot size={12} /> Bot</div>
          <div className="mt-1 flex items-center gap-1.5 text-sm font-medium text-slate-100">
            <span className={`h-1.5 w-1.5 rounded-full ${ov.bot.running ? 'bg-emerald-400' : 'bg-slate-500'}`} /> {ov.bot.running ? 'Running' : 'Idle'}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Last cycle {timeAgo(ov.bot.lastCycleAt)}</div>
        </Card>
        <Card className="p-3">
          <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-slate-500"><Clock size={12} /> Next cycle</div>
          <div className="mt-1 text-sm font-medium tabular-nums text-slate-100">{clockTime(ov.bot.nextCycleAt)}</div>
          <div className="mt-1 text-[11px] text-slate-500">{ov.bot.cycleCount} cycles run</div>
        </Card>
        <Card className="p-3">
          <div className="text-[10px] uppercase tracking-wide text-slate-500">USDC ready</div>
          <div className="mt-1 text-sm font-medium tabular-nums text-slate-100">{fmtUsd(ov.usdc.available)}</div>
          <div className="mt-1 text-[11px] text-slate-500">{fmtUsd(ov.usdc.hold)} on hold</div>
        </Card>
        <Card className="p-3">
          <div className="text-[10px] uppercase tracking-wide text-slate-500">Positions</div>
          <div className="mt-1 text-sm font-medium tabular-nums text-slate-100">{ov.positions.length} / {ov.maxPositions}</div>
          <div className="mt-1 text-[11px] text-slate-500">Fees {(ov.fees.maker * 100).toFixed(2)}% maker · {(ov.fees.taker * 100).toFixed(2)}% taker</div>
        </Card>
      </div>

      {m ? (
        <Card className="p-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-xs font-medium text-slate-300">Monthly compound goal</div>
              <div className="mt-0.5 text-[10px] text-slate-500">{m.monthKey} · day {m.dayOfMonth} of {m.daysInMonth} · {m.remainingDays} days left</div>
            </div>
            <Badge tone={m.onTrack ? 'green' : 'amber'}>{m.onTrack ? 'On track' : 'Behind pace'}</Badge>
          </div>
          <div className="mt-3 flex items-baseline justify-between gap-2">
            <div className="text-lg font-semibold tabular-nums text-white">{fmtUsd(m.actualEquity)}</div>
            <div className="text-right text-[11px] text-slate-500">Pace {fmtUsd(m.paceEquity)} · Target {fmtUsd(m.targetEquity)}</div>
          </div>
          <div className="mt-2.5">
            <ProgressBar pct={mProgress} tone={m.onTrack ? 'green' : 'amber'} marker={mMarker} />
          </div>
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px]">
            <span className={m.surplusUsdc >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
              {m.surplusUsdc >= 0 ? 'Buffer' : 'Deficit'} vs pace: <strong className="tabular-nums">{fmtUsd(m.surplusUsdc, 2, true)}</strong> ({fmtPct(m.surplusPct)})
            </span>
            <span className="text-slate-500">{m.actualEquity >= m.targetEquity ? 'Month-end target already covered' : `Need +${Math.max(0, m.requiredDailyPct).toFixed(2)}%/day to finish`}</span>
          </div>
          <div className="mt-1.5 text-[10px] text-slate-500">White marker = compounded pace through yesterday. Over-performance offsets missed days.</div>
        </Card>
      ) : null}

      <div>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-200">Open positions</h2>
          <span className="text-[11px] text-slate-500">Portfolio share shown per position</span>
        </div>
        {ov.positions.length ? (
          <div className="space-y-2.5">
            {ov.positions.map((p) => <PositionCard key={p.product} p={p} />)}
          </div>
        ) : (
          <Card className="flex items-center gap-2 px-3.5 py-4 text-xs text-slate-500"><Inbox size={15} /> No open positions in this account.</Card>
        )}
      </div>

      <NotificationsCard pushPublicKey={ov.pushPublicKey} />

      <div className="flex flex-col items-center gap-2 pb-2 pt-1 text-center">
        <div className="text-[10px] text-slate-600">Updated {lastUpdated ? timeAgo(new Date(lastUpdated).toISOString()) : '—'}{refreshing ? ' · refreshing…' : ''} · live app on the desktop keeps running if this page closes</div>
        <button onClick={onUnpair} className="tap inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] text-slate-500 underline decoration-dotted underline-offset-2 active:text-rose-300">
          Unpair this phone
        </button>
      </div>
    </div>
  )
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const output = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i)
  return output
}

function NotificationsCard({ pushPublicKey }: { pushPublicKey?: string }) {
  const supported = typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && !!pushPublicKey
  const [state, setState] = useState<'checking' | 'unsupported' | 'off' | 'on' | 'denied'>('checking')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    if (!supported) {
      setState('unsupported')
      return
    }
    ;(async () => {
      try {
        const reg = await navigator.serviceWorker.ready
        const sub = await reg.pushManager.getSubscription()
        if (!alive) return
        setState(sub ? 'on' : Notification.permission === 'denied' ? 'denied' : 'off')
      } catch {
        if (alive) setState('off')
      }
    })()
    return () => {
      alive = false
    }
  }, [supported])

  async function enable() {
    if (!supported || !pushPublicKey) return
    setBusy(true)
    setMessage(null)
    try {
      if (Notification.permission === 'denied') {
        setState('denied')
        setMessage('Notifications are blocked for this app in Android Chrome settings.')
        return
      }
      const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission()
      if (perm !== 'granted') {
        setState(perm === 'denied' ? 'denied' : 'off')
        setMessage('Notifications were not allowed.')
        return
      }
      const reg = await navigator.serviceWorker.ready
      let sub = await reg.pushManager.getSubscription()
      if (!sub) {
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(pushPublicKey) })
      }
      const json = sub.toJSON()
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error('The browser returned an invalid push subscription.')
      await api.pushSubscribe({ endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } })
      setState('on')
      setMessage('Notifications enabled. New approvals and critical alerts will arrive on this phone.')
    } catch (e: any) {
      setMessage(e?.message || 'Could not enable notifications.')
    } finally {
      setBusy(false)
    }
  }

  async function disable() {
    setBusy(true)
    setMessage(null)
    try {
      const reg = await navigator.serviceWorker.ready
      const sub = await reg.pushManager.getSubscription()
      if (sub) {
        try {
          await api.pushUnsubscribe(sub.endpoint)
        } catch {
          /* local unsubscribe still proceeds */
        }
        await sub.unsubscribe()
      }
      setState('off')
      setMessage('Notifications disabled on this phone.')
    } catch (e: any) {
      setMessage(e?.message || 'Could not disable notifications.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium text-slate-200"><Bell size={15} className="text-emerald-400" /> Lock-screen notifications</div>
          <div className="mt-1 text-[11px] leading-relaxed text-slate-400">
            {state === 'unsupported'
              ? 'Open this app over HTTPS on your phone (Tailscale) and add it to your home screen to receive push notifications.'
              : state === 'on'
                ? 'Push notifications are enabled on this phone.'
                : state === 'denied'
                  ? 'Notifications are blocked. Allow them for this app in Android Chrome settings, then return here.'
                  : 'Get notified for new approvals, cooldowns, protective actions and bot errors.'}
          </div>
        </div>
        {state === 'on' ? (
          <button onClick={disable} disabled={busy} className="tap shrink-0 rounded-xl border border-white/10 bg-white/[0.06] px-3 py-2 text-xs font-medium text-slate-200 active:bg-white/10 disabled:opacity-50">{busy ? 'Working…' : 'Disable'}</button>
        ) : state === 'off' || state === 'denied' ? (
          <button onClick={enable} disabled={busy} className="tap shrink-0 rounded-xl border border-emerald-300/40 bg-emerald-500/90 px-3 py-2 text-xs font-semibold text-emerald-950 active:bg-emerald-400 disabled:opacity-50">{busy ? 'Working…' : 'Enable'}</button>
        ) : null}
      </div>
      {message ? <div className="mt-2.5 rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2 text-[11px] leading-relaxed text-slate-400">{message}</div> : null}
      <div className="mt-2 text-[10px] leading-relaxed text-slate-600">For best results add Autopilot to your Android home screen from Chrome (menu → Install app / Add to Home screen). Notifications never contain trade amounts; open the app to review.</div>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

function previewSummary(preview: Record<string, any> | null | undefined): string[] {
  if (!preview) return []
  if (preview.error) return [`Preview error: ${preview.error}`]
  if (preview.paper) return ['Paper mode — simulated fill, no real order.']
  const rows: string[] = []
  const shortNum = (v: unknown) => Number(v).toLocaleString('en-US', { maximumFractionDigits: 6 })
  if (preview.order_total !== undefined) rows.push(`Order total: ${shortNum(preview.order_total)} USDC`)
  if (preview.commission_total !== undefined) rows.push(`Fee: ${shortNum(preview.commission_total)} USDC`)
  if (preview.est_average_filled_price !== undefined) rows.push(`Est. avg price: ${preview.est_average_filled_price}`)
  if (preview.base_size !== undefined) rows.push(`Base size: ${preview.base_size}`)
  if (preview.quote_size !== undefined) rows.push(`Quote size: ${preview.quote_size}`)
  if (preview.requested_budget !== undefined) rows.push(`Budget: ${preview.requested_budget}`)
  return rows
}

function ClassifierNote({ c }: { c: ApprovalView['classifier'] }) {
  if (!c) return null
  return (
    <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-violet-400/20 bg-violet-500/[0.07] px-3 py-2 text-[11px] leading-relaxed">
      <BrainCircuit size={14} className="mt-0.5 shrink-0 text-violet-300" />
      <div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={c.risk === 'low' ? 'green' : c.risk === 'high' ? 'red' : 'amber'}>risk: {c.risk}</Badge>
          <Badge tone="violet">{c.recommendation}</Badge>
        </div>
        {c.reason ? <div className="mt-1 text-slate-300">{c.reason}</div> : null}
      </div>
    </div>
  )
}

function statusTone(status: ApprovalView['status']): Tone {
  return status === 'pending' ? 'amber' : status === 'approved' ? 'green' : status === 'denied' ? 'slate' : status === 'expired' ? 'slate' : 'red'
}

function PendingApprovalCard({ a, onChoose }: { a: ApprovalView; onChoose: (a: ApprovalView, decision: 'approve' | 'deny') => void }) {
  const rows = previewSummary(a.preview)
  const mins = Math.max(0, Math.ceil((new Date(a.expiresAt).getTime() - Date.now()) / 60000))
  return (
    <Card className="border-amber-400/25 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="blue">{ACTION_LABELS[a.intent.kind] || a.intent.kind}</Badge>
        {a.intent.product ? <span className="font-semibold text-white">{a.intent.product}</span> : null}
        <div className="ml-auto text-right">
          <div className="inline-flex items-center gap-1 text-[11px] text-amber-300/90"><Clock size={12} /> {mins > 0 ? `${mins}m left` : 'expiring'}</div>
          <div className="text-[9px] text-slate-500">until {clockTime(a.expiresAt)}</div>
        </div>
      </div>
      <div className="mt-2 text-sm font-medium leading-snug text-slate-100">{a.intent.summary || a.intent.reason}</div>
      {a.intent.reason ? <div className="mt-1 text-xs leading-relaxed text-slate-400">{a.intent.reason}</div> : null}
      {rows.length ? (
        <div className="mt-2.5 grid grid-cols-2 gap-1.5 rounded-xl border border-white/[0.07] bg-black/20 p-2.5 text-[11px] tabular-nums text-slate-300">
          {rows.map((r, i) => <div key={i}>{r}</div>)}
        </div>
      ) : null}
      <ClassifierNote c={a.classifier} />
      {a.error ? <div className="mt-2 rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{a.error}</div> : null}
      <div className="mt-3 grid grid-cols-[1fr_1.65fr] gap-2">
        <button onClick={() => onChoose(a, 'deny')} className="tap inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2.5 text-xs font-medium text-slate-200 active:bg-white/10">
          <X size={14} /> Deny
        </button>
        <button onClick={() => onChoose(a, 'approve')} className="tap inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-emerald-300/40 bg-emerald-500/90 px-3 py-2.5 text-xs font-semibold text-emerald-950 shadow-[0_0_20px_rgba(16,185,129,0.22)] active:bg-emerald-400">
          <Check size={14} /> Review &amp; approve
        </button>
      </div>
      <details className="mt-3 group">
        <summary className="cursor-pointer list-none text-[11px] text-slate-500 underline decoration-dotted underline-offset-2">Order parameters</summary>
        <pre className="mt-2 max-h-52 overflow-auto rounded-lg border border-white/[0.07] bg-black/35 p-2.5 text-[10px] leading-relaxed text-slate-400">{JSON.stringify({ params: a.intent.params, meta: a.intent.meta, preview: a.preview }, null, 2)}</pre>
      </details>
    </Card>
  )
}

function HistoryApprovalCard({ a }: { a: ApprovalView }) {
  return (
    <Card className="p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="slate">{ACTION_LABELS[a.intent.kind] || a.intent.kind}</Badge>
            {a.intent.product ? <span className="text-xs font-medium text-slate-200">{a.intent.product}</span> : null}
          </div>
          <div className="mt-1 text-xs leading-snug text-slate-300">{a.intent.summary || a.intent.reason}</div>
          {a.error ? <div className="mt-1 text-[11px] text-rose-300">{a.error}</div> : null}
        </div>
        <div className="shrink-0 text-right">
          <Badge tone={statusTone(a.status)}>{a.status}</Badge>
          <div className="mt-1 text-[10px] text-slate-500">{timeAgo(a.createdAt)}</div>
        </div>
      </div>
    </Card>
  )
}

function ConfirmSheet({
  approval,
  decision,
  busy,
  onCancel,
  onConfirm
}: {
  approval: ApprovalView
  decision: 'approve' | 'deny'
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const rows = previewSummary(approval.preview)
  const approve = decision === 'approve'
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 backdrop-blur-sm" role="dialog" aria-modal="true" onClick={() => { if (!busy) onCancel() }}>
      <div className="safe-bottom w-full max-w-[640px] rounded-t-3xl border-t border-white/10 bg-[#0c1320] p-4 shadow-[0_-20px_60px_rgba(0,0,0,0.5)]" onClick={(e) => e.stopPropagation()}>
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/15" />
        <div className="flex items-start gap-3">
          <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${approve ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-500/15 text-slate-300'}`}>
            {approve ? <ShieldCheck size={20} /> : <X size={20} />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-base font-semibold text-white">{approve ? 'Confirm approval' : 'Deny this action?'}</div>
            <div className="mt-0.5 text-xs leading-relaxed text-slate-400">{approval.intent.summary || approval.intent.reason}</div>
          </div>
        </div>
        {rows.length ? (
          <div className="mt-3 grid grid-cols-2 gap-1.5 rounded-xl border border-white/[0.07] bg-black/25 p-2.5 text-[11px] tabular-nums text-slate-300">
            {rows.map((r, i) => <div key={i}>{r}</div>)}
          </div>
        ) : null}
        <div className={`mt-3 rounded-xl border px-3 py-2.5 text-[11px] leading-relaxed ${approve ? 'border-amber-300/30 bg-amber-400/[0.08] text-amber-100' : 'border-white/[0.07] bg-white/[0.03] text-slate-400'}`}>
          {approve
            ? 'The bot re-validates policy limits, cooldown, account mode and expiry on the desktop before executing. If the approval has expired or anything changed, it will be refused.'
            : 'The bot will not take this action. You can still approve a later request if the bot asks again.'}
        </div>
        <div className="mt-4 grid grid-cols-2 gap-2.5">
          <button onClick={onCancel} disabled={busy} className="tap rounded-xl border border-white/10 bg-white/[0.05] px-4 py-3 text-sm font-medium text-slate-200 active:bg-white/10 disabled:opacity-50">Cancel</button>
          <button
            onClick={onConfirm}
            disabled={busy}
            className={`tap inline-flex items-center justify-center gap-1.5 rounded-xl border px-4 py-3 text-sm font-semibold active:scale-[0.99] disabled:opacity-50 ${approve ? 'border-emerald-300/40 bg-emerald-500/90 text-emerald-950' : 'border-rose-400/40 bg-rose-500/85 text-white'}`}
          >
            {busy ? <LoaderCircle size={15} className="animate-spin" /> : approve ? <Check size={15} /> : <X size={15} />}
            {busy ? 'Working…' : approve ? 'Confirm approve' : 'Confirm deny'}
          </button>
        </div>
      </div>
    </div>
  )
}

function ApprovalsView({ payload, onDecide }: { payload: CompanionApprovalsPayload; onDecide: (a: ApprovalView, decision: 'approve' | 'deny') => Promise<{ ok: boolean; message: string }> }) {
  const [confirm, setConfirm] = useState<{ approval: ApprovalView; decision: 'approve' | 'deny' } | null>(null)
  const [busy, setBusy] = useState(false)

  async function confirmDecision() {
    if (!confirm) return
    setBusy(true)
    try {
      await onDecide(confirm.approval, confirm.decision)
      setConfirm(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      {payload.dryRun ? (
        <div className="rounded-2xl border border-sky-400/25 bg-sky-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-sky-200">
          Dry-run mode on the desktop: approving logs the decision only — no order is placed on Coinbase.
        </div>
      ) : null}
      {payload.mode === 'paper' ? (
        <div className="rounded-2xl border border-amber-400/20 bg-amber-400/[0.06] px-3.5 py-2.5 text-xs leading-relaxed text-amber-100/90">Paper mode: approvals simulate fills on the paper account. No real order is placed.</div>
      ) : null}

      <div>
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
            <ShieldAlert size={15} className="text-amber-400" /> Waiting for you
            {payload.pending.length ? <Badge tone="amber">{payload.pending.length}</Badge> : null}
          </div>
          <span className="text-[10px] text-slate-500">Approve executes after re-validation</span>
        </div>
        {payload.pending.length ? (
          <div className="space-y-3">
            {payload.pending.map((a) => <PendingApprovalCard key={a.id} a={a} onChoose={(ap, decision) => setConfirm({ approval: ap, decision })} />)}
          </div>
        ) : (
          <Card className="flex flex-col items-center gap-2 px-6 py-9 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-emerald-500/10 text-emerald-400"><CheckCircle2 size={22} /></div>
            <div className="text-sm font-medium text-slate-200">Nothing to approve</div>
            <div className="max-w-xs text-xs leading-relaxed text-slate-500">When the bot wants to make a move outside its auto-approved policy, it appears here and can notify you.</div>
          </Card>
        )}
      </div>

      {payload.history.length ? (
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center justify-between rounded-xl border border-white/[0.06] bg-white/[0.03] px-3.5 py-2.5 text-xs text-slate-300">
            <span className="inline-flex items-center gap-2"><Clock size={14} className="text-slate-500" /> Recent decisions</span>
            <span className="text-[11px] text-slate-500">{payload.history.length} · show</span>
          </summary>
          <div className="mt-2.5 space-y-2">
            {payload.history.map((a) => <HistoryApprovalCard key={a.id} a={a} />)}
          </div>
        </details>
      ) : null}

      {confirm ? <ConfirmSheet approval={confirm.approval} decision={confirm.decision} busy={busy} onCancel={() => { if (!busy) setConfirm(null) }} onConfirm={confirmDecision} /> : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

const SEVERITY_STYLE: Record<CompanionAlertSeverity, { icon: React.ReactNode; ring: string }> = {
  approval: { icon: <ShieldAlert size={16} />, ring: 'border-amber-400/30 bg-amber-500/12 text-amber-300' },
  critical: { icon: <AlertTriangle size={16} />, ring: 'border-rose-400/30 bg-rose-500/12 text-rose-300' },
  warning: { icon: <AlertTriangle size={16} />, ring: 'border-orange-400/25 bg-orange-500/10 text-orange-300' },
  good: { icon: <CheckCircle2 size={16} />, ring: 'border-emerald-400/25 bg-emerald-500/10 text-emerald-300' },
  info: { icon: <Info size={16} />, ring: 'border-sky-400/25 bg-sky-500/10 text-sky-300' }
}

function AlertCard({ a, onOpenApprovals }: { a: CompanionAlertView; onOpenApprovals: () => void }) {
  const style = SEVERITY_STYLE[a.severity] || SEVERITY_STYLE.info
  return (
    <Card className={`p-3.5 ${!a.read ? 'border-white/[0.12]' : 'opacity-85'}`}>
      <div className="flex items-start gap-3">
        <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${style.ring}`}>{style.icon}</div>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-1.5 text-sm font-medium text-slate-100">
              {!a.read ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" /> : null}
              {a.title}
            </div>
            <span className="shrink-0 text-[10px] text-slate-500">{timeAgo(a.ts)}</span>
          </div>
          <div className="mt-0.5 break-words text-xs leading-relaxed text-slate-400">{a.body}</div>
          {a.kind === 'approval.requested' && a.approvalId ? (
            <button onClick={onOpenApprovals} className="tap mt-2 inline-flex items-center gap-1 rounded-lg border border-amber-300/30 bg-amber-400/10 px-2.5 py-1.5 text-[11px] font-medium text-amber-200 active:bg-amber-400/20">
              <ShieldAlert size={12} /> Open approvals
            </button>
          ) : null}
        </div>
      </div>
    </Card>
  )
}

function AlertsView({ payload, onMarkRead, onOpenApprovals }: { payload: CompanionAlertsPayload; onMarkRead: (lastId: number) => void; onOpenApprovals: () => void }) {
  const sentRef = useRef(0)
  useEffect(() => {
    if (payload.latestId > payload.lastReadAlertId && sentRef.current !== payload.latestId) {
      sentRef.current = payload.latestId
      onMarkRead(payload.latestId)
    }
  }, [payload.latestId, payload.lastReadAlertId, onMarkRead])

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-200"><Bell size={15} className="text-emerald-400" /> Alerts</div>
        <span className="text-[10px] text-slate-500">{payload.unread > 0 ? `${payload.unread} new` : 'Up to date'}</span>
      </div>
      {payload.alerts.length ? (
        payload.alerts.map((a) => <AlertCard key={a.id} a={a} onOpenApprovals={onOpenApprovals} />)
      ) : (
        <Card className="flex flex-col items-center gap-2 px-6 py-9 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-sky-500/10 text-sky-400"><Bell size={22} /></div>
          <div className="text-sm font-medium text-slate-200">No alerts yet</div>
          <div className="max-w-xs text-xs leading-relaxed text-slate-500">Approvals, cooldown events, protective actions and bot errors will show up here.</div>
        </Card>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Learnings
// ---------------------------------------------------------------------------

function renderInlineMd(text: string, keyPrefix: string): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={`${keyPrefix}-${i}`} className="font-semibold text-slate-100">
          {part.slice(2, -2)}
        </strong>
      )
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code key={`${keyPrefix}-${i}`} className="rounded bg-white/[0.07] px-1 py-0.5 font-mono text-[11px] text-emerald-200">
          {part.slice(1, -1)}
        </code>
      )
    }
    return <React.Fragment key={`${keyPrefix}-${i}`}>{part}</React.Fragment>
  })
}

/** Minimal safe markdown (headings, bullets, bold, inline code) — mirrors the desktop lesson view. */
function LessonMarkdown({ body }: { body: string }) {
  const blocks: React.ReactNode[] = []
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  let bullets: string[] = []
  let para: string[] = []
  const flushBullets = () => {
    if (!bullets.length) return
    const items = bullets
    bullets = []
    blocks.push(
      <ul key={`ul-${blocks.length}`} className="ml-4 list-disc space-y-1">
        {items.map((item, i) => (
          <li key={i}>{renderInlineMd(item, `b-${blocks.length}-${i}`)}</li>
        ))}
      </ul>
    )
  }
  const flushPara = () => {
    if (!para.length) return
    const text = para.join(' ')
    para = []
    blocks.push(<p key={`p-${blocks.length}`}>{renderInlineMd(text, `p-${blocks.length}`)}</p>)
  }
  for (const raw of lines) {
    const t = raw.trim()
    if (!t) {
      flushPara()
      flushBullets()
      continue
    }
    if (/^#{1,6}\s+/.test(t)) {
      flushPara()
      flushBullets()
      blocks.push(
        <h4 key={`h-${blocks.length}`} className="pt-1 text-[11px] font-semibold uppercase tracking-wider text-slate-200">
          {renderInlineMd(t.replace(/^#{1,6}\s+/, ''), `h-${blocks.length}`)}
        </h4>
      )
      continue
    }
    if (/^[-*]\s+/.test(t)) {
      flushPara()
      bullets.push(t.replace(/^[-*]\s+/, ''))
      continue
    }
    if (/^\d+\.\s+/.test(t)) {
      flushPara()
      bullets.push(t.replace(/^\d+\.\s+/, ''))
      continue
    }
    para.push(t)
  }
  flushPara()
  flushBullets()
  return <div className="space-y-2.5 text-[12.5px] leading-relaxed text-slate-300">{blocks}</div>
}

function formatLessonDate(date: string): string {
  const d = new Date(`${date}T00:00:00.000Z`)
  if (!Number.isFinite(d.getTime())) return date
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

function LearningsView({ payload }: { payload: CompanionLearningsPayload | null }) {
  const [query, setQuery] = useState('')
  const [tag, setTag] = useState<string | null>(null)
  const [openDate, setOpenDate] = useState<string | null>(null)

  const lessons: Lesson[] = payload?.lessons ?? []
  const tags = useMemo(() => {
    const s = new Set<string>()
    for (const l of lessons) for (const t of l.tags || []) s.add(t)
    return [...s].sort()
  }, [lessons])
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return lessons.filter((l) => {
      if (tag && !(l.tags || []).includes(tag)) return false
      if (!q) return true
      return [l.title, l.summary, l.body, l.key, ...(l.tags || []), ...(l.evidence || [])].join(' ').toLowerCase().includes(q)
    })
  }, [lessons, query, tag])

  if (!payload) {
    return (
      <div className="flex items-center justify-center gap-2 py-20 text-sm text-slate-400">
        <LoaderCircle size={16} className="animate-spin text-emerald-400" /> Loading lessons…
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
          <Lightbulb size={15} className="text-amber-300" /> Daily lessons
        </div>
        <span className="text-[10px] text-slate-500">{lessons.length} lesson{lessons.length === 1 ? '' : 's'}</span>
      </div>

      {lessons.length > 0 ? (
        <div className="space-y-2">
          <div className="relative">
            <Search size={13} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search lessons…"
              className="w-full rounded-xl border border-white/10 bg-black/30 py-2.5 pl-8 pr-3 text-xs text-slate-100 outline-none placeholder:text-slate-600 focus:border-emerald-400/40"
            />
          </div>
          {tags.length ? (
            <div className="flex flex-wrap gap-1.5">
              <button
                onClick={() => setTag(null)}
                className={
                  'rounded-full border px-2.5 py-1 text-[10px] transition ' +
                  (tag === null ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300' : 'border-white/10 text-slate-400')
                }
              >
                all
              </button>
              {tags.map((t) => (
                <button
                  key={t}
                  onClick={() => setTag(tag === t ? null : t)}
                  className={
                    'rounded-full border px-2.5 py-1 text-[10px] transition ' +
                    (tag === t ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300' : 'border-white/10 text-slate-400')
                  }
                >
                  {t}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {lessons.length === 0 ? (
        <Card className="flex flex-col items-center gap-2 px-6 py-9 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-amber-400/10 text-amber-300"><Lightbulb size={22} /></div>
          <div className="text-sm font-medium text-slate-200">No lessons published yet</div>
          <div className="max-w-xs text-xs leading-relaxed text-slate-500">The scheduled job reviews the day that just closed and publishes one lesson here every UTC day.</div>
        </Card>
      ) : null}

      {lessons.length > 0 && filtered.length === 0 ? (
        <Card className="px-4 py-6 text-center text-xs text-slate-500">No matching lessons.</Card>
      ) : null}

      <div className="space-y-2.5">
        {filtered.map((lesson) => {
          const isOpen = openDate === lesson.date
          return (
            <Card key={lesson.date} className="overflow-hidden">
              <button
                type="button"
                onClick={() => setOpenDate(isOpen ? null : lesson.date)}
                className="flex w-full items-start gap-2.5 px-3.5 py-3 text-left active:bg-white/[0.03]"
              >
                <span className="mt-0.5 shrink-0 text-slate-500">{isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
                    <span className="inline-flex items-center gap-1 text-slate-400"><CalendarDays size={11} /> {formatLessonDate(lesson.date)}</span>
                    {lesson.source === 'seed' ? <Badge tone="slate">seed</Badge> : null}
                  </div>
                  <div className="mt-1 text-sm font-semibold leading-snug text-slate-100">{lesson.title}</div>
                  {lesson.summary && lesson.summary !== lesson.title ? (
                    <div className="mt-1 text-xs leading-relaxed text-slate-400">{lesson.summary}</div>
                  ) : null}
                  {lesson.tags?.length ? (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {lesson.tags.map((t) => <Badge key={t} tone="violet">{t}</Badge>)}
                    </div>
                  ) : null}
                </div>
              </button>
              {isOpen ? (
                <div className="border-t border-white/[0.05] px-3.5 pb-3.5 pt-3">
                  <LessonMarkdown body={lesson.body} />
                  {lesson.evidence?.length ? (
                    <div className="mt-3 rounded-xl border border-white/[0.06] bg-black/20 p-3">
                      <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Evidence from the logs</div>
                      <ul className="space-y-1 text-[11px] leading-relaxed text-slate-400">
                        {lesson.evidence.map((e, i) => (
                          <li key={i} className="flex gap-1.5"><span className="text-slate-600">•</span><span>{e}</span></li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-[10px] text-slate-600">
                    <span>generated {timeAgo(lesson.createdAt)}</span>
                    {lesson.model ? <span>· {lesson.model}</span> : null}
                  </div>
                </div>
              ) : null}
            </Card>
          )
        })}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Strategies (read-only on phone; activation stays on the desktop)
// ---------------------------------------------------------------------------

function pctOrDash(v: number | null | undefined, d = 2): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`
}

function strategyStatusBadge(entry: StrategyEntry, activeId: string): React.ReactNode {
  if (entry.id === activeId) return <Badge tone="green">active</Badge>
  if (entry.id === 'builtin') return null
  if (entry.eligibility?.eligible) return <Badge tone="green">eligible</Badge>
  return <Badge tone="slate">not better</Badge>
}

function StrategyDetailPanel({ detail }: { detail: CompanionStrategyDetailPayload }) {
  const bench: StrategyBench | null = detail.bench
  const entry = detail.entry
  const c = bench?.metrics
  const b = bench?.baseline?.metrics
  const days: StrategyDayResult[] = bench?.days ?? []
  const sortedDays = [...days].sort((x, y) => y.date.localeCompare(x.date))
  return (
    <div className="mt-2 space-y-2.5">
      {entry.description ? <div className="text-xs leading-relaxed text-slate-400">{entry.description}</div> : null}
      {entry.eligibility?.reasons?.length ? (
        <div className="rounded-lg border border-white/[0.06] bg-black/20 px-2.5 py-2 text-[10px] leading-relaxed text-slate-400">
          {entry.eligibility.eligible ? (
            <span className="text-emerald-300">Eligible for activation on the desktop.</span>
          ) : (
            <>
              <span className="font-medium text-slate-300">Not activatable:</span> {entry.eligibility.reasons.join('; ')}
            </>
          )}
        </div>
      ) : null}
      {entry.settingsPatch && Object.keys(entry.settingsPatch).length ? (
        <details className="rounded-lg border border-white/[0.06] bg-black/20">
          <summary className="cursor-pointer px-2.5 py-2 text-[11px] text-slate-400">Settings patch included</summary>
          <pre className="max-h-56 overflow-auto border-t border-white/[0.05] px-2.5 py-2 text-[10px] leading-relaxed text-slate-400">{JSON.stringify(entry.settingsPatch, null, 2)}</pre>
        </details>
      ) : null}
      {bench && c ? (
        <>
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-lg border border-white/[0.07] bg-black/20 p-2.5">
              <div className="text-[9px] uppercase tracking-wide text-slate-500">Candidate</div>
              <div className="mt-1 text-[11px] text-slate-300 tabular-nums">{c.hits}/{c.days} hits · {pctOrDash(c.totalReturnPct, 1)}</div>
              <div className="text-[10px] text-slate-500 tabular-nums">avg {pctOrDash(c.avgDayPct)} · worst {pctOrDash(c.worstDayPct)}</div>
              <div className="text-[10px] text-slate-500 tabular-nums">maxDD {c.maxDrawdownPct.toFixed(1)}% · {c.totalTrades} trades</div>
            </div>
            {b ? (
              <div className="rounded-lg border border-white/[0.07] bg-black/20 p-2.5">
                <div className="text-[9px] uppercase tracking-wide text-slate-500">Built-in baseline</div>
                <div className="mt-1 text-[11px] text-slate-400 tabular-nums">{b.hits}/{b.days} hits · {pctOrDash(b.totalReturnPct, 1)}</div>
                <div className="text-[10px] text-slate-500 tabular-nums">avg {pctOrDash(b.avgDayPct)} · worst {pctOrDash(b.worstDayPct)}</div>
                <div className="text-[10px] text-slate-500 tabular-nums">maxDD {b.maxDrawdownPct.toFixed(1)}% · {b.totalTrades} trades</div>
              </div>
            ) : null}
          </div>
          {bench.holdout ? (
            <div className="rounded-lg border border-white/[0.06] bg-black/20 px-2.5 py-2 text-[10px] text-slate-400">
              <span className="text-slate-500">Holdout ({bench.holdout.days}d): </span>
              <span className="tabular-nums text-slate-200">{bench.holdout.hits}/{bench.holdout.days} hits · {pctOrDash(bench.holdout.totalReturnPct, 1)} · maxDD {bench.holdout.maxDrawdownPct.toFixed(1)}%</span>
            </div>
          ) : null}
          {bench.meta ? (
            <div className="text-[10px] leading-relaxed text-slate-600">
              {bench.meta.products} products · {bench.meta.dates?.length ?? 0} days{bench.meta.dates?.length ? ` (${bench.meta.dates[0]} → ${bench.meta.dates[bench.meta.dates.length - 1]})` : ''} · code {bench.meta.codeHash}
            </div>
          ) : null}
          {sortedDays.length ? (
            <details className="rounded-lg border border-white/[0.06] bg-black/20">
              <summary className="cursor-pointer px-2.5 py-2 text-[11px] text-slate-400">Day-by-day results ({sortedDays.length})</summary>
              <div className="max-h-64 space-y-1 overflow-y-auto border-t border-white/[0.05] px-2.5 py-2 text-[10px]">
                {sortedDays.map((d) => (
                  <div key={d.date} className="flex items-center justify-between gap-2 tabular-nums">
                    <span className="text-slate-500">{d.date}</span>
                    <span className={d.pnlPct >= 0 ? 'text-emerald-300' : 'text-rose-300'}>{pctOrDash(d.pnlPct)}</span>
                    <span className="text-slate-500">{d.hit ? 'hit' : d.status} · {d.trades}t</span>
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </>
      ) : (
        <div className="text-[11px] text-slate-500">No benchmark data available for this strategy yet.</div>
      )}
      {detail.code ? (
        <details className="rounded-lg border border-white/[0.06] bg-black/20">
          <summary className="cursor-pointer px-2.5 py-2 text-[11px] text-slate-400">Strategy code</summary>
          <pre className="max-h-72 overflow-auto border-t border-white/[0.05] px-2.5 py-2 text-[10px] leading-relaxed text-slate-400">{detail.code}</pre>
        </details>
      ) : null}
    </div>
  )
}

function StrategiesView({ payload }: { payload: CompanionStrategyListPayload | null }) {
  const [selected, setSelected] = useState<string | null>(null)
  const [detail, setDetail] = useState<CompanionStrategyDetailPayload | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailErr, setDetailErr] = useState<string | null>(null)

  useEffect(() => {
    if (!selected) return
    let alive = true
    setDetailLoading(true)
    setDetailErr(null)
    api
      .strategyDetail(selected)
      .then((res) => {
        if (alive) setDetail(res)
      })
      .catch((e: any) => {
        if (alive) setDetailErr(e?.message || 'Could not load strategy')
      })
      .finally(() => {
        if (alive) setDetailLoading(false)
      })
    return () => {
      alive = false
    }
  }, [selected, payload?.updatedAt])

  if (!payload) {
    return (
      <div className="flex items-center justify-center gap-2 py-20 text-sm text-slate-400">
        <LoaderCircle size={16} className="animate-spin text-emerald-400" /> Loading strategies…
      </div>
    )
  }

  const entries = [...payload.entries].sort((a, b) => {
    if (a.id === payload.activeId) return -1
    if (b.id === payload.activeId) return 1
    if (a.id === 'builtin') return 1
    if (b.id === 'builtin') return -1
    return b.date.localeCompare(a.date)
  })
  const active = payload.entries.find((e) => e.id === payload.activeId)

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
          <FlaskConical size={15} className="text-cyan-300" /> Strategy lab
        </div>
        <Badge tone={payload.activeId === 'builtin' ? 'slate' : 'green'}>
          active: {payload.activeId === 'builtin' ? 'built-in' : active?.name || payload.activeId}
        </Badge>
      </div>
      <div className="rounded-xl border border-white/[0.06] bg-white/[0.025] px-3 py-2 text-[10px] leading-relaxed text-slate-500">
        Read-only on the phone. Activation and reverting to the built-in strategy stay on the desktop.
      </div>

      <div className="space-y-2.5">
        {entries.map((e) => {
          const m = e.metrics
          const isOpen = selected === e.id
          return (
            <Card key={e.id} className={isOpen ? 'border-emerald-400/30' : ''}>
              <button
                type="button"
                onClick={() => {
                  setSelected(isOpen ? null : e.id)
                  setDetail(null)
                }}
                className="flex w-full items-start gap-2.5 px-3.5 py-3 text-left active:bg-white/[0.03]"
              >
                <span className="mt-0.5 shrink-0 text-slate-500">{isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-slate-100">{e.name}</div>
                      <div className="mt-0.5 truncate text-[10px] text-slate-500">{e.id === 'builtin' ? 'default' : `${e.date} · ${e.id}`}</div>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">{strategyStatusBadge(e, payload.activeId)}</div>
                  </div>
                  {e.description ? <div className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-slate-400">{e.description}</div> : null}
                  {m ? (
                    <div className="mt-2 grid grid-cols-3 gap-1.5 text-[10px] tabular-nums">
                      <div>
                        <span className="block text-[9px] uppercase tracking-wide text-slate-600">hits</span>
                        <span className="text-slate-200">{m.hits}/{m.days}</span>
                      </div>
                      <div>
                        <span className="block text-[9px] uppercase tracking-wide text-slate-600">return</span>
                        <span className={m.totalReturnPct >= 0 ? 'text-emerald-300' : 'text-rose-300'}>{pctOrDash(m.totalReturnPct, 1)}</span>
                      </div>
                      <div>
                        <span className="block text-[9px] uppercase tracking-wide text-slate-600">max DD</span>
                        <span className="text-slate-200">{m.maxDrawdownPct.toFixed(1)}%</span>
                      </div>
                    </div>
                  ) : null}
                </div>
              </button>
              {isOpen ? (
                <div className="border-t border-white/[0.05] px-3.5 pb-3.5 pt-3">
                  {detailLoading ? (
                    <div className="flex items-center gap-2 text-[11px] text-slate-500"><LoaderCircle size={13} className="animate-spin text-emerald-400" /> Loading benchmark…</div>
                  ) : null}
                  {detailErr ? <div className="rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">{detailErr}</div> : null}
                  {detail && detail.entry.id === e.id ? <StrategyDetailPanel detail={detail} /> : null}
                </div>
              ) : null}
            </Card>
          )
        })}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

const CHAT_SUGGESTIONS = ['Set the daily goal to 4%', 'Tighten the trailing stop to 5%', 'Lower max positions to 1']

function ChatView({
  payload,
  sending,
  applying,
  onSend,
  onApply
}: {
  payload: CompanionChatPayload | null
  sending: boolean
  applying: number | null
  onSend: (text: string) => Promise<void>
  onApply: (id: number) => Promise<void>
}) {
  const [text, setText] = useState('')
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [payload?.messages.length, sending])

  async function submit(override?: string) {
    const content = (override ?? text).trim()
    if (!content || sending) return
    setText('')
    await onSend(content)
  }

  if (!payload) {
    return (
      <div className="flex items-center justify-center gap-2 py-20 text-sm text-slate-400">
        <LoaderCircle size={16} className="animate-spin text-emerald-400" /> Loading chat…
      </div>
    )
  }

  const messages: ChatMessage[] = payload.messages

  return (
    <div className="flex h-[calc(100dvh-182px)] min-h-[380px] flex-col gap-3">
      <Card className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex items-center justify-between border-b border-white/[0.06] px-3.5 py-2.5">
          <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
            <Sparkles size={14} className="text-violet-400" /> Steer the bot
          </div>
          <span className="max-w-[55%] truncate text-[10px] text-slate-500">{payload.llmEnabled ? payload.model || 'LLM' : 'LLM disabled'}</span>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5">
          {messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2.5 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-violet-500/15 text-violet-300"><Bot size={21} /></div>
              <div className="text-sm font-medium text-slate-300">Ask the bot to adjust how it trades</div>
              <div className="max-w-xs text-[11px] leading-relaxed text-slate-500">
                Requests become validated settings changes you can apply. Trading mode, kill switch and approvals stay under your direct control.
              </div>
              <div className="mt-1 flex flex-wrap justify-center gap-1.5">
                {CHAT_SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    onClick={() => void submit(s)}
                    className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-[10px] text-slate-300 active:bg-violet-500/10"
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m, i) => {
              const mine = m.role === 'user'
              return (
                <div key={m.id ?? i} className={'flex gap-2 ' + (mine ? 'justify-end' : 'justify-start')}>
                  {!mine ? (
                    <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-violet-500/15 text-violet-300"><Bot size={13} /></div>
                  ) : null}
                  <div className="max-w-[82%] space-y-1.5">
                    <div
                      className={
                        'whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-[12.5px] leading-relaxed ' +
                        (mine ? 'rounded-br-md bg-sky-500/20 text-sky-50' : 'rounded-bl-md border border-white/[0.07] bg-white/[0.04] text-slate-200')
                      }
                    >
                      {m.content}
                    </div>
                    {m.proposedPatch ? (
                      <div className="rounded-xl border border-violet-400/25 bg-violet-500/[0.07] p-2.5 text-[11px]">
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 font-medium text-violet-200">
                            Proposed change
                            {m.applied ? <Badge tone="green">applied</Badge> : <Badge tone="violet">needs OK</Badge>}
                          </span>
                          {!m.applied && m.id != null ? (
                            <button
                              onClick={() => void onApply(m.id!)}
                              disabled={applying !== null}
                              className="tap inline-flex items-center gap-1 rounded-lg border border-sky-400/40 bg-sky-500/90 px-2 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                            >
                              {applying === m.id ? <LoaderCircle size={11} className="animate-spin" /> : <Check size={11} />}
                              {applying === m.id ? 'Applying…' : 'Apply'}
                            </button>
                          ) : null}
                        </div>
                        <pre className="max-h-44 overflow-auto rounded-lg bg-black/40 p-2 text-[10px] leading-relaxed text-slate-300">{JSON.stringify(m.proposedPatch, null, 2)}</pre>
                      </div>
                    ) : null}
                    <div className={'text-[9px] text-slate-500 ' + (mine ? 'text-right' : '')}>{timeAgo(m.ts)}</div>
                  </div>
                  {mine ? (
                    <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-sky-500/20 text-sky-300"><User size={13} /></div>
                  ) : null}
                </div>
              )
            })
          )}
          {sending ? (
            <div className="flex items-center gap-2 text-[11px] text-slate-500">
              <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-violet-500/15 text-violet-300"><Bot size={13} /></div>
              <span className="pulse-soft">Thinking via opencode…</span>
            </div>
          ) : null}
          <div ref={bottomRef} />
        </div>

        <div className="border-t border-white/[0.06] p-2.5">
          <div className="flex items-end gap-2">
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !/Mobi|Android/i.test(navigator.userAgent)) {
                  e.preventDefault()
                  void submit()
                }
              }}
              rows={2}
              placeholder="Tell the bot what to change…"
              className="min-h-[44px] flex-1 resize-none rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-[13px] text-slate-100 outline-none placeholder:text-slate-600 focus:border-violet-400/40"
            />
            <button
              onClick={() => void submit()}
              disabled={sending || !text.trim()}
              aria-label="Send message"
              className="tap flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-sky-400/40 bg-sky-500/90 text-white disabled:opacity-40"
            >
              {sending ? <LoaderCircle size={16} className="animate-spin" /> : <Send size={16} />}
            </button>
          </div>
        </div>
      </Card>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Paired app shell
// ---------------------------------------------------------------------------

function PairedApp({ session, initialTab, onDisconnected }: { session: CompanionSessionInfo; initialTab: Tab; onDisconnected: () => void }) {
  const [tab, setTab] = useState<Tab>(initialTab)
  const [overview, setOverview] = useState<CompanionOverview | null>(null)
  const [approvals, setApprovals] = useState<CompanionApprovalsPayload | null>(null)
  const [alerts, setAlerts] = useState<CompanionAlertsPayload | null>(null)
  const [learnings, setLearnings] = useState<CompanionLearningsPayload | null>(null)
  const [strategies, setStrategies] = useState<CompanionStrategyListPayload | null>(null)
  const [chat, setChat] = useState<CompanionChatPayload | null>(null)
  const [chatSending, setChatSending] = useState(false)
  const [chatApplying, setChatApplying] = useState<number | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [lastUpdated, setLastUpdated] = useState<number | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [stream, setStream] = useState<'connecting' | 'live' | 'reconnecting'>('connecting')
  const [toast, setToast] = useState<Toast | null>(null)
  const inFlight = useRef(false)

  const refresh = useCallback(async (): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setRefreshing(true)
    try {
      const [ov, ap, al] = await Promise.all([api.overview(), api.approvals(), api.alerts()])
      setOverview(ov)
      setApprovals(ap)
      setAlerts(al)
      setLoadError(null)
      setLastUpdated(Date.now())
      // Secondary content: failures here must not blank the main dashboard.
      void Promise.allSettled([
        api.learnings().then(setLearnings),
        api.strategies().then(setStrategies),
        api.chat().then(setChat)
      ])
    } catch (e: any) {
      if (e instanceof ApiError && e.status === 401) {
        inFlight.current = false
        setRefreshing(false)
        onDisconnected()
        return
      }
      setLoadError(e?.message || 'Cannot reach the laptop')
    } finally {
      inFlight.current = false
      setRefreshing(false)
    }
  }, [onDisconnected])

  useEffect(() => {
    void refresh()
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, 15_000)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [refresh])

  // Live change stream while the app is open (EventSource reconnects on its own failures via a short backoff).
  useEffect(() => {
    if (typeof EventSource === 'undefined') return
    let closed = false
    let es: EventSource | null = null
    let retryTimer: number | undefined
    let refreshTimer: number | undefined
    const connect = () => {
      if (closed) return
      es = new EventSource('/api/events')
      es.onopen = () => {
        if (!closed) setStream('live')
      }
      es.onmessage = () => {
        if (refreshTimer) return
        refreshTimer = window.setTimeout(() => {
          refreshTimer = undefined
          void refresh()
        }, 180)
      }
      es.onerror = () => {
        if (closed) return
        setStream('reconnecting')
        es?.close()
        es = null
        void refresh()
        retryTimer = window.setTimeout(connect, 5000)
      }
    }
    connect()
    return () => {
      closed = true
      es?.close()
      if (retryTimer) window.clearTimeout(retryTimer)
      if (refreshTimer) window.clearTimeout(refreshTimer)
    }
  }, [refresh])

  useEffect(() => {
    if (!toast) return
    const t = window.setTimeout(() => setToast(null), 6500)
    return () => window.clearTimeout(t)
  }, [toast])

  const selectTab = useCallback((next: Tab) => {
    setTab(next)
    const url = new URL(window.location.href)
    if (next === 'overview') url.searchParams.delete('tab')
    else url.searchParams.set('tab', next)
    window.history.replaceState(null, '', url.pathname + url.search)
  }, [])

  const decide = useCallback(
    async (a: ApprovalView, decision: 'approve' | 'deny'): Promise<{ ok: boolean; message: string }> => {
      try {
        const res = await api.decide(a.id, decision)
        const text = res.result.ok ? (decision === 'deny' ? 'Denied' : res.result.message) : res.result.message
        setToast({ tone: res.result.ok ? 'ok' : 'err', text })
        void refresh()
        return res.result
      } catch (e: any) {
        const message = e?.message || 'Decision failed'
        setToast({ tone: 'err', text: message })
        if (e instanceof ApiError && e.status === 401) onDisconnected()
        return { ok: false, message }
      }
    },
    [refresh, onDisconnected]
  )

  const markRead = useCallback(
    async (lastId: number) => {
      try {
        await api.markAlertsRead(lastId)
        await refresh()
      } catch {
        /* the unread dot will clear on the next successful refresh */
      }
    },
    [refresh]
  )

  const sendChat = useCallback(
    async (text: string) => {
      if (chatSending) return
      setChatSending(true)
      try {
        const res = await api.sendChat(text)
        setChat(res)
        setToast({ tone: 'ok', text: 'Message sent' })
        void refresh()
      } catch (e: any) {
        setToast({ tone: 'err', text: e?.message || 'Could not send message' })
        if (e instanceof ApiError && e.status === 401) onDisconnected()
      } finally {
        setChatSending(false)
      }
    },
    [chatSending, refresh, onDisconnected]
  )

  const applyChat = useCallback(
    async (id: number) => {
      if (chatApplying !== null) return
      if (!window.confirm('Apply this proposed settings change?\n\nThe bot will use the updated settings on its next cycle.')) return
      setChatApplying(id)
      try {
        const res = await api.applyChat(id)
        setChat(res)
        setToast({ tone: 'ok', text: 'Settings change applied' })
        void refresh()
      } catch (e: any) {
        setToast({ tone: 'err', text: e?.message || 'Could not apply change' })
        if (e instanceof ApiError && e.status === 401) onDisconnected()
      } finally {
        setChatApplying(null)
      }
    },
    [chatApplying, refresh, onDisconnected]
  )

  async function unpair() {
    if (!window.confirm('Unpair this phone?\n\nYou will need a new pairing code from the desktop app to reconnect.')) return
    try {
      await api.logout()
    } catch {
      /* clear local session regardless */
    }
    setCsrfToken('')
    onDisconnected()
  }

  const pendingCount = approvals?.pending.length ?? overview?.pendingApprovals ?? 0
  const unreadCount = alerts?.unread ?? overview?.unreadAlerts ?? 0
  const mode = overview ? modeMeta(overview) : null

  const tabs: { key: Tab; label: string; icon: React.ReactNode; badge?: number }[] = [
    { key: 'overview', label: 'Overview', icon: <House size={19} /> },
    { key: 'approvals', label: 'Approvals', icon: <ShieldCheck size={19} />, badge: pendingCount },
    { key: 'alerts', label: 'Alerts', icon: <Bell size={19} />, badge: unreadCount },
    { key: 'learnings', label: 'Lessons', icon: <Lightbulb size={19} /> },
    { key: 'strategies', label: 'Lab', icon: <FlaskConical size={19} /> },
    { key: 'chat', label: 'Chat', icon: <MessageSquare size={19} /> }
  ]

  return (
    <div className="mx-auto flex min-h-[100dvh] w-full max-w-[640px] flex-col">
      <header className="safe-top sticky top-0 z-30 border-b border-white/[0.05] bg-[#070b13]/85 px-4 pb-2.5 backdrop-blur-xl">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <img src="/icon-192.png" alt="" className="h-8 w-8 rounded-xl shadow-[0_0_18px_rgba(52,211,153,0.25)]" />
            <div className="min-w-0">
              <div className="text-sm font-semibold tracking-tight text-white">Autopilot</div>
              <div className="flex items-center gap-1.5 text-[10px] text-slate-500">
                <span className={`inline-block h-1.5 w-1.5 rounded-full ${stream === 'live' ? 'bg-emerald-400' : stream === 'connecting' ? 'bg-amber-400' : 'bg-slate-500'}`} />
                {stream === 'live' ? 'Live link' : stream === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {mode ? <Badge tone={mode.tone}>{mode.label}</Badge> : null}
            <button
              onClick={() => void refresh()}
              aria-label="Refresh"
              className="tap flex h-9 w-9 items-center justify-center rounded-xl border border-white/10 bg-white/[0.04] text-slate-300 active:bg-white/10"
            >
              <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 px-4 pb-28 pt-4">
        {loadError ? (
          <div className="mb-3 flex items-start gap-2 rounded-2xl border border-amber-300/25 bg-amber-400/[0.07] px-3.5 py-2.5 text-xs leading-relaxed text-amber-100">
            <WifiOff size={15} className="mt-0.5 shrink-0" />
            <span>Can’t reach the laptop ({loadError}). Check that Tailscale is connected on both devices and Autopilot is running. {overview ? 'Showing the last data.' : ''}</span>
          </div>
        ) : null}

        {!overview || !approvals || !alerts ? (
          !loadError ? (
            <div className="flex items-center justify-center gap-2 py-24 text-sm text-slate-400"><LoaderCircle size={16} className="animate-spin text-emerald-400" /> Loading…</div>
          ) : (
            <div className="flex flex-col items-center gap-3 py-24 text-center">
              <WifiOff size={24} className="text-rose-400" />
              <div className="text-sm font-medium text-slate-200">Cannot reach Autopilot</div>
              <div className="max-w-xs text-xs leading-relaxed text-slate-500">Make sure your Mac is awake, Autopilot is open, and Tailscale is connected on this phone.</div>
              <button onClick={() => void refresh()} className="tap mt-1 rounded-xl border border-white/10 bg-white/[0.06] px-4 py-2 text-xs font-medium text-slate-200">Try again</button>
            </div>
          )
        ) : (
          <>
            {tab === 'overview' ? (
              <OverviewView ov={{ ...overview, pushPublicKey: overview.pushPublicKey ?? session.pushPublicKey }} lastUpdated={lastUpdated} onUnpair={unpair} refreshing={refreshing} />
            ) : null}
            {tab === 'approvals' ? <ApprovalsView payload={approvals} onDecide={decide} /> : null}
            {tab === 'alerts' ? <AlertsView payload={alerts} onMarkRead={(id) => void markRead(id)} onOpenApprovals={() => selectTab('approvals')} /> : null}
            {tab === 'learnings' ? <LearningsView payload={learnings} /> : null}
            {tab === 'strategies' ? <StrategiesView payload={strategies} /> : null}
            {tab === 'chat' ? (
              <ChatView payload={chat} sending={chatSending} applying={chatApplying} onSend={sendChat} onApply={applyChat} />
            ) : null}
          </>
        )}
      </main>

      {toast ? (
        <div
          className={`fixed bottom-24 left-1/2 z-40 flex w-[calc(100%-2rem)] max-w-[608px] -translate-x-1/2 items-start gap-2 rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed shadow-[0_12px_40px_rgba(0,0,0,0.45)] backdrop-blur-xl ${
            toast.tone === 'ok' ? 'border-emerald-400/30 bg-emerald-950/95 text-emerald-100' : toast.tone === 'err' ? 'border-rose-400/30 bg-rose-950/95 text-rose-100' : 'border-sky-400/30 bg-sky-950/95 text-sky-100'
          }`}
        >
          <span className="min-w-0 flex-1">{toast.text}</span>
          <button onClick={() => setToast(null)} aria-label="Dismiss" className="tap shrink-0 opacity-70"><X size={14} /></button>
        </div>
      ) : null}

      <nav className="safe-bottom fixed inset-x-0 bottom-0 z-30 border-t border-white/[0.07] bg-[#070b13]/92 backdrop-blur-xl">
        <div className="mx-auto flex max-w-[640px] items-stretch justify-around px-2 pt-1.5">
          {tabs.map((t) => {
            const active = tab === t.key
            return (
              <button
                key={t.key}
                onClick={() => selectTab(t.key)}
                className={`tap relative flex min-w-0 flex-1 flex-col items-center gap-0.5 rounded-xl px-2 py-1.5 text-[10px] font-medium transition ${active ? 'text-emerald-300' : 'text-slate-500 active:text-slate-300'}`}
              >
                <span className="relative">
                  {t.icon}
                  {t.badge && t.badge > 0 ? (
                    <span className="absolute -right-3 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-400 px-1 text-[9px] font-bold leading-none text-amber-950">{t.badge > 9 ? '9+' : t.badge}</span>
                  ) : null}
                </span>
                <span>{t.label}</span>
                {active ? <span className="absolute -top-[7px] h-0.5 w-8 rounded-full bg-emerald-400" /> : null}
              </button>
            )
          })}
        </div>
      </nav>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Root
// ---------------------------------------------------------------------------

type SessionState =
  | { kind: 'loading' }
  | { kind: 'offline'; error: string }
  | { kind: 'unpaired'; error: string | null }
  | { kind: 'paired'; session: CompanionSessionInfo }

function initialTabFromUrl(): Tab {
  const t = new URLSearchParams(window.location.search).get('tab')
  return t === 'approvals' || t === 'alerts' || t === 'learnings' || t === 'strategies' || t === 'chat' ? t : 'overview'
}

export default function App() {
  const [session, setSession] = useState<SessionState>({ kind: 'loading' })
  const [pairCodeFromLink] = useState(() => {
    try {
      const hash = window.location.hash.replace(/^#/, '')
      return new URLSearchParams(hash).get('pair') || ''
    } catch {
      return ''
    }
  })
  const [initialTab] = useState<Tab>(() => initialTabFromUrl())

  // Never leave the pairing code in the address bar / history after it has been read.
  useEffect(() => {
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname + window.location.search)
  }, [])

  const handleUnauthorized = useCallback(() => {
    setCsrfToken('')
    setSession({ kind: 'unpaired', error: 'This phone is no longer paired with the desktop. Generate a new pairing code to reconnect.' })
  }, [])

  const loadSession = useCallback(async () => {
    setSession((prev) => (prev.kind === 'offline' ? prev : { kind: 'loading' }))
    try {
      const s: SessionResponse = await api.session()
      if (s.authenticated) {
        setCsrfToken(s.csrfToken)
        setSession({ kind: 'paired', session: s })
      } else {
        setSession({ kind: 'unpaired', error: null })
      }
    } catch (e: any) {
      if (e instanceof ApiError && (e.status === 0 || e.status >= 500)) {
        setSession({ kind: 'offline', error: e.message || 'Cannot reach the laptop' })
      } else {
        setSession({ kind: 'unpaired', error: e?.message || 'Could not load the session.' })
      }
    }
  }, [])

  useEffect(() => {
    onUnauthorized(handleUnauthorized)
    return () => onUnauthorized(null)
  }, [handleUnauthorized])

  useEffect(() => {
    void loadSession()
  }, [loadSession])

  if (session.kind === 'loading') {
    return (
      <div className="flex min-h-[100dvh] items-center justify-center text-sm text-slate-400">
        <LoaderCircle size={17} className="animate-spin text-emerald-400" />
      </div>
    )
  }

  if (session.kind === 'offline') {
    return (
      <div className="mx-auto flex min-h-[100dvh] w-full max-w-[520px] flex-col items-center justify-center px-6 text-center">
        <img src="/icon-192.png" alt="" className="h-14 w-14 rounded-2xl opacity-80" />
        <div className="mt-4 flex h-11 w-11 items-center justify-center rounded-2xl bg-amber-400/10 text-amber-300"><WifiOff size={22} /></div>
        <h1 className="mt-3 text-lg font-semibold text-white">Cannot reach Autopilot</h1>
        <p className="mt-2 max-w-xs text-xs leading-relaxed text-slate-400">Check that Tailscale is connected on both this phone and your Mac, and that Autopilot is running on the desktop. Then try again — you stay paired.</p>
        <button onClick={() => void loadSession()} className="tap mt-4 inline-flex items-center gap-2 rounded-xl border border-emerald-300/40 bg-emerald-500/90 px-4 py-2.5 text-sm font-semibold text-emerald-950 active:bg-emerald-400">
          <RefreshCw size={15} /> Try again
        </button>
      </div>
    )
  }

  if (session.kind === 'unpaired') {
    return (
      <PairScreen
        initialCode={pairCodeFromLink}
        initialError={session.error}
        onPaired={(s) => {
          setSession({ kind: 'paired', session: s })
        }}
      />
    )
  }

  return <PairedApp session={session.session} initialTab={initialTab} onDisconnected={handleUnauthorized} />
}
