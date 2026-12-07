#!/usr/bin/env node
// Builds portable, source-based bundles: dist/<app>/ (requires Node >= 22.18 on the target).
// Native installers (MSI/DMG/AppImage/DEB/RPM/IPA/APK) are NOT produced yet: see docs/PLATFORMS.md.
import { cpSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const apps = process.argv.slice(2).length ? process.argv.slice(2) : ['tutor', 'student', 'technician'];
const noTests = (s) => !/[\\/]test([\\/]|$)/.test(s);
for (const app of apps) {
  const out = join(root, 'dist', app);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'apps', app), { recursive: true });
  cpSync(join(root, 'apps', app), join(out, 'apps', app), { recursive: true, filter: noTests });
  mkdirSync(join(out, 'node_modules/@oscc'), { recursive: true });
  cpSync(join(root, 'packages/core'), join(out, 'node_modules/@oscc/core'), { recursive: true, filter: noTests });
  writeFileSync(join(out, 'package.json'), JSON.stringify({ name: `oscc-${app}`, version: '0.1.0', type: 'module' }, null, 2));
  writeFileSync(join(out, 'run.sh'), `#!/bin/sh\nexec node --no-warnings "$(dirname "$0")/apps/${app}/src/main.ts" "$@"\n`);
  writeFileSync(join(out, 'run.cmd'), `@echo off\r\nnode --no-warnings "%~dp0apps\\${app}\\src\\main.ts" %*\r\n`);
  chmodSync(join(out, 'run.sh'), 0o755);
  console.log(`built dist/${app}`);
}
