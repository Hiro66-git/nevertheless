# nevertheless 🔒

A **private, invite-only community server** hosted on Cloudflare's global network
(Workers + static assets — the same infrastructure as Cloudflare Pages), controlled
entirely from your terminal with **Node + Wrangler**. Works from **Termux (Android)**
or **PowerShell (Windows)**.

## Features

- **Access-key gate** — nobody can even request an OTP without an invite key you issue.
- **Verified humans only** — username + Gmail/phone verified with a 6-digit OTP.
- **Community chat** — one public room for everyone: text, emoji, photos, videos, GIFs.
- **Private chats (E2E encrypted)** — AES-256-GCM, per-conversation keys.
  The server stores **only ciphertext**. It can never read a private chat.
- **Master key** — *you* (the admin) generate a keypair; every conversation wraps its
  key to your public key. Only your **master private key** (never uploaded, stays in
  your browser/offline) can decrypt any chat. Nothing else can — not the server,
  not Cloudflare, not other users.
- **Server live-hours** — the whole server opens and closes on *your* schedule
  (admin timezone, per-weekday windows, force open/closed override). When closed,
  everyone sees a countdown screen; your admin panel keeps working.
- **Super-restricted "human-only" rule** — no AI content, no bots, no AI text of any
  kind. Enforced with: signup attestation, visible rules, a server-side blocklist,
  one-tap reporting, and admin delete/ban powers.
- **Admin panel in the browser** — hours, invite keys, reports, user bans,
  blocklist, master key, and a **Decrypt tab** that reads any private chat with
  your master key (decryption happens locally in your browser).

## How the encryption actually works

```
account:  ECDH P-256 keypair ── private key stored wrapped with your RECOVERY KEY (shown once, stays on your device)

chat:     random AES-256-GCM data key (DEK) per conversation
          DEK wrapped to → participant A public key
                       → participant B public key
                       → your MASTER public key
messages: AES-256-GCM(DEK, conversation-id) → ciphertext only in the database
files:    AES-256-GCM(DEK) blob → ciphertext only in R2
```

- The server never sees a DEK, a recovery key, or your master private key.
- Your **recovery key** unlocks your identity key on a new device — back it up;
  nobody can restore it for you.
- The **master private key** is shown exactly once when you generate it. Store it
  offline (password manager / paper). It is the only key that can read every chat.

## Requirements

- Node.js 20+ (`node -v`)
- A Cloudflare account (free plan is enough to start)
- Wrangler (installed with `npm install` below)

---

## Where does it actually run? (Termux vs PC vs your friends' phones)

**Your devices are only build consoles. The server lives on Cloudflare.**

```
your Termux phone ──┐
                    ├── npm run deploy ──► Cloudflare edge ──► https://nevertheless.xxx.workers.dev
your PC ────────────┘        (one command)   (always on)         ▲
                                                                  │
                                        friends just open this link —
                                        no Termux, no PC, no tunnel,
                                        works even when your devices are off
```

- **"Start the Termux server"** = run `npm run deploy` from Termux. That pushes
  the code to Cloudflare and prints your public URL. There is nothing to keep
  running afterwards — no `wrangler dev`, no ngrok, no port forwarding.
  (`npm run dev` exists only for testing on your own device at `localhost:8787`.)
- **Friends enter via the link** you get from deploy + your `ACCESS_KEY`.
  They never need Termux, a PC, or your phone to be online.
- **Phones are first-class**: the UI is mobile-first (drawer sidebar, camera &
  gallery uploads, touch targets, safe-area insets), served over HTTPS (which
  Cloudflare enables automatically — required for encryption and clipboard).
  Tested targets: Chrome/Samsung Internet/Firefox on Android, Safari on iOS.
  Users can **Add to Home Screen** — it installs with an app icon and opens
  full-screen like a native app.
- **Honest phone caveats**: chat updates while the tab is open (refresh every
  2.5 s, instant on return to the tab); no background push notifications yet;
  private-chat media is capped at 20 MB and community media at 50 MB (long 4K
  camera clips can exceed that — record 1080p or keep clips short).

---

## Setup — Termux (old phone)

```bash
pkg update && pkg upgrade
pkg install nodejs git
git clone <your-repo-url> nevertheless && cd nevertheless
npm install
npx wrangler login        # opens a browser; log into Cloudflare and authorize
```

If the browser flow is awkward on the phone, use an API token instead
(create it at dash.cloudflare.com → My Profile → API Tokens, with
**Edit Cloudflare Workers** + **D1** + **R2** permissions):

```bash
export CLOUDFLARE_API_TOKEN="paste-token-here"
export CLOUDFLARE_ACCOUNT_ID="paste-account-id-here"
```

## Setup — PowerShell (Windows)

```powershell
# install Node from nodejs.org if you don't have it, then:
mkdir nevertheless; cd nevertheless
# clone your repo here, then:
npm install
npx wrangler login
# or with an API token:
$env:CLOUDFLARE_API_TOKEN = "paste-token-here"
$env:CLOUDFLARE_ACCOUNT_ID = "paste-account-id-here"
```

---

## Provision your Cloudflare resources (once)

```bash
# 1. database + storage bucket
npm run db:create        # prints a database_id → paste it into wrangler.jsonc
npm run r2:create

# 2. create the tables
npm run db:init          # applies schema.sql to the remote D1 database
```

## Secrets (once, then any time you want to rotate)

```bash
npx wrangler secret put ACCESS_KEY     # the invite key people type at the door
npx wrangler secret put ADMIN_KEY      # your admin-panel password
npx wrangler secret put RESEND_API_KEY # optional: real email OTP delivery
npx wrangler secret put GIPHY_API_KEY  # optional: GIF search in the composer
```

Phone OTP via SMS (optional):

```bash
npx wrangler secret put TWILIO_ACCOUNT_SID
npx wrangler secret put TWILIO_AUTH_TOKEN
npx wrangler secret put TWILIO_FROM     # e.g. +15551234567 or your sender ID
```

**No email/SMS provider yet?** Set `DEV_MODE` to `"true"` in `wrangler.jsonc`
vars during bring-up: the OTP is shown on screen automatically so you can test
the full flow. **Turn it off (`"false"`) for real users** — with DEV_MODE off and
no provider configured, OTP requests fail closed instead of leaking codes.
`EMAIL_FROM` (optional var) sets the From header for Resend, e.g.
`"nevertheless <you@yourdomain.com>"`.

## Deploy

```bash
npm run deploy
```

Wrangler prints your live URL (e.g. `nevertheless.<your-subdomain>.workers.dev`).
The frontend and API are served together from that one URL — no separate Pages
project needed. Add a custom domain in the Cloudflare dashboard if you want one.

---

## First-run checklist (you, the admin)

1. Open your site → enter your `ACCESS_KEY` → verify with OTP → pick username.
2. Accept the rules checkbox (this is the human-only attestation).
3. **Save your recovery key** when shown — it is the only way to unlock private
   chats on a new device.
4. Click **⚙ (admin panel)** → enter `ADMIN_KEY`:
   - **Master key** → *Generate master key now* → **copy the private key somewhere
     safe** (shown once). Private chats stay disabled until this exists.
   - **Invite keys** → add keys to hand out to members (revoke anytime).
   - **Hours** → set your live schedule (timezone + open/close + weekdays), or
     use *force OPEN / force CLOSED*.
   - **Rules** → add words/phrases to block in the community chat.
5. If you haven't yet: `wrangler secret put` your providers, set `DEV_MODE` back
   to `"false"`, and `npm run deploy` again.

## Day-to-day admin

| Want to… | Do this |
|---|---|
| Open/close server now | ⚙ → Hours → Override → force OPEN / CLOSED |
| Set nightly live hours | ⚙ → Hours → e.g. `18:00`–`23:30`, tick weekdays |
| Invite someone | ⚙ → Invite keys → generate + send them the key |
| Kick a troll | ⚙ → Users → ban (kills their session instantly) |
| Handle reports | ⚙ → Reports → delete message / mark handled |
| Block a word | ⚙ → Blocklist → one term per line → save |
| Read any private chat | ⚙ → Decrypt → paste/load master key → pick conversation |
| Rotate invite keys | ⚙ → Invite keys → revoke old, add new |

## House rules (built into the product)

The rules modal every user must accept states, in short:

1. **No AI content, ever** — no AI-generated text, images, video, voice, captions,
   translations or code.
2. **No bots** — no automation, scheduled posts, chatbots, AI assistants.
3. **Verified humans only** — Gmail/phone + OTP.
4. **Access is a privilege** — never share keys/OTPs.
5. **Respect privacy** — private chats are E2E encrypted; only the master key
   holder can decrypt them.
6. **No illegal/hateful content** — report it; admins delete and ban.

**Honest limits:** no system can *prove* a piece of text wasn't AI-assisted —
especially inside end-to-end encrypted chats, which the server deliberately
cannot read (that's the whole point of the encryption). So enforcement is:
attestation at signup + visible rules + community reporting + your
blocklist/ban/delete powers. The blocklist scans community messages only;
private chats are protected by design.

## Local development & tests

```bash
# local server with test secrets (ACCESS_KEY=test123, ADMIN_KEY=admin123, DEV_MODE=true)
# .dev.vars is gitignored — copy it if missing:
#   ACCESS_KEY=test123
#   ADMIN_KEY=admin123
#   DEV_MODE=true
npm run db:init:local
npm run dev                 # http://localhost:8787

# in a second terminal — 42-check end-to-end test (auth, E2E DMs, master-key
# decrypt, media, schedule, moderation, bans):
node scripts/e2e-test.mjs
```

## Costs & limits (free tier)

- Workers/D1/R2 free tiers cover a small community comfortably.
- Media: **50 MB** max per file in community chats, **20 MB** in private chats
  (encrypted client-side). R2 free tier: 10 GB storage, no egress fees.
- Chat updates are polled every 2.5 s while the tab is visible.

## Project layout

```
wrangler.jsonc     worker config (D1, R2, static assets)
schema.sql         database tables
src/
  index.js         router + schedule gate + session auth
  auth.js          access key, OTP, registration, sessions
  chat.js          community + E2E encrypted DMs
  media.js         uploads (R2), GIF search/import
  admin.js         admin panel API (hours, keys, reports, decrypt data)
  lib.js           helpers, schedule math, OTP providers
public/
  index.html       app shell
  app.js           chat UI, polling, admin panel
  crypto.js        client-side E2E crypto (ECDH + AES-GCM)
  style.css
scripts/
  e2e-test.mjs     full-stack smoke test
```

## Troubleshooting

- **"no messaging provider configured"** — set `RESEND_API_KEY` (email) or
  Twilio secrets (SMS), or temporarily `DEV_MODE: "true"` while testing.
- **`database_id` error** — run `npm run db:create` and paste the printed id
  into `wrangler.jsonc`.
- **Members stuck on "server closed"** — check Hours → Override; you may have
  left *force CLOSED* on.
- **Admin can't decrypt an old conversation** — that chat was created *before*
  you generated the master key (it has no master wrap). Chats created after the
  key exists are always readable with it.
- **User lost their recovery key** — their old private chats are unreadable
  forever (by design). They keep their account; old DMs stay locked.
- **wrangler login fails in Termux** — use the API-token env vars shown above
  instead of the browser flow.
