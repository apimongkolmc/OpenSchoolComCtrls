# Status: Milestone 2

## Implemented and tested (`npm test`: 17 automated tests; UIs also exercised in headless Chrome against live processes)
**Foundation:** config, structured logging, SQLite + migrations, scrypt auth, RBAC, one-time enrollment tokens, audit log + retention, encrypted/pinned channel, hub (presence, heartbeats, throttling), auto-reconnect client, UDP discovery, manual host/hostname/IP connect, school-server mode (`tutor serve`), update check with hash-verified download.

**Tutor** (web dashboard, responsive, light/dark, shortcuts, context menu, touch long-press): classroom grid with live presence, announcements, direct messages, quizzes & polls with grading/tally, lessons, interactive whiteboard (teacher + optional student drawing), attendance, rewards, journal reading, file distribution, receiving student submissions, app restrictions.

**Student** (CLI + local web UI): enroll, auto-reconnect, announcements, lessons, quiz/poll answering, whiteboard participation, journal, rewards, help requests, file receive/submit (integrity-checked), blocked-app enforcement (closes the process and always notifies the student), metrics + hardware + software inventory reporting. UI shows a privacy line stating no screen capture is active.

**Technician** (CLI + local web UI): device list with hardware, software inventory, live load/memory, groups, audit log viewer, remote "close application" (student is notified; audited).

## NOT implemented (no mock stand-ins)
- Screen thumbnails, screen sharing, remote control/remote assistance (need per-OS capture/input APIs; must ship with mandatory visible indicator and consent flow)
- Website blocking at OS level (policy is delivered and `isSiteBlocked` exists; no proxy/hosts/extension enforcement yet)
- IPv6 discovery (sockets are IP-agnostic; broadcast discovery is IPv4), network administration tooling, administrative policy editor beyond classroom restrictions
- Native packaging (EXE/MSI/DMG/APP/AppImage/DEB/RPM), iOS/iPadOS/Android apps, automatic installation of updates
- Whiteboard state is in-memory; per-classroom isolation of whiteboard/lesson state is not done (single global state per hub)
- Software inventory: Linux (dpkg), Windows (registry), macOS (/Applications) only
