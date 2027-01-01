import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseStoredLesson, type LearningsList, type Lesson } from '../shared/learnings'

/** Read daily lesson JSON files published by the scheduled `learnings` CLI job. */
export function listLearnings(dir: string): LearningsList {
  if (!existsSync(dir)) return { dir, lessons: [] }
  let files: string[] = []
  try {
    files = readdirSync(dir)
  } catch (e: any) {
    return { dir, lessons: [], error: String(e?.message || e) }
  }
  const lessons: Lesson[] = []
  for (const f of files) {
    const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(f)
    if (!m) continue
    try {
      const parsed = parseStoredLesson(JSON.parse(readFileSync(join(dir, f), 'utf8')), m[1])
      if (parsed) lessons.push(parsed)
    } catch {
      /* ignore corrupt/unreadable lesson file */
    }
  }
  lessons.sort((a, b) => b.date.localeCompare(a.date))
  return { dir, lessons }
}
