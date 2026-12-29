import React, { useState } from 'react'
import type { DashboardState } from '../../../shared/types'
import { Badge, Card, EmptyState, tsShort } from '../ui'

function kindTone(kind: string): 'green' | 'red' | 'amber' | 'violet' | 'cyan' | 'blue' | 'slate' {
  if (kind.includes('executed') || kind.includes('approved')) return 'green'
  if (kind.includes('forbidden') || kind.includes('failed') || kind.includes('error') || kind.includes('protective')) return 'red'
  if (kind.includes('approval.requested') || kind.includes('approval.expired')) return 'amber'
  if (kind.includes('classifier')) return 'violet'
  if (kind.includes('paper')) return 'cyan'
  if (kind.includes('scan')) return 'blue'
  return 'slate'
}

export default function Activity({ state }: { state: DashboardState }) {
  const [expanded, setExpanded] = useState<number | null>(null)
  const decisions = state.decisions
  return (
    <div className="space-y-4">
      <Card className="p-4">
        <div className="mb-3 flex items-center justify-between">
          <div className="text-sm font-medium text-slate-200">Decision & audit trail</div>
          <span className="text-[11px] text-slate-500">{decisions.length} recent events</span>
        </div>
        {decisions.length === 0 ? (
          <EmptyState title="No activity yet" sub="Cycles, approvals, classifier verdicts and executions are logged here." />
        ) : (
          <div className="max-h-[68vh] space-y-1 overflow-y-auto pr-1">
            {decisions.map((d, idx) => (
              <div key={d.id ?? idx} className="rounded-xl border border-white/[0.05] bg-black/15">
                <button className="flex w-full items-start gap-3 px-3 py-2 text-left text-xs hover:bg-white/[0.025]" onClick={() => setExpanded(expanded === (d.id ?? idx) ? null : (d.id ?? idx))}>
                  <span className="w-[88px] shrink-0 pt-0.5 tabular-nums text-slate-500">{tsShort(d.ts)}</span>
                  <Badge tone={kindTone(d.kind)}>{d.kind}</Badge>
                  <span className="flex-1 leading-relaxed text-slate-300">{d.summary}</span>
                </button>
                {expanded === (d.id ?? idx) && d.data ? (
                  <pre className="mx-3 mb-2 max-h-56 overflow-auto rounded-lg bg-black/40 p-2 text-[10px] text-slate-400">{JSON.stringify(d.data, null, 2)}</pre>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}
