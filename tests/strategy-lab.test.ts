import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDefaultSettings } from '../src/shared/defaults'
import { buildSettingsHistory, normalizeHistoricalSettings } from '../src/replay/settings-history'

describe('historical settings reconstruction', () => {
  it('normalizes legacy era settings without enabling newer features', () => {
    const legacy = {
      goalType: 'pct',
      goalValue: 6,
      cycleMinutes: 5,
      monitorSeconds: 30,
      mode: 'live',
      killSwitch: false,
      universe: { includeMajors: true, minVolumeUsd: 1000000, maxSpreadBps: 15, excludeStablecoins: true },
      llm: { enabled: true, model: 'x' },
      policy: {
        matrix: {},
        caps: { trailPct: 0.08, maxPositions: 2, minScore: 60 },
        overdrive: {}
      }
    }
    const s = normalizeHistoricalSettings(legacy, '2026-12-01')
    // Pre-ATR-trail era: fixed 8% trail, no TP ratchet; no swing clamp; no high-vol bucket.
    expect(s.policy.caps.trailMinPct).toBe(0.08)
    expect(s.policy.caps.trailMaxPct).toBe(0.08)
    expect(s.policy.caps.tpTrailPct).toBe(0)
    expect(s.policy.caps.highVolSharePct).toBe(0)
    expect(s.policy.caps.highVolAutoApprove).toBe(false)
    // Near-ask + TTL didn't exist yet on 2026-12-01 (introduced v0.9.24 / 2027-01-01 evening).
    expect(s.policy.caps.entryPriceMode).toBe('bid')
    expect(s.policy.caps.entryOrderTtlMinutes).toBe(0)
    // Current-era day keeps modern entry mode defaults.
    const modern = normalizeHistoricalSettings(
      { ...legacy, policy: { ...legacy.policy, caps: { ...legacy.policy.caps, trailAtrMult: 1.5, trailMinPct: 0.02, trailMaxPct: 0.05, swingTrailMult: 1.5, swingTrailMinPct: 0.01, swingTrailMaxPct: 0.02, highVolSharePct: 10 } } },
      '2027-01-02'
    )
    expect(modern.policy.caps.entryPriceMode).toBe('nearAsk')
    expect(modern.policy.caps.entryOrderTtlMinutes).toBe(2)
  })

  it('reconstructs day-start settings from audit_log settings.update snapshots and patches', () => {
    const dir = mkdtempSync(join(tmpdir(), 'settings-history-'))
    const dbPath = join(dir, 'prod.db')
    try {
      const db = new DatabaseSync(dbPath)
      db.exec('CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, actor TEXT, action TEXT, detail TEXT)')
      const base = createDefaultSettings()
      const insert = db.prepare('INSERT INTO audit_log (ts, actor, action, detail) VALUES (?, ?, ?, ?)')
      insert.run('2026-12-01T10:00:00.000Z', 'user', 'settings.update', JSON.stringify({ ...base, goalValue: 5 }))
      insert.run('2026-12-02T12:00:00.000Z', 'user', 'settings.update', JSON.stringify({ goalValue: 7 }))
      // Non-settings audit entries must be ignored.
      insert.run('2026-12-02T13:00:00.000Z', 'bot', 'cycle', JSON.stringify({ goalValue: 999 }))
      db.close()

      const history = buildSettingsHistory(dbPath, createDefaultSettings())
      // Before earliest history → live settings fallback.
      const pre = history.at('2026-11-15')
      expect(pre.settings.goalValue).toBe(6)
      expect(pre.source).toMatch(/pre-live/i)
      // Snapshot day picks that snapshot.
      const d1 = history.at('2026-12-01')
      expect(d1.settings.goalValue).toBe(5)
      // The Dec 2 12:00 patch is not active at the Dec 2 00:00 day start; it applies from Dec 3.
      expect(history.at('2026-12-02').settings.goalValue).toBe(5)
      expect(history.at('2026-12-03').settings.goalValue).toBe(7)
      expect(history.at('2026-12-31').settings.goalValue).toBe(7)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
