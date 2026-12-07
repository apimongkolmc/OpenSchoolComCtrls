# Platforms
Support is claimed only after build and core-function tests.

| Platform | Status |
|---|---|
| Linux | Core and CLIs tested. Portable bundle only; AppImage/DEB/RPM not built |
| Windows | CI runs tests (unverified manually). No EXE/MSI yet |
| macOS | CI runs tests (unverified manually). No APP/DMG yet |
| iOS / iPadOS / Android | Not started. Node is unavailable there; plan: native/Capacitor client speaking the same wire protocol |

Limitations: `node:sqlite` is experimental in Node 22. UDP broadcast discovery is blocked on some networks (use manual host/port).
