import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { CalendarDays, ChevronDown, ChevronRight, Lightbulb, RefreshCw, Search } from 'lucide-react'
import type { Lesson, LearningsList } from '../../../shared/learnings'
import { Badge, Button, Card, EmptyState, inputCls, tsShort } from '../ui'

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={`${keyPrefix}-${i}`} className="font-semibold text-slate-100">
          {part.slice(2, -2)}
        </strong>
      )
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code key={`${keyPrefix}-${i}`} className="rounded bg-white/[0.07] px-1 py-0.5 font-mono text-[11px] text-emerald-200">
          {part.slice(1, -1)}
        </code>
      )
    }
    return <React.Fragment key={`${keyPrefix}-${i}`}>{part}</React.Fragment>
  })
}

/** Minimal, safe markdown renderer (headings, bullets, bold, inline code) — no HTML injection. */
function MarkdownBody({ body }: { body: string }) {
  const blocks: React.ReactNode[] = []
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  let bullets: string[] = []
  let para: string[] = []
  const flushBullets = () => {
    if (!bullets.length) return
    const items = bullets
    bullets = []
    blocks.push(
      <ul key={`ul-${blocks.length}`} className="ml-4 list-disc space-y-1">
        {items.map((item, i) => (
          <li key={i}>{renderInline(item, `b-${blocks.length}-${i}`)}</li>
        ))}
      </ul>
    )
  }
  const flushPara = () => {
    if (!para.length) return
    const text = para.join(' ')
    para = []
    blocks.push(<p key={`p-${blocks.length}`}>{renderInline(text, `p-${blocks.length}`)}</p>)
  }
  for (const raw of lines) {
    const t = raw.trim()
    if (!t) {
      flushPara()
      flushBullets()
      continue
    }
    if (/^#{1,6}\s+/.test(t)) {
      flushPara()
      flushBullets()
      blocks.push(
        <h4 key={`h-${blocks.length}`} className="pt-1 text-[12px] font-semibold uppercase tracking-wider text-slate-200">
          {renderInline(t.replace(/^#{1,6}\s+/, ''), `h-${blocks.length}`)}
        </h4>
      )
      continue
    }
    if (/^[-*]\s+/.test(t)) {
      flushPara()
      bullets.push(t.replace(/^[-*]\s+/, ''))
      continue
    }
    if (/^\d+\.\s+/.test(t)) {
      flushPara()
      bullets.push(t.replace(/^\d+\.\s+/, ''))
      continue
    }
    para.push(t)
  }
  flushPara()
  flushBullets()
  return <div className="space-y-2.5 text-[13px] leading-relaxed text-slate-300">{blocks}</div>
}

function formatLessonDate(date: string): string {
  const d = new Date(`${date}T00:00:00.000Z`)
  if (!Number.isFinite(d.getTime())) return date
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

export default function LearningsPage() {
  const [data, setData] = useState<LearningsList | null>(null)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [tag, setTag] = useState<string | null>(null)
  const [open, setOpen] = useState<Record<string, boolean>>({})

  const load = useCallback(async () => {
    setLoading(true)
    setErr(null)
    try {
      const res = await window.api.learnings.list()
      if (res && 'error' in res && res.error) {
        setErr(String(res.error))
        setData(null)
      } else {
        setData(res)
        setOpen((prev) => {
          const next = { ...prev }
          next[res.lessons[0]?.date ?? ''] = true
          return next
        })
      }
    } catch (e: any) {
      setErr(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const lessons = data?.lessons ?? []
  const tags = useMemo(() => {
    const s = new Set<string>()
    for (const l of lessons) for (const t of l.tags || []) s.add(t)
    return [...s].sort()
  }, [lessons])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return lessons.filter((l) => {
      if (tag && !(l.tags || []).includes(tag)) return false
      if (!q) return true
      return [l.title, l.summary, l.body, l.key, ...(l.tags || []), ...(l.evidence || [])].join(' ').toLowerCase().includes(q)
    })
  }, [lessons, query, tag])

  const toggle = (date: string) => setOpen((prev) => ({ ...prev, [date]: !prev[date] }))

  return (
    <div className="space-y-4">
      <Card className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <Lightbulb size={16} className="text-amber-300" /> Daily learnings
              <Badge tone="amber">{lessons.length} lesson{lessons.length === 1 ? '' : 's'}</Badge>
            </div>
            <p className="mt-1 max-w-2xl text-xs leading-relaxed text-slate-400">
              One plain-language lesson per UTC day, generated after midnight from the day's live fills, decisions, approvals, audit
              events and daily report. Duplicate topics are rejected automatically. Learnings are stored locally in{' '}
              <code className="font-mono text-[11px] text-slate-500">userData/learnings/</code>.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
          </Button>
        </div>

        {lessons.length > 0 ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
              <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search lessons…"
                className={inputCls + ' pl-8'}
              />
            </div>
            {tags.length ? (
              <div className="flex flex-wrap gap-1.5">
                <button
                  onClick={() => setTag(null)}
                  className={
                    'rounded-full border px-2 py-0.5 text-[11px] transition ' +
                    (tag === null ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300' : 'border-white/10 text-slate-400 hover:text-slate-200')
                  }
                >
                  all
                </button>
                {tags.map((t) => (
                  <button
                    key={t}
                    onClick={() => setTag(tag === t ? null : t)}
                    className={
                      'rounded-full border px-2 py-0.5 text-[11px] transition ' +
                      (tag === t ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300' : 'border-white/10 text-slate-400 hover:text-slate-200')
                    }
                  >
                    {t}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </Card>

      {err ? (
        <div className="rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{err}</div>
      ) : null}

      {!loading && !err && lessons.length === 0 ? (
        <EmptyState
          icon={<Lightbulb size={22} />}
          title="No lessons published yet"
          sub="The scheduled job (UTC 00:05 daily) reviews the day that just closed and publishes one lesson here. It retries hourly until the lesson for yesterday exists."
        />
      ) : null}

      {!loading && lessons.length > 0 && filtered.length === 0 ? (
        <EmptyState icon={<Search size={20} />} title="No matching lessons" sub="Try a different search or clear the tag filter." />
      ) : null}

      <div className="space-y-3">
        {filtered.map((lesson: Lesson) => {
          const isOpen = Boolean(open[lesson.date])
          return (
            <Card key={lesson.date} className="overflow-hidden">
              <button
                type="button"
                onClick={() => toggle(lesson.date)}
                className="flex w-full items-start gap-3 px-4 py-3 text-left transition hover:bg-white/[0.02]"
              >
                <span className="mt-0.5 text-slate-500">{isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                    <span className="inline-flex items-center gap-1 text-slate-400">
                      <CalendarDays size={12} /> {formatLessonDate(lesson.date)}
                    </span>
                    <span className="font-mono text-[10px] text-slate-600">{lesson.key}</span>
                    {lesson.source === 'seed' ? <Badge tone="slate">seed</Badge> : null}
                  </div>
                  <div className="mt-1 text-sm font-semibold text-slate-100">{lesson.title}</div>
                  {lesson.summary && lesson.summary !== lesson.title ? (
                    <div className="mt-1 text-xs text-slate-400">{lesson.summary}</div>
                  ) : null}
                  {lesson.tags?.length ? (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {lesson.tags.map((t) => (
                        <Badge key={t} tone="violet">
                          {t}
                        </Badge>
                      ))}
                    </div>
                  ) : null}
                </div>
              </button>
              {isOpen ? (
                <div className="border-t border-white/[0.05] px-4 pb-4 pl-11 pt-3">
                  <MarkdownBody body={lesson.body} />
                  {lesson.evidence?.length ? (
                    <div className="mt-4 rounded-xl border border-white/[0.06] bg-black/20 p-3">
                      <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Evidence from the logs</div>
                      <ul className="space-y-1 text-[11px] leading-relaxed text-slate-400">
                        {lesson.evidence.map((e, i) => (
                          <li key={i} className="flex gap-1.5">
                            <span className="text-slate-600">•</span>
                            <span>{e}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-[10px] text-slate-600">
                    <span>generated {tsShort(lesson.createdAt)}</span>
                    {lesson.model ? <span>· {lesson.model}</span> : null}
                  </div>
                </div>
              ) : null}
            </Card>
          )
        })}
      </div>
    </div>
  )
}
