/** Secure file transfer on top of the hub protocol (encrypted by the channel, integrity-checked with SHA-256). */
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { HubClient } from './net/client.ts';

const CHUNK = 256 * 1024;

/** Send a file (path or Buffer). `kind`: 'send' (tutor -> students) or 'submit' (student -> tutors). */
export async function sendFile(client: HubClient, src: string | Buffer, opts: { name?: string; kind: 'send' | 'submit'; classroom?: string }) {
  const data = typeof src === 'string' ? readFileSync(src) : src;
  const name = opts.name ?? (typeof src === 'string' ? basename(src) : 'file');
  const transferId = randomBytes(8).toString('hex');
  const sha256 = createHash('sha256').update(data).digest('hex');
  const r = await client.request({ t: opts.kind === 'send' ? 'file.offer' : 'file.submit', transferId, name, size: data.length, sha256, classroom: opts.classroom });
  if (r.t !== 'ok') throw new Error(`offer rejected: ${r.error}`);
  for (let off = 0, seq = 0; off < data.length; off += CHUNK, seq++) {
    const c = await client.request({ t: 'file.chunk', transferId, seq, data: data.subarray(off, off + CHUNK).toString('base64') });
    if (c.t !== 'ok') throw new Error(`chunk rejected: ${c.error}`);
  }
  await client.request({ t: 'file.end', transferId });
  return { transferId, sha256, delivered: r.delivered as number };
}

/** Remove path components and unsafe characters from a remote-supplied file name. */
export function sanitizeFileName(n: string): string {
  const base = basename(n.replace(/\\/g, '/')).replace(/[\x00-\x1f<>:"|?*]/g, '_').replace(/^\.+/, '_').slice(0, 200);
  return base || 'file';
}

/** Assembles incoming file.* messages into `dir`. Emits 'done'({path,name,from}) and 'failed'({name,reason}). */
export class FileReceiver extends EventEmitter {
  #dir: string;
  #active = new Map<string, { fd: number; tmp: string; name: string; size: number; got: number; hash: ReturnType<typeof createHash>; sha256: string; from: string; sub: string }>();
  /** `subdirBy` maps sender id/name to a sub-folder (e.g. per student) so submissions don't collide. */
  constructor(dir: string) { super(); this.#dir = dir; mkdirSync(dir, { recursive: true }); }

  handle(m: any): boolean {
    if (m.t !== 'file.offer' && m.t !== 'file.chunk' && m.t !== 'file.end') return false;
    const key = `${m.from}:${m.transferId}`;
    try {
      if (m.t === 'file.offer') {
        const sub = sanitizeFileName(String(m.fromName ?? m.from ?? 'incoming'));
        const dir = join(this.#dir, sub); mkdirSync(dir, { recursive: true });
        const tmp = join(dir, `.part-${randomBytes(4).toString('hex')}`);
        this.#active.set(key, { fd: openSync(tmp, 'w', 0o600), tmp, name: sanitizeFileName(String(m.name)), size: Number(m.size), got: 0, hash: createHash('sha256'), sha256: String(m.sha256), from: String(m.from), sub: dir });
      } else {
        const a = this.#active.get(key);
        if (!a) return true;
        if (m.t === 'file.chunk') {
          const b = Buffer.from(String(m.data), 'base64');
          a.got += b.length;
          if (a.got > a.size) throw new Error('size exceeded');
          a.hash.update(b); writeSync(a.fd, b);
        } else {
          closeSync(a.fd); this.#active.delete(key);
          if (a.got !== a.size || a.hash.digest('hex') !== a.sha256) { unlinkSync(a.tmp); this.emit('failed', { name: a.name, reason: 'integrity check failed' }); return true; }
          let dest = join(a.sub, a.name), i = 1;
          while (existsSync(dest)) dest = join(a.sub, `${i++}-${a.name}`);
          renameSync(a.tmp, dest);
          this.emit('done', { path: dest, name: a.name, from: a.from, size: a.size });
        }
      }
    } catch (e) {
      const a = this.#active.get(key);
      if (a) { try { closeSync(a.fd); unlinkSync(a.tmp); } catch { /* best effort */ } this.#active.delete(key); }
      this.emit('failed', { name: String(m.name ?? ''), reason: (e as Error).message });
    }
    return true;
  }
}
