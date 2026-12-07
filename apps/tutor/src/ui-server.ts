/** Tutor local web UI: built on the shared UI bridge plus tutor-specific routes (uploads, aliases) and hub presence events. */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileReceiver, sendFile, startUiBridge, type Hub, type HubClient } from '@oscc/core';

const UI_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'index.html');
const MAX_UPLOAD = 50 * 1024 * 1024;

export interface UiServer { token: string; port: number; close(): void }

export async function startUiServer(hub: Hub, client: HubClient, port: number, meta: { name: string; classroom: string }, submissionsDir?: string): Promise<UiServer> {
  const bridge = await startUiBridge({
    client, htmlFile: UI_FILE, port, meta: { ...meta, version: '0.1.0' },
    routes: async (url, req, res, { json, body }) => {
      if (url.pathname === '/api/students') { json(res, 200, (await client.request({ t: 'list' })).devices); return true; }
      if (url.pathname === '/api/announce' && req.method === 'POST') {
        const b = JSON.parse((await body()).toString() || '{}');
        if (typeof b.text !== 'string' || !b.text.trim()) { json(res, 400, { error: 'text required' }); return true; }
        const r = await client.request({ t: 'announce', text: b.text, classroom: b.classroom });
        json(res, r.t === 'ok' ? 200 : 403, r); return true;
      }
      if (url.pathname === '/api/upload' && req.method === 'POST') {
        const name = url.searchParams.get('name') ?? '';
        if (!name) { json(res, 400, { error: 'name required' }); return true; }
        const data = await body(MAX_UPLOAD);
        json(res, 200, await sendFile(client, data, { name, kind: 'send', classroom: url.searchParams.get('classroom') || undefined }));
        return true;
      }
      return false;
    },
  });
  hub.on('presence', (d) => bridge.push('presence', d));
  hub.on('inventory', (d) => bridge.push('presence', d));
  if (submissionsDir) {
    const rx = new FileReceiver(submissionsDir);
    client.on('message', (m) => rx.handle(m));
    rx.on('done', (d) => bridge.push('file', d));
    rx.on('failed', (f) => bridge.push('file-failed', f));
  }
  return { token: bridge.token, port: bridge.port, close: () => bridge.close() };
}
