import React, { useEffect, useMemo, useState } from 'react'
import { RefreshCw, Sparkles, ArrowUpRight, AlertTriangle } from 'lucide-react'
import type { DashboardState } from '../../../shared/types'
import { Badge, Button, Card, EmptyState, fmtNum, fmtPct, fmtUsd } from '../ui'
import PriceChart from '../components/PriceChart'

function scoreTone(score: number): 'green' | 'blue' | 'amber' | 'red' {
  if (score >= 75) return 'green'
  if (score >= 60) return 'blue'
  if (score >= 45) return 'amber'
  return 'red'
}

export default function Candidates({ state, refresh }: { state: DashboardState; refresh: () => Promise<void> }) {
  const [selected, setSelected] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const candidates = state.candidates

  useEffect(() => {
    if (!selected && candidates.length) setSelected(candidates[0].product)
  }, [candidates, selected])

  const sel = useMemo(() => candidates.find((c) => c.product === selected) ?? candidates[0] ?? null, [candidates, selected])

  async function rescan() {
    setRefreshing(true)
    try {
      await window.api.bot.refreshCandidates()
      await refresh()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-slate-400">
          Deterministic screen over accessible USDC spot pairs · min vol {fmtUsd(state.settings.universe.minVolumeUsd, 0)} · max spread {state.settings.universe.maxSpreadBps} bps · min score {state.settings.policy.caps.minScore}
        </div>
        <Button variant="outline" size="sm" onClick={rescan} disabled={refreshing}>
          <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} /> {refreshing ? 'Scanning…' : 'Refresh scan'}
        </Button>
      </div>

      {candidates.length === 0 ? (
        <EmptyState
          icon={<Sparkles size={22} />}
          title="No candidates yet"
          sub="Candidates are computed on each control cycle (every few minutes) or with Refresh scan. Make sure the bot is connected and the universe filters aren't too strict."
        />
      ) : (
        <div className="grid gap-4 xl:grid-cols-12">
          <Card className="overflow-hidden xl:col-span-7">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-white/[0.06] bg-black/20 text-slate-500">
                  <tr>
                    <th className="px-3 py-2 font-medium">#</th>
                    <th className="px-3 py-2 font-medium">Product</th>
                    <th className="px-3 py-2 text-right font-medium">Score</th>
                    <th className="px-3 py-2 text-right font-medium">24h</th>
                    <th className="px-3 py-2 text-right font-medium">RSI 1h/4h/1d</th>
                    <th className="px-3 py-2 text-right font-medium">ATR 4h</th>
                    <th className="px-3 py-2 text-right font-medium">R:R</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.04]">
                  {candidates.map((c, i) => (
                    <tr
                      key={c.product}
                      onClick={() => setSelected(c.product)}
                      className={
                        'cursor-pointer transition ' + (sel?.product === c.product ? 'bg-emerald-400/[0.07]' : 'hover:bg-white/[0.03]')
                      }
                    >
                      <td className="px-3 py-2 text-slate-500">{i + 1}</td>
                      <td className="px-3 py-2">
                        <div className="font-medium text-slate-100">{c.product}</div>
                        <div className="mt-0.5 flex flex-wrap gap-1">
                          {c.flags.slice(0, 3).map((f) => (
                            <span key={f} className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-slate-400">
                              {f}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <Badge tone={scoreTone(c.score)}>{c.score}</Badge>
                      </td>
                      <td className={'px-3 py-2 text-right tabular-nums ' + (c.pct24 >= 0 ? 'text-emerald-400' : 'text-rose-400')}>{fmtPct(c.pct24, 1)}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-slate-300">
                        {c.metrics.rsi1h != null ? c.metrics.rsi1h.toFixed(0) : '—'} / {c.metrics.rsi4h != null ? c.metrics.rsi4h.toFixed(0) : '—'} / {c.metrics.rsi1d != null ? c.metrics.rsi1d.toFixed(0) : '—'}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-slate-300">{c.metrics.atrPct4h != null ? c.metrics.atrPct4h.toFixed(1) + '%' : '—'}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-slate-300">{c.proposal.riskReward.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card className="p-4 xl:col-span-5">
            {sel ? (
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-lg font-semibold text-white">{sel.product}</span>
                      <Badge tone={scoreTone(sel.score)}>score {sel.score}</Badge>
                    </div>
                    <div className="mt-0.5 text-xs text-slate-400">
                      {fmtNum(sel.price)} USDC · 24h {fmtPct(sel.pct24, 1)} · vol {fmtUsd(sel.volUsd, 0)} · spread {sel.spreadBps.toFixed(1)} bps
                    </div>
                  </div>
                  <ArrowUpRight size={18} className="text-slate-500" />
                </div>

                <PriceChart product={sel.product} />

                <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
                  <div className="rounded-lg border border-white/[0.07] bg-black/20 p-2">
                    <div className="text-slate-500">Entry (bid)</div>
                    <div className="mt-0.5 tabular-nums text-slate-100">{fmtNum(sel.proposal.entry)}</div>
                  </div>
                  <div className="rounded-lg border border-white/[0.07] bg-black/20 p-2">
                    <div className="text-slate-500">Target (+{(sel.proposal.targetNetPct).toFixed(1)}% net)</div>
                    <div className="mt-0.5 tabular-nums text-emerald-300">{fmtNum(sel.proposal.takeProfit)}</div>
                  </div>
                  <div className="rounded-lg border border-white/[0.07] bg-black/20 p-2">
                    <div className="text-slate-500">Stop / limit</div>
                    <div className="mt-0.5 tabular-nums text-rose-300">
                      {fmtNum(sel.proposal.stop)} / {fmtNum(sel.proposal.stopLimit)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-white/[0.07] bg-black/20 p-2">
                    <div className="text-slate-500">Stop risk · R:R</div>
                    <div className="mt-0.5 tabular-nums text-slate-100">
                      {sel.proposal.stopRiskPct.toFixed(1)}% · {sel.proposal.riskReward.toFixed(2)}
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
                  <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">Why</div>
                  <ul className="mt-1.5 space-y-1 text-xs text-slate-300">
                    {sel.reasons.map((r, i) => (
                      <li key={i} className="flex gap-1.5">
                        <span className="text-emerald-400">•</span>
                        <span>{r}</span>
                      </li>
                    ))}
                  </ul>
                  {sel.flags.length ? (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {sel.flags.map((f) => (
                        <Badge key={f} tone={f === 'parabolic' || f === 'overbought' || f === 'low-rr' || f === 'wide-stop' ? 'amber' : 'slate'}>
                          <AlertTriangle size={10} /> {f}
                        </Badge>
                      ))}
                    </div>
                  ) : null}
                  <div className="mt-2 text-[10px] text-slate-500">
                    Target move {sel.proposal.grossNeededPct.toFixed(2)}% gross ≈ {sel.proposal.targetNetPct.toFixed(2)}% net after maker fees; take-profit ratchets up with price.
                  </div>
                </div>
              </div>
            ) : null}
          </Card>
        </div>
      )}
    </div>
  )
}
