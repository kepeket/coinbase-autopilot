import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  duplicateReason,
  extractLessonCandidates,
  parseStoredLesson,
  sanitizeLessonCandidate,
  type Lesson
} from '../shared/learnings'
import { extractJson, runOpencode } from '../main/services/llm'
import { PROD_DB_PATH, REPORTS_DIR, loadProdSettings } from './config'

export const DEFAULT_MODEL = 'opencode-go/deepseek-v4.1-flash'

/** Canonical lessons directory: production userData so the packaged app reads the same files. */
export function learningsDir(): string {
  return process.env.LEARNINGS_DIR || join(homedir(), 'Library', 'Application Support', 'coinbase-trader-autopilot', 'learnings')
}

function nextUtcDate(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + 86400_000).toISOString().slice(0, 10)
}

export function loadLessonsFromDir(dir = learningsDir()): Lesson[] {
  if (!existsSync(dir)) return []
  const out: Lesson[] = []
  let files: string[] = []
  try {
    files = readdirSync(dir)
  } catch {
    return []
  }
  for (const f of files) {
    const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(f)
    if (!m) continue
    try {
      const parsed = parseStoredLesson(JSON.parse(readFileSync(join(dir, f), 'utf8')), m[1])
      if (parsed) out.push(parsed)
    } catch {
      /* ignore corrupt lesson files */
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date))
}

export interface LiveDayLog {
  date: string
  dayStats: Record<string, any> | null
  fills: {
    count: number
    orders: number
    commissions: number
    buyNotional: number
    sellNotional: number
    byProduct: { product: string; buys: number; sells: number; buyNotional: number; sellNotional: number; commissions: number }[]
    orderList: {
      time: string
      product: string
      side: string
      qty: number
      avgPrice: number
      notional: number
      commission: number
      fills: number
    }[]
    truncatedOrders: number
  }
  decisions: {
    total: number
    byKind: Record<string, number>
    ratchets?: {
      count: number
      byProduct: Record<string, number>
      trailPctBuckets: Record<string, number>
      trailPcts: number[]
      samples: { time: string; product: string; from: any; to: any; trailPct: number | null; reason: string }[]
    }
    notable: { time: string; kind: string; product?: string; summary: string; ok?: boolean }[]
    errors: string[]
    truncatedNotable: number
  }
  approvals: {
    total: number
    byStatus: Record<string, number>
    items: {
      time: string
      kind?: string
      product?: string
      status: string
      summary?: string
      note?: string
      error?: string
      risk?: string
    }[]
    truncated: number
  }
  audit: {
    events: { time: string; actor: string; action: string; detail: string }[]
    settingsChanges: number
    truncated: number
  }
  settings: Record<string, any> | null
  dailyReportExcerpt: string | null
}

function round(n: number, digits = 6): number {
  if (!Number.isFinite(n)) return n
  const f = 10 ** digits
  return Math.round(n * f) / f
}

function safeJson(text: any): any {
  if (typeof text !== 'string' || !text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Read-only digest of one UTC day of live trading logs for the lesson LLM. */
export function collectLiveDayLog(date: string, prodDbPath = PROD_DB_PATH): LiveDayLog {
  const start = `${date}T00:00:00.000Z`
  const end = `${nextUtcDate(date)}T00:00:00.000Z`
  const empty: LiveDayLog = {
    date,
    dayStats: null,
    fills: { count: 0, orders: 0, commissions: 0, buyNotional: 0, sellNotional: 0, byProduct: [], orderList: [], truncatedOrders: 0 },
    decisions: { total: 0, byKind: {}, notable: [], errors: [], truncatedNotable: 0 },
    approvals: { total: 0, byStatus: {}, items: [], truncated: 0 },
    audit: { events: [], settingsChanges: 0, truncated: 0 },
    settings: null,
    dailyReportExcerpt: null
  }
  let settings: Record<string, any> | null = null
  try {
    const s = loadProdSettings(prodDbPath)
    settings = {
      goalType: s.goalType,
      goalValue: s.goalValue,
      cycleMinutes: s.cycleMinutes,
      monitorSeconds: s.monitorSeconds,
      mode: s.mode,
      killSwitch: s.killSwitch,
      universe: s.universe,
      policy: s.policy,
      llm: { enabled: s.llm.enabled, model: s.llm.model, classifyEnabled: s.llm.classifyEnabled }
    }
  } catch {
    settings = null
  }
  empty.settings = settings

  const reportPath = join(REPORTS_DIR, 'daily', `${date}.md`)
  if (existsSync(reportPath)) {
    try {
      empty.dailyReportExcerpt = readFileSync(reportPath, 'utf8').slice(0, 7000)
    } catch {
      /* ignore */
    }
  }
  if (!existsSync(prodDbPath)) return empty

  let db: DatabaseSync
  try {
    db = new DatabaseSync(prodDbPath, { readOnly: true })
  } catch {
    return empty
  }
  try {
    // --- day stats
    try {
      const row = db
        .prepare(
          'SELECT date, start_equity, equity, realized, unrealized, fees, pnl_net, pnl_pct, goal_type, goal_value, goal_usdc, status, trades FROM day_stats WHERE date = ?'
        )
        .get(date) as any
      if (row) {
        empty.dayStats = {
          date: row.date,
          startEquity: row.start_equity,
          equity: row.equity,
          realized: row.realized,
          unrealized: row.unrealized,
          fees: row.fees,
          pnlNet: row.pnl_net,
          pnlPct: row.pnl_pct,
          goalType: row.goal_type,
          goalValue: row.goal_value,
          goalUsdc: row.goal_usdc,
          status: row.status,
          trades: row.trades
        }
      }
    } catch {
      /* table missing */
    }

    // --- fills
    try {
      const rows = db
        .prepare('SELECT order_id, trade_id, product_id, side, price, size, commission, time FROM fills WHERE time >= ? AND time < ? ORDER BY time')
        .all(start, end) as any[]
      const byOrder = new Map<
        string,
        {
          orderId: string
          product: string
          side: string
          qty: number
          notional: number
          commission: number
          firstTime: string
          fills: number
        }
      >()
      const byProduct = new Map<string, { product: string; buys: number; sells: number; buyNotional: number; sellNotional: number; commissions: number }>()
      let buyNotional = 0
      let sellNotional = 0
      let commissions = 0
      for (const r of rows) {
        const product = String(r.product_id)
        const side = String(r.side)
        const price = Number(r.price)
        const size = Number(r.size)
        const commission = Number(r.commission || 0)
        const notional = price * size
        if (side === 'BUY') buyNotional += notional
        else sellNotional += notional
        commissions += commission
        const oid = String(r.order_id || r.trade_id)
        let o = byOrder.get(oid)
        if (!o) {
          o = { orderId: oid, product, side, qty: 0, notional: 0, commission: 0, firstTime: String(r.time), fills: 0 }
          byOrder.set(oid, o)
        }
        o.qty += size
        o.notional += notional
        o.commission += commission
        o.fills += 1
        const p = byProduct.get(product) || { product, buys: 0, sells: 0, buyNotional: 0, sellNotional: 0, commissions: 0 }
        if (side === 'BUY') {
          p.buys += 1
          p.buyNotional += notional
        } else {
          p.sells += 1
          p.sellNotional += notional
        }
        p.commissions += commission
        byProduct.set(product, p)
      }
      const orders = [...byOrder.values()].sort((a, b) => a.firstTime.localeCompare(b.firstTime))
      const maxOrders = 80
      empty.fills = {
        count: rows.length,
        orders: orders.length,
        commissions: round(commissions, 4),
        buyNotional: round(buyNotional, 2),
        sellNotional: round(sellNotional, 2),
        byProduct: [...byProduct.values()]
          .map((p) => ({
            product: p.product,
            buys: p.buys,
            sells: p.sells,
            buyNotional: round(p.buyNotional, 2),
            sellNotional: round(p.sellNotional, 2),
            commissions: round(p.commissions, 4)
          }))
          .sort((a, b) => b.buyNotional + b.sellNotional - (a.buyNotional + a.sellNotional)),
        orderList: orders.slice(0, maxOrders).map((o) => ({
          time: o.firstTime.slice(11, 19),
          product: o.product,
          side: o.side,
          qty: round(o.qty, 8),
          avgPrice: round(o.notional / (o.qty || 1), 8),
          notional: round(o.notional, 2),
          commission: round(o.commission, 4),
          fills: o.fills
        })),
        truncatedOrders: Math.max(0, orders.length - maxOrders)
      }
    } catch {
      /* table missing */
    }

    // --- decisions
    try {
      const rows = db.prepare('SELECT ts, kind, summary, data FROM decisions WHERE ts >= ? AND ts < ? ORDER BY ts').all(start, end) as any[]
      const byKind: Record<string, number> = {}
      const errors: string[] = []
      const notable: LiveDayLog['decisions']['notable'] = []
      let ratchetCount = 0
      const ratchetProducts: Record<string, number> = {}
      const trailPcts: number[] = []
      const trailBucket = (p: number) => (p < 0.01 ? '<1%' : p < 0.02 ? '1-2%' : p < 0.03 ? '2-3%' : p < 0.04 ? '3-4%' : '>=4%')
      const trailPctBuckets: Record<string, number> = {}
      const ratchetSamples: NonNullable<LiveDayLog['decisions']['ratchets']>['samples'] = []

      for (const r of rows) {
        const ts = String(r.ts)
        const time = ts.slice(11, 19)
        const rowKind = String(r.kind || '')
        const summary = String(r.summary || '')
        const data = safeJson(r.data) || {}
        const intent = data.intent || {}
        const res = data.res || {}
        const kind = String(intent.kind || rowKind)
        const product = intent.product ? String(intent.product) : undefined
        const ok = typeof res.ok === 'boolean' ? res.ok : undefined
        byKind[kind] = (byKind[kind] || 0) + 1

        if (kind === 'stop.ratchet') {
          ratchetCount++
          if (product) ratchetProducts[product] = (ratchetProducts[product] || 0) + 1
          const trailing = intent.meta?.trailing || {}
          const trailPct = Number(trailing.trailPct)
          if (Number.isFinite(trailPct) && trailPct > 0) {
            trailPcts.push(round(trailPct, 5))
            const b = trailBucket(trailPct)
            trailPctBuckets[b] = (trailPctBuckets[b] || 0) + 1
          }
          ratchetSamples.push({
            time,
            product: product || '',
            from: intent.meta?.previousStop ?? null,
            to: intent.params?.stopPrice ?? null,
            trailPct: Number.isFinite(trailPct) && trailPct > 0 ? round(trailPct, 5) : null,
            reason: String(intent.reason || summary).slice(0, 160)
          })
          if (ratchetSamples.length > 60) ratchetSamples.shift()
        } else {
          notable.push({ time, kind, product, summary: summary.slice(0, 220), ok })
        }

        const failed = ok === false || /fail|error|forbid|expired|denied|blocked/i.test(rowKind) || /fail|error|forbid|expired|denied/i.test(kind)
        if (failed) {
          errors.push(`${time} ${kind}${product ? ` ${product}` : ''}: ${(res.error || summary || '').toString().slice(0, 200)}`)
        }
      }
      const maxNotable = 120
      const notableTrimmed =
        notable.length > maxNotable
          ? [...notable.slice(0, Math.floor(maxNotable / 2)), ...notable.slice(-Math.floor(maxNotable / 2))]
          : notable
      empty.decisions = {
        total: rows.length,
        byKind,
        ratchets: ratchetCount
          ? {
              count: ratchetCount,
              byProduct: ratchetProducts,
              trailPctBuckets,
              trailPcts: [...new Set(trailPcts)].sort((a, b) => a - b),
              samples: ratchetSamples.slice(-30)
            }
          : undefined,
        notable: notableTrimmed,
        errors: errors.slice(0, 30),
        truncatedNotable: Math.max(0, notable.length - notableTrimmed.length)
      }
    } catch {
      /* table missing */
    }

    // --- approvals
    try {
      const rows = db
        .prepare(
          'SELECT created_at, decided_at, status, intent, decision_note, error, classifier FROM approvals WHERE (created_at >= ? AND created_at < ?) OR (decided_at >= ? AND decided_at < ?) ORDER BY created_at'
        )
        .all(start, end, start, end) as any[]
      const byStatus: Record<string, number> = {}
      const items: LiveDayLog['approvals']['items'] = []
      for (const r of rows) {
        const status = String(r.status)
        byStatus[status] = (byStatus[status] || 0) + 1
        const intent = safeJson(r.intent) || {}
        const classifier = safeJson(r.classifier) || {}
        items.push({
          time: String(r.created_at || r.decided_at || '').slice(11, 19),
          kind: intent.kind ? String(intent.kind) : undefined,
          product: intent.product ? String(intent.product) : undefined,
          status,
          summary: intent.summary ? String(intent.summary).slice(0, 180) : undefined,
          note: r.decision_note ? String(r.decision_note).slice(0, 200) : undefined,
          error: r.error ? String(r.error).slice(0, 200) : undefined,
          risk: classifier.risk ? String(classifier.risk) : undefined
        })
      }
      const maxItems = 60
      empty.approvals = {
        total: rows.length,
        byStatus,
        items: items.slice(0, maxItems),
        truncated: Math.max(0, items.length - maxItems)
      }
    } catch {
      /* table missing */
    }

    // --- audit
    try {
      const rows = db.prepare('SELECT ts, actor, action, detail FROM audit_log WHERE ts >= ? AND ts < ? ORDER BY ts').all(start, end) as any[]
      const events: LiveDayLog['audit']['events'] = []
      let settingsChanges = 0
      for (const r of rows) {
        const action = String(r.action || '')
        if (action === 'settings.update') settingsChanges++
        let detail = String(r.detail ?? '')
        if (action === 'settings.update') {
          const parsed = safeJson(detail)
          if (parsed && typeof parsed === 'object') {
            const keys = Object.keys(parsed)
            detail = `changed top-level: ${keys.join(', ')} — ${JSON.stringify(parsed).slice(0, 320)}`
          }
        }
        events.push({
          time: String(r.ts || '').slice(11, 19),
          actor: String(r.actor || ''),
          action,
          detail: detail.slice(0, 400)
        })
      }
      const maxEvents = 60
      empty.audit = {
        events: events.slice(0, maxEvents),
        settingsChanges,
        truncated: Math.max(0, events.length - maxEvents)
      }
    } catch {
      /* table missing */
    }
  } finally {
    db.close()
  }
  return empty
}

export function hasUsableLog(log: LiveDayLog): boolean {
  return Boolean(log.dayStats) || log.fills.count > 0 || log.decisions.total > 0 || log.approvals.total > 0
}

export function buildLessonPrompt(opts: { date: string; log: LiveDayLog; history: Lesson[]; historyLimit?: number }): string {
  const { date, log } = opts
  const limit = opts.historyLimit ?? 120
  const history = [...opts.history].sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit)
  const historyBlock = history.length
    ? history.map((l) => `- ${l.date} | key=${l.key} | ${l.title} — ${l.summary.slice(0, 180)}`).join('\n')
    : '(no previous lessons yet)'
  const dataJson = JSON.stringify(log, null, 2)
  return [
    'You are analysing ONE UTC day of an automated Coinbase spot trading bot ("Autopilot") to write its daily lesson.',
    'The bot trades USDC pairs with a daily net profit goal, trailing stops, take-profits, approvals and risk caps.',
    'Your job: write ONE plain-language, honest, specific lesson about what happened and what could have been better.',
    'The lesson is for the trader/owner to learn from. Use simple terms, explain jargon briefly, and ground every claim in the data below.',
    'Do NOT invent numbers or events that are not in the data. If the day was quiet or had no trades, the lesson can be about what the bot did or did not do.',
    '',
    `UTC day: ${date}`,
    '',
    'PREVIOUS LESSONS — do NOT repeat these topics, keys or titles. Choose a genuinely new lesson:',
    historyBlock,
    '',
    'Return ONLY a JSON object (no prose, no markdown fences) of this exact shape:',
    '{"lessons":[{"key":"kebab-case-topic-slug","title":"short memorable title","summary":"one-sentence takeaway","body":"markdown lesson body, 250-400 words, 2-4 short sections with simple headings and maybe bullets","tags":["2-5 lowercase tags"],"evidence":["2-6 short evidence strings with real numbers/times from the data"]}]}',
    'Provide exactly 3 candidate lessons ordered from most valuable to least valuable, all distinct topics.',
    'Each candidate must have a unique, descriptive key and a distinct angle; avoid duplicate topics among your own candidates too.',
    'The body should explain: what happened (with numbers), why it happened, what we learned, and what to do differently next time.',
    '',
    'LIVE LOG DATA FOR THE DAY (read-only digest):',
    dataJson
  ].join('\n')
}

export interface GenerateLessonOptions {
  date: string
  dir?: string
  model?: string
  prodDbPath?: string
  dryRun?: boolean
  force?: boolean
  timeoutMs?: number
  log?: (msg: string) => void
}

export interface GenerateLessonResult {
  date: string
  path: string | null
  lesson?: Lesson
  skipped?: boolean
  dryRun?: boolean
  prompt?: string
  attempts: number
  rejected?: { title: string; reason: string }[]
  usage?: { promptTokens: number; completionTokens: number; costUsd: number }
}

export async function generateDailyLesson(opts: GenerateLessonOptions): Promise<GenerateLessonResult> {
  const log = opts.log || (() => {})
  const dir = opts.dir || learningsDir()
  const existing = loadLessonsFromDir(dir)
  const existingForDay = existing.find((l) => l.date === opts.date)
  if (existingForDay && !opts.force) {
    log(`Lesson for ${opts.date} already exists: [${existingForDay.key}] ${existingForDay.title}`)
    return { date: opts.date, path: join(dir, `${opts.date}.json`), lesson: existingForDay, skipped: true, attempts: 0 }
  }
  const history = existing.filter((l) => l.date !== opts.date)
  const liveLog = collectLiveDayLog(opts.date, opts.prodDbPath)
  if (!hasUsableLog(liveLog)) {
    throw new Error(`No live trading logs recorded for ${opts.date}; refusing to publish an empty lesson`)
  }
  const model = opts.model || liveLog.settings?.llm?.model || DEFAULT_MODEL
  const basePrompt = buildLessonPrompt({ date: opts.date, log: liveLog, history })
  if (opts.dryRun) {
    return { date: opts.date, path: null, dryRun: true, prompt: basePrompt, attempts: 0 }
  }

  const rejected: { title: string; reason: string }[] = []
  let usage = { promptTokens: 0, completionTokens: 0, costUsd: 0 }
  let prompt = basePrompt
  let attempts = 0
  for (let attempt = 1; attempt <= 2; attempt++) {
    attempts = attempt
    if (attempt === 2) {
      prompt = `${basePrompt}\n\nIMPORTANT — your previous candidates were rejected, all duplicates or invalid:\n${rejected
        .slice(-8)
        .map((r) => `- "${r.title}": ${r.reason}`)
        .join('\n')}\nPropose 3 NEW, valid candidates with keys and titles that do NOT overlap the existing lessons listed above.`
    }
    log(`Asking ${model} for lesson candidates for ${opts.date} (attempt ${attempt}/2)…`)
    const res = await runOpencode(model, prompt, opts.timeoutMs ?? 180_000)
    usage = {
      promptTokens: usage.promptTokens + res.promptTokens,
      completionTokens: usage.completionTokens + res.completionTokens,
      costUsd: usage.costUsd + res.costUsd
    }
    if (!res.text) {
      log(`opencode returned no text${res.error ? `: ${res.error}` : ''}`)
      continue
    }
    const parsed = extractJson(res.text)
    const rawCandidates = extractLessonCandidates(parsed)
    if (!rawCandidates.length) {
      log('LLM response did not contain parsable lesson JSON candidates')
      rejected.push({ title: '(unparsable)', reason: 'response was not the expected JSON shape' })
      continue
    }
    for (const raw of rawCandidates) {
      const validated = sanitizeLessonCandidate(raw, opts.date, { model, source: 'llm' })
      if (!validated.ok) {
        rejected.push({ title: String(raw?.title || '(untitled)').slice(0, 80), reason: validated.error })
        continue
      }
      const dup = duplicateReason(validated.lesson, history)
      if (dup) {
        rejected.push({ title: validated.lesson.title, reason: dup.reason })
        continue
      }
      // Final guard: don't duplicate a lesson published by a concurrent run for the same day.
      const latest = loadLessonsFromDir(dir)
      if (latest.some((l) => l.date === opts.date) && !opts.force) {
        const found = latest.find((l) => l.date === opts.date)!
        return { date: opts.date, path: join(dir, `${opts.date}.json`), lesson: found, skipped: true, attempts }
      }
      const lesson = validated.lesson
      mkdirSync(dir, { recursive: true })
      const finalPath = join(dir, `${opts.date}.json`)
      const tmpPath = `${finalPath}.tmp-${process.pid}`
      writeFileSync(tmpPath, JSON.stringify(lesson, null, 2) + '\n')
      renameSync(tmpPath, finalPath)
      log(`Published lesson [${lesson.key}] ${lesson.title} → ${finalPath}`)
      return { date: opts.date, path: finalPath, lesson, attempts, rejected, usage }
    }
  }
  throw new Error(
    `No new unique lesson could be generated for ${opts.date} (rejected: ${rejected.map((r) => `${r.title} — ${r.reason}`).join('; ') || 'none'})`
  )
}
