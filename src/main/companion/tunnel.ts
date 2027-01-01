import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { CompanionTunnelStatus, CompanionTunnelState } from '../../shared/companion'

/** True for hostnames served by the ngrok agent (reserved/dev domains). */
export function isNgrokHostname(hostname: string): boolean {
  const h = String(hostname || '').toLowerCase()
  return (
    h.endsWith('.ngrok-free.app') ||
    h.endsWith('.ngrok-free.dev') ||
    h.endsWith('.ngrok.app') ||
    h.endsWith('.ngrok.dev') ||
    h.endsWith('.ngrok.io')
  )
}

export function isNgrokTunnelUrl(url: string | null | undefined): boolean {
  if (!url) return false
  try {
    return isNgrokHostname(new URL(url).hostname)
  } catch {
    return false
  }
}

export function findNgrokBinary(env: Record<string, string | undefined> = process.env): string | null {
  const candidates = [env.NGROK_BIN, '/opt/homebrew/bin/ngrok', '/usr/local/bin/ngrok', '/usr/bin/ngrok'].filter(Boolean) as string[]
  for (const c of candidates) {
    try {
      if (existsSync(c)) return c
    } catch {
      /* ignore */
    }
  }
  for (const dir of String(env.PATH || '').split(':').filter(Boolean)) {
    const p = join(dir, 'ngrok')
    try {
      if (existsSync(p)) return p
    } catch {
      /* ignore */
    }
  }
  return null
}

export interface ProbeResult {
  ok: boolean
  status?: number
  error?: string
  authGated?: boolean
}

export function findNgrokPolicyFile(env: Record<string, string | undefined> = process.env): string | null {
  const candidates = [
    env.NGROK_POLICY_FILE,
    join(env.HOME || '', '.config', 'ngrok', 'autopilot-policy.yml'),
    join(env.HOME || '', '.config', 'ngrok', 'traffic-policy.yml')
  ].filter(Boolean) as string[]
  for (const c of candidates) {
    try {
      if (existsSync(c)) return c
    } catch {
      /* ignore */
    }
  }
  return null
}

export async function probeTunnelUrl(url: string, timeoutMs = 8000): Promise<ProbeResult> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/health`, {
      headers: { accept: 'application/json', 'ngrok-skip-browser-warning': '1' },
      signal: ctrl.signal,
      redirect: 'manual'
    })
    // An ngrok edge traffic policy (OAuth / deny) answers with a redirect or 401/403 before
    // reaching the companion server. Reaching the edge at all proves the agent tunnel is online.
    if (res.status >= 300 && res.status < 400) return { ok: true, status: res.status, authGated: true }
    if (res.status === 401 || res.status === 403) return { ok: true, status: res.status, authGated: true }
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` }
    let body: any = null
    try {
      body = await res.json()
    } catch {
      return { ok: false, status: res.status, error: 'unexpected health response' }
    }
    if (body && body.ok === true) return { ok: true, status: res.status }
    return { ok: false, status: res.status, error: 'unexpected health response' }
  } catch (e: any) {
    const aborted = e?.name === 'AbortError' || /abort/i.test(String(e?.message || ''))
    return { ok: false, error: aborted ? 'probe timed out' : String(e?.message || e || 'probe failed').slice(0, 200) }
  } finally {
    clearTimeout(timer)
  }
}

export type SpawnFn = (cmd: string, args: string[], opts: any) => ChildProcess
export type ProbeFn = (url: string, timeoutMs: number) => Promise<ProbeResult>

export interface TunnelSupervisorOpts {
  /** Current desired target: enabled only while phone access + companion server are up. */
  getTarget: () => { enabled: boolean; url: string | null; port: number }
  notify?: (title: string, body: string) => void
  audit?: (action: string, detail?: Record<string, unknown>) => void
  log?: (line: string) => void
  probeIntervalMs?: number
  probeTimeoutMs?: number
  failureThreshold?: number
  startupGraceMs?: number
  healthyResetMs?: number
  backoffMs?: number[]
  ngrokBin?: string
  /** Optional ngrok traffic policy file (OAuth gate etc.) applied to the app-managed agent. */
  policyFile?: string | null
  spawnFn?: SpawnFn
  probeFn?: ProbeFn
  findBin?: () => string | null
}

/**
 * App-supervised ngrok tunnel. The app spawns the ngrok agent for the saved custom ngrok
 * origin, probes the public /api/health endpoint, restarts it with backoff on crashes or
 * failed health checks, and recovers quickly after system sleep/wake. No caffeinate /
 * power-save blockers: the watchdog only supervises and recovers.
 */
export class TunnelSupervisor {
  private child: ChildProcess | null = null
  private managedKey = ''
  private url: string | null = null
  private port = 0
  private state: CompanionTunnelState = 'off'
  private binPath: string | null = null
  private startedAt?: string
  private spawnTime = 0
  private lastProbeAt?: string
  private lastProbeOk?: boolean
  private lastProbeStatus: number | null = null
  private lastProbeError?: string
  private consecutiveFailures = 0
  private restarts = 0
  private lastError?: string
  private lastExitAt?: string
  private lastExitCode: number | null = null
  private nextRestartAt?: string
  private logTail: string[] = []
  private logBuffer = ''
  private probeTimer: NodeJS.Timeout | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private probing = false
  private backoffIdx = 0
  private healthySince: number | null = null
  private outageNotified = false
  private disposed = false
  private lastNotifyAt = 0
  /** An ngrok agent outside the app (e.g. a leftover manual one) is already serving the URL. */
  private externalHealthy = false
  private epoch = 0

  private readonly probeIntervalMs: number
  private readonly probeTimeoutMs: number
  private readonly failureThreshold: number
  private readonly startupGraceMs: number
  private readonly healthyResetMs: number
  private readonly backoffMs: number[]

  constructor(private opts: TunnelSupervisorOpts) {
    this.probeIntervalMs = opts.probeIntervalMs ?? 15_000
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 8000
    this.failureThreshold = opts.failureThreshold ?? 3
    this.startupGraceMs = opts.startupGraceMs ?? 12_000
    this.healthyResetMs = opts.healthyResetMs ?? 60_000
    this.backoffMs = opts.backoffMs ?? [1000, 3000, 5000, 15000, 30000, 60_000]
  }

  private iso(now = Date.now()): string {
    return new Date(now).toISOString()
  }

  private audit(action: string, detail?: Record<string, unknown>): void {
    try {
      this.opts.audit?.(action, detail)
    } catch {
      /* ignore */
    }
  }

  private log(line: string): void {
    try {
      this.opts.log?.(line)
    } catch {
      /* ignore */
    }
  }

  /** Re-evaluate the desired target (phone enabled + custom ngrok URL) and start/stop accordingly. */
  sync(): void {
    if (this.disposed) return
    const target = this.opts.getTarget()
    const url = target.enabled && isNgrokTunnelUrl(target.url) ? (target.url as string) : null
    const key = url ? `${url}|${target.port}` : ''
    if (!key) {
      if (this.managedKey) {
        this.halt('target cleared')
        this.audit('companion.tunnel.stop', { reason: 'phone disabled, no ngrok URL, or external tunnel' })
      }
      this.managedKey = ''
      this.state = 'off'
      this.binPath = null
      return
    }
    if (key === this.managedKey) {
      this.ensureProbeTimer()
      return
    }
    if (this.managedKey) this.halt('target changed')
    this.managedKey = key
    this.url = url
    this.port = target.port
    this.restarts = 0
    this.backoffIdx = 0
    this.outageNotified = false
    this.consecutiveFailures = 0
    this.lastProbeAt = undefined
    this.lastProbeOk = undefined
    this.lastProbeStatus = null
    this.lastProbeError = undefined
    this.lastError = undefined
    this.lastExitAt = undefined
    this.lastExitCode = null
    this.nextRestartAt = undefined
    this.logTail = []
    this.logBuffer = ''
    this.healthySince = null
    this.externalHealthy = false
    this.state = 'starting'
    this.ensureProbeTimer()
    void this.bootstrap()
  }

  /**
   * If an externally started ngrok agent is already serving the URL (e.g. a leftover manual
   * process from before the app supervised it), watch it instead of fighting it for the domain;
   * the watchdog starts our own agent automatically if that endpoint stops responding.
   */
  private async bootstrap(): Promise<void> {
    const url = this.url
    if (!url || !this.managedKey || this.disposed) return
    const epoch = this.epoch
    let res: ProbeResult
    try {
      const probeFn = this.opts.probeFn || probeTunnelUrl
      res = await probeFn(url, this.probeTimeoutMs)
    } catch (e: any) {
      res = { ok: false, error: String(e?.message || e).slice(0, 200) }
    }
    if (this.disposed || !this.managedKey || epoch !== this.epoch || this.child || this.restartTimer) return
    if (res.ok && !this.externalHealthy) {
      this.externalHealthy = true
      this.state = 'running'
      this.lastProbeAt = this.iso()
      this.lastProbeOk = true
      this.lastProbeStatus = res.status ?? null
      this.lastProbeError = undefined
      this.consecutiveFailures = 0
      this.healthySince = Date.now()
      this.audit('companion.tunnel.external', { url, status: res.status ?? null })
      this.log('public URL already healthy — watching the externally started ngrok agent (will take over if it stops)')
      return
    }
    this.start('sync')
  }

  /** Called on system resume/unlock: probe immediately, or start/restart right away. */
  handleResume(): void {
    if (this.disposed || !this.managedKey) return
    this.ensureProbeTimer()
    this.backoffIdx = 0
    if (!this.child && !this.externalHealthy) {
      if (this.restartTimer) {
        clearTimeout(this.restartTimer)
        this.restartTimer = null
      }
      this.nextRestartAt = undefined
      this.log('system resumed with no tunnel process — starting ngrok')
      this.start('system resume')
      return
    }
    this.log('system resumed — probing tunnel now')
    void this.probeTick(true).then(() => {
      if (this.disposed || !this.managedKey) return
      if (this.lastProbeOk !== false) return
      if (this.child) this.restartNow('failed health check after wake')
      else if (this.externalHealthy) {
        this.externalHealthy = false
        this.log('watched external tunnel did not answer after wake — starting app-managed ngrok')
        this.start('external tunnel failed after wake')
      }
    })
  }

  /** Force a health probe now (used by tests and resume handling). */
  probeNow(): Promise<void> {
    return this.probeTick(true)
  }

  /** Manual restart from the Phone page. */
  restart(): CompanionTunnelStatus {
    if (!this.disposed && this.managedKey && !(this.externalHealthy && !this.child)) {
      this.backoffIdx = 0
      this.restartNow('manual restart')
    }
    return this.status()
  }

  private ensureProbeTimer(): void {
    if (this.probeTimer || this.disposed || !this.managedKey) return
    this.probeTimer = setInterval(() => void this.probeTick(false), this.probeIntervalMs)
    this.probeTimer.unref?.()
  }

  private clearProbeTimer(): void {
    if (this.probeTimer) clearInterval(this.probeTimer)
    this.probeTimer = null
  }

  private detachAndKillChild(): void {
    const child = this.child
    this.child = null
    if (!child) return
    try {
      child.kill('SIGTERM')
    } catch {
      /* ignore */
    }
    const killer = setTimeout(() => {
      try {
        if (!child.killed) child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }, 3000)
    killer.unref?.()
  }

  private halt(reason: string): void {
    this.epoch++
    this.clearProbeTimer()
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
    this.nextRestartAt = undefined
    this.detachAndKillChild()
    this.managedKey = ''
    this.url = null
    this.port = 0
    this.state = 'off'
    this.startedAt = undefined
    this.consecutiveFailures = 0
    this.healthySince = null
    this.externalHealthy = false
    this.probing = false
    this.log(`tunnel stopped (${reason})`)
  }

  private start(reason: string): void {
    if (this.disposed || !this.managedKey || !this.url) return
    this.epoch++
    this.externalHealthy = false
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.nextRestartAt = undefined
    const bin = this.opts.ngrokBin || (this.opts.findBin ? this.opts.findBin() : findNgrokBinary())
    if (!bin) {
      this.binPath = null
      this.state = 'unavailable'
      this.lastError = 'ngrok CLI not found (install it with `brew install --cask ngrok` and authenticate once)'
      this.audit('companion.tunnel.unavailable', { error: this.lastError })
      return
    }
    this.binPath = bin
    const args = ['http', String(this.port), '--url', this.url, '--inspect=false', '--log', 'stdout', '--log-format', 'json']
    const policyFile = this.opts.policyFile !== undefined ? this.opts.policyFile : findNgrokPolicyFile()
    if (policyFile) args.push('--traffic-policy-file', policyFile)
    let child: ChildProcess
    try {
      const spawnFn = this.opts.spawnFn || (spawn as unknown as SpawnFn)
      child = spawnFn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } })
    } catch (e: any) {
      this.lastError = `failed to start ngrok: ${String(e?.message || e).slice(0, 240)}`
      this.audit('companion.tunnel.error', { error: this.lastError, reason })
      this.scheduleRestart('spawn failed')
      return
    }
    this.child = child
    this.state = 'starting'
    this.startedAt = this.iso()
    this.spawnTime = Date.now()
    this.consecutiveFailures = 0
    this.lastProbeOk = undefined
    this.lastProbeError = undefined
    this.lastProbeStatus = null
    this.healthySince = null
    this.logBuffer = ''
    this.lastError = undefined
    this.log(`spawned ngrok pid=${child.pid ?? '?'} for ${this.url} (${reason})`)
    this.audit('companion.tunnel.start', { url: this.url, port: this.port, pid: child.pid, reason, restart: this.restarts })

    const attach = (stream: NodeJS.ReadableStream | null | undefined) => {
      stream?.on('data', (chunk: Buffer | string) => this.handleLogChunk(child, chunk))
    }
    attach(child.stdout)
    attach(child.stderr)

    child.on('error', (err: any) => {
      if (this.child !== child) return
      this.lastError = `ngrok process error: ${String(err?.message || err).slice(0, 220)}`
      this.log(this.lastError)
      this.child = null
      this.audit('companion.tunnel.exit', { error: this.lastError, expected: false })
      if (!this.disposed && this.managedKey) void this.recoverExternalThenRestart('process error')
    })
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return
      this.child = null
      this.lastExitAt = this.iso()
      this.lastExitCode = code
      if (this.disposed || !this.managedKey) {
        this.state = 'off'
        return
      }
      if (!this.lastError) this.lastError = `ngrok exited (code ${code ?? 'null'}${signal ? `, ${signal}` : ''})`
      const wasHealthy = this.lastProbeOk === true
      this.log(`ngrok exited code=${code} signal=${signal}${this.lastError ? ` — ${this.lastError}` : ''}`)
      this.audit('companion.tunnel.exit', { code, signal, error: this.lastError, expected: false })
      if (wasHealthy) this.notifyOutage('ngrok process exited')
      void this.recoverExternalThenRestart('process exited')
    })
  }

  /**
   * After our agent exits (e.g. the reserved endpoint is already online because a manually
   * started ngrok agent with an OAuth policy holds it), probe the public URL before restarting.
   * If another agent is serving it, adopt/watch that endpoint instead of fighting for the domain.
   */
  private async recoverExternalThenRestart(reason: string): Promise<void> {
    if (this.disposed || !this.managedKey || this.child || this.restartTimer) return
    const url = this.url
    if (!url) return
    this.state = 'restarting'
    const epoch = this.epoch
    let res: ProbeResult
    try {
      const probeFn = this.opts.probeFn || probeTunnelUrl
      res = await probeFn(url, Math.min(this.probeTimeoutMs, 3000))
    } catch (e: any) {
      res = { ok: false, error: String(e?.message || e).slice(0, 200) }
    }
    if (this.disposed || !this.managedKey || epoch !== this.epoch || this.child || this.restartTimer) return
    if (res.ok) {
      this.externalHealthy = true
      this.state = 'running'
      this.lastProbeAt = this.iso()
      this.lastProbeOk = true
      this.lastProbeStatus = res.status ?? null
      this.lastProbeError = undefined
      this.lastError = undefined
      this.consecutiveFailures = 0
      this.healthySince = Date.now()
      this.audit('companion.tunnel.external', { url, status: res.status ?? null, afterExit: true })
      this.log('public URL is served by another ngrok agent — watching it instead of restarting a duplicate')
      return
    }
    this.scheduleRestart(reason)
  }

  private handleLogChunk(child: ChildProcess, chunk: Buffer | string): void {
    if (this.child !== child) return
    this.logBuffer += chunk.toString()
    if (this.logBuffer.length > 16_000) this.logBuffer = this.logBuffer.slice(-8000)
    let idx = this.logBuffer.indexOf('\n')
    while (idx >= 0) {
      const line = this.logBuffer.slice(0, idx).trim()
      this.logBuffer = this.logBuffer.slice(idx + 1)
      if (line) this.handleLogLine(line)
      idx = this.logBuffer.indexOf('\n')
    }
  }

  private handleLogLine(line: string): void {
    let lvl = ''
    let msg = line
    let err = ''
    if (line.startsWith('{')) {
      try {
        const j = JSON.parse(line)
        lvl = String(j.lvl || j.level || '')
        msg = String(j.msg || '')
        if (j.err) err = typeof j.err === 'string' ? j.err : JSON.stringify(j.err)
        if (!err && j.error) err = String(j.error)
      } catch {
        /* treat as plain text */
      }
    }
    const entry = `${lvl ? `[${lvl}] ` : ''}${msg || line}${err ? ` — ${err}` : ''}`.slice(0, 320)
    this.logTail.push(entry)
    if (this.logTail.length > 20) this.logTail.shift()
    this.log(entry)
    if (/^(eror|crit|error|fatal)$/i.test(lvl) || /\berror\b/i.test(msg)) {
      this.lastError = (err || msg || line).slice(0, 300)
    }
  }

  private notifyOutage(reason: string): void {
    if (this.outageNotified) return
    this.outageNotified = true
    const now = Date.now()
    this.audit('companion.tunnel.outage', { reason, url: this.url })
    this.log(`tunnel outage detected (${reason}) — restarting automatically`)
    // Guard against notification bursts across flapping restarts.
    if (now - this.lastNotifyAt > 60_000) {
      this.lastNotifyAt = now
      try {
        this.opts.notify?.(
          'Phone tunnel unavailable',
          'The ngrok tunnel for Autopilot stopped responding. Restarting it automatically — check the Phone page for status.'
        )
      } catch {
        /* ignore */
      }
    }
  }

  private scheduleRestart(reason: string): void {
    if (this.disposed || !this.managedKey) return
    if (this.restartTimer) return
    const delay = this.backoffMs[Math.min(this.backoffIdx, this.backoffMs.length - 1)]
    this.backoffIdx++
    this.restarts++
    this.state = 'restarting'
    this.nextRestartAt = this.iso(Date.now() + delay)
    this.audit('companion.tunnel.restart', { reason, attempt: this.restarts, delayMs: delay, error: this.lastError })
    if (!this.outageNotified) this.notifyOutage(reason)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      this.nextRestartAt = undefined
      this.start('auto-restart')
    }, delay)
    this.restartTimer.unref?.()
  }

  private restartNow(reason: string): void {
    if (this.disposed || !this.managedKey) return
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.detachAndKillChild()
    this.scheduleRestart(reason)
  }

  private async probeTick(force: boolean): Promise<void> {
    if (this.disposed || !this.managedKey || this.probing) return
    const child = this.child
    const url = this.url
    const external = this.externalHealthy && !child
    if (!url || (!child && !external)) return
    if (!force && child && Date.now() - this.spawnTime < this.startupGraceMs) return
    const epoch = this.epoch
    this.probing = true
    let res: ProbeResult
    try {
      const probeFn = this.opts.probeFn || probeTunnelUrl
      res = await probeFn(url, this.probeTimeoutMs)
    } catch (e: any) {
      res = { ok: false, error: String(e?.message || e).slice(0, 200) }
    } finally {
      this.probing = false
    }
    if (this.disposed || !this.managedKey || epoch !== this.epoch) return
    if (!external && this.child !== child) return
    this.lastProbeAt = this.iso()
    this.lastProbeOk = res.ok
    this.lastProbeStatus = res.status ?? null
    this.lastProbeError = res.ok ? undefined : res.error || (res.status ? `HTTP ${res.status}` : 'probe failed')
    // (auth-gated probes return ok with res.authGated; status still records 302/401/403)
    if (res.ok) {
      this.consecutiveFailures = 0
      if (this.healthySince === null) this.healthySince = Date.now()
      if (this.state !== 'running') {
        const recovered = this.outageNotified
        this.state = 'running'
        this.audit('companion.tunnel.running', { url, recovered })
        if (recovered) this.log('tunnel recovered — health probe succeeded')
        this.outageNotified = false
      }
      if (Date.now() - this.healthySince >= this.healthyResetMs) this.backoffIdx = 0
      return
    }
    this.healthySince = null
    this.consecutiveFailures++
    this.lastError = this.lastProbeError || 'health probe failed'
    if (this.state === 'running') this.state = 'degraded'
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.notifyOutage(`health check failed ${this.consecutiveFailures}× (${this.lastProbeError})`)
      if (external) {
        this.externalHealthy = false
        this.log('watched external tunnel stopped responding — starting app-managed ngrok')
        this.start('external tunnel stopped responding')
      } else {
        this.restartNow('health check failed')
      }
    }
  }

  status(): CompanionTunnelStatus {
    return {
      managed: Boolean(this.managedKey),
      external: this.externalHealthy && !this.child,
      state: this.state,
      url: this.url || undefined,
      port: this.port || undefined,
      pid: this.child?.pid,
      binPath: this.binPath || undefined,
      startedAt: this.startedAt,
      lastProbeAt: this.lastProbeAt,
      lastProbeOk: this.lastProbeOk,
      lastProbeStatus: this.lastProbeStatus,
      lastProbeError: this.lastProbeError,
      authGatedProbe: this.lastProbeOk === true && (this.lastProbeStatus === 302 || this.lastProbeStatus === 301 || this.lastProbeStatus === 307 || this.lastProbeStatus === 401 || this.lastProbeStatus === 403),
      consecutiveFailures: this.consecutiveFailures,
      restarts: this.restarts,
      lastError: this.lastError,
      lastExitAt: this.lastExitAt,
      lastExitCode: this.lastExitCode,
      nextRestartAt: this.nextRestartAt,
      logTail: this.logTail.slice(-12)
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.managedKey) this.halt('dispose')
    else {
      this.clearProbeTimer()
      if (this.restartTimer) clearTimeout(this.restartTimer)
      this.restartTimer = null
      this.detachAndKillChild()
    }
  }
}
