# Shared notes in chats (1.4)

A note or list can belong to a chat (1:1 or group). Everyone in that chat can read and change it, end-to-end
encrypted like messages. Private notes (`Notes & lists`) are unchanged and never leave your devices.

## Rules
- N1. A shared note is a note record (`core/notes.js`) with `chat` (`{ c: <contact identity key> }` or
  `{ g: <group id> }`), `by` (who made it), `at` clocks (`t` title, `b` body, `o` item order, `x` timer), `at` on
  each item and reply, `by` on each reply, and `gone` (deleted item, reply and file ids, at most 400). Files: see N10.
- N2. Every change sends the whole note as `{ t: 'snote', n }` to the chat (group: `g` added, fanned out like
  messages, to every session of every member) and as `{ t: 'snote', chat, n }` to our other devices. It must fit
  one relay message: at most `SHARED_MAX` (56,000) bytes packed, or the change is refused with a message.
- N3. Merging (`mergeShared`): title, body, item order and timer, the later change wins. Items and replies are
  kept from both sides, the later change of each wins, a deletion wins over any change made before it. A reply
  keeps its author; only its author edits or deletes it. Merging the same copy twice changes nothing.
- N4. The chat a note belongs to is taken from where it arrived (the contact or group it came over), never from
  the note. An id already used by a private note or another chat's note is never overwritten.
- N5. Delete for everyone (`{ t: 'snote', del }`): only the note's creator (`by`), or the group's admin
  (Tony, 2026-12-07). Anyone can remove a note from their own devices: it stays hidden there
  (`kv/notes-hidden`), so later changes do not bring it back.
- N6. A timer on a shared note applies to everyone; each device deletes it on its own when it runs out.
- N7. Capability `sn: 1` travels in `hello` and `profile` (sent once to every contact, `settings.sn`) and in the
  link package. Notes go only to contacts with `sn: 1`. A 1:1 chat with an older app shows that they need to
  update; a group lists the members who do.
- N8. When the admin adds members to a group, their app sends them the group's shared notes.
- N9. Shared notes ride in backups and in the link package like private notes.
- N10. Files (Tony, 2026-12-08, 1.4.5): added with + or by pasting. The note carries each file's name, type,
  size and `ts` only (no key, no thumbnail). The device that adds it uploads one encrypted copy per device of each
  person in the chat with `sn: 1` (fresh key and blob id, into that device's mailbox) and sends that session
  `{ t: 'snfile', note, f, c: { id, key, n } }` (`g` in groups); our own devices get it as `nfile` (SYNC.md O7).
  The receiver fetches it, seals it again under its own key and clears the copy. A file only lands in a note of the
  chat it came over, and only if the note already names it. Merging keeps files from both sides; removing one
  adds its id to `gone` and removes it for everyone. A file someone does not have yet (joined later, copy past
  7 days) shows "Get it": `snfile-want` { note, f } goes to the chat and our devices, and whoever has it sends a
  copy to that person only. Apps before 1.4.5 drop the file list and keep working; files survive their edits
  because merging keeps both sides.

Tests: `test/shared-notes.test.mjs` (merge, permissions, hiding, size, timers) and `test/shared-notes.e2e.mjs`
(1:1 with a linked device, group with a member added later).
