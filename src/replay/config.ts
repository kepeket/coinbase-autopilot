import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mergeSettings } from '../shared/defaults'
import type { DayHistoryRow, FeeRates, Settings } from '../shared/types'

export const REPO_ROOT = process.env.REPLAY_REPO_ROOT || process.cwd()
export const DATA_DIR = process.env.REPLAY_DATA_DIR || join(REPO_ROOT, 'data', 'replay')
export const REPORTS_DIR = process.env.REPLAY_REPORTS_DIR || join(REPO_ROOT, 'reports')
export const REPLAY_DB_PATH = join(DATA_DIR, 'replay.db')
export const PROD_DB_PATH =
  process.env.PROD_DB || join(homedir(), 'Library', 'Application Support', 'coinbase-trader-autopilot', 'trader.db')

export const DEFAULT_FEES: FeeRates = { maker: 0.0025, taker: 0.005 }

/** Latest fee tier fetched by the live app (persisted in kv `fees_current`), falling back to Intro defaults. */
export function loadProdFees(path = PROD_DB_PATH): FeeRates {
  if (!existsSync(path)) return { ...DEFAULT_FEES }
  try {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const row = db.prepare("SELECT value FROM kv WHERE key = 'fees_current'").get() as any
      if (row) {
        const parsed = JSON.parse(String(row.value))
        const maker = Number(parsed.maker)
        const taker = Number(parsed.taker)
        if (Number.isFinite(maker) && maker >= 0 && maker < 0.05 && Number.isFinite(taker) && taker >= 0 && taker < 0.05) {
          return { maker, taker, tier: parsed.tier != null ? String(parsed.tier) : undefined }
        }
      }
    } finally {
      db.close()
    }
  } catch {
    /* fall back */
  }
  return { ...DEFAULT_FEES }
}

export function loadProdSettings(path = PROD_DB_PATH): Settings {
  if (!existsSync(path)) return mergeSettings(null)
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const row = db.prepare("SELECT value FROM kv WHERE key = 'settings'").get() as any
    if (!row) return mergeSettings(null)
    return mergeSettings(JSON.parse(String(row.value)))
  } finally {
    db.close()
  }
}

export interface ProdDayStats extends DayHistoryRow {
  startEquity: number
  equity: number
  pnlNet: number
  pnlPct: number
  status: 'hit' | 'over' | 'missed'
}

export interface ProdFill {
  tradeId: string
  orderId: string
  productId: string
  side: string
  price: number
  size: number
  commission: number
  time: string
}

export function loadProdDayStats(path = PROD_DB_PATH): ProdDayStats[] {
  if (!existsSync(path)) return []
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = db
      .prepare(
        'SELECT date, start_equity, equity, pnl_net, pnl_pct, goal_usdc, status, goal_type, goal_value, trades FROM day_stats ORDER BY date'
      )
      .all() as any[]
    return rows.map((r) => ({
      date: String(r.date),
      startEquity: Number(r.start_equity),
      equity: Number(r.equity),
      pnlNet: Number(r.pnl_net),
      pnlPct: Number(r.pnl_pct),
      goalUsdc: Number(r.goal_usdc),
      status: r.status === 'over' ? 'over' : r.status === 'hit' ? 'hit' : 'missed',
      goalType: String(r.goal_type || 'pct'),
      goalValue: Number(r.goal_value || 0),
      trades: Number(r.trades || 0)
    }))
  } finally {
    db.close()
  }
}

export function loadProdFills(path = PROD_DB_PATH, fromIso?: string): ProdFill[] {
  if (!existsSync(path)) return []
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = (
      fromIso
        ? db.prepare('SELECT trade_id, order_id, product_id, side, price, size, commission, time FROM fills WHERE time >= ? ORDER BY time').all(fromIso)
        : db.prepare('SELECT trade_id, order_id, product_id, side, price, size, commission, time FROM fills ORDER BY time').all()
    ) as any[]
    return rows.map((r) => ({
      tradeId: String(r.trade_id),
      orderId: String(r.order_id || ''),
      productId: String(r.product_id),
      side: String(r.side),
      price: Number(r.price),
      size: Number(r.size),
      commission: Number(r.commission || 0),
      time: String(r.time)
    }))
  } finally {
    db.close()
  }
}

export function loadProdDecisionKinds(date: string, path = PROD_DB_PATH): { kind: string; count: number }[] {
  if (!existsSync(path)) return []
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = db
      .prepare('SELECT kind, COUNT(*) AS n FROM decisions WHERE ts >= ? AND ts < ? GROUP BY kind ORDER BY n DESC')
      .all(`${date}T00:00:00.000Z`, `${date}T23:59:59.999Z`) as any[]
    return rows.map((r) => ({ kind: String(r.kind), count: Number(r.n) }))
  } finally {
    db.close()
  }
}

/** Deterministic hash of the trading-relevant settings (excluding mode/killSwitch/LLM model). */
export function hashSettings(settings: Settings): string {
  const canonical = {
    goalType: settings.goalType,
    goalValue: settings.goalValue,
    cycleMinutes: settings.cycleMinutes,
    monitorSeconds: settings.monitorSeconds,
    universe: settings.universe,
    policy: settings.policy
  }
  return createHash('sha256').update(stableStringify(canonical)).digest('hex').slice(0, 12)
}

export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const obj = v as Record<string, unknown>
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`
}

export interface ConfigSnapshot {
  id: string
  createdAt: string
  label: string
  hash: string
  parentHash?: string
  date?: string
  note?: string
  settings: Settings
}

export function configsDir(): string {
  const dir = join(REPORTS_DIR, 'configs')
  mkdirSync(dir, { recursive: true })
  return dir
}

export function saveConfigSnapshot(settings: Settings, label: string, meta: { parentHash?: string; date?: string; note?: string } = {}): ConfigSnapshot {
  const dir = configsDir()
  const hash = hashSettings(settings)
  const createdAt = new Date().toISOString()
  const id = `${createdAt.replace(/[:.]/g, '-')}-${label}-${hash}`
  const snap: ConfigSnapshot = { id, createdAt, label, hash, ...meta, settings }
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(snap, null, 2) + '\n')
  const indexPath = join(dir, 'index.json')
  let index: ConfigSnapshot[] = []
  if (existsSync(indexPath)) {
    try {
      index = JSON.parse(readFileSync(indexPath, 'utf8'))
    } catch {
      index = []
    }
  }
  index = index.filter((c) => c.hash !== hash || c.label !== label)
  index.unshift({ ...snap, settings: undefined as any })
  writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n')
  return snap
}

export function listConfigs(): ConfigSnapshot[] {
  const indexPath = join(configsDir(), 'index.json')
  if (!existsSync(indexPath)) return []
  try {
    return JSON.parse(readFileSync(indexPath, 'utf8'))
  } catch {
    return []
  }
}

export function loadConfigSnapshot(idOrHash: string): ConfigSnapshot | null {
  const dir = configsDir()
  const index = listConfigs()
  const hit = index.find((c) => c.id === idOrHash || c.hash === idOrHash) || index.find((c) => c.id.startsWith(idOrHash))
  if (!hit) return null
  const path = join(dir, `${hit.id}.json`)
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** Human-readable list of changed trading settings fields between two configs. */
export function diffSettings(a: Settings, b: Settings): { path: string; from: unknown; to: unknown }[] {
  const out: { path: string; from: unknown; to: unknown }[] = []
  const pick = (s: Settings) => ({
    goalType: s.goalType,
    goalValue: s.goalValue,
    cycleMinutes: s.cycleMinutes,
    monitorSeconds: s.monitorSeconds,
    universe: s.universe,
    policy: s.policy
  })
  const walk = (x: any, y: any, prefix: string) => {
    const keys = new Set([...Object.keys(x || {}), ...Object.keys(y || {})])
    for (const k of keys) {
      const p = prefix ? `${prefix}.${k}` : k
      const xv = x?.[k]
      const yv = y?.[k]
      if (xv && yv && typeof xv === 'object' && !Array.isArray(xv) && typeof yv === 'object' && !Array.isArray(yv)) {
        walk(xv, yv, p)
      } else if (stableStringify(xv) !== stableStringify(yv)) {
        out.push({ path: p, from: xv, to: yv })
      }
    }
  }
  walk(pick(a), pick(b), '')
  return out.sort((x, y) => x.path.localeCompare(y.path))
}
