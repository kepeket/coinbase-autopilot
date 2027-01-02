import { app, BrowserWindow, Notification, powerMonitor, safeStorage, shell } from 'electron'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Db } from './db'
import { CoinbaseCliAdapter } from './coinbase/adapter'
import { Bot } from './bot'
import { registerIpc } from './ipc'
import { Updater } from './updater'
import { TrayController } from './tray'
import { CompanionManager } from './companion/manager'
import type { SecretCodec } from './companion/push'
import type { ApprovalView, UpdateInfo } from '../shared/types'

// GUI apps launched from Finder/Dock get a minimal PATH; make Homebrew binaries
// (coinbase CLI, opencode, node) resolvable for our child processes.
const EXTRA_PATHS = ['/opt/homebrew/bin', '/usr/local/bin']
const existingPath = process.env.PATH || ''
const parts = existingPath.split(':').filter(Boolean)
for (const p of EXTRA_PATHS) if (!parts.includes(p)) parts.unshift(p)
process.env.PATH = parts.join(':')

// Dev vs production isolation:
// - The installed/packaged app (production) owns `~/Library/Application Support/coinbase-trader-autopilot`
//   and is the only build allowed to trade live.
// - Unpackaged dev runs (`npm run dev`, `npm start`, electron-vite) use a separate
//   `coinbase-trader-autopilot-dev` data dir and live mode is blocked, so they can never clash
//   with production's DB, settings, single-instance lock or live orders.
// - `AUTOPILOT_USER_DATA` can override the data dir (used by smoke tests / release verification).
// - `AUTOPILOT_ALLOW_DEV_LIVE=1` explicitly allows live trading in an unpackaged build (rarely needed).
const isDev = !app.isPackaged
if (isDev) app.setName('Coinbase Trader DEV')
const liveAllowed = !isDev || process.env.AUTOPILOT_ALLOW_DEV_LIVE === '1'
const prodUserDataDir = join(app.getPath('appData'), 'coinbase-trader-autopilot')
let userDataDir = process.env.AUTOPILOT_USER_DATA
  ? resolve(process.env.AUTOPILOT_USER_DATA)
  : join(app.getPath('appData'), isDev ? 'coinbase-trader-autopilot-dev' : 'coinbase-trader-autopilot')
// Hard guard: a dev build must never open the production DB, even if AUTOPILOT_USER_DATA points there.
if (isDev && resolve(userDataDir) === resolve(prodUserDataDir)) {
  userDataDir = `${prodUserDataDir}-dev`
}
try {
  mkdirSync(userDataDir, { recursive: true })
} catch {
  /* ignore */
}
app.setPath('userData', userDataDir)

let mainWindow: BrowserWindow | null = null
let db: Db | null = null
let bot: Bot | null = null
let updater: Updater | null = null
let companion: CompanionManager | null = null
let trayController: TrayController | null = null
let notifyTimer: NodeJS.Timeout | null = null
let pendingNav: 'approvals' | null = null
let dockHidden = false
/** IDs of pending approvals already seen (seeded at startup so old pending items don't notify). */
let seenApprovalIds: string[] | null = null

function focusApprovals(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  mainWindow.webContents.send('navigate:approvals')
}

function notifyNewApprovals(fresh: ApprovalView[]): void {
  if (!fresh.length || !Notification.isSupported()) return
  if (fresh.length === 1) {
    const a = fresh[0]
    const base = a.intent.product ? a.intent.product.split('-')[0] : 'Autopilot'
    const body = (a.intent.summary || a.intent.reason || 'New order waiting for your decision').slice(0, 180)
    const n = new Notification({ title: `Approval needed · ${base}`, body })
    n.on('click', focusApprovals)
    n.show()
    return
  }
  const body = fresh
    .slice(0, 3)
    .map((a) => `${a.intent.summary || a.intent.reason || a.intent.kind}`)
    .join(' · ')
    .slice(0, 200)
  const n = new Notification({ title: `${fresh.length} approvals needed · Autopilot`, body })
  n.on('click', focusApprovals)
  n.show()
}

/**
 * Keep the macOS dock badge in sync with pending approvals and fire a native notification
 * when a new approval arrives. The first sync seeds the seen set so approvals already
 * pending at launch update the badge without replaying notifications.
 */
function syncApprovalAttention(): void {
  if (!bot) return
  let pending: ApprovalView[]
  try {
    pending = bot.getState().approvals.filter((a) => a.status === 'pending')
  } catch {
    return
  }
  if (process.platform === 'darwin' && app.dock) {
    try {
      app.dock.setBadge(pending.length > 0 ? String(pending.length) : isDev ? 'DEV' : '')
    } catch {
      /* ignore */
    }
  }
  if (seenApprovalIds === null) {
    seenApprovalIds = pending.map((a) => a.id)
    return
  }
  const seen = new Set(seenApprovalIds)
  const fresh = pending.filter((a) => !seen.has(a.id))
  if (fresh.length) notifyNewApprovals(fresh)
  seenApprovalIds = pending.map((a) => a.id)
}

function notifyRenderer(): void {
  syncApprovalAttention()
  companion?.notifyChange()
  trayController?.refresh()
  if (notifyTimer) return
  notifyTimer = setTimeout(() => {
    notifyTimer = null
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('state:update')
  }, 150)
}

/** Encrypt companion secrets (VAPID key) with macOS Keychain when Electron safeStorage is available. */
function createSecretCodec(): SecretCodec {
  return {
    encrypt(plain: string): string {
      try {
        if (safeStorage.isEncryptionAvailable()) {
          return `keychain:${safeStorage.encryptString(plain).toString('base64')}`
        }
      } catch {
        /* fall through to local encoding (dev / CI) */
      }
      return `b64:${Buffer.from(plain, 'utf8').toString('base64')}`
    },
    decrypt(cipher: string): string {
      if (cipher.startsWith('keychain:')) {
        return safeStorage.decryptString(Buffer.from(cipher.slice('keychain:'.length), 'base64'))
      }
      if (cipher.startsWith('b64:')) return Buffer.from(cipher.slice(4), 'base64').toString('utf8')
      throw new Error('unsupported secret encoding')
    }
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1180,
    minHeight: 720,
    backgroundColor: '#0a0f1a',
    title: isDev ? 'Coinbase Trader — Autopilot (DEV)' : 'Coinbase Trader — Autopilot',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 16 },
    webPreferences: {
      preload: join(app.getAppPath(), 'out/preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true
    }
  })

  // Keep the title informative (DEV suffix in unpackaged builds).
  mainWindow.on('page-title-updated', (e) => {
    e.preventDefault()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(isDev ? 'Coinbase Trader — Autopilot (DEV)' : 'Coinbase Trader — Autopilot')
    }
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(join(app.getAppPath(), 'out/renderer/index.html'))
  }

  mainWindow.on('focus', () => {
    updater?.checkAndNotify()
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  if (pendingNav) {
    const nav = pendingNav
    pendingNav = null
    mainWindow.webContents.once('did-finish-load', () => {
      if (mainWindow && !mainWindow.isDestroyed() && nav === 'approvals') {
        mainWindow.webContents.send('navigate:approvals')
      }
    })
  }
}

/** Show/focus the main window (recreating it if closed), optionally jumping to a page. */
function showMainWindow(nav?: 'approvals'): void {
  trayController?.hidePopup()
  if (dockHidden && process.platform === 'darwin' && app.dock) {
    try {
      app.dock.show()
    } catch {
      /* ignore */
    }
    dockHidden = false
  }
  if (nav) pendingNav = nav
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  if (nav === 'approvals') {
    mainWindow.webContents.send('navigate:approvals')
    pendingNav = null
  }
}

function getLoginItem(): { openAtLogin: boolean; available: boolean } {
  if (!app.isPackaged) return { openAtLogin: false, available: false }
  try {
    return { openAtLogin: app.getLoginItemSettings().openAtLogin, available: true }
  } catch {
    return { openAtLogin: false, available: false }
  }
}

function setLoginItem(enabled: boolean): { ok: boolean; openAtLogin: boolean; message?: string } {
  if (!app.isPackaged) {
    return { ok: false, openAtLogin: false, message: 'Start at login is only available in the installed app.' }
  }
  try {
    app.setLoginItemSettings({ openAtLogin: enabled })
    return { ok: true, openAtLogin: getLoginItem().openAtLogin }
  } catch (e: any) {
    return { ok: false, openAtLogin: getLoginItem().openAtLogin, message: e?.message || String(e) }
  }
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showMainWindow()
  })

  app.whenReady().then(() => {
    // Dock icon + badge for unpackaged dev runs (packaged app uses build/icon.icns from the bundle).
    if (process.platform === 'darwin' && isDev && app.dock) {
      const devIcon = join(app.getAppPath(), 'build/icon.png')
      if (existsSync(devIcon)) {
        try {
          app.dock.setIcon(devIcon)
        } catch {
          /* ignore */
        }
      }
      try {
        app.dock.setBadge('DEV')
      } catch {
        /* ignore */
      }
    }

    const dbPath = join(app.getPath('userData'), 'trader.db')
    db = new Db(dbPath)
    const adapter = new CoinbaseCliAdapter()
    bot = new Bot(db, adapter, notifyRenderer, { liveAllowed, strategiesDir: join(userDataDir, 'strategies') })

    updater = new Updater({
      userDataDir,
      isDev,
      onAvailable: (info: UpdateInfo) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:available', info)
      }
    })
    updater.start()

    const companionPort = Number(process.env.AUTOPILOT_COMPANION_PORT) || (isDev ? 4781 : 4780)
    const botRef = bot
    companion = new CompanionManager({
      db,
      getState: () => botRef.getState(),
      decideApproval: (id, decision, note) => botRef.decideApproval(id, decision, note),
      learningsDir: join(userDataDir, 'learnings'),
      strategiesDir: join(userDataDir, 'strategies'),
      sendChat: (text) => botRef.sendChat(text),
      applyChatPatch: (id) => Boolean(botRef.applyChatPatch(id)),
      mobileDir: join(app.getAppPath(), 'out', 'mobile'),
      port: companionPort,
      isDev,
      secretCodec: createSecretCodec(),
      onError: (message) => console.error('[companion]', message),
      onTunnelNotify: (title, body) => {
        if (!Notification.isSupported()) return
        try {
          new Notification({ title, body }).show()
        } catch {
          /* ignore */
        }
      }
    })

    registerIpc({
      bot,
      adapter,
      db,
      companion,
      appInfo: () => ({
        version: app.getVersion(),
        isDev,
        liveAllowed,
        userData: userDataDir,
        update: updater ? updater.check() : { available: false, currentVersion: app.getVersion() }
      }),
      relaunch: () => {
        app.relaunch()
        app.quit()
      },
      learningsDir: join(userDataDir, 'learnings'),
      strategiesDir: join(userDataDir, 'strategies'),
      showMain: (nav) => showMainWindow(nav),
      hideTrayPopup: () => trayController?.hidePopup(),
      getLoginItem,
      setLoginItem
    })

    // Menu-bar (tray) usage: icon + today P&L title; left-click popup; right-click menu.
    trayController = new TrayController({
      bot,
      showMain: (nav) => showMainWindow(nav),
      getLoginItem: () => getLoginItem().openAtLogin,
      setLoginItem: (enabled) => {
        setLoginItem(enabled)
        trayController?.refresh()
      },
      quit: () => app.quit()
    })
    trayController.start()

    // Launched at login → stay in the menu bar without opening a window (dock hidden until opened).
    const launchedAtLogin = (() => {
      try {
        return app.getLoginItemSettings().wasOpenedAtLogin === true
      } catch {
        return false
      }
    })()
    if (process.argv.includes('--hidden') || launchedAtLogin) {
      if (process.platform === 'darwin' && app.dock) {
        try {
          app.dock.hide()
          dockHidden = true
        } catch {
          /* ignore */
        }
      }
    } else {
      createWindow()
    }
    bot.start()
    void companion.init()
    // Recover the phone tunnel right after sleep/idle or lock/unlock instead of waiting for the next probe.
    try {
      powerMonitor.on('resume', () => companion?.handleSystemResume())
      powerMonitor.on('unlock-screen', () => companion?.handleSystemResume())
    } catch {
      /* ignore */
    }

    app.on('activate', () => {
      showMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', () => {
    try {
      trayController?.destroy()
    } catch {
      /* ignore */
    }
    try {
      updater?.stop()
    } catch {
      /* ignore */
    }
    try {
      void companion?.dispose()
    } catch {
      /* ignore */
    }
    try {
      bot?.stop()
    } catch {
      /* ignore */
    }
    try {
      db?.close()
    } catch {
      /* ignore */
    }
  })
}
