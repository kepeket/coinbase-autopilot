import { randomUUID } from 'node:crypto'
import type { Adapter } from './coinbase/adapter'
import { normalizeOrder } from './coinbase/adapter'
import type { Db, FillRow, PositionRow } from './db'
import { MarketData } from './services/marketdata'
import { AnalysisService } from './services/analysis'
import { StrategyRuntime } from './services/strategy-runtime'
import { RiskService } from './services/risk'
import { averageCostBasis, isDustPosition, summarizeSleeveRisk } from '../shared/positions'
import { ExecutionService } from './services/execution'
import { PaperBroker, type PaperPosition } from './services/paper'
import { LlmService } from './services/llm'
import { ApprovalService } from './services/approvals'
import { mergeSettings } from '../shared/defaults'
import { isProtectiveFloorBreached } from '../shared/day'
import { computeEntryLimit, entryOrderTtlMs } from '../shared/entry'
import { isCandidateRiskOff } from '../shared/trend'
import { floorToIncrement } from '../shared/money'
import { ema, emaSeries, rsiSeries, atrSeries } from '../shared/indicators'
import type {
  AuthStatus,
  BotStatus,
  Candidate,
  ChartPayload,
  ChatMessage,
  PositionChartFill,
  PositionChartPayload,
  CooldownState,
  DashboardState,
  DayHistoryRow,
  DecisionScope,
  DayState,
  FeeRates,
  GoalStatus,
  Intent,
  OrderView,
  PositionView,
  ProductInfo,
  Settings
} from '../shared/types'

/** True when Coinbase rejected a post-only order because its price would cross the book. */
export function isPostOnlyCrossError(message: string): boolean {
  return /post[_\s-]?only/i.test(message) && /(execute immediately|limit price|cross)/i.test(message)
}

export interface Snapshot {
  connected: boolean
  auth: AuthStatus | null
  usdc: { available: number; hold: number }
  positions: PositionView[]
  openOrders: OrderView[]
  equity: number
  products: Map<string, ProductInfo>
  paper: boolean
  /** production data in dry-run mode: read-only, no actions executed */
  dryRun: boolean
}

function emptySnapshot(paper: boolean, dryRun = false): Snapshot {
  return { connected: false, auth: null, usdc: { available: 0, hold: 0 }, positions: [], openOrders: [], equity: 0, products: new Map(), paper, dryRun }
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10)
}

function mapFill(raw: any): FillRow {
  const price = Number(raw.price)
  let size = Number(raw.size)
  // quote-sized orders report size in quote currency; normalize to base units
  if (raw.size_in_quote === true && price > 0) size = size / price
  return {
    tradeId: String(raw.trade_id),
    orderId: raw.order_id ?? null,
    productId: String(raw.product_id),
    side: String(raw.side),
    price,
    size,
    commission: Number(raw.commission || 0),
    liquidity: raw.liquidity_indicator ?? null,
    time: String(raw.trade_time)
  }
}

function prevDayUtc(date: string): string {
  const d = new Date(`${date}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

export class Bot {
  settings: Settings
  private db: Db
  private adapter: Adapter
  private market: MarketData
  private analysis: AnalysisService
  private strategy: StrategyRuntime
  private risk = new RiskService()
  private paper: PaperBroker
  private execution: ExecutionService
  private llm: LlmService
  private approvals: ApprovalService
  private onChange: () => void

  readonly liveAllowed: boolean
  snapshot: Snapshot
  dayState: DayState | null = null
  candidates: Candidate[] = []
  fees: FeeRates = { maker: 0.0025, taker: 0.005 }
  private lastFeesAt = 0
  private lastFillsFetch = 0
  private lastEquitySnapshot = 0
  private timerMonitor: NodeJS.Timeout | null = null
  private timerCycle: NodeJS.Timeout | null = null
  private cycling = false
  /** Single-flight guard per approval so two quick taps / devices can never execute it twice. */
  private decidingApprovals = new Set<string>()
  private lastCycleAt?: string
  private lastMonitorAt?: string
  /** 30s monitor mark samples per product (last ~20 min) for the adaptive swing trail. */
  private markSamples = new Map<string, { ts: number; price: number }[]>()
  private lastFastFailLog = new Map<string, number>()
  nextCycleAt?: string
  lastError?: string
  private lastErrorSource: 'monitor' | 'cycle' | null = null
  cycleCount = 0

  constructor(db: Db, adapter: Adapter, onChange: () => void, opts: { liveAllowed?: boolean; strategiesDir?: string } = {}) {
    this.db = db
    this.adapter = adapter
    this.onChange = onChange
    this.liveAllowed = opts.liveAllowed !== false
    this.strategy = new StrategyRuntime({
      dir: opts.strategiesDir,
      onError: (message, detail) => {
        try {
          db.addAudit('system', 'strategy.error', { message, ...(detail || {}) })
        } catch {
          /* non-fatal */
        }
        console.error('[strategy]', message)
      }
    })
    this.settings = mergeSettings(db.kvGet<Partial<Settings>>('settings'))
    // One-time default update for existing installs: trailing stops now adapt to ATR(1h), so lower
    // the old 1% ratchet step to the new 0.5% default unless it was left at the legacy default.
    if (!db.kvGet('trail_defaults_v1')) {
      if (this.settings.policy.caps.trailMinStepPct === 0.01) {
        this.settings = mergeSettings({
          ...this.settings,
          policy: {
            ...this.settings.policy,
            caps: { ...this.settings.policy.caps, trailMinStepPct: 0.005 }
          }
        })
        db.kvSet('settings', this.settings)
      }
      db.kvSet('trail_defaults_v1', { ts: new Date().toISOString() })
    }
    // Tight swing trail migration: poll ratchets every monitor tick (30s) instead of only the 5-min
    // cycle, and reset stored high-water marks so the narrower trail starts from current marks.
    if (!db.kvGet('trail_swing_v1')) {
      const caps = this.settings.policy.caps
      if (Number(caps.trailThrottleSec) > 30) {
        this.settings = mergeSettings({
          ...this.settings,
          policy: {
            ...this.settings.policy,
            caps: { ...this.settings.policy.caps, trailThrottleSec: 30 }
          }
        })
        db.kvSet('settings', this.settings)
      }
      try {
        db.db.prepare('UPDATE positions SET trailing = NULL').run()
      } catch {
        /* non-fatal */
      }
      db.kvSet('trail_swing_v1', { ts: new Date().toISOString() })
    }
    // Replay-tuned swing trail defaults (last-6h backtest): 1.5× avg 30s swing, 1% floor, 2% cap.
    if (!db.kvGet('swing_trail_v2')) {
      this.settings = mergeSettings({
        ...this.settings,
        policy: {
          ...this.settings.policy,
          caps: {
            ...this.settings.policy.caps,
            swingTrailMult: 1.5,
            swingTrailMinPct: 0.01,
            swingTrailMaxPct: 0.02
          }
        }
      })
      db.kvSet('settings', this.settings)
      db.kvSet('swing_trail_v2', { ts: new Date().toISOString() })
    }
    // Dev/unpackaged builds must never place real orders alongside the production app.
    if (!this.liveAllowed && this.settings.mode === 'live') {
      this.settings = { ...this.settings, mode: 'dryrun' }
      db.kvSet('settings', this.settings)
      db.addAudit('system', 'settings.sanitize', { reason: 'live mode disabled in dev build', mode: 'dryrun' })
    }
    this.market = new MarketData(adapter, db)
    this.analysis = new AnalysisService(this.market, { maker: 0.0025, taker: 0.005 })
    this.paper = new PaperBroker(db)
    this.execution = new ExecutionService(db, adapter, this.paper)
    this.llm = new LlmService(db)
    this.approvals = new ApprovalService(db, this.llm, () => this.onChange())
    this.snapshot = emptySnapshot(this.settings.mode === 'paper', this.settings.mode === 'dryrun')
    const saved = db.kvGet<{ ts: string; items: Candidate[] }>('last_candidates')
    if (saved?.items) this.candidates = saved.items
    // One-time repair: old intraday snapshots could be cash-only (pre total-equity recording).
    const todayStartIso = `${todayUtc()}T00:00:00.000Z`
    if (!db.kvGet('equity_cleanup_v2')) {
      db.db.prepare("DELETE FROM equity_snapshots WHERE ts >= ? AND ts NOT LIKE '%T23:59:59.000Z'").run(todayStartIso)
      db.kvSet('equity_cleanup_v2', { ts: new Date().toISOString() })
    }
    // One-time repair: the legacy history backfill rolled current balances backwards through fills
    // and ignored deposits/withdrawals/transfers (not exposed by the Coinbase CLI), fabricating
    // pre-tracking days. Remove those synthetic day rows/closes.
    if (!db.kvGet('history_cleanup_v3')) {
      try {
        this.cleanupSyntheticHistory()
      } catch {
        /* non-fatal migration */
      }
      db.kvSet('history_cleanup_v3', { ts: new Date().toISOString() })
    }
    // One-time repair: avgEntry used to average every historical BUY fill and ignored sells, so
    // re-entered tokens (after a full exit) showed a stale blended cost basis and inflated
    // unrealized P&L. Clear stored values so reconcile rebuilds them from chronological fills.
    if (!db.kvGet('cost_basis_v2')) {
      try {
        db.db.prepare('UPDATE positions SET avg_entry = NULL').run()
      } catch {
        /* non-fatal migration */
      }
      db.kvSet('cost_basis_v2', { ts: new Date().toISOString() })
    }
  }

  /** Delete day_stats/equity closes written by the old fills-only backfill (assumed no cash flows). */
  private cleanupSyntheticHistory(): void {
    const decisions = this.db.db
      .prepare("SELECT ts, data FROM decisions WHERE kind = 'history.backfill'")
      .all() as { ts: string; data?: string }[]
    const removedDates = new Set<string>()
    for (const dec of decisions) {
      if (!dec?.data) continue
      let data: any
      try {
        data = JSON.parse(String(dec.data))
      } catch {
        continue
      }
      const rows = Array.isArray(data?.rows) ? data.rows : []
      const tsMs = Date.parse(dec.ts)
      if (!Number.isFinite(tsMs) || !rows.length) continue
      for (const row of rows) {
        const date = typeof row?.date === 'string' ? row.date : ''
        if (!date || removedDates.has(date)) continue
        const stats = this.db.db.prepare('SELECT updated_at FROM day_stats WHERE date = ?').get(date) as
          | { updated_at?: string }
          | undefined
        if (!stats) continue
        const updatedMs = Date.parse(stats.updated_at || '')
        // Only remove rows written by this backfill run, not days later updated by live tracking.
        if (!Number.isFinite(updatedMs) || Math.abs(updatedMs - tsMs) > 30_000) continue
        this.db.db.prepare('DELETE FROM day_stats WHERE date = ?').run(date)
        this.db.db.prepare('DELETE FROM equity_snapshots WHERE ts = ?').run(`${date}T23:59:59.000Z`)
        removedDates.add(date)
      }
    }
    if (!removedDates.size) return
    // The first remaining day may have inherited its start_equity from a synthetic previous close.
    // Reset its baseline to the first real snapshot of that day, or its own close if none exists.
    const lastRemoved = [...removedDates].sort().slice(-1)[0]
    const next = new Date(`${lastRemoved}T00:00:00.000Z`)
    next.setUTCDate(next.getUTCDate() + 1)
    const nextDate = next.toISOString().slice(0, 10)
    const nextRow = this.db.db.prepare('SELECT * FROM day_stats WHERE date = ?').get(nextDate) as any
    if (nextRow) {
      const firstSnap = this.db.db
        .prepare('SELECT equity FROM equity_snapshots WHERE ts LIKE ? ORDER BY ts ASC LIMIT 1')
        .get(`${nextDate}%`) as { equity?: number } | undefined
      const equity = Number(nextRow.equity) || 0
      const baseline = Number(firstSnap?.equity) > 0 ? Number(firstSnap?.equity) : equity
      const pnlNet = equity - baseline
      const pnlPct = baseline > 0 ? (pnlNet / baseline) * 100 : 0
      const goalUsdc = Number(nextRow.goal_usdc) || 0
      const status = goalUsdc > 0 && pnlNet >= goalUsdc ? (pnlNet >= goalUsdc * 1.5 ? 'over' : 'hit') : 'missed'
      this.db.db
        .prepare('UPDATE day_stats SET start_equity = ?, pnl_net = ?, pnl_pct = ?, status = ?, updated_at = ? WHERE date = ?')
        .run(round2(baseline), round2(pnlNet), Math.round(pnlPct * 1e4) / 1e4, status, new Date().toISOString(), nextDate)
    }
    this.db.addAudit('system', 'history.cleanup', { removedDates: [...removedDates].sort() })
  }

  /** Persist a mark-to-market TOTAL equity point (cash + marked positions). Throttled to ~1/min. */
  private recordEquitySnapshot(force = false): void {
    if (!this.snapshot.connected) return
    const now = Date.now()
    if (!force && now - this.lastEquitySnapshot < 60_000) return
    const todayStart = `${todayUtc()}T00:00:00.000Z`
    // Keep full intraday resolution for today; compact older days to one point per hour plus the
    // day-end close so the historical curve keeps its shape without growing without bound.
    this.db.db
      .prepare(
        `DELETE FROM equity_snapshots
         WHERE ts < ? AND ts NOT LIKE '%T23:59:59.000Z'
           AND ts NOT IN (
             SELECT MAX(ts) FROM equity_snapshots WHERE ts < ? GROUP BY substr(ts, 1, 13)
           )`
      )
      .run(todayStart, todayStart)
    this.db.addEquitySnapshot(new Date().toISOString(), Math.round(this.snapshot.equity * 100) / 100)
    this.lastEquitySnapshot = now
  }

  // ---------------- lifecycle ----------------

  start(): void {
    if (this.timerMonitor || this.timerCycle) return
    this.scheduleTimers()
    void this.monitor()
  }

  stop(): void {
    if (this.timerMonitor) clearInterval(this.timerMonitor)
    if (this.timerCycle) clearInterval(this.timerCycle)
    this.timerMonitor = null
    this.timerCycle = null
  }

  /** Record one mark sample per product per monitor tick (≈30s) for the swing trail estimate. */
  private recordMarkSamples(): void {
    const now = Date.now()
    const seen = new Set<string>()
    for (const p of this.snapshot.positions) {
      if (!(p.qty > 0) || p.mark == null || !(p.mark > 0)) continue
      seen.add(p.product)
      const arr = this.markSamples.get(p.product) || []
      const last = arr[arr.length - 1]
      if (!last || now - last.ts >= 5000) arr.push({ ts: now, price: p.mark })
      while (arr.length && now - arr[0].ts > 20 * 60 * 1000) arr.shift()
      if (arr.length > 60) arr.splice(0, arr.length - 60)
      this.markSamples.set(p.product, arr)
    }
    // Drop samples for products no longer held.
    for (const product of this.markSamples.keys()) if (!seen.has(product)) this.markSamples.delete(product)
  }

  /** Average absolute 30s mark move (%), normalized by actual sample spacing, over the last ~10 min. */
  private recentSwingPct(product: string): number | null {
    const arr = this.markSamples.get(product)
    if (!arr || arr.length < 4) return null
    let sum = 0
    let n = 0
    for (let i = Math.max(1, arr.length - 21); i < arr.length; i++) {
      const dt = (arr[i].ts - arr[i - 1].ts) / 1000
      if (!(dt >= 5) || dt > 120) continue
      const prev = arr[i - 1].price
      if (!(prev > 0)) continue
      const pct = Math.abs(arr[i].price / prev - 1) * 100
      if (!Number.isFinite(pct)) continue
      sum += pct * Math.sqrt(30 / dt)
      n++
    }
    return n >= 3 ? sum / n : null
  }

  private swingPctByProduct(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const p of this.snapshot.positions) {
      const s = this.recentSwingPct(p.product)
      if (s != null) out[p.product] = s
    }
    return out
  }

  private markSamplesByProduct(): Record<string, { ts: number; price: number }[]> {
    const out: Record<string, { ts: number; price: number }[]> = {}
    for (const [product, arr] of this.markSamples) out[product] = arr
    return out
  }

  private scheduleTimers(): void {
    if (this.timerMonitor) clearInterval(this.timerMonitor)
    if (this.timerCycle) clearInterval(this.timerCycle)
    const monMs = Math.max(10, this.settings.monitorSeconds) * 1000
    const cycMs = Math.max(1, this.settings.cycleMinutes) * 60 * 1000
    this.timerMonitor = setInterval(() => {
      void this.monitor()
    }, monMs)
    this.timerCycle = setInterval(() => {
      void this.runCycle()
    }, cycMs)
    this.nextCycleAt = new Date(Date.now() + cycMs).toISOString()
  }

  private async monitor(): Promise<void> {
    try {
      this.lastMonitorAt = new Date().toISOString()
      await this.reconcile()
      if (this.snapshot.connected && !this.cycling && !this.settings.killSwitch && !this.isDryRun() && !this.snapshot.paper) {
        const cancelled = await this.cancelStaleEntryOrders(null)
        if (cancelled > 0) await this.reconcile()
      }
      if (this.snapshot.connected) this.recordMarkSamples()
      // A transient monitor failure (e.g. Coinbase CLI/network "fetch failed") must not keep the
      // "Last issue" banner up after monitoring has recovered. Cycle errors clear at the next cycle.
      if (this.lastErrorSource === 'monitor') {
        this.lastError = undefined
        this.lastErrorSource = null
      }
      // The protective floor is checked on every monitor tick, not only every 5-minute cycle:
      // waiting for the next cycle lets equity fall well below the target before liquidating.
      // Dry-run keeps simulating only in full cycles so it does not spam dry-run decisions.
      const floorBreached =
        this.snapshot.connected && !this.settings.killSwitch && !this.isDryRun() && isProtectiveFloorBreached(this.dayState)
      if (floorBreached) {
        await this.runCycle()
      } else if (this.snapshot.connected && !this.settings.killSwitch && !this.isDryRun() && !this.snapshot.paper) {
        await this.runFastPositionManagement()
      }
      this.onChange()
    } catch (e: any) {
      const msg = e?.message || String(e)
      const changed = this.lastError !== msg || this.lastErrorSource !== 'monitor'
      this.lastError = msg
      this.lastErrorSource = 'monitor'
      if (changed) this.onChange()
    }
  }

  // ---------------- settings ----------------

  strategyStatus() {
    return this.strategy.status()
  }

  reloadStrategy(): void {
    this.strategy.reload()
  }

  activateStrategy(id: string): { ok: boolean; message: string } {
    const res = this.strategy.activate(id)
    try {
      this.db.addAudit('user', 'strategy.activate', { id, ok: res.ok, message: res.message })
    } catch {
      /* non-fatal */
    }
    if (res.ok) this.onChange()
    return res
  }

  updateSettings(patch: Partial<Settings> & Record<string, any>): Settings {
    const prevMode = this.settings.mode
    const cur = this.settings
    const merged = mergeSettings({
      ...cur,
      ...patch,
      universe: { ...cur.universe, ...(patch.universe || {}) },
      llm: { ...cur.llm, ...(patch.llm || {}) },
      policy: {
        matrix: { ...cur.policy.matrix, ...(patch.policy?.matrix || {}) },
        caps: { ...cur.policy.caps, ...(patch.policy?.caps || {}) },
        overdrive: { ...cur.policy.overdrive, ...(patch.policy?.overdrive || {}) }
      }
    })
    // Dev/unpackaged builds cannot switch to live trading.
    if (!this.liveAllowed && merged.mode === 'live') {
      merged.mode = prevMode === 'live' ? 'dryrun' : prevMode
    }
    // sanitize basic numeric bounds
    merged.goalValue = Math.max(0, Number(merged.goalValue) || 0)
    merged.cycleMinutes = Math.min(120, Math.max(1, Math.round(Number(merged.cycleMinutes) || 5)))
    merged.monitorSeconds = Math.min(600, Math.max(10, Math.round(Number(merged.monitorSeconds) || 30)))
    merged.universe.minVolumeUsd = Math.max(0, Number(merged.universe.minVolumeUsd) || 0)
    merged.universe.maxSpreadBps = Math.max(1, Number(merged.universe.maxSpreadBps) || 15)
    const caps = merged.policy.caps
    caps.maxPositions = Math.max(1, Math.min(20, Math.round(Number(caps.maxPositions) || 1)))
    caps.maxPositionPct = Math.min(100, Math.max(1, Number(caps.maxPositionPct) || 100))
    caps.dailyLossPct = Math.max(0.1, Number(caps.dailyLossPct) || 5)
    caps.cooldownMinutes = Math.max(0, Number(caps.cooldownMinutes) || 0)
    caps.maxOrderUsdc = Math.max(0, Number(caps.maxOrderUsdc) || 0)
    caps.autoEntryMaxUsdc = Math.max(0, Number(caps.autoEntryMaxUsdc) || 0)
    caps.minScore = Math.min(100, Math.max(0, Number(caps.minScore) || 0))
    caps.minRiskReward = Math.max(0, Number(caps.minRiskReward) || 0)
    caps.tpAtrMult = Math.min(10, Math.max(0.25, Number(caps.tpAtrMult) || 2))
    const tpTrail = Number(caps.tpTrailPct)
    caps.tpTrailPct = !Number.isFinite(tpTrail) || tpTrail <= 0 ? 0 : Math.min(0.5, Math.max(0.001, tpTrail))
    const hvShare = Number(caps.highVolSharePct)
    caps.highVolSharePct = Number.isFinite(hvShare) ? Math.min(100, Math.max(0, hvShare)) : 10
    const hvMinRR = Number(caps.highVolMinRR)
    caps.highVolMinRR = Number.isFinite(hvMinRR) ? Math.min(10, Math.max(0, hvMinRR)) : 0.7
    const hvAtr = Number(caps.highVolAtrPct)
    caps.highVolAtrPct = Number.isFinite(hvAtr) ? Math.min(50, Math.max(0.1, hvAtr)) : 3
    const hvScore = Number(caps.highVolScoreMin)
    caps.highVolScoreMin = Number.isFinite(hvScore) ? Math.min(100, Math.max(0, hvScore)) : 85
    caps.highVolAutoApprove = caps.highVolAutoApprove === true || (caps.highVolAutoApprove as any) === 'true'
    caps.trailAtrMult = Math.min(10, Math.max(0.1, Number(caps.trailAtrMult) || 1.5))
    caps.trailMinPct = Math.min(0.5, Math.max(0.005, Number(caps.trailMinPct) || 0.02))
    caps.trailMaxPct = Math.min(0.5, Math.max(caps.trailMinPct, Number(caps.trailMaxPct) || 0.05))
    caps.trailPct = Math.min(0.5, Math.max(0.005, Number(caps.trailPct) || 0.08))
    caps.trailMinStepPct = Math.min(0.5, Math.max(0.001, Number(caps.trailMinStepPct) || 0.005))
    caps.trailThrottleSec = Math.max(0, Number(caps.trailThrottleSec) || 0)
    caps.limitGapPct = Math.min(0.5, Math.max(0, Number(caps.limitGapPct) || 0.015))
    const floorCushion = Number(merged.policy.overdrive.floorCushionPct)
    merged.policy.overdrive.floorCushionPct = Number.isFinite(floorCushion)
      ? Math.min(0.05, Math.max(0, floorCushion))
      : 0.0025

    this.settings = merged
    this.db.kvSet('settings', merged)
    this.db.addAudit('user', 'settings.update', patch)

    // paper and production (dryrun/live) are separate accounts. Switching across that boundary
    // resets today's baseline; switching dryrun <-> live keeps the same production day.
    if ((prevMode === 'paper') !== (merged.mode === 'paper')) {
      const date = todayUtc()
      this.db.db.prepare('DELETE FROM day_stats WHERE date = ?').run(date)
      this.db.db.prepare("DELETE FROM equity_snapshots WHERE ts >= ? AND ts NOT LIKE '%T23:59:59.000Z'").run(`${date}T00:00:00.000Z`)
      this.db.kvSet('bot_state', {})
      this.dayState = null
      this.lastEquitySnapshot = 0
    }
    if (this.timerMonitor) this.scheduleTimers()
    this.onChange()
    return merged
  }

  /** Account scope used to isolate paper activity from production (dry-run + live) activity. */
  private accountScope(): DecisionScope {
    return this.settings.mode === 'paper' ? 'paper' : 'production'
  }

  /** Production dry-run: no exchange actions (also forced whenever live trading is not allowed). */
  private isDryRun(): boolean {
    if (this.settings.mode === 'paper') return false
    return this.settings.mode === 'dryrun' || !this.liveAllowed
  }

  /** Record a decision in the current account's trail (paper vs production). */
  private logDecision(cycleId: string | null, kind: string, summary: string, data?: unknown, scope?: DecisionScope): void {
    this.db.addDecision(cycleId, kind, summary, data, scope ?? this.accountScope())
  }

  /** Cancel live BUY entry/add limit orders that stayed unfilled past the configured minutes TTL (default 2 min). */
  private async cancelStaleEntryOrders(cycleId: string | null): Promise<number> {
    const caps = this.settings.policy.caps
    const ttlMs = entryOrderTtlMs(Number(caps.entryOrderTtlMinutes ?? 2))
    if (!(ttlMs > 0)) return 0
    const now = Date.now()
    const stale = this.snapshot.openOrders.filter((o) => {
      if (String(o.side).toUpperCase() !== 'BUY') return false
      if (String(o.type).toUpperCase() !== 'LIMIT') return false
      if (!['OPEN', 'PENDING'].includes(String(o.status).toUpperCase())) return false
      const created = o.createdAt ? Date.parse(o.createdAt) : NaN
      return Number.isFinite(created) && now - created >= ttlMs
    })
    if (!stale.length) return 0
    try {
      await this.adapter.cancel(stale.map((o) => o.orderId))
    } catch (e: any) {
      this.logDecision(cycleId, 'order.cancel_failed', `Failed to cancel ${stale.length} stale entry order(s): ${e?.message || e}`, {
        orderIds: stale.map((o) => o.orderId)
      })
      return 0
    }
    for (const o of stale) {
      const created = o.createdAt ? Date.parse(o.createdAt) : now
      const ageMin = Math.max(0, Math.round((now - created) / 60_000))
      this.logDecision(
        cycleId,
        'entry.cancelled',
        `Cancelled unfilled ${o.productId} buy ${o.baseSize} @ ${o.limitPrice ?? '?'} after ${ageMin}m (TTL ${Number(caps.entryOrderTtlMinutes ?? 2)} min)`,
        {
          orderId: o.orderId,
          product: o.productId,
          side: o.side,
          type: o.type,
          limitPrice: o.limitPrice,
          baseSize: o.baseSize,
          filledSize: o.filledSize ?? 0,
          createdAt: o.createdAt,
          ageMs: now - created,
          ttlMs
        }
      )
    }
    return stale.length
  }

  // ---------------- post-loss cooldown ----------------

  private getBotState(): Record<string, any> {
    return this.db.kvGet<Record<string, any>>('bot_state') || {}
  }

  private autoCooldownUntil(now = Date.now()): number {
    const mins = Math.max(0, Number(this.settings.policy.caps.cooldownMinutes) || 0)
    if (mins <= 0) return 0
    const until = Number(this.getBotState().cooldownUntil || 0)
    return Number.isFinite(until) && until > now ? until : 0
  }

  /** Manual cooldown lasts until the next UTC midnight (or until cancelled). */
  private manualCooldownUntil(now = Date.now()): number {
    const bs = this.getBotState()
    if (bs.manualCooldownDate !== todayUtc()) return 0
    const until = Number(bs.manualCooldownUntil || 0)
    return Number.isFinite(until) && until > now ? until : 0
  }

  private activeCooldownUntil(now = Date.now()): number {
    return Math.max(this.autoCooldownUntil(now), this.manualCooldownUntil(now))
  }

  cooldownStatus(): CooldownState {
    const now = Date.now()
    const bs = this.getBotState()
    const autoUntil = this.autoCooldownUntil(now)
    const manualUntil = this.manualCooldownUntil(now)
    const until = Math.max(autoUntil, manualUntil)
    if (!until) return { active: false }
    const manual = manualUntil > 0
    const useManualReason = manual && manualUntil >= autoUntil
    const loss = bs.cooldownLossUsdc
    return {
      active: true,
      until: new Date(until).toISOString(),
      minutesRemaining: Math.max(1, Math.ceil((until - now) / 60_000)),
      reason: useManualReason ? 'manual cooldown' : typeof bs.cooldownReason === 'string' ? bs.cooldownReason : undefined,
      product: useManualReason ? undefined : typeof bs.cooldownProduct === 'string' ? bs.cooldownProduct : undefined,
      lossUsdc: useManualReason
        ? undefined
        : loss !== null && loss !== undefined && Number.isFinite(Number(loss))
          ? Number(loss)
          : undefined,
      manual
    }
  }

  /** Pause entries/adds until the next UTC midnight; trailing ratchets, TPs and exits stay active. */
  startManualCooldown(now = Date.now()): CooldownState {
    if (this.manualCooldownUntil(now)) return this.cooldownStatus()
    const d = new Date(now)
    const nextMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
    const bs = this.getBotState()
    bs.manualCooldownDate = todayUtc()
    bs.manualCooldownUntil = nextMidnight
    bs.manualCooldownSetAt = now
    this.db.kvSet('bot_state', bs)
    this.logDecision(
      null,
      'cooldown.start',
      `Manual cooldown — new entries paused until ${new Date(nextMidnight).toISOString().slice(0, 16).replace('T', ' ')} UTC (ratchets/exits stay active)`,
      { until: nextMidnight, manual: true, reason: 'manual cooldown' }
    )
    this.onChange()
    return this.cooldownStatus()
  }

  /** Cancel a manual cooldown early (UI asks for confirmation first). */
  cancelManualCooldown(): CooldownState {
    const bs = this.getBotState()
    if (bs.manualCooldownDate !== undefined || bs.manualCooldownUntil !== undefined || bs.manualCooldownSetAt !== undefined) {
      delete bs.manualCooldownDate
      delete bs.manualCooldownUntil
      delete bs.manualCooldownSetAt
      this.db.kvSet('bot_state', bs)
      this.logDecision(null, 'cooldown.end', 'Manual cooldown cancelled — new entries allowed again', { manual: true })
      this.onChange()
    }
    return this.cooldownStatus()
  }

  private checkManualCooldownExpiry(): void {
    const bs = this.getBotState()
    if (bs.manualCooldownDate === undefined && bs.manualCooldownUntil === undefined) return
    const expired = bs.manualCooldownDate !== todayUtc() || Number(bs.manualCooldownUntil || 0) <= Date.now()
    if (!expired) return
    delete bs.manualCooldownDate
    delete bs.manualCooldownUntil
    delete bs.manualCooldownSetAt
    this.db.kvSet('bot_state', bs)
    this.logDecision(null, 'cooldown.end', 'Manual cooldown ended at UTC day rollover — new entries allowed again', { manual: true })
  }

  /** Pause new entries/adds after the daily breaker / overdrive floor breach; exits and stops keep working. */
  private startCooldown(
    reason: string,
    opts: { product?: string; pnl?: number | null; at?: number; scope?: DecisionScope } = {}
  ): void {
    const mins = Math.max(0, Number(this.settings.policy.caps.cooldownMinutes) || 0)
    if (mins <= 0) return
    const at = opts.at ?? Date.now()
    const bs = this.getBotState()
    const prevUntil = Number(bs.cooldownUntil || 0)
    const until = Math.max(prevUntil > at ? prevUntil : 0, at + mins * 60_000)
    Object.assign(bs, {
      cooldownUntil: until,
      cooldownStartedAt: at,
      cooldownReason: reason,
      cooldownProduct: opts.product ?? null,
      cooldownLossUsdc: opts.pnl ?? null,
      cooldownEndLoggedFor: bs.cooldownEndLoggedFor === until ? bs.cooldownEndLoggedFor : null,
      cooldownBlockedLoggedFor: bs.cooldownBlockedLoggedFor === until ? bs.cooldownBlockedLoggedFor : null
    })
    this.db.kvSet('bot_state', bs)
    if (until > prevUntil + 1000 || prevUntil === 0) {
      const pnlText = opts.pnl != null ? ` · P&L ${opts.pnl >= 0 ? '+' : ''}${opts.pnl.toFixed(2)} USDC` : ''
      const prodText = opts.product ? ` on ${opts.product}` : ''
      this.logDecision(
        null,
        'cooldown.start',
        `Cooldown ${mins}m after ${reason}${prodText}${pnlText} — new entries paused until ${new Date(until).toISOString().slice(11, 16)} UTC`,
        { until, minutes: mins, reason, product: opts.product ?? null, pnl: opts.pnl ?? null },
        opts.scope ?? this.accountScope()
      )
    }
    this.onChange()
  }

  private checkCooldownExpiry(scope?: DecisionScope): void {
    const bs = this.getBotState()
    const until = Number(bs.cooldownUntil || 0)
    if (until > 0 && Date.now() >= until && bs.cooldownEndLoggedFor !== until) {
      bs.cooldownEndLoggedFor = until
      this.db.kvSet('bot_state', bs)
      this.logDecision(null, 'cooldown.end', 'Cooldown ended — new entries allowed again', { until }, scope ?? this.accountScope())
    }
  }

  // ---------------- market regime & sleeve tracking ----------------

  /** Fresh per-product regime check (used when approving an entry between cycles). */
  private async productRiskOff(product: string): Promise<{ riskOff: boolean; close: number | null; ema50: number | null }> {
    try {
      const candles = await this.market.candles(product, '1h', { minBars: 50, limit: 60 })
      if (!candles.length) return { riskOff: false, close: null, ema50: null }
      const closes = candles.map((c) => c.close)
      const ema50 = ema(closes, 50)
      const close = closes[closes.length - 1] ?? null
      return { riskOff: ema50 != null && close != null && close < ema50, close, ema50 }
    } catch {
      return { riskOff: false, close: null, ema50: null }
    }
  }

  /**
   * Per-candidate regime: each product is risk-off while its own price is below its 1h EMA50.
   * Only flips (and per-product details) are logged as decisions; other products stay tradeable.
   */
  private logCandidateRegimes(cycleId: string | null, candidates: Candidate[]): void {
    const bs = this.getBotState()
    const prevMap: Record<string, { riskOff: boolean; close: number; ema50: number }> =
      bs.riskOffProducts && typeof bs.riskOffProducts === 'object' ? bs.riskOffProducts : {}
    const next: Record<string, { riskOff: boolean; close: number; ema50: number }> = { ...prevMap }
    let changed = false
    for (const c of candidates) {
      const ema50 = c.metrics?.ema50_1h
      const close = c.proposal?.entry ?? c.price
      if (!(typeof ema50 === 'number' && Number.isFinite(ema50) && ema50 > 0)) continue
      if (!(typeof close === 'number' && Number.isFinite(close) && close > 0)) continue
      const riskOff = isCandidateRiskOff(c)
      const prev = prevMap[c.product]
      next[c.product] = { riskOff, close, ema50 }
      if (prev?.riskOff === riskOff) continue
      changed = true
      if (!prev && !riskOff) continue
      const details = `${c.product} 1h ${close.toPrecision(6)} vs EMA50 ${ema50.toPrecision(6)}`
      this.logDecision(
        cycleId,
        riskOff ? 'market.risk_off' : 'market.risk_on',
        riskOff
          ? `Market risk-off: ${details} — new entries paused for ${c.product} until it reclaims EMA50`
          : `Market risk-on: ${details} — new entries allowed again for ${c.product}`,
        { product: c.product, close, ema50 },
        this.accountScope()
      )
    }
    if (bs.marketRiskOff !== undefined) {
      delete bs.marketRiskOff
      changed = true
    }
    if (changed || JSON.stringify(prevMap) !== JSON.stringify(next)) {
      bs.riskOffProducts = next
      this.db.kvSet('bot_state', bs)
    }
  }

  private entrySleeves(): Record<string, string> {
    return this.db.kvGet<Record<string, string>>('entry_sleeves') || {}
  }

  private positionSleeves(): Record<string, string> {
    return this.db.kvGet<Record<string, string>>('position_sleeves') || {}
  }

  /** Tag a successfully executed entry; the sleeve is transferred to the position once filled. */
  private noteEntrySleeve(product: string | undefined, sleeve?: 'highVol' | 'standard'): void {
    if (!product) return
    const es = this.entrySleeves()
    const ps = this.positionSleeves()
    if (sleeve === 'highVol') es[product] = 'highVol'
    else {
      delete es[product]
      delete ps[product]
    }
    this.db.kvSet('entry_sleeves', es)
    this.db.kvSet('position_sleeves', ps)
  }

  /** Move pending entry sleeves onto live positions, drop stale tags, and stamp PositionView.sleeve. */
  private reconcileSleeves(positions: PositionView[], openOrders: OrderView[]): void {
    const es = this.entrySleeves()
    const ps = this.positionSleeves()
    for (const p of positions) {
      if (es[p.product]) {
        ps[p.product] = es[p.product]
        delete es[p.product]
      }
    }
    const posSet = new Set(positions.map((p) => p.product))
    for (const product of Object.keys(ps)) {
      if (!posSet.has(product)) delete ps[product]
    }
    for (const product of Object.keys(es)) {
      const hasOpenBuy = openOrders.some((o) => o.productId === product && o.side === 'BUY' && o.status === 'OPEN')
      if (!hasOpenBuy) delete es[product]
    }
    for (const p of positions) {
      p.sleeve = ps[p.product] === 'highVol' ? 'highVol' : undefined
    }
    this.db.kvSet('entry_sleeves', es)
    this.db.kvSet('position_sleeves', ps)
  }

  // ---------------- reconcile ----------------

  async reconcile(): Promise<void> {
    if (!this.liveAllowed && this.settings.mode === 'live') {
      this.updateSettings({ mode: 'dryrun' })
    }
    this.checkCooldownExpiry()
    this.checkManualCooldownExpiry()
    const auth = await this.adapter.authStatus()
    const connected = !!auth && auth.state === 'active'
    if (!connected) {
      this.snapshot = { ...emptySnapshot(this.settings.mode === 'paper', this.settings.mode === 'dryrun'), auth }
      this.dayState = null
      return
    }
    if (Date.now() - this.lastFeesAt > 10 * 60 * 1000) {
      try {
        this.fees = await this.adapter.fees()
        this.analysis.setFees(this.fees)
        try {
          this.db.kvSet('fees_current', { ...this.fees, ts: new Date().toISOString() })
        } catch {
          /* non-fatal */
        }
        this.lastFeesAt = Date.now()
      } catch {
        /* keep last fees */
      }
    }
    const products = await this.market.products()
    const productMap = new Map(products.map((p) => [p.product_id, p]))
    this.snapshot =
      this.settings.mode === 'paper'
        ? await this.reconcilePaper(productMap, auth)
        : await this.reconcileLive(productMap, auth, this.isDryRun())
    this.pruneExcludedPositions()
    this.computeDay()
    this.recordEquitySnapshot()
  }

  /** Products the user marked "excluded from bot trading" (manual holdings). */
  excludedPositions(): string[] {
    const raw = this.db.kvGet<any>('excluded_positions')
    return Array.isArray(raw) ? raw.filter((x: any) => typeof x === 'string' && x) : []
  }

  private excludedSet(): Set<string> {
    return new Set(this.excludedPositions())
  }

  /** Drop exclusions for positions that are no longer held (so a later bot entry is managed normally). */
  private pruneExcludedPositions(): void {
    if (!this.snapshot.connected) return
    const cur = this.excludedPositions()
    if (!cur.length) return
    const held = new Set(this.snapshot.positions.map((p) => p.product))
    const next = cur.filter((p) => held.has(p))
    if (next.length !== cur.length) this.db.kvSet('excluded_positions', next)
  }

  /** Exclude a position from all bot trading (manual toggle on the Positions page). */
  setPositionExcluded(product: string, excluded: boolean): void {
    const cur = new Set(this.excludedPositions())
    if (excluded) cur.add(product)
    else cur.delete(product)
    const next = [...cur].sort()
    this.db.kvSet('excluded_positions', next)
    this.db.addAudit('user', 'position.exclude', { product, excluded })
    this.logDecision(null, excluded ? 'position.excluded' : 'position.included',
      excluded
        ? `${product} excluded from bot trading — no auto exits, stops, ratchets or new entries on it`
        : `${product} returned to bot trading`,
      { product, excluded })
    this.onChange()
  }

  /** Positions visible to strategies/auto-management (excluded manual holdings are hidden). */
  private strategyPositions(): PositionView[] {
    const ex = this.excludedSet()
    if (!ex.size) return this.snapshot.positions
    return this.snapshot.positions.filter((p) => !ex.has(p.product))
  }

  private strategyCandidates(): Candidate[] {
    const ex = this.excludedSet()
    if (!ex.size) return this.candidates
    return this.candidates.filter((c) => !ex.has(c.product))
  }

  private strategyOpenOrders(): OrderView[] {
    const ex = this.excludedSet()
    if (!ex.size) return this.snapshot.openOrders
    return this.snapshot.openOrders.filter((o) => !ex.has(o.productId))
  }

  private async reconcileLive(productMap: Map<string, ProductInfo>, auth: AuthStatus, dryRun = false): Promise<Snapshot> {
    const bal = await this.adapter.balances()
    const accounts: any[] = Array.isArray(bal?.accounts) ? bal.accounts : []
    let usdcAvail = 0
    let usdcHold = 0
    const cryptos: { currency: string; avail: number; hold: number }[] = []
    for (const a of accounts) {
      const avail = Number(a.available_balance?.value || 0)
      const hold = Number(a.hold?.value || 0)
      if (a.currency === 'USDC') {
        usdcAvail += avail
        usdcHold += hold
      } else if (a.currency !== 'EUR' && a.type !== 'ACCOUNT_TYPE_FIAT' && avail + hold > 0) {
        // include every non-fiat holding (incl. EURC and tokens the CLI doesn't list, priced via REST fallback)
        cryptos.push({ currency: a.currency, avail, hold })
      }
    }
    const rawOpen = await this.adapter.openOrders()
    const openOrders = rawOpen.map(normalizeOrder)
    for (const o of openOrders) this.db.saveOrder(o)

    const prevPositions = new Map(this.db.listPositions().map((p) => [p.product, p]))
    if (Date.now() - this.lastFillsFetch > 60_000) {
      try {
        const rawFills = await this.adapter.fills()
        this.db.saveFills(rawFills.map(mapFill))
        this.lastFillsFetch = Date.now()
      } catch {
        /* ignore fills fetch errors */
      }
    }
    const positions: PositionView[] = []
    let invested = 0
    for (const c of cryptos) {
      const product = `${c.currency}-USDC`
      const prod = productMap.get(product)
      const quote = await this.market.quote(product).catch(() => null)
      const mark = quote?.bid ?? (prod ? Number(prod.price) || null : null)
      if (mark == null || !(mark > 0)) continue // cannot value → skip
      const qty = c.avail + c.hold
      if (!(qty > 0)) continue
      const prev = prevPositions.get(product)
      // Rebuild the current lot's cost basis from tracked fills when they reconcile with qty;
      // otherwise keep the stored value (or null for pre-existing holdings with unknown basis).
      const trackedAvg = this.computeAvgEntry(product, qty)
      let avgEntry = trackedAvg ?? prev?.avgEntry ?? null
      const sells = openOrders.filter((o) => o.productId === product && o.side === 'SELL')
      // Active attached exits surface as TAKE_PROFIT_STOP_LOSS orders (trigger_bracket_gtc):
      // limit_price = take-profit, stop_trigger_price = stop. A winner extension can attach a
      // second bracket for its added lot, so aggregate across all protective orders.
      const brackets = sells.filter((o) => o.type === 'TAKE_PROFIT_STOP_LOSS')
      const bracketOrder = brackets[0] || null
      const stopOnly = sells.find((o) => o.type === 'STOP_LIMIT') || null
      const tpOnly = sells.find((o) => o.type === 'LIMIT') || null
      const stopOrder = bracketOrder || stopOnly
      // Untradable dust keeps no trailing state; a later re-entry starts with a fresh high-water mark.
      const dust = isDustPosition({ qty, mark }, prod)
      let trailing = dust ? null : (prev?.trailing ?? null)
      if (stopOrder && !trailing) {
        // Start the trailing high-water mark at the current mark; deriving it from the initial
        // stop inflated it above the actual traded high and blocked ratchets until price exceeded it.
        trailing = { hwm: mark ?? 0 }
      }
      const positive = (v: number | null | undefined): v is number => v != null && Number.isFinite(v) && v > 0
      const stopPrices = [
        ...brackets.map((o) => o.stopPrice),
        ...(stopOnly ? [stopOnly.stopPrice ?? stopOnly.limitPrice] : [])
      ].filter(positive)
      const tpPrices = [...brackets.map((o) => o.limitPrice), ...(tpOnly ? [tpOnly.limitPrice] : [])].filter(positive)
      const stopPriceVal = stopPrices.length ? Math.max(...stopPrices) : null
      const stopLimitVal = stopOnly?.limitPrice ?? null
      const tpPriceVal = tpPrices.length ? Math.max(...tpPrices) : null
      const tpOrderIdVal = bracketOrder ? bracketOrder.orderId : tpOnly?.orderId
      const posView: PositionView = {
        product,
        base: c.currency,
        qty,
        available: c.avail,
        avgEntry,
        mark,
        marketValue: mark != null ? qty * mark : 0,
        unrealized: avgEntry != null && mark != null ? (mark - avgEntry) * qty : null,
        unrealizedPct: avgEntry != null && mark != null ? (mark / avgEntry - 1) * 100 : null,
        stopOrderId: stopOrder?.orderId,
        stopPrice: stopPriceVal,
        stopLimit: stopLimitVal,
        tpOrderId: tpOrderIdVal,
        tpPrice: tpPriceVal,
        trailing: trailing ?? undefined
      }
      positions.push(posView)
      invested += posView.marketValue
      this.db.savePosition({
        product,
        base: c.currency,
        qty,
        available: c.avail,
        avgEntry,
        stopOrderId: posView.stopOrderId ?? null,
        stopPrice: posView.stopPrice ?? null,
        stopLimit: posView.stopLimit ?? null,
        tpOrderId: posView.tpOrderId ?? null,
        tpPrice: posView.tpPrice ?? null,
        trailing: trailing ?? null,
        updatedAt: new Date().toISOString()
      })
    }
    for (const p of prevPositions.keys()) {
      if (!positions.find((x) => x.product === p)) this.db.deletePosition(p)
    }
    this.reconcileSleeves(positions, openOrders)
    const equity = usdcAvail + usdcHold + invested
    return {
      connected: true,
      auth,
      usdc: { available: usdcAvail, hold: usdcHold },
      positions,
      openOrders,
      equity,
      products: productMap,
      paper: false,
      dryRun
    }
  }

  private async reconcilePaper(productMap: Map<string, ProductInfo>, auth: AuthStatus): Promise<Snapshot> {
    if (!this.paper.state.initialized) {
      let startCash = 1000
      try {
        const bal = await this.adapter.balances()
        const accounts: any[] = Array.isArray(bal?.accounts) ? bal.accounts : []
        let cash = 0
        for (const a of accounts) if (a.currency === 'USDC') cash += Number(a.available_balance?.value || 0) + Number(a.hold?.value || 0)
        if (cash >= 1) startCash = cash
      } catch {
        /* fallback 1000 */
      }
      this.paper.ensureInit(startCash)
    }
    const quotes = new Map<string, { bid: number; ask: number }>()
    for (const pos of this.paper.getPositions()) {
      const q = await this.market.quote(pos.product).catch(() => null)
      if (q) quotes.set(pos.product, { bid: q.bid, ask: q.ask })
      else {
        const prod = productMap.get(pos.product)
        if (prod) quotes.set(pos.product, { bid: Number(prod.price), ask: Number(prod.price) })
      }
    }
    const events = this.paper.processMarks(quotes, this.fees)
    for (const ev of events) {
      this.logDecision(null, 'paper.exit', `Paper ${ev.reason.toUpperCase()} fill ${ev.product} ${ev.qty} @ ${ev.price} — P&L ${ev.pnl.toFixed(4)} USDC`, ev, 'paper')
    }
    const positions: PositionView[] = this.paper.getPositions().map((p) => {
      const mark = quotes.get(p.product)?.bid ?? null
      return {
        product: p.product,
        base: p.product.split('-')[0],
        qty: p.qty,
        available: p.qty,
        avgEntry: p.avgEntry,
        mark,
        marketValue: mark != null ? p.qty * mark : 0,
        unrealized: mark != null ? (mark - p.avgEntry) * p.qty : null,
        unrealizedPct: mark != null ? (mark / p.avgEntry - 1) * 100 : null,
        stopPrice: p.stopPrice,
        stopLimit: p.stopLimit,
        tpPrice: p.tpPrice,
        trailing: { hwm: p.hwm, lastMoveAt: p.lastMoveAt, trailPct: p.trailPct },
        sleeve: p.sleeve === 'highVol' ? 'highVol' : undefined
      }
    })
    const invested = positions.reduce((s, p) => s + p.marketValue, 0)
    return {
      connected: true,
      auth,
      usdc: { available: this.paper.state.cash, hold: 0 },
      positions,
      openOrders: this.paper.getOrders(),
      equity: this.paper.state.cash + invested,
      products: productMap,
      paper: true,
      dryRun: false
    }
  }

  private computeAvgEntry(product: string, expectedQty?: number): number | null {
    return averageCostBasis(this.db.fillsForProduct(product), expectedQty)
  }

  // ---------------- day stats ----------------

  private computeDay(): void {
    const date = todayUtc()
    const equity = this.snapshot.equity
    const prevDay = this.db.getDayStats(prevDayUtc(date))
    const existing = this.db.getDayStats(date)
    if (!existing) {
      // Anchor today's baseline to yesterday's close when known (close-to-close, consistent with
      // backfilled history); otherwise fall back to the current equity.
      const startEq = prevDay ? prevDay.equity : equity
      const goalUsdc = this.settings.goalType === 'pct' ? (startEq * this.settings.goalValue) / 100 : this.settings.goalValue
      this.db.upsertDayStats({
        date,
        startEquity: startEq,
        equity,
        realized: 0,
        unrealized: 0,
        fees: 0,
        pnlNet: 0,
        pnlPct: 0,
        goalType: this.settings.goalType,
        goalValue: this.settings.goalValue,
        goalUsdc,
        status: 'missed',
        trades: 0
      })
    }
    const row = this.db.getDayStats(date)!
    // Always keep today anchored to yesterday's close if yesterday exists (e.g. after backfill).
    const startEquity = prevDay ? prevDay.equity : row.startEquity
    const pnlNet = equity - startEquity
    const pnlPct = startEquity > 0 ? (pnlNet / startEquity) * 100 : 0
    const goalUsdc = this.settings.goalType === 'pct' ? (startEquity * this.settings.goalValue) / 100 : this.settings.goalValue
    let goalStatus: GoalStatus = 'missed'
    if (goalUsdc > 0 && pnlNet >= goalUsdc) goalStatus = pnlNet >= goalUsdc * 1.5 ? 'over' : 'hit'
    const overdrive = goalUsdc > 0 && pnlNet >= goalUsdc
    const unrealized = this.snapshot.positions.reduce((s, p) => s + (p.avgEntry != null && p.mark != null ? (p.mark - p.avgEntry) * p.qty : 0), 0)
    const realized = pnlNet - unrealized
    const dayStartIso = `${date}T00:00:00.000Z`
    const feesToday = this.db.feesSince(dayStartIso)
    const tradesToday = this.db.countFillsSince(dayStartIso)
    const bs = this.db.kvGet<any>('bot_state') || {}
    const floorEnabled = this.settings.policy.overdrive.floorEnabled
    if (overdrive && floorEnabled && bs.floorDate !== date) {
      bs.floorDate = date
      bs.floorTarget = startEquity + goalUsdc
      bs.floorEquity = bs.floorTarget
      bs.floorArmed = false
      bs.floorTriggered = false
      delete bs.floorBreachAt
      this.db.kvSet('bot_state', bs)
    }
    // Floor = goal target level + estimated taker fee to liquidate open positions at market.
    // Legacy/partial state: floorEquity used to be the target level, so migrate it to floorTarget.
    let equityFloor: number | null = null
    let floorArmed = false
    let floorTriggered = false
    if (bs.floorDate === date) {
      if (!(Number(bs.floorTarget) > 0)) bs.floorTarget = Number(bs.floorEquity) || startEquity + goalUsdc
      const floorTarget = Number(bs.floorTarget)
      const feeBuffer = this.estimatedLiquidationFee()
      const cushion = this.estimatedFloorCushion()
      // Cushion triggers earlier than the exact fee-inclusive floor so reaction time and market-sell
      // slippage are paid out of profit rather than eating into the goal target.
      equityFloor = Math.ceil((floorTarget + feeBuffer + cushion) * 100) / 100
      bs.floorEquity = equityFloor
      // Arm once equity reaches the fee-inclusive floor. Once triggered, the floor halts new
      // entries for the rest of the UTC day (to guarantee ending at least at the goal target).
      floorTriggered = bs.floorTriggered === true
      if (!floorTriggered && bs.floorArmed !== true && equity >= equityFloor - 1e-9) bs.floorArmed = true
      floorArmed = !floorTriggered && bs.floorArmed === true
      this.db.kvSet('bot_state', bs)
    }
    const breakerTriggered = bs.breakerDate === date
    this.db.upsertDayStats({
      date,
      startEquity,
      equity,
      realized,
      unrealized,
      fees: feesToday,
      pnlNet,
      pnlPct,
      goalType: this.settings.goalType,
      goalValue: this.settings.goalValue,
      goalUsdc,
      status: goalStatus,
      trades: tradesToday
    })
    this.dayState = {
      date,
      startEquity,
      equity,
      realized,
      unrealized,
      fees: feesToday,
      pnlNet,
      pnlPct,
      goalType: this.settings.goalType,
      goalValue: this.settings.goalValue,
      goalUsdc,
      goalStatus,
      overdrive,
      equityFloor,
      floorArmed,
      floorTriggered,
      breakerTriggered
    }
  }

  /** Estimated taker fee (USDC, rounded up to cents) to market-sell all open positions. */
  private openPositionsValue(): number {
    return this.snapshot.positions.reduce((sum, p) => sum + (Number.isFinite(p.marketValue) ? Math.max(0, p.marketValue) : 0), 0)
  }

  private estimatedLiquidationFee(): number {
    const positionsValue = this.openPositionsValue()
    const taker = Math.max(0, Number(this.fees.taker) || 0)
    if (!(positionsValue > 0) || !(taker > 0)) return 0
    return Math.ceil(positionsValue * taker * 100) / 100
  }

  private estimatedFloorCushion(): number {
    const positionsValue = this.openPositionsValue()
    const cushion = Math.max(0, Number(this.settings.policy.overdrive.floorCushionPct) || 0)
    if (!(positionsValue > 0) || !(cushion > 0)) return 0
    return Math.ceil(positionsValue * cushion * 100) / 100
  }

  /**
   * Warn once per holding when a position exists on Coinbase but its pair is not in the CLI
   * products list (e.g. tokens tradable only in the Coinbase app/DEX). The bot can value it via
   * the quote fallback but cannot place stops, TPs or exits, and strategies skip it.
   */
  private warnUntradablePositions(cycleId: string | null): void {
    if (this.snapshot.paper || !this.snapshot.connected) return
    const previous = this.db.kvGet<Record<string, boolean>>('untradable_positions') || {}
    const excluded = this.excludedSet()
    const next: Record<string, boolean> = {}
    for (const p of this.snapshot.positions) {
      if (this.snapshot.products.has(p.product)) continue
      if (excluded.has(p.product)) continue
      next[p.product] = true
      if (!previous[p.product]) {
        const value = p.marketValue > 0 ? ` (~$${p.marketValue.toFixed(2)})` : ''
        this.logDecision(
          cycleId,
          'position.untradable',
          `Manual holding ${p.product} ${p.qty}${value} is not tradable through the Coinbase CLI — no bot stop/TP or exit. Manage it manually in Coinbase.`,
          { product: p.product, base: p.base, qty: p.qty, marketValue: p.marketValue, avgEntry: p.avgEntry, stopPrice: p.stopPrice ?? null, tpPrice: p.tpPrice ?? null }
        )
      }
    }
    for (const product of Object.keys(previous)) {
      if (next[product]) continue
      const stillHeld = this.snapshot.positions.some((p) => p.product === product)
      this.logDecision(
        cycleId,
        'position.untradable_cleared',
        stillHeld ? `${product} marked excluded from bot trading` : `Untradable holding ${product} is no longer held`,
        { product }
      )
    }
    if (Object.keys(previous).length !== Object.keys(next).length || Object.keys(next).some((k) => !previous[k])) {
      this.db.kvSet('untradable_positions', next)
    }
  }

  // ---------------- cycle ----------------

  async runCycle(): Promise<void> {
    if (this.cycling) return
    this.cycling = true
    const cycleId = randomUUID()
    try {
      this.lastError = undefined
      this.lastErrorSource = null
      await this.reconcile()
      this.warnUntradablePositions(cycleId)
      this.approvals.expireOld()
      if (this.snapshot.connected && this.dayState && !this.settings.killSwitch) {
        const dryRun = this.isDryRun()
        if (!this.snapshot.paper && !dryRun) {
          const cancelled = await this.cancelStaleEntryOrders(cycleId)
          if (cancelled > 0) await this.reconcile()
        }
        const settings = this.settings
        const fees = this.fees
        const day = this.dayState
        const equity = this.snapshot.equity
        const cooldownUntil = this.activeCooldownUntil()
        if (cooldownUntil) {
          const bs = this.getBotState()
          if (bs.cooldownBlockedLoggedFor !== cooldownUntil) {
            bs.cooldownBlockedLoggedFor = cooldownUntil
            this.db.kvSet('bot_state', bs)
            const minsLeft = Math.max(1, Math.ceil((cooldownUntil - Date.now()) / 60_000))
            this.logDecision(
              cycleId,
              'cooldown.active',
              `Cooldown active (${minsLeft}m left) — new entries skipped${bs.cooldownReason ? ` (${bs.cooldownReason})` : ''}`,
              { cooldownUntil, reason: bs.cooldownReason ?? null },
              this.accountScope()
            )
          }
        }

        let candidates = this.candidates
        try {
          candidates = await this.analysis.runScan(settings, {
            held: this.snapshot.positions.map((p) => p.product),
            topN: this.strategy.activeScanTopN() ?? 12
          })
          this.candidates = candidates
          this.db.kvSet('last_candidates', { ts: new Date().toISOString(), items: candidates })
        } catch (e: any) {
          this.logDecision(cycleId, 'scan.error', e?.message || String(e))
        }
        this.logCandidateRegimes(cycleId, candidates)
        const riskOffProducts = new Set(candidates.filter((c) => isCandidateRiskOff(c)).map((c) => c.product))

        const pendingKeys = this.approvals.pendingKeys(this.accountScope())
        const plan = this.strategy.build({
          settings,
          fees,
          day,
          positions: this.strategyPositions(),
          openOrders: this.strategyOpenOrders(),
          candidates: this.strategyCandidates(),
          usdcAvailable: this.snapshot.usdc.available,
          equity,
          products: this.snapshot.products,
          pendingKeys,
          cooldownUntil: cooldownUntil || undefined,
          swingPctByProduct: this.swingPctByProduct(),
          markSamplesByProduct: this.markSamplesByProduct(),
          now: Date.now()
        })

        // persist updated trailing high-water marks
        for (const [product, tr] of Object.entries(plan.trailing)) {
          const row = this.db.listPositions().find((p) => p.product === product)
          if (!row) continue
          if (!row.trailing || row.trailing.hwm !== tr.hwm || row.trailing.trailPct !== tr.trailPct) {
            this.db.savePosition({
              ...row,
              trailing: { ...(row.trailing || {}), hwm: tr.hwm, trailPct: tr.trailPct }
            })
          }
        }

        const protectiveEvent = plan.breaker || plan.floorBreach
        if (protectiveEvent) {
          const reason = plan.breaker ? 'daily loss breaker' : 'overdrive equity floor'
          this.startCooldown(reason, { pnl: plan.breaker ? day.pnlNet : equity - (day.equityFloor ?? equity) })
          this.logDecision(
            cycleId,
            'protective.trigger',
            plan.breaker
              ? `Daily loss breaker triggered (${day.pnlPct.toFixed(2)}%)`
              : `Overdrive floor breached (equity ${equity.toFixed(2)} < fee-inclusive floor ${day.equityFloor}) — exits to USDC and entries halted for the day`,
            { day }
          )
        }

        let allExitsOk = true
        for (let intent of plan.intents) {
          const riskCtx = {
            settings,
            fees,
            usdcAvailable: this.snapshot.usdc.available,
            equity,
            positions: this.strategyPositions(),
            openOrders: this.strategyOpenOrders(),
            products: this.snapshot.products,
            cooldownUntil: this.activeCooldownUntil() || undefined,
            riskOffProducts,
            floorTriggered: day.floorTriggered
          }
          let risk = this.risk.validate(intent, riskCtx)
          if (risk.decision === 'forbidden') {
            this.logDecision(cycleId, 'intent.forbidden', `${intent.summary || intent.reason} — ${risk.reasons.join('; ')}`, { intent, risk })
            if (intent.kind === 'exit.toUsdc') allExitsOk = false
            continue
          }
          if (risk.decision === 'approval') {
            const key = `${intent.kind}:${intent.product || ''}`
            if (pendingKeys.has(key)) continue
            let preview: any = null
            if (!this.snapshot.paper && risk.previewParams) {
              try {
                preview = await this.adapter.preview(risk.previewParams)
              } catch (e: any) {
                preview = { error: e?.message || String(e) }
              }
              // If the book moved between scan and preview so a post-only entry would cross,
              // re-quote/reprice (downward only) and revalidate before presenting the approval.
              const isEntry = intent.kind === 'entry.new' || intent.kind === 'position.add'
              if (preview?.error && isEntry && isPostOnlyCrossError(String(preview.error))) {
                try {
                  const refreshed = await this.refreshEntryForExecution(intent)
                  const revalidated = this.risk.validate(refreshed.intent, riskCtx)
                  if (revalidated.decision === 'forbidden') {
                    this.logDecision(cycleId, 'intent.forbidden', `${refreshed.intent.summary || refreshed.intent.reason} — ${revalidated.reasons.join('; ')}`, {
                      intent: refreshed.intent,
                      risk: revalidated
                    })
                    continue
                  }
                  intent = refreshed.intent
                  preview = refreshed.preview
                  risk = revalidated
                } catch (e: any) {
                  preview = { error: e?.message || String(e) }
                }
              }
            } else if (this.snapshot.paper) {
              preview = { paper: true, ...intent.params }
            }
            const scope = this.accountScope()
            intent.meta = { ...(intent.meta || {}), scope, ...(dryRun ? { dryRun: true } : {}) }
            this.approvals.create(intent, preview, settings, this.stateSummary(), scope)
            pendingKeys.add(key)
            if (intent.kind === 'exit.toUsdc') allExitsOk = false
            continue
          }
          if (dryRun) {
            // Production dry-run: live data, full validation, but never touch exchange state.
            this.logDecision(cycleId, 'dryrun.intent', `DRY-RUN would execute: ${intent.summary || intent.reason}`, { intent, risk })
            continue
          }
          // auto-execute
          const execCtx = () => ({
            fees,
            paper: this.snapshot.paper,
            bestBid: this.snapshot.positions.find((p) => p.product === intent.product)?.mark ?? undefined
          })
          let res = await this.execution.execute(intent, execCtx())
          const isEntry = !this.snapshot.paper && (intent.kind === 'entry.new' || intent.kind === 'position.add')
          for (let attempt = 1; isEntry && !res.ok && attempt <= 2 && isPostOnlyCrossError(res.message); attempt++) {
            try {
              const refreshed = await this.refreshEntryForExecution(intent)
              intent = refreshed.intent
              res = await this.execution.execute(intent, execCtx())
            } catch (e: any) {
              res = { ok: false, message: `post-only retry failed: ${e?.message || String(e)}` }
            }
          }
          const autoLabel = intent.kind === 'entry.new' && intent.meta?.sleeve === 'highVol' ? 'AUTO (high-vol sleeve): ' : ''
          this.logDecision(cycleId, res.ok ? 'intent.executed' : 'intent.failed', `${autoLabel}${intent.summary || intent.reason} — ${res.message}`, { intent, res })
          if (!res.ok) {
            this.lastError = res.message
            this.lastErrorSource = 'cycle'
            if (intent.kind === 'exit.toUsdc') allExitsOk = false
          }
          if (res.ok && !this.snapshot.paper && intent.kind === 'entry.new' && intent.product) {
            this.noteEntrySleeve(intent.product, intent.meta?.sleeve === 'highVol' ? 'highVol' : 'standard')
          }
          if (res.ok && intent.kind === 'stop.ratchet' && intent.product) {
            const row = this.db.listPositions().find((p) => p.product === intent.product)
            if (row) {
              this.db.savePosition({
                ...row,
                stopPrice: Number(intent.params.stopPrice),
                stopLimit: Number(intent.params.limitPrice),
                trailing: { ...(row.trailing || { hwm: 0 }), ...(intent.meta?.trailing || {}), lastMoveAt: Date.now() }
              })
            }
          }
          if (res.ok && intent.kind === 'tp.set' && intent.product) {
            const row = this.db.listPositions().find((p) => p.product === intent.product)
            if (row) {
              this.db.savePosition({
                ...row,
                tpPrice: Number(intent.params.takeProfitPrice ?? intent.params.price),
                tpOrderId: res.orderId ?? row.tpOrderId
              })
            }
          }
        }

        if ((plan.breaker || plan.floorBreach) && allExitsOk && !dryRun) {
          const bs = this.db.kvGet<any>('bot_state') || {}
          if (plan.breaker) bs.breakerDate = day.date
          if (plan.floorBreach) {
            bs.floorDate = day.date
            bs.floorTriggered = true
            bs.floorArmed = false
            bs.floorBreachAt = new Date().toISOString()
          }
          this.db.kvSet('bot_state', bs)
          this.logDecision(
            cycleId,
            'protective.activated',
            plan.floorBreach
              ? `Protective exit complete — overdrive floor (${(day.equityFloor ?? 0).toFixed(2)} incl. fees) triggered; cooldown active`
              : 'Protective exit complete — daily loss breaker; cooldown active; new entries resume automatically after cooldown',
            { breaker: !!plan.breaker, floorBreach: !!plan.floorBreach }
          )
        }
      }
      await this.reconcile()
      this.cycleCount++
      this.lastCycleAt = new Date().toISOString()
      this.recordEquitySnapshot(true)
    } catch (e: any) {
      this.lastError = e?.message || String(e)
      this.lastErrorSource = 'cycle'
      this.logDecision(cycleId, 'cycle.error', this.lastError || 'unknown error')
    } finally {
      this.cycling = false
      this.onChange()
    }
  }

  /**
   * Fast 30s monitor pass: restore missing protection, ratchet trailing stops and trail TPs using
   * the adaptive swing width. Never scans/opens new entries or handles protective exits.
   */
  private async runFastPositionManagement(): Promise<void> {
    if (this.cycling || !this.snapshot.connected || !this.dayState) return
    if (this.settings.killSwitch || this.isDryRun() || this.snapshot.paper) return
    if (!this.snapshot.positions.some((p) => p.qty > 0)) return
    this.cycling = true
    try {
      const settings = this.settings
      const fees = this.fees
      const day = this.dayState
      const equity = this.snapshot.equity
      const plan = this.strategy.build({
        settings,
        fees,
        day,
        positions: this.strategyPositions(),
        openOrders: this.strategyOpenOrders(),
        candidates: this.strategyCandidates(),
        usdcAvailable: this.snapshot.usdc.available,
        equity,
        products: this.snapshot.products,
        pendingKeys: new Set<string>(),
        cooldownUntil: this.activeCooldownUntil() || undefined,
        swingPctByProduct: this.swingPctByProduct(),
        positionsOnly: true,
        now: Date.now()
      })
      // Persist updated high-water marks / current trail width even when no order is placed.
      const rows = this.db.listPositions()
      for (const [product, tr] of Object.entries(plan.trailing)) {
        const row = rows.find((p) => p.product === product)
        if (!row) continue
        if (!row.trailing || row.trailing.hwm !== tr.hwm || row.trailing.trailPct !== tr.trailPct) {
          this.db.savePosition({ ...row, trailing: { ...(row.trailing || {}), hwm: tr.hwm, trailPct: tr.trailPct } })
        }
      }
      const riskCtx = {
        settings,
        fees,
        usdcAvailable: this.snapshot.usdc.available,
        equity,
        positions: this.strategyPositions(),
        openOrders: this.strategyOpenOrders(),
        products: this.snapshot.products,
        cooldownUntil: this.activeCooldownUntil() || undefined,
        floorTriggered: day.floorTriggered
      }
      for (const intent of plan.intents) {
        if (intent.kind !== 'protect.position' && intent.kind !== 'stop.ratchet' && intent.kind !== 'tp.set') continue
        const risk = this.risk.validate(intent, riskCtx)
        if (risk.decision !== 'auto') continue
        const res = await this.execution.execute(intent, {
          fees,
          paper: false,
          bestBid: this.snapshot.positions.find((p) => p.product === intent.product)?.mark ?? undefined
        })
        if (res.ok) {
          this.logDecision(null, 'intent.executed', `${intent.summary || intent.reason} — ${res.message}`, { intent, res })
        } else {
          const key = `${intent.kind}:${intent.product || ''}:${res.message.slice(0, 120)}`
          const last = this.lastFastFailLog.get(key) ?? 0
          if (Date.now() - last >= 300_000) {
            this.lastFastFailLog.set(key, Date.now())
            this.logDecision(null, 'intent.failed', `${intent.summary || intent.reason} — ${res.message}`, { intent, res })
          }
        }
        if (res.ok && (intent.kind === 'stop.ratchet' || intent.kind === 'tp.set') && intent.product) {
          const row = this.db.listPositions().find((p) => p.product === intent.product)
          if (row) {
            if (intent.kind === 'stop.ratchet') {
              this.db.savePosition({
                ...row,
                stopPrice: Number(intent.params.stopPrice),
                stopLimit: Number(intent.params.limitPrice),
                trailing: { ...(row.trailing || { hwm: 0 }), ...(intent.meta?.trailing || {}), lastMoveAt: Date.now() }
              })
            } else {
              this.db.savePosition({
                ...row,
                tpPrice: Number(intent.params.takeProfitPrice ?? intent.params.price),
                tpOrderId: res.orderId ?? row.tpOrderId
              })
            }
          }
        }
      }
    } catch (e: any) {
      const msg = e?.message || String(e)
      if (this.lastError !== msg) {
        this.lastError = msg
        this.lastErrorSource = 'monitor'
      }
    } finally {
      this.cycling = false
      this.onChange()
    }
  }

  // ---------------- approvals ----------------

  /**
   * Re-quote and, if a post-only BUY limit would cross the live ask, lower it to a non-crossing
   * price below the ask (never raises it). Used before execution and on post-only race retries.
   */
  private async repriceEntryForBook(intent: Intent, forceBelowBid = false): Promise<{ intent: Intent; repriced: boolean }> {
    const product = intent.product
    if (!product) throw new Error('missing product')
    const params = intent.params || {}
    const origLimit = Number(params.limitPrice)
    const baseSize = Number(params.baseSize)
    if (!(origLimit > 0) || !(baseSize > 0)) throw new Error('invalid entry intent')
    const quote = await this.adapter.bestBidAsk(product)
    if (!(quote.bid > 0) || !(quote.ask > 0)) throw new Error(`no fresh quote for ${product}`)
    const prod = this.snapshot.products.get(product) || (await this.market.product(product).catch(() => null))
    const priceInc = Number(prod?.price_increment) || 0.00000001
    const postOnly = params.postOnly !== false
    let newLimit = origLimit
    if (postOnly) {
      const mode = this.settings.policy.caps.entryPriceMode || 'bid'
      const bidLimit = floorToIncrement(quote.bid, priceInc)
      const target = computeEntryLimit({ mode, bid: quote.bid, ask: quote.ask, priceInc, fallback: bidLimit })
      if (target > 0 && target < quote.ask) {
        // nearAsk moves to one tick below the live ask (faster fill, still post-only/maker);
        // bid mode only reprices downward when the book moved through the old limit.
        if (mode === 'nearAsk' || newLimit >= quote.ask || forceBelowBid) newLimit = target
      } else {
        let candidate = bidLimit
        let guard = 0
        while (candidate > 0 && candidate >= quote.ask && guard++ < 10) {
          candidate = floorToIncrement(candidate - Number(priceInc), priceInc)
        }
        if (!(candidate > 0) || candidate >= quote.ask) throw new Error(`could not derive a non-crossing post-only limit for ${product}`)
        if (newLimit >= quote.ask || forceBelowBid) newLimit = candidate
      }
      if (!(newLimit > 0) || newLimit >= quote.ask) throw new Error(`could not derive a non-crossing post-only limit for ${product}`)
    }
    const repriced = Math.abs(newLimit - origLimit) > 1e-12
    if (!repriced) return { intent, repriced: false }
    return {
      intent: {
        ...intent,
        params: { ...params, limitPrice: newLimit, orderUsdc: baseSize * newLimit, sizeUsdc: baseSize * newLimit },
        summary: `Buy ${baseSize} ${product.split('-')[0]} @ ${newLimit} (TP ${params.takeProfitPrice}, SL ${params.stopTriggerPrice})`
      },
      repriced: true
    }
  }

  /**
   * Refresh an entry against the live book right before preview/execution:
   * - nearAsk mode prices one tick below the live ask (still post-only/maker); bid mode only reprices
   *   downward to the live bid when the old limit would cross the ask;
   * - call Coinbase preview again, retrying with a fresh quote if the book crossed during the preview itself.
   */
  private async refreshEntryForExecution(
    intent: Intent
  ): Promise<{ intent: Intent; preview: Record<string, any>; repriced: boolean }> {
    let cur = intent
    let repriced = false
    let lastErr: any = null
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.repriceEntryForBook(cur, attempt > 0)
      cur = r.intent
      repriced = repriced || r.repriced
      const product = cur.product!
      const params = cur.params || {}
      const previewParams: Record<string, any> = {
        product_id: product,
        side: 'BUY',
        type: 'limit',
        base_size: String(params.baseSize),
        limit_price: String(params.limitPrice),
        post_only: params.postOnly !== false,
        attached_take_profit_price: String(params.takeProfitPrice),
        attached_stop_loss_price: String(params.stopTriggerPrice)
      }
      try {
        const preview = await this.adapter.preview(previewParams)
        return { intent: cur, preview, repriced }
      } catch (e: any) {
        lastErr = e
        if (!isPostOnlyCrossError(e?.message || String(e))) throw e
      }
    }
    throw lastErr
  }

  async decideApproval(id: string, decision: 'approve' | 'deny', note?: string): Promise<{ ok: boolean; message: string }> {
    if (this.decidingApprovals.has(id)) return { ok: false, message: 'approval is already being processed' }
    this.decidingApprovals.add(id)
    try {
      return await this.decideApprovalUnlocked(id, decision, note)
    } finally {
      this.decidingApprovals.delete(id)
    }
  }

  private async decideApprovalUnlocked(id: string, decision: 'approve' | 'deny', note?: string): Promise<{ ok: boolean; message: string }> {
    const a = this.db.getApproval(id)
    if (!a) return { ok: false, message: 'approval not found' }
    const aScope: DecisionScope = a.scope || a.intent.meta?.scope || (a.preview?.paper ? 'paper' : 'production')
    if (aScope !== this.accountScope()) return { ok: false, message: `approval belongs to ${aScope} mode, not ${this.settings.mode}` }
    if (a.status !== 'pending') return { ok: false, message: `approval already ${a.status}` }
    if (new Date(a.expiresAt).getTime() < Date.now()) {
      this.db.updateApproval(id, { status: 'expired', decidedAt: new Date().toISOString() })
      return { ok: false, message: 'approval expired' }
    }
    if (decision === 'deny') {
      this.db.updateApproval(id, { status: 'denied', decisionNote: note || null, decidedAt: new Date().toISOString() })
      this.logDecision(null, 'approval.denied', `Denied: ${a.intent.summary || a.intent.reason}`, { approvalId: id }, aScope)
      this.onChange()
      return { ok: true, message: 'denied' }
    }
    await this.reconcile()
    const riskOffProducts = new Set<string>()
    if (a.intent.product && (a.intent.kind === 'entry.new' || a.intent.kind === 'position.add')) {
      const regime = await this.productRiskOff(a.intent.product)
      if (regime.riskOff) riskOffProducts.add(a.intent.product)
    }
    const riskContext = () => ({
      settings: this.settings,
      fees: this.fees,
      usdcAvailable: this.snapshot.usdc.available,
      equity: this.snapshot.equity,
      positions: this.snapshot.positions,
      openOrders: this.snapshot.openOrders,
      products: this.snapshot.products,
      cooldownUntil: this.activeCooldownUntil() || undefined,
      riskOffProducts,
      floorTriggered: this.dayState?.floorTriggered === true
    })
    let intent = a.intent
    let risk = this.risk.validate(intent, riskContext())
    if (risk.decision === 'forbidden') {
      const msg = risk.reasons.join('; ')
      this.db.updateApproval(id, { status: 'failed', error: msg, decidedAt: new Date().toISOString() })
      this.logDecision(null, 'approval.failed', `Failed: ${intent.summary || intent.reason} — ${msg}`, { approvalId: id }, aScope)
      this.onChange()
      return { ok: false, message: msg }
    }
    if (this.isDryRun() || intent.meta?.dryRun) {
      this.db.updateApproval(id, {
        status: 'approved',
        decisionNote: note || 'dry-run: no action executed',
        decidedAt: new Date().toISOString(),
        error: null
      })
      this.logDecision(null, 'approval.approved', `DRY-RUN approved (no action executed): ${intent.summary || intent.reason}`, { approvalId: id, intent }, aScope)
      await this.reconcile()
      this.onChange()
      return { ok: true, message: 'Dry-run: approved — no order placed' }
    }
    let repriced = false
    const originalSummary = intent.summary
    if (!this.snapshot.paper && (intent.kind === 'entry.new' || intent.kind === 'position.add')) {
      try {
        const refreshed = await this.refreshEntryForExecution(intent)
        intent = refreshed.intent
        repriced = refreshed.repriced
        this.db.updateApproval(id, { intent, preview: refreshed.preview })
        if (repriced) {
          // Re-validate the re-priced intent (entry limit, stop/TP ordering, cash/size caps).
          risk = this.risk.validate(intent, riskContext())
          if (risk.decision === 'forbidden') {
            const msg = risk.reasons.join('; ')
            this.db.updateApproval(id, { status: 'failed', error: msg, decidedAt: new Date().toISOString() })
            this.logDecision(null, 'approval.failed', `Failed: ${intent.summary || intent.reason} — ${msg}`, { approvalId: id, intent }, aScope)
            this.onChange()
            return { ok: false, message: msg }
          }
        }
      } catch (e: any) {
        const msg = `preview refresh failed: ${e?.message || String(e)}`
        this.db.updateApproval(id, { status: 'failed', error: msg, decidedAt: new Date().toISOString() })
        this.logDecision(null, 'approval.failed', `Failed: ${intent.summary || intent.reason} — ${msg}`, { approvalId: id, intent }, aScope)
        this.onChange()
        return { ok: false, message: msg }
      }
    }
    let res = await this.execution.execute(intent, {
      fees: this.fees,
      paper: this.snapshot.paper,
      bestBid: this.snapshot.positions.find((p) => p.product === intent.product)?.mark ?? undefined
    })
    // A post-only BUY can cross the ask between quote/preview and create (the book moves while the
    // CLI spawns). Re-quote, lower the limit below the ask and retry the placement a couple times.
    const isEntry = !this.snapshot.paper && (intent.kind === 'entry.new' || intent.kind === 'position.add')
    for (let attempt = 1; isEntry && !res.ok && attempt <= 2 && isPostOnlyCrossError(res.message); attempt++) {
      try {
        const refreshed = await this.refreshEntryForExecution(intent)
        intent = refreshed.intent
        repriced = repriced || refreshed.repriced
        this.db.updateApproval(id, { intent, preview: refreshed.preview })
        if (refreshed.repriced) {
          risk = this.risk.validate(intent, riskContext())
          if (risk.decision === 'forbidden') {
            const msg = risk.reasons.join('; ')
            this.db.updateApproval(id, { status: 'failed', error: msg, decidedAt: new Date().toISOString() })
            this.logDecision(null, 'approval.failed', `Failed: ${intent.summary || intent.reason} — ${msg}`, { approvalId: id, intent }, aScope)
            this.onChange()
            return { ok: false, message: msg }
          }
        }
        res = await this.execution.execute(intent, {
          fees: this.fees,
          paper: this.snapshot.paper,
          bestBid: this.snapshot.positions.find((p) => p.product === intent.product)?.mark ?? undefined
        })
      } catch (e: any) {
        res = { ok: false, message: `post-only retry failed: ${e?.message || String(e)}` }
      }
    }
    if (!res.ok) {
      this.db.updateApproval(id, { status: 'failed', error: res.message, decidedAt: new Date().toISOString() })
      this.logDecision(null, 'approval.failed', `Failed: ${intent.summary || intent.reason} — ${res.message}`, { approvalId: id, intent }, aScope)
      this.onChange()
      return { ok: false, message: res.message }
    }
    const decisionNote =
      note ||
      (repriced && originalSummary
        ? `refresh preview: re-priced from "${originalSummary}" to "${intent.summary}"`
        : null)
    this.db.updateApproval(id, { status: 'approved', decisionNote, decidedAt: new Date().toISOString(), error: null })
    this.logDecision(null, 'approval.approved', `Approved: ${intent.summary || intent.reason} — ${res.message}`, { approvalId: id, intent }, aScope)
    if (!this.snapshot.paper && intent.kind === 'entry.new' && intent.product) {
      this.noteEntrySleeve(intent.product, intent.meta?.sleeve === 'highVol' ? 'highVol' : 'standard')
    }
    if (intent.kind === 'exit.toUsdc' && this.dayState && (intent.meta?.breaker || intent.meta?.floorBreach)) {
      const bs = this.db.kvGet<any>('bot_state') || {}
      if (intent.meta?.breaker) bs.breakerDate = this.dayState.date
      if (intent.meta?.floorBreach) {
        bs.floorDate = this.dayState.date
        bs.floorTriggered = true
        bs.floorArmed = false
        bs.floorBreachAt = new Date().toISOString()
      }
      this.db.kvSet('bot_state', bs)
    }
    await this.reconcile()
    this.recordEquitySnapshot(true)
    this.onChange()
    return { ok: true, message: res.message }
  }

  // ---------------- chat ----------------

  async sendChat(text: string): Promise<ChatMessage> {
    const userMsg: ChatMessage = { ts: new Date().toISOString(), role: 'user', content: text }
    this.db.addChat(userMsg)
    let reply = ''
    let proposedPatch: Partial<Settings> | null = null
    if (!this.settings.llm.enabled) {
      reply = 'LLM assistant is disabled in Settings.'
    } else {
      const res = await this.llm.chat(this.settings, text, this.stateSummary())
      if (!res) {
        reply = 'The local LLM (opencode) did not respond. Check that `opencode` is installed and signed in, or disable the LLM in Settings.'
      } else {
        reply = res.reply
        proposedPatch = res.proposedPatch
      }
    }
    const assistant: ChatMessage = {
      ts: new Date().toISOString(),
      role: 'assistant',
      content: reply,
      proposedPatch
    }
    const id = this.db.addChat(assistant)
    assistant.id = id
    this.onChange()
    return assistant
  }

  applyChatPatch(messageId: number): Settings | null {
    const msg = this.db.listChat(200).find((m) => m.id === messageId)
    if (!msg || !msg.proposedPatch) return null
    this.db.markChatApplied(messageId)
    return this.updateSettings(msg.proposedPatch as any)
  }

  // ---------------- manual actions / chart ----------------

  async requestExit(product: string): Promise<{ ok: boolean; message: string }> {
    await this.reconcile()
    const pos = this.snapshot.positions.find((p) => p.product === product)
    if (!pos) return { ok: false, message: 'position not found' }
    const intent: Intent = {
      kind: 'exit.toUsdc',
      product,
      params: { baseSize: pos.qty },
      reason: 'User requested exit from UI',
      summary: `Close ${pos.product} (${pos.qty})`
    }
    const risk = this.risk.validate(intent, {
      settings: this.settings,
      fees: this.fees,
      usdcAvailable: this.snapshot.usdc.available,
      equity: this.snapshot.equity,
      positions: this.snapshot.positions,
      openOrders: this.snapshot.openOrders,
      products: this.snapshot.products,
      cooldownUntil: this.activeCooldownUntil() || undefined
    })
    if (risk.decision === 'forbidden') return { ok: false, message: risk.reasons.join('; ') }
    if (risk.decision === 'approval') {
      let preview: any = null
      if (!this.snapshot.paper && risk.previewParams) {
        try {
          preview = await this.adapter.preview(risk.previewParams)
        } catch (e: any) {
          preview = { error: e?.message || String(e) }
        }
      }
      const scope = this.accountScope()
      intent.meta = { ...(intent.meta || {}), scope, ...(this.isDryRun() ? { dryRun: true } : {}) }
      this.approvals.create(intent, preview, this.settings, this.stateSummary(), scope)
      this.onChange()
      return { ok: true, message: 'Exit queued for approval (see Approvals)' }
    }
    if (this.isDryRun()) {
      this.logDecision(null, 'dryrun.intent', `DRY-RUN would execute: ${intent.summary}`, { intent })
      this.onChange()
      return { ok: true, message: 'DRY-RUN: would close position (no order placed)' }
    }
    const res = await this.execution.execute(intent, { fees: this.fees, paper: this.snapshot.paper, bestBid: pos.mark ?? undefined })
    this.logDecision(null, res.ok ? 'intent.executed' : 'intent.failed', `${intent.summary} — ${res.message}`, { intent, res })
    await this.reconcile()
    this.recordEquitySnapshot(true)
    this.onChange()
    return { ok: res.ok, message: res.message }
  }

  private buildChartPayload(product: string, granularity: string, candles: { start: number; open: number; high: number; low: number; close: number; volume: number }[]): ChartPayload {
    const closes = candles.map((c) => c.close)
    const series = (arr: (number | null)[]) => arr.map((v) => (v === null || !Number.isFinite(v) ? null : v))
    return {
      product,
      granularity,
      candles: candles.map((c) => ({ time: c.start, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume })),
      ema20: series(emaSeries(closes, 20)),
      ema50: series(emaSeries(closes, 50)),
      ema200: series(emaSeries(closes, 200)),
      rsi: series(rsiSeries(closes, 14)),
      atr: series(atrSeries(candles, 14))
    }
  }

  async getChart(product: string, granularity: string): Promise<ChartPayload> {
    const candles = await this.market.candles(product, granularity, { minBars: 200, limit: 300 })
    return this.buildChartPayload(product, granularity, candles)
  }

  /** Position chart: candles for the selected zoom range + fills for buy/sell markers + last buy price. */
  async getPositionChart(product: string, range: string): Promise<PositionChartPayload> {
    const cfgs: Record<string, { granularity: string; spanSec: number }> = {
      '48h': { granularity: '15m', spanSec: 48 * 3600 },
      '7d': { granularity: '1h', spanSec: 7 * 86400 },
      '30d': { granularity: '4h', spanSec: 30 * 86400 },
      '1y': { granularity: '1d', spanSec: 365 * 86400 }
    }
    const cfg = cfgs[range] || cfgs['48h']
    const candles = await this.market.candles(product, cfg.granularity, { minBars: 200, limit: 300 })
    const chart = this.buildChartPayload(product, cfg.granularity, candles)
    const allFills = this.db.fillsForProduct(product)
    const firstCandleMs = candles.length ? candles[0].start * 1000 : Date.now() - cfg.spanSec * 1000
    const fills: PositionChartFill[] = []
    let lastBuyPrice: number | null = null
    for (const f of allFills) {
      const t = Date.parse(f.time)
      if (!Number.isFinite(t)) continue
      const side = String(f.side || '').toUpperCase()
      if (side === 'BUY' && Number(f.price) > 0) lastBuyPrice = Number(f.price)
      if (t >= firstCandleMs - 86400_000) {
        fills.push({ time: t, side, price: Number(f.price), size: Number(f.size) })
      }
    }
    if (lastBuyPrice == null) {
      const pos = this.db.listPositions().find((p) => p.product === product)
      if (pos?.avgEntry && Number.isFinite(pos.avgEntry) && pos.avgEntry > 0) lastBuyPrice = pos.avgEntry
    }
    return { chart, fills, lastBuyPrice }
  }

  /**
   * Mirror the real production portfolio into the paper account:
   * paper cash = production USDC (available + hold), paper positions = production crypto holdings
   * with their live stop/TP/trailing state adopted. Resets today's paper baseline.
   */
  async syncPaperWithProduction(): Promise<{ ok: boolean; message: string }> {
    const auth = await this.adapter.authStatus()
    if (!auth || auth.state !== 'active') return { ok: false, message: 'Coinbase not connected' }
    const products = await this.market.products()
    const productMap = new Map(products.map((p) => [p.product_id, p]))
    const live = await this.reconcileLive(productMap, auth, false)
    const cash = live.usdc.available + live.usdc.hold
    const positions: PaperPosition[] = live.positions.map((p) => ({
      product: p.product,
      qty: p.qty,
      avgEntry: p.avgEntry ?? p.mark ?? 0,
      stopPrice: p.stopPrice ?? null,
      stopLimit: p.stopLimit ?? null,
      tpPrice: p.tpPrice ?? null,
      hwm: p.trailing?.hwm ?? p.mark ?? p.avgEntry ?? 0,
      lastMoveAt: p.trailing?.lastMoveAt,
      trailPct: p.trailing?.trailPct
    }))
    this.paper.replaceState(cash, positions)
    this.logDecision(
      null,
      'paper.resync',
      `Paper account resynced with production: ${cash.toFixed(2)} USDC + ${positions.length} position(s)`,
      {
        cash,
        positions: positions.map((p) => ({ product: p.product, qty: p.qty, avgEntry: p.avgEntry, stop: p.stopPrice, tp: p.tpPrice }))
      },
      'paper'
    )
    if (this.settings.mode === 'paper') {
      const date = todayUtc()
      this.db.db.prepare('DELETE FROM day_stats WHERE date = ?').run(date)
      // paper account changed: drop today's old intraday equity points (keep daily backfill points)
      this.db.db.prepare("DELETE FROM equity_snapshots WHERE ts >= ? AND ts NOT LIKE '%T23:59:59.000Z'").run(`${date}T00:00:00.000Z`)
      this.db.kvSet('bot_state', {})
      this.dayState = null
      this.lastEquitySnapshot = 0
      await this.reconcile()
      this.recordEquitySnapshot(true)
    }
    this.onChange()
    return { ok: true, message: `Paper resynced: ${cash.toFixed(2)} USDC + ${positions.length} position(s)` }
  }

  /**
   * Sync Coinbase fills for the requested range and refresh fees/trades on already-tracked days.
   * Equity history is deliberately FORWARD-ONLY: the Coinbase CLI does not expose deposits,
   * withdrawals or transfers, so rolling current balances backwards fabricates history. Only
   * real snapshots/day-stats recorded while Autopilot was running are kept.
   */
  async backfillHistory(days = 14): Promise<{ ok: boolean; message: string; data?: any }> {
    try {
      const auth = await this.adapter.authStatus()
      if (!auth || auth.state !== 'active') return { ok: false, message: 'Coinbase not connected' }
      const d = Math.max(1, Math.min(60, Math.round(Number(days) || 14)))
      const now = new Date()
      const y = now.getUTCFullYear()
      const m = now.getUTCMonth()
      const day = now.getUTCDate()
      const startDate = new Date(Date.UTC(y, m, day - d))
      const startIso = `${startDate.toISOString().slice(0, 10)}T00:00:00Z`
      const startDay = startIso.slice(0, 10)

      // Fetch + persist fills (used for cost basis and day fee totals)
      const rawFills = await this.adapter.fillsRange(startIso)
      const allFills = rawFills.map(mapFill).sort((a, b) => (a.time < b.time ? -1 : 1))
      const seen = new Set<string>()
      const fills = allFills.filter((f) => {
        if (seen.has(f.tradeId)) return false
        seen.add(f.tradeId)
        return true
      })
      this.db.saveFills(fills)

      // Refresh fees/trades for days that are actually tracked (never create synthetic days).
      const byDate = new Map<string, FillRow[]>()
      for (const f of fills) {
        const k = f.time.slice(0, 10)
        const arr = byDate.get(k) || []
        arr.push(f)
        byDate.set(k, arr)
      }
      for (const row of this.db.listDayStats(180)) {
        if (row.date < startDay) continue
        const list = byDate.get(row.date)
        if (!list) continue
        const fees = list.reduce((sum, f) => sum + f.commission, 0)
        this.db.db
          .prepare('UPDATE day_stats SET fees = ?, trades = ?, updated_at = ? WHERE date = ?')
          .run(Math.round(fees * 1e6) / 1e6, list.length, new Date().toISOString(), row.date)
      }

      const tracked = this.db.listDayStats(180).filter((r) => r.date >= startDay)
      const message = `Synced ${fills.length} fill(s); equity history covers ${tracked.length} tracked day(s) since ${tracked.length ? tracked[tracked.length - 1].date : 'first run'}. Deposits/transfers are not available via the Coinbase CLI, so earlier history is not fabricated.`
      this.logDecision(null, 'history.backfill', message, { days: d, fills: fills.length, mode: 'fills-only' }, 'production')
      await this.reconcile()
      this.onChange()
      return { ok: true, message, data: { fills: fills.length, trackedDays: tracked.length } }
    } catch (e: any) {
      return { ok: false, message: e?.message || String(e) }
    }
  }

  // ---------------- status / state ----------------

  stateSummary(): string {
    const d = this.dayState
    const cd = this.cooldownStatus()
    const parts: string[] = [
      `Mode: ${this.settings.mode}; connected=${this.snapshot.connected}; killSwitch=${this.settings.killSwitch}`,
      `Equity: ${this.snapshot.equity.toFixed(2)} USDC; cash available ${this.snapshot.usdc.available.toFixed(2)}; cash on hold ${this.snapshot.usdc.hold.toFixed(2)}`,
      d
        ? `Day ${d.date}: pnl ${d.pnlNet.toFixed(2)} USDC (${d.pnlPct.toFixed(2)}%), goal ${d.goalUsdc.toFixed(2)} USDC, status ${d.goalStatus}, overdrive ${d.overdrive}, floor=${d.equityFloor ?? 'none'} armed=${d.floorArmed} triggered=${d.floorTriggered}, breakerAlreadyTriggeredEarlierToday=${d.breakerTriggered}${cd.active ? `, cooldown ACTIVE (${cd.minutesRemaining}m remaining: ${cd.reason ?? 'loss'})` : ', cooldown inactive — new entries are allowed'}`
        : 'Day stats unavailable',
      `Positions: ${this.snapshot.positions.length ? this.snapshot.positions.map((p) => `${p.product} qty=${p.qty} mark=${p.mark} stop=${p.stopPrice ?? 'none'} tp=${p.tpPrice ?? 'none'}${p.sleeve === 'highVol' ? ' sleeve=highVol' : ''}`).join(' | ') : 'none'}`,
      (() => {
        const sr = summarizeSleeveRisk(this.snapshot.positions, this.snapshot.products, {
          exitFeeRate: this.fees.taker,
          limitGapPct: this.settings.policy.caps.limitGapPct
        })
        return `Risk weight: normal ${sr.regularCount} pos risk ${sr.regularRiskUsdc.toFixed(2)} USDC; high-risk ${sr.highVolCount} pos risk ${sr.highVolRiskUsdc.toFixed(2)} / budget ${sr.highVolRiskBudgetUsdc.toFixed(2)} USDC (remaining ${sr.highVolRiskRemainingUsdc.toFixed(2)})`
      })(),
      `Open orders: ${this.snapshot.openOrders.length}`,
      (() => {
        const off = this.candidates.filter((c) => isCandidateRiskOff(c))
        return `Market regime (per-candidate 1h EMA50): ${
          off.length
            ? off
                .map(
                  (c) =>
                    `${c.product} risk-off (${(c.proposal?.entry ?? c.price).toPrecision(6)} < EMA50 ${Number(c.metrics?.ema50_1h).toPrecision(6)})`
                )
                .join(' | ')
            : 'no scanned product risk-off'
        }`
      })()
    ]
    return parts.join('\n')
  }

  status(): BotStatus {
    const todayIso = `${todayUtc()}T00:00:00.000Z`
    const sum = this.db.llmSummary(todayIso)
    return {
      running: !!this.timerMonitor,
      mode: this.settings.mode,
      liveAllowed: this.liveAllowed,
      killSwitch: this.settings.killSwitch,
      lastCycleAt: this.lastCycleAt,
      lastMonitorAt: this.lastMonitorAt,
      nextCycleAt: this.nextCycleAt,
      lastError: this.lastError,
      cycleCount: this.cycleCount,
      paperEquity: this.snapshot.paper ? this.snapshot.equity : undefined,
      llm: {
        callsToday: sum.calls,
        promptTokensToday: sum.promptTokens,
        completionTokensToday: sum.completionTokens,
        costTodayUsd: sum.costUsd,
        costTotalUsd: sum.totalCostUsd
      }
    }
  }

  getState(): DashboardState {
    const history: DayHistoryRow[] = this.db.listDayStats(60)
    const scope = this.accountScope()
    // Historical equity curve: real snapshots (today intraday + compacted past points) merged with
    // one real close per tracked day from forward day stats. No synthetic pre-tracking points.
    const today = todayUtc()
    const pointByTs = new Map<string, number>()
    for (const p of this.db.listEquity(5000)) pointByTs.set(p.ts, p.equity)
    for (const d of history) {
      if (d.date < today && Number.isFinite(d.equity) && d.equity > 0) {
        pointByTs.set(`${d.date}T23:59:59.000Z`, d.equity)
      }
    }
    const equityCurve = [...pointByTs.entries()]
      .map(([ts, equity]) => ({ ts, equity }))
      .sort((a, b) => a.ts.localeCompare(b.ts))
    const lastBuyByProduct = new Map<string, number>()
    for (const p of this.snapshot.positions) {
      try {
        const fills = this.db.fillsForProduct(p.product)
        for (const f of fills) {
          if (String(f.side).toUpperCase() === 'BUY' && Number(f.price) > 0) lastBuyByProduct.set(p.product, Number(f.price))
        }
      } catch {
        /* ignore */
      }
    }
    return {
      auth: this.snapshot.auth,
      settings: this.settings,
      day: this.dayState,
      dayHistory: history,
      equityCurve,
      positions: this.snapshot.positions.map((p) => ({
        ...p,
        tradable: this.snapshot.products.has(p.product),
        excluded: this.excludedSet().has(p.product),
        lastBuyPrice: lastBuyByProduct.get(p.product) ?? null
      })),
      sleeveRisk: summarizeSleeveRisk(this.snapshot.positions, this.snapshot.products, {
        exitFeeRate: this.fees.taker,
        limitGapPct: this.settings.policy.caps.limitGapPct
      }),
      orders: this.snapshot.openOrders,
      candidates: this.candidates,
      approvals: this.db.listApprovals(undefined, 60, scope),
      chat: this.db.listChat(100),
      decisions: this.db.listDecisions(150, scope),
      cooldown: this.cooldownStatus(),
      llmUsage: this.db.listLlmUsage(100),
      bot: this.status(),
      fees: this.fees,
      usdc: this.snapshot.usdc,
      connected: this.snapshot.connected
    }
  }

  async refreshCandidates(): Promise<Candidate[]> {
    await this.reconcile()
    if (!this.dayState) return this.candidates
    this.candidates = await this.analysis.runScan(this.settings, {
      held: this.snapshot.positions.map((p) => p.product),
      topN: this.strategy.activeScanTopN() ?? 12
    })
    this.db.kvSet('last_candidates', { ts: new Date().toISOString(), items: this.candidates })
    this.onChange()
    return this.candidates
  }

  invalidateQuotes(): void {
    this.market.invalidateQuotes()
  }

  async resetPaper(cash: number): Promise<void> {
    this.paper.reset(cash > 0 ? cash : 1000)
    await this.reconcile()
    this.onChange()
  }
}
