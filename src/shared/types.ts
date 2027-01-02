/* Shared types between Electron main, preload and renderer. */

export type PolicyMode = 'auto' | 'approval' | 'forbidden'

export const ACTION_KINDS = [
  'entry.new',
  'position.add',
  'tp.set',
  'stop.ratchet',
  'protect.position',
  'exit.market',
  'exit.toUsdc',
  'policy.change',
  'resume_after_breaker'
] as const
export type ActionKind = (typeof ACTION_KINDS)[number]

export const ACTION_LABELS: Record<ActionKind, string> = {
  'entry.new': 'Open new position',
  'position.add': 'Add to position',
  'tp.set': 'Set / raise take-profit',
  'stop.ratchet': 'Ratchet stop up',
  'protect.position': 'Restore protective TP/SL',
  'exit.market': 'Market exit',
  'exit.toUsdc': 'Protective exit to USDC',
  'policy.change': 'Change policy / settings',
  'resume_after_breaker': 'Resume after circuit breaker'
}

export interface PolicyCaps {
  maxPositions: number
  maxPositionPct: number
  dailyLossPct: number
  cooldownMinutes: number
  maxOrderUsdc: number
  autoEntryMaxUsdc: number
  minScore: number
  minRiskReward: number
  /** Take-profit target = entry + tpAtrMult × ATR(4h), independent of the daily goal. */
  tpAtrMult: number
  /** Trailing take-profit distance above current mark (fraction, 0 = disabled). Ratchets up only. */
  tpTrailPct: number
  /** % of equity reserved for the aggressive high-volatility sleeve (0 = off). */
  highVolSharePct: number
  /** Lower R:R gate inside the high-volatility sleeve. */
  highVolMinRR: number
  /** Minimum ATR(4h) % to qualify for the high-volatility sleeve. */
  highVolAtrPct: number
  /** Minimum candidate score inside the high-volatility sleeve. */
  highVolScoreMin: number
  /** Auto-approve new entries routed through the risky high-volatility bucket (still bounded by the bucket). */
  highVolAutoApprove: boolean
  /** Trailing stop = ATR(1h)% × this multiple, clamped to trailMinPct..trailMaxPct. */
  trailAtrMult: number
  trailMinPct: number
  trailMaxPct: number
  /** Intraday swing trail: avg |30s move|% × multiplier, clamped to swingTrailMin..Max (tighter of ATR/swing). */
  swingTrailMult: number
  swingTrailMinPct: number
  swingTrailMaxPct: number
  /** Fixed trailing stop fallback used only when ATR(1h) is unavailable. */
  trailPct: number
  trailMinStepPct: number
  trailThrottleSec: number
  /** Limit price sits this fraction below the stop trigger. */
  limitGapPct: number
  /** Entry/add limit pricing: 'bid' = passive at best bid; 'nearAsk' = post-only one tick below best ask (top of book, faster fills). */
  entryPriceMode?: 'bid' | 'nearAsk'
  /** Cancel unfilled entry/add orders after this many minutes (0 = never). Checked every monitor tick (30s) and cycle. */
  entryOrderTtlMinutes?: number
}

export interface OverdriveSettings {
  trailFactor: number
  sizeFactor: number
  floorEnabled: boolean
  /** Extra early-trigger cushion (fraction of open position value) for reaction time / slippage. */
  floorCushionPct: number
}

export interface Policy {
  matrix: Record<ActionKind, PolicyMode>
  caps: PolicyCaps
  overdrive: OverdriveSettings
}

export interface UniverseSettings {
  includeMajors: boolean
  minVolumeUsd: number
  maxSpreadBps: number
  excludeStablecoins: boolean
}

export interface LlmSettings {
  enabled: boolean
  model: string
  classifyEnabled: boolean
}

export interface Settings {
  goalType: 'pct' | 'amount'
  goalValue: number
  cycleMinutes: number
  monitorSeconds: number
  /** paper = simulated account · dryrun = production data, no actions · live = real orders */
  mode: 'paper' | 'dryrun' | 'live'
  killSwitch: boolean
  /** Show today's P&L % as text next to the macOS menu-bar (tray) icon. */
  showMenuBarPnl: boolean
  universe: UniverseSettings
  llm: LlmSettings
  policy: Policy
}

export interface AuthStatus {
  auth: string
  state: string
  granted_scope?: string
  expires_at?: number
  key_id?: string
}

export interface ProductInfo {
  product_id: string
  price: string
  price_percentage_change_24h?: string
  volume_24h?: string
  price_increment: string
  base_increment: string
  base_min_size: string
  quote_min_size: string
  status: string
  product_type?: string
  quote_currency_id?: string
  base_currency_id?: string
}

export interface CandidateProposal {
  entry: number
  stop: number
  stopLimit: number
  takeProfit: number
  targetNetPct: number
  grossNeededPct: number
  riskReward: number
  stopRiskPct: number
  sizeBase?: number
  sizeUsdc?: number
}

export interface Candidate {
  product: string
  price: number
  /** live best bid / best ask from the scan quote (used for entry limit pricing) */
  bid?: number
  ask?: number
  pct24: number
  volUsd: number
  spreadBps: number
  score: number
  flags: string[]
  metrics: {
    ema20_1h: number | null
    ema50_1h: number | null
    ema200_1h: number | null
    ema20_4h: number | null
    ema50_4h: number | null
    ema200_4h: number | null
    ema20_1d: number | null
    ema50_1d: number | null
    ema200_1d: number | null
    rsi1h: number | null
    rsi4h: number | null
    rsi1d: number | null
    atrPct1h: number | null
    atrPct4h: number | null
    atrPct1d: number | null
    swingLow: number | null
    swingHigh: number | null
    range24Pct: number | null
  }
  proposal: CandidateProposal
  reasons: string[]
}

export interface PositionView {
  product: string
  base: string
  qty: number
  available: number
  avgEntry: number | null
  /** Last BUY fill price (raw execution price, excluding fee) when a fill is recorded. */
  lastBuyPrice?: number | null
  mark: number | null
  marketValue: number
  unrealized: number | null
  unrealizedPct: number | null
  stopOrderId?: string
  stopPrice?: number | null
  stopLimit?: number | null
  tpOrderId?: string
  tpPrice?: number | null
  trailing?: { hwm: number; lastMoveAt?: number; trailPct?: number }
  /** Set when the position was opened by the aggressive high-volatility sleeve. */
  sleeve?: 'highVol' | 'standard'
  /** False when the Coinbase CLI products list doesn't include this pair (manual/unsupported holding). */
  tradable?: boolean
  /** True when the user excluded this position from bot trading (no bot exits, stops, ratchets or entries on it). */
  excluded?: boolean
}

/** Stop-loss risk weighting between normal R:R positions and the high-risk equity bucket. */
export interface SleeveRiskSummary {
  regularCount: number
  highVolCount: number
  /** Sum of stop-loss risk (USDC) across open normal positions. */
  regularRiskUsdc: number
  /** Sum of stop-loss risk (USDC) across open high-risk positions. */
  highVolRiskUsdc: number
  /** High-risk risk budget = normal positions' stop-loss risk. */
  highVolRiskBudgetUsdc: number
  highVolRiskRemainingUsdc: number
}

export interface OrderView {
  orderId: string
  clientOrderId?: string
  productId: string
  side: string
  type: string
  status: string
  baseSize: number
  limitPrice?: number | null
  stopPrice?: number | null
  stopDirection?: string | null
  postOnly?: boolean
  filledSize?: number
  completionPct?: number
  avgFillPrice?: number | null
  fee?: number | null
  attached?: { takeProfitPrice?: number | null; stopTriggerPrice?: number | null } | null
  createdAt?: string
}

export type GoalStatus = 'hit' | 'over' | 'missed'

/** Account scope for decisions/approvals: paper simulation vs production (dry-run + live). */
export type DecisionScope = 'paper' | 'production'

/** Post-loss cooldown: blocks new entries/adds for cooldownMinutes, then resumes automatically. */
export interface CooldownState {
  active: boolean
  until?: string
  minutesRemaining?: number
  reason?: string
  product?: string
  lossUsdc?: number
  /** True while a manual cooldown (until next UTC midnight) is set. */
  manual?: boolean
}

export interface DayState {
  date: string
  startEquity: number
  equity: number
  realized: number
  unrealized: number
  fees: number
  pnlNet: number
  pnlPct: number
  goalType: 'pct' | 'amount'
  goalValue: number
  goalUsdc: number
  goalStatus: GoalStatus
  overdrive: boolean
  /** Overdrive floor = day goal target + estimated taker fee to liquidate open positions. */
  equityFloor: number | null
  /** Floor is armed (equity reached the fee-inclusive floor) and eligible to trigger on a dip. */
  floorArmed: boolean
  /** Floor already triggered this breach episode; re-arms after equity recovers above the floor. */
  floorTriggered: boolean
  /** Daily loss breaker already fired today (once per UTC day). */
  breakerTriggered: boolean
}

export interface DayHistoryRow {
  date: string
  startEquity: number
  equity: number
  pnlNet: number
  pnlPct: number
  goalUsdc: number
  status: GoalStatus
  goalType: string
  goalValue: number
  trades: number
}

export interface Intent {
  id?: string
  kind: ActionKind
  product?: string
  params: Record<string, any>
  reason: string
  summary?: string
  meta?: Record<string, any>
}

export interface ApprovalView {
  id: string
  intent: Intent
  /** paper vs production account (set when created; used to keep the two trails separate) */
  scope?: DecisionScope
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'failed'
  createdAt: string
  expiresAt: string
  preview?: Record<string, any> | null
  classifier?: { risk?: string; recommendation?: string; reason?: string } | null
  decisionNote?: string | null
  error?: string | null
}

export interface LlmUsageView {
  ts: string
  model: string
  promptTokens: number
  completionTokens: number
  costUsd: number
  purpose: string
}

export interface ChatMessage {
  id?: number
  ts: string
  role: 'user' | 'assistant' | 'system'
  content: string
  proposedPatch?: Partial<Settings> | null
  applied?: boolean
}

export interface DecisionView {
  id?: number
  ts: string
  cycleId?: string
  scope?: DecisionScope
  kind: string
  summary: string
  data?: any
}

export interface UpdateInfo {
  available: boolean
  /** version that is installed on disk and newer than the running app */
  version?: string
  currentVersion: string
  installedVersion?: string
}

export interface AppInfo {
  version: string
  isDev: boolean
  liveAllowed: boolean
  userData: string
  update: UpdateInfo
}

export interface BotStatus {
  running: boolean
  mode: 'paper' | 'dryrun' | 'live'
  /** false in dev builds: live trading is blocked so a dev instance can never trade alongside production */
  liveAllowed: boolean
  killSwitch: boolean
  lastCycleAt?: string
  lastMonitorAt?: string
  nextCycleAt?: string
  lastError?: string
  cycleCount: number
  paperEquity?: number
  llm: {
    callsToday: number
    promptTokensToday: number
    completionTokensToday: number
    costTodayUsd: number
    costTotalUsd: number
  }
}

export interface DashboardState {
  auth: AuthStatus | null
  settings: Settings
  day: DayState | null
  dayHistory: DayHistoryRow[]
  equityCurve: { ts: string; equity: number }[]
  positions: PositionView[]
  sleeveRisk: SleeveRiskSummary
  orders: OrderView[]
  candidates: Candidate[]
  approvals: ApprovalView[]
  chat: ChatMessage[]
  decisions: DecisionView[]
  cooldown: CooldownState
  llmUsage: LlmUsageView[]
  bot: BotStatus
  fees: { taker: number; maker: number; tier?: string }
  usdc: { available: number; hold: number }
  connected: boolean
}

export interface FeeRates {
  taker: number
  maker: number
  tier?: string
}

export interface ChartPayload {
  product: string
  granularity: string
  candles: { time: number; open: number; high: number; low: number; close: number; volume: number }[]
  ema20: (number | null)[]
  ema50: (number | null)[]
  ema200: (number | null)[]
  rsi: (number | null)[]
  atr: (number | null)[]
}

export interface PositionChartFill {
  /** fill time in ms since epoch */
  time: number
  side: string
  price: number
  size: number
}

export interface PositionChartPayload {
  chart: ChartPayload
  /** Fills within the loaded candle window (markers may be clipped to visible zoom). */
  fills: PositionChartFill[]
  /** Most recent BUY fill price (falls back to avg entry when no buy fill is recorded). */
  lastBuyPrice: number | null
}
