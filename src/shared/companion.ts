import type { MonthlyGoalProgress } from './goal'
import type { Lesson } from './learnings'
import type { StrategyBench, StrategyEntry } from './strategies'
import type { ApprovalView, ChatMessage, CooldownState, DecisionScope, GoalStatus, PositionView } from './types'

/** Shared between Electron main (companion server + desktop UI) and the mobile PWA. */

export type CompanionAlertSeverity = 'info' | 'good' | 'warning' | 'critical' | 'approval'

export interface CompanionDeviceView {
  id: string
  name: string
  createdAt: string
  lastSeenAt: string | null
  expiresAt: string
  pushSubscriptions: number
  lastReadAlertId: number
}

export interface CompanionTailscaleStatus {
  installed: boolean
  running: boolean
  dnsName?: string
  url?: string
  error?: string
  checkedAt: string
}

export type CompanionPublicUrlSource = 'tailscale' | 'custom'

export type CompanionTunnelState = 'off' | 'starting' | 'running' | 'degraded' | 'restarting' | 'unavailable'

/** App-supervised ngrok tunnel state (watchdog health probes + automatic restarts). */
export interface CompanionTunnelStatus {
  /** true when the app is supervising an ngrok agent for the current custom URL */
  managed: boolean
  /** true when an externally started ngrok agent is currently serving the URL and being watched */
  external?: boolean
  state: CompanionTunnelState
  url?: string
  port?: number
  pid?: number
  binPath?: string
  startedAt?: string
  lastProbeAt?: string
  lastProbeOk?: boolean
  lastProbeStatus?: number | null
  lastProbeError?: string
  /** True when the probe got an auth-gate redirect (still proves the tunnel edge is online). */
  authGatedProbe?: boolean
  consecutiveFailures: number
  restarts: number
  lastError?: string
  lastExitAt?: string
  lastExitCode?: number | null
  nextRestartAt?: string
  logTail?: string[]
}

export interface CompanionStatus {
  enabled: boolean
  running: boolean
  dev: boolean
  host: string
  port: number
  localUrl: string
  /** Active public URL (custom tunnel takes precedence over Tailscale) */
  publicUrl?: string
  publicUrlSource?: CompanionPublicUrlSource
  /** Saved custom HTTPS tunnel origin (ngrok / Cloudflare Tunnel), if any */
  customPublicUrl?: string
  /** URL to open on the phone (public URL when available) */
  phoneUrl?: string
  tailscale: CompanionTailscaleStatus
  serveCommand: string
  devices: CompanionDeviceView[]
  pushSubscriptions: number
  vapidPublicKey?: string
  lastError?: string
  /** Supervisor status for the custom ngrok tunnel (watchdog + auto-restart) */
  tunnel: CompanionTunnelStatus
}

export interface CompanionPairing {
  code: string
  url: string
  expiresAt: string
}

export interface CompanionSessionInfo {
  authenticated: true
  device: { id: string; name: string }
  csrfToken: string
  pushPublicKey?: string
}

export interface CompanionDaySummary {
  date: string
  startEquity: number
  equity: number
  pnlNet: number
  pnlPct: number
  goalType: 'pct' | 'amount'
  goalValue: number
  goalUsdc: number
  goalStatus: GoalStatus
  overdrive: boolean
  equityFloor: number | null
  breakerTriggered: boolean
}

export interface CompanionPosition extends PositionView {
  /** % of total equity */
  sharePct: number
}

export interface CompanionOverview {
  generatedAt: string
  scope: DecisionScope
  mode: 'paper' | 'dryrun' | 'live'
  dryRun: boolean
  liveAllowed: boolean
  connected: boolean
  killSwitch: boolean
  cooldown: CooldownState
  equity: number
  usdc: { available: number; hold: number }
  day: CompanionDaySummary | null
  monthly: MonthlyGoalProgress | null
  positions: CompanionPosition[]
  maxPositions: number
  pendingApprovals: number
  unreadAlerts: number
  lastAlertId: number
  bot: {
    running: boolean
    lastCycleAt?: string
    nextCycleAt?: string
    lastError?: string
    cycleCount: number
  }
  fees: { maker: number; taker: number }
  /** VAPID public key for enabling Web Push on this device (null when push is unavailable). */
  pushPublicKey?: string
}

export interface CompanionApprovalsPayload {
  scope: DecisionScope
  mode: 'paper' | 'dryrun' | 'live'
  dryRun: boolean
  pending: ApprovalView[]
  history: ApprovalView[]
}

export interface CompanionAlertView {
  id: number
  ts: string
  scope: DecisionScope
  kind: string
  severity: CompanionAlertSeverity
  title: string
  body: string
  approvalId?: string | null
  read: boolean
}

export interface CompanionAlertsPayload {
  alerts: CompanionAlertView[]
  latestId: number
  lastReadAlertId: number
  unread: number
}

export interface CompanionApprovalDecisionResult {
  result: { ok: boolean; message: string }
}

export interface CompanionPushSubscriptionInput {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

export interface CompanionPushSubscribeResult {
  ok: boolean
  subscriptions: number
  message?: string
}

export interface CompanionPushTestResult {
  ok: boolean
  sent: number
  message: string
}

export interface CompanionLearningsPayload {
  lessons: Lesson[]
}

export interface CompanionStrategyListPayload {
  activeId: string
  updatedAt: string
  entries: StrategyEntry[]
}

export interface CompanionStrategyDetailPayload {
  activeId: string
  entry: StrategyEntry
  bench: StrategyBench | null
  code: string | null
}

export interface CompanionChatPayload {
  messages: ChatMessage[]
  llmEnabled: boolean
  model?: string
}
