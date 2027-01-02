import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { CompanionAlertRow, CompanionDeviceRow, Db } from '../db'
import type { ChatMessage, DashboardState, DecisionScope } from '../../shared/types'
import { computeMonthlyProgress } from '../../shared/goal'
import { listLearnings } from '../learnings'
import { BUILTIN_ID, readBench, readCode, readRegistry } from '../services/strategy-store'
import type {
  CompanionAlertSeverity,
  CompanionAlertView,
  CompanionAlertsPayload,
  CompanionApprovalDecisionResult,
  CompanionApprovalsPayload,
  CompanionChatPayload,
  CompanionDaySummary,
  CompanionLearningsPayload,
  CompanionOverview,
  CompanionPushSubscribeResult,
  CompanionPushSubscriptionInput,
  CompanionSessionInfo,
  CompanionStrategyDetailPayload,
  CompanionStrategyListPayload
} from '../../shared/companion'

const COOKIE_NAME = 'autopilot_sid'
const COOKIE_MAX_AGE_SEC = 30 * 24 * 3600
const MAX_BODY_BYTES = 64 * 1024
const SESSION_TTL_MS = COOKIE_MAX_AGE_SEC * 1000

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
}

export interface PairSuccess {
  ok: true
  token: string
  device: { id: string; name: string }
  csrfToken: string
}
export interface PairFailure {
  ok: false
  status: number
  message: string
}

export interface CompanionServerOpts {
  db: Db
  getState: () => DashboardState
  decideApproval: (id: string, decision: 'approve' | 'deny', note?: string) => Promise<{ ok: boolean; message: string }>
  onPair: (code: string, deviceName: string) => PairSuccess | PairFailure
  onPushSubscribe: (deviceId: string, input: CompanionPushSubscriptionInput) => CompanionPushSubscribeResult
  onPushUnsubscribe: (deviceId: string, endpoint: string) => void
  onLogout: (deviceId: string) => void
  learningsDir: string
  strategiesDir: string
  sendChat: (text: string) => Promise<ChatMessage>
  applyChatPatch: (messageId: number) => boolean
  allowedHostnames: () => string[]
  getPushPublicKey: () => string | undefined
  mobileDir: string
  port: number
  onError?: (message: string) => void
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function safeEqual(a: string, b: string): boolean {
  const ba = createHash('sha256').update(a).digest()
  const bb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ba, bb)
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const k = part.slice(0, i).trim()
    const v = part.slice(i + 1).trim()
    if (!k) continue
    try {
      out[k] = decodeURIComponent(v)
    } catch {
      out[k] = v
    }
  }
  return out
}

/** Hostname without port, lower-cased. Handles bracketed IPv6. */
function hostnameOf(hostHeader: string | undefined): string {
  let h = String(hostHeader || '').trim().toLowerCase()
  if (!h) return ''
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    return end > 0 ? h.slice(1, end) : h
  }
  h = h.replace(/\.$/, '')
  return h.split(':')[0]
}

function isLoopbackHostname(h: string): boolean {
  return h === 'localhost' || h === '127.0.0.1' || h === '::1'
}

function scopeOf(state: DashboardState): DecisionScope {
  return state.settings.mode === 'paper' ? 'paper' : 'production'
}

function clipText(s: unknown, max: number): string {
  return String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max)
}

function jsonHeaders(extra: Record<string, string | number> = {}): Record<string, string | number> {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    ...extra
  }
}

export class CompanionServer {
  private server: Server | null = null
  private sseClients = new Set<{ res: ServerResponse; deviceId: string }>()
  private heartbeat: NodeJS.Timeout | null = null
  private lastTouch = new Map<string, number>()
  private chatBusy = false
  private boundPort = 0

  constructor(private opts: CompanionServerOpts) {}

  get port(): number {
    return this.boundPort || this.opts.port
  }

  async start(): Promise<void> {
    if (this.server) return
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((e: any) => {
        const status = e instanceof HttpError ? e.status : 500
        if (status >= 500) this.opts.onError?.(clipText(e?.message || String(e), 300))
        if (!res.headersSent) {
          this.sendJson(res, status, { error: status >= 500 ? 'Internal error' : String(e?.message || 'Request failed') })
        } else {
          try {
            res.end()
          } catch {
            /* ignore */
          }
        }
      })
    })
    await new Promise<void>((resolvePromise, reject) => {
      server.once('error', reject)
      server.listen(this.opts.port, '127.0.0.1', () => {
        server.off('error', reject)
        resolvePromise()
      })
    })
    this.server = server
    const addr = server.address() as AddressInfo | null
    this.boundPort = addr?.port || this.opts.port
    this.heartbeat = setInterval(() => {
      for (const c of this.sseClients) {
        try {
          c.res.write(': ping\n\n')
        } catch {
          this.sseClients.delete(c)
        }
      }
    }, 20_000)
    this.heartbeat.unref?.()
  }

  async stop(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    for (const c of this.sseClients) {
      try {
        c.res.end()
      } catch {
        /* ignore */
      }
    }
    this.sseClients.clear()
    const server = this.server
    this.server = null
    this.boundPort = 0
    if (server) {
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise())
        // Close keep-alive sockets so shutdown never hangs.
        server.closeAllConnections?.()
      })
    }
  }

  broadcast(): void {
    if (!this.sseClients.size) return
    const data = `data: ${JSON.stringify({ type: 'change', ts: new Date().toISOString() })}\n\n`
    for (const c of [...this.sseClients]) {
      try {
        c.res.write(data)
      } catch {
        this.sseClients.delete(c)
      }
    }
  }

  dropDevice(deviceId: string): void {
    for (const c of [...this.sseClients]) {
      if (c.deviceId !== deviceId) continue
      this.sseClients.delete(c)
      try {
        c.res.end()
      } catch {
        /* ignore */
      }
    }
  }

  // ---------- helpers ----------

  private isAllowedHostname(hostname: string): boolean {
    const h = hostname.toLowerCase().replace(/\.$/, '')
    if (!h) return false
    if (isLoopbackHostname(h)) return true
    return (this.opts.allowedHostnames() || []).some((x) => x.toLowerCase().replace(/\.$/, '') === h)
  }

  private isSecureRequest(req: IncomingMessage): boolean {
    const xf = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
    if (xf === 'https') return true
    const h = hostnameOf(req.headers.host)
    // Any allowed non-loopback hostname (Tailscale or custom tunnel) is served over HTTPS.
    return !isLoopbackHostname(h) && this.isAllowedHostname(h)
  }

  private sessionCookie(req: IncomingMessage, token: string, clear = false): string {
    const parts = [
      `${COOKIE_NAME}=${clear ? '' : encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${clear ? 0 : COOKIE_MAX_AGE_SEC}`
    ]
    if (this.isSecureRequest(req)) parts.push('Secure')
    return parts.join('; ')
  }

  private authenticate(req: IncomingMessage): CompanionDeviceRow | null {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME]
    if (!token || token.length < 20) return null
    const device = this.opts.db.getCompanionDeviceBySessionHash(sha256Hex(token))
    if (!device) return null
    if (new Date(device.expiresAt).getTime() <= Date.now()) {
      this.opts.db.revokeCompanionDevice(device.id)
      return null
    }
    const now = Date.now()
    const last = this.lastTouch.get(device.id) || 0
    if (now - last > 30_000) {
      this.lastTouch.set(device.id, now)
      try {
        this.opts.db.touchCompanionDevice(device.id, new Date(now).toISOString())
      } catch {
        /* ignore */
      }
    }
    return device
  }

  private checkOrigin(req: IncomingMessage): void {
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase()
    if (site === 'cross-site') throw new HttpError(403, 'Cross-site request refused')
    const origin = req.headers.origin
    if (!origin) return
    let url: URL
    try {
      url = new URL(String(origin))
    } catch {
      throw new HttpError(403, 'Invalid origin')
    }
    if (url.protocol !== 'https:' && !isLoopbackHostname(url.hostname.toLowerCase())) {
      throw new HttpError(403, 'Origin must be HTTPS')
    }
    if (!this.isAllowedHostname(url.hostname)) throw new HttpError(403, 'Origin not allowed')
  }

  private requireCsrf(req: IncomingMessage, device: CompanionDeviceRow): void {
    const provided = String(req.headers['x-companion-csrf'] || '')
    if (!provided || !safeEqual(provided, device.csrfToken)) throw new HttpError(403, 'Invalid CSRF token')
  }

  private async readJson(req: IncomingMessage): Promise<Record<string, any>> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > MAX_BODY_BYTES) throw new HttpError(413, 'Request body too large')
      chunks.push(buf)
    }
    if (!total) return {}
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      return parsed
    } catch {
      throw new HttpError(400, 'Invalid JSON body')
    }
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string | number> = {}): void {
    const buf = Buffer.from(JSON.stringify(body))
    res.writeHead(status, jsonHeaders({ 'Content-Length': buf.length, ...extra }))
    res.end(buf)
  }

  private sendError(res: ServerResponse, status: number, message: string): void {
    this.sendJson(res, status, { error: message })
  }

  private getPushPublicKey(): string | undefined {
    try {
      return this.opts.getPushPublicKey()
    } catch {
      return undefined
    }
  }

  // ---------- request handling ----------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = hostnameOf(req.headers.host)
    if (!this.isAllowedHostname(host)) {
      this.sendError(res, 421, 'Host not allowed')
      return
    }
    const url = new URL(req.url || '/', 'http://localhost')
    const pathname = url.pathname
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      await this.handleApi(req, res, url)
    } else {
      await this.serveStatic(req, res, pathname)
    }
  }

  private async handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = String(req.method || 'GET').toUpperCase()
    const p = url.pathname

    if (p === '/api/health' && method === 'GET') {
      this.sendJson(res, 200, { ok: true })
      return
    }

    if (p === '/api/pair') {
      if (method !== 'POST') return this.sendError(res, 405, 'Method not allowed')
      this.checkOrigin(req)
      const body = await this.readJson(req)
      const code = clipText(body.code, 32).toUpperCase()
      const deviceName = clipText(body.deviceName, 40)
      const paired = this.opts.onPair(code, deviceName)
      if (!paired.ok) return this.sendError(res, paired.status, paired.message)
      res.setHeader('Set-Cookie', this.sessionCookie(req, paired.token))
      const payload: CompanionSessionInfo = {
        authenticated: true,
        device: paired.device,
        csrfToken: paired.csrfToken,
        pushPublicKey: this.getPushPublicKey()
      }
      this.sendJson(res, 200, payload)
      return
    }

    const device = this.authenticate(req)

    if (p === '/api/session') {
      if (method !== 'GET') return this.sendError(res, 405, 'Method not allowed')
      if (!device) {
        this.sendJson(res, 200, { authenticated: false })
        return
      }
      const info: CompanionSessionInfo = {
        authenticated: true,
        device: { id: device.id, name: device.name },
        csrfToken: device.csrfToken,
        pushPublicKey: this.getPushPublicKey()
      }
      this.sendJson(res, 200, info)
      return
    }

    if (!device) return this.sendError(res, 401, 'Not paired')

    const mutating = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
    if (mutating) {
      this.checkOrigin(req)
      this.requireCsrf(req, device)
    }

    if (p === '/api/logout') {
      if (method !== 'POST') return this.sendError(res, 405, 'Method not allowed')
      this.opts.onLogout(device.id)
      res.setHeader('Set-Cookie', this.sessionCookie(req, '', true))
      this.sendJson(res, 200, { ok: true })
      return
    }

    if (p === '/api/overview') {
      if (method !== 'GET') return this.sendError(res, 405, 'Method not allowed')
      this.sendJson(res, 200, this.buildOverview(device))
      return
    }

    if (p === '/api/approvals') {
      if (method !== 'GET') return this.sendError(res, 405, 'Method not allowed')
      this.sendJson(res, 200, this.buildApprovals())
      return
    }

    const decisionMatch = /^\/api\/approvals\/([^/]+)\/decision$/.exec(p)
    if (decisionMatch) {
      if (method !== 'POST') return this.sendError(res, 405, 'Method not allowed')
      let approvalId: string
      try {
        approvalId = decodeURIComponent(decisionMatch[1])
      } catch {
        return this.sendError(res, 400, 'Invalid approval id')
      }
      const body = await this.readJson(req)
      const decision = body.decision === 'approve' ? 'approve' : body.decision === 'deny' ? 'deny' : null
      if (!decision) return this.sendError(res, 400, 'decision must be approve or deny')
      const note = body.note === undefined || body.note === null ? undefined : clipText(body.note, 500) || undefined
      const result = await this.opts.decideApproval(approvalId, decision, note)
      this.broadcast()
      const payload: CompanionApprovalDecisionResult = { result }
      this.sendJson(res, 200, payload)
      return
    }

    if (p === '/api/alerts') {
      if (method !== 'GET') return this.sendError(res, 405, 'Method not allowed')
      this.sendJson(res, 200, this.buildAlerts(device))
      return
    }

    if (p === '/api/alerts/read') {
      if (method !== 'POST') return this.sendError(res, 405, 'Method not allowed')
      const body = await this.readJson(req)
      const state = this.opts.getState()
      const scope = scopeOf(state)
      const maxId = this.opts.db.maxCompanionAlertId(scope)
      const requested = Math.floor(Number(body.lastId) || 0)
      const clamped = Math.max(0, Math.min(maxId, requested))
      this.opts.db.setCompanionDeviceReadAlert(device.id, clamped)
      this.sendJson(res, 200, { ok: true, lastReadAlertId: Math.max(device.lastReadAlertId, clamped), unread: 0 })
      return
    }

    if (p === '/api/learnings') {
      if (method !== 'GET') return this.sendError(res, 405, 'Method not allowed')
      const list = listLearnings(this.opts.learningsDir)
      const payload: CompanionLearningsPayload = { lessons: list.lessons }
      this.sendJson(res, 200, payload)
      return
    }

    if (p === '/api/strategies') {
      if (method !== 'GET') return this.sendError(res, 405, 'Method not allowed')
      this.sendJson(res, 200, this.buildStrategies())
      return
    }

    const strategyMatch = /^\/api\/strategies\/([^/]+)$/.exec(p)
    if (strategyMatch) {
      if (method !== 'GET') return this.sendError(res, 405, 'Method not allowed')
      let id: string
      try {
        id = decodeURIComponent(strategyMatch[1])
      } catch {
        return this.sendError(res, 400, 'Invalid strategy id')
      }
      const reg = readRegistry(this.opts.strategiesDir)
      const entry = reg.entries.find((e) => e.id === id)
      if (!entry) return this.sendError(res, 404, 'Strategy not found')
      const payload: CompanionStrategyDetailPayload = {
        activeId: reg.activeId || BUILTIN_ID,
        entry,
        bench: readBench(this.opts.strategiesDir, entry),
        code: entry.id === BUILTIN_ID ? null : readCode(this.opts.strategiesDir, entry)
      }
      this.sendJson(res, 200, payload)
      return
    }

    if (p === '/api/chat') {
      if (method !== 'GET') return this.sendError(res, 405, 'Method not allowed')
      this.sendJson(res, 200, this.buildChat())
      return
    }

    if (p === '/api/chat/send') {
      if (method !== 'POST') return this.sendError(res, 405, 'Method not allowed')
      if (this.chatBusy) return this.sendError(res, 409, 'A chat request is already in progress')
      const body = await this.readJson(req)
      const text = clipText(body.text, 2000)
      if (!text) return this.sendError(res, 400, 'Message text is required')
      this.chatBusy = true
      try {
        await this.opts.sendChat(text)
      } finally {
        this.chatBusy = false
      }
      this.broadcast()
      this.sendJson(res, 200, this.buildChat())
      return
    }

    if (p === '/api/chat/apply') {
      if (method !== 'POST') return this.sendError(res, 405, 'Method not allowed')
      const body = await this.readJson(req)
      const id = Number(body.id)
      if (!Number.isInteger(id) || id <= 0) return this.sendError(res, 400, 'Invalid message id')
      const ok = this.opts.applyChatPatch(id)
      if (!ok) return this.sendError(res, 400, 'Message has no applicable proposed change')
      this.broadcast()
      this.sendJson(res, 200, this.buildChat())
      return
    }

    if (p === '/api/push/subscribe') {
      if (method !== 'POST') return this.sendError(res, 405, 'Method not allowed')
      const body = await this.readJson(req)
      const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
      const p256dh = typeof body.keys?.p256dh === 'string' ? body.keys.p256dh.trim() : ''
      const auth = typeof body.keys?.auth === 'string' ? body.keys.auth.trim() : ''
      let endpointOk = false
      try {
        const u = new URL(endpoint)
        endpointOk = u.protocol === 'https:' && endpoint.length <= 2048
      } catch {
        endpointOk = false
      }
      if (!endpointOk || !p256dh || !auth || p256dh.length > 512 || auth.length > 512) {
        return this.sendError(res, 400, 'Invalid push subscription')
      }
      const out = this.opts.onPushSubscribe(device.id, { endpoint, keys: { p256dh, auth } })
      if (!out.ok) return this.sendError(res, 400, out.message || 'Could not save subscription')
      this.sendJson(res, 200, out)
      return
    }

    if (p === '/api/push/unsubscribe') {
      if (method !== 'POST') return this.sendError(res, 405, 'Method not allowed')
      const body = await this.readJson(req)
      const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
      if (endpoint) this.opts.onPushUnsubscribe(device.id, endpoint)
      this.sendJson(res, 200, { ok: true })
      return
    }

    if (p === '/api/events') {
      if (method !== 'GET') return this.sendError(res, 405, 'Method not allowed')
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff'
      })
      res.write('retry: 3000\n\n')
      const client = { res, deviceId: device.id }
      this.sseClients.add(client)
      const cleanup = () => {
        this.sseClients.delete(client)
      }
      req.on('close', cleanup)
      res.on('close', cleanup)
      res.on('error', cleanup)
      return
    }

    this.sendError(res, 404, 'Not found')
  }

  private buildOverview(device: CompanionDeviceRow): CompanionOverview {
    const state = this.opts.getState()
    const scope = scopeOf(state)
    const invested = state.positions.reduce((sum, p) => sum + (Number(p.marketValue) || 0), 0)
    const equity = state.day?.equity ?? state.usdc.available + state.usdc.hold + invested
    const positions = state.positions.map((p) => ({
      ...p,
      sharePct: equity > 0 ? (p.marketValue / equity) * 100 : 0
    }))
    let day: CompanionDaySummary | null = null
    if (state.day) {
      const d = state.day
      day = {
        date: d.date,
        startEquity: d.startEquity,
        equity: d.equity,
        pnlNet: d.pnlNet,
        pnlPct: d.pnlPct,
        goalType: d.goalType,
        goalValue: d.goalValue,
        goalUsdc: d.goalUsdc,
        goalStatus: d.goalStatus,
        overdrive: d.overdrive,
        equityFloor: d.equityFloor,
        breakerTriggered: d.breakerTriggered
      }
    }
    const today = new Date().toISOString().slice(0, 10)
    const monthly = computeMonthlyProgress(state.dayHistory, state.settings, today)
    const latestAlertId = this.opts.db.maxCompanionAlertId(scope)
    const unreadAlerts = this.opts.db.countCompanionAlertsAfter(scope, device.lastReadAlertId)
    return {
      generatedAt: new Date().toISOString(),
      scope,
      mode: state.settings.mode,
      dryRun: state.settings.mode === 'dryrun' || (state.settings.mode !== 'paper' && !state.bot.liveAllowed),
      liveAllowed: state.bot.liveAllowed,
      connected: state.connected,
      killSwitch: state.settings.killSwitch,
      cooldown: state.cooldown || { active: false },
      equity,
      usdc: { available: state.usdc.available, hold: state.usdc.hold },
      day,
      monthly,
      positions,
      maxPositions: state.settings.policy.caps.maxPositions,
      pendingApprovals: state.approvals.filter((a) => a.status === 'pending').length,
      unreadAlerts,
      lastAlertId: latestAlertId,
      bot: {
        running: state.bot.running,
        lastCycleAt: state.bot.lastCycleAt,
        nextCycleAt: state.bot.nextCycleAt,
        lastError: state.bot.lastError,
        cycleCount: state.bot.cycleCount
      },
      fees: { maker: state.fees.maker, taker: state.fees.taker },
      pushPublicKey: this.getPushPublicKey()
    }
  }

  private buildApprovals(): CompanionApprovalsPayload {
    const state = this.opts.getState()
    const scope = scopeOf(state)
    const pending = state.approvals.filter((a) => a.status === 'pending')
    const history = state.approvals.filter((a) => a.status !== 'pending').slice(0, 20)
    return {
      scope,
      mode: state.settings.mode,
      dryRun: state.settings.mode === 'dryrun' || (state.settings.mode !== 'paper' && !state.bot.liveAllowed),
      pending,
      history
    }
  }

  private buildStrategies(): CompanionStrategyListPayload {
    const reg = readRegistry(this.opts.strategiesDir)
    return {
      activeId: reg.activeId || BUILTIN_ID,
      updatedAt: reg.updatedAt,
      entries: reg.entries
    }
  }

  private buildChat(): CompanionChatPayload {
    const state = this.opts.getState()
    const payload: CompanionChatPayload = {
      messages: state.chat,
      llmEnabled: state.settings.llm.enabled
    }
    if (state.settings.llm.model) payload.model = state.settings.llm.model
    return payload
  }

  private buildAlerts(device: CompanionDeviceRow): CompanionAlertsPayload {
    const state = this.opts.getState()
    const scope = scopeOf(state)
    const rows = this.opts.db.listCompanionAlerts(scope, 60)
    const alerts: CompanionAlertView[] = rows.map((a: CompanionAlertRow) => ({
      id: a.id,
      ts: a.ts,
      scope: a.scope,
      kind: a.kind,
      severity: a.severity as CompanionAlertSeverity,
      title: a.title,
      body: a.body,
      approvalId: a.approvalId,
      read: a.id <= device.lastReadAlertId
    }))
    const latestId = rows.length ? rows[0].id : 0
    return {
      alerts,
      latestId,
      lastReadAlertId: device.lastReadAlertId,
      unread: this.opts.db.countCompanionAlertsAfter(scope, device.lastReadAlertId)
    }
  }

  // ---------- static PWA ----------

  private async serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const method = String(req.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') return this.sendError(res, 405, 'Method not allowed')
    let rel: string
    try {
      rel = decodeURIComponent(pathname)
    } catch {
      return this.sendError(res, 400, 'Bad path')
    }
    if (rel.includes('\0')) return this.sendError(res, 400, 'Bad path')
    const root = resolve(this.opts.mobileDir)
    const normalize = (p: string) => p.replace(/^\/+/, '')
    let target = normalize(rel)
    if (!target) target = 'index.html'
    if (target.split(/[\\/]/).some((seg) => seg === '..')) return this.sendError(res, 400, 'Bad path')
    let file = resolve(root, target)
    if (file !== root && !file.startsWith(root + sep)) return this.sendError(res, 400, 'Bad path')
    if (rel === '/' || rel === '') file = resolve(root, 'index.html')

    let data: Buffer
    try {
      data = await readFile(file)
    } catch {
      // SPA fallback for extension-less routes; API/asset misses stay 404.
      if (!extname(target)) {
        try {
          file = resolve(root, 'index.html')
          data = await readFile(file)
        } catch {
          return this.sendText(res, 503, 'Mobile app is not built yet. Run `npm run build` and restart.')
        }
      } else {
        return this.sendText(res, 404, 'Not found')
      }
    }
    const ext = extname(file).toLowerCase()
    const base = target.split('/')[0]
    const cacheControl = ext === '.html' || base === 'sw.js' || ext === '.webmanifest' ? 'no-cache' : 'public, max-age=31536000, immutable'
    const headers: Record<string, string | number> = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY'
    }
    if (ext === '.html') headers['Content-Security-Policy'] = CSP
    if (base === 'sw.js') headers['Service-Worker-Allowed'] = '/'
    res.writeHead(200, headers)
    res.end(method === 'HEAD' ? undefined : data)
  }

  private sendText(res: ServerResponse, status: number, text: string): void {
    const buf = Buffer.from(text)
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' })
    res.end(buf)
  }
}
