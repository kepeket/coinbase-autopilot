#!/usr/bin/env node
/**
 * Build, sign with a stable Developer ID identity when available, package and (by default)
 * install a new version of Coinbase Trader into /Applications WITHOUT losing the production
 * database or settings.
 *
 *   npm run release                 full release (typecheck, tests, build, package, dmg, install, relaunch)
 *   npm run release -- --skip-tests skip vitest
 *   npm run release -- --no-install  only build + package (+ dmg) into dist/
 *   npm run release -- --no-restart install but leave the app stopped
 *
 * Upgrade safety:
 *  - The database lives in ~/Library/Application Support/coinbase-trader-autopilot/trader.db,
 *    outside the .app bundle, so replacing the bundle never touches it.
 *  - Before replacing the bundle we checkpoint and VACUUM INTO a timestamped backup in
 *    ~/Library/Application Support/coinbase-trader-autopilot/backups/ (last 20 kept).
 *  - The running production app is quit gracefully first (resting Coinbase orders stay on
 *    Coinbase), then the new bundle is copied with `ditto` and verified.
 *  - `update.json` is written for the "new version available — click to reload" banner
 *    (the running app also detects a replaced bundle via its Info.plist version).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = pkg.version
const APP_NAME = 'Coinbase Trader'
const appPath = `/Applications/${APP_NAME}.app`
const userDataDir = join(homedir(), 'Library', 'Application Support', 'coinbase-trader-autopilot')
const dbPath = join(userDataDir, 'trader.db')
const backupDir = join(userDataDir, 'backups')
const builtApp = join(root, 'dist', 'mac-arm64', `${APP_NAME}.app`)
const dmgPath = join(root, 'dist', `${APP_NAME}-${version}-arm64.dmg`)
const flags = new Set(process.argv.slice(2))

function log(msg) {
  console.log(`\n▸ ${msg}`)
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd: root, stdio: 'inherit', ...opts })
}

function capture(cmd, args) {
  try {
    return execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

/**
 * macOS Keychain ties app access permissions to the code-signing identity. Ad-hoc signing gives
 * every build a new identity, so safeStorage (the companion VAPID key) re-prompts after each
 * update. Prefer a stable Developer ID Application identity when one is installed; fall back to
 * ad-hoc only for machines without one.
 */
function resolveSigningIdentity() {
  const override = String(process.env.AUTOPILOT_SIGN_IDENTITY || '').trim()
  const identities = capture('security', ['find-identity', '-v', '-p', 'codesigning'])
  const match = identities.match(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(Developer ID Application:[^"]+)"/m)
  if (override) return { signWith: override, label: override, stable: true }
  if (match) return { signWith: match[1], label: match[2], stable: true }
  return { signWith: '-', label: 'ad-hoc', stable: false }
}

function quitProductionApp() {
  const pattern = `${appPath}/Contents/MacOS/${APP_NAME}`
  const isRunning = () => capture('pgrep', ['-f', pattern]) !== ''
  if (!isRunning()) return false
  log(`Stopping running production app (resting Coinbase orders stay open)`)
  capture('osascript', ['-e', `tell application "${APP_NAME}" to quit`])
  for (let i = 0; i < 24; i++) {
    if (!isRunning()) return true
    execFileSync('sleep', ['0.5'])
  }
  capture('pkill', ['-TERM', '-f', pattern])
  for (let i = 0; i < 10; i++) {
    if (!isRunning()) return true
    execFileSync('sleep', ['0.5'])
  }
  capture('pkill', ['-KILL', '-f', pattern])
  execFileSync('sleep', ['0.5'])
  return true
}

function backupDatabase() {
  if (!existsSync(dbPath)) {
    console.log('  (no production DB yet — first install)')
    return null
  }
  mkdirSync(backupDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = join(backupDir, `trader-v${version}-${stamp}.db`)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 8000;')
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`)
  } finally {
    db.close()
  }
  // Keep the 20 most recent backups.
  const backups = readdirSync(backupDir)
    .filter((f) => f.startsWith('trader-') && f.endsWith('.db'))
    .map((f) => ({ f, m: statSync(join(backupDir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m)
  for (const old of backups.slice(20)) rmSync(join(backupDir, old.f), { force: true })
  console.log(`  DB backup: ${dest} (${(statSync(dest).size / 1024).toFixed(0)} KB)`)
  return dest
}

// ---------- 1. checks & build ----------
log(`Releasing ${APP_NAME} v${version}`)
log('Typecheck')
run('npm', ['run', 'typecheck'])
if (!flags.has('--skip-tests')) {
  log('Tests')
  run('npm', ['test'])
}
log('Build (electron-vite)')
run('npm', ['run', 'build'])
if (!existsSync(join(root, 'build', 'icon.icns'))) {
  log('Icon missing — generating build/icon.icns')
  run('bash', ['scripts/make-icon.sh'])
}

// ---------- 2. package + sign + dmg ----------
log('Package (electron-builder, mac dir arm64)')
run('npx', ['electron-builder', '--mac', 'dir', '--arm64'], {
  env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
})
if (!existsSync(builtApp)) throw new Error(`Packaged app not found at ${builtApp}`)

const signing = resolveSigningIdentity()
log(
  signing.stable
    ? `Sign with stable identity + verify: ${signing.label}`
    : 'Ad-hoc sign + verify (no Developer ID Application identity found)'
)
run('codesign', ['--force', '--deep', '--sign', signing.signWith, builtApp])
run('codesign', ['--verify', '--deep', '--strict', '--verbose=1', builtApp])
if (signing.stable) {
  const req = capture('codesign', ['-d', '-r-', builtApp])
  console.log(`  designated requirement: ${req.replace(/^.*?designated => /, '')}`)
}

log('Build DMG')
run('hdiutil', ['create', '-volname', APP_NAME, '-srcfolder', builtApp, '-ov', '-format', 'UDZO', dmgPath])

if (flags.has('--no-install')) {
  console.log(`\n✅ Packaged v${version} (not installed)`)
  console.log(`   app: ${builtApp}`)
  console.log(`   dmg: ${dmgPath}`)
  process.exit(0)
}

// ---------- 3. backup DB ----------
log('Backing up production database (if present)')
const backup = backupDatabase()

// ---------- 4. stop app, replace bundle ----------
const wasRunning = quitProductionApp()
log(`Installing to ${appPath}`)
rmSync(appPath, { recursive: true, force: true })
execFileSync('ditto', [builtApp, appPath], { stdio: 'inherit' })
capture('xattr', ['-dr', 'com.apple.quarantine', appPath])
run('codesign', ['--verify', '--deep', '--strict', '--verbose=1', appPath])

// Update manifest (belt & suspenders for the in-app "new version available" banner).
mkdirSync(userDataDir, { recursive: true })
writeFileSync(
  join(userDataDir, 'update.json'),
  JSON.stringify({ version, installedAt: new Date().toISOString(), appPath }, null, 2) + '\n'
)

// ---------- 5. relaunch + verify ----------
if (!flags.has('--no-restart')) {
  log('Launching installed app')
  run('open', ['-na', appPath])
  let pid = ''
  for (let i = 0; i < 20; i++) {
    execFileSync('sleep', ['0.5'])
    pid = capture('pgrep', ['-f', `${appPath}/Contents/MacOS/${APP_NAME}`]).split('\n')[0]
    if (pid) break
  }
  // Give the app a moment to open the DB / run its first reconcile.
  execFileSync('sleep', ['3'])
  let dbSummary = 'DB missing'
  if (existsSync(dbPath)) {
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const settingsRow = db.prepare("SELECT value FROM kv WHERE key = 'settings'").get()
        const settings = settingsRow ? JSON.parse(settingsRow.value) : {}
        const day = db.prepare('SELECT date, start_equity, equity, pnl_net FROM day_stats ORDER BY date DESC LIMIT 1').get()
        const snap = db.prepare('SELECT ts, equity FROM equity_snapshots ORDER BY ts DESC LIMIT 1').get()
        const days = db.prepare('SELECT COUNT(*) AS n FROM day_stats').get()
        dbSummary = `mode=${settings.mode} killSwitch=${settings.killSwitch} days=${days?.n} latestDay=${JSON.stringify(day)} latestSnap=${JSON.stringify(snap)}`
      } finally {
        db.close()
      }
    } catch (e) {
      dbSummary = `verification read failed (app still launched): ${e?.message || e}`
    }
  }
  console.log(`\n✅ Installed and launched v${version}`)
  console.log(`   pid: ${pid || 'NOT RUNNING'}`)
  console.log(`   app: ${appPath} (version ${capture('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(appPath, 'Contents/Info.plist')])})`)
  console.log(`   dmg: ${dmgPath}`)
  console.log(`   db backup: ${backup || 'n/a'}`)
  console.log(`   db: ${dbSummary}`)
  if (wasRunning && !pid) throw new Error('App did not relaunch after install')
  if (!pid) throw new Error('App did not launch after install')
} else {
  console.log(`\n✅ Installed v${version} (not restarted)`)
  console.log(`   db backup: ${backup || 'n/a'}`)
}
