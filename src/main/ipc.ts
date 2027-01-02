import { BrowserWindow, dialog, ipcMain } from 'electron'
import type { Bot } from './bot'
import type { Adapter } from './coinbase/adapter'
import type { Db } from './db'
import type { CompanionManager } from './companion/manager'
import type { AppInfo } from '../shared/types'
import { listLearnings } from './learnings'
import { BUILTIN_ID, readBench, readCode, readRegistry } from './services/strategy-store'

function wrap<T extends (...args: any[]) => any>(fn: T) {
  return async (...args: Parameters<T>) => {
    try {
      return await fn(...args)
    } catch (e: any) {
      return { error: e?.message || String(e) }
    }
  }
}

export function registerIpc(opts: {
  bot: Bot
  adapter: Adapter
  db: Db
  companion: CompanionManager
  appInfo: () => AppInfo
  relaunch: () => void
  learningsDir: string
  strategiesDir: string
  showMain: (nav?: 'approvals') => void
  hideTrayPopup: () => void
  getLoginItem: () => { openAtLogin: boolean; available: boolean }
  setLoginItem: (enabled: boolean) => { ok: boolean; openAtLogin: boolean; message?: string }
}): void {
  const { bot, adapter, companion } = opts

  ipcMain.handle('state:get', wrap(() => bot.getState()))
  ipcMain.handle('app:info', wrap(() => opts.appInfo()))
  ipcMain.handle('app:checkUpdate', wrap(() => opts.appInfo()))
  ipcMain.handle(
    'app:relaunch',
    wrap(() => {
      setTimeout(() => opts.relaunch(), 150)
      return { ok: true }
    })
  )
  ipcMain.handle(
    'app:showMain',
    wrap((_e: any, nav?: string) => {
      opts.showMain(nav === 'approvals' ? 'approvals' : undefined)
      return { ok: true }
    })
  )
  ipcMain.handle(
    'tray:hide',
    wrap(() => {
      opts.hideTrayPopup()
      return { ok: true }
    })
  )
  ipcMain.handle('app:loginItem', wrap(() => opts.getLoginItem()))
  ipcMain.handle(
    'app:setLoginItem',
    wrap((_e: any, enabled: boolean) => opts.setLoginItem(Boolean(enabled)))
  )
  ipcMain.handle('auth:status', wrap(() => adapter.authStatus()))
  ipcMain.handle(
    'auth:openLogin',
    wrap(async () => {
      await adapter.openLoginTerminal()
      return { ok: true, message: 'A Terminal window was opened with `coinbase env live --login`. Complete sign-in there, then re-check.' }
    })
  )
  ipcMain.handle(
    'auth:importKey',
    wrap(async () => {
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
      const res = await dialog.showOpenDialog(win, {
        title: 'Select CDP API key JSON file',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }]
      })
      if (res.canceled || !res.filePaths[0]) return { ok: false, message: 'cancelled' }
      await adapter.importKeyFile(res.filePaths[0])
      await bot.reconcile()
      return { ok: true, message: 'Key file imported' }
    })
  )
  ipcMain.handle(
    'settings:update',
    wrap((_e: any, patch: any) => {
      bot.updateSettings(patch || {})
      return bot.getState()
    })
  )
  ipcMain.handle(
    'bot:runCycle',
    wrap(async () => {
      await bot.runCycle()
      return bot.getState()
    })
  )
  ipcMain.handle(
    'bot:refreshCandidates',
    wrap(async () => {
      await bot.refreshCandidates()
      return bot.getState()
    })
  )
  ipcMain.handle(
    'bot:resetPaper',
    wrap(async (_e: any, cash: number) => {
      await bot.resetPaper(Number(cash) || 1000)
      return bot.getState()
    })
  )
  ipcMain.handle(
    'bot:manualCooldown',
    wrap((_e: any, active: boolean) => {
      if (active) bot.startManualCooldown()
      else bot.cancelManualCooldown()
      return bot.getState()
    })
  )
  ipcMain.handle(
    'bot:backfillHistory',
    wrap(async (_e: any, days: number) => {
      const result = await bot.backfillHistory(Number(days) || 14)
      return { ...result, state: bot.getState() }
    })
  )
  ipcMain.handle(
    'bot:syncPaper',
    wrap(async () => {
      const result = await bot.syncPaperWithProduction()
      return { ...result, state: bot.getState() }
    })
  )
  ipcMain.handle(
    'approvals:decide',
    wrap(async (_e: any, payload: { id: string; decision: 'approve' | 'deny'; note?: string }) => {
      const result = await bot.decideApproval(payload.id, payload.decision, payload.note)
      return { result, state: bot.getState() }
    })
  )
  ipcMain.handle(
    'chat:send',
    wrap(async (_e: any, text: string) => {
      const message = await bot.sendChat(String(text || ''))
      return { message, state: bot.getState() }
    })
  )
  ipcMain.handle(
    'chat:apply',
    wrap(async (_e: any, messageId: number) => {
      const s = bot.applyChatPatch(Number(messageId))
      return { ok: !!s, state: bot.getState() }
    })
  )
  ipcMain.handle(
    'positions:close',
    wrap(async (_e: any, product: string) => {
      const result = await bot.requestExit(String(product))
      return { result, state: bot.getState() }
    })
  )
  ipcMain.handle(
    'positions:setExcluded',
    wrap((_e: any, product: string, excluded: boolean) => {
      bot.setPositionExcluded(String(product), Boolean(excluded))
      return bot.getState()
    })
  )
  ipcMain.handle(
    'chart:get',
    wrap(async (_e: any, product: string, granularity: string) => bot.getChart(String(product), String(granularity || '1h')))
  )
  ipcMain.handle(
    'positions:chart',
    wrap(async (_e: any, product: string, range: string) => bot.getPositionChart(String(product), String(range || '48h')))
  )

  // Phone companion: desktop manages server enablement, pairing codes and paired devices.
  ipcMain.handle('companion:status', wrap(() => companion.status()))
  ipcMain.handle('companion:setEnabled', wrap((_e: any, enabled: boolean) => companion.setEnabled(Boolean(enabled))))
  ipcMain.handle('companion:refreshTailscale', wrap(() => companion.refreshTailscaleNow()))
  ipcMain.handle('companion:setPublicUrl', wrap((_e: any, url: string | null) => companion.setCustomPublicUrl(url)))
  ipcMain.handle('companion:createPairing', wrap(() => companion.createPairing()))
  ipcMain.handle('companion:revokeDevice', wrap((_e: any, id: string) => companion.revokeDevice(String(id))))
  ipcMain.handle('companion:testPush', wrap(() => companion.testPush()))
  ipcMain.handle(
    'companion:restartTunnel',
    wrap(async () => {
      const tunnel = companion.restartTunnel()
      const status = await companion.status()
      return { ...status, tunnel }
    })
  )

  // Daily learnings: read-only timeline of lessons published by the scheduled offline job.
  ipcMain.handle('learnings:list', wrap(() => listLearnings(opts.learningsDir)))

  // Generated strategies: versioned files + benchmarks written by the daily offline job.
  ipcMain.handle(
    'strategies:list',
    wrap(() => {
      const reg = readRegistry(opts.strategiesDir)
      return {
        dir: opts.strategiesDir,
        activeId: reg.activeId || BUILTIN_ID,
        entries: reg.entries,
        runtime: bot.strategyStatus()
      }
    })
  )
  ipcMain.handle(
    'strategies:detail',
    wrap((_e: any, id: string) => {
      const reg = readRegistry(opts.strategiesDir)
      const entry = reg.entries.find((x) => x.id === String(id))
      if (!entry) throw new Error(`Strategy ${id} was not found`)
      return {
        activeId: reg.activeId || BUILTIN_ID,
        entry,
        bench: readBench(opts.strategiesDir, entry),
        code: entry.id === BUILTIN_ID ? null : readCode(opts.strategiesDir, entry)
      }
    })
  )
  ipcMain.handle(
    'strategies:activate',
    wrap((_e: any, id: string) => {
      const result = bot.activateStrategy(String(id))
      if (!result.ok) throw new Error(result.message)
      const reg = readRegistry(opts.strategiesDir)
      return {
        result,
        dir: opts.strategiesDir,
        activeId: reg.activeId || BUILTIN_ID,
        entries: reg.entries,
        runtime: bot.strategyStatus()
      }
    })
  )
}
