import { execFile } from 'node:child_process'
import type { AuthStatus, FeeRates, OrderView, ProductInfo } from '../../shared/types'
import { normalizeCandles, type Candle } from '../../shared/indicators'

const CLI = 'coinbase'
const REST_BASE = 'https://api.coinbase.com/api/v3/brokerage/market'

const GRAN_REST: Record<string, string> = {
  '1m': 'ONE_MINUTE',
  '5m': 'FIVE_MINUTE',
  '15m': 'FIFTEEN_MINUTE',
  '30m': 'THIRTY_MINUTE',
  '1h': 'ONE_HOUR',
  '2h': 'TWO_HOUR',
  '4h': 'FOUR_HOUR',
  '6h': 'SIX_HOUR',
  '1d': 'ONE_DAY'
}

function kvArgs(params: Record<string, any>): string[] {
  const args: string[] = []
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue
    if (typeof v === 'boolean' || typeof v === 'number') args.push(`${k}:=${JSON.stringify(v)}`)
    else args.push(`${k}=${String(v)}`)
  }
  return args
}

// The Coinbase CLI device session uses rotating refresh tokens. Two concurrent CLI processes can
// race on a refresh and leave the session in rotation_uncertain/logged_out — queue all CLI calls so
// only one process touches the session at a time (also prevents monitor/cycle overlap races).
let cliQueue: Promise<any> = Promise.resolve()

export function runCli(args: string[], timeoutMs = 30000): Promise<any> {
  const execOnce = () =>
    new Promise((resolve, reject) => {
      // COINBASE_NO_HISTORY stops the CLI (CDP-key auth) from merging field values saved by the
      // previous call of the same command into this one (e.g. a limit BUY's attached TP/SL/post_only
      // leaking into a later bracket SELL or market exit).
      execFile(
        CLI,
        args,
        { maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs, env: { ...process.env, COINBASE_NO_HISTORY: '1' } },
        (err, stdout, stderr) => {
        if (err) {
          const out = String(stdout || '').trim()
          let msg = ''
          try {
            const parsed = JSON.parse(out)
            msg = parsed.errorMessage || parsed.message || ''
          } catch {
            /* ignore */
          }
          if (!msg) msg = (String(stderr || '') || String(stdout || '') || err.message || 'coinbase cli error').trim().slice(0, 500)
          reject(new Error(msg))
          return
        }
        const out = String(stdout || '').trim()
        if (!out) {
          resolve(null)
          return
        }
        try {
          resolve(JSON.parse(out))
        } catch {
          resolve(out)
        }
        }
      )
    })
  const next = cliQueue.then(execOnce, execOnce)
  cliQueue = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

export function normalizeOrder(raw: any): OrderView {
  const cfg = raw?.order_configuration || {}
  const limit = cfg.limit_limit_gtc || cfg.limit_limit_gtd || null
  const stop = cfg.stop_limit_stop_limit_gtc || cfg.stop_limit_stop_limit_gtd || null
  const market = cfg.market_market_ioc || null
  // Active attached exits (after the parent fills) are returned as a single TAKE_PROFIT_STOP_LOSS
  // order whose configuration is trigger_bracket_gtc {base_size, limit_price (TP), stop_trigger_price (SL)}.
  const bracket = cfg.trigger_bracket_gtc || null
  const attached = raw?.attached_order_configuration?.trigger_bracket_gtc || bracket || null
  let type = String(raw.order_type || (bracket ? 'TAKE_PROFIT_STOP_LOSS' : '')).toUpperCase()
  // Replacement bracket orders may come back as order_type BRACKET; internally bracket exits are
  // always TAKE_PROFIT_STOP_LOSS so reconcile can associate TP/SL with the position.
  if (type === 'BRACKET') type = 'TAKE_PROFIT_STOP_LOSS'
  return {
    orderId: String(raw.order_id),
    clientOrderId: raw.client_order_id,
    productId: String(raw.product_id),
    side: String(raw.side),
    type,
    status: String(raw.status || ''),
    baseSize: Number(limit?.base_size ?? stop?.base_size ?? market?.base_size ?? bracket?.base_size ?? raw.base_size ?? 0),
    limitPrice: limit?.limit_price
      ? Number(limit.limit_price)
      : stop?.limit_price
        ? Number(stop.limit_price)
        : bracket?.limit_price !== undefined
          ? Number(bracket.limit_price)
          : null,
    stopPrice: stop?.stop_price ? Number(stop.stop_price) : bracket?.stop_trigger_price !== undefined ? Number(bracket.stop_trigger_price) : null,
    stopDirection: stop?.stop_direction ?? null,
    postOnly: Boolean(limit?.post_only),
    filledSize: Number(raw.filled_size ?? 0),
    completionPct: Number(raw.completion_percentage ?? 0),
    avgFillPrice: raw.average_filled_price ? Number(raw.average_filled_price) : null,
    fee: raw.total_fees !== undefined ? Number(raw.total_fees) : null,
    attached: attached
      ? {
          takeProfitPrice: attached.limit_price !== undefined ? Number(attached.limit_price) : null,
          stopTriggerPrice: attached.stop_trigger_price !== undefined ? Number(attached.stop_trigger_price) : null
        }
      : null,
    createdAt: raw.created_time
  }
}

export interface Adapter {
  authStatus(): Promise<AuthStatus | null>
  balances(): Promise<any>
  fees(): Promise<FeeRates>
  products(): Promise<ProductInfo[]>
  product(id: string): Promise<ProductInfo>
  bestBidAsk(product: string): Promise<{ bid: number; ask: number; mid: number; time?: string }>
  candles(product: string, granularity: string, limit?: number): Promise<Candle[]>
  openOrders(): Promise<any[]>
  orders(limit?: number): Promise<any[]>
  order(id: string): Promise<any>
  fills(): Promise<any[]>
  fillsRange(startIso?: string, endIso?: string): Promise<any[]>
  preview(params: Record<string, any>): Promise<Record<string, any>>
  create(params: Record<string, any>): Promise<{ order_id?: string; [k: string]: any }>
  cancel(ids: string[]): Promise<any>
  openLoginTerminal(): Promise<void>
  importKeyFile(path: string): Promise<any>
}

/**
 * Parse `coinbase env live --status` output. Device-OAuth sessions print JSON with a `state`
 * field; CDP API key profiles print plain `key: value` lines (`auth: cdp_key`, `key_id: …`) and
 * exit 0 when credentials are present. Treat a present CDP key as an active connection.
 */
export function parseAuthStatus(raw: unknown): AuthStatus | null {
  if (raw && typeof raw === 'object') {
    const obj = raw as AuthStatus
    return typeof obj.state === 'string' ? obj : null
  }
  if (typeof raw === 'string') {
    const fields: Record<string, string> = {}
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf(':')
      if (idx <= 0) continue
      fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
    }
    if (fields.auth === 'cdp_key') {
      return { auth: 'cdp_key', state: 'active', key_id: fields.key_id || undefined }
    }
  }
  return null
}

export class CoinbaseCliAdapter implements Adapter {
  async authStatus(): Promise<AuthStatus | null> {
    try {
      const r = await runCli(['env', 'live', '--status'], 10000)
      return parseAuthStatus(r)
    } catch {
      return null
    }
  }

  async balances(): Promise<any> {
    return runCli(['balance'])
  }

  async fees(): Promise<FeeRates> {
    const r = await runCli(['fees'])
    const t = r?.fee_tier || {}
    return {
      taker: Number(t.taker_fee_rate ?? 0.005),
      maker: Number(t.maker_fee_rate ?? 0.0025),
      tier: t.pricing_tier
    }
  }

  async products(): Promise<ProductInfo[]> {
    // Explicit SPOT filter: some tickers (e.g. STRK) are both a crypto pair and a US-listed equity,
    // and this bot only trades spot crypto.
    const r = await runCli(['products', 'list', 'product_type==SPOT', '--paginate'], 60000)
    const list: any[] = Array.isArray(r?.products) ? r.products : []
    return list as ProductInfo[]
  }

  async product(id: string): Promise<ProductInfo> {
    return (await runCli(['products', 'get', id, 'product_type==SPOT'])) as ProductInfo
  }

  async bestBidAsk(product: string): Promise<{ bid: number; ask: number; mid: number; time?: string }> {
    const r = await runCli(['products', 'best-bid-ask', 'product_type==SPOT', `product_ids==${product}`], 15000)
    const pb = r?.pricebooks?.[0]
    const bid = Number(pb?.bids?.[0]?.price)
    const ask = Number(pb?.asks?.[0]?.price)
    if (!(bid > 0) || !(ask > 0)) throw new Error(`no order book for ${product}`)
    return { bid, ask, mid: (bid + ask) / 2, time: pb?.time }
  }

  async candles(product: string, granularity: string, limit = 300): Promise<Candle[]> {
    // Public market-data REST supports up to 300 candles (needed for EMA200);
    // CLI candles are capped at 60, used as fallback.
    const g = GRAN_REST[granularity]
    if (g) {
      try {
        const url = `${REST_BASE}/products/${encodeURIComponent(product)}/candles?granularity=${g}&limit=${limit}`
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 15000)
        try {
          const res = await fetch(url, { signal: ctrl.signal })
          if (res.ok) {
            const data: any = await res.json()
            if (Array.isArray(data?.candles) && data.candles.length) {
              return normalizeCandles(data.candles)
            }
          }
        } finally {
          clearTimeout(timer)
        }
      } catch {
        /* fall through to CLI */
      }
    }
    try {
      const r = await runCli(['products', 'candles', product, `granularity==${granularity}`, `limit==${Math.min(limit, 60)}`], 20000)
      return normalizeCandles(r?.candles || [])
    } catch {
      return []
    }
  }

  async openOrders(): Promise<any[]> {
    const r = await runCli(['orders', 'list', 'status==OPEN'])
    return Array.isArray(r?.orders) ? r.orders : []
  }

  async orders(limit?: number): Promise<any[]> {
    const r = await runCli(['orders', 'list'])
    const list: any[] = Array.isArray(r?.orders) ? r.orders : []
    return limit ? list.slice(0, limit) : list
  }

  async order(id: string): Promise<any> {
    return runCli(['orders', 'get', id])
  }

  async fills(): Promise<any[]> {
    const r = await runCli(['orders', 'fills'], 30000)
    return Array.isArray(r?.fills) ? r.fills : []
  }

  async fillsRange(startIso?: string, endIso?: string): Promise<any[]> {
    const args = ['orders', 'fills']
    if (startIso) args.push(`start==${startIso}`)
    if (endIso) args.push(`end==${endIso}`)
    args.push('--paginate')
    const r = await runCli(args, 60000)
    return Array.isArray(r?.fills) ? r.fills : []
  }

  async preview(params: Record<string, any>): Promise<Record<string, any>> {
    // Always pin SPOT: shared tickers (e.g. STRK-USDC) are ambiguous between spot and US equities.
    const p = { product_type: 'SPOT', ...params }
    return (await runCli(['orders', 'preview', ...kvArgs(p)], 30000)) as Record<string, any>
  }

  async create(params: Record<string, any>): Promise<{ order_id?: string; [k: string]: any }> {
    const p = { product_type: 'SPOT', ...params }
    return (await runCli(['orders', 'create', ...kvArgs(p)], 30000)) as any
  }

  async cancel(ids: string[]): Promise<any> {
    const r = await runCli(['orders', 'cancel', `order_ids:=${JSON.stringify(ids)}`])
    return r
  }

  async openLoginTerminal(): Promise<void> {
    await new Promise<void>((resolve) => {
      execFile(
        'osascript',
        [
          '-e',
          'tell application "Terminal" to do script "coinbase env live --login"',
          '-e',
          'tell application "Terminal" to activate'
        ],
        () => resolve()
      )
    })
  }

  async importKeyFile(path: string): Promise<any> {
    return runCli(['env', 'live', '--key-file', path], 20000)
  }
}

