import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  TunnelSupervisor,
  findNgrokPolicyFile,
  isNgrokHostname,
  isNgrokTunnelUrl,
  probeTunnelUrl,
  type ProbeResult
} from '../src/main/companion/tunnel'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

class FakeChild extends EventEmitter {
  static nextPid = 1000
  pid = FakeChild.nextPid++
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  killed = false
  kill(signal?: string): boolean {
    this.killed = true
    return true
  }
}

function makeSupervisor(opts: {
  target?: { enabled: boolean; url: string | null; port: number }
  probeQueue?: ProbeResult[]
  spawns?: { cmd: string; args: string[]; child: FakeChild }[]
  notices?: { title: string; body: string }[]
  audits?: { action: string; detail?: Record<string, unknown> }[]
  policyFile?: string | null
}) {
  const target = opts.target || { enabled: true, url: 'https://abc.ngrok-free.app', port: 4780 }
  const queue = opts.probeQueue || []
  const spawns = opts.spawns || []
  const notices = opts.notices || []
  const audits = opts.audits || []
  const sup = new TunnelSupervisor({
    getTarget: () => target,
    notify: (title, body) => notices.push({ title, body }),
    audit: (action, detail) => audits.push({ action, detail }),
    probeIntervalMs: 60_000,
    probeTimeoutMs: 50,
    failureThreshold: 2,
    startupGraceMs: 0,
    healthyResetMs: 5,
    backoffMs: [10, 20, 40],
    ngrokBin: '/fake/ngrok',
    policyFile: opts.policyFile === undefined ? null : opts.policyFile,
    spawnFn: (cmd, args) => {
      const child = new FakeChild()
      spawns.push({ cmd, args, child })
      return child as any
    },
    // Default probe fails (nothing serving the URL yet) so bootstrap starts the agent;
    // tests push explicit probe results for subsequent probeNow() calls.
    probeFn: async () => queue.shift() || { ok: false, error: 'no tunnel yet' }
  })
  return { sup, target, queue, spawns, notices, audits }
}

describe('ngrok tunnel helpers', () => {
  it('recognises ngrok reserved/dev domains only', () => {
    expect(isNgrokHostname('autopilot-123.ngrok-free.app')).toBe(true)
    expect(isNgrokHostname('foo.ngrok.app')).toBe(true)
    expect(isNgrokHostname('foo.ngrok.dev')).toBe(true)
    expect(isNgrokHostname('foo.ngrok-free.dev')).toBe(true)
    expect(isNgrokHostname('foo.trycloudflare.com')).toBe(false)
    expect(isNgrokHostname('example.com')).toBe(false)
    expect(isNgrokTunnelUrl('https://autopilot-123.ngrok-free.app')).toBe(true)
    expect(isNgrokTunnelUrl('https://foo.trycloudflare.com')).toBe(false)
    expect(isNgrokTunnelUrl(null)).toBe(false)
    expect(isNgrokTunnelUrl('not a url')).toBe(false)
  })

  it('finds an ngrok traffic policy file and treats auth-gate redirects as a healthy tunnel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ngrok-policy-'))
    try {
      const pol = join(dir, 'autopilot-policy.yml')
      expect(findNgrokPolicyFile({ HOME: dir })).toBeNull()
      writeFileSync(pol, 'on_http_request: []\n')
      mkdirSync(join(dir, '.config', 'ngrok'), { recursive: true })
      const expected = join(dir, '.config', 'ngrok', 'autopilot-policy.yml')
      writeFileSync(expected, 'on_http_request: []\n')
      expect(findNgrokPolicyFile({ HOME: dir })).toBe(expected)
      expect(findNgrokPolicyFile({ HOME: dir, NGROK_POLICY_FILE: pol })).toBe(pol)

      const origFetch = globalThis.fetch
      try {
        ;(globalThis as any).fetch = async () => new Response('<a href="https://idp.ngrok.com">login</a>', { status: 302, headers: { location: 'https://idp.ngrok.com/oauth2/authn' } })
        const res = await probeTunnelUrl('https://abc.ngrok-free.app', 1000)
        expect(res).toMatchObject({ ok: true, status: 302, authGated: true })
        ;(globalThis as any).fetch = async () => new Response('forbidden', { status: 403 })
        expect((await probeTunnelUrl('https://abc.ngrok-free.app', 1000)).ok).toBe(true)
        ;(globalThis as any).fetch = async () => new Response('offline', { status: 404 })
        const bad = await probeTunnelUrl('https://abc.ngrok-free.app', 1000)
        expect(bad.ok).toBe(false)
      } finally {
        globalThis.fetch = origFetch
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('TunnelSupervisor watchdog', () => {
  it('starts the ngrok agent for an enabled ngrok URL, verifies it, and restarts after failed probes', async () => {
    const { sup, spawns, notices, audits, queue } = makeSupervisor({})
    try {
      sup.sync()
      await sleep(5)
      expect(spawns).toHaveLength(1)
      expect(spawns[0].cmd).toBe('/fake/ngrok')
      expect(spawns[0].args).toEqual([
        'http',
        '4780',
        '--url',
        'https://abc.ngrok-free.app',
        '--inspect=false',
        '--log',
        'stdout',
        '--log-format',
        'json'
      ])
      expect(sup.status()).toMatchObject({ managed: true, state: 'starting', url: 'https://abc.ngrok-free.app', port: 4780, restarts: 0 })

      // Probe succeeds → running.
      queue.push({ ok: true, status: 200 })
      await sup.probeNow()
      expect(sup.status()).toMatchObject({ state: 'running', lastProbeOk: true, lastProbeStatus: 200, consecutiveFailures: 0 })

      // Two failed probes hit the threshold → outage alert + restart scheduled.
      queue.push({ ok: false, status: 502, error: 'HTTP 502' })
      await sup.probeNow()
      expect(sup.status()).toMatchObject({ state: 'degraded', lastProbeOk: false, consecutiveFailures: 1 })
      queue.push({ ok: false, error: 'probe timed out' })
      await sup.probeNow()
      expect(sup.status().state).toBe('restarting')
      expect(spawns[0].child.killed).toBe(true)
      expect(notices).toHaveLength(1)
      expect(notices[0].title).toMatch(/tunnel unavailable/i)
      expect(audits.some((a) => a.action === 'companion.tunnel.outage')).toBe(true)
      expect(sup.status().restarts).toBe(1)

      // Auto-restart spawns a new agent and a successful probe recovers.
      await sleep(30)
      expect(spawns).toHaveLength(2)
      queue.push({ ok: true, status: 200 })
      await sup.probeNow()
      expect(sup.status()).toMatchObject({ state: 'running', lastProbeOk: true, restarts: 1 })
      expect(audits.some((a) => a.action === 'companion.tunnel.running' && a.detail?.recovered === true)).toBe(true)

      // Unexpected process exit → schedule another restart.
      spawns[1].child.emit('exit', 1, null)
      expect(sup.status()).toMatchObject({ state: 'restarting', lastExitCode: 1 })
      await sleep(70)
      expect(spawns.length).toBeGreaterThanOrEqual(3)

      // Log lines from ngrok JSON are captured and surfaced.
      spawns[spawns.length - 1].child.stdout.emit('data', Buffer.from('{"lvl":"eror","msg":"tunnel failed","err":"ERR_NGROK_334"}\n'))
      expect(sup.status().lastError).toContain('ERR_NGROK_334')
      expect(sup.status().logTail?.join('\n')).toContain('tunnel failed')
    } finally {
      sup.dispose()
    }
    expect(sup.status().managed).toBe(false)
    expect(sup.status().state).toBe('off')
  })

  it('stops when phone access or the ngrok URL is removed, and ignores non-ngrok tunnels', async () => {
    const { sup, target, spawns } = makeSupervisor({})
    try {
      // Non-ngrok custom URL is not app-managed.
      target.url = 'https://foo.trycloudflare.com'
      sup.sync()
      await sleep(5)
      expect(spawns).toHaveLength(0)
      expect(sup.status().state).toBe('off')
      expect(sup.status().managed).toBe(false)

      target.url = 'https://abc.ngrok-free.app'
      sup.sync()
      await sleep(5)
      expect(spawns).toHaveLength(1)
      expect(sup.status().managed).toBe(true)

      // Same target again: idempotent, no duplicate spawn.
      sup.sync()
      expect(spawns).toHaveLength(1)

      // Disabled → child killed and state off.
      target.enabled = false
      sup.sync()
      expect(spawns[0].child.killed).toBe(true)
      expect(sup.status()).toMatchObject({ managed: false, state: 'off' })
    } finally {
      sup.dispose()
    }
  })

  it('manual restart and system resume recover quickly', async () => {
    const { sup, spawns, queue } = makeSupervisor({})
    try {
      sup.sync()
      await sleep(5)
      expect(spawns).toHaveLength(1)
      queue.push({ ok: true, status: 200 })
      await sup.probeNow()
      expect(sup.status().state).toBe('running')

      // Manual restart detaches the current process and restarts after backoff.
      sup.restart()
      expect(spawns[0].child.killed).toBe(true)
      expect(sup.status().state).toBe('restarting')
      await sleep(30)
      expect(spawns).toHaveLength(2)

      // Simulate a failed probe right after wake → handleResume forces a restart.
      queue.push({ ok: false, error: 'probe timed out' })
      sup.handleResume()
      await sleep(40)
      expect(spawns.length).toBeGreaterThanOrEqual(3)

      // If the system slept through a pending restart, resume starts immediately (no backoff wait).
      // First make the current child exit then cancel the pending timer via resume.
      const beforeResume = spawns.length
      spawns[beforeResume - 1].child.emit('exit', 0, null)
      expect(sup.status().state).toBe('restarting')
      sup.handleResume()
      expect(spawns.length).toBe(beforeResume + 1)
    } finally {
      sup.dispose()
    }
  })

  it('passes the traffic policy file to the managed agent and adopts an external agent after a duplicate-start exit', async () => {
    const { sup, spawns, queue } = makeSupervisor({ policyFile: '/tmp/autopilot-policy.yml' })
    try {
      // Simulate an OAuth-protected external agent already serving the URL: healthy 302 probe.
      queue.push({ ok: true, status: 302, authGated: true })
      sup.sync()
      await sleep(5)
      expect(spawns).toHaveLength(0)
      expect(sup.status()).toMatchObject({ external: true, state: 'running', authGatedProbe: true })

      // External disappears briefly, watchdog starts its own agent with the policy file.
      queue.push({ ok: false, error: 'probe timed out' })
      await sup.probeNow()
      queue.push({ ok: false, error: 'probe timed out' })
      await sup.probeNow()
      await sleep(5)
      expect(spawns).toHaveLength(1)
      expect(spawns[0].args).toContain('--traffic-policy-file')
      expect(spawns[0].args).toContain('/tmp/autopilot-policy.yml')

      // The spawned agent exits with "already online"; probing sees anonymous agent again → adopt it, no restart.
      queue.push({ ok: true, status: 302, authGated: true })
      spawns[0].child.emit('exit', 1, null)
      await sleep(10)
      expect(spawns).toHaveLength(1)
      expect(sup.status()).toMatchObject({ external: true, state: 'running', lastProbeOk: true })
      await sleep(40)
      expect(spawns).toHaveLength(1)
    } finally {
      sup.dispose()
    }
  })

  it('watches an already-healthy external ngrok agent and takes over if it stops', async () => {
    const { sup, spawns, queue, audits } = makeSupervisor({})
    try {
      queue.push({ ok: true, status: 200 })
      sup.sync()
      await sleep(5)
      // External agent already serves the URL: do not spawn a competing agent.
      expect(spawns).toHaveLength(0)
      expect(sup.status()).toMatchObject({ managed: true, external: true, state: 'running', lastProbeOk: true })
      expect(audits.some((a) => a.action === 'companion.tunnel.external')).toBe(true)

      // External agent stops responding → after threshold the watchdog takes over with its own agent.
      queue.push({ ok: false, error: 'probe timed out' })
      await sup.probeNow()
      expect(sup.status().state).toBe('degraded')
      expect(spawns).toHaveLength(0)
      queue.push({ ok: false, error: 'probe timed out' })
      await sup.probeNow()
      await sleep(5)
      expect(spawns).toHaveLength(1)
      expect(sup.status().external).toBe(false)
      expect(sup.status().state).toBe('starting')
    } finally {
      sup.dispose()
    }
  })
})
