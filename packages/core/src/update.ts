/** Update mechanism: checks a signed-by-transport (HTTPS) JSON manifest and verifies downloaded artifact hashes. It never installs silently. */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

export interface UpdateManifest { version: string; url: string; sha256: string; notes?: string }

export const compareVersions = (a: string, b: string) => {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return Math.sign(d); }
  return 0;
};

/** Returns the manifest if newer than `current`, else null. Rejects non-HTTPS manifests except loopback. */
export async function checkForUpdate(manifestUrl: string, current: string, fetchFn: typeof fetch = fetch): Promise<UpdateManifest | null> {
  const u = new URL(manifestUrl);
  if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') throw new Error('update manifest must use https');
  const res = await fetchFn(manifestUrl);
  if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
  const m = (await res.json()) as UpdateManifest;
  if (!m.version || !m.url || !/^[0-9a-f]{64}$/.test(m.sha256)) throw new Error('invalid manifest');
  return compareVersions(m.version, current) > 0 ? m : null;
}

/** Download the artifact to `dest`, verifying its SHA-256 before writing. */
export async function downloadUpdate(m: UpdateManifest, dest: string, fetchFn: typeof fetch = fetch) {
  const res = await fetchFn(m.url);
  if (!res.ok) throw new Error(`download HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (createHash('sha256').update(buf).digest('hex') !== m.sha256) throw new Error('update hash mismatch');
  writeFileSync(dest, buf);
}
