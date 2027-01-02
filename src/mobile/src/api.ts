import type {
  CompanionAlertsPayload,
  CompanionApprovalsPayload,
  CompanionApprovalDecisionResult,
  CompanionChatPayload,
  CompanionLearningsPayload,
  CompanionOverview,
  CompanionPushSubscribeResult,
  CompanionPushSubscriptionInput,
  CompanionSessionInfo,
  CompanionStrategyDetailPayload,
  CompanionStrategyListPayload
} from '@shared/companion'

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message)
    this.name = 'ApiError'
  }
}

let csrfToken = ''
let unauthorizedHandler: (() => void) | null = null

export function setCsrfToken(token: string): void {
  csrfToken = token || ''
}

export function onUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler
}

interface RequestOpts {
  method?: 'GET' | 'POST'
  body?: unknown
  skipCsrf?: boolean
}

async function request<T>(path: string, opts: RequestOpts = {}): Promise<T> {
  const method = opts.method || 'GET'
  // The ngrok-skip-browser-warning header is ignored by other hosts; it keeps free ngrok tunnels from
  // returning its HTML interstitial for JSON calls (top-level navigation may still ask once).
  const headers: Record<string, string> = { Accept: 'application/json', 'ngrok-skip-browser-warning': '1' }
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  if (method !== 'GET' && !opts.skipCsrf && csrfToken) headers['X-Companion-CSRF'] = csrfToken
  let res: Response
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    })
  } catch {
    throw new ApiError(0, 'Cannot reach the laptop')
  }
  let data: any = null
  try {
    data = await res.json()
  } catch {
    data = null
  }
  if (res.status === 401) {
    unauthorizedHandler?.()
    throw new ApiError(401, data?.error || 'Not paired')
  }
  if (!res.ok) throw new ApiError(res.status, data?.error || `Request failed (${res.status})`)
  return data as T
}

export type SessionResponse = CompanionSessionInfo | { authenticated: false }

export const api = {
  session: () => request<SessionResponse>('/api/session'),
  pair: (code: string, deviceName: string) =>
    request<CompanionSessionInfo>('/api/pair', { method: 'POST', body: { code, deviceName }, skipCsrf: true }),
  logout: () => request<{ ok: boolean }>('/api/logout', { method: 'POST' }),
  overview: () => request<CompanionOverview>('/api/overview'),
  approvals: () => request<CompanionApprovalsPayload>('/api/approvals'),
  decide: (id: string, decision: 'approve' | 'deny', note?: string) =>
    request<CompanionApprovalDecisionResult>(`/api/approvals/${encodeURIComponent(id)}/decision`, {
      method: 'POST',
      body: { decision, note }
    }),
  alerts: () => request<CompanionAlertsPayload>('/api/alerts'),
  markAlertsRead: (lastId: number) => request<{ ok: boolean; lastReadAlertId: number }>('/api/alerts/read', { method: 'POST', body: { lastId } }),
  pushSubscribe: (subscription: CompanionPushSubscriptionInput) =>
    request<CompanionPushSubscribeResult>('/api/push/subscribe', { method: 'POST', body: subscription }),
  pushUnsubscribe: (endpoint: string) => request<{ ok: boolean }>('/api/push/unsubscribe', { method: 'POST', body: { endpoint } }),
  learnings: () => request<CompanionLearningsPayload>('/api/learnings'),
  strategies: () => request<CompanionStrategyListPayload>('/api/strategies'),
  strategyDetail: (id: string) => request<CompanionStrategyDetailPayload>(`/api/strategies/${encodeURIComponent(id)}`),
  chat: () => request<CompanionChatPayload>('/api/chat'),
  sendChat: (text: string) => request<CompanionChatPayload>('/api/chat/send', { method: 'POST', body: { text } }),
  applyChat: (id: number) => request<CompanionChatPayload>('/api/chat/apply', { method: 'POST', body: { id } })
}
