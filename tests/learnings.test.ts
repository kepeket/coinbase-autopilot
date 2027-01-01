import { describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  duplicateReason,
  extractLessonCandidates,
  normalizeLessonKey,
  parseStoredLesson,
  sanitizeLessonCandidate,
  titleSimilarity,
  type Lesson
} from '../src/shared/learnings'
import { listLearnings } from '../src/main/learnings'
import {
  buildLessonPrompt,
  collectLiveDayLog,
  generateDailyLesson,
  hasUsableLog
} from '../src/replay/learnings'

function lesson(over: Partial<Lesson> = {}): Lesson {
  return {
    date: '2026-12-30',
    key: 'some-lesson',
    title: 'Something about fees and sizing',
    summary: 'A short takeaway',
    body: 'x'.repeat(120),
    tags: ['fees'],
    createdAt: '2026-12-31T00:00:00.000Z',
    source: 'llm',
    ...over
  }
}

function makeProdDb(dir: string, date: string): string {
  const path = join(dir, 'trader.db')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE day_stats (date TEXT PRIMARY KEY, start_equity REAL, equity REAL, realized REAL, unrealized REAL, fees REAL, pnl_net REAL, pnl_pct REAL, goal_type TEXT, goal_value REAL, goal_usdc REAL, status TEXT, trades INTEGER, updated_at TEXT);
    CREATE TABLE fills (trade_id TEXT PRIMARY KEY, order_id TEXT, product_id TEXT, side TEXT, price REAL, size REAL, commission REAL, liquidity TEXT, time TEXT);
    CREATE TABLE decisions (id INTEGER PRIMARY KEY, ts TEXT, cycle_id TEXT, kind TEXT, summary TEXT, data TEXT, scope TEXT);
    CREATE TABLE approvals (id TEXT PRIMARY KEY, created_at TEXT, expires_at TEXT, intent TEXT, status TEXT, preview TEXT, classifier TEXT, decision_note TEXT, error TEXT, decided_at TEXT, scope TEXT);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY, ts TEXT, actor TEXT, action TEXT, detail TEXT);
  `)
  db.prepare(`INSERT INTO day_stats (date,start_equity,equity,realized,unrealized,fees,pnl_net,pnl_pct,goal_type,goal_value,goal_usdc,status,trades,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    date, 200, 188.5, -11, 0, 0.8, -11.5, -5.75, 'pct', 6, 12, 'missed', 9, `${date}T23:59:00.000Z`
  )
  db.prepare(`INSERT INTO fills VALUES (?,?,?,?,?,?,?,?,?)`).run('t1', 'o1', 'ABC-USDC', 'BUY', 1.0, 10, 0.025, 'M', `${date}T10:00:00.000Z`)
  db.prepare(`INSERT INTO fills VALUES (?,?,?,?,?,?,?,?,?)`).run('t2', 'o2', 'ABC-USDC', 'SELL', 0.9, 10, 0.045, 'T', `${date}T11:00:00.000Z`)
  db.prepare(`INSERT INTO decisions VALUES (?,?,?,?,?,?,?)`).run(
    1, `${date}T10:00:00.000Z`, 'c1', 'intent.executed', 'Raise ABC stop', JSON.stringify({ intent: { kind: 'stop.ratchet', product: 'ABC-USDC', params: { stopPrice: 0.95 }, meta: { previousStop: 0.9, trailing: { trailPct: 0.005 } }, reason: 'Trail 0.5%' }, res: { ok: true } }), 'production'
  )
  db.prepare(`INSERT INTO decisions VALUES (?,?,?,?,?,?,?)`).run(
    2, `${date}T11:00:00.000Z`, 'c1', 'cooldown.start', 'Cooldown after breaker', JSON.stringify({ res: { ok: true } }), 'production'
  )
  db.prepare(`INSERT INTO approvals VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    'a1', `${date}T10:30:00.000Z`, `${date}T10:40:00.000Z`, JSON.stringify({ kind: 'exit.market', product: 'ABC-USDC', summary: 'Exit ABC' }), 'denied', null, JSON.stringify({ risk: 'high' }), 'no', null, `${date}T10:35:00.000Z`, 'production'
  )
  db.prepare(`INSERT INTO audit_log (ts,actor,action,detail) VALUES (?,?,?,?)`).run(`${date}T12:00:00.000Z`, 'user', 'settings.update', JSON.stringify({ policy: { caps: { trailMinPct: 0.025 } } }))
  db.close()
  return path
}

describe('learnings shared helpers', () => {
  it('normalizes keys', () => {
    expect(normalizeLessonKey(' Tight Ratchet Whipsaw! ')).toBe('tight-ratchet-whipsaw')
    expect(normalizeLessonKey('')).toBe('')
  })

  it('detects duplicate keys and similar titles', () => {
    const existing = [lesson({ key: 'tight-ratchet-whipsaw', title: 'A trailing stop that follows noise exits at the local low' })]
    expect(duplicateReason({ key: ' tight_RATCHET-whipsaw ', title: 'Anything else entirely' }, existing)?.reason).toMatch(/same topic key/)
    expect(duplicateReason({ key: 'another-key', title: 'Trailing stop follows noise exits at local low' }, existing)?.reason).toMatch(/title too similar/)
    expect(duplicateReason({ key: 'position-sizing-fees', title: 'Small positions lose to fixed fees' }, existing)).toBeNull()
  })

  it('computes title similarity', () => {
    expect(titleSimilarity('fees and position sizing', 'position sizing and fees')).toBe(1)
    expect(titleSimilarity('fees and position sizing', 'trailing stop whipsaw')).toBe(0)
  })

  it('sanitizes valid candidates and rejects incomplete ones', () => {
    const good = sanitizeLessonCandidate(
      { key: 'Fee Drag!', title: 'Fixed fees eat small positions', summary: 'Keep size above fee floor', body: 'word '.repeat(40), tags: ['Fees', 'Sizing'], evidence: ['2 fills'] },
      '2026-12-31',
      { model: 'test-model' }
    )
    expect(good.ok).toBe(true)
    if (good.ok) {
      expect(good.lesson.key).toBe('fee-drag')
      expect(good.lesson.date).toBe('2026-12-31')
      expect(good.lesson.model).toBe('test-model')
      expect(good.lesson.tags).toEqual(['fees', 'sizing'])
    }
    expect(sanitizeLessonCandidate({ title: 'x' }, '2026-12-31').ok).toBe(false)
    expect(sanitizeLessonCandidate({ key: 'k', title: 'ok title', body: 'short' }, '2026-12-31').ok).toBe(false)
  })

  it('extracts candidates from different JSON shapes and parses stored lessons', () => {
    expect(extractLessonCandidates({ lessons: [{ a: 1 }] })).toHaveLength(1)
    expect(extractLessonCandidates({ candidates: [{}, {}] })).toHaveLength(2)
    expect(extractLessonCandidates({ key: 'k', title: 't' })).toHaveLength(1)
    expect(extractLessonCandidates({ nope: true })).toHaveLength(0)
    const parsed = parseStoredLesson({ date: '2026-12-31', key: 'K', title: 'Hello world', body: 'body '.repeat(10), source: 'seed' })
    expect(parsed?.key).toBe('k')
    expect(parsed?.source).toBe('seed')
    expect(parseStoredLesson(null)).toBeNull()
  })
})

describe('learnings storage + CLI helpers', () => {
  it('lists lessons from a directory sorted by date, ignoring junk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lessons-'))
    try {
      writeFileSync(join(dir, '2026-12-31.json'), JSON.stringify(lesson({ date: '2026-12-31', key: 'a', title: 'Lesson A title' })))
      writeFileSync(join(dir, '2026-12-30.json'), JSON.stringify(lesson({ date: '2026-12-30', key: 'b', title: 'Lesson B title' })))
      writeFileSync(join(dir, '2026-12-29.json'), '{not json')
      writeFileSync(join(dir, 'notes.txt'), 'ignore me')
      const res = listLearnings(dir)
      expect(res.lessons.map((l) => l.date)).toEqual(['2026-12-31', '2026-12-30'])
      expect(listLearnings(join(dir, 'missing')).lessons).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('collects a compact live day digest from a prod-like DB', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-'))
    try {
      const dbPath = makeProdDb(dir, '2026-12-31')
      const log = collectLiveDayLog('2026-12-31', dbPath)
      expect(hasUsableLog(log)).toBe(true)
      expect(log.dayStats?.pnlPct).toBe(-5.75)
      expect(log.fills.count).toBe(2)
      expect(log.fills.orders).toBe(2)
      expect(log.fills.orderList[0]).toMatchObject({ product: 'ABC-USDC', side: 'BUY' })
      expect(log.decisions.byKind['stop.ratchet']).toBe(1)
      expect(log.decisions.ratchets?.trailPcts).toEqual([0.005])
      expect(log.decisions.ratchets?.trailPctBuckets['<1%']).toBe(1)
      expect(log.approvals.byStatus.denied).toBe(1)
      expect(log.audit.settingsChanges).toBe(1)
      expect(log.settings).not.toBeNull()
      expect(collectLiveDayLog('2026-12-31', join(dir, 'missing.db')).dayStats).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('builds a prompt including history and live data, and dry-run writes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lessons-'))
    const prodDir = mkdtempSync(join(tmpdir(), 'prod-'))
    try {
      const dbPath = makeProdDb(prodDir, '2026-12-31')
      const log = collectLiveDayLog('2026-12-31', dbPath)
      const prompt = buildLessonPrompt({ date: '2026-12-31', log, history: [lesson({ date: '2026-12-30', key: 'old-lesson', title: 'Old lesson title' })] })
      expect(prompt).toContain('old-lesson')
      expect(prompt).toContain('ABC-USDC')
      expect(prompt).toContain('"lessons"')
      const res = await generateDailyLesson({ date: '2026-12-31', dir, prodDbPath: dbPath, dryRun: true })
      expect(res.dryRun).toBe(true)
      expect(res.prompt).toContain('ABC-USDC')
      expect(listLearnings(dir).lessons).toEqual([])
      await expect(generateDailyLesson({ date: '2026-12-31', dir, prodDbPath: join(prodDir, 'nope.db'), dryRun: true })).rejects.toThrow(/No live trading logs/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(prodDir, { recursive: true, force: true })
    }
  })

  it('skips a date that already has a lesson', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lessons-'))
    const prodDir = mkdtempSync(join(tmpdir(), 'prod-'))
    try {
      const date = '2026-12-31'
      writeFileSync(join(dir, `${date}.json`), JSON.stringify(lesson({ date, key: 'existing', title: 'Existing lesson title' })))
      const dbPath = makeProdDb(prodDir, date)
      const res = await generateDailyLesson({ date, dir, prodDbPath: dbPath, dryRun: true })
      expect(res.skipped).toBe(true)
      expect(res.lesson?.key).toBe('existing')
      expect(readFileSync(join(dir, `${date}.json`), 'utf8')).toContain('existing')
      expect(readdirSync(dir).every((f) => !f.includes('.tmp-'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(prodDir, { recursive: true, force: true })
    }
  })
})
