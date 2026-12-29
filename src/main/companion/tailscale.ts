import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { CompanionTailscaleStatus } from '../../shared/companion'

const execFileAsync = promisify(execFile)

const DEFAULT_BINARIES = [
  'tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale'
]

function truncate(s: string, max = 200): string {
  const clean = s.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function parseStatus(raw: string): CompanionTailscaleStatus | null {
  let json: any
  try {
    json = JSON.parse(raw)
  } catch {
    return null
  }
  if (!json || typeof json !== 'object') return null
  const backend = String(json.BackendState || '')
  const running = backend.toLowerCase() === 'running'
  let dnsName = String(json.Self?.DNSName || '').replace(/\.$/, '')
  if (dnsName && !/^[a-z0-9.-]+$/i.test(dnsName)) dnsName = ''
  return {
    installed: true,
    running,
    dnsName: dnsName || undefined,
    url: running && dnsName ? `https://${dnsName}` : undefined,
    error: running ? undefined : `Tailscale is installed but not connected (${backend || 'stopped'})`,
    checkedAt: new Date().toISOString()
  }
}

/**
 * Detect the local Tailscale hostname via the CLI. We never start Serve or change tailnet config here —
 * the user runs `tailscale serve` explicitly. Local smoke tests / tests inject their own detector.
 */
export async function detectTailscale(opts: { binaries?: string[]; timeoutMs?: number } = {}): Promise<CompanionTailscaleStatus> {
  const binaries = opts.binaries?.length ? opts.binaries : DEFAULT_BINARIES
  const timeout = opts.timeoutMs ?? 3000
  let sawInstalled = false
  let lastError = ''

  for (const bin of binaries) {
    try {
      const { stdout } = await execFileAsync(bin, ['status', '--json'], { timeout, maxBuffer: 4 * 1024 * 1024 })
      const parsed = parseStatus(stdout)
      if (parsed) return parsed
      lastError = 'Unexpected tailscale status output'
    } catch (e: any) {
      // Even when the daemon is stopped, `tailscale status --json` may exit non-zero with JSON on stdout.
      if (e?.stdout) {
        const parsed = parseStatus(String(e.stdout))
        if (parsed) return parsed
      }
      if (e?.code === 'ENOENT' || e?.code === 2) continue
      sawInstalled = true
      lastError = truncate(String(e?.stderr || e?.message || e))
      if (/not running|stopped|Tailscale is stopped/i.test(lastError)) {
        return {
          installed: true,
          running: false,
          error: lastError,
          checkedAt: new Date().toISOString()
        }
      }
    }
  }

  return {
    installed: sawInstalled,
    running: false,
    error: sawInstalled ? lastError || 'Tailscale is not connected' : 'Tailscale CLI not found — install Tailscale on this Mac',
    checkedAt: new Date().toISOString()
  }
}
