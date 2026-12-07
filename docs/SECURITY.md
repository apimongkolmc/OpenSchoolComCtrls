# Security
- Transport: ephemeral X25519, HKDF-SHA256, AES-256-GCM with sequence-number nonces. The hub signs the handshake transcript with a long-term Ed25519 key; clients **pin its fingerprint** (obtained out-of-band at enrollment). This is a bespoke composition of standard primitives and **needs independent review** before production use.
- Passwords: scrypt. Device secrets: random 256-bit, stored hashed. Enrollment tokens: single-use, expiring, stored hashed.
- Authorization: deny-by-default RBAC; denials and login failures are audited; 5 failed logins drop the connection.
- Tutor web UI: loopback only, random per-run access token.
- Monitoring policy: no covert capture. Any future screen capture on Student must show a persistent on-screen indicator.
- Known gaps: no cross-connection lockout, no secret rotation/revocation UI, local HTTP UI is plain HTTP (loopback).
