import * as webpushNamespace from 'web-push'
import type { Db } from '../db'

// Works both in the bundled CJS main process and in Vitest's ESM runtime (namespace has the functions).
const webpush: typeof webpushNamespace = ((webpushNamespace as any)?.default ?? webpushNamespace) as typeof webpushNamespace

export interface SecretCodec {
  encrypt(plain: string): string
  decrypt(cipher: string): string
}

export interface PushPayload {
  title: string
  body: string
  tag: string
  url: string
}

export interface PushSendOptions {
  ttlSeconds?: number
  urgency?: 'very-low' | 'low' | 'normal' | 'high'
}

export interface PushSendResult {
  sent: number
  removed: number
  failed: number
}

/** Base64 codec for tests / environments where Electron safeStorage is not available. */
export const base64SecretCodec: SecretCodec = {
  encrypt: (plain) => `b64:${Buffer.from(plain, 'utf8').toString('base64')}`,
  decrypt: (cipher) => {
    if (!cipher.startsWith('b64:')) throw new Error('unsupported secret encoding')
    return Buffer.from(cipher.slice(4), 'base64').toString('utf8')
  }
}

/**
 * Web Push (VAPID) sender. The VAPID private key is encrypted with the injected codec (macOS Keychain
 * through Electron safeStorage in the packaged app) and only subscriptions of paired devices are stored.
 */
export class PushService {
  constructor(private db: Db, private codec: SecretCodec) {}

  private ensureVapid(): { publicKey: string; privateKey: string } {
    const saved = this.db.kvGet<{ publicKey: string; privateKeyCipher: string }>('companion_vapid')
    if (saved?.publicKey && saved.privateKeyCipher) {
      try {
        return { publicKey: saved.publicKey, privateKey: this.codec.decrypt(saved.privateKeyCipher) }
      } catch {
        // If the key cannot be decrypted (e.g. keychain reset), rotate it; existing subscriptions will be replaced.
      }
    }
    const keys = webpush.generateVAPIDKeys()
    this.db.kvSet('companion_vapid', {
      publicKey: keys.publicKey,
      privateKeyCipher: this.codec.encrypt(keys.privateKey),
      createdAt: new Date().toISOString()
    })
    // Subscriptions created under an old key can never validate with the new one.
    for (const s of this.db.listCompanionPushSubscriptions()) this.db.deleteCompanionPushSubscription(s.endpoint)
    return keys
  }

  getPublicKey(): string {
    return this.ensureVapid().publicKey
  }

  async sendToAll(payload: PushPayload, opts: PushSendOptions = {}): Promise<PushSendResult> {
    const result: PushSendResult = { sent: 0, removed: 0, failed: 0 }
    const subs = this.db.listCompanionPushSubscriptions()
    if (!subs.length) return result
    const vapid = this.ensureVapid()
    webpush.setVapidDetails('mailto:autopilot@localhost', vapid.publicKey, vapid.privateKey)
    const data = JSON.stringify(payload)
    for (const sub of subs) {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          data,
          {
            TTL: Math.max(30, Math.min(86_400, Math.round(opts.ttlSeconds ?? 600))),
            urgency: opts.urgency ?? 'normal'
          }
        )
        this.db.markCompanionPushSuccess(sub.id, new Date().toISOString())
        result.sent++
      } catch (e: any) {
        const status = Number(e?.statusCode || e?.status || 0)
        if (status === 404 || status === 410) {
          // Subscription is gone (app uninstalled / permission revoked): clean it up.
          this.db.deleteCompanionPushSubscription(sub.endpoint)
          result.removed++
        } else {
          this.db.markCompanionPushFailure(sub.id)
          result.failed++
        }
      }
    }
    return result
  }

  async sendTest(): Promise<PushSendResult> {
    return this.sendToAll(
      {
        title: 'Autopilot',
        body: 'Notifications are working on this phone.',
        tag: 'autopilot-test',
        url: '/?tab=alerts'
      },
      { ttlSeconds: 300, urgency: 'normal' }
    )
  }
}
