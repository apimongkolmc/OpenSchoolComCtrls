# Architecture
Monorepo, TypeScript run natively by Node 22 (type stripping; no build step, no runtime deps).
- `packages/core`: `config`, `logger`, `db`, `auth`, `inventory`, `net/{secure-channel,hub,client,discovery}`.
- `apps/*` depend only on `@oscc/core`, never on each other.
- Wire protocol: length-prefixed encrypted JSON `{t, id?, ...}`; requests correlated by `id`. New capabilities = new `t` types guarded by a `Permission` in `auth.ts`.
- The Hub is embedded in Tutor today; the same `Hub` can run as a central school server (planned) because Tutors, Technicians and Students are all authenticated clients.
- Sockets are IP-version agnostic; discovery is IPv4 broadcast only for now.
- Planned: Tauri (desktop) / Capacitor (mobile) shells around the web UI.
