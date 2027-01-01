import React, { useEffect, useState } from 'react'
import { Save, RotateCcw, BrainCircuit, Shield, SlidersHorizontal, Globe, Gauge, Rocket, RefreshCw, Flame } from 'lucide-react'
import type { DashboardState, PolicyMode, Settings as SettingsT, ActionKind } from '../../../shared/types'
import { ACTION_KINDS, ACTION_LABELS } from '../../../shared/types'
import { Badge, Button, Card, Field, Toggle, fmtUsd, inputCls, tsShort } from '../ui'

type Draft = SettingsT

function NumField({
  label,
  hint,
  value,
  onChange,
  step = 1,
  min,
  max
}: {
  label: string
  hint?: string
  value: number
  onChange: (v: number) => void
  step?: number
  min?: number
  max?: number
}) {
  return (
    <Field label={label} hint={hint}>
      <input
        className={inputCls}
        type="number"
        value={Number.isFinite(value) ? value : 0}
        step={step}
        min={min}
        max={max}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </Field>
  )
}

export default function SettingsPage({ state, refresh }: { state: DashboardState; refresh: () => Promise<void> }) {
  const [draft, setDraft] = useState<Draft>(() => structuredClone(state.settings))
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [loginItem, setLoginItem] = useState<{ openAtLogin: boolean; available: boolean }>({ openAtLogin: false, available: false })
  const [loginMsg, setLoginMsg] = useState<string | null>(null)

  useEffect(() => {
    void window.api.app
      .loginItem()
      .then((v) => setLoginItem(v))
      .catch(() => {})
  }, [])

  async function toggleLoginItem(enabled: boolean) {
    setLoginMsg(null)
    try {
      const res = await window.api.app.setLoginItem(enabled)
      const fresh = await window.api.app.loginItem()
      setLoginItem(fresh)
      if (!res.ok) setLoginMsg(res.message || 'Could not update login item')
    } catch (e: any) {
      setLoginMsg(e?.message || String(e))
    }
  }

  // Keep the draft in sync when the saved settings change externally (e.g. chat patch applied)
  const savedJson = JSON.stringify(state.settings)
  useEffect(() => {
    setDraft(structuredClone(state.settings))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedJson])

  const mut = (fn: (d: Draft) => void) => setDraft((prev) => {
    const next = structuredClone(prev)
    fn(next)
    return next
  })

  async function save() {
    setSaving(true)
    setMessage(null)
    try {
      const newState = await window.api.settings.update(draft)
      if (newState?.settings) setDraft(structuredClone(newState.settings))
      await refresh()
      setMessage('Settings saved')
    } catch (e: any) {
      setMessage(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  async function syncPaper() {
    if (state.settings.mode !== 'paper') {
      setMessage('Switch to Paper mode and save first, then resync.')
      return
    }
    const ok = window.confirm(
      'Resync paper account with production portfolio?\n\nThis replaces the paper cash and positions with your real USDC + crypto holdings (adopting live stop/TP levels) and resets today’s paper baseline. No real orders are placed.'
    )
    if (!ok) return
    setSyncing(true)
    setMessage(null)
    try {
      const res = await window.api.bot.syncPaper()
      if (res?.state?.settings) setDraft(structuredClone(res.state.settings))
      setMessage(res?.message || 'Paper account resynced')
      await refresh()
    } catch (e: any) {
      setMessage(e?.message || String(e))
    } finally {
      setSyncing(false)
    }
  }

  function setMode(mode: Draft['mode']) {
    if (mode === state.settings.mode) return
    if (mode === 'live' && !state.bot.liveAllowed) {
      setMessage('Live mode is disabled in dev builds so it can never trade alongside production.')
      return
    }
    if (mode === 'live') {
      const ok = window.confirm(
        'Switch to LIVE trading?\n\nOrders will be placed on your real Coinbase account when policy allows (auto) or after you approve. Protective stops still rest on Coinbase. Start small.'
      )
      if (!ok) return
    }
    mut((d) => {
      d.mode = mode
    })
  }

  const caps = draft.policy.caps
  const matrix = draft.policy.matrix
  const equity = state.day?.equity ?? 0
  const riskyBucketUsdc = (equity * Math.max(0, Number(caps.highVolSharePct) || 0)) / 100
  const maxSlots = Math.max(1, Math.floor(Number(caps.maxPositions) || 1))
  const newPositionCapUsdc = Math.max(0, equity - riskyBucketUsdc) / maxSlots
  const maxPositionValueUsdc = (equity * Math.max(0, Number(caps.maxPositionPct) || 0)) / 100
  const riskyDeployed = state.positions.filter((p) => p.sleeve === 'highVol').reduce((s, p) => s + (p.marketValue || 0), 0)
  const riskyFree = Math.max(0, riskyBucketUsdc - riskyDeployed)
  const riskyUsedPct = riskyBucketUsdc > 0 ? Math.min(100, (riskyDeployed / riskyBucketUsdc) * 100) : 0

  const modeTone = (m: PolicyMode) => (m === 'auto' ? 'text-emerald-300' : m === 'approval' ? 'text-amber-300' : 'text-rose-300')

  return (
    <div className="space-y-4 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-slate-400">Changes apply on save. Risk limits, the policy matrix and mode are yours to decide — the bot never bypasses them.</div>
        <div className="flex items-center gap-2">
          {message ? <span className="text-xs text-emerald-300">{message}</span> : null}
          <Button variant="ghost" size="sm" onClick={() => { setDraft(structuredClone(state.settings)); setMessage(null) }}>
            <RotateCcw size={13} /> Reload
          </Button>
          <Button variant="success" size="sm" disabled={saving} onClick={save}>
            <Save size={14} /> {saving ? 'Saving…' : 'Save settings'}
          </Button>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        {/* Goal & cadence */}
        <Card className="p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200">
            <Gauge size={15} className="text-emerald-400" /> Goal & cadence
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Daily goal type">
              <div className="flex rounded-lg border border-white/10 bg-black/20 p-0.5">
                {(['pct', 'amount'] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => mut((d) => { d.goalType = t })}
                    className={'flex-1 rounded-md px-2 py-1.5 text-xs font-medium transition ' + (draft.goalType === t ? 'bg-white/10 text-white' : 'text-slate-400 hover:text-slate-200')}
                  >
                    {t === 'pct' ? '% of equity' : 'USDC amount'}
                  </button>
                ))}
              </div>
            </Field>
            <NumField
              label={draft.goalType === 'pct' ? 'Daily goal (%)' : 'Daily goal (USDC)'}
              hint="net of fees"
              value={draft.goalValue}
              step={draft.goalType === 'pct' ? 0.5 : 1}
              min={0}
              onChange={(v) => mut((d) => { d.goalValue = v })}
            />
            <NumField label="Control cycle (minutes)" hint="5 by default" value={draft.cycleMinutes} step={1} min={1} max={120} onChange={(v) => mut((d) => { d.cycleMinutes = v })} />
            <NumField label="Monitor interval (seconds)" hint="marks, fills, paper TP/SL" value={draft.monitorSeconds} step={5} min={10} max={600} onChange={(v) => mut((d) => { d.monitorSeconds = v })} />
          </div>
          <div className="mt-3 rounded-lg border border-white/[0.06] bg-black/20 p-3 text-[11px] leading-relaxed text-slate-500">
            Day rolls over at <strong className="text-slate-300">00:00 UTC</strong>. P&L is mark-to-market: <strong className="text-slate-300">realized + unrealized − fees</strong>. When the goal is hit, overdrive tightens the trail and halves new-entry size while protecting an equity floor.
          </div>
        </Card>

        {/* Mode */}
        <Card className="p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200">
            <Rocket size={15} className="text-sky-400" /> Trading mode
          </div>
          <div className="flex rounded-lg border border-white/10 bg-black/20 p-0.75">
            {(['paper', 'dryrun', 'live'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                disabled={m === 'live' && !state.bot.liveAllowed}
                title={m === 'live' && !state.bot.liveAllowed ? 'Live trading is disabled in dev builds' : undefined}
                className={
                  'flex-1 rounded-md px-2 py-2 text-[11px] font-semibold uppercase tracking-wide transition ' +
                  (draft.mode === m
                    ? m === 'live'
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : m === 'dryrun'
                        ? 'bg-sky-500/20 text-sky-300'
                        : 'bg-amber-500/15 text-amber-300'
                    : 'text-slate-500 hover:text-slate-300') +
                  (m === 'live' && !state.bot.liveAllowed ? ' cursor-not-allowed opacity-30' : '')
                }
              >
                {m === 'paper' ? 'Paper' : m === 'dryrun' ? 'Dry-run' : 'Live'}
              </button>
            ))}
          </div>
          {!state.bot.liveAllowed ? (
            <div className="mt-2 rounded-lg border border-amber-300/20 bg-amber-400/[0.06] px-2.5 py-1.5 text-[10px] leading-relaxed text-amber-200/80">
              DEV build · live trading is blocked and this instance uses its own database, so it cannot conflict with the installed production app.
            </div>
          ) : null}
          <div className="mt-3 text-[11px] leading-relaxed text-slate-500">
            {draft.mode === 'paper'
              ? 'Paper mode uses live market data and simulated fills on a simulated account (buy at limit, sell at bid/TP/SL with fee modelling). No real orders are sent. Resync it from your production portfolio below.'
              : draft.mode === 'dryrun'
                ? 'Dry-run (production): reads your real Coinbase portfolio, balances, orders and live market data, runs the full scan/strategy/risk pipeline and shows approvals — but executes no action (no orders, no cancels).'
                : 'Live mode sends real orders through the Coinbase CLI when the policy allows, and queues the rest for your approval. Resting stop orders remain on Coinbase even if the app closes.'}
          </div>
          <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2">
            <div className="text-[11px] leading-snug text-slate-400">
              Paper account → mirror your real portfolio (USDC + positions, live stops/TPs, today’s baseline reset)
            </div>
            <Button variant="outline" size="sm" onClick={syncPaper} disabled={syncing || state.settings.mode !== 'paper'}>
              <RefreshCw size={13} className={syncing ? 'animate-spin' : ''} /> {syncing ? 'Syncing…' : 'Resync with production'}
            </Button>
          </div>
          <div className="mt-3 flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2 text-xs">
            <span className="text-slate-400">Kill switch (blocks all new bot actions)</span>
            <Toggle checked={draft.killSwitch} onChange={(v) => mut((d) => { d.killSwitch = v })} />
          </div>
          <div className="mt-2 flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2 text-xs">
            <span className="text-slate-400">Show today’s P&amp;L in the menu bar</span>
            <Toggle checked={draft.showMenuBarPnl} onChange={(v) => mut((d) => { d.showMenuBarPnl = v })} />
          </div>
          <div className="mt-2 flex items-center justify-between gap-3 rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2 text-xs">
            <span className="text-slate-400">
              Start at login (stays in menu bar, no window)
              {!loginItem.available ? <span className="ml-1 text-[10px] text-slate-500">— installed app only</span> : null}
            </span>
            <Toggle checked={loginItem.openAtLogin} disabled={!loginItem.available} onChange={(v) => void toggleLoginItem(v)} />
          </div>
          {loginMsg ? <div className="mt-1.5 text-[10px] text-rose-300">{loginMsg}</div> : null}
          <div className="mt-2 text-[10px] leading-snug text-slate-500">
            Closing the window keeps the bot running in the menu bar. Left-click the menu-bar icon for goals &amp; P&amp;L; right-click for Cooldown, Kill switch and Quit.
          </div>
          <div className="mt-3 flex items-center gap-2 text-[11px] text-slate-500">
            <Shield size={13} className="text-amber-400/80" /> Current fee tier: maker {(state.fees.maker * 100).toFixed(2)}% · taker {(state.fees.taker * 100).toFixed(2)}%
          </div>
        </Card>

        {/* Universe */}
        <Card className="p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200">
            <Globe size={15} className="text-cyan-400" /> Universe & liquidity filters
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2 text-xs">
              <span className="text-slate-300">Include majors (BTC/ETH/SOL)</span>
              <Toggle checked={draft.universe.includeMajors} onChange={(v) => mut((d) => { d.universe.includeMajors = v })} />
            </div>
            <div className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2 text-xs">
              <span className="text-slate-300">Exclude stablecoins</span>
              <Toggle checked={draft.universe.excludeStablecoins} onChange={(v) => mut((d) => { d.universe.excludeStablecoins = v })} />
            </div>
            <NumField label="Min 24h volume (USDC)" value={draft.universe.minVolumeUsd} step={100000} min={0} onChange={(v) => mut((d) => { d.universe.minVolumeUsd = v })} />
            <NumField label="Max spread (bps)" value={draft.universe.maxSpreadBps} step={1} min={1} onChange={(v) => mut((d) => { d.universe.maxSpreadBps = v })} />
          </div>
          <div className="mt-3 text-[11px] text-slate-500">Spot USDC pairs only. Candidates are re-scanned each control cycle.</div>
        </Card>

        {/* LLM */}
        <Card className="p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200">
            <BrainCircuit size={15} className="text-violet-400" /> LLM assistant (opencode-go)
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2 text-xs">
              <span className="text-slate-300">Enable LLM calls</span>
              <Toggle checked={draft.llm.enabled} onChange={(v) => mut((d) => { d.llm.enabled = v })} />
            </div>
            <div className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2 text-xs">
              <span className="text-slate-300">Classifier on approvals</span>
              <Toggle checked={draft.llm.classifyEnabled} onChange={(v) => mut((d) => { d.llm.classifyEnabled = v })} />
            </div>
            <Field label="Model (provider/model)" hint="opencode run --model">
              <input className={inputCls} value={draft.llm.model} onChange={(e) => mut((d) => { d.llm.model = e.target.value })} />
            </Field>
          </div>
          <div className="mt-3 grid grid-cols-3 gap-2 text-[11px]">
            <div className="rounded-lg border border-white/[0.06] bg-black/20 p-2.5">
              <div className="text-slate-500">Calls today</div>
              <div className="mt-0.5 text-base font-semibold tabular-nums text-slate-100">{state.bot.llm.callsToday}</div>
            </div>
            <div className="rounded-lg border border-white/[0.06] bg-black/20 p-2.5">
              <div className="text-slate-500">Tokens today</div>
              <div className="mt-0.5 text-base font-semibold tabular-nums text-slate-100">{(state.bot.llm.promptTokensToday + state.bot.llm.completionTokensToday).toLocaleString()}</div>
            </div>
            <div className="rounded-lg border border-white/[0.06] bg-black/20 p-2.5">
              <div className="text-slate-500">Cost today</div>
              <div className="mt-0.5 text-base font-semibold tabular-nums text-slate-100">${state.bot.llm.costTodayUsd.toFixed(4)}</div>
            </div>
          </div>
          {state.llmUsage.length ? (
            <div className="mt-3 max-h-28 overflow-y-auto rounded-lg border border-white/[0.06] bg-black/20 p-2 text-[10px]">
              <table className="w-full text-left">
                <thead className="text-slate-500">
                  <tr>
                    <th className="pb-1 font-medium">When</th>
                    <th className="pb-1 font-medium">Purpose</th>
                    <th className="pb-1 text-right font-medium">In / Out</th>
                    <th className="pb-1 text-right font-medium">Cost</th>
                  </tr>
                </thead>
                <tbody className="text-slate-400">
                  {state.llmUsage.slice(0, 10).map((u, i) => (
                    <tr key={i}>
                      <td className="py-0.5 pr-2">{tsShort(u.ts)}</td>
                      <td className="py-0.5 pr-2">{u.purpose}</td>
                      <td className="py-0.5 pr-2 text-right tabular-nums">{u.promptTokens} / {u.completionTokens}</td>
                      <td className="py-0.5 text-right tabular-nums">${u.costUsd.toFixed(4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </Card>
      </div>

      {/* Policy matrix */}
      <Card className="p-4">
        <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200">
          <SlidersHorizontal size={15} className="text-amber-400" /> Autonomy — what can happen without your approval
        </div>
        <div className="mb-3 text-[11px] text-slate-500">
          <span className="text-emerald-300">auto</span> = the bot does it immediately within guardrails · <span className="text-amber-300">approval</span> = waits in the Approvals inbox · <span className="text-rose-300">forbidden</span> = never.
        </div>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {ACTION_KINDS.map((k: ActionKind) => (
            <div key={k} className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2">
              <div className="min-w-0">
                <div className="truncate text-xs font-medium text-slate-200">{ACTION_LABELS[k]}</div>
                <div className="truncate font-mono text-[10px] text-slate-500">{k}</div>
              </div>
              <select
                value={matrix[k]}
                onChange={(e) => mut((d) => { d.policy.matrix[k] = e.target.value as PolicyMode })}
                className={'rounded-lg border border-white/10 bg-black/50 px-2 py-1 text-xs outline-none ' + modeTone(matrix[k])}
              >
                <option value="auto">auto</option>
                <option value="approval">approval</option>
                <option value="forbidden">forbidden</option>
              </select>
            </div>
          ))}
        </div>
      </Card>

      {/* Risk caps */}
      <Card className="p-4">
        <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200">
          <Shield size={15} className="text-rose-400" /> Risk caps
        </div>
        <div className="grid gap-3 sm:grid-cols-3 xl:grid-cols-4">
          <NumField label="Max open positions" value={caps.maxPositions} step={1} min={1} max={20} onChange={(v) => mut((d) => { d.policy.caps.maxPositions = v })} />
          <NumField label="Max % of equity per position" hint="cap after widening a winner" value={caps.maxPositionPct} step={5} min={1} max={100} onChange={(v) => mut((d) => { d.policy.caps.maxPositionPct = v })} />
          <NumField label="Daily loss breaker (%)" hint="exit all to USDC + cooldown" value={caps.dailyLossPct} step={0.5} min={0.1} onChange={(v) => mut((d) => { d.policy.caps.dailyLossPct = v })} />
          <NumField label="Breaker / floor cooldown (min)" hint="after daily breaker or overdrive floor · 0 = off" value={caps.cooldownMinutes} step={5} min={0} onChange={(v) => mut((d) => { d.policy.caps.cooldownMinutes = v })} />
          <NumField label="Max order size (USDC)" hint="0 = no cap" value={caps.maxOrderUsdc} step={1} min={0} onChange={(v) => mut((d) => { d.policy.caps.maxOrderUsdc = v })} />
          <NumField label="Auto-entry max (USDC)" hint="0 = unused" value={caps.autoEntryMaxUsdc} step={1} min={0} onChange={(v) => mut((d) => { d.policy.caps.autoEntryMaxUsdc = v })} />
          <NumField label="Min candidate score" value={caps.minScore} step={1} min={0} max={100} onChange={(v) => mut((d) => { d.policy.caps.minScore = v })} />
          <NumField label="Min reward:risk" hint="against ATR-based target" value={caps.minRiskReward} step={0.1} min={0} onChange={(v) => mut((d) => { d.policy.caps.minRiskReward = v })} />
          <NumField label="TP ATR(4h) multiple" hint="target = entry + x × ATR(4h)" value={caps.tpAtrMult} step={0.1} min={0.25} max={10} onChange={(v) => mut((d) => { d.policy.caps.tpAtrMult = v })} />
          <NumField label="TP trail (%)" hint="take-profit ratchets up · 0 = off" value={Number((caps.tpTrailPct * 100).toFixed(3))} step={0.25} min={0} max={50} onChange={(v) => mut((d) => { d.policy.caps.tpTrailPct = v / 100 })} />
          <NumField label="ATR trail multiple" hint="trail = x × ATR(1h), clamped below" value={caps.trailAtrMult} step={0.1} min={0.1} max={10} onChange={(v) => mut((d) => { d.policy.caps.trailAtrMult = v })} />
          <NumField label="Trail min (%)" hint="floor for ATR trail" value={Number((caps.trailMinPct * 100).toFixed(3))} step={0.25} min={0.5} max={50} onChange={(v) => mut((d) => { d.policy.caps.trailMinPct = v / 100 })} />
          <NumField label="Trail max (%)" hint="cap for ATR trail" value={Number((caps.trailMaxPct * 100).toFixed(3))} step={0.25} min={0.5} max={50} onChange={(v) => mut((d) => { d.policy.caps.trailMaxPct = v / 100 })} />
          <NumField label="Swing trail multiple" hint="trail = x × avg |30s move|" value={caps.swingTrailMult} step={0.1} min={0.5} max={10} onChange={(v) => mut((d) => { d.policy.caps.swingTrailMult = v })} />
          <NumField label="Swing trail min (%)" hint="floor for swing trail" value={Number((caps.swingTrailMinPct * 100).toFixed(3))} step={0.1} min={0.1} max={50} onChange={(v) => mut((d) => { d.policy.caps.swingTrailMinPct = v / 100 })} />
          <NumField label="Swing trail max (%)" hint="cap for swing trail" value={Number((caps.swingTrailMaxPct * 100).toFixed(3))} step={0.25} min={0.5} max={50} onChange={(v) => mut((d) => { d.policy.caps.swingTrailMaxPct = v / 100 })} />
          <NumField label="Fallback trail (%)" hint="used only if ATR(1h) is unavailable" value={Number((caps.trailPct * 100).toFixed(3))} step={0.5} min={0.5} max={50} onChange={(v) => mut((d) => { d.policy.caps.trailPct = v / 100 })} />
          <NumField label="Trail min step (%)" value={Number((caps.trailMinStepPct * 100).toFixed(3))} step={0.25} min={0.1} max={50} onChange={(v) => mut((d) => { d.policy.caps.trailMinStepPct = v / 100 })} />
          <NumField label="Trail throttle (seconds)" value={caps.trailThrottleSec} step={5} min={0} onChange={(v) => mut((d) => { d.policy.caps.trailThrottleSec = v })} />
          <NumField label="Stop limit gap (%)" hint="limit below stop trigger" value={Number((caps.limitGapPct * 100).toFixed(3))} step={0.25} min={0} max={50} onChange={(v) => mut((d) => { d.policy.caps.limitGapPct = v / 100 })} />
          <NumField
            label="Cancel unfilled entry after (min)"
            hint="0 = never · checked every monitor tick (30s)"
            value={Number(caps.entryOrderTtlMinutes ?? 2)}
            step={0.5}
            min={0}
            max={60}
            onChange={(v) => mut((d) => { d.policy.caps.entryOrderTtlMinutes = Math.max(0, Number(v) || 0) })}
          />
          <div>
            <div className="mb-1 text-xs font-medium text-slate-300">Entry pricing</div>
            <select
              value={caps.entryPriceMode || 'nearAsk'}
              onChange={(e) => mut((d) => { d.policy.caps.entryPriceMode = e.target.value as 'bid' | 'nearAsk' })}
              className="w-full rounded-lg border border-white/10 bg-black/50 px-2 py-1.5 text-xs text-slate-100 outline-none"
            >
              <option value="nearAsk">Near ask (post-only, faster fill)</option>
              <option value="bid">Best bid (passive)</option>
            </select>
            <div className="mt-1 text-[10px] text-slate-500">nearAsk = one tick below best ask, still maker/post-only; never crosses the spread.</div>
          </div>
        </div>
        <div className="mt-3 text-[11px] leading-relaxed text-slate-500">
          Cooldown pauses <strong className="text-slate-300">new entries/adds only</strong> after the daily loss breaker or overdrive floor breach — ordinary stop-loss fills no longer lock the bot out. Each product is paused individually while its own price is below its 1h EMA50 (per-product risk-off) and resumes automatically when it reclaims it — other products can still enter.
          New positions are sized to <strong className="text-slate-300">(equity − risky bucket) ÷ max open positions</strong> (currently about {fmtUsd(newPositionCapUsdc)}), not the full {caps.maxPositionPct}% cap. A winning position (in profit and with its mark rising over the last 3 cycles) can add one slot-sized chunk per cycle up to <strong className="text-slate-300">{caps.maxPositionPct}% of equity</strong> ({fmtUsd(maxPositionValueUsdc)}).
          The entry target is independent of the daily goal: <strong className="text-slate-300">{caps.tpAtrMult}× ATR(4h)</strong>, gated at R:R ≥ {caps.minRiskReward}; the take-profit then ratchets up with price, staying {Number((caps.tpTrailPct * 100).toFixed(2))}% above the mark{caps.tpTrailPct > 0 ? '' : ' (off)'}.
          The trailing stop tracks <strong className="text-slate-300">{caps.trailAtrMult}× ATR(1h)</strong>, clamped to {Number((caps.trailMinPct * 100).toFixed(1))}%–{Number((caps.trailMaxPct * 100).toFixed(1))}% below the high-water mark; on live positions it is tightened to the <strong className="text-slate-300">{caps.swingTrailMult}× average 30s swing</strong> ({Number((caps.swingTrailMinPct * 100).toFixed(2))}%–{Number((caps.swingTrailMaxPct * 100).toFixed(2))}%) measured over the last 10 minutes and checked every monitor tick (30s). Once it would move above entry it locks at least the fee-inclusive break-even price.
          Aggressive, lower-R:R setups are handled separately by the risky equity bucket below.
        </div>
      </Card>

      {/* Risky equity bucket */}
      <Card className="p-4">
        <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200">
          <Flame size={15} className="text-orange-400" /> Risky equity bucket
        </div>
        <div className="mb-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-lg border border-white/[0.06] bg-black/20 p-2.5">
            <div className="text-[10px] uppercase tracking-wide text-slate-500">Bucket size</div>
            <div className="mt-0.5 text-sm font-semibold tabular-nums text-slate-100">{fmtUsd(riskyBucketUsdc)}</div>
            <div className="text-[10px] text-slate-500">{caps.highVolSharePct}% of {fmtUsd(equity)} equity</div>
          </div>
          <div className="rounded-lg border border-white/[0.06] bg-black/20 p-2.5">
            <div className="text-[10px] uppercase tracking-wide text-slate-500">Deployed in bucket</div>
            <div className="mt-0.5 text-sm font-semibold tabular-nums text-amber-200">{fmtUsd(riskyDeployed)}</div>
            <div className="text-[10px] text-slate-500">{state.sleeveRisk.highVolCount} open risky position(s)</div>
          </div>
          <div className="rounded-lg border border-white/[0.06] bg-black/20 p-2.5">
            <div className="text-[10px] uppercase tracking-wide text-slate-500">Free bucket</div>
            <div className="mt-0.5 text-sm font-semibold tabular-nums text-emerald-300">{fmtUsd(riskyFree)}</div>
            <div className="text-[10px] text-slate-500">available for new risky entries</div>
          </div>
          <div className="rounded-lg border border-white/[0.06] bg-black/20 p-2.5">
            <div className="text-[10px] uppercase tracking-wide text-slate-500">Weighted stop-risk</div>
            <div className="mt-0.5 text-sm font-semibold tabular-nums text-orange-200">
              {fmtUsd(state.sleeveRisk.highVolRiskUsdc)} / {fmtUsd(state.sleeveRisk.highVolRiskBudgetUsdc)}
            </div>
            <div className="text-[10px] text-slate-500">
              budget from {state.sleeveRisk.regularCount} normal position(s) · {fmtUsd(state.sleeveRisk.highVolRiskRemainingUsdc)} free
            </div>
          </div>
        </div>
        <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
          <div className="h-full rounded-full bg-gradient-to-r from-amber-400 to-rose-400 transition-all" style={{ width: `${riskyUsedPct}%` }} />
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <NumField label="Bucket size (% of equity)" hint="0 = off" value={caps.highVolSharePct} step={1} min={0} max={100} onChange={(v) => mut((d) => { d.policy.caps.highVolSharePct = v })} />
          <NumField label="Min R:R" hint="gate inside the bucket" value={caps.highVolMinRR} step={0.05} min={0} max={5} onChange={(v) => mut((d) => { d.policy.caps.highVolMinRR = v })} />
          <NumField label="Min ATR(4h) (%)" value={caps.highVolAtrPct} step={0.25} min={0.1} max={50} onChange={(v) => mut((d) => { d.policy.caps.highVolAtrPct = v })} />
          <NumField label="Min candidate score" value={caps.highVolScoreMin} step={1} min={0} max={100} onChange={(v) => mut((d) => { d.policy.caps.highVolScoreMin = v })} />
        </div>
        <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2">
          <div>
            <div className="text-xs font-medium text-slate-200">Auto-approve new orders from this bucket</div>
            <div className="mt-0.5 text-[10px] leading-relaxed text-slate-500">
              When “Open new position” is set to <span className="text-amber-300">approval</span>, new entries routed through this bucket execute without waiting in Approvals. They still cannot exceed the bucket, max positions, cooldown, per-product 1h EMA50 risk-off gate or order caps; “forbidden” always stays forbidden.
              {caps.highVolAutoApprove !== true ? <span className="text-amber-300"> Currently OFF — risky entries wait for approval until you enable this.</span> : null}
            </div>
          </div>
          <Toggle checked={caps.highVolAutoApprove === true} onChange={(v) => mut((d) => { d.policy.caps.highVolAutoApprove = v })} />
        </div>
        <div className="mt-3 text-[11px] leading-relaxed text-slate-500">
          This bucket is a capped slice of equity allowed to take more aggressive, lower-R:R high-volatility setups.
          {caps.highVolSharePct > 0
            ? ` Up to ${caps.highVolSharePct}% of equity (${fmtUsd(riskyBucketUsdc)}) may go to candidates scoring ≥ ${caps.highVolScoreMin} with ATR(4h) ≥ ${caps.highVolAtrPct}% and R:R ≥ ${caps.highVolMinRR}.`
            : ' Currently off (0% of equity).'}
          {' '}Risk weight: the bucket’s combined stop-loss risk may never exceed the combined stop-loss risk of open normal R:R positions (a position’s weight is its stop risk). More/larger normal positions unlock more risky risk budget; with no normal positions, risky entries are blocked. Bucket positions stay grouped under “High-risk equity” on the Positions page with the same trailing stop, take-profit and exit protection.
        </div>
      </Card>

      {/* Overdrive */}
      <Card className="p-4">
        <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200">
          <Rocket size={15} className="text-violet-400" /> Overdrive (after the daily goal is reached)
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <NumField label="Trail factor (× normal trail)" value={draft.policy.overdrive.trailFactor} step={0.1} min={0.1} max={1} onChange={(v) => mut((d) => { d.policy.overdrive.trailFactor = v })} />
          <NumField label="New-entry size factor" value={draft.policy.overdrive.sizeFactor} step={0.1} min={0} max={1} onChange={(v) => mut((d) => { d.policy.overdrive.sizeFactor = v })} />
          <NumField label="Floor slippage cushion (%)" hint="extra early-trigger buffer on position value" value={Number((draft.policy.overdrive.floorCushionPct * 100).toFixed(3))} step={0.05} min={0} max={5} onChange={(v) => mut((d) => { d.policy.overdrive.floorCushionPct = v / 100 })} />
          <div className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2 text-xs">
            <span className="text-slate-300">Protect equity floor (goal + sell fee + cushion)</span>
            <Toggle checked={draft.policy.overdrive.floorEnabled} onChange={(v) => mut((d) => { d.policy.overdrive.floorEnabled = v })} />
          </div>
        </div>
        <div className="mt-3 text-[11px] leading-relaxed text-slate-500">
          Once the day hits its goal, the bot keeps trading with a tighter trail (×{draft.policy.overdrive.trailFactor}) and smaller new entries (×{draft.policy.overdrive.sizeFactor}).
          {draft.policy.overdrive.floorEnabled
            ? ` Floor = day’s goal target + estimated taker fee + ${Number((draft.policy.overdrive.floorCushionPct * 100).toFixed(2))}% slippage cushion on open position value. It is checked every monitor tick; if equity falls below it, the bot exits tradable positions to USDC and halts new entries for the rest of the UTC day.`
            : ' No equity floor protection.'}
        </div>
      </Card>
    </div>
  )
}
