# Deadrop build spec and contract

Rules every contributor (human or agent) follows, then one section per workstream. Read `../README.md` first for how the existing code is put together.

## 0. Ground rules

### Security invariants (never break these)
- S1. Plaintext, keys and names exist only on the device. Nothing readable is sent to, or stored on, the relay.
- S2. Use only the primitives already vendored in `public/vendor/noble.js` and WebCrypto. No new cryptographic constructions without writing them down here first; no new dependencies.
- S3. Never render untrusted text as HTML. Build DOM with `h()` from `ui/dom.js` (it uses `textContent`). No `innerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, inline event attributes or inline styles in markup.
- S4. The CSP in `public/_headers` stays as strict as it is. Only the integrator edits it.
- S5. Anything received from a peer or the relay is hostile input: validate type, length and format before use (see `#handle` in `core/messenger.js` for the pattern), and drop what fails.
- S6. Ratchet state is written to storage in the same transaction as the message it produced or consumed, before anything is sent or acknowledged. All ratchet access goes through the Messenger lock.
- S7. A message key is used once. Never re-import, copy or restore ratchet state in a way that could replay a chain.
- S8. Nothing sensitive in `localStorage`, URLs, logs, notifications or error messages.

### Code rules
- Plain ES modules, no build step, no framework. Match the existing style (2 spaces, single quotes, small functions, comments only where the reason is not obvious).
- Existing stored data and existing 1:1 sessions must keep working after an update. Add fields; do not rename or repurpose them. If a migration is unavoidable, write it and test it.
- User-facing text: short, plain sentences, sentence case, no jargon. Say what happened and what to do.
- Every interactive element has an accessible name, works with the keyboard, and is at least 44px tall on touch screens.
- UI must work at 360px wide and in every theme: use the CSS variables, never hard-coded colours. New CSS goes in a new file `public/ui/<workstream>.css` linked by the integrator (report it), not in `style.css`.

### Working rules for agents
- Work only inside your worktree, and only in the files your workstream owns (PLAN.md table). If you need a change elsewhere, do not make it: describe the exact change in your report.
- Run the app with `npx --yes wrangler@4 dev --port <your port> --ip 127.0.0.1` from the repository root. Ports: G 8801, P 8802, V 8803. Stop it when you finish.
- Browser tests use Playwright: `NODE_PATH=$(npm root -g) node test/<file> http://127.0.0.1:<port>`. Chromium is pre-installed; do not install Playwright. `test/e2e.test.mjs` is the pattern to copy.
- Commit your work on your worktree branch with a clear message. Do not push, open pull requests, or deploy.
- Do not bump `VERSION` or edit the `ASSETS` list in `sw.js` (P edits `sw.js` for push handlers only); list new files in your report.

### Hooks that already exist
- `ui/dom.js` exports `h, icon, iconBtn, toast, sheet, confirmDialog, passField, logo, displayName, avatar` and the time helpers.
- `Messenger.fromStore(store)` starts the engine from an unlocked `Store`.
- `M.store` is the unlocked `Store` (`get/put/del/entries/tx`; every value is encrypted). Feature state goes in the `kv` store under a key named after the feature.
- `M.relayRequest(obj, timeout)` sends an owner frame to our mailbox and resolves on `ok`.
- `app.js` already calls `pushUi.settingsSection(M)`, `vaultUi.settingsSection(M)`, `vaultUi.unlockExtras({ onUnlocked, onError })` and `vaultUi.setupExtras({ onRestored })`. Each returns an element or `null`.
- A contact with no `ratchet` (restored from a backup) cannot be sent to; `#send` throws a readable error.

---

## G. Groups

**Goal:** group chats of 2 to 16 people that feel like the 1:1 chat (text, threads, reactions, edit, delete, disappearing messages), with no server-side group state.

### G1. Model
- Pairwise fan-out: a group message is encrypted separately for each member over the existing 1:1 ratchet with that member. There is no group key. The relay cannot tell a group message from a 1:1 message.
- A group is `{ gid (16 random bytes, base64url), name, admin (identity key of the creator), members: [{ ik, name }], rev (integer), ttl }`, stored encrypted in the existing `kv` store under the key `group:<gid>` (do not add an object store; `core/store.js` belongs to workstream V).
- Only the admin changes membership or the name. Every change is a full snapshot with `rev` one higher; members ignore snapshots that are not from the admin's identity or whose `rev` is not higher than what they hold.
- Conversations get a single id space: a contact id for 1:1, `g_<gid>` for groups. Messages are stored under `<conversation id>:<message id>` exactly as today. In a group message record, `from` is `'me'` or the sender's identity key (base64url); reactions are keyed by `'me'` or identity key.

### G2. Wire payloads (inside the existing ratchet plaintext)
- Any existing payload (`msg`, `react`, `edit`, `del`, `ttl`) may carry `g: <gid>`. The receiver accepts it only if the sending contact's identity key is a current member of that group; otherwise it is dropped.
- `{ t: 'g-state', g, name, admin, members: [{ ik, name }], rev, ttl }` from the admin: create or update. Sent to every member, including newly added ones, and to removed members once (so their copy shows they were removed).
- `{ t: 'g-leave', g }` from a member to all members: that member is gone. If the admin leaves, the group becomes read-only for everyone (no admin transfer in this version).
- `{ t: 'g-intro-offer', g, to: <ik>, link }` member to admin, and `{ t: 'g-intro', g, from: <ik>, link }` admin to the other member: see G3.
- No receipts in groups in this version: a group message is `sent` once it has been handed to the relay for every reachable member.
- Edits and deletes are honoured only from the original sender's identity key.

### G3. Introductions (members who are not yet contacts)
Fan-out needs a 1:1 session between every pair of members. When a member receives a `g-state` naming someone whose identity key is not among their contacts:
1. Of the two strangers, the one with the lower identity key (byte order) creates a fresh single-use invite and sends it to the admin as `g-intro-offer`.
2. The admin, who has a session with both, forwards it as `g-intro`.
3. The other member accepts the invite. After the handshake each side checks that the peer's identity key is exactly the one named in the roster; if not, the new session is discarded and the user is warned.
4. The new contact is marked `via: <gid>` and `verified: false`. It is a normal contact afterwards.
Trust note for the UI and README: the admin relays the invite and could substitute their own, so introduced contacts stay "not verified" until safety numbers are compared.
Until a pair is connected, messages between them are not delivered; the group header shows "Connecting to N members". Do not queue per-member backlogs in this version.
`getInvite()` currently reuses one unused invite; introductions need an independent invite per stranger, so add a way to mint a dedicated one.

### G4. UI
- "New group" from the + button: name, pick members from contacts (at least 1, at most 15). Group rows in the chat list with a member count; group avatar distinct from a person's.
- In a group chat every incoming bubble shows the sender's name; threads, reactions, edit and delete work as in 1:1. Reactions show a count when several people used the same emoji.
- Group details sheet: members (with verified state), rename and add/remove members (admin only), disappearing timer (admin only), leave group, delete group locally.
- Contacts restored from a backup (no `ratchet`) show "Reconnect needed" in the chat header and list, with the composer disabled and a button that opens Add a contact.

### G5. Acceptance
- `test/groups.e2e.mjs` with three browsers A, B, C where A knows B and C but B and C are strangers: A creates a group; B and C become contacts through the introduction without any manual step; a message from each is seen by the other two with the right sender name; a thread reply, a reaction, an edit and a delete propagate; A removes C and C no longer receives new messages while B does; B leaves and A sees it.
- A payload with `g` from a non-member, a `g-state` from a non-admin, and a `g-state` with a stale `rev` are all ignored (unit or e2e test).
- The existing `test/e2e.test.mjs` passes (update its selectors if the UI moved, without weakening what it checks).

---

## P. Push while the app is closed

**Goal:** when a message arrives and the app is not open, the device shows "Deadrop: New message". Nothing else is revealed.

### P1. Design
- Standard Web Push with VAPID and **no payload** (so no payload encryption is needed and nothing about the message leaves the relay).
- The relay holds one VAPID P-256 key pair, generated on first use and kept in a new SQLite-backed Durable Object class `PushConfig` (migration tag `v2` in `wrangler.jsonc`). No secrets to configure.
- `GET /relay/v1/push/key` returns the public key (base64url, uncompressed point), CORS-enabled.
- New owner frames on the mailbox WebSocket: `{ t: 'push-set', rid, endpoint }` and `{ t: 'push-clear', rid }`. One subscription per mailbox. Only the endpoint is stored (no `p256dh`/`auth`: there is no payload).
- **Endpoint allow-list (SSRF guard):** `https:` only, and the host must be exactly or a subdomain of: `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `push.apple.com`, `notify.windows.com`. Anything else is refused with `err`.
- When a message is stored and no authenticated socket is connected, the relay sends one push: `POST endpoint` with `TTL: 86400`, `Urgency: high`, `Topic: deadrop` (so undelivered pings collapse into one) and a VAPID `Authorization` header (ES256 JWT: `aud` = endpoint origin, `exp` at most 12 hours ahead, `sub` = the relay's own origin URL). At most one push per mailbox per 30 seconds. A `404` or `410` response deletes the subscription. Push failures never fail message delivery.
- Service worker: on `push`, show a notification titled "Deadrop" with body "New message", tag `deadrop`, unless a window of the app is currently visible. On `notificationclick`, focus an existing window or open the app.
- Client (`core/push.js`, `ui/push.js`): a Settings section with one switch, "Notify me when Deadrop is closed". Turning it on asks for notification permission, subscribes with the relay's key, and sends `push-set`; turning it off unsubscribes and sends `push-clear`. Remember the state in `kv` under `push`. Re-send `push-set` on unlock if the browser's subscription endpoint changed. Where push is unavailable (for example iOS Safari when the app is not installed to the Home Screen), show the switch disabled with one sentence explaining what to do.
- Section text must say plainly what is revealed: the relay learns a push address for this browser, and the browser vendor's push service sees that something arrived and when, never who sent it or what it says.

### P2. Acceptance
- `test/relay.test.mjs` extended: key endpoint returns a valid 65-byte point; `push-set` refuses non-allow-listed and non-https endpoints; `push-set`/`push-clear` round-trip; existing assertions unchanged.
- A unit test of the VAPID JWT: it verifies against the published public key with WebCrypto and has the right `aud`, `exp` and `sub`.
- Push sending is isolated behind one function so it can be tested with a stubbed `fetch`: test that a stored message with no socket triggers exactly one request with the right headers, that a second within 30 seconds does not, and that `410` clears the subscription.
- Real delivery from a push service cannot be tested here; say so in the report.

---

## V. Vault: passkey unlock and encrypted backup

### V1. Passkey unlock
- Uses the WebAuthn PRF extension. A passkey is an additional way to unwrap the same master key; the passphrase always keeps working and is still required at setup.
- Enrol from Settings while unlocked: create a credential (`rp.id` = `location.hostname`, user verification required, a random user id, `extensions.prf`), obtain the PRF output for a random 32-byte salt (a follow-up `get()` is needed on authenticators that do not return it at creation), derive a wrapping key with HKDF-SHA-256 (info `deadrop/v1/passkey`), and store `{ id, salt, wrapped }` in a `passkeys` array on the existing clear-text `vault` record in the `meta` store. If PRF is not available, tell the person and store nothing.
- Unlock screen: when at least one passkey is enrolled and WebAuthn is available, `unlockExtras` shows "Unlock with passkey". It calls `navigator.credentials.get` with the enrolled ids and salts, unwraps the master key and calls `onUnlocked(store)`. Failure or cancel leaves the passphrase form usable and reports through `onError`.
- Settings lists enrolled passkeys (creation date, removable). Changing the passphrase keeps passkeys working. "Erase everything" already removes them with the database.
- `Store` gains the minimal static and instance methods needed; keep the master key private to `store.js`.

### V2. Encrypted backup export
- From Settings: "Export encrypted backup". The person chooses a backup passphrase (at least 12 characters, entered twice; it need not match the device passphrase). The file is `deadrop-backup-<date>.deadrop`: a small clear-text header `{ format: 'deadrop-backup', v: 1, kdf: { m, t, p }, salt }` followed by one XChaCha20-Poly1305 ciphertext under an Argon2id key (same or stronger parameters than the vault), with the header bound as associated data.
- Download with a Blob URL and an `a[download]` click; revoke the URL afterwards.

### V3. What a backup contains (this is a security rule, see S7)
- Included: identity key pair, profile, settings, every message, and for each contact `{ id, ik, name, alias, verified, ttl, createdAt, last }`.
- **Excluded: every ratchet state, send token, peer address, pending invite, the outbox, and the mailbox credentials.** Restoring old ratchet state would reuse message keys, which breaks confidentiality, and two devices sharing a mailbox would corrupt each other.
- Group records, if present under `kv` keys `group:*`, are included as they are (they hold no keys).

### V4. Restore
- Only into an empty device, from the first-run screen via `setupExtras`: pick the file, enter the backup passphrase and a new device passphrase (twice). Validate the header and every record shape before writing anything (S5); a wrong passphrase or damaged file writes nothing.
- Restore creates a new vault, a **new mailbox** (`{ relay: location.origin, sid: 16 random bytes, token: 32 random bytes }`), and the included records, then calls `onRestored(store)`.
- Restored contacts have no session. The app shows them as "Reconnect needed" (workstream G renders this); pairing again with the same person re-attaches the new session to the existing contact and history, which the engine already does by matching identity keys.
- The restore screen says this in one or two plain sentences before the person starts.

### V4a. Automatic backups (Deadrop Pro)
- Settings › Backup › "Set up automatic backups": a schedule (every day or every week), a backup passphrase (at least 12 characters, twice), then a folder. Pro only; without Pro the button opens the Pro dialog, and an existing setup shows as paused.
- The passphrase is not stored. Its Argon2id key, with the salt and KDF parameters it was made with, is kept as kv `autobackup` in the encrypted store (`core/autobackup.js`), so later backups need no passphrase. Every file is an ordinary V2 backup (the header carries that salt), built by the same allow-list (V3), and opens with "Restore a backup" and the passphrase.
- Where: in the iPhone, iPad and Mac app, a folder picked in Files (iCloud Drive or any other provider), kept as a bookmark by the app's `BackupFolder` plugin (`native/ios/App/App/BackupFolder.swift`). On the web, a folder through the File System Access API (Chromium browsers); its handle lives in a separate IndexedDB database `deadrop-backup-folder`, deleted with "Erase everything".
- When: only while Deadrop is open and unlocked: 20 s after unlocking, 5 s after the app comes back to the front, and every 30 min. A backup is made when the last one is older than the schedule; after a failure Deadrop waits 6 hours before trying again on its own. "Back up now" runs one at once.
- Files are named `deadrop-auto-YYYY-MM-DD-HHMM.deadrop`. After each write, all but the newest 5 files with that pattern are deleted; nothing else in the folder is touched.
- Turning off deletes the stored key and the folder reference; files already in the folder stay.
- Tests: `test/autobackup.test.mjs`, `test/autobackup.e2e.mjs`.

### V5. Acceptance
- `test/vault.e2e.mjs`: (a) with a Chromium virtual authenticator that supports PRF (CDP `WebAuthn.addVirtualAuthenticator` with `hasPrf: true`), enrol a passkey, reload, unlock with it, see existing chats; change the passphrase and unlock with the passkey again; remove the passkey and confirm the button is gone. (b) Two users chat; one exports; a fresh browser context restores: history and the contact are present, the contact is session-less, the exported file contains none of the test message text or names in clear, and a wrong backup passphrase restores nothing. (c) After restore, pairing again with the same contact reconnects and a new message goes through into the same chat.
- A unit test that the exported plaintext structure contains no `ratchet`, `myTok`, `peer`, `token` or invite fields.

---

## D. Duress PIN and decoy vault (1.6)

### D1. What it is for
- Someone makes the person unlock Deadrop (a border check, a partner, a mugger). The person types a 6 to 8 digit duress PIN (4 to 8 for PINs set before 1.6.2) where the passphrase goes, and Deadrop opens a decoy: a separate account with a few weeks of dull chats, one group and a few notes. The real chats stay locked.
- It does not help when Face ID, a passkey or "Stay unlocked" opens the real vault without the passphrase, and it does not hide the decoy from forensic analysis of the device's storage (a second database exists). The Settings copy says both plainly, and warns when Face ID or Stay unlocked is on.

### D2. Storage
- The decoy is its own IndexedDB database (`deadrop-d` or `deadrop-d2`, see below) with the same stores, encrypted under its own random master key. The real master key never wraps, or is wrapped by, anything in the decoy.
- The vault record gets `duress: { salt, wrapped }`: the decoy master key sealed (XChaCha20-Poly1305, AD `deadrop/v1/duress`) under Argon2id(PIN, salt) with the vault's KDF parameters. Every vault always has this slot. With no PIN set it holds a sealing of a random key under a random key, so the clear-text record does not say whether a PIN exists at rest. It does not survive an offline search: with a copy of the record, every PIN of a given length can be derived against the slot, and one that opens it proves a PIN was set and gives its value (about 10,000 Argon2id runs for 4 digits, a million for 6, a hundred million for 8). So a new PIN needs 6 to 8 digits, the copy recommends 8, and Settings asks anyone with a PIN from before 1.6.2 (`kv` `duress` has no `digits`) to choose a longer one. Vaults made before 1.6 get the dummy slot at their next unlock, by passphrase, passkey / Face ID or a trusted device.
- Setting or changing the PIN builds the new decoy in whichever of the two databases is not live, then one transaction writes the new slot and the real vault's `kv` `duress: { setAt, db }`, then the old decoy database is deleted. A failure before that transaction leaves the old PIN and decoy exactly as they were. A PIN unlock opens whichever decoy database the key decrypts (PINs set before this have `db` missing and live in `deadrop-d`).
- Turning the PIN off writes a dummy slot and removes `kv` `duress` in one transaction, then deletes both decoy databases.
- Every connection closes itself on `versionchange`, so another Deadrop tab never blocks a delete. If something still blocks one (an older version in another tab), the delete is reported, never treated as done: a blocked delete before a PIN change aborts it with nothing changed; after a turn-off the PIN is already off and Settings says the decoy is deleted once the other tab lets go; "Erase everything" says to close the other tabs. After every real unlock, a decoy database the vault no longer points at is deleted.
- The real vault keeps `kv` `duress: { setAt, db }` so its Settings can say "On". The decoy keeps its own copy only if someone "sets a PIN" from inside the decoy, which changes nothing outside the decoy.

### D3. Unlock
- An entry matching `^[0-9]{4,8}$` (`PIN_RE`, kept at 4 so older PINs still work; new PINs must match `NEW_PIN_RE`, 6 to 8) runs both Argon2id derivations (vault salt and duress salt) together, whichever matches, so the time does not say which opened. Other entries only try the passphrase.
- The passphrase opens the real vault as before. Changing the passphrase to a value the duress slot opens is refused ("Choose a passphrase that is not your duress PIN."), or the decoy could never be reached; the check runs against the slot whether or not a PIN is set, and a dummy slot never matches. Otherwise the duress slot is tried; if it opens, the decoy database opens and the Store is marked `decoy`. A decoy unlock does not renew trust or touch passkeys.
- In the decoy, Store methods that would change the real vault record (passkeys, trust, passphrase, duress) refuse or do nothing. "Erase everything" erases both databases, the same as on the real vault.

### D4. The decoy's contents (`core/decoy.js`)
- Generated on the device whenever the PIN is set, never shipped as a fixed set: a new identity and mailbox, the real profile name and settings (they must match), five people (Mom, a coworker, a friend, a sibling, a landlord), a "Fantasy league" group whose four other members are contacts "met in" it, and five notes (Groceries list pinned, Car, To do, Gift ideas, Books and shows). Names, which exchanges each chat gets, fill-in words, days and times are picked at random per device: about 150 messages over six weeks.
- The exchanges themselves are short everyday templates in this public file, so someone who has read the code could recognise them. The decoy is a working account: the person can open it with the PIN and add their own chats and notes, which makes it theirs.
- Each time the decoy opens, it adds the exchanges that would have happened since it was last opened (`topUpOps`, at most the last 60 days), so it never looks frozen on the day the PIN was set. A chat does not repeat an exchange until it has had all of them. Messages from others in the last few hours (`UNREAD_HOURS`) are unread, in the first decoy too (its records go through `restoreOps`, which marks everything read, so the decoy puts that state back). One chat, picked in proportion to how busy that kind of chat is, gets an exchange in the last day, both when the decoy is made and on a top-up after a day or more. A damaged decoy state skips the damaged chat and still moves its clock on. Deleted or left chats get nothing.
- Its made-up people have sessions of their own (a ratchet under random keys nobody holds, peer relay `https://decoy.invalid`), so their chats look connected rather than "Reconnect needed". In the decoy only, the outbox treats that address as delivered and sends nothing on the network.
- Nothing from the real vault other than the profile name and the two settings is copied. The "Unlock faster" card is marked as dealt with.

### D5. Acceptance
- `test/decoy.test.mjs`: the decoy ops pass the backup checks, hold no session fields, contain the expected people, group and notes, and keep every timestamp in the past.
- `test/duress.e2e.mjs`: set a PIN; the PIN cannot be the passphrase; lock; the PIN opens the decoy (decoy chats present, real chat and its text absent); the decoy's own Settings show the PIN as off; lock; the passphrase opens the real vault with its chat; turning the PIN off makes the PIN a wrong passphrase.

---

## A. Attachments and file transfer (built in v0.4)

### A1. Design
- The sender encrypts the file on the device with a fresh random 32-byte key: XChaCha20-Poly1305 over 1 MiB chunks, each with its own derived nonce and the blob id, chunk index and a last-chunk flag as associated data (so chunks cannot be reordered, dropped or truncated).
- Ciphertext chunks are uploaded to new relay routes under a random blob id, authorised by the recipient's send token so only someone who may message that mailbox may store data for it. The relay stores chunks in the recipient mailbox's Durable Object.
- The message that announces the file is an ordinary ratchet message carrying `{ blob id, key, size, chunk count, name, media type, optional thumbnail }`. In a group, the file is uploaded once per member mailbox.
- The receiver downloads on demand, verifies every chunk, and stores the file encrypted in IndexedDB. The relay deletes a blob when the receiver confirms, or after 7 days.

### A2. Limits
- 50 MB per file, 7 days on the relay, 200 MB of pending blobs per mailbox (lowered from the 500 MB first proposed, to bound storage cost); uploads beyond that are refused. These fit the current Durable Object storage with no new Cloudflare products. Larger files (up to the ~100 MB Workers upload cap) would move blob storage to R2, which the account owner must enable first.
- Total ciphertext size is padded to a bucket so the exact size is not visible.

### A3. Handling received files safely
- Nothing is opened automatically. Only PNG, JPEG, WebP and GIF are shown inline, via a `blob:` URL in an `<img>`. Every other type, including SVG and HTML, is only offered as a download with `application/octet-stream`.
- File names are shown as text and sanitised for download (no path separators or control characters, length capped).
- Outgoing photos are re-encoded through a canvas, which removes EXIF data such as location; the person can choose "send original" per file.
- Thumbnails are made on the sender's device, capped at 16 KiB, and treated as untrusted images by the receiver.

---

## Deviations accepted at integration (v0.3)
- G: a `ttl` payload with `g` is ignored; the group timer changes only through an admin `g-state`. The admin re-broadcasts the roster on `g-leave`. Group records carry local fields (`id`, `createdAt`, `unread`, `last`, `left`, `removed`, `closed`, `skip`). A group message is refused when no member is reachable. An introduction link is followed only if it points at our own relay or the admin's.
- P: the push ping is not awaited by the sender's request, and the last-push time is kept in memory only.
- V: restored outgoing messages still `queued` become `failed`, incoming ones are marked read, expired disappearing messages are dropped. Contact field `via` is not exported.
- Relay routes changed from `/relay/v1/mb/:sid/...` to `/relay/v1/{ws,send,bundle}` with ids in the body or subprotocol header.

## Open items carried to the next round
- Rotate the master key when a passkey is removed or the passphrase changes.
- The engine lock is held across network calls during pairing and introductions, so a slow relay stalls sending and receiving.
- Tell an old device when its identity has been restored elsewhere.
- Files are uploaded while the app is open and online; there is no queued or resumable upload, and a sender's upload that is never followed by its message sits on the relay until the 7-day sweep.
- In a group, a file is encrypted and uploaded once per member (so the relay cannot link the copies), which multiplies upload time by the group size.
- Files are not part of a backup.
