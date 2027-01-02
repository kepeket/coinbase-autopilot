import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { Db } from '../src/main/db'
import { CompanionManager } from '../src/main/companion/manager'
import { AlertEngine } from '../src/main/companion/alerts'
import { PushService, base64SecretCodec } from '../src/main/companion/push'
import { mergeSettings } from '../src/shared/defaults'
import type { ApprovalView, DashboardState, DayHistoryRow, DayState, Settings } from '../src/shared/types'

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10)
}

function makeState(overrides: Partial<DashboardState> = {}, settingsPatch: Partial<Settings> = {}): DashboardState {
  const settings: Settings = mergeSettings({ mode: 'live', goalType: 'pct', goalValue: 6, ...settingsPatch })
  const today = todayUtc()
  const day: DayState = {
    date: today,
    startEquity: 100,
    equity: 200,
    realized: 2,
    unrealized: 1,
    fees: 0.2,
    pnlNet: 3,
    pnlPct: 3,
    goalType: 'pct',
    goalValue: 6,
    goalUsdc: 6,
    goalStatus: 'missed',
    overdrive: false,
    equityFloor: null,
    floorArmed: false,
    floorTriggered: false,
    breakerTriggered: false
  }
  const history: DayHistoryRow[] = [
    { date: today, startEquity: 100, equity: 200, pnlNet: 3, pnlPct: 3, goalUsdc: 6, status: 'missed', goalType: 'pct', goalValue: 6, trades: 1 }
  ]
  const pending: ApprovalView = {
    id: 'ap-pending',
    intent: { kind: 'entry.new', product: 'TEST-USDC', params: { quoteSize: 25 }, reason: 'Momentum breakout', summary: 'Open TEST-USDC ($25)' },
    scope: 'production',
    status: 'pending',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    preview: { order_total: '25', commission_total: '0.125', base_size: '23' },
    classifier: { risk: 'medium', recommendation: 'approve', reason: 'Within caps' }
  }
  const approved: ApprovalView = {
    ...pending,
    id: 'ap-approved',
    status: 'approved',
    intent: { ...pending.intent, summary: 'Old approved trade' },
    expiresAt: new Date(Date.now() - 60_000).toISOString()
  }
  return {
    auth: { auth: 'oauth', state: 'active' },
    settings,
    day,
    dayHistory: history,
    equityCurve: [{ ts: new Date().toISOString(), equity: 200 }],
    positions: [
      {
        product: 'TEST-USDC',
        base: 'TEST',
        qty: 100,
        available: 100,
        avgEntry: 1,
        mark: 1.2,
        marketValue: 120,
        unrealized: 20,
        unrealizedPct: 20,
        stopPrice: 0.98,
        stopLimit: 0.97,
        tpPrice: 1.3,
        trailing: { hwm: 1.22, trailPct: 0.08 }
      }
    ],
    sleeveRisk: {
      regularCount: 1,
      highVolCount: 0,
      regularRiskUsdc: 22,
      highVolRiskUsdc: 0,
      highVolRiskBudgetUsdc: 22,
      highVolRiskRemainingUsdc: 22
    },
    orders: [],
    candidates: [],
    approvals: [pending, approved],
    chat: [{ id: 1, ts: new Date().toISOString(), role: 'user', content: 'SECRET_CHAT_SHOULD_NOT_LEAVE_DESKTOP' }],
    decisions: [{ id: 1, ts: new Date().toISOString(), kind: 'cycle.error', summary: 'SECRET_DECISION_LOG_MARKER', scope: 'production' }],
    cooldown: { active: false },
    llmUsage: [],
    bot: {
      running: true,
      mode: 'live',
      liveAllowed: true,
      killSwitch: false,
      cycleCount: 7,
      lastCycleAt: new Date().toISOString(),
      nextCycleAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      llm: { callsToday: 0, promptTokensToday: 0, completionTokensToday: 0, costTodayUsd: 0, costTotalUsd: 0 }
    },
    fees: { maker: 0.0025, taker: 0.005, tier: 'Intro' },
    usdc: { available: 50, hold: 10 },
    connected: true,
    ...overrides
  }
}

function makeMobileDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'companion-mobile-'))
  writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body><div id="root">Autopilot mobile</div></body></html>')
  writeFileSync(join(dir, 'sw.js'), 'self.addEventListener("push", () => {})')
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'assets', 'app-abc123.js'), 'console.log("mobile")')
  return dir
}

function cookieFrom(res: Response): string {
  const sc = res.headers.get('set-cookie') || ''
  return sc.split(';')[0]
}

async function setup(opts: { tailscale?: 'running' | 'off' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'companion-test-'))
  const db = new Db(join(dir, 'test.db'))
  let state = makeState()
  const decideCalls: { id: string; decision: string; note?: string }[] = []
  const chatCalls: string[] = []
  const appliedChatIds: number[] = []

  const learningsDir = join(dir, 'learnings')
  mkdirSync(learningsDir, { recursive: true })
  writeFileSync(
    join(learningsDir, '2027-01-01.json'),
    JSON.stringify({
      date: '2027-01-01',
      key: 'test-lesson',
      title: 'Test lesson from the logs',
      summary: 'A concise summary of the lesson.',
      body: 'This is a sufficiently long lesson body for parsing to accept it from disk.',
      tags: ['test'],
      createdAt: '2027-01-02T00:05:00.000Z',
      source: 'llm'
    })
  )

  const strategiesDir = join(dir, 'strategies')
  mkdirSync(join(strategiesDir, 'code'), { recursive: true })
  mkdirSync(join(strategiesDir, 'bench'), { recursive: true })
  writeFileSync(
    join(strategiesDir, 'registry.json'),
    JSON.stringify({
      activeId: 'cand-1',
      updatedAt: '2027-01-02T00:00:00.000Z',
      entries: [
        {
          id: 'builtin',
          name: 'Built-in strategy',
          description: 'Built-in',
          date: '',
          createdAt: '',
          parentId: '',
          codeFile: '',
          benchFile: 'bench/builtin.json',
          status: 'builtin',
          eligibility: { eligible: false, reasons: ['Built-in strategy is the default fallback'] }
        },
        {
          id: 'cand-1',
          name: 'Momentum candidate',
          description: 'Test candidate strategy',
          date: '2027-01-02',
          createdAt: '2027-01-02T00:00:00.000Z',
          parentId: 'builtin',
          codeFile: 'code/cand-1.js',
          benchFile: 'bench/cand-1.json',
          status: 'candidate',
          eligibility: { eligible: true, reasons: [] },
          metrics: {
            days: 5,
            hits: 3,
            hitRate: 0.6,
            totalReturnPct: 12.5,
            avgDayPct: 2.5,
            medianDayPct: 2.1,
            worstDayPct: -1.2,
            bestDayPct: 5.5,
            maxDrawdownPct: 4.2,
            totalTrades: 10,
            totalFees: 1.5,
            objective: 100
          }
        }
      ]
    })
  )
  writeFileSync(join(strategiesDir, 'code', 'cand-1.js'), 'module.exports = { meta: { name: "cand-1" }, decide(i, l, b) { return b } }')
  writeFileSync(join(strategiesDir, 'bench', 'cand-1.json'), JSON.stringify({ meta: { id: 'cand-1' }, days: [], metrics: {}, holdout: null, equityCurve: [], baseline: { days: [], metrics: {}, holdout: null, equityCurve: [] }, eligibility: { eligible: true, reasons: [] } }))

  const manager = new CompanionManager({
    db,
    getState: () => state,
    decideApproval: async (id, decision, note) => {
      decideCalls.push({ id, decision, note })
      const a = state.approvals.find((x) => x.id === id)
      if (!a) return { ok: false, message: 'approval not found' }
      if (a.status !== 'pending') return { ok: false, message: `approval already ${a.status}` }
      if (decision === 'approve') {
        state = { ...state, approvals: state.approvals.map((x) => (x.id === id ? { ...x, status: 'approved' as const } : x)) }
        return { ok: true, message: 'Order placed' }
      }
      state = { ...state, approvals: state.approvals.map((x) => (x.id === id ? { ...x, status: 'denied' as const } : x)) }
      return { ok: true, message: 'denied' }
    },
    learningsDir,
    strategiesDir,
    sendChat: async (text) => {
      chatCalls.push(text)
      const now = new Date().toISOString()
      const userMsg = { id: 100 + chatCalls.length * 2, ts: now, role: 'user' as const, content: text }
      const assistant = { id: 101 + chatCalls.length * 2, ts: now, role: 'assistant' as const, content: `reply: ${text}` }
      state = { ...state, chat: [...state.chat, userMsg, assistant] }
      return assistant
    },
    applyChatPatch: (messageId) => {
      appliedChatIds.push(messageId)
      const has = state.chat.some((m) => m.id === messageId && m.proposedPatch)
      if (!has) return false
      state = { ...state, chat: state.chat.map((m) => (m.id === messageId ? { ...m, applied: true } : m)) }
      return true
    },
    mobileDir: makeMobileDir(),
    port: 0,
    isDev: true,
    secretCodec: base64SecretCodec,
    tailscaleDetector: async () =>
      opts.tailscale === 'off'
        ? { installed: true, running: false, error: 'Tailscale is not connected', checkedAt: new Date().toISOString() }
        : {
            installed: true,
            running: true,
            dnsName: 'test-host.tailnet.ts.net',
            url: 'https://test-host.tailnet.ts.net',
            checkedAt: new Date().toISOString()
          }
  })
  const status = await manager.setEnabled(true)
  const port = status.port
  const base = `http://127.0.0.1:${port}`
  async function pair() {
    const p = manager.createPairing()
    const res = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: p.code, deviceName: 'Pixel 10' })
    })
    const body: any = await res.json()
    return { res, body, pairing: p, cookie: cookieFrom(res), csrf: String(body.csrfToken || '') }
  }
  return {
    dir,
    db,
    manager,
    port,
    base,
    pair,
    decideCalls,
    chatCalls,
    appliedChatIds,
    getState: () => state,
    setState: (s: DashboardState) => {
      state = s
    }
  }
}

describe('companion pairing and mobile API security', () => {
  it('pairs once, authenticates with a session cookie, and exposes only the slim mobile DTO', async () => {
    const t = await setup()
    try {
      // Unpaired
      const noSession = await fetch(`${t.base}/api/session`)
      expect(noSession.status).toBe(200)
      expect(await noSession.json()).toEqual({ authenticated: false })
      expect((await fetch(`${t.base}/api/overview`)).status).toBe(401)

      // Invalid code counts as a failure, then good code succeeds once and sets an HttpOnly cookie.
      const bad = await fetch(`${t.base}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'WRONGCODE', deviceName: 'x' })
      })
      expect(bad.status).toBe(400)

      const { res, body, pairing, cookie, csrf } = await t.pair()
      expect(res.status).toBe(200)
      expect(body.authenticated).toBe(true)
      expect(body.device.name).toBe('Pixel 10')
      expect(cookie).toMatch(/^autopilot_sid=/)
      expect(res.headers.get('set-cookie')).toMatch(/HttpOnly/i)
      expect(res.headers.get('set-cookie')).toMatch(/SameSite=Strict/i)
      expect(csrf.length).toBeGreaterThan(20)
      expect(pairing.url).toBe(`https://test-host.tailnet.ts.net/#pair=${pairing.code}`)
      // Never expose the raw session token in the response body.
      expect(JSON.stringify(body)).not.toContain(cookie.split('=')[1])

      // Code is single-use.
      const reuse = await fetch(`${t.base}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairing.code, deviceName: 'attacker' })
      })
      expect(reuse.status).toBe(400)

      const session = await fetch(`${t.base}/api/session`, { headers: { Cookie: cookie } })
      expect(await session.json()).toMatchObject({ authenticated: true, device: { name: 'Pixel 10' }, csrfToken: csrf })

      const ovRes = await fetch(`${t.base}/api/overview`, { headers: { Cookie: cookie } })
      expect(ovRes.status).toBe(200)
      const ov: any = await ovRes.json()
      expect(ov.mode).toBe('live')
      expect(ov.dryRun).toBe(false)
      expect(ov.pendingApprovals).toBe(1)
      expect(ov.positions).toHaveLength(1)
      expect(ov.positions[0].sharePct).toBeCloseTo(60, 5) // 120 market value / 200 equity
      expect(ov.positions[0].stopPrice).toBeCloseTo(0.98, 6)
      expect(ov.monthly).toBeTruthy()
      expect(ov.pushPublicKey).toBeTruthy()
      // Only the slim fields leave the desktop: no chat/settings/candidates/llm/decisions/equity curve.
      for (const forbidden of ['chat', 'settings', 'candidates', 'llmUsage', 'decisions', 'equityCurve', 'dayHistory', 'orders']) {
        expect(ov).not.toHaveProperty(forbidden)
      }
      expect(JSON.stringify(ov)).not.toContain('SECRET_CHAT_SHOULD_NOT_LEAVE_DESKTOP')
      expect(JSON.stringify(ov)).not.toContain('SECRET_DECISION_LOG_MARKER')

      const approvals: any = await (await fetch(`${t.base}/api/approvals`, { headers: { Cookie: cookie } })).json()
      expect(approvals.pending).toHaveLength(1)
      expect(approvals.history.map((a: any) => a.id)).toEqual(['ap-approved'])
    } finally {
      await t.manager.dispose()
      t.db.close()
    }
  })

  it('requires CSRF + same-origin for decisions, enforces the account scope, and revokes sessions immediately', async () => {
    const t = await setup()
    try {
      const { body, cookie, csrf } = await t.pair()
      const id = body.device.id

      const noCsrf = await fetch(`${t.base}/api/approvals/ap-pending/decision`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: t.base },
        body: JSON.stringify({ decision: 'approve' })
      })
      expect(noCsrf.status).toBe(403)
      expect(t.decideCalls).toHaveLength(0)

      const badOrigin = await fetch(`${t.base}/api/approvals/ap-pending/decision`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Companion-CSRF': csrf, Origin: 'https://evil.example' },
        body: JSON.stringify({ decision: 'approve' })
      })
      expect(badOrigin.status).toBe(403)
      expect(t.decideCalls).toHaveLength(0)

      const good = await fetch(`${t.base}/api/approvals/ap-pending/decision`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Companion-CSRF': csrf, Origin: 'https://test-host.tailnet.ts.net' },
        body: JSON.stringify({ decision: 'approve', note: 'from phone' })
      })
      expect(good.status).toBe(200)
      expect(await good.json()).toEqual({ result: { ok: true, message: 'Order placed' } })
      expect(t.decideCalls).toEqual([{ id: 'ap-pending', decision: 'approve', note: 'from phone' }])

      // Second decision hits the already-approved state and does not execute again.
      const again = await fetch(`${t.base}/api/approvals/ap-pending/decision`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Companion-CSRF': csrf },
        body: JSON.stringify({ decision: 'approve' })
      })
      expect(await again.json()).toEqual({ result: { ok: false, message: 'approval already approved' } })

      // A paper-scope approval cannot be decided while the account is production.
      const badScope = await fetch(`${t.base}/api/approvals/ap-paper/decision`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Companion-CSRF': csrf },
        body: JSON.stringify({ decision: 'approve' })
      })
      expect(await badScope.json()).toEqual({ result: { ok: false, message: 'approval not found' } })

      // Bad JSON is rejected.
      const invalid = await fetch(`${t.base}/api/approvals/ap-approved/decision`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Companion-CSRF': csrf },
        body: '{not json'
      })
      expect(invalid.status).toBe(400)

      // Revoke is immediate: cookie no longer authenticates.
      await t.manager.revokeDevice(id)
      expect((await fetch(`${t.base}/api/overview`, { headers: { Cookie: cookie } })).status).toBe(401)
      expect(await (await fetch(`${t.base}/api/session`, { headers: { Cookie: cookie } })).json()).toEqual({ authenticated: false })
    } finally {
      await t.manager.dispose()
      t.db.close()
    }
  })

  it('keeps alerts + push subscriptions per device, marks alerts read, and removes subscriptions on revoke', async () => {
    const t = await setup()
    try {
      const { body, cookie, csrf } = await t.pair()
      const id = body.device.id
      const api = (path: string, init: RequestInit = {}) =>
        fetch(`${t.base}${path}`, {
          ...init,
          headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Companion-CSRF': csrf, ...(init.headers || {}) }
        })

      t.db.insertCompanionAlert({ ts: new Date().toISOString(), scope: 'production', kind: 'approval.requested', severity: 'approval', title: 'Approval needed', body: 'Buy TEST-USDC', approvalId: 'ap-pending', push: true, dedupeKey: 'd1' })
      t.db.insertCompanionAlert({ ts: new Date().toISOString(), scope: 'production', kind: 'cooldown.start', severity: 'warning', title: 'Cooldown started', body: 'Paper only', push: false, dedupeKey: 'd2' })
      t.db.insertCompanionAlert({ ts: new Date().toISOString(), scope: 'paper', kind: 'paper.exit', severity: 'info', title: 'Paper exit', body: 'Not shown in live', push: false, dedupeKey: 'd3' })

      const alerts1: any = await (await api('/api/alerts')).json()
      expect(alerts1.alerts.map((a: any) => a.title)).toEqual(['Cooldown started', 'Approval needed'])
      expect(alerts1.unread).toBe(2)
      expect(alerts1.alerts.every((a: any) => a.read === false)).toBe(true)

      const read = await api('/api/alerts/read', { method: 'POST', body: JSON.stringify({ lastId: alerts1.latestId }) })
      expect(((await read.json()) as any).ok).toBe(true)
      const alerts2: any = await (await api('/api/alerts')).json()
      expect(alerts2.unread).toBe(0)
      expect(alerts2.alerts.every((a: any) => a.read === true)).toBe(true)

      // Push subscribe: rejects non-HTTPS, accepts a valid endpoint, unsubscribe removes it.
      const badPush = await api('/api/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({ endpoint: 'http://not-https.example/push', keys: { p256dh: 'x', auth: 'y' } })
      })
      expect(badPush.status).toBe(400)
      const goodPush = await api('/api/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({ endpoint: 'https://push.example/abc', keys: { p256dh: 'key1', auth: 'auth1' } })
      })
      expect(((await goodPush.json()) as any).subscriptions).toBe(1)
      expect(t.db.countCompanionPushSubscriptions()).toBe(1)
      const unsub = await api('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: 'https://push.example/abc' }) })
      expect(((await unsub.json()) as any).ok).toBe(true)
      expect(t.db.countCompanionPushSubscriptions()).toBe(0)
      await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ endpoint: 'https://push.example/abc', keys: { p256dh: 'key1', auth: 'auth1' } }) })

      // Revoking the device also deletes its push subscriptions.
      await t.manager.revokeDevice(id)
      expect(t.db.countCompanionPushSubscriptions()).toBe(0)
    } finally {
      await t.manager.dispose()
      t.db.close()
    }
  })

  it('serves the PWA shell with security headers and rejects unknown hosts / path traversal', async () => {
    const t = await setup()
    try {
      const root = await fetch(`${t.base}/`)
      expect(root.status).toBe(200)
      expect(root.headers.get('content-type')).toContain('text/html')
      expect(root.headers.get('content-security-policy')).toContain("default-src 'self'")
      expect(root.headers.get('x-frame-options')).toBe('DENY')
      const html = await root.text()
      expect(html).toContain('Autopilot mobile')

      const asset = await fetch(`${t.base}/assets/app-abc123.js`)
      expect(asset.status).toBe(200)
      expect(asset.headers.get('cache-control')).toContain('immutable')
      expect(await asset.text()).toContain('mobile')

      expect((await fetch(`${t.base}/api/health`)).status).toBe(200)
      const traversal = await fetch(`${t.base}/%2e%2e%2fpackage.json`)
      expect([400, 404]).toContain(traversal.status)

      // Host allowlist blocks DNS-rebinding style requests (raw http so Host cannot be normalized away).
      const status = await new Promise<number>((resolvePromise, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port: t.port, path: '/api/health', headers: { Host: 'evil.example' } }, (res) => {
          res.resume()
          resolvePromise(res.statusCode || 0)
        })
        req.on('error', reject)
        req.end()
      })
      expect(status).toBe(421)
    } finally {
      await t.manager.dispose()
      t.db.close()
    }
  })

  it('supports a custom HTTPS tunnel URL (ngrok style) without Tailscale, validates it, and uses it for pairing + host checks', async () => {
    const t = await setup({ tailscale: 'off' })
    try {
      // Validation: only a clean https origin is accepted.
      for (const bad of [
        'http://my-name.ngrok-free.app',
        'https://my-name.ngrok-free.app/some/path',
        'https://my-name.ngrok-free.app?x=1',
        'https://user:pass@my-name.ngrok-free.app',
        'https://localhost',
        'not a url'
      ]) {
        await expect(t.manager.setCustomPublicUrl(bad)).rejects.toThrow()
      }
      expect(t.db.kvGet('companion_public_url')).toBeNull()

      // Without Tailscale, no public endpoint is available yet.
      const before = await t.manager.status()
      expect(before.running).toBe(true)
      expect(before.publicUrl).toBeUndefined()
      expect(before.tailscale.running).toBe(false)

      const saved = await t.manager.setCustomPublicUrl('https://autopilot-test.ngrok-free.app/')
      expect(saved.customPublicUrl).toBe('https://autopilot-test.ngrok-free.app')
      expect(saved.publicUrl).toBe('https://autopilot-test.ngrok-free.app')
      expect(saved.publicUrlSource).toBe('custom')
      expect(saved.phoneUrl).toBe('https://autopilot-test.ngrok-free.app')

      const pairing = t.manager.createPairing()
      expect(pairing.url).toBe(`https://autopilot-test.ngrok-free.app/#pair=${pairing.code}`)

      // The custom hostname is accepted as an Origin on pairing and gets a Secure cookie via HTTPS forwarding.
      const pairRes = await fetch(`${t.base}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://autopilot-test.ngrok-free.app', 'X-Forwarded-Proto': 'https' },
        body: JSON.stringify({ code: pairing.code, deviceName: 'Pixel via ngrok' })
      })
      expect(pairRes.status).toBe(200)
      expect(pairRes.headers.get('set-cookie')).toMatch(/;\s*Secure/i)
      expect(pairRes.headers.get('set-cookie')).toMatch(/HttpOnly/i)
      const cookie = cookieFrom(pairRes)

      // A custom Host header is accepted for the API (ngrok preserves Host).
      const hostStatus = await new Promise<number>((resolvePromise, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port: t.port, path: '/api/health', headers: { Host: 'autopilot-test.ngrok-free.app' } }, (res) => {
          res.resume()
          resolvePromise(res.statusCode || 0)
        })
        req.on('error', reject)
        req.end()
      })
      expect(hostStatus).toBe(200)

      // Persisted for restarts.
      expect(t.db.kvGet('companion_public_url')).toBe('https://autopilot-test.ngrok-free.app')

      // Clearing the URL falls back to localhost/Tailscale, invalidates pairings and rejects the old host/Origin.
      const cleared = await t.manager.setCustomPublicUrl(null)
      expect(cleared.customPublicUrl).toBeUndefined()
      expect(cleared.publicUrl).toBeUndefined()
      expect(cleared.publicUrlSource).toBeUndefined()
      const p2 = t.manager.createPairing()
      expect(p2.url.startsWith('http://127.0.0.1:')).toBe(true)
      const rejected = await fetch(`${t.base}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://autopilot-test.ngrok-free.app' },
        body: JSON.stringify({ code: p2.code, deviceName: 'old host' })
      })
      expect(rejected.status).toBe(403)

      // Existing session still works on loopback (the pairing response check above only checked cookie attributes here).
      expect((await fetch(`${t.base}/api/overview`, { headers: { Cookie: cookie } })).status).toBe(200)
    } finally {
      await t.manager.dispose()
      t.db.close()
    }
  })

  it('rejects a wrong code without consuming the valid one', async () => {
    const t = await setup()
    try {
      const p = t.manager.createPairing()
      const res = await fetch(`${t.base}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: `${p.code.slice(0, 7)}X`, deviceName: 'wrong' })
      })
      expect(res.status).toBe(400)
      // A failed attempt does not consume the valid code.
      const ok = await fetch(`${t.base}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: p.code, deviceName: 'Pixel' })
      })
      expect(ok.status).toBe(200)
    } finally {
      await t.manager.dispose()
      t.db.close()
    }
  })
})

describe('alert engine', () => {
  it('curates decisions, dedupes, ignores paper scope, and alerts once when the daily goal is reached', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-alerts-'))
    const db = new Db(join(dir, 'test.db'))
    let state = makeState()
    const delivered: string[] = []
    const engine = new AlertEngine({
      db,
      getState: () => state,
      onNewAlerts: (alerts) => {
        for (const a of alerts) delivered.push(`${a.kind}:${a.push ? 'push' : 'quiet'}`)
      }
    })

    // Initial tick initializes the cursor: pre-existing decisions must not be replayed.
    await engine.tick()
    expect(delivered).toEqual([])

    const approval: ApprovalView = {
      id: 'ap-new',
      intent: { kind: 'entry.new', product: 'TEST-USDC', params: {}, reason: 'Breakout', summary: 'Open TEST-USDC ($20)' },
      scope: 'production',
      status: 'pending',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      preview: { order_total: '20' }
    }
    state = { ...state, approvals: [approval, ...state.approvals] }
    db.addDecision(null, 'approval.requested', 'Open TEST-USDC ($20)', { approvalId: 'ap-new', intent: approval.intent }, 'production')
    db.addDecision(null, 'intent.executed', 'Open TEST-USDC — filled', { intent: { kind: 'entry.new' } }, 'production')
    db.addDecision(null, 'intent.executed', 'Raise TEST-USDC stop — ok', { intent: { kind: 'stop.ratchet' } }, 'production')
    db.addDecision(null, 'paper.exit', 'Paper noise', { pnl: -1 }, 'paper')
    db.addDecision(null, 'cooldown.start', 'Cooldown 60m after daily loss breaker', { reason: 'daily loss breaker', minutes: 60 }, 'production')
    db.addDecision(null, 'cooldown.start', 'Cooldown 60m after stop-loss fill', { reason: 'stop-loss fill', minutes: 60 }, 'production')
    db.addDecision(null, 'cycle.error', 'Coinbase CLI timeout', {}, 'production')

    const created = await engine.tick()
    expect(created.map((a) => a.kind)).toEqual(['approval.requested', 'intent.executed', 'cooldown.start', 'cooldown.start', 'cycle.error'])
    expect(created.map((a) => a.push)).toEqual([true, false, false, true, true])
    expect(created[0].approvalId).toBe('ap-new')
    expect(created.some((a) => a.scope === 'paper')).toBe(false)
    expect(delivered).toEqual(['approval.requested:push', 'intent.executed:quiet', 'cooldown.start:quiet', 'cooldown.start:push', 'cycle.error:push'])

    // Nothing new on a second tick (dedupe).
    expect(await engine.tick()).toEqual([])

    // Daily goal transition → one alert per day, even when status escalates hit → over.
    state = { ...state, day: { ...state.day!, goalStatus: 'hit' } }
    const goal1 = await engine.tick()
    expect(goal1.map((a) => a.kind)).toEqual(['goal.reached'])
    expect(goal1[0].title).toBe('Daily goal reached')
    expect(goal1[0].push).toBe(true)
    state = { ...state, day: { ...state.day!, goalStatus: 'over' } }
    expect(await engine.tick()).toEqual([])

    db.close()
  })

  it('warns with push for untradable manual holdings and quiet when cleared', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-alerts-untradable-'))
    const db = new Db(join(dir, 'test.db'))
    const state = makeState()
    const engine = new AlertEngine({ db, getState: () => state })
    await engine.tick()
    db.addDecision(null, 'position.untradable', 'Manual holding TRUST-USDC is not tradable through the Coinbase CLI', { product: 'TRUST-USDC' }, 'production')
    const created = await engine.tick()
    expect(created.map((a) => a.kind)).toEqual(['position.untradable'])
    expect(created[0].severity).toBe('warning')
    expect(created[0].push).toBe(true)
    db.addDecision(null, 'position.untradable_cleared', 'Untradable holding TRUST-USDC is no longer held', { product: 'TRUST-USDC' }, 'production')
    const cleared = await engine.tick()
    expect(cleared.map((a) => a.kind)).toEqual(['position.untradable_cleared'])
    expect(cleared[0].push).toBe(false)
    db.close()
  })
})

describe('push service keys', () => {
  it('generates a stable VAPID keypair and encrypts the private key at rest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-push-'))
    const db = new Db(join(dir, 'test.db'))
    const push = new PushService(db, base64SecretCodec)
    const k1 = push.getPublicKey()
    const stored: any = db.kvGet('companion_vapid')
    expect(k1).toBeTruthy()
    expect(stored.publicKey).toBe(k1)
    expect(stored.privateKeyCipher).toMatch(/^b64:/)
    expect(stored.privateKeyCipher.length).toBeGreaterThan(20)
    expect(push.getPublicKey()).toBe(k1)
    db.close()
  })
})

describe('companion learnings, strategies and chat API', () => {
  it('requires auth for the new read endpoints and returns lessons, strategies and chat', async () => {
    const t = await setup()
    try {
      for (const path of ['/api/learnings', '/api/strategies', '/api/strategies/cand-1', '/api/chat']) {
        expect((await fetch(`${t.base}${path}`)).status).toBe(401)
      }
      const { cookie } = await t.pair()

      const learnings: any = await (await fetch(`${t.base}/api/learnings`, { headers: { Cookie: cookie } })).json()
      expect(learnings.lessons).toHaveLength(1)
      expect(learnings.lessons[0]).toMatchObject({ date: '2027-01-01', key: 'test-lesson', title: 'Test lesson from the logs' })
      expect(learnings).not.toHaveProperty('dir')

      const strategies: any = await (await fetch(`${t.base}/api/strategies`, { headers: { Cookie: cookie } })).json()
      expect(strategies.activeId).toBe('cand-1')
      expect(strategies.entries.map((e: any) => e.id)).toContain('cand-1')
      expect(strategies).not.toHaveProperty('dir')

      const detail: any = await (await fetch(`${t.base}/api/strategies/cand-1`, { headers: { Cookie: cookie } })).json()
      expect(detail.entry.name).toBe('Momentum candidate')
      expect(detail.bench).toBeTruthy()
      expect(detail.code).toContain('decide')

      expect((await fetch(`${t.base}/api/strategies/missing`, { headers: { Cookie: cookie } })).status).toBe(404)

      const chat: any = await (await fetch(`${t.base}/api/chat`, { headers: { Cookie: cookie } })).json()
      expect(chat.messages.some((m: any) => m.content === 'SECRET_CHAT_SHOULD_NOT_LEAVE_DESKTOP')).toBe(true)
      expect(chat.llmEnabled).toBe(true)
      expect(typeof chat.model).toBe('string')
    } finally {
      await t.manager.dispose()
      t.db.close()
    }
  })

  it('sends chat messages and applies proposed patches only with CSRF', async () => {
    const t = await setup()
    try {
      const { cookie, csrf } = await t.pair()
      const base = t.getState()
      t.setState({
        ...base,
        chat: [
          ...base.chat,
          {
            id: 77,
            ts: new Date().toISOString(),
            role: 'assistant',
            content: 'Lower the goal?',
            proposedPatch: { goalValue: 4 }
          }
        ]
      })

      // Missing CSRF is refused on mutations.
      const noCsrf = await fetch(`${t.base}/api/chat/send`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello' })
      })
      expect(noCsrf.status).toBe(403)
      expect(t.chatCalls).toEqual([])

      const sent = await fetch(`${t.base}/api/chat/send`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Companion-CSRF': csrf },
        body: JSON.stringify({ text: 'Set goal to 4%' })
      })
      expect(sent.status).toBe(200)
      const sentBody: any = await sent.json()
      expect(t.chatCalls).toEqual(['Set goal to 4%'])
      expect(sentBody.messages.some((m: any) => m.content === 'reply: Set goal to 4%')).toBe(true)

      const empty = await fetch(`${t.base}/api/chat/send`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Companion-CSRF': csrf },
        body: JSON.stringify({ text: '   ' })
      })
      expect(empty.status).toBe(400)

      const badApply = await fetch(`${t.base}/api/chat/apply`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Companion-CSRF': csrf },
        body: JSON.stringify({ id: 999 })
      })
      expect(badApply.status).toBe(400)

      const applied = await fetch(`${t.base}/api/chat/apply`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Companion-CSRF': csrf },
        body: JSON.stringify({ id: 77 })
      })
      expect(applied.status).toBe(200)
      const appliedBody: any = await applied.json()
      expect(t.appliedChatIds).toContain(77)
      expect(appliedBody.messages.find((m: any) => m.id === 77).applied).toBe(true)
    } finally {
      await t.manager.dispose()
      t.db.close()
    }
  })
})
