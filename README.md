# Deadrop

<p align="center">
  <a href="https://apps.apple.com/app/id6841588513"><img alt="Download on the App Store" src="https://img.shields.io/badge/App_Store-Download-0D96F6?style=for-the-badge&logo=apple&logoColor=white"></a>
  <a href="https://deadrop.tonysapps.info/?app"><img alt="Open the web app" src="https://img.shields.io/badge/Web_app-Open-00C853?style=for-the-badge&logo=googlechrome&logoColor=white"></a>
  <a href="https://buymeacoffee.com/tonyagua"><img alt="Buy me a coffee" src="https://img.shields.io/badge/Buy_me_a_coffee-Support-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black"></a>
</p>

Private messenger for 1:1 and small group chats. Installable PWA with no account, phone number or email: keys are generated on the device, people connect by scanning a QR code (or opening an invite link), and chats live only in local storage.

- Web app: https://deadrop.tonysapps.info
- iPhone, iPad and Mac: "Deadrop Messenger" on the App Store, built from this repository by [.github/workflows/native.yml](.github/workflows/native.yml)
- License: [MIT](LICENSE). Security reports: see [SECURITY.md](SECURITY.md).

**Support Deadrop.** Deadrop is free, has no ads and collects nothing about you, so nobody is paying for it but me. The relay that carries everyone's encrypted messages and files runs on Cloudflare, and its bill grows as more people use it. If Deadrop is useful to you, [buying me a coffee](https://buymeacoffee.com/tonyagua) helps keep the servers running. Deadrop Pro (extra themes, in the app) helps the same way. Neither is ever needed to send, store or protect a message.

This repository is everything Deadrop runs: the web app, the relay Worker, and the native app shells. The production relay and the store builds are deployed from `main` by GitHub Actions.

**Worker with assets and two Durable Object classes.** `public/` is the app (no build step), `src/relay.js` is the relay. Bindings: `ASSETS`, `MAILBOX` (Durable Object `Mailbox`), `PUSH_CONFIG` (Durable Object `PushConfig`), both SQLite-backed. Secrets: `FCM_SERVICE_ACCOUNT` (optional, Firebase service-account JSON for alerts in the iOS and Android apps). Served at deadrop.tonysapps.info (custom domain, set in Cloudflare) and deadrop.drazenfire.workers.dev.

**iOS and Android apps**: a Capacitor shell around `public/`, in `native/`. How they differ from the PWA, how to build them, and the one-time store setup are in [docs/NATIVE.md](docs/NATIVE.md).

> Status: first working version. The protocol is assembled from audited primitives and published designs, but this composition has **not** been independently audited. Do not rely on it where a mistake could hurt someone.

## What works
- Setup with a name and passphrase; unlock; change passphrase; lock; erase everything.
- Pairing by single-use QR code / invite link, with 60-digit safety numbers to compare.
- Text messages with delivery and read receipts (read receipts can be turned off).
- Threads (reply in thread, reply counts, quoted root in the main timeline), reactions, edit, delete for everyone.
- Disappearing messages per chat (5 minutes to 1 week), synced to both sides.
- Offline: outgoing messages queue and retry; incoming messages wait on the relay (up to 30 days).
- Content-free notifications ("New message") while the app is open in the background.
- Eight themes (Neon, Matrix, Synthwave, Ultraviolet, Redline, Amber, Ghost, Holo), chosen in Settings. The choice is a plain `localStorage` preference so it applies before unlock.
- Deadrop Pro (optional, $3.99 once, a license key from the separate Tony's Apps `pro` service, or an in-app purchase in the iOS app): **looks only**. Six more themes (Blackout, Toxic, Glacier, Blood Moon, Vapor, Circuit), five animated backgrounds for any theme (rain, starfield, snow, embers, fireflies), four more bubble styles and seven more message fonts (the free picker has the theme font, JetBrains Mono, Retro Terminal and Comic Neue). Nothing that sends, stores or protects a message may ever depend on it. The dialog and key handling are `public/pro-line.js`, shared with other Tony's Apps apps (its canonical copy lives in a private repository; `public/pro-line.css` is generated from it because the CSP forbids inline styles). Edit them only together with that copy. Without a key Deadrop never contacts the Pro server; with one it re-checks the key about once a day, sending only the key. If the key lapses the look falls back to Neon, and the choice returns with the key.

- Group chats of up to 16 people. A group message is encrypted separately for each member over the existing 1:1 sessions; there is no group key and the relay cannot tell a group message from any other. Members who were not yet contacts are introduced through the person who made the group. That person passes on the invite and could substitute their own, so introduced contacts stay "not verified" until safety numbers are compared.
- Opt-in push while the app is closed: an empty Web Push ping, so the alert can only say "New message".
- Passkey unlock (WebAuthn PRF) as a second way in; the passphrase always works.
- Face ID / Touch ID is the same passkey unlock; a card offers it once after setup.
- "Stay unlocked on this device" (off by default): a non-extractable device key wraps the master key for 1, 7 or 30 days, or until you tap Lock now, which always asks again. Anyone who can run Deadrop on that device can open it, so Face ID is the safer choice.
- Encrypted backup export and restore. A backup holds the identity key and history but no session keys, so contacts must be paired again after a restore.
- Swipe from the left edge to go back on touch screens.
- Search: the magnifier in the chat list finds chats by name, messages (including thread replies and file names) and notes and lists (titles, text, list items, replies, file names). It runs only on the device: the unlocked vault is read into memory while search is open and dropped on Cancel or Lock; no index is written and nothing is sent. Case, accents and formatting markers are ignored, and every word must match. Code: `public/core/search.js`, `public/ui/search.js`.
- File transfer up to 50 MB, in 1:1 chats and groups. Each recipient gets its own copy, encrypted on the sender's device under a one-off key in 1 MiB chunks; the key travels inside the normal encrypted message. Nothing opens by itself: only PNG, JPEG, WebP and GIF are ever shown (in an `<img>`), every other type is only saved as plain data, and names are made safe. Photos are redrawn before sending, which removes location and camera details, unless "Send the original" is chosen. Received files are kept encrypted on the device and deleted with their message.
- Voice messages: with the text box empty the send button becomes a mic. Hold it to record and let go to send; while holding, slide left to lock (hands free, with Delete, Stop and Send) or slide up to cancel. Stop gives a preview to play back before sending or deleting. A mouse click or the keyboard starts a locked recording. Up to 10 minutes. A recording is an ordinary encrypted file (AAC in MP4 where the device can record it, otherwise Opus in WebM) with its length and a small waveform; apps from before voice messages show it as a file to save. It downloads and plays when tapped, at 1×, 1.5× or 2×, and only ever from a voice message. The microphone is used only while recording (`public/ui/voice.js`).
- A device added to a group does nothing on that group's behalf until the person taps Join.

Linked devices (1.4, `docs/SYNC.md`): link by QR with a 6-digit check, every device of a contact gets its own copy, your devices stay in step (sent messages, read state, notes, groups, new contacts, read receipts and theme), files go to each person once whatever their device count, remove a device from any other, and Reset my safety number for a lost device. Not built yet: relay rate limiting, files in backups (a backup only notes that a file was there). Plans are in `docs/PLAN.md`.

## How it is put together
| File | Role |
|---|---|
| `public/core/crypto.js` | Handshake, Double Ratchet, padding, safety numbers, vault key derivation |
| `public/core/store.js` | IndexedDB with every record encrypted |
| `public/core/transport.js` | WebSocket to our mailbox, HTTPS POST to other people's |
| `public/core/messenger.js` | Contacts, groups, pairing, send/receive, outbox, receipts, expiry |
| `public/core/groups.js` | Group rules: who may change what, payload validation |
| `public/core/files.js` | File chunk encryption, padding, and checks on file descriptions and names |
| `public/core/backup.js` | Encrypted backup format and the allow-list of what is exported |
| `public/core/push.js`, `src/push.js`, `src/fcm.js` | Push subscription (client), VAPID sending and FCM sending for the apps (relay) |
| `public/core/platform.js` | Web or app: the native bridge and the relay a new mailbox uses |
| `native/` | Capacitor project for the iOS and Android apps (see docs/NATIVE.md) |
| `public/ui/*.js` | Shared DOM helpers and themes, rain effect, gestures, group, vault and push screens |
| `public/app.js`, `style.css` | Interface (DOM built with `textContent`, never `innerHTML`) |
| `public/vendor/*.js` | Pinned bundles of the noble crypto libraries, `qrcode-generator` and `jsQR` |
| `src/relay.js` | The relay |

### Encryption
- **Pairing**: X3DH-style triple Diffie-Hellman on X25519, mixed with an ML-KEM-768 shared secret (the PQXDH idea), so the session key holds unless both are broken. The inviter's key bundle is stored on the relay encrypted under a key that exists only in the QR code; the scanner's identity key is sent encrypted. A relay never sees an identity key on the messaging path (an abuse report, below, is the one exception).
- **Messages**: Signal Double Ratchet (HKDF-SHA-256 root chain, HMAC-SHA-256 message chains), XChaCha20-Poly1305, identity keys bound as associated data, plaintext padded to size buckets. Forward secrecy and post-compromise security come from the ratchet. The ongoing ratchet is classical; only the handshake is post-quantum.
- **At rest**: a random master key encrypts every IndexedDB record; it is wrapped by Argon2id (32 MiB, 3 passes) of the passphrase. Record keys in the clear are random ids only.

### Relay
A mailbox is a Durable Object addressed by a random id. The owner authenticates with a bearer token (the relay stores its SHA-256) over one WebSocket and issues a separate send token per contact, so deleting a contact revokes their ability to deliver. Senders `POST` ciphertext; it is pushed to the owner and deleted once acknowledged, or after 30 days. A mailbox untouched for 180 days is erased. Invite links carry the relay origin, so people on different deployments of this worker can talk to each other.

### What the operator holds (and does not)
The aim is that an operator asked for records has nothing useful to give.
- **Never collected on the messaging path:** IP addresses, names, keys, message content, who is in which group. The one exception is an abuse report, which a person chooses to send and which holds the reported contact's name, identity key, mailbox address and, if included, recent messages as text, for up to 90 days (see "Abuse reports"). The relay code does not log (`test/static.test.mjs` fails the build if it does) and Cloudflare log collection is off (`observability` disabled).
- **Never in a URL:** mailbox ids and tokens travel in request bodies and the WebSocket subprotocol header.
- **Files:** encrypted chunks wait in the recipient's mailbox until fetched (then deleted) or for 7 days, capped at 200 MB per mailbox and 128 MB from any one sender. The relay sees their padded size and which send token stored them, nothing else.
- **Stored per mailbox:** a hash of the owner token; the send tokens; for a send token whose owner muted that contact while closed-app alerts are on, when the mute ends; queued ciphertext with the send token it arrived on and a day-rounded date; the highest message id handed out (reserved in blocks of 1000); a day-rounded "last seen"; and, only if push is switched on, one push address for that browser.
- **Still visible to Cloudflare as the host:** IP addresses, timing and sizes of requests. Use a VPN or Tor, or run your own relay, if that matters.
- **Recovery window:** SQLite-backed Durable Objects can be rolled back to any point in the last 30 days, so deleted ciphertext and tokens remain recoverable by whoever controls the Cloudflare account for that long. The ciphertext stays unreadable: the devices have already ratcheted past those keys.
- **Push:** the browser vendor's push service sees that something arrived and when. In the apps, Google's Firebase Cloud Messaging (and, on iPhone, Apple's push service) sees the same.

### Known limits
- A PWA trusts whoever serves it: a compromised host could ship malicious code. Mitigations here are a strict CSP (`public/_headers`: no inline script, no third-party origins) and vendored, pinned dependencies.
- Up to 2 linked devices per identity, 5 with Pro (docs/SYNC.md); contacts on apps older than 1.4 only reach the device they paired with. Only one tab may be open at a time (enforced with Web Locks).
- Rate limits are per Cloudflare location and approximate (Workers Rate Limiting bindings in `wrangler.jsonc`): 120 messages a minute from one sender, 300 a minute into one mailbox (and as many invite lookups and reconnects), 200 file chunks a minute, 10 reports a minute. They are keyed on send tokens and mailbox ids, never addresses, so they slow floods and runaway scripts rather than stop a determined attacker. Busy answers are 429, which the apps treat as "try again later". Per-mailbox caps on top: 1000 queued messages of 64 KiB, 200 MB of file chunks. Storage is the one thing here that can grow with use: see "Cost" below.
- An invite link is a bearer secret until used. Whoever opens it first connects, which is what safety numbers are for. An unused code stops working after 24 hours, and "New code" cancels it at once.

### Abuse reports
Contact sheet, "Report…": the person picks a reason, may add a note, and chooses whether to include the last 20 messages of that chat (on by default) and whether to block and delete the contact (on by default). The report goes to the relay their mailbox is on (`POST /relay/v1/report`, `src/reports.js`). It holds the reason, the note, the reported contact's chosen name, identity key and mailbox address, and, if included, those messages as readable text with dates rounded to the day. Nothing about the reporter is sent or stored. Reports are erased after 90 days.

The operator reads and acts on them with the `REPORTS_TOKEN` Worker secret (without it these routes answer 404):
```
curl -H "Authorization: Bearer $REPORTS_TOKEN" https://deadrop.tonysapps.info/relay/v1/reports
curl -X POST -H "Authorization: Bearer $REPORTS_TOKEN" -d '{"sid":"<reported.sid>","corroboration":"<independent evidence>"}' https://deadrop.tonysapps.info/relay/v1/reports/close   # erase the reported mailbox
curl -H "Authorization: Bearer $REPORTS_TOKEN" https://deadrop.tonysapps.info/relay/v1/reports/closes                    # record of closes, with the corroboration given
curl -X DELETE -H "Authorization: Bearer $REPORTS_TOKEN" https://deadrop.tonysapps.info/relay/v1/reports/<id>                           # handled
```
Closing a mailbox only works when the reported person's mailbox is on this relay (`reported.relay`).

**Report content is an unverified lead. It is never, by itself, grounds for closing a mailbox.** Anyone can send a report about any identity key, and the messages in it are typed by the reporter; nothing proves they are real (why, and what was considered: [docs/REPORTS.md](docs/REPORTS.md)). So `close` answers 400 unless the body has a `corroboration`: what independent evidence, outside the report's content, justifies it. The relay keeps it with the close for a year (`GET /relay/v1/reports/closes`). At most 25 reports about one identity key are stored at once; more are answered as if stored and dropped.

Each new report also emails support@notice.tonysapps.info (at most one email per 15 minutes) through [Resend](https://resend.com), from relay@notice.tonysapps.info. The email says only how many reports are waiting and their reasons. It needs the Worker secret `RESEND_API_KEY` (a Resend key with sending access to that domain); without it no email is sent. If sending fails, the report is still stored and the next report tries again; the relay logs nothing, so look for refused requests in Resend's dashboard.

## Cost
Everything runs on Workers and SQLite-backed Durable Objects, with no R2, KV or paid add-ons. The part that scales with use is Durable Object storage, almost all of it file chunks waiting to be picked up: at most 200 MB per mailbox (128 MB from one sender) for at most 7 days, and at most 50 GB across the whole relay (`BLOB_BUDGET`, about $10 a month when full on Workers Paid); past that, uploads are refused (`relay-full`) until files are picked up or expire. Each message costs about two SQLite row writes (stored, then deleted on acknowledgement), the other cost that grows with use. On the Workers Free plan storage is capped rather than billed; on a paid plan storage past the included amount is billed per GB-month. Lower `BLOB_QUOTA` or `BLOB_TTL` in `src/relay.js` to tighten it.

## Test
```
node test/crypto.test.mjs      # protocol
node test/groups.test.mjs      # group rules
node test/backup.test.mjs      # backup format and what it may contain
node test/threads.test.mjs     # reply tree, thread links, old-message compatibility
node test/push.test.mjs        # VAPID and push sending, with a stubbed push service
node test/fcm.test.mjs         # FCM sending for the apps, with stubbed Google endpoints
node test/files.test.mjs       # file chunk encryption and file descriptions
node test/reports.test.mjs     # abuse report checks and operator routes
node test/link.test.mjs        # link codes and device limits
node test/shared-notes.test.mjs # shared notes in chats: merging, who may delete, size cap
node test/static.test.mjs      # no logging, no HTML from strings, no ids in URLs
npx wrangler dev --port 8791   # in another terminal, for the rest
node test/relay.test.mjs
export NODE_PATH=$(npm root -g)          # Playwright + Chromium
node test/e2e.test.mjs                   # two browsers, 1:1
node test/groups.e2e.mjs                 # three browsers, groups and introductions
node test/vault.e2e.mjs                  # passkey (virtual authenticator), export, restore
node test/backup-groups.e2e.mjs          # backup and restore with a group present
node test/files.e2e.mjs                  # file transfer, 1:1 and group, storage upgrade
node test/share.e2e.mjs                  # sharing in from other apps (native bridge stubbed)
node test/scroll.e2e.mjs                 # the chat follows new messages, own sends always
node test/link.e2e.mjs                   # linking a second device (6-digit code, transfer, free limit, removal)
node test/sync.e2e.mjs                   # settings, a file once for two devices, groups, Reset my safety number
node test/shared-notes.e2e.mjs           # shared notes in a 1:1 chat (with a linked device) and in a group
node test/report.e2e.mjs                 # New code, reporting (start wrangler dev with --var REPORTS_TOKEN:dev-reports)
```
Not covered by any test: real push delivery, real passkey hardware, camera scanning, real phones.

## Vendored libraries
`vendor-src/` pins the versions (`package.json` + lockfile). To rebuild `public/vendor/`: `cd vendor-src && npm ci && npm run build`.

## Deploy
`npx wrangler deploy` from the repository root. `.github/workflows/deploy.yml` does this on every push to `main` after the tests pass (secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`). The first deploy creates the `Mailbox` Durable Object class (migration `v1`). Bump `CACHE` in `public/sw.js` and `VERSION` in `public/app.js` when shipping changes.

### Running your own relay
Fork, then edit `wrangler.jsonc`: give the worker your own name, pick rate-limit `namespace_id`s unused in your Cloudflare account, and, if you want abuse report emails, change the addresses in `src/reports.js` and add your own `RESEND_API_KEY` secret. Then `npx wrangler deploy`. Invite links carry the relay origin, so people on your relay can still talk to people on others.

## CI
- `.github/workflows/ci.yml`: a secret scan (gitleaks; exceptions in `.gitleaks.toml`), unit tests, `node --check` on the app's JavaScript, the relay test and the two-browser test against `wrangler dev`, on every pull request and push.
- `.github/workflows/deploy.yml`: deploys the relay and web app on push to `main`.
- `.github/workflows/native.yml`: an unsigned Android build on pull requests that touch `native/` (iOS and Mac need macOS runners, so they build only on manual runs); run it by hand with "upload" ticked to sign and send builds to TestFlight and Google Play. Secrets: [docs/NATIVE.md](docs/NATIVE.md).

## Contributing
Issues and pull requests are welcome. Read [docs/SPEC.md](docs/SPEC.md) first: its rules (no logging in the relay, no `innerHTML`, no ids in URLs, nothing that protects a message behind Pro) are enforced by `test/static.test.mjs` and by review. Changes to the protocol or the crypto need a clear reason and tests.

## License
MIT, see [LICENSE](LICENSE). Vendored code keeps its own license: `public/vendor/` (noble: MIT; qrcode-generator: MIT; jsQR: Apache-2.0) and the fonts in `public/fonts/` (see `public/fonts/LICENSE.md`).
