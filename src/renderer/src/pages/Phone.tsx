import React, { useCallback, useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import {
  AlertTriangle,
  BellRing,
  CheckCircle2,
  Copy,
  Link,
  Lock,
  QrCode,
  RefreshCw,
  Send,
  Server,
  ShieldCheck,
  Smartphone,
  Trash2,
  Wifi,
  WifiOff
} from 'lucide-react'
import type { CompanionPairing, CompanionStatus } from '../../../shared/companion'
import { Badge, Button, Card, EmptyState, Toggle, inputCls, timeAgo } from '../ui'

type Msg = { tone: 'ok' | 'err' | 'info'; text: string }

function errText(e: any): string {
  return String(e?.message || e || 'Something went wrong')
}

function fmtRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export default function PhonePage() {
  const [status, setStatus] = useState<CompanionStatus | null>(null)
  const [customUrl, setCustomUrl] = useState('')
  const [pairing, setPairing] = useState<CompanionPairing | null>(null)
  const [qr, setQr] = useState<string>('')
  const [msg, setMsg] = useState<Msg | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())
  const aliveRef = useRef(true)

  const refreshStatus = useCallback(async () => {
    try {
      const s: any = await window.api.companion.status()
      if (!aliveRef.current) return
      if (s?.error) setMsg({ tone: 'err', text: s.error })
      else setStatus(s)
    } catch (e: any) {
      if (aliveRef.current) setMsg({ tone: 'err', text: errText(e) })
    }
  }, [])

  useEffect(() => {
    aliveRef.current = true
    void refreshStatus()
    const statusTimer = window.setInterval(() => void refreshStatus(), 3000)
    const clockTimer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => {
      aliveRef.current = false
      window.clearInterval(statusTimer)
      window.clearInterval(clockTimer)
    }
  }, [refreshStatus])

  useEffect(() => {
    let alive = true
    if (!pairing?.url) {
      setQr('')
      return
    }
    QRCode.toDataURL(pairing.url, { width: 520, margin: 1, color: { dark: '#0b1220', light: '#ffffff' } })
      .then((url) => {
        if (alive) setQr(url)
      })
      .catch(() => {
        if (alive) setQr('')
      })
    return () => {
      alive = false
    }
  }, [pairing?.url])

  useEffect(() => {
    if (!pairing) return
    if (new Date(pairing.expiresAt).getTime() <= now) setPairing(null)
  }, [pairing, now])

  // Keep the input in sync with the saved tunnel URL without overwriting what the user is typing on poll ticks.
  useEffect(() => {
    setCustomUrl(status?.customPublicUrl || '')
  }, [status?.customPublicUrl])

  async function saveCustomUrl(url: string | null) {
    setBusy('custom-url')
    setMsg(null)
    try {
      const res: any = await window.api.companion.setPublicUrl(url)
      if (res?.error) {
        setMsg({ tone: 'err', text: res.error })
      } else {
        setStatus(res)
        setPairing(null)
        setCustomUrl(res.customPublicUrl || '')
        setMsg({
          tone: res.customPublicUrl ? 'ok' : 'info',
          text: res.customPublicUrl
            ? 'Custom tunnel URL saved. Pairing links and phone access now use this hostname; an ngrok domain is started and watched by the app automatically.'
            : 'Custom tunnel URL cleared. Phone access uses Tailscale Serve when available.'
        })
      }
    } catch (e: any) {
      setMsg({ tone: 'err', text: errText(e) })
    } finally {
      setBusy(null)
    }
  }

  async function toggleEnabled(v: boolean) {
    setBusy('toggle')
    setMsg(null)
    try {
      const res: any = await window.api.companion.setEnabled(v)
      if (res?.error) setMsg({ tone: 'err', text: res.error })
      else {
        setStatus(res)
        if (!v) setPairing(null)
        setMsg({ tone: 'info', text: v ? 'Phone access enabled on 127.0.0.1 only. Connect through Tailscale Serve or a saved tunnel URL, then pair your phone.' : 'Phone access stopped. Paired devices keep their sessions for next time.' })
      }
    } catch (e: any) {
      setMsg({ tone: 'err', text: errText(e) })
    } finally {
      setBusy(null)
    }
  }

  async function refreshTailscale() {
    setBusy('tailscale')
    setMsg(null)
    try {
      const res: any = await window.api.companion.refreshTailscale()
      if (res?.error) setMsg({ tone: 'err', text: res.error })
      else {
        setStatus(res)
        setMsg(res.tailscale?.running ? { tone: 'ok', text: 'Tailscale is connected.' } : { tone: 'info', text: 'Tailscale is not connected yet.' })
      }
    } catch (e: any) {
      setMsg({ tone: 'err', text: errText(e) })
    } finally {
      setBusy(null)
    }
  }

  async function createPairing() {
    setBusy('pairing')
    setMsg(null)
    try {
      const res: any = await window.api.companion.createPairing()
      if (res?.error) {
        setMsg({ tone: 'err', text: res.error })
      } else {
        setPairing(res as CompanionPairing)
        void refreshStatus()
      }
    } catch (e: any) {
      setMsg({ tone: 'err', text: errText(e) })
    } finally {
      setBusy(null)
    }
  }

  async function revoke(id: string, name: string) {
    if (!window.confirm(`Revoke ${name}?\n\nThis phone loses access immediately and must be paired again.`)) return
    setBusy(`revoke:${id}`)
    setMsg(null)
    try {
      const res: any = await window.api.companion.revokeDevice(id)
      if (res?.error) setMsg({ tone: 'err', text: res.error })
      else {
        setStatus(res)
        setMsg({ tone: 'ok', text: `${name} was revoked.` })
      }
    } catch (e: any) {
      setMsg({ tone: 'err', text: errText(e) })
    } finally {
      setBusy(null)
    }
  }

  async function testPush() {
    setBusy('test-push')
    setMsg(null)
    try {
      const res: any = await window.api.companion.testPush()
      if (res?.error) setMsg({ tone: 'err', text: res.error })
      else setMsg({ tone: res.ok ? 'ok' : 'err', text: res.message || (res.ok ? 'Test notification sent.' : 'Test failed.') })
    } catch (e: any) {
      setMsg({ tone: 'err', text: errText(e) })
    } finally {
      setBusy(null)
    }
  }

  async function restartTunnel() {
    setBusy('restart-tunnel')
    setMsg(null)
    try {
      const res: any = await window.api.companion.restartTunnel()
      if (res?.error) setMsg({ tone: 'err', text: res.error })
      else {
        setStatus(res)
        setMsg({ tone: 'info', text: 'Tunnel restart requested. The watchdog will report the new state in a few seconds.' })
      }
    } catch (e: any) {
      setMsg({ tone: 'err', text: errText(e) })
    } finally {
      setBusy(null)
    }
  }

  async function copy(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(key)
      window.setTimeout(() => setCopied((c) => (c === key ? null : c)), 1600)
    } catch {
      setMsg({ tone: 'err', text: 'Could not copy to clipboard — select the text and copy it manually.' })
    }
  }

  if (!status) {
    return (
      <div className="flex items-center gap-2 py-16 text-sm text-slate-400">
        <RefreshCw size={15} className="animate-spin text-emerald-400" /> Loading phone access…
      </div>
    )
  }

  const ts = status.tailscale
  const usingCustom = status.publicUrlSource === 'custom'
  const endpointReady = status.running && !!status.publicUrl
  const activeTailscaleUrl = ts.url || (ts.dnsName ? `https://${ts.dnsName}` : undefined)
  const tunnelValue = (status.customPublicUrl || customUrl).trim()
  const tunnelCommand =
    tunnelValue && /^https:\/\/[^\s]+$/i.test(tunnelValue)
      ? `ngrok http ${status.port} --url ${tunnelValue}`
      : `ngrok http ${status.port} --url https://<your-reserved-domain>`
  const tunnel = status.tunnel
  const tunnelIsNgrok = /(^|\.)ngrok(-free)?\.(app|dev|io)$/i.test((() => { try { return new URL(status.customPublicUrl || '').hostname } catch { return '' } })())
  const tunnelLabel: Record<string, string> = {
    off: tunnelIsNgrok ? 'Waiting for phone access' : 'Not managed',
    starting: 'Starting…',
    running: tunnel.external ? 'Running · watched' : 'Running · app-managed',
    degraded: 'Degraded — probing',
    restarting: 'Restarting…',
    unavailable: 'ngrok CLI missing'
  }
  const tunnelTone: 'green' | 'red' | 'amber' | 'blue' | 'slate' =
    tunnel.state === 'running' ? 'green' : tunnel.state === 'unavailable' ? 'red' : tunnel.state === 'restarting' || tunnel.state === 'degraded' ? 'amber' : tunnel.state === 'starting' ? 'blue' : 'slate'
  const pairingActive = pairing && new Date(pairing.expiresAt).getTime() > now
  const pairingRemaining = pairing ? new Date(pairing.expiresAt).getTime() - now : 0
  const msgCls = msg?.tone === 'ok' ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-200' : msg?.tone === 'err' ? 'border-rose-400/25 bg-rose-500/10 text-rose-200' : 'border-sky-400/25 bg-sky-500/10 text-sky-200'

  const setupSteps = [
    { n: 1, label: 'Install Tailscale on this Mac and your Android phone, and sign both into the same tailnet.' },
    { n: 2, label: 'In the Tailscale admin console, enable MagicDNS and HTTPS certificates for the tailnet.' },
    { n: 3, label: 'Run the Serve command below once on this Mac. Tailscale keeps it configured across restarts.' },
    { n: 4, label: 'Connect your phone, open the link in Chrome, then install it as an app and enable notifications.' }
  ]

  return (
    <div className="space-y-4 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="max-w-2xl text-xs leading-relaxed text-slate-400">
          Keep the important signals — approvals, protective actions, cooldowns, errors — with you on your phone. The companion server listens on loopback only. Reach it privately through Tailscale Serve, or through your own HTTPS tunnel (ngrok / Cloudflare Tunnel) when Tailscale conflicts with a corporate VPN. No inbound port on your router.
        </div>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => void refreshTailscale()} disabled={busy === 'tailscale'}>
            <RefreshCw size={13} className={busy === 'tailscale' ? 'animate-spin' : ''} /> Refresh Tailscale
          </Button>
        </div>
      </div>

      {msg ? (
        <div className={`flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed ${msgCls}`}>
          <span className="min-w-0 flex-1">{msg.text}</span>
          <button onClick={() => setMsg(null)} className="shrink-0 text-[11px] opacity-70 hover:opacity-100">Dismiss</button>
        </div>
      ) : null}

      <div className="grid gap-4 xl:grid-cols-2">
        {/* Server + Tailscale */}
        <Card className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-300"><Smartphone size={18} /></div>
              <div>
                <div className="text-sm font-medium text-slate-100">Phone access</div>
                <div className="mt-0.5 text-[11px] leading-relaxed text-slate-500">Loopback-only companion server for the mobile PWA.</div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Badge tone={status.running ? 'green' : 'slate'}>{status.running ? 'Running' : 'Stopped'}</Badge>
              <Toggle checked={status.enabled} disabled={busy === 'toggle'} onChange={(v) => void toggleEnabled(v)} />
            </div>
          </div>

          {status.dev ? (
            <div className="mt-3 rounded-lg border border-sky-400/20 bg-sky-500/[0.07] px-3 py-2 text-[11px] leading-relaxed text-sky-200/85">
              DEV build: companion runs on port {status.port} against the dev database. Live trading is blocked. Tailscale Serve should point to the production app&apos;s port 4780.
            </div>
          ) : null}

          {status.running ? (
            <div className="mt-3 space-y-2">
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2.5 text-[11px]">
                <Server size={14} className="text-slate-500" />
                <span className="text-slate-400">Listening on</span>
                <code className="font-mono text-slate-200">{status.host}:{status.port}</code>
                <Badge tone="green">loopback only</Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2.5 text-[11px]">
                <Link size={14} className="text-slate-500" />
                <span className="text-slate-400">Phone endpoint</span>
                {status.publicUrl ? <code className="break-all font-mono text-emerald-200">{status.publicUrl}</code> : <span className="text-slate-500">not configured yet</span>}
                {status.publicUrlSource ? <Badge tone={usingCustom ? 'amber' : 'green'}>{usingCustom ? 'custom tunnel' : 'Tailscale Serve'}</Badge> : null}
              </div>
            </div>
          ) : (
            <div className="mt-3 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2.5 text-[11px] leading-relaxed text-slate-500">
              Turn on the toggle to start the companion server. It is off by default; nothing is reachable until you enable it.
            </div>
          )}
          {status.lastError ? (
            <div className="mt-2 flex items-start gap-2 rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-[11px] leading-relaxed text-rose-200">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" /> {status.lastError}
            </div>
          ) : null}

          <div className="mt-4 border-t border-white/[0.06] pt-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-medium text-slate-200"><Wifi size={14} className={ts.running ? 'text-emerald-400' : 'text-amber-400'} /> Tailscale</div>
              {ts.running ? <Badge tone="green">Connected</Badge> : ts.installed ? <Badge tone="amber">Not connected</Badge> : <Badge tone="slate">Not found</Badge>}
            </div>
            {usingCustom ? (
              <div className="mt-2.5 rounded-lg border border-amber-300/25 bg-amber-400/[0.07] px-3 py-2 text-[11px] leading-relaxed text-amber-100/90">
                A custom tunnel URL is active, so Tailscale is <strong>not</strong> being used for phone access. Clear the tunnel URL below to switch back to Tailscale Serve.
              </div>
            ) : null}
            {ts.running && ts.dnsName ? (
              <div className="mt-2.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2">
                  <span className="text-[11px] text-slate-500">Private phone URL</span>
                  <code className="break-all font-mono text-[11px] text-emerald-200">{activeTailscaleUrl}</code>
                </div>
                <div className="rounded-lg border border-white/[0.06] bg-black/25 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-slate-400">Run once in Terminal on this Mac</span>
                    <button onClick={() => void copy(status.serveCommand, 'serve')} className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200">
                      {copied === 'serve' ? <CheckCircle2 size={12} className="text-emerald-400" /> : <Copy size={12} />} {copied === 'serve' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <pre className="mt-1.5 overflow-x-auto rounded-md bg-black/40 px-2.5 py-2 font-mono text-[11px] text-slate-200">{status.serveCommand}</pre>
                  <div className="mt-1.5 text-[10px] leading-relaxed text-slate-500">Use <strong className="text-slate-300">Serve</strong>, not Funnel: only devices signed into your tailnet can reach it. Keep port {status.port} — the command above matches the companion server. If Terminal says <code className="font-mono">tailscale: command not found</code>, use <code className="break-all font-mono text-slate-400">/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg http://127.0.0.1:{status.port}</code>.</div>
                </div>
              </div>
            ) : (
              <div className="mt-2 flex items-start gap-2 rounded-lg border border-amber-300/20 bg-amber-400/[0.06] px-3 py-2 text-[11px] leading-relaxed text-amber-100/85">
                {ts.installed ? <WifiOff size={14} className="mt-0.5 shrink-0" /> : <AlertTriangle size={14} className="mt-0.5 shrink-0" />}
                <span>
                  {ts.installed
                    ? `Tailscale is installed but not connected on this Mac. Open Tailscale and connect, then press Refresh Tailscale.${ts.error ? ` (${ts.error})` : ''}`
                    : 'Tailscale CLI was not found. Install Tailscale on this Mac, sign in with the same account as your phone, and make sure the CLI is available. Then press Refresh Tailscale.'}
                </span>
              </div>
            )}
            <ol className="mt-3 space-y-1.5">
              {setupSteps.map((s) => (
                <li key={s.n} className="flex gap-2 text-[11px] leading-relaxed text-slate-500">
                  <span className="mt-[1px] flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-white/[0.06] text-[9px] font-semibold text-slate-300">{s.n}</span>
                  <span>{s.label}</span>
                </li>
              ))}
            </ol>
          </div>
        </Card>

        {/* Connect phone */}
        <Card className="p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200">
            <QrCode size={15} className="text-sky-400" /> Connect phone
          </div>
          {!status.running ? (
            <div className="rounded-xl border border-dashed border-white/10 bg-white/[0.015] px-4 py-6 text-center text-xs text-slate-500">Enable phone access first, then connect your phone here.</div>
          ) : !endpointReady ? (
            <div className="rounded-xl border border-dashed border-white/10 bg-white/[0.015] px-4 py-6 text-center text-xs leading-relaxed text-slate-500">
              No public HTTPS endpoint yet. Either start Tailscale on this Mac and run Serve, or save an ngrok / custom tunnel URL below. Pairing links are generated once one endpoint is available.
            </div>
          ) : pairingActive && pairing ? (
            <div className="space-y-3">
              <div className="flex flex-col items-center gap-2.5 rounded-2xl border border-white/[0.07] bg-black/20 p-4 sm:flex-row sm:items-start">
                {qr ? <img src={qr} alt="Pairing QR code" className="h-[196px] w-[196px] shrink-0 rounded-2xl bg-white p-2 shadow-lg" /> : <div className="flex h-[196px] w-[196px] shrink-0 items-center justify-center rounded-2xl bg-white/5 text-slate-500"><QrCode size={32} /></div>}
                <div className="min-w-0 flex-1 space-y-2 text-center sm:text-left">
                  <div className="text-xs font-medium text-slate-200">Scan with your Android camera, or open the link in Chrome</div>
                  <div className="flex items-center justify-center gap-2 sm:justify-start">
                    <span className="font-mono text-2xl font-bold tracking-[0.22em] text-white">{pairing.code}</span>
                    <button onClick={() => void copy(pairing.code, 'code')} className="rounded-lg p-1.5 text-slate-400 hover:bg-white/[0.06] hover:text-slate-200" title="Copy code">
                      {copied === 'code' ? <CheckCircle2 size={15} className="text-emerald-400" /> : <Copy size={15} />}
                    </button>
                  </div>
                  <div className="break-all rounded-lg border border-white/[0.06] bg-black/30 px-2.5 py-1.5 font-mono text-[10px] text-slate-400">{pairing.url}</div>
                  <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
                    <Button variant="outline" size="sm" onClick={() => void copy(pairing.url, 'link')}>
                      {copied === 'link' ? <CheckCircle2 size={13} className="text-emerald-400" /> : <Copy size={13} />} {copied === 'link' ? 'Copied' : 'Copy link'}
                    </Button>
                    <span className="text-[11px] text-amber-300/85">Expires in {fmtRemaining(pairingRemaining)}</span>
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[11px] leading-relaxed text-slate-500">The code is single-use. If it expires, generate a new one.</div>
                <Button variant="ghost" size="sm" onClick={() => void createPairing()} disabled={busy === 'pairing'}>
                  <RefreshCw size={13} className={busy === 'pairing' ? 'animate-spin' : ''} /> New code
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2 text-[11px]">
                <span className="text-slate-500">Pairing host</span>
                <code className="break-all font-mono text-slate-200">{status.publicUrl}</code>
                <Badge tone={usingCustom ? 'amber' : 'green'}>{usingCustom ? 'custom tunnel' : 'Tailscale Serve'}</Badge>
              </div>
              <div className="text-xs leading-relaxed text-slate-400">
                Generate a one-time code, scan the QR with your phone, and confirm pairing there. The phone opens this HTTPS address — install it to your home screen for notifications.
              </div>
              {usingCustom ? (
                <div className="text-[11px] leading-relaxed text-amber-200/80">
                  ngrok free tunnels may show a one-time “Visit site” warning on first open; tap through it, then pair normally.
                </div>
              ) : null}
              <Button variant="primary" onClick={() => void createPairing()} disabled={busy === 'pairing'}>
                {busy === 'pairing' ? <RefreshCw size={14} className="animate-spin" /> : <QrCode size={14} />} Generate pairing code
              </Button>
            </div>
          )}
        </Card>
      </div>

      {/* Custom tunnel (ngrok / Cloudflare) */}
      <Card className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-400/10 text-amber-300"><Link size={17} /></div>
            <div>
              <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-200">
                Custom tunnel <span className="text-[11px] font-normal text-slate-500">ngrok / Cloudflare Tunnel</span>
                <Badge tone={usingCustom ? 'amber' : 'slate'}>{usingCustom ? 'Active for phone access' : status.customPublicUrl ? 'Saved · inactive' : 'Optional'}</Badge>
              </div>
              <div className="mt-0.5 max-w-3xl text-[11px] leading-relaxed text-slate-500">
                Use this when Tailscale conflicts with a corporate VPN. This agent runs outbound-only on this Mac — no VPN interface, no router port. The saved URL becomes the pairing host and the only extra hostname the companion accepts. For an ngrok reserved domain the app supervises the agent itself (auto-start, /api/health probes, automatic restarts after crashes/idle, immediate recovery on wake). Tailscale Serve stays the more private choice when it is available.
              </div>
            </div>
          </div>
        </div>

        <div className="mt-3.5 grid gap-3 lg:grid-cols-[1.3fr_1fr]">
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-300">Custom public HTTPS URL</span>
              <span className="text-[10px] text-slate-500">https origin only · no path, query or credentials</span>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                placeholder="https://your-reserved-domain.ngrok-free.app"
                className={inputCls + ' font-mono text-xs'}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
              />
              <div className="flex shrink-0 gap-2">
                <Button variant="primary" size="sm" onClick={() => void saveCustomUrl(customUrl.trim() || null)} disabled={busy === 'custom-url'}>
                  {busy === 'custom-url' ? <RefreshCw size={13} className="animate-spin" /> : <CheckCircle2 size={13} />} Save URL
                </Button>
                {status.customPublicUrl ? (
                  <Button variant="ghost" size="sm" onClick={() => void saveCustomUrl(null)} disabled={busy === 'custom-url'}>
                    Clear
                  </Button>
                ) : null}
              </div>
            </div>
            {usingCustom ? (
              <div className="mt-2 rounded-lg border border-amber-300/25 bg-amber-400/[0.07] px-3 py-2 text-[11px] leading-relaxed text-amber-100/90">
                Phone access now uses <code className="break-all font-mono">{status.publicUrl}</code>. A custom tunnel is reachable from the public internet, so pairing, device sessions and CSRF are the access barrier — disable Phone access when you are done using it.
              </div>
            ) : status.customPublicUrl && !status.running ? (
              <div className="mt-2 text-[11px] text-slate-500">Saved tunnel URL will be used as soon as Phone access is enabled.</div>
            ) : (
              <div className="mt-2 text-[11px] leading-relaxed text-slate-500">Leave empty to use Tailscale Serve. Saving or clearing a URL invalidates any open pairing code.</div>
            )}
            {usingCustom && !ts.running ? (
              <div className="mt-2 text-[11px] leading-relaxed text-slate-500">Tailscale does not need to be connected for this tunnel path; you can quit it while keeping corporate VPN connected.</div>
            ) : null}
          </div>

          <div className="rounded-xl border border-white/[0.06] bg-black/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] font-medium text-slate-300">Tunnel supervisor</div>
              <Badge tone={tunnelTone}>{tunnelLabel[tunnel.state] || tunnel.state}</Badge>
            </div>
            <div className="mt-2 space-y-1 text-[11px] leading-relaxed text-slate-500">
              {tunnelIsNgrok ? (
                <div>
                  The app starts the ngrok agent itself when phone access is on, probes <code className="font-mono text-slate-400">/api/health</code> every 15s, and restarts automatically on crashes or failed probes. After laptop sleep/wake it probes and recovers immediately.
                </div>
              ) : (
                <div>App supervision covers saved ngrok reserved domains. For other tunnels (Cloudflare, etc.) run the agent separately and keep it pointed at port {status.port}.</div>
              )}
              {tunnel.external ? (
                <div className="mt-1 rounded-lg border border-sky-400/20 bg-sky-500/[0.07] px-2.5 py-1.5 text-[10px] leading-relaxed text-sky-200/85">
                  An ngrok agent started outside the app is serving this URL. The watchdog is monitoring it and will start its own managed agent automatically if it stops responding.
                </div>
              ) : null}
              {tunnel.managed ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 pt-1 text-[10px] text-slate-500">
                  {tunnel.pid ? <span>pid {tunnel.pid}</span> : null}
                  {tunnel.lastProbeAt ? (
                    <span>
                      last probe {timeAgo(tunnel.lastProbeAt)} · {tunnel.lastProbeOk ? (tunnel.authGatedProbe ? 'ok (auth-gated)' : 'ok') : `fail (${tunnel.lastProbeError || 'no response'})`}
                    </span>
                  ) : (
                    <span>waiting for first probe…</span>
                  )}
                  <span>restarts {tunnel.restarts}</span>
                  {tunnel.nextRestartAt ? <span>next retry {new Date(tunnel.nextRestartAt).toLocaleTimeString()}</span> : null}
                </div>
              ) : null}
              {tunnel.lastError ? (
                <div className="mt-1 rounded-lg border border-rose-400/20 bg-rose-500/[0.07] px-2.5 py-1.5 text-[10px] text-rose-200">{tunnel.lastError}</div>
              ) : null}
              {tunnel.logTail?.length ? (
                <details className="mt-1">
                  <summary className="cursor-pointer text-[10px] text-slate-500 hover:text-slate-300">Recent ngrok log</summary>
                  <pre className="mt-1 max-h-28 overflow-auto rounded-md bg-black/40 px-2 py-1.5 font-mono text-[10px] leading-relaxed text-slate-400">{tunnel.logTail.join('\n')}</pre>
                </details>
              ) : null}
              {tunnel.managed || tunnelIsNgrok ? (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void restartTunnel()}
                    disabled={busy === 'restart-tunnel' || !tunnel.managed || Boolean(tunnel.external)}
                    title={tunnel.external ? 'Stop the external ngrok process first to let the app manage it' : 'Restart the app-managed ngrok tunnel'}
                  >
                    {busy === 'restart-tunnel' ? <RefreshCw size={13} className="animate-spin" /> : <RefreshCw size={13} />} Restart tunnel
                  </Button>
                </div>
              ) : null}
            </div>
            <details className="mt-3">
              <summary className="cursor-pointer text-[10px] text-slate-500 hover:text-slate-300">ngrok setup (install + authenticate once) and manual command</summary>
              <ol className="mt-2 space-y-1.5 text-[11px] leading-relaxed text-slate-500">
                <li><strong className="text-slate-300">1.</strong> Sign in at ngrok.com → <strong className="text-slate-300">Domains</strong> (Cloud Edge) and reserve a free static domain, e.g. <code className="font-mono text-slate-400">autopilot-xxx.ngrok-free.app</code>. A custom domain also works.</li>
                <li><strong className="text-slate-300">2.</strong> Install the agent and authenticate once: <code className="font-mono text-slate-400">brew install --cask ngrok</code> then <code className="font-mono text-slate-400">ngrok config add-authtoken &lt;token&gt;</code> (token from the ngrok dashboard).</li>
                <li><strong className="text-slate-300">3.</strong> Paste the domain above, save it, and enable Phone access — the app starts and watches the tunnel for you. Manual command if you ever need it:</li>
              </ol>
              <div className="mt-2 rounded-lg border border-white/[0.06] bg-black/35 p-2">
                <div className="flex items-start justify-between gap-2">
                  <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[10px] leading-relaxed text-slate-200">{tunnelCommand}</pre>
                  <button onClick={() => void copy(tunnelCommand, 'ngrok')} className="shrink-0 rounded p-1 text-slate-400 hover:bg-white/[0.06] hover:text-slate-200" title="Copy command">
                    {copied === 'ngrok' ? <CheckCircle2 size={13} className="text-emerald-400" /> : <Copy size={13} />}
                  </button>
                </div>
              </div>
              <div className="mt-2 text-[10px] leading-relaxed text-slate-600">
                Do not run the manual command while the app-managed tunnel is running — both would try to claim the same reserved domain. Changing ngrok domains changes the PWA origin, so reinstall/re-enable notifications after switching.
              </div>
            </details>
          </div>
        </div>
      </Card>

      {/* Devices + push */}
      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-medium text-slate-200"><Smartphone size={15} className="text-emerald-400" /> Paired phones</div>
            <span className="text-[11px] text-slate-500">{status.devices.length} paired</span>
          </div>
          {status.devices.length === 0 ? (
            <EmptyState icon={<Smartphone size={20} />} title="No phones paired" sub="Generate a pairing code above, then connect from Chrome on your Android phone over Tailscale." />
          ) : (
            <div className="space-y-2">
              {status.devices.map((d) => (
                <div key={d.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-slate-100">{d.name}</span>
                      {d.pushSubscriptions > 0 ? <Badge tone="green">push · {d.pushSubscriptions}</Badge> : <Badge tone="slate">no push</Badge>}
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-500">Paired {timeAgo(d.createdAt)} · last seen {d.lastSeenAt ? timeAgo(d.lastSeenAt) : 'never'} · expires {new Date(d.expiresAt).toLocaleDateString()}</div>
                  </div>
                  <Button variant="ghost" size="sm" onClick={() => void revoke(d.id, d.name)} disabled={busy === `revoke:${d.id}`} className="text-rose-300 hover:bg-rose-500/10">
                    <Trash2 size={13} /> {busy === `revoke:${d.id}` ? 'Revoking…' : 'Revoke'}
                  </Button>
                </div>
              ))}
            </div>
          )}
          <div className="mt-3 text-[11px] leading-relaxed text-slate-500">Sessions last 30 days and can be revoked at any time. Revoking disconnects any open live stream immediately and removes push subscriptions.</div>
        </Card>

        <Card className="p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200"><BellRing size={15} className="text-amber-400" /> Push notifications</div>
          <div className="text-xs leading-relaxed text-slate-400">
            Open the installed Autopilot app on your phone → <strong className="text-slate-200">Overview → Lock-screen notifications → Enable</strong>. Then use the test below.
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2.5">
            <div className="text-[11px] text-slate-500">
              <strong className="text-slate-200">{status.pushSubscriptions}</strong> push subscription{status.pushSubscriptions === 1 ? '' : 's'} registered
            </div>
            <Button variant="outline" size="sm" onClick={() => void testPush()} disabled={busy === 'test-push' || !status.running || status.pushSubscriptions === 0}>
              {busy === 'test-push' ? <RefreshCw size={13} className="animate-spin" /> : <Send size={13} />} {busy === 'test-push' ? 'Sending…' : 'Send test notification'}
            </Button>
          </div>
          <div className="mt-3 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2.5 text-[11px] leading-relaxed text-slate-500">
            Push is used for new approval requests, protective actions / cooldowns, and bot errors — not routine stop ratchets. Notifications contain no trade amounts; tap to open the app. Approve/deny always requires the confirmation screen in the app.
          </div>
        </Card>
      </div>

      <Card className="p-4">
        <div className="mb-2.5 flex items-center gap-2 text-sm font-medium text-slate-200"><Lock size={15} className="text-violet-400" /> Security model</div>
        <div className="grid gap-2 text-[11px] leading-relaxed text-slate-500 sm:grid-cols-2">
          <div className="flex gap-2"><ShieldCheck size={13} className="mt-0.5 shrink-0 text-emerald-400" /><span><strong className="text-slate-300">Loopback only, private by default.</strong> The server listens on 127.0.0.1. Tailscale Serve keeps it tailnet-only; a custom tunnel (ngrok / Cloudflare) is publicly reachable, so use Serve when possible and turn Phone access off when not needed.</span></div>
          <div className="flex gap-2"><ShieldCheck size={13} className="mt-0.5 shrink-0 text-emerald-400" /><span><strong className="text-slate-300">Device pairing.</strong> One-time codes expire after 5 minutes; sessions use HttpOnly Secure cookies, per-device CSRF tokens, strict Host/Origin allowlists and security headers. Revocable instantly. Only the active endpoint hostname is accepted.</span></div>
          <div className="flex gap-2"><ShieldCheck size={13} className="mt-0.5 shrink-0 text-emerald-400" /><span><strong className="text-slate-300">Real-money safety.</strong> The phone can view status and approve/deny existing approvals only. The bot re-validates policy, limits, cooldown, expiry and mode before executing; each approval is locked against double execution.</span></div>
          <div className="flex gap-2"><ShieldCheck size={13} className="mt-0.5 shrink-0 text-emerald-400" /><span><strong className="text-slate-300">Not exposed.</strong> No Coinbase keys, settings, chat, cycle controls, or raw decision log are available from the phone. Push keys are stored encrypted in the macOS Keychain.</span></div>
        </div>
      </Card>
    </div>
  )
}
