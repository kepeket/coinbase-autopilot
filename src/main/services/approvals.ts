import { randomUUID } from 'node:crypto'
import type { Db } from '../db'
import type { ApprovalView, DecisionScope, Intent, Settings } from '../../shared/types'
import type { LlmService } from './llm'

const APPROVAL_TTL_MS = 15 * 60 * 1000

export class ApprovalService {
  constructor(private db: Db, private llm: LlmService, private onChange: () => void) {}

  pendingKeys(scope?: DecisionScope): Set<string> {
    return new Set(this.db.listApprovals('pending', 200, scope).map((a) => `${a.intent.kind}:${a.intent.product || ''}`))
  }

  expireOld(): void {
    const now = Date.now()
    for (const a of this.db.listApprovals('pending', 200)) {
      if (new Date(a.expiresAt).getTime() < now) {
        this.db.updateApproval(a.id, { status: 'expired', decidedAt: new Date().toISOString() })
        this.db.addDecision(
          null,
          'approval.expired',
          `Expired: ${a.intent.summary || a.intent.reason}`,
          { approvalId: a.id },
          a.scope || 'production'
        )
      }
    }
  }

  create(
    intent: Intent,
    preview: Record<string, any> | null,
    settings: Settings,
    stateSummary: string,
    scope: DecisionScope = 'production'
  ): ApprovalView {
    const id = randomUUID()
    const now = Date.now()
    const a: ApprovalView = {
      id,
      intent,
      scope,
      status: 'pending',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + APPROVAL_TTL_MS).toISOString(),
      preview,
      classifier: null,
      decisionNote: null,
      error: null
    }
    this.db.insertApproval(a)
    this.db.addDecision(null, 'approval.requested', intent.summary || intent.reason, { approvalId: id, intent }, scope)
    if (settings.llm.enabled && settings.llm.classifyEnabled) {
      this.llm
        .classify(settings, intent, stateSummary)
        .then((verdict) => {
          if (!verdict) return
          this.db.updateApproval(id, { classifier: verdict })
          this.db.addDecision(
            null,
            'classifier',
            `Classifier: ${verdict.risk}/${verdict.recommendation} — ${verdict.reason}`,
            { approvalId: id },
            scope
          )
          this.onChange()
        })
        .catch(() => {
          /* classifier is advisory; ignore failures */
        })
    }
    return a
  }
}
