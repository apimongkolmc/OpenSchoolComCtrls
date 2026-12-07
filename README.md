# OpenSchoolComCtrls

Open-source classroom management ecosystem (independent project; contains no proprietary code or assets).

| App | Purpose |
|---|---|
| **Tutor** (`apps/tutor`) | Teacher console: hosts the classroom hub, local web dashboard, enrollment, announcements |
| **Student** (`apps/student`) | Student client: enroll, connect (auto-reconnect), receive announcements, request help, report inventory |
| **Technician** (`apps/technician`) | IT admin: device list with hardware inventory and presence |
| **Core** (`packages/core`) | Shared: config, structured logging, SQLite DB + migrations, auth/RBAC, encrypted networking, discovery |

## Quick start (Node >= 22.18, zero npm dependencies)
```sh
npm test
npm run tutor -- create-user tech 'a-strong-password' technician
npm run tutor -- token "Room 1"      # one-time token + hub fingerprint
npm run tutor -- start               # prints dashboard URL (loopback, token-protected)
npm run student -- enroll --host <tutor-ip> --token <T> --fingerprint <FP>
npm run student -- run               # prints local student UI URL
OSCC_PASSWORD=... npm run technician -- ui --fingerprint <FP> --user tech   # or: devices | software | group | audit | close-app
```
Data lives in `~/.openschoolcomctrls` (override: `OSCC_DATA_DIR`). Config keys can be overridden with `OSCC_<KEY>` env vars.

See [docs/STATUS.md](docs/STATUS.md), [ARCHITECTURE](docs/ARCHITECTURE.md), [SECURITY](docs/SECURITY.md), [PLATFORMS](docs/PLATFORMS.md).
