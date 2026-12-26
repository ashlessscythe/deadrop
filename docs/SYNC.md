# Linked devices (planned for 1.4)

This file is the binding design for multi-device sync.

One person is one identity key. Each device has its own mailbox and its own Double Ratchet session with each
device of each contact. Senders seal a message once per recipient device and once per extra own device.

## Rules
- D1. **Never introduce another device to a contact whose app has not said `md: 1`.** Apps up to 1.3 look a
  contact up by identity key when a session starts (`#accept`, `#handshake`) and treat a second session from
  the same key as a replacement. Chats with those contacts stay on the device they paired with until they
  update (Tony's choice, 2026-12-07); the other devices show that chat with a note.
- D2. `md: 1` travels in the `hello` of a new pairing and in every `profile` message. Each vault sends one
  `profile` to every contact once (`settings.md`), so contacts learn it without waiting for a name change.
  `contact.md` always follows the latest `profile`, since an app can go back to an older version.
- D3. Each device has a random 16-byte id, `mailbox.did`, made at setup or on first unlock after updating.
- D4. Device lists, device ids and anything holding a session (`devices`, `did`) never go into a backup
  (`SESSION_FIELDS` in `core/backup.js`).
- D5. At most 5 devices per person (2 without Pro), checked on the device that links. Every app accepts at most
  5 devices for any one contact. Removing a device is always allowed, and Pro ending never removes one.
- D6. The relay is not told which mailboxes belong together. Its only change is `MAX_TOKENS` 5000 (one send
  token per contact device).

## Linking (`core/link.js`, `ui/devices.js`)
- L1. The new device shows the link code (`<relay>/#l=` + version 1, mailbox id, token, bundle key: the invite
  format under another fragment, so older apps never mistake it for a contact). It answers with a throwaway
  identity and expires after 15 minutes.
- L2. The existing device scans it and runs the ordinary handshake. Both show `linkCode()`: 6 digits from
  SHA-256 over both keys and the handshake prefix. Nothing secret is sent until the person taps "They match".
- L3. The link package is `backupContents()` of the existing vault (so the backup allow-list applies and no
  session state can leave), optionally without messages, sealed as file chunks in the new device's mailbox
  under a one-off key that travels in a ratchet message. At most `MAX_FILE`.
- L4. The new device accepts the package only if its identity key is the one that answered the handshake, then
  writes its vault in one transaction under its own passphrase and sends `link-done` with its id and name.
- L5. Each device keeps the others in `kv/devices` (`{ did, name, peer, myTok, ratchet, linkedAt }`). The device
  limit is checked before scanning and before confirming.

## Sessions with each device (`core/messenger.js`)
- S1. A contact's first session stays in `contact.{peer, myTok, ratchet}`; sessions with their other devices are
  `contact.devs` (`{ did?, peer, myTok, ratchet }`, at most `MAX_DEVICES - 1`). `#sealOps` seals every payload
  once per session; files get one copy per session, each in that device's mailbox. Group copies are counted per
  session (`msg.pending`).
- S2. Introducing a new device: when device A gets `link-done` from new device B, A sends `{ t: 'dev-req', did }`
  over every session with every `md: 1` contact. Each of their devices mints a device invite (`inv.dev =
  { ik, did, via }`, never shown as a code) and answers `{ t: 'dev-inv', did, link }`. A passes the link to B
  over their own link; B accepts it (its first session with that contact, or another in `devs`). The answer
  must come from that contact's identity key, or the invite is dropped. The same steps run in reverse when a
  contact links a device.
- S3. Only the device holding a session with a contact passes a `dev-req`; a contact's app answers at most
  `MAX_INTROS` waiting device invites and refuses past `MAX_DEVICES` sessions.
- S4. The link package carries which contacts sent `md: 1` beside the backup contents, so the new device knows.

## Own-device sync
- O1. Our devices talk over the sessions made at linking (`kv/devices`), queued in the outbox like any message.
- O2. `sent` carries what we did in a chat (`msg`, `edit`, `del`, `react`, `ttl`) with the contact's identity
  key (`c`) or group id (`g`), and shows on the other device as ours. Files arrive as names only ("Not on this
  device"), like a backup.
- O3. `seen` clears unread on the other devices without sending receipts again. `contact` tells them about a
  contact paired here; the pairing device and any later `md: 1` profile then send `dev-req` for each of our
  devices, and a contact refuses a device id it already has a session with (profiles and hellos carry `did`).
- O4. `note` carries a whole note or list (`backupNote`, files as names) or a deletion; the later `updatedAt` wins.
- O5. `group` carries a group as this device holds it (not its unread count or preview), after anything we do or
  receive that changes it; the other device keeps it if its `rev` is not older and the admin matches. Deleting a
  group deletes it on our other devices too.
- O6. `prefs` carries Send read receipts and the theme (a Pro theme only applies where Pro is on).
- O7. Files kept with private notes: when one is added, the device uploads one encrypted copy (fresh key and blob
  id) into each of our other devices' mailboxes, then sends that device `nfile` { note, f (name, type, size,
  thumb), c (blob id, key, chunk count) }. The device fetches it, seals it again under its own key, keeps it with
  the note (not an edit: `updatedAt` stays) and clears the copy with `blob-del`. A file that is still missing
  (older files, a new device, a copy past 7 days) shows "Get it": `nfile-want` { note, f } goes to our devices
  and any that holds the file sends it the same way. Removing a file on one device removes its chunks on the others.
- O8. Folders for private notes (1.5): `nfolders` carries the whole folders record { list: [{ id, name,
  createdAt, at }], gone: [{ id, at }] } after any change. The other device merges it folder by folder: the later
  `at` wins and a deletion beats any change made before it. Which folder a note is in travels on the note itself
  (`folder`, O4); moving a note does not change its `updatedAt`. A note whose folder is missing shows at the top
  level. Older apps ignore `nfolders` and drop `folder`.

- O9. Pinned chats: `pin` carries { c: their identity key | g: group id, pin: when it was pinned, or 0 to unpin }.
  Pins live on the contact or group record (`pin`), go in backups and the link package, and never leave our own
  devices; the relay and contacts never see them. Older apps ignore `pin`. A duress unlock opens the decoy, which
  has its own records, so real pins never show there.
- O10. Pinned messages: `mpin` carries { c | g, id: the message, pin: when it was pinned, or 0 to unpin }. The pin
  lives on our record of the message (`pin`), goes in backups, and never leaves our own devices; the other person,
  the group and the relay never see it. Older apps ignore `mpin`. The decoy vault has its own messages.
- O11. Muted chats: `mute` carries { c | g, until: when the mute ends (8640000000000000 for always), or 0 to
  unmute }. It lives on the contact or group record (`mute`), goes in backups, and the contact or group is never
  told. Older apps ignore `mute`. A mute that has run out stops counting on its own.
  While closed-app alerts are on, each device also sends its own mailbox `{ t: 'mute', tok, until }` for every
  send token it gave a muted contact, and the relay skips the push for messages on them. So the relay learns that
  an unnamed sender is muted and until when (a whole minute), and nothing else. Muted groups are not sent: muting
  their members' tokens together would show the relay who is in the group (SPEC, G1). They are only silent while
  Deadrop is open in the background, so the apps, which rely on the relay's alerts, do not offer muting a group.

## Files (F)
- F1. A file goes to each person once, into the mailbox of the session we paired with. When they have more than
  one device, every copy of the message names that mailbox in `file.at`; their other devices fetch from it (the
  blob id is the only capability `blob/get` needs). Older apps ignore `at` and only ever have the one session.
- F2. The device holding the copy clears it from the relay (`blob-del`) once it and each of its linked devices
  have it: the others report `blob-got` over their own link. Otherwise the relay drops it after 7 days.

## Removing a device
- R1. Settings, Linked devices, Remove, from any of our devices. The removed device gets `dev-removed` and erases
  itself (vault and mailbox) when it next comes online. Our other devices get `devices-gone` and forget it.
- R2. Every `md: 1` contact gets `{ t: 'dev-gone', did }` on all sessions and drops its sessions with that device;
  if it was the session the chat ran on, their next session with us takes its place.
- R3. A removed device that never comes online keeps its copy of the identity key (the shared-key trade-off in
  the design doc). Its mailbox is erased by the relay after 180 days untouched. Reset my safety number (a new
  identity, contacts re-verify) is not built yet.

## Reset my safety number (K)
- K1. Settings, Linked devices, Reset my safety number: a new identity key on this device. Every other linked
  device is removed first (it may be the lost one). Our own roster entries in groups move to the new key.
- K2. Each `md: 1` contact gets `{ t: 'rekey', link }` over each session, with an invite made with the new key
  and reserved for that contact and that session (`inv.rekey = { ik, via }`). Their app answers it inline (so a
  closed app gets it again), replaces that session and our key, clears "verified", notes that the safety
  number changed, and moves our key in its group rosters.
- K3. Contacts on older apps keep the old key and the old session until we scan a new code with them; the reset
  says how many.

## Built so far
- `did`, the `md: 1` flag (hello, profile, one-time announcement), `MAX_TOKENS` 5000.
- Linking with the 6-digit code, transfer of keys, contacts, groups, notes, settings and optional history, the
  Linked devices section in Settings, 2 free / 5 with Pro. Tests: `test/link.test.mjs`, `test/link.e2e.mjs`.
- Sessions with every device of a contact, introductions for new devices (S1-S4). `test/link.e2e.mjs` covers a
  contact (Carol) reaching both of Alice's devices, and the new device writing to her.
- Own-device sync (O1-O4); `test/link.e2e.mjs` covers sent messages both ways, a new list, and a contact paired on
  the new device reaching the first one.
- Removing a device (R1-R3), tested with a contact who paired on the removed device.
- Groups and settings sync (O5, O6), files once per person (F1, F2), Reset my safety number (K1-K3):
  `test/sync.e2e.mjs`.
