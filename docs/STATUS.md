# Status: Milestone 1 (foundation)

## Implemented and tested (`npm test`, 9 tests; plus manual CLI end-to-end run on Linux)
- Config (JSON + env), structured JSON logging, SQLite persistence with versioned migrations
- Auth: scrypt passwords, RBAC (admin/tutor/technician/student), one-time expiring enrollment tokens, device credentials, audit log, configurable audit retention
- Encrypted/authenticated TCP channel (X25519 + pinned Ed25519 server identity + AES-256-GCM)
- Hub (presence, heartbeat timeout, announce, help requests, device list/inventory, permission checks, login throttling) and client (request/response, auto-reconnect with backoff)
- UDP LAN discovery; manual host/port connection
- Tutor: local dashboard (responsive, light/dark, keyboard shortcuts, context menu, touch long-press, live presence via SSE, announcements)
- Student CLI, Technician CLI (real inventory via `node:os`)
- Portable bundle script; CI on Linux/Windows/macOS

## NOT implemented yet (no mock stand-ins exist)
Screen sharing/thumbnails (tiles say "not yet implemented"), remote control, app/website restrictions, file transfer, quizzes/polls, whiteboard, lessons, attendance, rewards, journals, software inventory, policies, hostname/IPv6 discovery, central school server mode, auto-update, GUIs for Student/Technician, native installers, mobile apps.

## Next milestones
1. Secure file transfer + materials 2. Screen thumbnails/share with mandatory visible student indicator 3. Quizzes/polls/attendance 4. Student and Technician GUIs 5. Native shells (Tauri/Capacitor) per platform
