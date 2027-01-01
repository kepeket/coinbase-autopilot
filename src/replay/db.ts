import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Candle } from '../shared/indicators'
import type { ProductInfo } from '../shared/types'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS candles (
  product TEXT NOT NULL,
  gran TEXT NOT NULL,
  start INTEGER NOT NULL,
  open REAL, high REAL, low REAL, close REAL, volume REAL,
  PRIMARY KEY (product, gran, start)
);
CREATE TABLE IF NOT EXISTS products (
  product_id TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

/** Local-only historical market data store used by the replay/optimizer (never the production DB). */
export class ReplayDb {
  readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
    this.db.exec(SCHEMA)
  }

  close(): void {
    this.db.close()
  }

  upsertCandles(product: string, gran: string, candles: Candle[]): void {
    if (!candles.length) return
    const stmt = this.db.prepare(
      `INSERT INTO candles (product, gran, start, open, high, low, close, volume)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(product, gran, start) DO UPDATE SET
         open = excluded.open, high = excluded.high, low = excluded.low,
         close = excluded.close, volume = excluded.volume`
    )
    this.db.exec('BEGIN')
    try {
      for (const c of candles) stmt.run(product, gran, c.start, c.open, c.high, c.low, c.close, c.volume)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  getCandles(product: string, gran: string, fromSec?: number, toSec?: number): Candle[] {
    const rows = (fromSec != null && toSec != null
      ? this.db
          .prepare('SELECT start, open, high, low, close, volume FROM candles WHERE product = ? AND gran = ? AND start >= ? AND start <= ? ORDER BY start')
          .all(product, gran, fromSec, toSec)
      : fromSec != null
        ? this.db
            .prepare('SELECT start, open, high, low, close, volume FROM candles WHERE product = ? AND gran = ? AND start >= ? ORDER BY start')
            .all(product, gran, fromSec)
        : toSec != null
          ? this.db
              .prepare('SELECT start, open, high, low, close, volume FROM candles WHERE product = ? AND gran = ? AND start <= ? ORDER BY start')
              .all(product, gran, toSec)
          : this.db.prepare('SELECT start, open, high, low, close, volume FROM candles WHERE product = ? AND gran = ? ORDER BY start').all(product, gran)) as any[]
    return rows.map((r) => ({
      start: Number(r.start),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume)
    }))
  }

  candleBounds(product: string, gran: string): { min: number | null; max: number | null; count: number } {
    const r = this.db
      .prepare('SELECT MIN(start) AS min, MAX(start) AS max, COUNT(*) AS n FROM candles WHERE product = ? AND gran = ?')
      .get(product, gran) as any
    return { min: r?.min != null ? Number(r.min) : null, max: r?.max != null ? Number(r.max) : null, count: Number(r?.n || 0) }
  }

  saveProducts(products: ProductInfo[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO products (product_id, json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(product_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`
    )
    const now = new Date().toISOString()
    this.db.exec('BEGIN')
    try {
      for (const p of products) stmt.run(p.product_id, JSON.stringify(p), now)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  getProducts(): ProductInfo[] {
    const rows = this.db.prepare('SELECT json FROM products ORDER BY product_id').all() as any[]
    return rows.map((r) => JSON.parse(String(r.json)) as ProductInfo)
  }

  metaGet<T>(key: string): T | null {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as any
    if (!r) return null
    try {
      return JSON.parse(String(r.value)) as T
    } catch {
      return null
    }
  }

  metaSet(key: string, value: unknown): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value))
  }
}
