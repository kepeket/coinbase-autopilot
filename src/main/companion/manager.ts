import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import type { CompanionAlertRow, CompanionDeviceRow, Db } from '../db'
import type { ChatMessage, DashboardState } from '../../shared/types'
import type {
  CompanionDeviceView,
  CompanionPairing,
  CompanionPushSubscribeResult,
  CompanionPushSubscriptionInput,
  CompanionPushTestResult,
  CompanionStatus,
  CompanionTailscaleStatus
} from '../../shared/companion'
import { AlertEngine } from './alerts'
import { PushService, type PushPayload, type SecretCodec } from './push'
import { CompanionServer, type PairFailure, type PairSuccess } from './server'
import { detectTailscale } from './tailscale'
import { TunnelSupervisor } from './tunnel'

const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const PAIR_TTL_MS = 5 * 60 * 1000
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000

export interface CompanionManagerOpts {
  db: Db
  getState: () => DashboardState
  decideApproval: (id: string, decision: 'approve' | 'deny', note?: string) => Promise<{ ok: boolean; message: string }>
  learningsDir: string
  strategiesDir: string
  sendChat: (text: string) => Promise<ChatMessage>
  applyChatPatch: (messageId: number) => boolean
  mobileDir: string
  port: number
  isDev: boolean
  secretCodec: SecretCodec
  tailscaleDetector?: () => Promise<CompanionTailscaleStatus>
  onError?: (message: string) => void
  onTunnelNotify?: (title: string, body: string) => void
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function safeEqual(a: string, b: string): boolean {
  const ba = createHash('sha256').update(a).digest()
  const bb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ba, bb)
}

function emptyTailscale(): CompanionTailscaleStatus {
  return { installed: false, running: false, checkedAt: new Date(0).toISOString() }
}

function errMsg(e: any): string {
  return String(e?.message || e || 'unknown error').slice(0, 300)
}

/**
 * Normalize a custom tunnel origin (ngrok reserved domain, Cloudflare Tunnel hostname, …).
 * Only an https origin is accepted so cookies stay Secure and no path tricks reach the companion API.
 */
export function normalizeCustomPublicUrl(input: unknown): string | null {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  if (raw.length > 300) throw new Error('Tunnel URL is too long')
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error('Enter a full URL including https://, for example https://your-name.ngrok-free.app')
  }
  if (u.protocol !== 'https:') throw new Error('Tunnel URL must start with https://')
  if (u.username || u.password) throw new Error('Tunnel URL must not contain credentials')
  if (u.pathname !== '/' || u.search || u.hash) throw new Error('Enter only the tunnel origin — no path, query or fragment')
  const host = u.hostname.toLowerCase()
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) {
    throw new Error('Tunnel URL must be a public hostname, not localhost')
  }
  return `https://${u.host.toLowerCase()}`
}

/**
 * Owns the phone companion server, pairing, alert detection, and push delivery.
 * Disabled by default; enabled explicitly from the desktop "Phone" page and persisted in kv.
 */
export class CompanionManager {
  enabled: boolean
  private server: CompanionServer | null = null
  private push: PushService
  private alerts: AlertEngine
  private customUrl: string | null = null
  private tailscale: CompanionTailscaleStatus = emptyTailscale()
  private lastTailscaleCheck = 0
  private lastError?: string
  private pairCode: { code: string; expiresAt: number } | null = null
  private pairFailures = 0
  private pairLockedUntil = 0
  private notifyTimer: NodeJS.Timeout | null = null
  private tickTimer: NodeJS.Timeout | null = null
  private pushChain: Promise<void> = Promise.resolve()
  private recentPushKeys = new Map<string, number>()
  private disposed = false
  private tunnel: TunnelSupervisor

  constructor(private opts: CompanionManagerOpts) {
    this.enabled = Boolean(opts.db.kvGet<boolean>('companion_enabled'))
    try {
      this.customUrl = normalizeCustomPublicUrl(opts.db.kvGet<string>('companion_public_url'))
    } catch {
      this.customUrl = null
    }
    this.push = new PushService(opts.db, opts.secretCodec)
    this.alerts = new AlertEngine({
      db: opts.db,
      getState: opts.getState,
      onNewAlerts: (alerts) => this.handleNewAlerts(alerts)
    })
    this.tunnel = new TunnelSupervisor({
      getTarget: () => ({ enabled: this.enabled && Boolean(this.server), url: this.customUrl, port: this.currentPort() }),
      notify: (title, body) => this.opts.onTunnelNotify?.(title, body),
      audit: (action, detail) => this.opts.db.addAudit('companion', action, detail ?? {}),
      log: (line) => console.log('[tunnel]', line)
    })
  }

  async init(): Promise<void> {
    await this.refreshTailscale(true)
    if (this.enabled) {
      try {
        await this.startServer()
      } catch (e) {
        this.lastError = `Phone access failed to start: ${errMsg(e)}`
        this.opts.onError?.(this.lastError)
      }
    }
    this.tunnel.sync()
  }

  private async refreshTailscale(force = false): Promise<CompanionTailscaleStatus> {
    const now = Date.now()
    if (!force && now - this.lastTailscaleCheck < 5000) return this.tailscale
    try {
      const detector = this.opts.tailscaleDetector || (() => detectTailscale())
      this.tailscale = await detector()
    } catch (e) {
      this.tailscale = { installed: false, running: false, error: errMsg(e), checkedAt: new Date().toISOString() }
    }
    this.lastTailscaleCheck = Date.now()
    return this.tailscale
  }

  private customHostname(): string | null {
    if (!this.customUrl) return null
    try {
      return new URL(this.customUrl).hostname.toLowerCase()
    } catch {
      return null
    }
  }

  private allowedHostnames(): string[] {
    const out: string[] = []
    const customHost = this.customHostname()
    if (customHost) out.push(customHost)
    if (this.tailscale.running && this.tailscale.dnsName) out.push(this.tailscale.dnsName.toLowerCase())
    return out
  }

  private tailscalePublicUrl(): string | undefined {
    if (!this.tailscale.running) return undefined
    return this.tailscale.url || (this.tailscale.dnsName ? `https://${this.tailscale.dnsName}` : undefined)
  }

  /** Active public endpoint: a saved custom tunnel takes precedence over Tailscale. */
  private publicUrl(): string | undefined {
    return this.customUrl || this.tailscalePublicUrl()
  }

  private publicUrlSource(): 'tailscale' | 'custom' | undefined {
    if (this.customUrl) return 'custom'
    if (this.tailscalePublicUrl()) return 'tailscale'
    return undefined
  }

  private currentPort(): number {
    return this.server?.port || this.opts.port
  }

  private async startServer(): Promise<void> {
    if (this.server) return
    await this.refreshTailscale(true)
    const server = new CompanionServer({
      db: this.opts.db,
      getState: this.opts.getState,
      decideApproval: this.opts.decideApproval,
      onPair: (code, deviceName) => this.tryPair(code, deviceName),
      onPushSubscribe: (deviceId, input) => this.subscribePush(deviceId, input),
      onPushUnsubscribe: (deviceId, endpoint) => this.unsubscribePush(deviceId, endpoint),
      onLogout: (deviceId) => this.removeDevice(deviceId, 'unpair'),
      learningsDir: this.opts.learningsDir,
      strategiesDir: this.opts.strategiesDir,
      sendChat: this.opts.sendChat,
      applyChatPatch: this.opts.applyChatPatch,
      allowedHostnames: () => this.allowedHostnames(),
      getPushPublicKey: () => {
        try {
          return this.push.getPublicKey()
        } catch {
          return undefined
        }
      },
      mobileDir: this.opts.mobileDir,
      port: this.opts.port,
      onError: (message) => {
        this.lastError = message
        this.opts.onError?.(message)
      }
    })
    try {
      await server.start()
    } catch (e) {
      await server.stop().catch(() => {})
      throw e
    }
    this.server = server
    this.lastError = undefined
    this.alerts.reset()
    this.notifyTimer = null
    this.tickTimer = setInterval(() => {
      if (!this.server) return
      void this.alerts.tick().catch(() => {})
    }, 7000)
    this.tickTimer.unref?.()
    // Initialize cursors immediately: pre-existing decisions are not replayed as new alerts.
    try {
      await this.alerts.tick()
    } catch {
      /* ignore */
    }
    this.tunnel.sync()
  }

  private async stopServer(): Promise<void> {
    if (this.notifyTimer) clearTimeout(this.notifyTimer)
    if (this.tickTimer) clearInterval(this.tickTimer)
    this.notifyTimer = null
    this.tickTimer = null
    this.pairCode = null
    const server = this.server
    this.server = null
    if (server) await server.stop().catch(() => {})
    this.tunnel.sync()
  }

  async setEnabled(enabled: boolean): Promise<CompanionStatus> {
    this.enabled = Boolean(enabled)
    this.opts.db.kvSet('companion_enabled', this.enabled)
    this.opts.db.addAudit('user', 'companion.enabled', { enabled: this.enabled })
    if (this.enabled) {
      try {
        this.lastError = undefined
        await this.startServer()
      } catch (e) {
        this.lastError = `Phone access failed to start: ${errMsg(e)}`
        this.opts.onError?.(this.lastError)
      }
    } else {
      await this.stopServer()
      this.lastError = undefined
    }
    return this.status()
  }

  async refreshTailscaleNow(): Promise<CompanionStatus> {
    await this.refreshTailscale(true)
    return this.status()
  }

  async status(): Promise<CompanionStatus> {
    const ts = await this.refreshTailscale(false)
    const devices: CompanionDeviceView[] = this.opts.db.listCompanionDevices(new Date().toISOString()).map((d) => ({
      id: d.id,
      name: d.name,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
      expiresAt: d.expiresAt,
      pushSubscriptions: d.pushSubscriptions,
      lastReadAlertId: d.lastReadAlertId
    }))
    const running = Boolean(this.server)
    const port = this.currentPort()
    const localUrl = `http://127.0.0.1:${port}`
    const publicUrl = running ? this.publicUrl() : undefined
    const publicUrlSource = running ? this.publicUrlSource() : undefined
    let vapidPublicKey: string | undefined
    if (running) {
      try {
        vapidPublicKey = this.push.getPublicKey()
      } catch {
        vapidPublicKey = undefined
      }
    }
    return {
      enabled: this.enabled,
      running,
      dev: this.opts.isDev,
      host: '127.0.0.1',
      port,
      localUrl,
      publicUrl,
      publicUrlSource,
      customPublicUrl: this.customUrl || undefined,
      phoneUrl: publicUrl || (running ? localUrl : undefined),
      tailscale: ts,
      serveCommand: `tailscale serve --bg http://127.0.0.1:${port}`,
      devices,
      pushSubscriptions: this.opts.db.countCompanionPushSubscriptions(),
      vapidPublicKey,
      lastError: this.lastError,
      tunnel: this.tunnel.status()
    }
  }

  /** Called by the app on system resume/unlock to recover the tunnel quickly after idle sleep. */
  handleSystemResume(): void {
    this.tunnel.handleResume()
  }

  /** Manual "Restart tunnel" action from the Phone page. */
  restartTunnel(): CompanionStatus['tunnel'] {
    return this.tunnel.restart()
  }

  /** One-time pairing code (5 min) for the desktop UI / QR. */
  createPairing(): CompanionPairing {
    if (!this.server) throw new Error('Enable phone access first')
    let code = ''
    for (let i = 0; i < 8; i++) code += PAIR_ALPHABET[randomInt(PAIR_ALPHABET.length)]
    const expiresAt = Date.now() + PAIR_TTL_MS
    this.pairCode = { code, expiresAt }
    const base = this.publicUrl() || this.localUrl()
    return { code, url: `${base}/#pair=${code}`, expiresAt: new Date(expiresAt).toISOString() }
  }

  /**
   * Save (or clear with null/'') a custom HTTPS tunnel origin such as ngrok or Cloudflare Tunnel.
   * Takes precedence over Tailscale for pairing links, Host/Origin allowlists and Secure cookies.
   */
  async setCustomPublicUrl(url: string | null): Promise<CompanionStatus> {
    const normalized = normalizeCustomPublicUrl(url)
    this.customUrl = normalized
    this.pairCode = null
    if (normalized) this.opts.db.kvSet('companion_public_url', normalized)
    else this.opts.db.kvSet('companion_public_url', null)
    this.opts.db.addAudit('user', 'companion.public_url', { url: normalized })
    this.tunnel.sync()
    return this.status()
  }

  private localUrl(): string {
    return `http://127.0.0.1:${this.currentPort()}`
  }

  private recordPairFailure(now: number): PairFailure {
    if (now >= this.pairLockedUntil) this.pairFailures++
    if (this.pairFailures >= 10) {
      this.pairFailures = 0
      this.pairLockedUntil = now + 5 * 60 * 1000
      return { ok: false, status: 429, message: 'Too many pairing attempts — wait a few minutes and request a new code.' }
    }
    return { ok: false, status: 400, message: 'Pairing code is invalid or expired. Request a new code on the desktop.' }
  }

  private tryPair(codeInput: string, deviceNameInput: string): PairSuccess | PairFailure {
    const now = Date.now()
    if (now < this.pairLockedUntil) {
      return { ok: false, status: 429, message: 'Too many pairing attempts — wait a few minutes and request a new code.' }
    }
    const active = this.pairCode
    const code = String(codeInput || '').trim().toUpperCase()
    if (!active || active.expiresAt <= now) {
      this.pairCode = null
      return this.recordPairFailure(now)
    }
    if (!code || code.length > 24 || !safeEqual(code, active.code)) return this.recordPairFailure(now)
    this.pairCode = null
    this.pairFailures = 0
    this.pairLockedUntil = 0

    const id = randomUUID()
    const token = randomBytes(32).toString('base64url')
    const csrfToken = randomBytes(24).toString('base64url')
    const cleanName =
      String(deviceNameInput || '')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 40) || 'Phone'
    this.opts.db.createCompanionDevice({
      id,
      name: cleanName,
      sessionHash: sha256Hex(token),
      csrfToken,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString()
    })
    // A newly paired phone starts with existing alert history marked read; only new events count as unread.
    try {
      const state = this.opts.getState()
      const scope = state.settings.mode === 'paper' ? 'paper' : 'production'
      this.opts.db.setCompanionDeviceReadAlert(id, this.opts.db.maxCompanionAlertId(scope))
    } catch {
      /* ignore */
    }
    this.opts.db.addAudit('phone', 'companion.pair', { deviceId: id, name: cleanName })
    return { ok: true, token, device: { id, name: cleanName }, csrfToken }
  }

  private subscribePush(deviceId: string, input: CompanionPushSubscriptionInput): CompanionPushSubscribeResult {
    const device = this.opts.db.getCompanionDevice(deviceId)
    if (!device) return { ok: false, subscriptions: 0, message: 'Unknown device' }
    this.opts.db.upsertCompanionPushSubscription({
      deviceId,
      endpoint: input.endpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      createdAt: new Date().toISOString()
    })
    this.opts.db.addAudit('phone', 'companion.push.subscribe', { deviceId })
    return { ok: true, subscriptions: this.opts.db.listCompanionPushSubscriptions(deviceId).length }
  }

  private unsubscribePush(deviceId: string, endpoint: string): void {
    const sub = this.opts.db.listCompanionPushSubscriptions(deviceId).find((s) => s.endpoint === endpoint)
    if (sub) this.opts.db.deleteCompanionPushSubscriptionForDevice(sub.id, deviceId)
  }

  private removeDevice(deviceId: string, action: 'revoke' | 'unpair'): void {
    this.server?.dropDevice(deviceId)
    this.opts.db.revokeCompanionDevice(deviceId)
    this.opts.db.addAudit('phone', action === 'revoke' ? 'companion.device.revoke' : 'companion.device.unpair', { deviceId })
  }

  async revokeDevice(deviceId: string): Promise<CompanionStatus> {
    this.removeDevice(deviceId, 'revoke')
    return this.status()
  }

  /** Called (throttled) whenever the bot state changes. */
  notifyChange(): void {
    if (!this.server || this.disposed || this.notifyTimer) return
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null
      if (!this.server) return
      this.server.broadcast()
      void this.alerts.tick().catch(() => {})
    }, 200)
    this.notifyTimer.unref?.()
  }

  private handleNewAlerts(alerts: CompanionAlertRow[]): void {
    this.server?.broadcast()
    for (const a of alerts) {
      if (a.push) this.enqueuePush(a)
    }
  }

  private enqueuePush(alert: CompanionAlertRow): void {
    if (this.disposed) return
    const now = Date.now()
    // Prune remembered push keys.
    for (const [k, ts] of this.recentPushKeys) if (now - ts > 30 * 60_000) this.recentPushKeys.delete(k)

    let payload: PushPayload
    let ttlSeconds = 600
    let urgency: 'normal' | 'high' = alert.severity === 'critical' || alert.severity === 'approval' ? 'high' : 'normal'

    if (alert.kind === 'approval.requested' && alert.approvalId) {
      const approval = this.opts.db.getApproval(alert.approvalId)
      if (!approval || approval.status !== 'pending') return
      const remaining = Math.floor((new Date(approval.expiresAt).getTime() - now) / 1000)
      if (remaining <= 0) return
      ttlSeconds = Math.max(30, Math.min(900, remaining))
      urgency = 'high'
      payload = {
        title: 'Approval needed',
        body: 'Open Autopilot to review and decide.',
        tag: `autopilot-approval-${approval.id}`,
        url: '/?tab=approvals'
      }
    } else {
      // Avoid spamming repeated identical bot errors.
      if (alert.kind === 'cycle.error' || alert.kind === 'intent.failed') {
        const key = `${alert.title}|${alert.body}`
        const last = this.recentPushKeys.get(key) || 0
        if (now - last < 10 * 60_000) return
        this.recentPushKeys.set(key, now)
      }
      payload = {
        title: alert.title,
        body: 'Open Autopilot for details.',
        tag: `autopilot-alert-${alert.id}`,
        url: '/?tab=alerts'
      }
    }

    this.pushChain = this.pushChain
      .then(async () => {
        if (this.disposed || !this.opts.db.countCompanionPushSubscriptions()) return
        await this.push.sendToAll(payload, { ttlSeconds, urgency })
      })
      .catch((e) => {
        this.opts.onError?.(`Push notification failed: ${errMsg(e)}`)
      })
  }

  async testPush(): Promise<CompanionPushTestResult> {
    if (!this.server) return { ok: false, sent: 0, message: 'Enable phone access first.' }
    if (!this.opts.db.countCompanionPushSubscriptions()) {
      return { ok: false, sent: 0, message: 'No subscribed phone yet. Open the PWA on your phone and enable notifications.' }
    }
    const res = await this.push.sendTest()
    if (res.sent > 0) return { ok: true, sent: res.sent, message: `Test notification sent to ${res.sent} subscription${res.sent === 1 ? '' : 's'}.` }
    if (res.removed > 0) return { ok: false, sent: 0, message: 'The subscription had expired — re-enable notifications on the phone.' }
    return { ok: false, sent: 0, message: 'The push service rejected the test. Check Android notification permissions and try re-enabling notifications.' }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.tunnel.dispose()
    await this.stopServer()
    await this.pushChain.catch(() => {})
  }
}
