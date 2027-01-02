import React from 'react'
import clsx from 'clsx'

export function Card({ className, children, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={clsx(
        'rounded-2xl border border-white/[0.07] bg-white/[0.035] backdrop-blur-xl shadow-[0_8px_30px_rgba(0,0,0,0.25)]',
        className
      )}
      {...rest}
    >
      {children}
    </div>
  )
}

type BtnVariant = 'default' | 'primary' | 'success' | 'danger' | 'ghost' | 'outline' | 'gold'
export function Button({
  variant = 'default',
  size = 'md',
  className,
  children,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: 'sm' | 'md' }) {
  const variants: Record<BtnVariant, string> = {
    default: 'bg-white/[0.07] hover:bg-white/[0.12] text-slate-100 border border-white/10',
    primary: 'bg-sky-500/90 hover:bg-sky-400 text-white border border-sky-400/40 shadow-[0_0_20px_rgba(14,165,233,0.25)]',
    success: 'bg-emerald-500/90 hover:bg-emerald-400 text-emerald-950 border border-emerald-300/40 shadow-[0_0_20px_rgba(16,185,129,0.25)] font-semibold',
    danger: 'bg-rose-500/85 hover:bg-rose-400 text-white border border-rose-400/40',
    ghost: 'bg-transparent hover:bg-white/[0.06] text-slate-300 border border-transparent',
    outline: 'bg-transparent hover:bg-white/[0.05] text-slate-200 border border-white/15',
    gold: 'bg-gradient-to-r from-amber-300 to-yellow-300 text-amber-950 border border-amber-200/60 hover:brightness-110 shadow-[0_0_18px_rgba(251,191,36,0.25)] font-semibold'
  }
  return (
    <button
      className={clsx(
        'inline-flex items-center justify-center gap-1.5 rounded-xl font-medium transition-all disabled:opacity-40 disabled:pointer-events-none whitespace-nowrap',
        size === 'sm' ? 'px-2.5 py-1.5 text-xs' : 'px-3.5 py-2 text-sm',
        variants[variant],
        className
      )}
      {...rest}
    >
      {children}
    </button>
  )
}

type Tone = 'slate' | 'green' | 'red' | 'amber' | 'blue' | 'violet' | 'cyan' | 'gold'
export function Badge({ tone = 'slate', children, className }: { tone?: Tone; children: React.ReactNode; className?: string }) {
  const tones: Record<Tone, string> = {
    slate: 'bg-slate-500/15 text-slate-300 border-slate-400/20',
    green: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/25',
    red: 'bg-rose-500/15 text-rose-300 border-rose-400/25',
    amber: 'bg-amber-500/15 text-amber-300 border-amber-400/25',
    blue: 'bg-sky-500/15 text-sky-300 border-sky-400/25',
    violet: 'bg-violet-500/15 text-violet-300 border-violet-400/25',
    cyan: 'bg-cyan-500/15 text-cyan-300 border-cyan-400/25',
    gold: 'bg-amber-400/15 text-amber-200 border-amber-300/40 shadow-[0_0_12px_rgba(251,191,36,0.12)]'
  }
  return (
    <span className={clsx('inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none', tones[tone], className)}>
      {children}
    </span>
  )
}

export function Stat({ label, value, sub, tone = 'slate', icon }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: Tone; icon?: React.ReactNode }) {
  const toneText: Record<Tone, string> = {
    slate: 'text-slate-100',
    green: 'text-emerald-400',
    red: 'text-rose-400',
    amber: 'text-amber-300',
    blue: 'text-sky-300',
    violet: 'text-violet-300',
    cyan: 'text-cyan-300',
    gold: 'text-amber-200'
  }
  return (
    <Card className="p-4">
      <div className="flex items-center justify-between text-xs text-slate-400">
        <span>{label}</span>
        {icon ? <span className="text-slate-500">{icon}</span> : null}
      </div>
      <div className={clsx('mt-1.5 text-2xl font-semibold tracking-tight tabular-nums', toneText[tone])}>{value}</div>
      {sub ? <div className="mt-1 text-xs text-slate-400">{sub}</div> : null}
    </Card>
  )
}

export function Progress({
  value,
  tone = 'green',
  marker
}: {
  value: number
  tone?: 'green' | 'blue' | 'red' | 'amber' | 'gold'
  /** optional 0-100 marker line (e.g. compounded pace target) */
  marker?: number
}) {
  const pct = Math.max(0, Math.min(100, value))
  const colors: Record<string, string> = {
    green: 'from-emerald-400 to-teal-300',
    blue: 'from-sky-400 to-indigo-400',
    red: 'from-rose-500 to-orange-400',
    amber: 'from-amber-400 to-yellow-300',
    gold: 'from-amber-300 via-yellow-300 to-amber-400'
  }
  const markerPct = marker === undefined ? null : Math.max(0, Math.min(100, marker))
  return (
    <div className="relative h-2 w-full rounded-full bg-white/[0.07]">
      <div className={clsx('h-full rounded-full bg-gradient-to-r transition-all duration-500', colors[tone])} style={{ width: `${pct}%` }} />
      {markerPct !== null ? (
        <div
          title="Compounded pace target"
          className="absolute -top-1 h-4 w-0.5 -translate-x-1/2 rounded-full bg-white/85 shadow-[0_0_6px_rgba(255,255,255,0.7)]"
          style={{ left: `${markerPct}%` }}
        />
      ) : null}
    </div>
  )
}

export function Toggle({ checked, onChange, disabled }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={clsx(
        'relative h-6 w-11 shrink-0 rounded-full border transition-colors disabled:opacity-40',
        checked ? 'bg-emerald-500/80 border-emerald-300/50' : 'bg-white/10 border-white/15'
      )}
    >
      <span className={clsx('absolute top-0.5 h-4.5 w-4.5 rounded-full bg-white shadow transition-all', checked ? 'left-[22px]' : 'left-0.5')} style={{ height: 18, width: 18 }} />
    </button>
  )
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-slate-300">{label}</span>
        {hint ? <span className="text-[11px] text-slate-500">{hint}</span> : null}
      </div>
      {children}
    </label>
  )
}

export const inputCls =
  'w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-sm text-slate-100 outline-none transition focus:border-emerald-400/50 focus:ring-2 focus:ring-emerald-400/10'

export function EmptyState({ icon, title, sub }: { icon?: React.ReactNode; title: string; sub?: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-white/10 bg-white/[0.015] px-6 py-10 text-center">
      {icon ? <div className="text-slate-500">{icon}</div> : null}
      <div className="text-sm font-medium text-slate-300">{title}</div>
      {sub ? <div className="max-w-md text-xs text-slate-500">{sub}</div> : null}
    </div>
  )
}

export function fmtUsd(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  return (n < 0 ? '-' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

export function fmtPct(n: number | null | undefined, digits = 2, sign = true): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  const s = sign && n > 0 ? '+' : ''
  return `${s}${n.toFixed(digits)}%`
}

export function fmtNum(n: number | null | undefined, digits?: number): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  if (digits !== undefined) return n.toFixed(digits)
  if (Math.abs(n) >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 2 })
  if (Math.abs(n) >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 4 })
  // small token prices: show enough significant digits
  return Number(n.toPrecision(5)).toLocaleString('en-US', { maximumFractionDigits: 10 })
}

export function fmtToken(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  return n.toLocaleString('en-US', { maximumFractionDigits: 8 })
}

export function timeAgo(iso?: string | null): string {
  if (!iso) return '—'
  const t = new Date(iso).getTime()
  if (!Number.isFinite(t)) return '—'
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 5) return 'just now'
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

export function tsShort(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '—'
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
