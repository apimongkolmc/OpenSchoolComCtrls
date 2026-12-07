/**
 * Student-side policy enforcement and system probes.
 * Application restriction: periodically lists processes and terminates blocked ones (user-level only).
 * Website restriction: NOT enforced at OS level yet; `isSiteBlocked` is provided for in-app/browser-extension use.
 */
import { execFile } from 'node:child_process';
import { cpus, freemem, loadavg, platform, totalmem } from 'node:os';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface Proc { pid: number; name: string }

export async function listProcesses(): Promise<Proc[]> {
  if (platform() === 'win32') {
    const { stdout } = await run('tasklist', ['/FO', 'CSV', '/NH']);
    return stdout.split(/\r?\n/).filter(Boolean).map((l) => { const c = l.split('","').map((x) => x.replace(/"/g, '')); return { name: c[0]!, pid: Number(c[1]) }; });
  }
  const { stdout } = await run('ps', ['-A', '-o', 'pid=,comm=']);
  return stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf(' '); return { pid: Number(l.slice(0, i)), name: l.slice(i + 1).trim() }; });
}

const norm = (n: string) => n.toLowerCase().replace(/\.exe$/, '');
export function matchBlocked(procs: Proc[], blocked: string[]): Proc[] {
  const set = new Set(blocked.map(norm));
  return procs.filter((p) => set.has(norm(p.name.split(/[\\/]/).pop()!)) && p.pid !== process.pid);
}

/** Kill blocked processes; returns names killed. `kill` is injectable for tests. */
export async function enforceAppPolicy(blocked: string[], deps = { list: listProcesses, kill: (pid: number) => process.kill(pid) }): Promise<string[]> {
  if (!blocked.length) return [];
  const hit = matchBlocked(await deps.list(), blocked);
  const killed: string[] = [];
  for (const p of hit) { try { deps.kill(p.pid); killed.push(p.name); } catch { /* not permitted / already gone */ } }
  return killed;
}

export function isSiteBlocked(url: string, blockedSites: string[]): boolean {
  let host: string;
  try { host = new URL(url.includes('://') ? url : `http://${url}`).hostname.toLowerCase(); } catch { return false; }
  return blockedSites.some((b) => host === b || host.endsWith(`.${b}`));
}

/** Live health metrics sent with heartbeats. */
export function collectMetrics() {
  return { load1: Number((loadavg()[0]! / Math.max(1, cpus().length)).toFixed(2)), memFreeMB: Math.round(freemem() / 1048576), memTotalMB: Math.round(totalmem() / 1048576) };
}

/** Installed software (best effort per platform). Returns [] if unavailable. */
export async function collectSoftware(): Promise<{ name: string; version?: string }[]> {
  try {
    if (platform() === 'linux') {
      const { stdout } = await run('dpkg-query', ['-W', '-f=${Package}\t${Version}\n'], { maxBuffer: 16e6 });
      return stdout.split('\n').filter(Boolean).map((l) => { const [name, version] = l.split('\t'); return { name: name!, version }; });
    }
    if (platform() === 'win32') {
      const { stdout } = await run('powershell', ['-NoProfile', '-Command', "Get-ItemProperty HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* | Where-Object DisplayName | ForEach-Object { $_.DisplayName + \"`t\" + $_.DisplayVersion }"], { maxBuffer: 16e6 });
      return stdout.split(/\r?\n/).filter(Boolean).map((l) => { const [name, version] = l.split('\t'); return { name: name!, version }; });
    }
    if (platform() === 'darwin') {
      const { stdout } = await run('ls', ['/Applications']);
      return stdout.split('\n').filter((n) => n.endsWith('.app')).map((n) => ({ name: n.slice(0, -4) }));
    }
  } catch { /* tool missing (e.g. rpm-based distro) */ }
  return [];
}
