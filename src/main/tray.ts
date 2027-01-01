import { app, BrowserWindow, Menu, nativeImage, screen, Tray } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Bot } from './bot'
import { buildTrayMenuModel } from '../shared/tray'

const POPUP_WIDTH = 384
const POPUP_HEIGHT = 600

export interface TrayControllerOptions {
  bot: Bot
  /** Show/focus the main window (recreated if closed); optional target page. */
  showMain: (nav?: 'approvals') => void
  /** OS login-item state (macOS/Windows). */
  getLoginItem: () => boolean
  setLoginItem: (enabled: boolean) => void
  quit: () => void
}

/**
 * macOS menu-bar (status bar) presence:
 * - template icon + live today P&L title (tray.setTitle)
 * - left click toggles a rich frameless popup rendered by the main React bundle (#tray)
 * - right click opens a native menu with Cooldown / Kill Switch / login / quit
 *
 * The bot lives in the main process and keeps running regardless of any window.
 */
export class TrayController {
  private readonly opts: TrayControllerOptions
  private tray: Tray | null = null
  private popup: BrowserWindow | null = null
  private title = ''
  private destroyed = false

  constructor(opts: TrayControllerOptions) {
    this.opts = opts
  }

  start(): void {
    if (this.tray) return
    const icon = this.loadIcon()
    this.tray = new Tray(icon)
    this.tray.setToolTip('Coinbase Trader — Autopilot')
    this.tray.on('click', () => this.togglePopup())
    this.tray.on('right-click', () => {
      this.hidePopup()
      this.popTrayMenu()
    })
    this.refresh()
  }

  private loadIcon() {
    const base = join(app.getAppPath(), 'build')
    const candidates = [join(base, 'trayTemplate.png'), join(base, 'trayTemplate@2x.png')]
    for (const p of candidates) {
      if (!existsSync(p)) continue
      const img = nativeImage.createFromPath(p)
      if (!img.isEmpty()) {
        img.setTemplateImage(true)
        return img
      }
    }
    // Fallback so the tray is never invisible if assets are missing.
    const img = nativeImage.createEmpty()
    img.setTemplateImage(true)
    return img
  }

  /** Update the menu-bar title from the latest bot state (cheap, called on state changes). */
  refresh(): void {
    if (this.destroyed || !this.tray) return
    let state
    try {
      state = this.opts.bot.getState()
    } catch {
      return
    }
    const model = buildTrayMenuModel({
      day: state.day,
      cooldown: state.cooldown,
      settings: state.settings,
      dayHistory: state.dayHistory,
      approvalsCount: state.approvals.filter((a) => a.status === 'pending').length,
      liveAllowed: state.bot.liveAllowed
    })
    const title = state.settings.showMenuBarPnl ? model.pnlTitle : ''
    if (title !== this.title) {
      this.title = title
      try {
        if (process.platform === 'darwin') this.tray.setTitle(title ? ` ${title}` : '')
      } catch {
        /* ignore */
      }
    }
    try {
      const cd = state.cooldown?.active
        ? ` · cooldown ${state.cooldown.manual ? 'manual' : state.cooldown.reason || 'active'} (${state.cooldown.minutesRemaining ?? 0}m)`
        : ''
      this.tray.setToolTip(`Coinbase Trader · ${model.modeLabel}${model.pnlTitle ? ` · today ${model.pnlTitle}` : ''}${cd}${model.killSwitchOn ? ' · KILL SWITCH ON' : ''}`)
    } catch {
      /* ignore */
    }
  }

  private popTrayMenu(): void {
    const state = this.opts.bot.getState()
    const pending = state.approvals.filter((a) => a.status === 'pending').length
    const model = buildTrayMenuModel({
      day: state.day,
      cooldown: state.cooldown,
      settings: state.settings,
      dayHistory: state.dayHistory,
      approvalsCount: pending,
      liveAllowed: state.bot.liveAllowed
    })
    const manual = model.cooldownManual
    const cooldownItem = manual
      ? {
          label: model.cooldownLabel,
          click: () => {
            this.opts.bot.cancelManualCooldown()
            this.refresh()
          }
        }
      : model.cooldownActive
        ? { label: model.cooldownLabel, enabled: false }
        : {
            label: model.cooldownLabel,
            click: () => {
              this.opts.bot.startManualCooldown()
              this.refresh()
            }
          }
    const menu = Menu.buildFromTemplate([
      { label: `Coinbase Trader · ${model.modeLabel}`, enabled: false },
      { type: 'separator' },
      { label: 'Open Coinbase Trader', click: () => this.opts.showMain() },
      {
        label: pending > 0 ? `Approvals (${pending})` : 'Approvals',
        enabled: pending > 0,
        click: () => this.opts.showMain('approvals')
      },
      { type: 'separator' },
      cooldownItem,
      {
        label: model.killSwitchOn ? 'Resume (kill switch ON)' : 'Engage kill switch',
        click: () => {
          this.opts.bot.updateSettings({ killSwitch: !state.settings.killSwitch })
          this.refresh()
        }
      },
      { type: 'separator' },
      {
        label: 'Start at login',
        type: 'checkbox',
        checked: this.opts.getLoginItem(),
        click: (item) => this.opts.setLoginItem(item.checked)
      },
      {
        label: "Show today's P&L in menu bar",
        type: 'checkbox',
        checked: state.settings.showMenuBarPnl,
        click: (item) => {
          this.opts.bot.updateSettings({ showMenuBarPnl: item.checked })
          this.refresh()
        }
      },
      { type: 'separator' },
      { label: 'Quit Coinbase Trader', click: () => this.opts.quit() }
    ])
    this.tray?.popUpContextMenu(menu)
  }

  private ensurePopup(): BrowserWindow {
    if (this.popup && !this.popup.isDestroyed()) return this.popup
    const win = new BrowserWindow({
      width: POPUP_WIDTH,
      height: POPUP_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      roundedCorners: false,
      webPreferences: {
        preload: join(app.getAppPath(), 'out/preload/index.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        webSecurity: true
      }
    })
    win.setAlwaysOnTop(true, 'pop-up-menu')
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    } catch {
      /* ignore */
    }
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void import('electron').then(({ shell }) => shell.openExternal(url))
      return { action: 'deny' }
    })
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (devUrl) {
      void win.loadURL(`${devUrl}#tray`)
    } else {
      void win.loadFile(join(app.getAppPath(), 'out/renderer/index.html'), { hash: 'tray' })
    }
    win.on('blur', () => {
      if (!this.destroyed && win.isVisible()) win.hide()
    })
    win.on('closed', () => {
      if (this.popup === win) this.popup = null
    })
    this.popup = win
    return win
  }

  private positionPopup(win: BrowserWindow): void {
    if (!this.tray) return
    const trayBounds = this.tray.getBounds()
    const display = trayBounds.width
      ? screen.getDisplayNearestPoint({ x: trayBounds.x, y: trayBounds.y })
      : screen.getPrimaryDisplay()
    const area = display.workArea
    const [w, h] = win.getSize()
    let x = trayBounds.width ? Math.round(trayBounds.x + trayBounds.width / 2 - w / 2) : Math.round(area.x + area.width - w - 12)
    let y = trayBounds.height ? trayBounds.y + trayBounds.height + 4 : Math.round(area.y + 8)
    x = Math.max(area.x + 4, Math.min(x, area.x + area.width - w - 4))
    y = Math.max(area.y + 4, Math.min(y, area.y + area.height - h - 4))
    win.setPosition(x, y, false)
  }

  togglePopup(): void {
    if (this.destroyed) return
    const win = this.ensurePopup()
    if (win.isVisible()) {
      win.hide()
      return
    }
    this.positionPopup(win)
    win.show()
    win.focus()
  }

  hidePopup(): void {
    if (this.popup && !this.popup.isDestroyed() && this.popup.isVisible()) this.popup.hide()
  }

  destroy(): void {
    this.destroyed = true
    if (this.popup && !this.popup.isDestroyed()) this.popup.destroy()
    this.popup = null
    if (this.tray) this.tray.destroy()
    this.tray = null
  }
}
