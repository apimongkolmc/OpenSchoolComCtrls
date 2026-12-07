/**
 * Loopback web-UI bridge shared by Tutor, Student and Technician.
 * Serves one HTML page, a token-protected JSON RPC endpoint that forwards to the hub
 * (the hub enforces permissions, never the UI), and an SSE stream of hub pushes.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { HubClient } from './net/client.ts';

export interface BridgeOptions {
  client: HubClient;
  htmlFile: string;
  port: number;
  meta: Record<string, unknown>;
  /** Extra routes; return true if handled. */
  routes?: (url: URL, req: IncomingMessage, res: ServerResponse, ctx: { json: typeof json; body: (max?: number) => Promise<Buffer> }) => Promise<boolean> | boolean;
}
export interface Bridge { server: Server; token: string; port: number; push(event: string, data: unknown): void; close(): void }

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export async function startUiBridge(o: BridgeOptions): Promise<Bridge> {
  const token = randomBytes(16).toString('hex');
  const sse = new Set<ServerResponse>();
  const push = (event: string, data: unknown) => { for (const r of sse) r.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  o.client.on('message', (m) => push('hub', m));

  const authed = (req: IncomingMessage, url: URL) => {
    const given = Buffer.from(String(req.headers['x-oscc-token'] ?? url.searchParams.get('token') ?? ''));
    const want = Buffer.from(token);
    return given.length === want.length && timingSafeEqual(given, want);
  };
  const body = (req: IncomingMessage) => (max = 16384) => new Promise<Buffer>((res, rej) => {
    const chunks: Buffer[] = []; let n = 0;
    req.on('data', (c: Buffer) => { n += c.length; if (n > max) { rej(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => res(Buffer.concat(chunks))); req.on('error', rej);
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self' 'unsafe-inline'; img-src 'self' data:", 'cache-control': 'no-store', 'x-frame-options': 'DENY' });
        return res.end(readFileSync(o.htmlFile));
      }
      if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'not-found' });
      if (!authed(req, url)) return json(res, 401, { error: 'unauthorized' });
      if (url.pathname === '/api/info') return json(res, 200, { ...o.meta, state: o.client.state });
      if (url.pathname === '/api/rpc' && req.method === 'POST') {
        const m = JSON.parse((await body(req)()).toString() || '{}');
        if (typeof m.t !== 'string') return json(res, 400, { error: 'type required' });
        return json(res, 200, await o.client.request(m));
      }
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(': connected\n\n'); sse.add(res); req.on('close', () => sse.delete(res)); return;
      }
      if (o.routes && await o.routes(url, req, res, { json, body: body(req) })) return;
      return json(res, 404, { error: 'not-found' });
    } catch (e) { json(res, 500, { error: (e as Error).message }); }
  });
  await new Promise<void>((r, j) => { server.once('error', j); server.listen(o.port, '127.0.0.1', r); });
  return { server, token, port: (server.address() as any).port, push, close: () => { for (const r of sse) r.end(); server.close(); } };
}
