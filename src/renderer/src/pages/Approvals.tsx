import React, { useState } from 'react'
import { Check, X, Clock, BrainCircuit, ShieldAlert, Inbox } from 'lucide-react'
import type { ApprovalView, DashboardState } from '../../../shared/types'
import { ACTION_LABELS } from '../../../shared/types'
import { Badge, Button, Card, EmptyState, fmtUsd, timeAgo } from '../ui'

function previewSummary(preview: Record<string, any> | null | undefined): string[] {
  if (!preview) return []
  if (preview.error) return [`Preview error: ${preview.error}`]
  if (preview.paper) return ['Paper mode — simulated fill, no real order.']
  const rows: string[] = []
  if (preview.order_total !== undefined) rows.push(`Order total: ${Number(preview.order_total).toFixed(6)} USDC`)
  if (preview.commission_total !== undefined) rows.push(`Fee: ${Number(preview.commission_total).toFixed(6)} USDC`)
  if (preview.est_average_filled_price !== undefined) rows.push(`Est. avg price: ${preview.est_average_filled_price}`)
  if (preview.base_size !== undefined) rows.push(`Base size: ${preview.base_size}`)
  if (preview.quote_size !== undefined) rows.push(`Quote size: ${preview.quote_size}`)
  if (preview.requested_budget !== undefined) rows.push(`Budget: ${preview.requested_budget}`)
  if (preview.slippage !== undefined && !rows.length) rows.push(`Slippage: ${preview.slippage}`)
  return rows
}

function ClassifierBadge({ c }: { c: ApprovalView['classifier'] }) {
  if (!c) return null
  const tone = c.risk === 'low' ? 'green' : c.risk === 'high' ? 'red' : 'amber'
  return (
    <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-violet-400/20 bg-violet-500/[0.07] px-3 py-2 text-xs">
      <BrainCircuit size={14} className="mt-0.5 shrink-0 text-violet-300" />
      <div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={tone}>classifier risk: {c.risk}</Badge>
          <Badge tone="violet">{c.recommendation}</Badge>
        </div>
        {c.reason ? <div className="mt-1 text-slate-300">{c.reason}</div> : null}
      </div>
    </div>
  )
}

function ApprovalCard({ a, onDecide, busy }: { a: ApprovalView; onDecide: (d: 'approve' | 'deny') => void; busy: boolean }) {
  const [open, setOpen] = useState(false)
  const pending = a.status === 'pending'
  const tone = a.status === 'pending' ? 'amber' : a.status === 'approved' ? 'green' : a.status === 'denied' ? 'slate' : a.status === 'expired' ? 'slate' : 'red'
  const summary = previewSummary(a.preview)
  return (
    <Card className={'p-4 ' + (pending ? 'border-amber-400/25' : 'opacity-85')}>
      <div className="flex items-start justify-between gap-3">
        <div data-testid="approval-intent" className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="blue">{ACTION_LABELS[a.intent.kind] || a.intent.kind}</Badge>
            {a.intent.product ? <span className="font-medium text-slate-100">{a.intent.product}</span> : null}
            <Badge tone={tone}>{a.status}</Badge>
          </div>
          <div className="mt-1.5 text-sm text-slate-200">{a.intent.summary || a.intent.reason}</div>
          <div className="mt-1 text-xs leading-relaxed text-slate-400">{a.intent.reason}</div>
        </div>
        <div className="shrink-0 text-right text-[11px] text-slate-500">
          <div>{timeAgo(a.createdAt)}</div>
          {pending ? (
            <div className="mt-0.5 flex items-center justify-end gap-1 text-amber-400/80">
              <Clock size={11} /> expires {new Date(a.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </div>
          ) : null}
        </div>
      </div>

      {summary.length ? (
        <div className="mt-3 grid gap-1.5 rounded-xl border border-white/[0.07] bg-black/20 p-3 text-xs sm:grid-cols-2">
          {summary.map((s, i) => (
            <div key={i} className="tabular-nums text-slate-300">
              {s}
            </div>
          ))}
        </div>
      ) : null}
      {a.error ? <div className="mt-2 rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{a.error}</div> : null}
      <ClassifierBadge c={a.classifier} />

      <div className="mt-3 flex items-center justify-between gap-2">
        <button className="text-[11px] text-slate-500 underline decoration-dotted hover:text-slate-300" onClick={() => setOpen((v) => !v)}>
          {open ? 'Hide details' : 'Show order parameters'}
        </button>
        {pending ? (
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => onDecide('deny')}>
              <X size={14} /> Deny
            </Button>
            <Button variant="success" size="sm" disabled={busy} onClick={() => onDecide('approve')}>
              <Check size={14} /> {busy ? 'Working…' : 'Approve'}
            </Button>
          </div>
        ) : null}
      </div>
      {open ? (
        <pre className="mt-2 max-h-60 overflow-auto rounded-lg border border-white/[0.07] bg-black/40 p-2.5 text-[10px] leading-relaxed text-slate-400">
          {JSON.stringify({ params: a.intent.params, meta: a.intent.meta, preview: a.preview }, null, 2)}
        </pre>
      ) : null}
    </Card>
  )
}

export default function Approvals({ state, refresh }: { state: DashboardState; refresh: () => Promise<void> }) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const pending = state.approvals.filter((a) => a.status === 'pending')
  const history = state.approvals.filter((a) => a.status !== 'pending')

  async function decide(a: ApprovalView, decision: 'approve' | 'deny') {
    setBusyId(a.id)
    setMsg(null)
    try {
      const res = await window.api.approvals.decide(a.id, decision)
      setMsg(`${decision === 'approve' ? 'Approved' : 'Denied'}: ${res.result.message}`)
      await refresh()
    } catch (e: any) {
      setMsg(e?.message || String(e))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="space-y-5">
      {state.settings.mode === 'dryrun' ? (
        <div className="rounded-xl border border-sky-400/25 bg-sky-500/10 px-3 py-2 text-xs text-sky-200">
          Dry-run mode: this pulls live production data but executes no action. Approving logs the decision only — no order is placed on Coinbase.
        </div>
      ) : null}
      {msg ? <div className="rounded-xl border border-sky-400/20 bg-sky-500/10 px-3 py-2 text-xs text-sky-200">{msg}</div> : null}

      <div>
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
            <ShieldAlert size={15} className="text-amber-400" /> Pending approvals
            {pending.length ? <Badge tone="amber">{pending.length}</Badge> : null}
          </div>
          <span className="text-[11px] text-slate-500">Risky moves wait here. Approving executes the re-validated order.</span>
        </div>
        {pending.length === 0 ? (
          <EmptyState icon={<Inbox size={20} />} title="Nothing to approve" sub="When the bot wants to take a position or make a move outside its auto-approved policy, it appears here." />
        ) : (
          <div className="space-y-3">
            {pending.map((a) => (
              <ApprovalCard key={a.id} a={a} busy={busyId === a.id} onDecide={(d) => decide(a, d)} />
            ))}
          </div>
        )}
      </div>

      {history.length > 0 ? (
        <div>
          <div className="mb-2 flex items-center gap-2 text-sm font-medium text-slate-300">
            <Clock size={15} className="text-slate-500" /> History
          </div>
          <div className="space-y-3">
            {history.slice(0, 30).map((a) => (
              <ApprovalCard key={a.id} a={a} busy={false} onDecide={() => {}} />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
