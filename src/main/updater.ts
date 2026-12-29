import { app } from 'electron'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { UpdateInfo } from '../shared/types'
import { isNewerVersion } from '../shared/version'

/**
 * Detects when a newer version of the packaged app has been installed while this instance is
 * still running. Two signals are checked:
 *  1. The installed bundle's Info.plist version (e.g. /Applications/Coinbase Trader.app replaced)
 *  2. An `update.json` manifest written into userData by `npm run release`
 * When a newer version is found the renderer shows a "new version available — click to reload"
 * banner; clicking relaunches the app into the new bundle. The DB lives outside the app bundle
 * so it is preserved across the upgrade.
 */
export class Updater {
  private timer: NodeJS.Timeout | null = null
  private last: UpdateInfo
  private plistPath: string | null = null
  private plistMtime = -1
  private plistVersion: string | null = null

  constructor(
    private opts: {
      userDataDir: string
      isDev: boolean
      onAvailable: (info: UpdateInfo) => void
    }
  ) {
    this.last = { available: false, currentVersion: app.getVersion() }
  }

  private readBundleVersion(): string | null {
    if (process.platform !== 'darwin' || !app.isPackaged) return null
    try {
      if (!this.plistPath) this.plistPath = join(dirname(process.execPath), '..', 'Info.plist')
      const st = statSync(this.plistPath)
      if (st.mtimeMs === this.plistMtime) return this.plistVersion
      const out = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', this.plistPath], {
        encoding: 'utf8',
        timeout: 2000
      }).trim()
      this.plistMtime = st.mtimeMs
      this.plistVersion = out || null
      return this.plistVersion
    } catch {
      return null
    }
  }

  private readManifestVersion(): string | null {
    try {
      const p = join(this.opts.userDataDir, 'update.json')
      if (!existsSync(p)) return null
      const j = JSON.parse(readFileSync(p, 'utf8'))
      return typeof j?.version === 'string' ? j.version : null
    } catch {
      return null
    }
  }

  check(): UpdateInfo {
    const currentVersion = app.getVersion()
    if (this.opts.isDev) {
      this.last = { available: false, currentVersion }
      return this.last
    }
    const installed = this.readBundleVersion()
    const manifest = this.readManifestVersion()
    let best: string | null = null
    for (const v of [installed, manifest]) {
      if (v && isNewerVersion(v, currentVersion) && (!best || isNewerVersion(v, best))) best = v
    }
    this.last = {
      available: !!best,
      version: best ?? undefined,
      currentVersion,
      installedVersion: installed ?? undefined
    }
    return this.last
  }

  checkAndNotify(): UpdateInfo {
    const prev = this.last
    const info = this.check()
    if (info.available && (!prev.available || prev.version !== info.version)) {
      this.opts.onAvailable(info)
    }
    return info
  }

  start(): void {
    if (this.timer) return
    this.checkAndNotify()
    this.timer = setInterval(() => this.checkAndNotify(), 60_000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
