import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  StrategyBench,
  StrategyEntry,
  StrategyRegistry
} from '../../shared/strategies'

/** Canonical strategies store: production userData so app + CLI share the same files. */
export function strategiesDir(): string {
  return process.env.STRATEGY_DIR || join(homedir(), 'Library', 'Application Support', 'coinbase-trader-autopilot', 'strategies')
}

export const BUILTIN_ID = 'builtin'

export function builtinEntry(active: boolean): StrategyEntry {
  return {
    id: BUILTIN_ID,
    name: 'Built-in strategy',
    description: 'Production StrategyEngine driven by the current live settings.',
    date: '',
    createdAt: '',
    parentId: '',
    codeFile: '',
    benchFile: 'bench/builtin.json',
    status: 'builtin',
    eligibility: { eligible: false, reasons: ['Built-in strategy is the default fallback'] }
  }
}

export function registryPath(dir = strategiesDir()): string {
  return join(dir, 'registry.json')
}

export function readRegistry(dir = strategiesDir()): StrategyRegistry {
  const fallback: StrategyRegistry = { activeId: BUILTIN_ID, updatedAt: new Date(0).toISOString(), entries: [builtinEntry(false)] }
  if (!existsSync(registryPath(dir))) return fallback
  try {
    const raw = JSON.parse(readFileSync(registryPath(dir), 'utf8'))
    const activeId = typeof raw?.activeId === 'string' && raw.activeId ? raw.activeId : BUILTIN_ID
    let entries: StrategyEntry[] = Array.isArray(raw?.entries) ? raw.entries.filter((e: any) => e && typeof e.id === 'string') : []
    if (!entries.some((e) => e.id === BUILTIN_ID)) entries = [builtinEntry(false), ...entries]
    return { activeId, updatedAt: String(raw?.updatedAt || new Date(0).toISOString()), entries }
  } catch {
    return fallback
  }
}

export function writeRegistry(dir: string, reg: StrategyRegistry): void {
  mkdirSync(join(dir, 'code'), { recursive: true })
  mkdirSync(join(dir, 'bench'), { recursive: true })
  const next = { ...reg, updatedAt: new Date().toISOString() }
  const finalPath = registryPath(dir)
  const tmp = `${finalPath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n')
  renameSync(tmp, finalPath)
}

export function readCode(dir: string, entry: Pick<StrategyEntry, 'codeFile'>): string | null {
  if (!entry.codeFile) return null
  const p = join(dir, entry.codeFile)
  if (!existsSync(p)) return null
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

export function readBench(dir: string, entry: Pick<StrategyEntry, 'benchFile'>): StrategyBench | null {
  if (!entry.benchFile) return null
  const p = join(dir, entry.benchFile)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

export function benchPathFor(id: string): string {
  return `bench/${id}.json`
}

export function codePathFor(id: string): string {
  return `code/${id}.js`
}

export function writeStrategyCode(dir: string, id: string, code: string): string {
  const rel = codePathFor(id)
  const p = join(dir, rel)
  mkdirSync(join(dir, 'code'), { recursive: true })
  const tmp = `${p}.tmp-${process.pid}`
  writeFileSync(tmp, code.endsWith('\n') ? code : code + '\n')
  renameSync(tmp, p)
  return rel
}

export function writeStrategyBench(dir: string, id: string, bench: StrategyBench): string {
  const rel = benchPathFor(id)
  const p = join(dir, rel)
  mkdirSync(join(dir, 'bench'), { recursive: true })
  const tmp = `${p}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(bench, null, 2) + '\n')
  renameSync(tmp, p)
  return rel
}

export function codeHash(code: string): string {
  return createHash('sha256').update(code).digest('hex').slice(0, 12)
}

export function parseStrategyEntries(reg: StrategyRegistry, activeId: string): { activeId: string; entries: StrategyEntry[] } {
  return {
    activeId,
    entries: reg.entries.map((e) => ({ ...e, status: e.id === BUILTIN_ID ? 'builtin' : e.status }))
  }
}
