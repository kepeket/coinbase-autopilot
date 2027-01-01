/**
 * Shared model + pure helpers for the daily "Learnings" feature.
 * One plain-language lesson per UTC day is generated from the previous day's live logs.
 * Kept free of Node imports so the renderer can use the same types/validators.
 */

export interface Lesson {
  /** UTC day the lesson is about (YYYY-MM-DD) */
  date: string
  /** stable topic slug (used for dedup) */
  key: string
  title: string
  summary: string
  /** markdown body */
  body: string
  tags: string[]
  evidence?: string[]
  createdAt: string
  model?: string
  source?: 'llm' | 'seed'
}

export interface LearningsList {
  dir: string
  lessons: Lesson[]
  error?: string
}

export interface LessonCandidate {
  key: string
  title: string
  summary?: string
  body: string
  tags?: string[]
  evidence?: string[]
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'it', 'this', 'that', 'these', 'those', 'from', 'as', 'at', 'by', 'but',
  'not', 'no', 'we', 'our', 'you', 'your', 'they', 'their', 'its', 'vs', 'after', 'before', 'when',
  'while', 'into', 'than', 'then', 'too', 'more', 'most', 'less', 'least', 'should', 'could',
  'would', 'can', 'will', 'did', 'do', 'does', 'had', 'has', 'have', 'so', 'if', 'about', 'over',
  'under', 'up', 'down', 'out', 'off', 'why', 'how', 'what', 'which', 'who', 'when', 'where'
])

export function normalizeLessonKey(input: unknown): string {
  return String(input ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
}

export function lessonTitleTokens(title: string): string[] {
  return String(title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t))
}

/** Jaccard similarity of significant title tokens (0..1). */
export function titleSimilarity(a: string, b: string): number {
  const ta = new Set(lessonTitleTokens(a))
  const tb = new Set(lessonTitleTokens(b))
  if (!ta.size || !tb.size) return 0
  let inter = 0
  for (const t of ta) if (tb.has(t)) inter++
  return inter / (ta.size + tb.size - inter)
}

/** Returns a duplicate reason when a candidate repeats an existing lesson's key or topic. */
export function duplicateReason(
  candidate: { key?: string; title: string },
  existing: Lesson[]
): { match: Lesson; reason: string } | null {
  const key = normalizeLessonKey(candidate.key)
  if (key) {
    for (const l of existing) {
      if (normalizeLessonKey(l.key) === key) return { match: l, reason: `same topic key "${key}" (already covered ${l.date})` }
    }
  }
  for (const l of existing) {
    if (titleSimilarity(candidate.title, l.title) >= 0.7) {
      return { match: l, reason: `title too similar to existing lesson "${l.title}" (${l.date})` }
    }
  }
  return null
}

export function extractLessonCandidates(parsed: any): any[] {
  if (!parsed) return []
  if (Array.isArray(parsed)) return parsed
  if (Array.isArray(parsed.lessons)) return parsed.lessons
  if (Array.isArray(parsed.candidates)) return parsed.candidates
  if (typeof parsed === 'object' && (parsed.key || parsed.title)) return [parsed]
  return []
}

export function sanitizeLessonCandidate(
  raw: any,
  date: string,
  opts: { model?: string; source?: 'llm' | 'seed' } = {}
): { ok: true; lesson: Lesson } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'not an object' }
  if (!DATE_RE.test(date)) return { ok: false, error: 'bad date' }
  const key = normalizeLessonKey(raw.key)
  const title = String(raw.title ?? '').trim().slice(0, 160)
  const summary = String(raw.summary ?? '').trim().slice(0, 400) || title
  const body = String(raw.body ?? raw.body_md ?? raw.markdown ?? '').trim().slice(0, 12000)
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t: any) => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 8)
    : []
  const evidenceRaw = Array.isArray(raw.evidence) ? raw.evidence : []
  const evidence = evidenceRaw
    .map((e: any) => (typeof e === 'string' ? e : JSON.stringify(e)))
    .map((s: string) => s.trim().slice(0, 260))
    .filter(Boolean)
    .slice(0, 12)
  if (!key) return { ok: false, error: 'missing key' }
  if (title.length < 6) return { ok: false, error: 'title too short' }
  if (body.length < 80) return { ok: false, error: 'body too short' }
  return {
    ok: true,
    lesson: {
      date,
      key,
      title,
      summary,
      body,
      tags,
      evidence: evidence.length ? evidence : undefined,
      createdAt: new Date().toISOString(),
      model: opts.model,
      source: opts.source || 'llm'
    }
  }
}

/** Validate a lesson read from disk (keeps stored createdAt/model/source). */
export function parseStoredLesson(raw: any, fallbackDate?: string): Lesson | null {
  if (!raw || typeof raw !== 'object') return null
  const date = String(raw.date || fallbackDate || '')
  if (!DATE_RE.test(date)) return null
  const key = normalizeLessonKey(raw.key)
  const title = String(raw.title ?? '').trim()
  const body = String(raw.body ?? '').trim()
  if (!key || title.length < 3 || body.length < 20) return null
  const tags = Array.isArray(raw.tags) ? raw.tags.map((t: any) => String(t).toLowerCase()).filter(Boolean) : []
  const evidence = Array.isArray(raw.evidence)
    ? raw.evidence.map((e: any) => String(e)).filter(Boolean)
    : undefined
  return {
    date,
    key,
    title,
    summary: String(raw.summary ?? '').trim() || title,
    body,
    tags,
    evidence: evidence && evidence.length ? evidence : undefined,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date(0).toISOString(),
    model: typeof raw.model === 'string' && raw.model ? raw.model : undefined,
    source: raw.source === 'seed' ? 'seed' : raw.source === 'llm' ? 'llm' : undefined
  }
}
