# Abuse reports: what they prove, and how the operator acts on them

## The rule
**Report content is an unverified lead. It is never, by itself, grounds for closing a mailbox.**

`POST /relay/v1/report` takes a report from anyone. The reported person's name, identity key, mailbox id and the
messages in it are all typed by the reporter. Nothing shows that the reporter ever had a session with that person,
or that the messages were ever sent. In a system with no accounts a mailbox is a person's only address, so closing
one on fabricated evidence takes away someone's identity.

## Runbook (operator)
1. Read reports: `GET /relay/v1/reports`.
2. Treat each one as a lead. Look for evidence that does not come from the report's content: several independent
   reports about the same key over time (they can still come from one person with many identities, so this is
   weak on its own), a complaint through another channel (Apple, the support address, law enforcement), or
   material the reported person published themselves.
3. Only then close: `POST /relay/v1/reports/close` with `{"sid": "...", "corroboration": "..."}`. Without a
   non-empty `corroboration` (at most 2000 characters) the relay answers 400 and touches nothing.
4. The relay keeps each close (day, mailbox id, corroboration) for a year, apart from the reports:
   `GET /relay/v1/reports/closes`.
5. `DELETE /relay/v1/reports/<id>` once handled.

Flood limits: 10 reports a minute about one key and 10 a minute overall (per Cloudflare location), at most 25
stored reports about one key (more are answered 204 and dropped, so a flooder cannot tell what landed), and 10,000
stored in all (then 507). The per-key cap stops one person being buried in reports; it does not stop a flood that
makes up a new key for every report, which only the rate limits and the total cap slow down.

## Could a report carry proof? (design note, not implemented)
Two ideas were checked against the ratchet in `public/core/crypto.js`.

### 1. Franking-style proof: disclose the message key and the delivered ciphertext
Each message is `XChaCha20-Poly1305(msgKeys(mk), pad(plaintext), ad || header)`, where `mk` comes from an
HMAC-SHA-256 chain step and `ad` binds both identity keys. Handing over one `mk` is safe for the session: the chain
is one-way, so it gives away no other message key, and forward secrecy holds.

It proves nothing, though:
- `mk` is a symmetric key both sides hold. The reporter can pick any key and encrypt any text with the right `ad`
  (both identity keys are known to them). Nothing ties a key to the real chain except the reporter's own state.
- "Delivered to the reporter's mailbox" can't be shown: the relay deletes ciphertext once acknowledged and keeps
  no hashes of it. Keeping hashes would add per-message records to the messaging path, which the relay avoids.
- Even with such records, delivery shows nothing about the sender. A send token is issued by the mailbox owner,
  so the reporter holds the token they gave the reported person and can post with it themselves.
- XChaCha20-Poly1305 is not key-committing, so one ciphertext can be made to open under two keys to two texts.

Real message franking (as in Facebook Messenger) needs the server to see and tag a commitment from an
authenticated sender at send time. Here the relay does not know senders by design. The only sender authentication
a receiver could not forge is a signature by the sender's identity key on every message, which gives up
deniability, a deliberate property of this Signal-style design.

### 2. Reports signed with the reporter's identity key
This proves only that the reporter holds some identity key. Identities are free and unlimited (no accounts), so it
does not prove a session with the reported person, and one person can sign as many identities as they like. It
would also mean storing something about the reporter, which reports deliberately avoid. The small gain, counting
distinct reporters, is the same weak signal as counting reports.

### Recommendation
Accept the limitation and keep the operator friction (required corroboration, kept close record, per-key cap) as
the final state. Revisit only if the protocol ever adds sender-signed messages for another reason; that change
would cost deniability and belongs to a protocol version bump, not to the report path.
