import { arch, cpus, freemem, hostname, networkInterfaces, platform, release, totalmem, uptime } from 'node:os';

/** Real hardware/OS info collected locally. Student reports this to the hub at login. */
export function collectInventory() {
  const addrs = Object.values(networkInterfaces()).flat().filter((i) => i && !i.internal).map((i) => ({ address: i!.address, family: i!.family }));
  return {
    hostname: hostname(), platform: platform(), release: release(), arch: arch(),
    cpuModel: cpus()[0]?.model ?? 'unknown', cpuCores: cpus().length,
    memTotalMB: Math.round(totalmem() / 1048576), memFreeMB: Math.round(freemem() / 1048576),
    uptimeSec: Math.round(uptime()), addresses: addrs, collectedAt: new Date().toISOString(),
  };
}
