import React, { useState } from 'react'
import { KeyRound, RefreshCw, ShieldCheck, Terminal, Wallet, AlertTriangle } from 'lucide-react'
import type { DashboardState } from '../../../shared/types'
import { Badge, Button, Card } from '../ui'

export default function Onboarding({ state, refresh }: { state: DashboardState; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const auth = state.auth

  async function run(label: string, fn: () => Promise<any>) {
    setBusy(label)
    setMsg(null)
    try {
      const res = await fn()
      if (res?.message) setMsg(res.message)
      await refresh()
    } catch (e: any) {
      setMsg(e?.message || String(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="flex h-full w-full items-center justify-center overflow-y-auto p-8">
      <div className="w-full max-w-3xl">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-emerald-400 to-sky-500 text-slate-950 shadow-[0_0_40px_rgba(52,211,153,0.35)]">
            <Wallet size={26} />
          </div>
          <h1 className="text-3xl font-semibold tracking-tight text-white">Connect Coinbase</h1>
          <p className="mx-auto mt-2 max-w-lg text-sm text-slate-400">
            The bot drives your Coinbase Advanced Trade account through the local <code className="rounded bg-white/10 px-1.5 py-0.5 text-xs">coinbase</code> CLI.
            Credentials stay in your OS keychain — this app never sees or stores your tokens.
          </p>
        </div>

        <Card className="p-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldCheck size={18} className="text-emerald-400" />
              <span className="font-medium text-slate-100">Authentication status</span>
            </div>
            {auth?.state === 'active' ? <Badge tone="green">Active</Badge> : <Badge tone="red">Not connected</Badge>}
          </div>

          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <div className="rounded-xl border border-white/10 bg-black/20 p-4">
              <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
                <Terminal size={16} className="text-sky-400" /> Option 1 — Device OAuth (recommended)
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                Opens a Terminal window running <code className="rounded bg-white/10 px-1 py-0.5">coinbase env live --login</code>. Sign in with Coinbase,
                enter the device code, and approve. Uses your <strong>default portfolio</strong>.
              </p>
              <Button className="mt-3 w-full" variant="primary" disabled={busy !== null} onClick={() => run('login', () => window.api.auth.openLogin())}>
                <Terminal size={15} /> {busy === 'login' ? 'Opening…' : 'Open login in Terminal'}
              </Button>
            </div>

            <div className="rounded-xl border border-white/10 bg-black/20 p-4">
              <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
                <KeyRound size={16} className="text-violet-400" /> Option 2 — CDP API key
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                Import a downloaded CDP API key JSON. Lets you scope access to a dedicated portfolio and is the right choice for headless/automated use.
              </p>
              <Button className="mt-3 w-full" variant="outline" disabled={busy !== null} onClick={() => run('key', () => window.api.auth.importKey())}>
                <KeyRound size={15} /> {busy === 'key' ? 'Importing…' : 'Import key file…'}
              </Button>
            </div>
          </div>

          {msg ? <div className="mt-4 rounded-lg border border-sky-400/20 bg-sky-500/10 px-3 py-2 text-xs text-sky-200">{msg}</div> : null}

          {auth?.state === 'active' ? (
            <div className="mt-4 space-y-2 rounded-xl border border-emerald-400/20 bg-emerald-500/[0.06] p-4 text-xs text-emerald-100/80">
              {auth.auth === 'cdp_key' ? (
                <div className="flex items-center gap-2 font-medium text-emerald-300">
                  <ShieldCheck size={15} /> Connected via CDP API key
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-2 font-medium text-emerald-300">
                    <ShieldCheck size={15} /> Connected via {auth.auth} — scopes granted
                  </div>
                  <div className="break-words font-mono text-[11px] text-emerald-200/70">{auth.granted_scope || '—'}</div>
                </>
              )}
              {auth.key_id ? <div className="break-words font-mono text-[11px] text-emerald-200/70">{auth.key_id}</div> : null}
            </div>
          ) : null}

          <div className="mt-5 flex items-center justify-between gap-3">
            <div className="flex items-start gap-2 text-[11px] leading-snug text-slate-500">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-400/70" />
              Device OAuth cannot be scoped to a separate spot portfolio and does not support authenticated order websockets. The bot polls order state.
            </div>
            <Button variant="ghost" onClick={() => refresh()} disabled={busy !== null}>
              <RefreshCw size={14} className={busy === 'recheck' ? 'animate-spin' : ''} /> Re-check connection
            </Button>
          </div>
        </Card>

        <div className="mt-4 space-y-1 text-center text-xs text-slate-500">
          <div>The bot will start in <strong className="text-slate-300">Paper mode</strong> — nothing trades live until you switch mode and approve it.</div>
        </div>
      </div>
    </div>
  )
}
