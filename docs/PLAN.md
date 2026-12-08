# Deadrop plan

Deadrop is a private messenger that runs as a PWA: no account, keys made on the device, pairing by QR code, chats stored only locally, a blind relay for delivery. This file says what is built, what is next and who builds it. The binding technical rules are in [SPEC.md](SPEC.md).

## Done (v0.4)
- File transfer (workstream A), the group join prompt, and backups that leave out disappearing messages.

## Done (v0.3)
- Groups, push while closed, passkey unlock, encrypted backup, the neon skin, swipe back, and the first "nothing to hand over" relay hardening (ids out of URLs, day-rounded times, no-logging build check).
- Accepted deviations from the spec are listed at the end of SPEC.md.

## Done earlier (v0.2.1)
- 1:1 chats: pairing by single-use QR/link, safety numbers, text, receipts, threads, reactions, edit, delete, disappearing messages, offline outbox.
- Hybrid X25519 + ML-KEM-768 handshake, Double Ratchet, encrypted local storage behind an Argon2id passphrase.
- Relay: one Durable Object per mailbox, per-contact send tokens.

## How v0.3 was built
| Workstream | What ships | Built by | Files it owns |
|---|---|---|---|
| Skin | One neon/cyberpunk visual language with 8 colour themes, digital rain, feature hooks in the UI | integrator | `style.css`, `ui/dom.js`, `ui/fx.js` |
| G: Groups | Group chats up to 16 people, with introductions between members who are not yet contacts | subagent (Fable) | `core/messenger.js`, `core/crypto.js`, `app.js`, new `ui/groups.js`, `test/groups.e2e.mjs` |
| P: Push | Content-free notifications while the app is closed | subagent (Sonnet) | `src/relay.js`, `wrangler.jsonc`, `sw.js`, `ui/push.js`, new `core/push.js`, `test/relay.test.mjs` |
| V: Vault | Passkey unlock; encrypted backup export and restore | subagent (Fable) | `core/store.js`, `ui/vault.js`, new `core/backup.js`, `test/vault.e2e.mjs` |

The three subagent workstreams run in parallel in separate git worktrees. Their file sets do not overlap, so their branches merge without conflicts. The integrator merges, updates the service-worker file list and version, runs every test suite, and deploys.

## Next round (v0.4)
| Workstream | What ships |
|---|---|
| H: Hardening | Nothing to hand over: mailbox ids and tokens moved out of request URLs, stored times rounded to the day, a build check that the relay contains no logging, a README list of exactly what the operator holds. Also relay rate limiting, a published build hash so people can check what they were served, a post-quantum ratchet, and an external review of the protocol. |

## Decisions already made
- Blind relay rather than pure peer-to-peer (messages must reach people who are offline).
- 1:1 first, then small groups by pairwise fan-out (no group key to rotate; removal is immediate).
- Push is opt-in and carries no content.
- A passphrase is always required; a passkey is an optional second way in.
- Backups never contain live session keys (see SPEC, V3).

## Definition of done for any workstream
1. Meets its section of SPEC.md, or lists every deviation in its report.
2. `node test/crypto.test.mjs`, `node test/relay.test.mjs` and `node test/e2e.test.mjs` still pass, plus the workstream's own new tests.
3. CI (`.github/workflows/ci.yml`) passes.
4. No file outside the workstream's ownership list is changed (new files in the repository are fine and must be reported).
5. A written report: what was built, what was tested and how, what was not tested, anything the integrator must wire up.
