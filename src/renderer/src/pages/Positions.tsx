import React, { useEffect, useState } from 'react'
import { ShieldAlert, TrendingUp, TrendingDown, X, Layers, Flame } from 'lucide-react'
import type { DashboardState, PositionView } from '../../../shared/types'
import { stopRiskUsdc } from '../../../shared/positions'
import { Badge, Card, EmptyState, Progress, Toggle, fmtNum, fmtPct, fmtToken, fmtUsd, timeAgo } from '../ui'
import PriceChart from '../components/PriceChart'

export default function Positions({ state, refresh }: { state: DashboardState; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [excludeBusy, setExcludeBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [chartProduct, setChartProduct] = useState<string | null>(null)

  useEffect(() => {
    if (!chartProduct) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setChartProduct(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [chartProduct])

  const chartPos = chartProduct ? state.positions.find((p) => p.product === chartProduct) ?? null : null

  async function toggleExcluded(p: PositionView, excluded: boolean) {
    setExcludeBusy(p.product)
    setMsg(null)
    try {
      await window.api.positions.setExcluded(p.product, excluded)
      await refresh()
    } catch (e: any) {
      setMsg(e?.message || String(e))
    } finally {
      setExcludeBusy(null)
    }
  }
  const totalEquity =
    state.day?.equity ??
    state.positions.reduce((s, p) => s + p.marketValue, 0) + state.usdc.available + state.usdc.hold

  async function closePosition(product: string) {
    if (!window.confirm(`Close ${product}? This cancels its protective orders and market-sells the position (or routes it to Approvals depending on your policy).`)) return
    setBusy(product)
    setMsg(null)
    try {
      const res = await window.api.positions.close(product)
      setMsg(res.result.message)
      await refresh()
    } catch (e: any) {
      setMsg(e?.message || String(e))
    } finally {
      setBusy(null)
    }
  }

  const sr = state.sleeveRisk
  const normal = state.positions.filter((p) => p.sleeve !== 'highVol')
  const risky = state.positions.filter((p) => p.sleeve === 'highVol')

  const renderCard = (p: PositionView) => {
    const up = (p.unrealized ?? 0) >= 0
    const sharePct = totalEquity > 0 ? (p.marketValue / totalEquity) * 100 : 0
    const risk = stopRiskUsdc(p, {
      exitFeeRate: state.fees.taker,
      limitGapPct: state.settings.policy.caps.limitGapPct
    })
    const isRisky = p.sleeve === 'highVol'
    return (
      <Card
        key={p.product}
        onClick={() => setChartProduct(p.product)}
        title="Click for chart with buy/sell markers"
        className={'relative flex cursor-pointer flex-col p-3 transition hover:border-white/20 ' + (isRisky ? 'border-orange-400/20' : '')}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold tracking-tight text-white" title={p.product}>
              {p.product}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1">
              <Badge tone="slate" className="px-1.5 py-0 text-[9px]">
                {p.base}
              </Badge>
              {isRisky ? (
                <Badge tone="amber" className="px-1.5 py-0 text-[9px]">
                  risky
                </Badge>
              ) : null}
              {p.tradable === false ? (
                <span title="Not in the Coinbase CLI products list — manage it in the Coinbase app">
                  <Badge tone="red" className="px-1.5 py-0 text-[9px]">
                    manual only
                  </Badge>
                </span>
              ) : null}
              {p.excluded ? (
                <span title="Excluded from bot trading: no auto exits, stops, ratchets or entries">
                  <Badge tone="amber" className="px-1.5 py-0 text-[9px]">
                    bot off
                  </Badge>
                </span>
              ) : null}
            </div>
            <div className="mt-0.5 truncate text-[10px] tabular-nums text-slate-500">
              Qty {fmtToken(p.qty)} · avail {fmtToken(p.available)}
            </div>
          </div>
          <button
            title={p.tradable === false ? 'Not tradable via Coinbase CLI — manage manually in Coinbase' : busy === p.product ? 'Closing…' : `Close ${p.product}`}
            disabled={busy === p.product || state.settings.killSwitch || p.tradable === false}
            onClick={(e) => {
              e.stopPropagation()
              void closePosition(p.product)
            }}
            className="rounded-md border border-rose-400/20 bg-rose-500/10 p-1 text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-30"
          >
            <X size={12} />
          </button>
        </div>

        <div className="mt-2 flex items-end justify-between gap-2">
          <div>
            <div className="text-[9px] uppercase tracking-widest text-slate-500">Market value</div>
            <div className="text-base font-semibold leading-tight tabular-nums text-slate-100">{fmtUsd(p.marketValue)}</div>
          </div>
          <div className="text-right">
            <div className={'flex items-center justify-end gap-0.5 text-xs font-semibold tabular-nums ' + (up ? 'text-emerald-400' : 'text-rose-400')}>
              {up ? <TrendingUp size={12} /> : <TrendingDown size={12} />}
              {p.unrealized == null ? '—' : (up ? '+' : '') + fmtUsd(p.unrealized)}
            </div>
            <div className="text-[10px] tabular-nums text-slate-400">{p.unrealizedPct == null ? '' : fmtPct(p.unrealizedPct)}</div>
          </div>
        </div>

        <div className="mt-1.5">
          <div className="flex items-center justify-between text-[10px]">
            <span className="text-slate-500">Portfolio share</span>
            <span className="tabular-nums font-medium text-slate-200">{sharePct.toFixed(1)}%</span>
          </div>
          <div className="mt-1">
            <Progress value={sharePct} tone={isRisky ? 'gold' : sharePct >= 50 ? 'gold' : 'blue'} />
          </div>
        </div>

        <div className="mt-2 grid grid-cols-3 gap-1.5 rounded-lg border border-white/[0.06] bg-black/20 px-2 py-1.5 text-[10px]">
          <div title="Purchase price">
            <div className="text-[9px] uppercase tracking-wide text-slate-500">Purchase</div>
            <div className="truncate tabular-nums text-slate-100">
              {p.lastBuyPrice != null ? fmtNum(p.lastBuyPrice) : p.avgEntry == null ? '—' : fmtNum(p.avgEntry)}
            </div>
          </div>
          <div title="Average cost including fees">
            <div className="text-[9px] uppercase tracking-wide text-slate-500">Avg</div>
            <div className="truncate tabular-nums text-slate-300">{p.avgEntry == null ? '—' : fmtNum(p.avgEntry)}</div>
          </div>
          <div title="Current mark price">
            <div className="text-[9px] uppercase tracking-wide text-slate-500">Mark</div>
            <div className="truncate tabular-nums text-slate-300">{p.mark == null ? '—' : fmtNum(p.mark)}</div>
          </div>
        </div>
        {p.trailing ? (
          <div className="mt-1 text-right text-[9px] text-slate-500">
            HWM <span className="tabular-nums text-slate-400">{fmtNum(p.trailing.hwm)}</span>
            {p.trailing.trailPct ? ` · ${(p.trailing.trailPct * 100).toFixed(1)}%` : ''}
          </div>
        ) : null}

        <div className="mt-2 flex flex-wrap items-center gap-1">
          {p.stopPrice != null ? (
            <Badge tone="red" className="px-1.5 py-0 text-[10px]">
              Stop {fmtNum(p.stopPrice)}
            </Badge>
          ) : (
            <Badge tone="slate" className="px-1.5 py-0 text-[10px]">
              No stop
            </Badge>
          )}
          {p.stopPrice != null ? (
            <Badge tone={isRisky ? 'amber' : 'slate'} className="px-1.5 py-0 text-[10px]">
              Risk {fmtUsd(risk)}
            </Badge>
          ) : null}
          {p.stopLimit != null ? (
            <Badge tone="amber" className="px-1.5 py-0 text-[10px]">
              Limit {fmtNum(p.stopLimit)}
            </Badge>
          ) : null}
          {p.tpPrice != null ? (
            <Badge tone="green" className="px-1.5 py-0 text-[10px]">
              TP {fmtNum(p.tpPrice)}
            </Badge>
          ) : (
            <Badge tone="slate" className="px-1.5 py-0 text-[10px]">
              No TP
            </Badge>
          )}
          {p.trailing?.lastMoveAt ? (
            <span className="ml-auto text-[9px] text-slate-500">moved {timeAgo(new Date(p.trailing.lastMoveAt).toISOString())}</span>
          ) : null}
        </div>

        <div
          className="mt-2 flex items-start justify-between gap-2 rounded-lg border border-white/[0.06] bg-black/20 px-2 py-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="min-w-0">
            <div className="text-[10px] font-medium text-slate-300">{p.excluded ? 'Bot trading off' : 'Bot trading on'}</div>
            <div className="text-[9px] leading-snug text-slate-500">
              {p.excluded
                ? 'Ignored by the bot: no auto exits, stops, ratchets or entries. Resting exchange orders stay live.'
                : 'Auto exits, protective stops/TPs, ratchets and position slots apply.'}
            </div>
          </div>
          <div className="shrink-0 pt-0.5">
            <Toggle
              checked={p.excluded !== true}
              disabled={excludeBusy === p.product}
              onChange={(botManages) => void toggleExcluded(p, !botManages)}
            />
          </div>
        </div>
      </Card>
    )
  }

  return (
    <div className="space-y-4">
      {msg ? <div className="rounded-xl border border-sky-400/20 bg-sky-500/10 px-3 py-2 text-xs text-sky-200">{msg}</div> : null}

      {state.positions.length === 0 ? (
        <EmptyState title="No open positions" sub="When the bot enters a trade (after your approval), it will appear here with its stop, take-profit and trailing state." />
      ) : (
        <>
          <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500">
            <span>
              {state.positions.length} open position{state.positions.length === 1 ? '' : 's'} · portfolio share uses total equity{' '}
              <span className="tabular-nums text-slate-400">{fmtUsd(totalEquity)}</span> · click a card for its chart
            </span>
            <span>grouped by risk sleeve</span>
          </div>

          {normal.length ? (
            <section>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-0.5">
                <div className="flex items-center gap-2 text-xs font-medium text-slate-200">
                  <Layers size={14} className="text-sky-400" /> Normal positions
                  <span className="font-normal text-slate-500">({normal.length})</span>
                </div>
                <div className="text-[10px] text-slate-500">
                  regular R:R · stop risk <span className="tabular-nums text-slate-300">{fmtUsd(sr.regularRiskUsdc)}</span>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">{normal.map(renderCard)}</div>
            </section>
          ) : null}

          {risky.length ? (
            <section>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-0.5">
                <div className="flex items-center gap-2 text-xs font-medium text-slate-200">
                  <Flame size={14} className="text-orange-400" /> High-risk equity
                  <span className="font-normal text-slate-500">({risky.length})</span>
                </div>
                <div className="text-[10px] text-slate-500">
                  stop risk <span className="tabular-nums text-amber-200">{fmtUsd(sr.highVolRiskUsdc)}</span> / budget{' '}
                  <span className="tabular-nums text-slate-300">{fmtUsd(sr.highVolRiskBudgetUsdc)}</span> · remaining{' '}
                  <span className="tabular-nums text-emerald-300">{fmtUsd(sr.highVolRiskRemainingUsdc)}</span>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">{risky.map(renderCard)}</div>
            </section>
          ) : null}
        </>
      )}

      <Card className="p-4">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
            <ShieldAlert size={15} className="text-amber-400" /> Open orders
          </div>
          <span className="text-[11px] text-slate-500">{state.orders.length} resting</span>
        </div>
        {state.orders.length === 0 ? (
          <div className="py-4 text-center text-xs text-slate-500">No open orders.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-slate-500">
                <tr>
                  <th className="pb-2 pr-3 font-medium">Product</th>
                  <th className="pb-2 pr-3 font-medium">Side</th>
                  <th className="pb-2 pr-3 font-medium">Type</th>
                  <th className="pb-2 pr-3 text-right font-medium">Size</th>
                  <th className="pb-2 pr-3 text-right font-medium">Price</th>
                  <th className="pb-2 pr-3 text-right font-medium">Stop trigger</th>
                  <th className="pb-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {state.orders.map((o) => (
                  <tr key={o.orderId}>
                    <td className="py-2 pr-3 font-medium text-slate-200">{o.productId}</td>
                    <td className="py-2 pr-3">
                      <Badge tone={o.side === 'BUY' ? 'blue' : 'red'}>{o.side}</Badge>
                    </td>
                    <td className="py-2 pr-3 text-slate-400">{o.type}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-300">{fmtToken(o.baseSize)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-300">{o.limitPrice != null ? fmtNum(o.limitPrice) : '—'}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-300">{o.stopPrice != null ? fmtNum(o.stopPrice) : '—'}</td>
                    <td className="py-2 text-slate-400">
                      {o.status}
                      {o.postOnly ? <span className="ml-1 text-[10px] text-slate-500">maker</span> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {chartPos ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setChartProduct(null)
          }}
        >
          <div className="max-h-[92vh] w-full max-w-4xl overflow-y-auto rounded-2xl border border-white/10 bg-[#0b1220] p-4 shadow-[0_24px_80px_rgba(0,0,0,0.6)]">
            <div className="mb-3 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-lg font-semibold tracking-tight text-white">{chartPos.product}</span>
                  <Badge tone="slate">{chartPos.base}</Badge>
                  {chartPos.excluded ? <Badge tone="amber">bot off</Badge> : null}
                  {chartPos.tradable === false ? (
                    <span title="Not in the Coinbase CLI products list — manage it in the Coinbase app">
                      <Badge tone="red">manual only</Badge>
                    </span>
                  ) : null}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400">
                  <span>
                    Qty <strong className="tabular-nums text-slate-200">{fmtToken(chartPos.qty)}</strong>
                  </span>
                  <span>
                    Purchase price{' '}
                    <strong className="tabular-nums text-slate-200">
                      {chartPos.lastBuyPrice != null
                        ? fmtNum(chartPos.lastBuyPrice)
                        : chartPos.avgEntry == null
                          ? '—'
                          : fmtNum(chartPos.avgEntry)}
                    </strong>
                  </span>
                  <span>
                    Avg entry <strong className="tabular-nums text-slate-200">{chartPos.avgEntry == null ? '—' : fmtNum(chartPos.avgEntry)}</strong>
                  </span>
                  <span>
                    Mark <strong className="tabular-nums text-slate-200">{chartPos.mark == null ? '—' : fmtNum(chartPos.mark)}</strong>
                  </span>
                  <span className={(chartPos.unrealized ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                    {fmtUsd(chartPos.unrealized ?? 0)} {chartPos.unrealizedPct == null ? '' : `(${fmtPct(chartPos.unrealizedPct)})`}
                  </span>
                </div>
              </div>
              <button
                onClick={() => setChartProduct(null)}
                title="Close (Esc)"
                className="shrink-0 rounded-lg border border-white/10 bg-white/[0.04] p-1.5 text-slate-300 transition hover:bg-white/10 hover:text-white"
              >
                <X size={15} />
              </button>
            </div>
            <PriceChart product={chartPos.product} ranges />
            <div className="mt-2 text-[10px] leading-relaxed text-slate-500">
              Green bar = buy fill · red bar = sell fill (× at the fill price) · dotted amber line = last purchase price. Default zoom 48h; switch to 7d / 30d / 1y to see older trades.
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
