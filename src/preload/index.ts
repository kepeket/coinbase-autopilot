import { contextBridge, ipcRenderer } from 'electron'

const api = {
  getState: () => ipcRenderer.invoke('state:get'),
  app: {
    info: () => ipcRenderer.invoke('app:info'),
    checkUpdate: () => ipcRenderer.invoke('app:checkUpdate'),
    relaunch: () => ipcRenderer.invoke('app:relaunch'),
    showMain: (nav?: 'approvals') => ipcRenderer.invoke('app:showMain', nav),
    loginItem: () => ipcRenderer.invoke('app:loginItem'),
    setLoginItem: (enabled: boolean) => ipcRenderer.invoke('app:setLoginItem', Boolean(enabled)),
    onUpdateAvailable: (cb: (info: any) => void) => {
      const listener = (_e: any, info: any) => cb(info)
      ipcRenderer.on('update:available', listener)
      return () => {
        ipcRenderer.removeListener('update:available', listener)
      }
    }
  },
  auth: {
    status: () => ipcRenderer.invoke('auth:status'),
    openLogin: () => ipcRenderer.invoke('auth:openLogin'),
    importKey: () => ipcRenderer.invoke('auth:importKey')
  },
  bot: {
    runCycle: () => ipcRenderer.invoke('bot:runCycle'),
    refreshCandidates: () => ipcRenderer.invoke('bot:refreshCandidates'),
    resetPaper: (cash: number) => ipcRenderer.invoke('bot:resetPaper', cash),
    syncPaper: () => ipcRenderer.invoke('bot:syncPaper'),
    manualCooldown: (active: boolean) => ipcRenderer.invoke('bot:manualCooldown', Boolean(active)),
    backfillHistory: (days: number) => ipcRenderer.invoke('bot:backfillHistory', days)
  },
  settings: {
    update: (patch: any) => ipcRenderer.invoke('settings:update', patch)
  },
  approvals: {
    decide: (id: string, decision: 'approve' | 'deny', note?: string) =>
      ipcRenderer.invoke('approvals:decide', { id, decision, note })
  },
  chat: {
    send: (text: string) => ipcRenderer.invoke('chat:send', text),
    apply: (messageId: number) => ipcRenderer.invoke('chat:apply', messageId)
  },
  positions: {
    close: (product: string) => ipcRenderer.invoke('positions:close', product),
    setExcluded: (product: string, excluded: boolean) => ipcRenderer.invoke('positions:setExcluded', product, Boolean(excluded)),
    chart: (product: string, range: string) => ipcRenderer.invoke('positions:chart', product, range)
  },
  chart: {
    get: (product: string, granularity: string) => ipcRenderer.invoke('chart:get', product, granularity)
  },
  learnings: {
    list: () => ipcRenderer.invoke('learnings:list')
  },
  strategies: {
    list: () => ipcRenderer.invoke('strategies:list'),
    detail: (id: string) => ipcRenderer.invoke('strategies:detail', id),
    activate: (id: string) => ipcRenderer.invoke('strategies:activate', id)
  },
  companion: {
    status: () => ipcRenderer.invoke('companion:status'),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('companion:setEnabled', enabled),
    refreshTailscale: () => ipcRenderer.invoke('companion:refreshTailscale'),
    setPublicUrl: (url: string | null) => ipcRenderer.invoke('companion:setPublicUrl', url),
    createPairing: () => ipcRenderer.invoke('companion:createPairing'),
    revokeDevice: (id: string) => ipcRenderer.invoke('companion:revokeDevice', id),
    testPush: () => ipcRenderer.invoke('companion:testPush'),
    restartTunnel: () => ipcRenderer.invoke('companion:restartTunnel')
  },
  tray: {
    hide: () => ipcRenderer.invoke('tray:hide')
  },
  onUpdate: (cb: () => void) => {
    const listener = () => cb()
    ipcRenderer.on('state:update', listener)
    return () => {
      ipcRenderer.removeListener('state:update', listener)
    }
  },
  onNavigateApprovals: (cb: () => void) => {
    const listener = () => cb()
    ipcRenderer.on('navigate:approvals', listener)
    return () => {
      ipcRenderer.removeListener('navigate:approvals', listener)
    }
  }
}

contextBridge.exposeInMainWorld('api', api)
