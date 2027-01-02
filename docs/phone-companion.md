# Phone companion

Autopilot can expose a focused mobile PWA for **status, approvals, alerts, learnings, strategy
candidates and chat** while keeping the full trading cockpit on your Mac. Phone access is **off by
default** and has to be enabled from the desktop **Phone** page.

## What you get

| Screen | Contents |
|---|---|
| **Overview** | Mode, equity, day P&L and goal progress, cooldown countdown, bot status/errors, monthly goal pace, compact positions with portfolio share and stops/TPs |
| **Approvals** | Pending approvals with preview, classifier verdict and expiry; two-step confirm/deny; recent history |
| **Alerts** | New approvals, approval outcomes, protective actions, cooldowns, trades, errors and daily goal reached |
| **Lessons** | Daily learnings with search, tag filter, markdown body and evidence from the logs |
| **Lab** | Strategy candidates with eligibility, metrics, holdout, day-by-day benchmark and code (read-only; activation stays on the desktop) |
| **Chat** | Read the assistant conversation, send new requests and apply proposed settings patches (mode/kill switch still non-LLM-editable) |

The PWA supports **Web Push** (service worker + VAPID). Notifications are generic — no trade amounts
— and never execute trades themselves. Tapping one opens the app at the relevant tab; approving or
denying always requires the confirmation sheet inside the authenticated app.

## How it works

```text
Android Chrome (PWA)
      │  HTTPS
      ▼
Tailscale Serve  or  ngrok / Cloudflare Tunnel  (+ identity gate for public tunnels)
      │  proxies to 127.0.0.1:4780
      ▼
Electron main process ── companion server (pairing, sessions, slim API, SSE, Web Push)
      └── existing Bot + SQLite
```

- The companion server binds only to **`127.0.0.1`** (production port `4780`; dev `4781`, override
  with `AUTOPILOT_COMPANION_PORT`). It never listens on a LAN or public interface.
- The phone talks to a **small, dedicated API** — not Electron IPC, not the desktop app, not the raw
  database state.
- The Mac must be awake and Autopilot running. If the app stops, the phone cannot connect and
  approvals cannot execute; Coinbase-side stops and take-profits remain active.
- Web Push delivery itself is handled by the browser's push service; opening the app still requires
  reaching the Mac.

## 1. Enable and pair

1. Open **Autopilot → Phone**.
2. Turn **Phone access** on. The card shows the active endpoint and its transport.
3. Configure one transport below.
4. Click **Generate pairing code**. A one-time code (valid 5 minutes) and QR code appear.
5. On Android, open the HTTPS link in Chrome, sign in to any tunnel gate, then confirm pairing.
6. Install the PWA from Chrome's menu (**Install app / Add to Home screen**).
7. Open the installed app → **Overview → Lock-screen notifications → Enable**.
8. On the desktop Phone page, click **Send test notification**.

Changing the public URL changes the PWA origin. Pair again at the new address, re-enable
notifications, and revoke the old device under **Paired phones**.

## 2. Choose a transport

### Option A — Tailscale Serve (private, recommended when available)

Traffic stays on your tailnet; no public endpoint exists.

**One-time setup**

- Install Tailscale on the Mac and phone, signed into the same tailnet.
- Enable **MagicDNS** and **HTTPS certificates** in the Tailscale admin console → DNS.
- Run once on the Mac:

```sh
tailscale serve --bg http://127.0.0.1:4780
# if the CLI is not on PATH on macOS:
/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg http://127.0.0.1:4780
```

Open `https://<mac>.<tailnet>.ts.net` on the phone with Tailscale connected. Verify locally:

```sh
tailscale serve status
curl https://<mac>.<tailnet>.ts.net/api/health   # {"ok":true}
```

Use **Serve**, not Funnel. Some corporate VPN clients on the Mac conflict with Tailscale; if so,
use a custom tunnel instead.

### Option B — Custom HTTPS tunnel (ngrok / Cloudflare Tunnel)

An outbound tunnel agent needs no VPN interface, no router port and no inbound firewall rule. It
coexists with most corporate VPN clients. The saved tunnel origin takes precedence over Tailscale.

1. In **Phone → Custom tunnel**, enter an HTTPS origin — no path, query, credentials or trailing
   path, e.g. `https://your-name.ngrok-free.app` — and click **Save URL**.
2. Run the tunnel against port `4780` (ngrok example):

```sh
ngrok http 4780 --url https://your-name.ngrok-free.app
```

Use a **reserved/static** domain. Random quick-tunnel URLs change the origin and break sessions and
push subscriptions. Cloudflare Tunnel works the same way: point a named tunnel hostname at
`http://127.0.0.1:4780` and save that HTTPS origin.

The UI shows the exact command for the configured port and URL.

> [!WARNING]
> A custom tunnel is reachable from the public internet. Autopilot still requires a pairing code and
> a paired-device session for every API call, but put an identity gate in front and disable Phone
> access / stop the tunnel when you are finished.

#### Recommended: protect a public tunnel with ngrok OAuth

Create a Traffic Policy file, e.g. `~/.config/ngrok/autopilot-policy.yml`:

```yaml
on_http_request:
  # Require Google sign-in before any request reaches Autopilot.
  - actions:
      - type: oauth
        config:
          provider: google
  # Only the listed account may proceed; everyone else gets 403.
  - expressions:
      - "!(actions.ngrok.oauth.identity.email in ['you@example.com'])"
    actions:
      - type: deny
        config:
          status_code: 403
```

Run ngrok with the policy:

```sh
ngrok http 4780 \
  --url https://your-name.ngrok-free.app \
  --traffic-policy-file ~/.config/ngrok/autopilot-policy.yml
```

Verify that an unauthenticated request is redirected to the identity provider instead of receiving
the app:

```sh
curl -sI https://your-name.ngrok-free.app/ | head -5   # expect 302, not 200
```

Notes:

- Managed providers include Google, Microsoft, GitHub and others; replace `provider` and the email
  rule as needed.
- ngrok OAuth sessions default to a fixed 3-day maximum and 24-hour idle timeout. When one expires,
  open the URL in Chrome, sign in again and reload the PWA. JSON calls from the mobile app send
  `ngrok-skip-browser-warning`; a first HTML visit on the free plan may still show ngrok's one-time
  “Visit site” page.
- Cloudflare Tunnel users can put Cloudflare Access (SSO / email OTP) in front instead.
- If the tunnel is public and no identity gate is configured, the pairing/session/CSRF controls
  inside Autopilot remain the only access barrier — and an unauthenticated visitor can load the
  static PWA shell and reach the pairing endpoint. That is why the gate is strongly recommended.

## Security model

- **Loopback bind:** `127.0.0.1` only. Tunnels proxy to it; nothing else is exposed.
- **Pairing:** 8-character, single-use code in the URL fragment, 5-minute expiry, attempt lockout.
  The code is exchanged once for a device session.
- **Sessions:** 256-bit random token in an `HttpOnly; SameSite=Strict` cookie (`Secure` over HTTPS);
  only its SHA-256 hash is stored in SQLite. Devices expire after 30 days and can be revoked
  instantly, which also drops their SSE stream and push subscriptions.
- **CSRF & origin checks:** every mutation needs the per-device `X-Companion-CSRF` header; Host and
  Origin must match localhost or the single active public hostname. A strict CSP (including
  `frame-ancestors 'none'`) applies and no CORS headers are sent. Pairing codes are invalidated when
  the public URL changes.
- **Approval safety:** `Bot.decideApproval` has a single-flight guard. The decision re-validates
  policy, risk caps, cooldown, scope and expiry before execution. Expired/stale approvals fail
  closed; there is no offline queue.
- **Push:** VAPID private key is encrypted with the macOS Keychain (`safeStorage`); subscriptions
  belong to paired devices and are deleted on revoke. Push payloads are generic; no amounts or
  account data are included.
- **Slim surface:** the mobile API exposes the slim overview, approvals, alerts, push, learnings,
  strategy candidates/benchmarks and chat. No Coinbase credentials, full settings dump, raw decision
  log, LLM usage, cycle controls, chart data or position closing. Strategy activation stays on the
  desktop; chat patches are validated/sanitized by the same `sanitizeSettingsPatch` as desktop
  (mode and kill switch are never LLM-editable) and require an explicit Apply from a paired device.
- **Alerts:** curated from the decision log with dedupe; enabling phone access never replays a
  backlog, and repeated identical error pushes are throttled.

## Mobile API surface

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/pair` | Exchange a one-time pairing code for a device session |
| `GET` | `/api/session` | Session info, CSRF token, push public key (or `{authenticated:false}`) |
| `GET` | `/api/overview` | Slim dashboard state |
| `GET` | `/api/approvals` | Pending approvals + recent history |
| `POST` | `/api/approvals/:id/decision` | Approve / deny (CSRF required) |
| `GET` | `/api/alerts` | Curated alerts + unread count |
| `POST` | `/api/alerts/read` | Advance read cursor |
| `GET` | `/api/learnings` | Daily lessons (newest first) |
| `GET` | `/api/strategies` | Strategy registry list + active id |
| `GET` | `/api/strategies/:id` | Strategy entry + benchmark + code |
| `GET` | `/api/chat` | Chat messages + LLM status |
| `POST` | `/api/chat/send` | Send a chat message (CSRF required; single-flight) |
| `POST` | `/api/chat/apply` | Apply a proposed settings patch (CSRF required) |
| `POST` | `/api/push/subscribe` / `unsubscribe` | Manage Web Push subscription |
| `POST` | `/api/logout` | Unpair this phone |
| `GET` | `/api/events` | SSE change notifications |

The PWA talks only to these routes. Electron IPC and desktop-only actions are never proxied.

## Operational notes

- **Laptop closed / asleep:** the app and tunnel stop; approvals cannot execute. Use a power setting
  or always-on machine if you need availability.
- **Stop access:** toggle **Phone access** off and stop the tunnel agent. Resting exchange orders are
  not affected.
- **Revoke a device:** Phone → Paired phones → **Revoke**.
- **Dev builds:** companion runs on the dev database/port; live trading is blocked. Tailscale Serve
  should point to the production app's port `4780`.
- **Custom tunnel URL** is persisted in `kv['companion_public_url']`; clear it to fall back to
  Tailscale Serve.

For a quick smoke test on a dev build, pair against localhost (`http://127.0.0.1:4781/#pair=…`) with a
temporary `AUTOPILOT_USER_DATA` copy — never against production data.
