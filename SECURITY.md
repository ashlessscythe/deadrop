# Security

Deadrop has **not** had an independent security audit. Please read the "Known limits" and "What the operator holds" sections of the [README](README.md) before relying on it.

## Reporting a vulnerability

Please report security problems privately, not in a public issue:

- GitHub: the "Report a vulnerability" button on this repository's Security tab, or
- email deadrop@notice.tonysapps.info

Include what you found, how to reproduce it, and which version (web, iOS, Mac, Android) it affects. You will get a reply as soon as possible, and credit in the fix if you want it.

In scope: the protocol and crypto (`public/core/`), the relay (`src/`), the web app, and the native shells (`native/`). Out of scope: denial of service by volume, and reports that need a compromised device.

## What the relay sees
On the messaging path the relay never sees names, identity keys or plaintext: only ciphertext, mailbox ids and tokens (details in the README, "What the operator holds"). The abuse-report path is a named, opt-in exception: a person who reports a contact chooses to send that contact's name, identity key, mailbox address and, if they leave it on, the last 20 messages as text. Reports are stored for at most 90 days and are unverified (see [docs/REPORTS.md](docs/REPORTS.md)).
