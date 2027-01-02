import type { Db, CompanionAlertRow } from '../db'
import type { DashboardState, DecisionScope, DecisionView } from '../../shared/types'
import type { CompanionAlertSeverity } from '../../shared/companion'

interface AlertDraft {
  kind: string
  severity: CompanionAlertSeverity
  title: string
  body: string
  approvalId?: string | null
  push: boolean
}

function clip(s: string, max = 300): string {
  const clean = String(s || '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function usd(n: number): string {
  return `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function mapDecision(d: DecisionView): AlertDraft | null {
  const data = (d.data || {}) as any
  const noPush = { push: false }
  switch (d.kind) {
    case 'approval.requested':
      return {
        kind: d.kind,
        severity: 'approval',
        title: 'Approval needed',
        body: clip(d.summary, 260),
        approvalId: data.approvalId ? String(data.approvalId) : null,
        push: true
      }
    case 'approval.approved':
      return { kind: d.kind, severity: 'good', title: 'Approval approved', body: clip(d.summary), approvalId: data.approvalId ?? null, ...noPush }
    case 'approval.denied':
      return { kind: d.kind, severity: 'info', title: 'Approval denied', body: clip(d.summary), approvalId: data.approvalId ?? null, ...noPush }
    case 'approval.failed':
      return { kind: d.kind, severity: 'critical', title: 'Approval failed', body: clip(d.summary), approvalId: data.approvalId ?? null, push: true }
    case 'approval.expired':
      return { kind: d.kind, severity: 'warning', title: 'Approval expired', body: clip(d.summary), approvalId: data.approvalId ?? null, ...noPush }
    case 'protective.trigger':
      return { kind: d.kind, severity: 'critical', title: 'Protective action triggered', body: clip(d.summary), push: true }
    case 'protective.activated':
      return { kind: d.kind, severity: 'warning', title: 'Protective exits complete', body: clip(d.summary), ...noPush }
    case 'cooldown.start': {
      const reason = String(data.reason || '')
      // The daily breaker / equity floor already sends protective.trigger in the same cycle.
      const coveredByProtective = /daily loss breaker|overdrive equity floor/i.test(reason)
      return {
        kind: d.kind,
        severity: 'warning',
        title: 'Cooldown started',
        body: clip(d.summary),
        push: !coveredByProtective
      }
    }
    case 'cooldown.end':
      return { kind: d.kind, severity: 'good', title: 'Cooldown ended', body: clip(d.summary), ...noPush }
    case 'paper.exit': {
      const pnl = Number(data.pnl)
      return {
        kind: d.kind,
        severity: Number.isFinite(pnl) && pnl < 0 ? 'warning' : 'info',
        title: 'Paper exit',
        body: clip(d.summary),
        ...noPush
      }
    }
    case 'intent.executed': {
      const action = String(data.intent?.kind || '')
      if (action === 'stop.ratchet') return null
      return { kind: d.kind, severity: 'good', title: 'Trade executed', body: clip(d.summary), ...noPush }
    }
    case 'position.untradable':
      return { kind: d.kind, severity: 'warning', title: 'Untradable holding (unprotected)', body: clip(d.summary, 280), push: true }
    case 'position.untradable_cleared':
      return { kind: d.kind, severity: 'info', title: 'Untradable holding cleared', body: clip(d.summary), ...noPush }
    case 'intent.failed':
      return { kind: d.kind, severity: 'critical', title: 'Order failed', body: clip(d.summary), push: true }
    case 'cycle.error':
      return { kind: d.kind, severity: 'critical', title: 'Bot cycle error', body: clip(d.summary), push: true }
    case 'scan.error':
      return { kind: d.kind, severity: 'warning', title: 'Scan error', body: clip(d.summary), ...noPush }
    default:
      return null
  }
}

export interface AlertEngineOpts {
  db: Db
  getState: () => DashboardState
  /** Called after new alerts are inserted (used to broadcast + enqueue pushes). */
  onNewAlerts?: (alerts: CompanionAlertRow[]) => void | Promise<void>
}

/**
 * Curates the raw decision log into phone-sized alerts. It is initialized at the current decision cursor
 * so enabling phone access never replays a backlog, and dedupes via the alerts table.
 */
export class AlertEngine {
  private activeScope: DecisionScope | null = null
  private cursor = 0
  private goalInitialized = false
  private lastGoalDate: string | null = null
  private lastGoalStatus: string | null = null
  private ticking = false

  constructor(private opts: AlertEngineOpts) {}

  /** Re-initialize cursors on next tick (e.g. after the companion server restarts). */
  reset(): void {
    this.activeScope = null
    this.cursor = 0
    this.goalInitialized = false
    this.lastGoalDate = null
    this.lastGoalStatus = null
  }

  async tick(): Promise<CompanionAlertRow[]> {
    if (this.ticking) return []
    this.ticking = true
    try {
      const created = this.scan()
      if (created.length && this.opts.onNewAlerts) {
        try {
          await this.opts.onNewAlerts(created)
        } catch {
          /* alert delivery must never break the bot or server */
        }
      }
      return created
    } finally {
      this.ticking = false
    }
  }

  private insert(
    scope: DecisionScope,
    draft: AlertDraft,
    meta: { decisionId?: number | null; dedupeKey: string; ts?: string },
    out: CompanionAlertRow[]
  ): void {
    const id = this.opts.db.insertCompanionAlert({
      ts: meta.ts || new Date().toISOString(),
      scope,
      kind: draft.kind,
      severity: draft.severity,
      title: draft.title,
      body: draft.body,
      approvalId: draft.approvalId ?? null,
      decisionId: meta.decisionId ?? null,
      push: draft.push,
      dedupeKey: meta.dedupeKey
    })
    if (id === null) return
    const row = this.opts.db.getCompanionAlert(id)
    if (row) out.push(row)
  }

  private scan(): CompanionAlertRow[] {
    const state = this.opts.getState()
    const scope: DecisionScope = state.settings.mode === 'paper' ? 'paper' : 'production'
    if (this.activeScope !== scope) {
      this.activeScope = scope
      this.cursor = this.opts.db.maxDecisionId(scope)
      this.goalInitialized = false
      this.lastGoalDate = null
      this.lastGoalStatus = null
    }

    const created: CompanionAlertRow[] = []
    const decisions = this.opts.db.listDecisionsSince(this.cursor, scope, 250)
    for (const d of decisions) {
      const id = Number(d.id || 0)
      if (id > this.cursor) this.cursor = id
      const draft = mapDecision(d)
      if (!draft) continue
      this.insert(scope, draft, { decisionId: id, dedupeKey: `decision:${id}`, ts: d.ts }, created)
    }

    // Daily goal reached / overdrive (derived from state transitions, once per day).
    const day = state.day
    const date = day?.date ?? null
    const status = day?.goalStatus ?? null
    if (!this.goalInitialized) {
      this.goalInitialized = true
      this.lastGoalDate = date
      this.lastGoalStatus = status
    } else {
      const reached = status === 'hit' || status === 'over'
      const sameDay = date !== null && date === this.lastGoalDate
      const wasReached = this.lastGoalStatus === 'hit' || this.lastGoalStatus === 'over'
      if (day && reached && (!sameDay || !wasReached)) {
        const pnl = `${day.pnlPct >= 0 ? '+' : ''}${day.pnlPct.toFixed(2)}%`
        const draft: AlertDraft = {
          kind: 'goal.reached',
          severity: 'good',
          title: status === 'over' ? 'Daily goal over-achieved' : 'Daily goal reached',
          body: `${day.date}: ${pnl} · goal ${usd(day.goalUsdc)}${day.overdrive ? ' · overdrive active' : ''}`,
          push: true
        }
        this.insert(scope, draft, { dedupeKey: `goal:${scope}:${day.date}` }, created)
      }
      this.lastGoalDate = date
      this.lastGoalStatus = status
    }

    return created
  }
}
