import { randomUUID } from 'node:crypto'
import type { Adapter } from './coinbase/adapter'
import { normalizeOrder } from './coinbase/adapter'
import type { Db, FillRow, PositionRow } from './db'
import { MarketData } from './services/marketdata'
import { AnalysisService } from './services/analysis'
import { StrategyEngine } from './services/strategy'
import { RiskService } from './services/risk'
import { isDustPosition } from '../shared/positions'
import { ExecutionService } from './services/execution'
import { PaperBroker, type PaperPosition } from './services/paper'
import { LlmService } from './services/llm'
import { ApprovalService } from './services/approvals'
import { mergeSettings } from '../shared/defaults'
import { floorToIncrement } from '../shared/money'
import { ema, emaSeries, rsiSeries, atrSeries } from '../shared/indicators'
import type {
  AuthStatus,
  BotStatus,
  Candidate,
  ChartPayload,
  ChatMessage,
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
  private strategy = new StrategyEngine()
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
  nextCycleAt?: string
  lastError?: string
  private lastErrorSource: 'monitor' | 'cycle' | null = null
  cycleCount = 0

  constructor(db: Db, adapter: Adapter, onChange: () => void, opts: { liveAllowed?: boolean } = {}) {
    this.db = db
    this.adapter = adapter
    this.onChange = onChange
    this.liveAllowed = opts.liveAllowed !== false
    this.settings = mergeSettings(db.kvGet<Partial<Settings>>('settings'))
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
  }

  /** Persist a mark-to-market TOTAL equity point (cash + marked positions). Throttled to ~1/min. */
  private recordEquitySnapshot(force = false): void {
    if (!this.snapshot.connected) return
    const now = Date.now()
    if (!force && now - this.lastEquitySnapshot < 60_000) return
    const todayStart = `${todayUtc()}T00:00:00.000Z`
    // Keep intraday points for today only; day-end points (backfill / rollover) are retained forever.
    this.db.db.prepare("DELETE FROM equity_snapshots WHERE ts < ? AND ts NOT LIKE '%T23:59:59.000Z'").run(todayStart)
    this.db.addEquitySnapshot(new Date().toISOString(), Math.round(this.snapshot.equity * 100) / 100)
    this.lastEquitySnapshot = now
  }

  // ---------------- lifecycle ----------------

  start(): void {
    if (this.timerMonitor || this.timerCycle) return
    this.scheduleTimers()
    void this.monitor()
    // One-time automatic history backfill on first launch, so the Dashboard shows past days
    // (positions/equity reconstructed from Coinbase fills + daily closes).
    const flag = this.db.kvGet<any>('history_backfill_v2')
    if (!flag?.done) {
      setTimeout(() => {
        void this.backfillHistory(14)
          .then((r) => {
            this.db.kvSet('history_backfill_v2', { done: r.ok, ts: new Date().toISOString(), message: r.message })
            this.onChange()
          })
          .catch((e: any) => {
            this.db.kvSet('history_backfill_v2', { done: false, ts: new Date().toISOString(), message: e?.message || String(e) })
          })
      }, 3000)
    }
  }

  stop(): void {
    if (this.timerMonitor) clearInterval(this.timerMonitor)
    if (this.timerCycle) clearInterval(this.timerCycle)
    this.timerMonitor = null
    this.timerCycle = null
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
      // A transient monitor failure (e.g. Coinbase CLI/network "fetch failed") must not keep the
      // "Last issue" banner up after monitoring has recovered. Cycle errors clear at the next cycle.
      if (this.lastErrorSource === 'monitor') {
        this.lastError = undefined
        this.lastErrorSource = null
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
    caps.trailPct = Math.min(0.5, Math.max(0.005, Number(caps.trailPct) || 0.08))
    caps.trailMinStepPct = Math.min(0.5, Math.max(0.001, Number(caps.trailMinStepPct) || 0.01))
    caps.trailThrottleSec = Math.max(0, Number(caps.trailThrottleSec) || 0)
    caps.limitGapPct = Math.min(0.5, Math.max(0, Number(caps.limitGapPct) || 0.015))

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

  // ---------------- post-loss cooldown ----------------

  private getBotState(): Record<string, any> {
    return this.db.kvGet<Record<string, any>>('bot_state') || {}
  }

  private activeCooldownUntil(now = Date.now()): number {
    const mins = Math.max(0, Number(this.settings.policy.caps.cooldownMinutes) || 0)
    if (mins <= 0) return 0
    const until = Number(this.getBotState().cooldownUntil || 0)
    return Number.isFinite(until) && until > now ? until : 0
  }

  cooldownStatus(): CooldownState {
    const now = Date.now()
    const bs = this.getBotState()
    const until = this.activeCooldownUntil(now)
    if (!until) return { active: false }
    const loss = bs.cooldownLossUsdc
    return {
      active: true,
      until: new Date(until).toISOString(),
      minutesRemaining: Math.max(1, Math.ceil((until - now) / 60_000)),
      reason: typeof bs.cooldownReason === 'string' ? bs.cooldownReason : undefined,
      product: typeof bs.cooldownProduct === 'string' ? bs.cooldownProduct : undefined,
      lossUsdc: loss !== null && loss !== undefined && Number.isFinite(Number(loss)) ? Number(loss) : undefined
    }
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

  private async marketRegime(): Promise<{ riskOff: boolean; close: number | null; ema50: number | null }> {
    try {
      const candles = await this.market.candles('BTC-USDC', '1h', { minBars: 50, limit: 60 })
      if (!candles.length) return { riskOff: false, close: null, ema50: null }
      const closes = candles.map((c) => c.close)
      const ema50 = ema(closes, 50)
      const close = closes[closes.length - 1] ?? null
      return { riskOff: ema50 != null && close != null && close < ema50, close, ema50 }
    } catch {
      return { riskOff: false, close: null, ema50: null }
    }
  }

  private logMarketRegime(cycleId: string | null, regime: { riskOff: boolean; close: number | null; ema50: number | null }): void {
    const bs = this.getBotState()
    const prev = bs.marketRiskOff
    if (prev === regime.riskOff) return
    bs.marketRiskOff = regime.riskOff
    this.db.kvSet('bot_state', bs)
    if (prev === undefined && !regime.riskOff) return
    const details = `BTC-USDC 1h ${regime.close != null ? regime.close.toFixed(2) : '?'} vs EMA50 ${regime.ema50 != null ? regime.ema50.toFixed(2) : '?'}`
    this.logDecision(
      cycleId,
      regime.riskOff ? 'market.risk_off' : 'market.risk_on',
      regime.riskOff
        ? `Market risk-off: ${details} — new entries paused until BTC reclaims EMA50`
        : `Market risk-on: ${details} — new entries allowed again`,
      { close: regime.close, ema50: regime.ema50 },
      this.accountScope()
    )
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
    this.computeDay()
    this.recordEquitySnapshot()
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
      let avgEntry = prev?.avgEntry ?? null
      if (avgEntry == null) avgEntry = this.computeAvgEntry(product)
      const sells = openOrders.filter((o) => o.productId === product && o.side === 'SELL')
      // Active attached exits surface as a single TAKE_PROFIT_STOP_LOSS order (trigger_bracket_gtc):
      // limit_price = take-profit, stop_trigger_price = stop. Otherwise separate stop / limit orders.
      const bracketOrder = sells.find((o) => o.type === 'TAKE_PROFIT_STOP_LOSS') || null
      const stopOnly = sells.find((o) => o !== bracketOrder && o.type === 'STOP_LIMIT') || null
      const tpOnly = sells.find((o) => o !== bracketOrder && o.type === 'LIMIT') || null
      const stopOrder = bracketOrder || stopOnly
      // Untradable dust keeps no trailing state; a later re-entry starts with a fresh high-water mark.
      const dust = isDustPosition({ qty, mark }, prod)
      let trailing = dust ? null : (prev?.trailing ?? null)
      if (stopOrder && !trailing) {
        const stop = stopOrder.stopPrice ?? stopOrder.limitPrice ?? null
        if (stop) trailing = { hwm: Math.max(mark ?? 0, stop / (1 - this.settings.policy.caps.trailPct)) }
      }
      const stopPriceVal = bracketOrder
        ? (bracketOrder.stopPrice ?? null)
        : stopOnly
          ? (stopOnly.stopPrice ?? stopOnly.limitPrice ?? null)
          : null
      const stopLimitVal = bracketOrder ? null : (stopOnly?.limitPrice ?? null)
      const tpPriceVal = bracketOrder ? (bracketOrder.limitPrice ?? null) : (tpOnly?.limitPrice ?? null)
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

  private computeAvgEntry(product: string): number | null {
    const fills = this.db.fillsForProduct(product)
    const buys = fills.filter((f) => f.side === 'BUY')
    if (!buys.length) return null
    let qty = 0
    let cost = 0
    for (const f of buys) {
      qty += f.size
      cost += f.size * f.price + f.commission
    }
    return qty > 0 ? cost / qty : null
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
    if (overdrive && this.settings.policy.overdrive.floorEnabled && bs.floorDate !== date) {
      bs.floorDate = date
      bs.floorEquity = startEquity + goalUsdc
      this.db.kvSet('bot_state', bs)
    }
    const equityFloor = bs.floorDate === date ? Number(bs.floorEquity) : null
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
      breakerTriggered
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
      this.approvals.expireOld()
      if (this.snapshot.connected && this.dayState && !this.settings.killSwitch) {
        const settings = this.settings
        const fees = this.fees
        const day = this.dayState
        const equity = this.snapshot.equity
        const dryRun = this.isDryRun()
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

        const regime = await this.marketRegime()
        this.logMarketRegime(cycleId, regime)

        let candidates = this.candidates
        try {
          candidates = await this.analysis.runScan(settings, {
            held: this.snapshot.positions.map((p) => p.product),
            topN: 12
          })
          this.candidates = candidates
          this.db.kvSet('last_candidates', { ts: new Date().toISOString(), items: candidates })
        } catch (e: any) {
          this.logDecision(cycleId, 'scan.error', e?.message || String(e))
        }

        const pendingKeys = this.approvals.pendingKeys(this.accountScope())
        const plan = this.strategy.build({
          settings,
          fees,
          day,
          positions: this.snapshot.positions,
          openOrders: this.snapshot.openOrders,
          candidates,
          usdcAvailable: this.snapshot.usdc.available,
          equity,
          products: this.snapshot.products,
          pendingKeys,
          cooldownUntil: cooldownUntil || undefined,
          marketRiskOff: regime.riskOff,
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
            plan.breaker ? `Daily loss breaker triggered (${day.pnlPct.toFixed(2)}%)` : `Overdrive floor breached (equity ${equity.toFixed(2)} < floor ${day.equityFloor})`,
            { day }
          )
        }

        let allExitsOk = true
        for (const intent of plan.intents) {
          const risk = this.risk.validate(intent, {
            settings,
            fees,
            usdcAvailable: this.snapshot.usdc.available,
            equity,
            positions: this.snapshot.positions,
            openOrders: this.snapshot.openOrders,
            products: this.snapshot.products,
            cooldownUntil: this.activeCooldownUntil() || undefined,
            marketRiskOff: regime.riskOff
          })
          if (risk.decision === 'forbidden') {
            this.logDecision(cycleId, 'intent.forbidden', `${intent.summary || intent.reason} — ${risk.reasons.join('; ')}`, { intent, risk })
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
          const res = await this.execution.execute(intent, {
            fees,
            paper: this.snapshot.paper,
            bestBid: this.snapshot.positions.find((p) => p.product === intent.product)?.mark ?? undefined
          })
          this.logDecision(cycleId, res.ok ? 'intent.executed' : 'intent.failed', `${intent.summary || intent.reason} — ${res.message}`, { intent, res })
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
          bs.breakerDate = day.date
          this.db.kvSet('bot_state', bs)
          this.logDecision(cycleId, 'protective.activated', 'Protective exit complete — cooldown active; new entries resume automatically after cooldown', {})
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

  // ---------------- approvals ----------------

  /**
   * Refresh an entry approval against the live book right before execution:
   * - if the post-only limit would now cross the ask (price fell), re-price it to the current bid (never raises it);
   * - always call Coinbase preview again and return the fresh preview so stale-order errors surface cleanly.
   */
  private async refreshEntryForExecution(
    intent: Intent
  ): Promise<{ intent: Intent; preview: Record<string, any>; repriced: boolean }> {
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
    if (postOnly && newLimit >= quote.ask) {
      // BUY post-only must sit strictly below the ask; re-price only downward to the live bid.
      let candidate = floorToIncrement(quote.bid, priceInc)
      let guard = 0
      while (candidate > 0 && candidate >= quote.ask && guard++ < 10) {
        candidate = floorToIncrement(candidate - priceInc, priceInc)
      }
      if (!(candidate > 0) || candidate >= quote.ask) throw new Error(`could not derive a non-crossing post-only limit for ${product}`)
      if (candidate < newLimit) newLimit = candidate
    }
    const repriced = Math.abs(newLimit - origLimit) > 1e-12
    const nextIntent: Intent = repriced
      ? {
          ...intent,
          params: { ...params, limitPrice: newLimit, orderUsdc: baseSize * newLimit, sizeUsdc: baseSize * newLimit },
          summary: `Buy ${baseSize} ${product.split('-')[0]} @ ${newLimit} (TP ${params.takeProfitPrice}, SL ${params.stopTriggerPrice})`
        }
      : intent
    const previewParams: Record<string, any> = {
      product_id: product,
      side: 'BUY',
      type: 'limit',
      base_size: String(baseSize),
      limit_price: String(newLimit),
      post_only: postOnly,
      attached_take_profit_price: String(params.takeProfitPrice),
      attached_stop_loss_price: String(params.stopTriggerPrice)
    }
    const preview = await this.adapter.preview(previewParams)
    return { intent: nextIntent, preview, repriced }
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
    const regime = await this.marketRegime()
    const riskContext = () => ({
      settings: this.settings,
      fees: this.fees,
      usdcAvailable: this.snapshot.usdc.available,
      equity: this.snapshot.equity,
      positions: this.snapshot.positions,
      openOrders: this.snapshot.openOrders,
      products: this.snapshot.products,
      cooldownUntil: this.activeCooldownUntil() || undefined,
      marketRiskOff: regime.riskOff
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
    const res = await this.execution.execute(intent, {
      fees: this.fees,
      paper: this.snapshot.paper,
      bestBid: this.snapshot.positions.find((p) => p.product === intent.product)?.mark ?? undefined
    })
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
    if (intent.kind === 'exit.toUsdc' && this.dayState) {
      const bs = this.db.kvGet<any>('bot_state') || {}
      bs.breakerDate = this.dayState.date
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

  async getChart(product: string, granularity: string): Promise<ChartPayload> {
    const candles = await this.market.candles(product, granularity, { minBars: 200, limit: 300 })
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
   * Backfill day_stats + equity curve for past days from Coinbase fills and daily closes.
   * Rolls the current production portfolio backwards: undo each day's fills to recover end-of-day
   * holdings and USDC, value them at that day's close (USDC pairs, REST fallback for pairs the CLI
   * doesn't list). Assumes no deposits/withdrawals/transfers in the window.
   */
  async backfillHistory(days = 14): Promise<{ ok: boolean; message: string; data?: any }> {
    try {
      const auth = await this.adapter.authStatus()
      if (!auth || auth.state !== 'active') return { ok: false, message: 'Coinbase not connected' }
      const d = Math.max(1, Math.min(60, Math.round(Number(days) || 14)))
      const now = new Date()
      const today = todayUtc()
      const y = now.getUTCFullYear()
      const m = now.getUTCMonth()
      const day = now.getUTCDate()
      const startDate = new Date(Date.UTC(y, m, day - d))
      const startIso = `${startDate.toISOString().slice(0, 10)}T00:00:00Z`

      // Fills in range (paginated) — save for cost basis and day fees
      const rawFills = await this.adapter.fillsRange(startIso)
      const allFills = rawFills.map(mapFill).sort((a, b) => (a.time < b.time ? -1 : 1))
      const seen = new Set<string>()
      const fills = allFills.filter((f) => {
        if (seen.has(f.tradeId)) return false
        seen.add(f.tradeId)
        return true
      })
      this.db.saveFills(fills)

      // Current production balances
      const bal = await this.adapter.balances()
      const accounts: any[] = Array.isArray(bal?.accounts) ? bal.accounts : []
      let usdc = 0
      const qtyNow = new Map<string, number>()
      for (const a of accounts) {
        const avail = Number(a.available_balance?.value || 0)
        const hold = Number(a.hold?.value || 0)
        if (a.currency === 'USDC') usdc += avail + hold
        else if (a.currency !== 'EUR' && a.type !== 'ACCOUNT_TYPE_FIAT' && avail + hold > 0) {
          qtyNow.set(a.currency, avail + hold)
        }
      }

      // Map base currency -> pricing pair (prefer -USDC; fall back to -USD; REST candles handle the rest)
      const products = await this.market.products()
      const pairByBase = new Map<string, string>()
      for (const p of products) {
        if ((p.product_type || 'SPOT') !== 'SPOT' || p.status !== 'online') continue
        const base = p.product_id.split('-')[0]
        if (!pairByBase.has(base)) pairByBase.set(base, p.product_id)
        if (p.product_id.endsWith('-USDC')) pairByBase.set(base, p.product_id)
      }
      const neededBases = new Set<string>([...qtyNow.keys(), ...fills.map((f) => f.productId.split('-')[0])])
      for (const b of neededBases) {
        if (!pairByBase.has(b)) pairByBase.set(b, `${b}-USDC`)
      }

      // Daily close per product keyed by UTC date
      const closeByProduct = new Map<string, Map<string, number>>()
      for (const base of neededBases) {
        const pair = pairByBase.get(base)
        if (!pair || closeByProduct.has(pair)) continue
        const candles = await this.market.candles(pair, '1d', { minBars: 20, limit: 300 }).catch(() => [])
        const byDate = new Map<string, number>()
        for (const c of candles) byDate.set(new Date(c.start * 1000).toISOString().slice(0, 10), c.close)
        closeByProduct.set(pair, byDate)
      }
      const priceOn = (base: string, date: string): number | null => {
        const pair = pairByBase.get(base)
        if (!pair) return null
        const byDate = closeByProduct.get(pair)
        if (!byDate || !byDate.size) return null
        if (byDate.has(date)) return byDate.get(date)!
        let best: string | null = null
        for (const k of byDate.keys()) if (k <= date && (best === null || k > best)) best = k
        return best ? byDate.get(best)! : null
      }

      // Dates to backfill: startDate .. yesterday (UTC), ascending
      const dateList: string[] = []
      for (let i = d; i >= 1; i--) dateList.push(new Date(Date.UTC(y, m, day - i)).toISOString().slice(0, 10))
      const prevOfStart = prevDayUtc(dateList[0])

      // Group fills by UTC date
      const fillsByDate = new Map<string, FillRow[]>()
      for (const f of fills) {
        const k = f.time.slice(0, 10)
        const arr = fillsByDate.get(k) || []
        arr.push(f)
        fillsByDate.set(k, arr)
      }

      // Roll the portfolio backwards from "now" (end of today) using fills
      const qty = new Map(qtyNow)
      let cash = usdc
      const undoDay = (date: string) => {
        for (const f of fillsByDate.get(date) || []) {
          const base = f.productId.split('-')[0]
          if (f.side === 'BUY') {
            qty.set(base, (qty.get(base) || 0) - f.size)
            cash += f.size * f.price + f.commission
          } else {
            qty.set(base, (qty.get(base) || 0) + f.size)
            cash -= f.size * f.price - f.commission
          }
        }
      }
      const equityOn = (date: string): number => {
        let eq = cash
        for (const [base, q] of qty) {
          if (Math.abs(q) < 1e-12) continue
          const px = priceOn(base, date)
          if (px != null) eq += q * px
        }
        return eq
      }

      const equityEnd = new Map<string, number>()
      const needDates = [...dateList].reverse().concat(prevOfStart) // yesterday..start, prevOfStart
      let cursorDate = today
      for (const target of needDates) {
        undoDay(cursorDate)
        cursorDate = target
        equityEnd.set(target, equityOn(target))
      }

      let written = 0
      const rows: any[] = []
      for (const date of dateList) {
        const end = equityEnd.get(date)
        const startEq = equityEnd.get(prevDayUtc(date))
        if (end === undefined || startEq === undefined) continue
        const pnlNet = end - startEq
        const pnlPct = startEq > 0 ? (pnlNet / startEq) * 100 : 0
        const goalUsdc = this.settings.goalType === 'pct' ? (startEq * this.settings.goalValue) / 100 : this.settings.goalValue
        const status: GoalStatus = goalUsdc > 0 && pnlNet >= goalUsdc ? (pnlNet >= goalUsdc * 1.5 ? 'over' : 'hit') : 'missed'
        const dayFills = fillsByDate.get(date) || []
        const fees = dayFills.reduce((s, f) => s + f.commission, 0)
        this.db.upsertDayStats({
          date,
          startEquity: round2(startEq),
          equity: round2(end),
          realized: round2(pnlNet),
          unrealized: 0,
          fees: Math.round(fees * 1e6) / 1e6,
          pnlNet: round2(pnlNet),
          pnlPct: Math.round(pnlPct * 1e4) / 1e4,
          goalType: this.settings.goalType,
          goalValue: this.settings.goalValue,
          goalUsdc: round2(goalUsdc),
          status,
          trades: dayFills.length
        })
        this.db.addEquitySnapshot(`${date}T23:59:59.000Z`, round2(end))
        rows.push({ date, startEquity: round2(startEq), equity: round2(end), pnlNet: round2(pnlNet), pnlPct: Math.round(pnlPct * 1e2) / 1e2, status, trades: dayFills.length })
        written++
      }
      const message = `Backfilled ${written} day(s) from ${fills.length} fill(s) (${dateList[0]} → ${dateList[dateList.length - 1]}, close-to-close)`
      this.logDecision(null, 'history.backfill', message, { days: written, fills: fills.length, rows }, 'production')
      await this.reconcile()
      this.onChange()
      return { ok: true, message, data: { days: written, fills: fills.length, rows } }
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
        ? `Day ${d.date}: pnl ${d.pnlNet.toFixed(2)} USDC (${d.pnlPct.toFixed(2)}%), goal ${d.goalUsdc.toFixed(2)} USDC, status ${d.goalStatus}, overdrive ${d.overdrive}, breakerAlreadyTriggeredEarlierToday=${d.breakerTriggered}${cd.active ? `, cooldown ACTIVE (${cd.minutesRemaining}m remaining: ${cd.reason ?? 'loss'})` : ', cooldown inactive — new entries are allowed'}`
        : 'Day stats unavailable',
      `Positions: ${this.snapshot.positions.length ? this.snapshot.positions.map((p) => `${p.product} qty=${p.qty} mark=${p.mark} stop=${p.stopPrice ?? 'none'} tp=${p.tpPrice ?? 'none'}${p.sleeve === 'highVol' ? ' sleeve=highVol' : ''}`).join(' | ') : 'none'}`,
      `Open orders: ${this.snapshot.openOrders.length}`,
      `Market regime: BTC-USDC 1h below EMA50 riskOff=${this.getBotState().marketRiskOff === true}`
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
    return {
      auth: this.snapshot.auth,
      settings: this.settings,
      day: this.dayState,
      dayHistory: history,
      equityCurve: this.db.listEquity(5000),
      positions: this.snapshot.positions,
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
      topN: 12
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
