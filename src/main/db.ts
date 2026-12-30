import { DatabaseSync } from 'node:sqlite'
import type { Candle } from '../shared/indicators'
import type { ApprovalView, ChatMessage, DecisionScope, DecisionView, GoalStatus, Intent, LlmUsageView, OrderView, DayHistoryRow } from '../shared/types'

export interface FillRow {
  tradeId: string
  orderId?: string | null
  productId: string
  side: string
  price: number
  size: number
  commission: number
  liquidity?: string | null
  time: string
}

export interface PositionRow {
  product: string
  base: string
  qty: number
  available: number
  avgEntry: number | null
  stopOrderId: string | null
  stopPrice: number | null
  stopLimit: number | null
  tpOrderId: string | null
  tpPrice: number | null
  trailing: { hwm: number; lastMoveAt?: number; trailPct?: number } | null
  updatedAt: string
}

export interface DayStatsRow {
  date: string
  startEquity: number
  equity: number
  realized: number
  unrealized: number
  fees: number
  pnlNet: number
  pnlPct: number
  goalType: string
  goalValue: number
  goalUsdc: number
  status: GoalStatus
  trades: number
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS candles (
  product TEXT NOT NULL, granularity TEXT NOT NULL, start INTEGER NOT NULL,
  open REAL, high REAL, low REAL, close REAL, volume REAL,
  PRIMARY KEY (product, granularity, start)
);
CREATE TABLE IF NOT EXISTS orders (
  order_id TEXT PRIMARY KEY, product_id TEXT, side TEXT, type TEXT, status TEXT,
  raw TEXT NOT NULL, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS fills (
  trade_id TEXT PRIMARY KEY, order_id TEXT, product_id TEXT, side TEXT,
  price REAL, size REAL, commission REAL, liquidity TEXT, time TEXT
);
CREATE TABLE IF NOT EXISTS positions (
  product TEXT PRIMARY KEY, base TEXT, qty REAL, available REAL, avg_entry REAL,
  stop_order_id TEXT, stop_price REAL, stop_limit REAL, tp_order_id TEXT, tp_price REAL,
  trailing TEXT, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, created_at TEXT, expires_at TEXT, intent TEXT NOT NULL,
  status TEXT NOT NULL, preview TEXT, classifier TEXT, decision_note TEXT, error TEXT, decided_at TEXT,
  scope TEXT DEFAULT 'production'
);
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, cycle_id TEXT, kind TEXT, summary TEXT, data TEXT,
  scope TEXT DEFAULT 'production'
);
CREATE TABLE IF NOT EXISTS day_stats (
  date TEXT PRIMARY KEY, start_equity REAL, equity REAL, realized REAL, unrealized REAL,
  fees REAL, pnl_net REAL, pnl_pct REAL, goal_type TEXT, goal_value REAL, goal_usdc REAL,
  status TEXT, trades INTEGER DEFAULT 0, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS equity_snapshots (ts TEXT PRIMARY KEY, equity REAL);
CREATE TABLE IF NOT EXISTS llm_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, model TEXT, prompt_tokens INTEGER,
  completion_tokens INTEGER, cost_usd REAL, purpose TEXT
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, role TEXT, content TEXT,
  proposed_patch TEXT, applied INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, actor TEXT, action TEXT, detail TEXT
);
CREATE TABLE IF NOT EXISTS companion_devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, session_hash TEXT NOT NULL UNIQUE, csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL, last_seen_at TEXT, expires_at TEXT NOT NULL, last_read_alert_id INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS companion_push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at TEXT NOT NULL, last_success_at TEXT, failure_count INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS companion_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, scope TEXT NOT NULL, kind TEXT NOT NULL,
  severity TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, approval_id TEXT, decision_id INTEGER,
  push INTEGER DEFAULT 0, dedupe_key TEXT UNIQUE
);
`

export interface CompanionDeviceRow {
  id: string
  name: string
  sessionHash: string
  csrfToken: string
  createdAt: string
  lastSeenAt: string | null
  expiresAt: string
  lastReadAlertId: number
}

export interface CompanionPushRow {
  id: number
  deviceId: string
  endpoint: string
  p256dh: string
  auth: string
  createdAt: string
  lastSuccessAt: string | null
  failureCount: number
}

export interface CompanionAlertRow {
  id: number
  ts: string
  scope: DecisionScope
  kind: string
  severity: string
  title: string
  body: string
  approvalId: string | null
  decisionId: number | null
  push: boolean
}

function j(v: unknown): string {
  return JSON.stringify(v ?? null)
}
function p<T>(s: unknown): T | null {
  if (s === null || s === undefined || s === '') return null
  try {
    return JSON.parse(String(s)) as T
  } catch {
    return null
  }
}

export class Db {
  readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec(SCHEMA)
    this.migrate()
  }

  /**
   * Additive, data-preserving migrations. Existing production DBs predate the `scope` columns:
   * add them and classify legacy decisions/approvals (paper vs production) so the Activity trail
   * and Approvals inbox never mix paper activity into production mode.
   */
  private migrate(): void {
    const hasCol = (table: string, col: string) =>
      (this.db.prepare(`PRAGMA table_info(${table})`).all() as any[]).some((c) => c.name === col)
    const hadDecisionScope = hasCol('decisions', 'scope')
    const hadApprovalScope = hasCol('approvals', 'scope')
    if (!hadDecisionScope) this.db.exec('ALTER TABLE decisions ADD COLUMN scope TEXT')
    if (!hadApprovalScope) this.db.exec('ALTER TABLE approvals ADD COLUMN scope TEXT')

    if (!hadDecisionScope || !hadApprovalScope) {
      const approvalScope = new Map<string, DecisionScope>()
      const apprRows = this.db.prepare('SELECT id, intent, preview, scope FROM approvals').all() as any[]
      const updAppr = this.db.prepare('UPDATE approvals SET scope = ? WHERE id = ?')
      for (const r of apprRows) {
        let scope: DecisionScope | null = (r.scope as DecisionScope) || null
        if (!scope) {
          const preview = p<any>(r.preview)
          const intent = p<any>(r.intent)
          scope = preview?.paper === true || intent?.meta?.scope === 'paper' ? 'paper' : 'production'
          updAppr.run(scope, r.id)
        }
        approvalScope.set(String(r.id), scope)
      }

      const decRows = this.db.prepare('SELECT id, kind, summary, data, scope FROM decisions').all() as any[]
      const updDec = this.db.prepare('UPDATE decisions SET scope = ? WHERE id = ?')
      for (const r of decRows) {
        if (r.scope === 'paper' || r.scope === 'production') continue
        const kind = String(r.kind || '')
        const summary = String(r.summary || '')
        const data = p<any>(r.data)
        let scope: DecisionScope = 'production'
        if (kind.startsWith('paper.')) scope = 'paper'
        else if (kind === 'history.backfill' || kind === 'dryrun.intent' || kind.startsWith('protective.')) scope = 'production'
        else if (data?.paper === true || (data?.approvalId && approvalScope.get(String(data.approvalId)) === 'paper') || /paper-mode|paper mode/i.test(summary)) {
          scope = 'paper'
        }
        updDec.run(scope, r.id)
      }
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_decisions_scope_id ON decisions(scope, id DESC)')
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_approvals_scope ON approvals(scope, created_at DESC)')
  }

  close(): void {
    try {
      this.db.close()
    } catch {
      /* ignore */
    }
  }

  // ---------- kv ----------
  kvGet<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as any
    if (!row) return null
    try {
      return JSON.parse(row.value) as T
    } catch {
      return null
    }
  }

  kvSet(key: string, value: unknown): void {
    this.db
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value))
  }

  // ---------- candles ----------
  upsertCandles(product: string, granularity: string, candles: Candle[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO candles (product, granularity, start, open, high, low, close, volume)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(product, granularity, start) DO UPDATE SET
         open = excluded.open, high = excluded.high, low = excluded.low,
         close = excluded.close, volume = excluded.volume`
    )
    for (const c of candles) {
      stmt.run(product, granularity, c.start, c.open, c.high, c.low, c.close, c.volume)
    }
  }

  getCandles(product: string, granularity: string): Candle[] {
    const rows = this.db
      .prepare('SELECT start, open, high, low, close, volume FROM candles WHERE product = ? AND granularity = ? ORDER BY start ASC')
      .all(product, granularity) as any[]
    return rows.map((r) => ({
      start: Number(r.start),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume)
    }))
  }

  candleCount(product: string, granularity: string): number {
    const r = this.db
      .prepare('SELECT COUNT(*) AS n, MAX(start) AS newest FROM candles WHERE product = ? AND granularity = ?')
      .get(product, granularity) as any
    return r ? Number(r.n) : 0
  }

  // ---------- orders ----------
  saveOrder(o: OrderView): void {
    this.db
      .prepare(
        `INSERT INTO orders (order_id, product_id, side, type, status, raw, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(order_id) DO UPDATE SET product_id=excluded.product_id, side=excluded.side, type=excluded.type,
           status=excluded.status, raw=excluded.raw, updated_at=excluded.updated_at`
      )
      .run(o.orderId, o.productId, o.side, o.type, o.status, j(o), new Date().toISOString())
  }

  listOpenOrders(): OrderView[] {
    const rows = this.db.prepare("SELECT raw FROM orders WHERE status = 'OPEN' ORDER BY updated_at DESC").all() as any[]
    return rows.map((r) => p<OrderView>(r.raw)).filter(Boolean) as OrderView[]
  }

  listOrders(limit = 100): OrderView[] {
    const rows = this.db.prepare('SELECT raw FROM orders ORDER BY updated_at DESC LIMIT ?').all(limit) as any[]
    return rows.map((r) => p<OrderView>(r.raw)).filter(Boolean) as OrderView[]
  }

  getOrder(orderId: string): OrderView | null {
    const row = this.db.prepare('SELECT raw FROM orders WHERE order_id = ?').get(orderId) as any
    return row ? p<OrderView>(row.raw) : null
  }

  // ---------- fills ----------
  /** Returns only fills that were newly inserted (ignores duplicates). */
  saveFills(fills: FillRow[]): FillRow[] {
    const stmt = this.db.prepare(
      `INSERT INTO fills (trade_id, order_id, product_id, side, price, size, commission, liquidity, time)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(trade_id) DO NOTHING`
    )
    const inserted: FillRow[] = []
    for (const f of fills) {
      const r = stmt.run(f.tradeId, f.orderId ?? null, f.productId, f.side, f.price, f.size, f.commission, f.liquidity ?? null, f.time)
      if (Number(r.changes) > 0) inserted.push(f)
    }
    return inserted
  }

  fillsForProduct(product: string, sinceIso?: string): FillRow[] {
    const rows = sinceIso
      ? (this.db
          .prepare('SELECT trade_id, order_id, product_id, side, price, size, commission, liquidity, time FROM fills WHERE product_id = ? AND time >= ? ORDER BY time ASC')
          .all(product, sinceIso) as any[])
      : (this.db
          .prepare('SELECT trade_id, order_id, product_id, side, price, size, commission, liquidity, time FROM fills WHERE product_id = ? ORDER BY time ASC')
          .all(product) as any[])
    return rows.map((r) => ({
      tradeId: String(r.trade_id),
      orderId: r.order_id,
      productId: String(r.product_id),
      side: String(r.side),
      price: Number(r.price),
      size: Number(r.size),
      commission: Number(r.commission),
      liquidity: r.liquidity,
      time: String(r.time)
    }))
  }

  feesSince(iso: string): number {
    const r = this.db.prepare('SELECT COALESCE(SUM(commission),0) AS s FROM fills WHERE time >= ?').get(iso) as any
    return Number(r?.s ?? 0)
  }

  countFillsSince(iso: string): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM fills WHERE time >= ?').get(iso) as any
    return Number(r?.n ?? 0)
  }

  // ---------- positions ----------
  savePosition(pos: PositionRow): void {
    this.db
      .prepare(
        `INSERT INTO positions (product, base, qty, available, avg_entry, stop_order_id, stop_price, stop_limit,
           tp_order_id, tp_price, trailing, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(product) DO UPDATE SET base=excluded.base, qty=excluded.qty, available=excluded.available,
           avg_entry=excluded.avg_entry, stop_order_id=excluded.stop_order_id, stop_price=excluded.stop_price,
           stop_limit=excluded.stop_limit, tp_order_id=excluded.tp_order_id, tp_price=excluded.tp_price,
           trailing=excluded.trailing, updated_at=excluded.updated_at`
      )
      .run(
        pos.product,
        pos.base,
        pos.qty,
        pos.available,
        pos.avgEntry,
        pos.stopOrderId,
        pos.stopPrice,
        pos.stopLimit,
        pos.tpOrderId,
        pos.tpPrice,
        pos.trailing ? j(pos.trailing) : null,
        pos.updatedAt
      )
  }

  listPositions(): PositionRow[] {
    const rows = this.db.prepare('SELECT * FROM positions ORDER BY product').all() as any[]
    return rows.map((r) => ({
      product: String(r.product),
      base: String(r.base),
      qty: Number(r.qty),
      available: Number(r.available),
      avgEntry: r.avg_entry === null ? null : Number(r.avg_entry),
      stopOrderId: r.stop_order_id ?? null,
      stopPrice: r.stop_price === null ? null : Number(r.stop_price),
      stopLimit: r.stop_limit === null ? null : Number(r.stop_limit),
      tpOrderId: r.tp_order_id ?? null,
      tpPrice: r.tp_price === null ? null : Number(r.tp_price),
      trailing: p(r.trailing),
      updatedAt: String(r.updated_at)
    }))
  }

  deletePosition(product: string): void {
    this.db.prepare('DELETE FROM positions WHERE product = ?').run(product)
  }

  // ---------- approvals ----------
  insertApproval(a: ApprovalView): void {
    this.db
      .prepare(
        `INSERT INTO approvals (id, created_at, expires_at, intent, status, preview, classifier, decision_note, error, decided_at, scope)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        a.id,
        a.createdAt,
        a.expiresAt,
        j(a.intent),
        a.status,
        a.preview ? j(a.preview) : null,
        a.classifier ? j(a.classifier) : null,
        a.decisionNote ?? null,
        a.error ?? null,
        null,
        a.scope || 'production'
      )
  }

  updateApproval(
    id: string,
    patch: {
      status?: ApprovalView['status']
      decisionNote?: string | null
      error?: string | null
      classifier?: ApprovalView['classifier']
      decidedAt?: string | null
      intent?: Intent
      preview?: Record<string, any> | null
    }
  ): void {
    const sets: string[] = []
    const vals: any[] = []
    if (patch.status !== undefined) { sets.push('status = ?'); vals.push(patch.status) }
    if (patch.decisionNote !== undefined) { sets.push('decision_note = ?'); vals.push(patch.decisionNote) }
    if (patch.error !== undefined) { sets.push('error = ?'); vals.push(patch.error) }
    if (patch.classifier !== undefined) { sets.push('classifier = ?'); vals.push(patch.classifier ? j(patch.classifier) : null) }
    if (patch.decidedAt !== undefined) { sets.push('decided_at = ?'); vals.push(patch.decidedAt) }
    if (patch.intent !== undefined) { sets.push('intent = ?'); vals.push(j(patch.intent)) }
    if (patch.preview !== undefined) { sets.push('preview = ?'); vals.push(patch.preview ? j(patch.preview) : null) }
    if (!sets.length) return
    vals.push(id)
    this.db.prepare(`UPDATE approvals SET ${sets.join(', ')} WHERE id = ?`).run(...vals)
  }

  private rowToApproval(r: any): ApprovalView {
    return {
      id: String(r.id),
      intent: p<Intent>(r.intent) as Intent,
      scope: (r.scope as DecisionScope) || 'production',
      status: r.status,
      createdAt: String(r.created_at),
      expiresAt: String(r.expires_at),
      preview: p(r.preview),
      classifier: p(r.classifier),
      decisionNote: r.decision_note ?? null,
      error: r.error ?? null
    }
  }

  getApproval(id: string): ApprovalView | null {
    const r = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as any
    return r ? this.rowToApproval(r) : null
  }

  listApprovals(status?: string, limit = 100, scope?: DecisionScope): ApprovalView[] {
    let sql = 'SELECT * FROM approvals'
    const where: string[] = []
    const vals: any[] = []
    if (status) {
      where.push('status = ?')
      vals.push(status)
    }
    if (scope) {
      where.push('scope = ?')
      vals.push(scope)
    }
    if (where.length) sql += ` WHERE ${where.join(' AND ')}`
    sql += ' ORDER BY created_at DESC LIMIT ?'
    vals.push(limit)
    const rows = this.db.prepare(sql).all(...vals) as any[]
    return rows.map((r) => this.rowToApproval(r))
  }

  // ---------- decisions / audit ----------
  addDecision(cycleId: string | null, kind: string, summary: string, data?: unknown, scope: DecisionScope = 'production'): void {
    this.db
      .prepare('INSERT INTO decisions (ts, cycle_id, kind, summary, data, scope) VALUES (?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), cycleId, kind, summary, data === undefined ? null : j(data), scope)
  }

  listDecisions(limit = 100, scope?: DecisionScope): DecisionView[] {
    const rows = scope
      ? (this.db.prepare('SELECT * FROM decisions WHERE scope = ? ORDER BY id DESC LIMIT ?').all(scope, limit) as any[])
      : (this.db.prepare('SELECT * FROM decisions ORDER BY id DESC LIMIT ?').all(limit) as any[])
    return rows.map((r) => ({
      id: Number(r.id),
      ts: String(r.ts),
      cycleId: r.cycle_id ?? undefined,
      scope: (r.scope as DecisionScope) || undefined,
      kind: String(r.kind),
      summary: String(r.summary),
      data: p(r.data)
    }))
  }

  addAudit(actor: string, action: string, detail?: unknown): void {
    this.db
      .prepare('INSERT INTO audit_log (ts, actor, action, detail) VALUES (?, ?, ?, ?)')
      .run(new Date().toISOString(), actor, action, detail === undefined ? null : j(detail))
  }

  // ---------- day stats ----------
  upsertDayStats(row: DayStatsRow): void {
    this.db
      .prepare(
        `INSERT INTO day_stats (date, start_equity, equity, realized, unrealized, fees, pnl_net, pnl_pct,
           goal_type, goal_value, goal_usdc, status, trades, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(date) DO UPDATE SET start_equity=excluded.start_equity, equity=excluded.equity, realized=excluded.realized, unrealized=excluded.unrealized,
           fees=excluded.fees, pnl_net=excluded.pnl_net, pnl_pct=excluded.pnl_pct, goal_type=excluded.goal_type,
           goal_value=excluded.goal_value, goal_usdc=excluded.goal_usdc, status=excluded.status, trades=excluded.trades,
           updated_at=excluded.updated_at`
      )
      .run(
        row.date,
        row.startEquity,
        row.equity,
        row.realized,
        row.unrealized,
        row.fees,
        row.pnlNet,
        row.pnlPct,
        row.goalType,
        row.goalValue,
        row.goalUsdc,
        row.status,
        row.trades,
        new Date().toISOString()
      )
  }

  getDayStats(date: string): DayStatsRow | null {
    const r = this.db.prepare('SELECT * FROM day_stats WHERE date = ?').get(date) as any
    return r ? this.rowToDay(r) : null
  }

  listDayStats(limit = 60): DayHistoryRow[] {
    const rows = this.db.prepare('SELECT * FROM day_stats ORDER BY date DESC LIMIT ?').all(limit) as any[]
    return rows.map((r) => ({
      date: String(r.date),
      startEquity: Number(r.start_equity),
      equity: Number(r.equity),
      pnlNet: Number(r.pnl_net),
      pnlPct: Number(r.pnl_pct),
      goalUsdc: Number(r.goal_usdc),
      status: r.status as GoalStatus,
      goalType: String(r.goal_type),
      goalValue: Number(r.goal_value),
      trades: Number(r.trades)
    }))
  }

  private rowToDay(r: any): DayStatsRow {
    return {
      date: String(r.date),
      startEquity: Number(r.start_equity),
      equity: Number(r.equity),
      realized: Number(r.realized),
      unrealized: Number(r.unrealized),
      fees: Number(r.fees),
      pnlNet: Number(r.pnl_net),
      pnlPct: Number(r.pnl_pct),
      goalType: String(r.goal_type),
      goalValue: Number(r.goal_value),
      goalUsdc: Number(r.goal_usdc),
      status: r.status as GoalStatus,
      trades: Number(r.trades)
    }
  }

  // ---------- equity ----------
  addEquitySnapshot(ts: string, equity: number): void {
    this.db
      .prepare('INSERT INTO equity_snapshots (ts, equity) VALUES (?, ?) ON CONFLICT(ts) DO UPDATE SET equity = excluded.equity')
      .run(ts, equity)
  }

  listEquity(limit = 500): { ts: string; equity: number }[] {
    const rows = this.db
      .prepare('SELECT ts, equity FROM equity_snapshots ORDER BY ts DESC LIMIT ?')
      .all(limit) as any[]
    return rows.map((r) => ({ ts: String(r.ts), equity: Number(r.equity) })).reverse()
  }

  // ---------- llm usage ----------
  addLlmUsage(u: LlmUsageView): void {
    this.db
      .prepare('INSERT INTO llm_usage (ts, model, prompt_tokens, completion_tokens, cost_usd, purpose) VALUES (?, ?, ?, ?, ?, ?)')
      .run(u.ts, u.model, u.promptTokens, u.completionTokens, u.costUsd, u.purpose)
  }

  listLlmUsage(limit = 200): LlmUsageView[] {
    const rows = this.db.prepare('SELECT * FROM llm_usage ORDER BY id DESC LIMIT ?').all(limit) as any[]
    return rows.map((r) => ({
      ts: String(r.ts),
      model: String(r.model),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      costUsd: Number(r.cost_usd),
      purpose: String(r.purpose)
    }))
  }

  llmSummary(sinceIso: string): { calls: number; promptTokens: number; completionTokens: number; costUsd: number; totalCostUsd: number } {
    const a = this.db
      .prepare('SELECT COUNT(*) AS n, COALESCE(SUM(prompt_tokens),0) AS p, COALESCE(SUM(completion_tokens),0) AS c, COALESCE(SUM(cost_usd),0) AS s FROM llm_usage WHERE ts >= ?')
      .get(sinceIso) as any
    const b = this.db.prepare('SELECT COALESCE(SUM(cost_usd),0) AS s FROM llm_usage').get() as any
    return {
      calls: Number(a?.n ?? 0),
      promptTokens: Number(a?.p ?? 0),
      completionTokens: Number(a?.c ?? 0),
      costUsd: Number(a?.s ?? 0),
      totalCostUsd: Number(b?.s ?? 0)
    }
  }

  // ---------- chat ----------
  addChat(msg: Omit<ChatMessage, 'id'>): number {
    const r = this.db
      .prepare('INSERT INTO chat_messages (ts, role, content, proposed_patch, applied) VALUES (?, ?, ?, ?, ?)')
      .run(msg.ts, msg.role, msg.content, msg.proposedPatch ? j(msg.proposedPatch) : null, msg.applied ? 1 : 0)
    return Number(r.lastInsertRowid)
  }

  listChat(limit = 100): ChatMessage[] {
    const rows = this.db.prepare('SELECT * FROM chat_messages ORDER BY id DESC LIMIT ?').all(limit) as any[]
    return rows.reverse().map((r) => ({
      id: Number(r.id),
      ts: String(r.ts),
      role: r.role as ChatMessage['role'],
      content: String(r.content),
      proposedPatch: p(r.proposed_patch),
      applied: Boolean(r.applied)
    }))
  }

  markChatApplied(id: number): void {
    this.db.prepare('UPDATE chat_messages SET applied = 1 WHERE id = ?').run(id)
  }

  // ---------- phone companion ----------
  createCompanionDevice(d: {
    id: string
    name: string
    sessionHash: string
    csrfToken: string
    createdAt: string
    expiresAt: string
  }): void {
    this.db
      .prepare(
        `INSERT INTO companion_devices (id, name, session_hash, csrf_token, created_at, last_seen_at, expires_at, last_read_alert_id)
         VALUES (?, ?, ?, ?, ?, NULL, ?, 0)`
      )
      .run(d.id, d.name, d.sessionHash, d.csrfToken, d.createdAt, d.expiresAt)
  }

  getCompanionDeviceBySessionHash(hash: string): CompanionDeviceRow | null {
    const r = this.db.prepare('SELECT * FROM companion_devices WHERE session_hash = ?').get(hash) as any
    if (!r) return null
    return {
      id: String(r.id),
      name: String(r.name),
      sessionHash: String(r.session_hash),
      csrfToken: String(r.csrf_token),
      createdAt: String(r.created_at),
      lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
      expiresAt: String(r.expires_at),
      lastReadAlertId: Number(r.last_read_alert_id || 0)
    }
  }

  getCompanionDevice(id: string): CompanionDeviceRow | null {
    const r = this.db.prepare('SELECT * FROM companion_devices WHERE id = ?').get(id) as any
    if (!r) return null
    return {
      id: String(r.id),
      name: String(r.name),
      sessionHash: String(r.session_hash),
      csrfToken: String(r.csrf_token),
      createdAt: String(r.created_at),
      lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
      expiresAt: String(r.expires_at),
      lastReadAlertId: Number(r.last_read_alert_id || 0)
    }
  }

  listCompanionDevices(nowIso: string): (CompanionDeviceRow & { pushSubscriptions: number })[] {
    this.deleteExpiredCompanionDevices(nowIso)
    const rows = this.db.prepare('SELECT * FROM companion_devices ORDER BY created_at ASC').all() as any[]
    const byDevice = new Map<string, number>()
    for (const r of this.db.prepare('SELECT device_id, COUNT(*) AS n FROM companion_push_subscriptions GROUP BY device_id').all() as any[]) {
      byDevice.set(String(r.device_id), Number(r.n))
    }
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      sessionHash: String(r.session_hash),
      csrfToken: String(r.csrf_token),
      createdAt: String(r.created_at),
      lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
      expiresAt: String(r.expires_at),
      lastReadAlertId: Number(r.last_read_alert_id || 0),
      pushSubscriptions: byDevice.get(String(r.id)) || 0
    }))
  }

  touchCompanionDevice(id: string, iso: string): void {
    this.db.prepare('UPDATE companion_devices SET last_seen_at = ? WHERE id = ?').run(iso, id)
  }

  setCompanionDeviceReadAlert(id: string, alertId: number): void {
    this.db.prepare('UPDATE companion_devices SET last_read_alert_id = MAX(last_read_alert_id, ?) WHERE id = ?').run(alertId, id)
  }

  revokeCompanionDevice(id: string): void {
    this.db.prepare('DELETE FROM companion_push_subscriptions WHERE device_id = ?').run(id)
    this.db.prepare('DELETE FROM companion_devices WHERE id = ?').run(id)
  }

  deleteExpiredCompanionDevices(nowIso: string): void {
    const expired = this.db.prepare('SELECT id FROM companion_devices WHERE expires_at <= ?').all(nowIso) as any[]
    for (const r of expired) this.revokeCompanionDevice(String(r.id))
  }

  upsertCompanionPushSubscription(d: { deviceId: string; endpoint: string; p256dh: string; auth: string; createdAt: string }): void {
    this.db
      .prepare(
        `INSERT INTO companion_push_subscriptions (device_id, endpoint, p256dh, auth, created_at, failure_count)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT(endpoint) DO UPDATE SET device_id=excluded.device_id, p256dh=excluded.p256dh, auth=excluded.auth,
           created_at=excluded.created_at, failure_count=0`
      )
      .run(d.deviceId, d.endpoint, d.p256dh, d.auth, d.createdAt)
  }

  deleteCompanionPushSubscription(endpoint: string): void {
    this.db.prepare('DELETE FROM companion_push_subscriptions WHERE endpoint = ?').run(endpoint)
  }

  deleteCompanionPushSubscriptionForDevice(id: number, deviceId: string): void {
    this.db.prepare('DELETE FROM companion_push_subscriptions WHERE id = ? AND device_id = ?').run(id, deviceId)
  }

  listCompanionPushSubscriptions(deviceId?: string): CompanionPushRow[] {
    const rows = deviceId
      ? (this.db.prepare('SELECT * FROM companion_push_subscriptions WHERE device_id = ?').all(deviceId) as any[])
      : (this.db.prepare('SELECT * FROM companion_push_subscriptions').all() as any[])
    return rows.map((r) => ({
      id: Number(r.id),
      deviceId: String(r.device_id),
      endpoint: String(r.endpoint),
      p256dh: String(r.p256dh),
      auth: String(r.auth),
      createdAt: String(r.created_at),
      lastSuccessAt: r.last_success_at ? String(r.last_success_at) : null,
      failureCount: Number(r.failure_count || 0)
    }))
  }

  markCompanionPushSuccess(id: number, iso: string): void {
    this.db.prepare('UPDATE companion_push_subscriptions SET last_success_at = ?, failure_count = 0 WHERE id = ?').run(iso, id)
  }

  markCompanionPushFailure(id: number): void {
    this.db.prepare('UPDATE companion_push_subscriptions SET failure_count = failure_count + 1 WHERE id = ?').run(id)
  }

  countCompanionPushSubscriptions(): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM companion_push_subscriptions').get() as any
    return Number(r?.n ?? 0)
  }

  insertCompanionAlert(a: {
    ts: string
    scope: DecisionScope
    kind: string
    severity: string
    title: string
    body: string
    approvalId?: string | null
    decisionId?: number | null
    push: boolean
    dedupeKey: string
  }): number | null {
    const r = this.db
      .prepare(
        `INSERT INTO companion_alerts (ts, scope, kind, severity, title, body, approval_id, decision_id, push, dedupe_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dedupe_key) DO NOTHING`
      )
      .run(a.ts, a.scope, a.kind, a.severity, a.title, a.body, a.approvalId ?? null, a.decisionId ?? null, a.push ? 1 : 0, a.dedupeKey)
    return Number(r.changes) > 0 ? Number(r.lastInsertRowid) : null
  }

  private rowToCompanionAlert(r: any): CompanionAlertRow {
    return {
      id: Number(r.id),
      ts: String(r.ts),
      scope: (r.scope as DecisionScope) || 'production',
      kind: String(r.kind),
      severity: String(r.severity),
      title: String(r.title),
      body: String(r.body),
      approvalId: r.approval_id ?? null,
      decisionId: r.decision_id === null || r.decision_id === undefined ? null : Number(r.decision_id),
      push: Boolean(r.push)
    }
  }

  getCompanionAlert(id: number): CompanionAlertRow | null {
    const r = this.db.prepare('SELECT * FROM companion_alerts WHERE id = ?').get(id) as any
    return r ? this.rowToCompanionAlert(r) : null
  }

  listCompanionAlerts(scope: DecisionScope, limit = 50): CompanionAlertRow[] {
    const rows = this.db
      .prepare('SELECT * FROM companion_alerts WHERE scope = ? ORDER BY id DESC LIMIT ?')
      .all(scope, limit) as any[]
    return rows.map((r) => this.rowToCompanionAlert(r))
  }

  maxCompanionAlertId(scope: DecisionScope): number {
    const r = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM companion_alerts WHERE scope = ?').get(scope) as any
    return Number(r?.m ?? 0)
  }

  countCompanionAlertsAfter(scope: DecisionScope, afterId: number): number {
    const r = this.db
      .prepare('SELECT COUNT(*) AS n FROM companion_alerts WHERE scope = ? AND id > ?')
      .get(scope, afterId) as any
    return Number(r?.n ?? 0)
  }

  listDecisionsSince(id: number, scope: DecisionScope, limit = 100): DecisionView[] {
    const rows = this.db
      .prepare('SELECT * FROM decisions WHERE scope = ? AND id > ? ORDER BY id ASC LIMIT ?')
      .all(scope, id, limit) as any[]
    return rows.map((r) => ({
      id: Number(r.id),
      ts: String(r.ts),
      cycleId: r.cycle_id ?? undefined,
      scope: (r.scope as DecisionScope) || undefined,
      kind: String(r.kind),
      summary: String(r.summary),
      data: p(r.data)
    }))
  }

  maxDecisionId(scope: DecisionScope): number {
    const r = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM decisions WHERE scope = ?').get(scope) as any
    return Number(r?.m ?? 0)
  }
}
