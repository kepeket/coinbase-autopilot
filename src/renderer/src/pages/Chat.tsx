import React, { useEffect, useRef, useState } from 'react'
import { Send, Bot, User, Check, Sparkles } from 'lucide-react'
import type { ChatMessage, DashboardState } from '../../../shared/types'
import { Badge, Button, Card, timeAgo } from '../ui'

const SUGGESTIONS = [
  'Set the daily goal to 4%',
  'Tighten the trailing stop to 5%',
  'Lower max positions to 1',
  'Require approval for new entries and make ratchets automatic'
]

export default function Chat({ state, refresh }: { state: DashboardState; refresh: () => Promise<void> }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [applying, setApplying] = useState<number | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const messages = state.chat

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length, sending])

  async function send(textOverride?: string) {
    const content = (textOverride ?? text).trim()
    if (!content || sending) return
    setText('')
    setSending(true)
    try {
      await window.api.chat.send(content)
      await refresh()
    } catch (e) {
      console.error(e)
    } finally {
      setSending(false)
    }
  }

  async function applyPatch(id: number) {
    setApplying(id)
    try {
      await window.api.chat.apply(id)
      await refresh()
    } finally {
      setApplying(null)
    }
  }

  return (
    <div className="flex h-[calc(100vh-158px)] min-h-[420px] flex-col gap-3">
      <Card className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
            <Sparkles size={15} className="text-violet-400" /> Steer the bot
          </div>
          <span className="text-[11px] text-slate-500">
            {state.settings.llm.enabled ? state.settings.llm.model : 'LLM disabled'}
          </span>
        </div>
        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-violet-500/15 text-violet-300">
                <Bot size={22} />
              </div>
              <div className="text-sm font-medium text-slate-300">Ask the bot to adjust how it trades</div>
              <div className="max-w-md text-xs leading-relaxed text-slate-500">
                Requests are turned into validated settings changes you can apply. Trading mode, kill switch and approvals always stay under your direct control.
              </div>
              <div className="mt-1 flex flex-wrap justify-center gap-2">
                {SUGGESTIONS.map((s) => (
                  <button key={s} onClick={() => send(s)} className="rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 text-[11px] text-slate-300 transition hover:border-violet-400/30 hover:bg-violet-500/10">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m: ChatMessage, i) => {
              const mine = m.role === 'user'
              return (
                <div key={m.id ?? i} className={'flex gap-2.5 ' + (mine ? 'justify-end' : 'justify-start')}>
                  {!mine ? (
                    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-violet-500/15 text-violet-300">
                      <Bot size={15} />
                    </div>
                  ) : null}
                  <div className="max-w-[78%] space-y-1.5">
                    <div
                      className={
                        'whitespace-pre-wrap rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed ' +
                        (mine ? 'rounded-br-md bg-sky-500/20 text-sky-50' : 'rounded-bl-md border border-white/[0.07] bg-white/[0.04] text-slate-200')
                      }
                    >
                      {m.content}
                    </div>
                    {m.proposedPatch ? (
                      <div className="rounded-xl border border-violet-400/25 bg-violet-500/[0.07] p-3 text-xs">
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 font-medium text-violet-200">
                            Proposed settings change
                            {m.applied ? <Badge tone="green">applied</Badge> : <Badge tone="violet">needs your OK</Badge>}
                          </span>
                          {!m.applied && m.id != null ? (
                            <Button size="sm" variant="primary" disabled={applying === m.id} onClick={() => applyPatch(m.id!)}>
                              <Check size={13} /> {applying === m.id ? 'Applying…' : 'Apply'}
                            </Button>
                          ) : null}
                        </div>
                        <pre className="max-h-48 overflow-auto rounded-lg bg-black/40 p-2 text-[10px] leading-relaxed text-slate-300">{JSON.stringify(m.proposedPatch, null, 2)}</pre>
                      </div>
                    ) : null}
                    <div className={'text-[10px] text-slate-500 ' + (mine ? 'text-right' : '')}>{timeAgo(m.ts)}</div>
                  </div>
                  {mine ? (
                    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-sky-500/20 text-sky-300">
                      <User size={15} />
                    </div>
                  ) : null}
                </div>
              )
            })
          )}
          {sending ? (
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-violet-500/15 text-violet-300">
                <Bot size={15} />
              </div>
              <span className="pulse-soft">Thinking via opencode…</span>
            </div>
          ) : null}
          <div ref={bottomRef} />
        </div>
        <div className="border-t border-white/[0.06] p-3">
          <div className="flex items-end gap-2">
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void send()
                }
              }}
              rows={2}
              placeholder="Tell the bot what to change… (Enter to send, Shift+Enter for a new line)"
              className="min-h-[42px] flex-1 resize-none rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-sm text-slate-100 outline-none transition placeholder:text-slate-600 focus:border-violet-400/40 focus:ring-2 focus:ring-violet-400/10"
            />
            <Button variant="primary" disabled={sending || !text.trim()} onClick={() => send()}>
              <Send size={15} />
            </Button>
          </div>
        </div>
      </Card>
    </div>
  )
}
