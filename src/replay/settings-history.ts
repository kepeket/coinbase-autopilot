import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { mergeSettings } from '../shared/defaults'
import type { Settings } from '../shared/types'
import { PROD_DB_PATH, loadProdSettings } from './config'

/** Deep-merge a partial settings patch into a raw historical settings object. */
function deepMergeRaw(base: any, patch: any): any {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base
  const out: any = { ...(base || {}) }
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && base[k] && !Array.isArray(base[k])) {
      out[k] = deepMergeRaw(base[k], v)
    } else {
      out[k] = v
    }
  }
  return out
}

function isFullSettings(det: any): boolean {
  return Boolean(det && typeof det === 'object' && det.policy && det.policy.caps && det.goalType !== undefined)
}

/**
 * Convert a raw historical settings update (from older app versions that lacked newer fields) into
 * a Settings object compatible with the current StrategyEngine WITHOUT letting current defaults
 * silently enable features that did not exist / were off in that era.
 */
export function normalizeHistoricalSettings(raw: any, date: string): Settings {
  const base = mergeSettings(raw)
  const capsRaw: any = raw?.policy?.caps || {}
  const hasAtrTrail = ['trailAtrMult', 'trailMinPct', 'trailMaxPct'].some((k) => k in capsRaw)
  const hasSwingTrail = ['swingTrailMult', 'swingTrailMinPct', 'swingTrailMaxPct'].some((k) => k in capsRaw)
  const caps: any = { ...base.policy.caps }

  if (!hasAtrTrail) {
    // Pre-ATR-trail era (first live days): fixed trail percentage (8%), no TP ratchet.
    const fixedTrail = Number(capsRaw.trailPct) > 0 ? Number(capsRaw.trailPct) : Number(caps.trailPct) || 0.08
    caps.trailAtrMult = 1
    caps.trailMinPct = fixedTrail
    caps.trailMaxPct = fixedTrail
    caps.tpTrailPct = 0
  }
  if (!hasSwingTrail) {
    // No intraday swing trail existed yet: disable the swing clamp (farther than any ATR trail).
    caps.swingTrailMult = 1
    caps.swingTrailMinPct = 1
    caps.swingTrailMaxPct = 1
  }
  if (!('highVolSharePct' in capsRaw)) {
    caps.highVolSharePct = 0
    caps.highVolAutoApprove = false
  }
  // Near-ask entries and entry-order TTL were introduced on v0.9.24 (2027-01-01 evening UTC).
  if (date <= '2027-01-01') {
    caps.entryPriceMode = 'bid'
    caps.entryOrderTtlMinutes = 0
  }
  return mergeSettings({ ...base, policy: { ...base.policy, caps } })
}

export interface SettingsAtResult {
  settings: Settings
  source: string
}

export interface SettingsHistory {
  at(date: string): SettingsAtResult
}

/**
 * Reconstruct the settings that were in effect at the start of a UTC day from the production
 * audit_log `settings.update` history (full snapshots + partial patches), normalized to the
 * current Settings schema. Days before the earliest live settings history fall back to the
 * current live settings (useful for pre-live synthetic replay days).
 */
export function buildSettingsHistory(prodDbPath = PROD_DB_PATH, prodSettings = loadProdSettings(prodDbPath)): SettingsHistory {
  const points: { ts: number; raw: any }[] = []
  if (existsSync(prodDbPath)) {
    try {
      const db = new DatabaseSync(prodDbPath, { readOnly: true })
      try {
        const rows = db
          .prepare("SELECT ts, detail FROM audit_log WHERE action = 'settings.update' ORDER BY ts, id")
          .all() as { ts: string; detail: string }[]
        let state: any = null
        for (const row of rows) {
          let det: any = null
          try {
            det = JSON.parse(String(row.detail || ''))
          } catch {
            continue
          }
          if (!state) {
            // Ignore partial patches before the first complete settings snapshot.
            if (isFullSettings(det)) {
              state = det
              points.push({ ts: Date.parse(row.ts), raw: state })
            }
            continue
          }
          if (isFullSettings(det)) state = det
          else state = deepMergeRaw(state, det)
          points.push({ ts: Date.parse(row.ts), raw: state })
        }
      } finally {
        db.close()
      }
    } catch {
      /* fall back to live settings */
    }
  }
  const firstDate = points.length ? new Date(points[0].ts).toISOString().slice(0, 10) : null
  return {
    at(date: string): SettingsAtResult {
      if (!points.length) return { settings: prodSettings, source: 'live settings (no audit history)' }
      const dayStartMs = Date.parse(`${date}T00:00:00.000Z`)
      if (firstDate && date < firstDate) {
        return { settings: prodSettings, source: 'live settings (pre-live history fallback)' }
      }
      let pick: { ts: number; raw: any } | null = null
      for (const p of points) {
        if (p.ts <= dayStartMs) pick = p
        else break
      }
      if (!pick) pick = points[0] // earliest live-era day starts with the earliest recorded snapshot
      const settings = normalizeHistoricalSettings(pick.raw, date)
      const srcDate = new Date(pick.ts).toISOString()
      return { settings, source: `audit settings ${srcDate}${pick.ts > dayStartMs ? ' (earliest recorded)' : ''}` }
    }
  }
}
