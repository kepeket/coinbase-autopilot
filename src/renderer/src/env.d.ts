/// <reference types="vite/client" />

import type { DashboardState, ChartPayload, PositionChartPayload, AppInfo, UpdateInfo } from '../../shared/types'
import type {
  CompanionPairing,
  CompanionPushTestResult,
  CompanionStatus
} from '../../shared/companion'
import type { LearningsList } from '../../shared/learnings'
import type { StrategyBench, StrategyEntry, StrategyList } from '../../shared/strategies'

export interface AppApi {
  getState(): Promise<DashboardState>
  app: {
    info(): Promise<AppInfo>
    checkUpdate(): Promise<AppInfo>
    relaunch(): Promise<{ ok?: boolean; error?: string }>
    showMain(nav?: 'approvals'): Promise<{ ok: boolean }>
    loginItem(): Promise<{ openAtLogin: boolean; available: boolean }>
    setLoginItem(enabled: boolean): Promise<{ ok: boolean; openAtLogin: boolean; message?: string }>
    onUpdateAvailable(cb: (info: UpdateInfo) => void): () => void
  }
  auth: {
    status(): Promise<any>
    openLogin(): Promise<{ ok?: boolean; message?: string }>
    importKey(): Promise<{ ok?: boolean; message?: string }>
  }
  bot: {
    runCycle(): Promise<DashboardState>
    refreshCandidates(): Promise<DashboardState>
    resetPaper(cash: number): Promise<DashboardState>
    syncPaper(): Promise<{ ok: boolean; message: string; state?: DashboardState }>
    manualCooldown(active: boolean): Promise<DashboardState>
    backfillHistory(days: number): Promise<{ ok: boolean; message: string; state?: DashboardState }>
  }
  settings: { update(patch: any): Promise<DashboardState> }
  approvals: { decide(id: string, decision: 'approve' | 'deny', note?: string): Promise<{ result: { ok: boolean; message: string }; state: DashboardState }> }
  chat: {
    send(text: string): Promise<{ message: any; state: DashboardState }>
    apply(messageId: number): Promise<{ ok: boolean; state: DashboardState }>
  }
  positions: {
    close(product: string): Promise<{ result: { ok: boolean; message: string }; state: DashboardState }>
    setExcluded(product: string, excluded: boolean): Promise<DashboardState>
    chart(product: string, range: string): Promise<PositionChartPayload>
  }
  chart: { get(product: string, granularity: string): Promise<ChartPayload> }
  learnings: { list(): Promise<LearningsList> }
  strategies: {
    list(): Promise<StrategyList & { error?: string }>
    detail(id: string): Promise<{ activeId: string; entry: StrategyEntry; bench: StrategyBench | null; code: string | null }>
    activate(id: string): Promise<StrategyList & { result?: { ok: boolean; message: string }; error?: string }>
  }
  companion: {
    status(): Promise<CompanionStatus>
    setEnabled(enabled: boolean): Promise<CompanionStatus>
    refreshTailscale(): Promise<CompanionStatus>
    setPublicUrl(url: string | null): Promise<CompanionStatus & { error?: string }>
    createPairing(): Promise<CompanionPairing & { error?: string }>
    revokeDevice(id: string): Promise<CompanionStatus>
    testPush(): Promise<CompanionPushTestResult>
    restartTunnel(): Promise<CompanionStatus & { error?: string }>
  }
  tray: { hide(): Promise<{ ok: boolean }> }
  onUpdate(cb: () => void): () => void
  onNavigateApprovals(cb: () => void): () => void
}

declare global {
  interface Window {
    api: AppApi
  }
}
