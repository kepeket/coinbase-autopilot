import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Db } from '../db'
import { ACTION_KINDS, type ActionKind, type Intent, type LlmSettings, type PolicyMode, type Settings } from '../../shared/types'
import { mergeSettings } from '../../shared/defaults'

export interface LlmResult {
  text: string | null
  promptTokens: number
  completionTokens: number
  costUsd: number
  rawError?: string
}

interface OpencodeRunResult extends LlmResult {
  error?: string
}

export function runOpencode(model: string, prompt: string, timeoutMs = 90_000): Promise<OpencodeRunResult> {
  return new Promise((resolve) => {
    const args = ['run', '--format', 'json', '--model', model, prompt]
    const child = execFile(
      'opencode',
      args,
      { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, cwd: process.env.HOME || process.cwd() },
      (err, stdout, stderr) => {
        const text = parseOpencodeEvents(String(stdout || ''))
        if (err && !text.text) {
          resolve({
            text: null,
            promptTokens: text.promptTokens,
            completionTokens: text.completionTokens,
            costUsd: text.costUsd,
            error: (String(stderr || '') || err.message || 'opencode failed').slice(0, 400)
          })
          return
        }
        resolve(text)
      }
    )
    child.stdin?.end()
  })
}

function parseOpencodeEvents(stdout: string): LlmResult {
  let text = ''
  let promptTokens = 0
  let completionTokens = 0
  let costUsd = 0
  for (const line of stdout.split(/\r?\n/)) {
    const l = line.trim()
    if (!l || !l.startsWith('{')) continue
    try {
      const ev = JSON.parse(l)
      if (ev.type === 'text' && ev.part?.text) text += ev.part.text
      if (ev.type === 'step_finish' && ev.part) {
        const t = ev.part.tokens || {}
        promptTokens += Number(t.input || 0)
        completionTokens += Number(t.output || 0)
        costUsd += Number(ev.part.cost || 0)
      }
    } catch {
      /* ignore non-json line */
    }
  }
  return { text: text || null, promptTokens, completionTokens, costUsd }
}

export function extractJson(text: string | null): any | null {
  if (!text) return null
  let s = text.trim()
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) s = fence[1].trim()
  const first = s.indexOf('{')
  const last = s.lastIndexOf('}')
  if (first >= 0 && last > first) s = s.slice(first, last + 1)
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

export interface ClassifierVerdict {
  risk: 'low' | 'medium' | 'high'
  recommendation: 'approve' | 'reject' | 'review'
  reason: string
}

export interface ChatResult {
  reply: string
  proposedPatch: Partial<Settings> | null
}

export interface ChatContext {
  settings: Settings
  summary: string
}

function num(v: any): number | undefined {
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}
function bool(v: any): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

/** Sanitize an LLM-proposed settings patch: only known safe keys, modes validated. */
export function sanitizeSettingsPatch(raw: any): Partial<Settings> | null {
  if (!raw || typeof raw !== 'object') return null
  const out: any = {}
  if (raw.goalType === 'pct' || raw.goalType === 'amount') out.goalType = raw.goalType
  if (num(raw.goalValue) !== undefined && (num(raw.goalValue) as number) > 0) out.goalValue = num(raw.goalValue)
  if (num(raw.cycleMinutes) !== undefined && (num(raw.cycleMinutes) as number) >= 1 && (num(raw.cycleMinutes) as number) <= 120) {
    out.cycleMinutes = Math.round(num(raw.cycleMinutes) as number)
  }
  if (num(raw.monitorSeconds) !== undefined && (num(raw.monitorSeconds) as number) >= 10 && (num(raw.monitorSeconds) as number) <= 600) {
    out.monitorSeconds = Math.round(num(raw.monitorSeconds) as number)
  }
  if (raw.universe && typeof raw.universe === 'object') {
    const u: any = {}
    if (bool(raw.universe.includeMajors) !== undefined) u.includeMajors = bool(raw.universe.includeMajors)
    if (bool(raw.universe.excludeStablecoins) !== undefined) u.excludeStablecoins = bool(raw.universe.excludeStablecoins)
    if (num(raw.universe.minVolumeUsd) !== undefined) u.minVolumeUsd = Math.max(0, num(raw.universe.minVolumeUsd) as number)
    if (num(raw.universe.maxSpreadBps) !== undefined) u.maxSpreadBps = Math.max(1, num(raw.universe.maxSpreadBps) as number)
    if (Object.keys(u).length) out.universe = u
  }
  if (raw.llm && typeof raw.llm === 'object') {
    const l: any = {}
    if (bool(raw.llm.enabled) !== undefined) l.enabled = bool(raw.llm.enabled)
    if (bool(raw.llm.classifyEnabled) !== undefined) l.classifyEnabled = bool(raw.llm.classifyEnabled)
    if (typeof raw.llm.model === 'string' && raw.llm.model.length < 120) l.model = raw.llm.model
    if (Object.keys(l).length) out.llm = l
  }
  if (raw.policy && typeof raw.policy === 'object') {
    const pol: any = {}
    if (raw.policy.matrix && typeof raw.policy.matrix === 'object') {
      const m: any = {}
      for (const k of ACTION_KINDS) {
        const mode = raw.policy.matrix[k]
        if (mode === 'auto' || mode === 'approval' || mode === 'forbidden') m[k as ActionKind] = mode as PolicyMode
      }
      if (Object.keys(m).length) pol.matrix = m
    }
    if (raw.policy.caps && typeof raw.policy.caps === 'object') {
      const caps: any = {}
      const capKeys = [
        'maxPositions',
        'maxPositionPct',
        'dailyLossPct',
        'cooldownMinutes',
        'maxOrderUsdc',
        'autoEntryMaxUsdc',
        'minScore',
        'minRiskReward',
        'tpAtrMult',
        'tpTrailPct',
        'highVolSharePct',
        'highVolMinRR',
        'highVolAtrPct',
        'highVolScoreMin',
        'trailAtrMult',
        'trailMinPct',
        'trailMaxPct',
        'swingTrailMult',
        'swingTrailMinPct',
        'swingTrailMaxPct',
        'trailPct',
        'trailMinStepPct',
        'trailThrottleSec',
        'limitGapPct',
        'entryOrderTtlMinutes'
      ]
      for (const k of capKeys) {
        if (num(raw.policy.caps[k]) !== undefined) caps[k] = num(raw.policy.caps[k])
      }
      if (bool(raw.policy.caps.highVolAutoApprove) !== undefined) {
        caps.highVolAutoApprove = bool(raw.policy.caps.highVolAutoApprove)
      }
      if (raw.policy.caps.entryPriceMode === 'bid' || raw.policy.caps.entryPriceMode === 'nearAsk') {
        caps.entryPriceMode = raw.policy.caps.entryPriceMode
      }
      if (Object.keys(caps).length) pol.caps = caps
    }
    if (raw.policy.overdrive && typeof raw.policy.overdrive === 'object') {
      const o: any = {}
      if (num(raw.policy.overdrive.trailFactor) !== undefined) o.trailFactor = Math.min(1, Math.max(0.1, num(raw.policy.overdrive.trailFactor) as number))
      if (num(raw.policy.overdrive.sizeFactor) !== undefined) o.sizeFactor = Math.min(1, Math.max(0, num(raw.policy.overdrive.sizeFactor) as number))
      if (bool(raw.policy.overdrive.floorEnabled) !== undefined) o.floorEnabled = bool(raw.policy.overdrive.floorEnabled)
      if (num(raw.policy.overdrive.floorCushionPct) !== undefined) {
        o.floorCushionPct = Math.min(0.05, Math.max(0, num(raw.policy.overdrive.floorCushionPct) as number))
      }
      if (Object.keys(o).length) pol.overdrive = o
    }
    if (Object.keys(pol).length) out.policy = pol
  }
  // validate by merging onto defaults; ensure patch is non-empty
  if (!Object.keys(out).length) return null
  mergeSettings(out)
  return out as Partial<Settings>
}

export class LlmService {
  constructor(private db: Db) {}

  private async call(model: string, prompt: string, purpose: string, timeoutMs = 90_000): Promise<string | null> {
    const r = await runOpencode(model, prompt, timeoutMs)
    const ts = new Date().toISOString()
    if (r.promptTokens || r.completionTokens || r.costUsd || r.text) {
      this.db.addLlmUsage({
        ts,
        model,
        promptTokens: r.promptTokens,
        completionTokens: r.completionTokens,
        costUsd: r.costUsd,
        purpose
      })
    }
    if (!r.text && r.error) this.db.addAudit('llm', 'error', { purpose, error: r.error })
    return r.text
  }

  async classify(settings: Settings, intent: Intent, stateSummary: string): Promise<ClassifierVerdict | null> {
    if (!settings.llm.enabled || !settings.llm.classifyEnabled) return null
    const prompt = [
      'You are the risk classifier inside an automated Coinbase spot trading bot.',
      'You NEVER execute anything. Classify the proposed action for the human approval inbox.',
      'Reply with ONLY a JSON object: {"risk":"low|medium|high","recommendation":"approve|reject|review","reason":"one short sentence"}',
      '',
      'Risk settings (JSON):',
      JSON.stringify({ goalType: settings.goalType, goalValue: settings.goalValue, caps: settings.policy.caps, matrix: settings.policy.matrix }),
      '',
      'Portfolio state:',
      stateSummary.slice(0, 2500),
      '',
      'Proposed action:',
      JSON.stringify(intent).slice(0, 2500)
    ].join('\n')
    const text = await this.call(settings.llm.model, prompt, 'classify', 45_000)
    const parsed = extractJson(text)
    if (!parsed || typeof parsed !== 'object') return null
    const risk = ['low', 'medium', 'high'].includes(parsed.risk) ? parsed.risk : 'medium'
    const rec = ['approve', 'reject', 'review'].includes(parsed.recommendation) ? parsed.recommendation : 'review'
    return { risk, recommendation: rec, reason: String(parsed.reason || '').slice(0, 400) }
  }

  async chat(settings: Settings, userMessage: string, stateSummary: string): Promise<ChatResult | null> {
    if (!settings.llm.enabled) return null
    const prompt = [
      'You are the assistant inside a Coinbase spot trading bot desktop app (USDC quote, daily net goal).',
      'The user can steer the bot through you. Reply with ONLY a JSON object of shape:',
      '{"reply":"...","proposedPatch": null | a partial settings object}',
      'You may propose changes ONLY to these settings: goalType ("pct"|"amount"), goalValue, cycleMinutes, monitorSeconds,',
      'universe {includeMajors, minVolumeUsd, maxSpreadBps, excludeStablecoins},',
      'llm {enabled, model, classifyEnabled},',
      'policy {matrix {(action): "auto"|"approval"|"forbidden"}, caps {maxPositions, maxPositionPct, dailyLossPct, cooldownMinutes,',
      'maxOrderUsdc, autoEntryMaxUsdc, minScore, minRiskReward, tpAtrMult, tpTrailPct, highVolSharePct, highVolMinRR, highVolAtrPct, highVolScoreMin, highVolAutoApprove, trailAtrMult, trailMinPct, trailMaxPct, swingTrailMult, swingTrailMinPct, swingTrailMaxPct, trailPct, trailMinStepPct, trailThrottleSec, limitGapPct, entryPriceMode ("bid"|"nearAsk"), entryOrderTtlMinutes},',
      'overdrive {trailFactor, sizeFactor, floorEnabled, floorCushionPct}}.',
      'Do NOT propose trading mode (paper/live) or kill switch changes; tell the user to use the UI for those.',
      'Only propose a patch when the user asks to change settings; otherwise proposedPatch must be null.',
      'Valid action keys: ' + ACTION_KINDS.join(', ') + '.',
      'Be concise, honest about risk, never promise returns. Reminder: the daily goal is aggressive and can lose money.',
      '',
      'Current settings JSON:',
      JSON.stringify(settings).slice(0, 4000),
      '',
      'Current bot/portfolio state:',
      stateSummary.slice(0, 3000),
      '',
      'User message:',
      userMessage.slice(0, 2000)
    ].join('\n')
    const text = await this.call(settings.llm.model, prompt, 'chat', 90_000)
    if (!text) return null
    const parsed = extractJson(text)
    if (!parsed || typeof parsed !== 'object' || typeof parsed.reply !== 'string') {
      return { reply: text.slice(0, 4000), proposedPatch: null }
    }
    return {
      reply: String(parsed.reply).slice(0, 4000),
      proposedPatch: sanitizeSettingsPatch(parsed.proposedPatch)
    }
  }
}
