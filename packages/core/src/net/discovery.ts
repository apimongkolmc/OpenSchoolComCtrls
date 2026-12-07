/** LAN discovery over UDP broadcast. Works fully offline. IPv4 now; IPv6 multicast to be added. */
import { createSocket } from 'node:dgram';

export const DISCOVERY_PORT = 47800;

export interface Announcement { app: 'oscc'; v: 1; name: string; classroom: string; port: number; fingerprint: string; role: 'hub' }

/** Responds to probes. Returns a stop function. */
export function startResponder(info: Omit<Announcement, 'app' | 'v' | 'role'>, port = DISCOVERY_PORT): Promise<{ stop(): void; port: number }> {
  const sock = createSocket({ type: 'udp4', reuseAddr: true });
  const reply: Announcement = { app: 'oscc', v: 1, role: 'hub', ...info };
  sock.on('message', (msg, rinfo) => {
    try { if (JSON.parse(msg.toString()).probe === 'oscc') sock.send(JSON.stringify(reply), rinfo.port, rinfo.address); } catch { /* ignore junk */ }
  });
  return new Promise((res, rej) => {
    sock.once('error', rej);
    sock.bind(port, () => res({ stop: () => sock.close(), port: (sock.address() as any).port }));
  });
}

export interface Found extends Announcement { address: string }

/** Broadcast a probe and collect responses for `timeoutMs`. */
export function discover(timeoutMs = 1500, port = DISCOVERY_PORT, target = '255.255.255.255'): Promise<Found[]> {
  const sock = createSocket({ type: 'udp4', reuseAddr: true });
  const found = new Map<string, Found>();
  sock.on('message', (msg, rinfo) => {
    try {
      const a = JSON.parse(msg.toString());
      if (a.app === 'oscc' && a.role === 'hub') found.set(`${rinfo.address}:${a.port}`, { ...a, address: rinfo.address });
    } catch { /* ignore */ }
  });
  return new Promise((res, rej) => {
    sock.once('error', rej);
    sock.bind(0, () => {
      sock.setBroadcast(true);
      sock.send(JSON.stringify({ probe: 'oscc' }), port, target);
      setTimeout(() => { sock.close(); res([...found.values()]); }, timeoutMs);
    });
  });
}
