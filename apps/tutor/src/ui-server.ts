/** Local-only web UI for the Tutor. Bound to loopback and protected by a random access token. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hub, HubClient } from '@oscc/core';

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');

export interface UiServer { server: Server; token: string; port: number; close(): void }

export async function startUiServer(hub: Hub, client: HubClient, port: number, meta: { name: string; classroom: string }): Promise<UiServer> {
  const token = randomBytes(16).toString('hex');
  const sse = new Set<ServerResponse>();
  const push = (event: string, data: unknown) => { for (const r of sse) r.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  hub.on('presence', (d) => push('presence', d));
  hub.on('inventory', (d) => push('presence', d));
  hub.on('help', (d) => push('help', d));
  client.on('message', (m) => { if (m.t === 'help') push('help', m); });

  const authed = (req: IncomingMessage, url: URL) => {
    const given = Buffer.from(String(req.headers['x-oscc-token'] ?? url.searchParams.get('token') ?? ''));
    const want = Buffer.from(token);
    return given.length === want.length && timingSafeEqual(given, want);
  };
  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body));
  };
  const readBody = (req: IncomingMessage) => new Promise<any>((res, rej) => {
    let b = ''; req.on('data', (c) => { b += c; if (b.length > 16384) req.destroy(); });
    req.on('end', () => { try { res(JSON.parse(b || '{}')); } catch (e) { rej(e); } });
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self' 'unsafe-inline'", 'cache-control': 'no-store' });
        return res.end(readFileSync(join(UI_DIR, 'index.html')));
      }
      if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'not-found' });
      if (!authed(req, url)) return json(res, 401, { error: 'unauthorized' });
      if (url.pathname === '/api/info') return json(res, 200, { ...meta, version: '0.1.0' });
      if (url.pathname === '/api/students') return json(res, 200, (await client.request({ t: 'list' })).devices);
      if (url.pathname === '/api/announce' && req.method === 'POST') {
        const b = await readBody(req);
        if (typeof b.text !== 'string' || !b.text.trim()) return json(res, 400, { error: 'text required' });
        const r = await client.request({ t: 'announce', text: b.text, classroom: b.classroom });
        return json(res, r.t === 'ok' ? 200 : 403, r);
      }
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(': connected\n\n'); sse.add(res); req.on('close', () => sse.delete(res)); return;
      }
      return json(res, 404, { error: 'not-found' });
    } catch (e) { json(res, 500, { error: (e as Error).message }); }
  });
  await new Promise<void>((r, j) => { server.once('error', j); server.listen(port, '127.0.0.1', r); });
  return { server, token, port: (server.address() as any).port, close: () => { for (const r of sse) r.end(); server.close(); } };
}
