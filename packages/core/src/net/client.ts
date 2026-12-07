/** Hub client with authentication, request/response correlation and automatic reconnection. */
import { EventEmitter } from 'node:events';
import { connect } from 'node:net';
import { SecureSocket } from './secure-channel.ts';

export type Credentials = { deviceId: string; secret: string } | { username: string; password: string };
export interface ClientConfig {
  host: string; port: number;
  /** Hub identity fingerprint (hex). Required unless `trustOnFirstUse` handles it. */
  fingerprint?: string;
  onUnknownServer?: (fp: string) => boolean;
  credentials?: Credentials;
  heartbeatMs?: number; reconnect?: boolean; maxBackoffMs?: number; requestTimeoutMs?: number;
}

/** Events: 'state'('connecting'|'online'|'offline'), 'message'(obj). */
export class HubClient extends EventEmitter {
  state: 'connecting' | 'online' | 'offline' = 'offline';
  #sock?: SecureSocket;
  #pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void; t: NodeJS.Timeout }>();
  #nextId = 1; #stopped = true; #attempt = 0; #hb?: NodeJS.Timeout; #retry?: NodeJS.Timeout;
  loginInfo?: any;
  private c: ClientConfig;
  constructor(c: ClientConfig) { super(); this.c = c; }

  #setState(s: HubClient['state']) { if (this.state !== s) { this.state = s; this.emit('state', s); } }

  async #open(): Promise<SecureSocket> {
    const raw = connect({ host: this.c.host, port: this.c.port });
    const sock = new SecureSocket(raw, 'client', { pinnedFingerprint: this.c.fingerprint, onUnknownServer: this.c.onUnknownServer });
    await sock.ready;
    return sock;
  }

  /** One-shot enrollment with a token; returns device credentials. */
  async enroll(token: string, name: string): Promise<{ deviceId: string; secret: string; fingerprint: string }> {
    const sock = await this.#open();
    try {
      const r: any = await this.#oneShot(sock, { t: 'enroll', token, name });
      if (r.t !== 'enrolled') throw new Error(`enrollment failed: ${r.error}`);
      return { deviceId: r.deviceId, secret: r.secret, fingerprint: sock.remoteFingerprint! };
    } finally { sock.close(); }
  }
  #oneShot(sock: SecureSocket, msg: object) {
    return new Promise((res, rej) => {
      sock.once('message', res); sock.once('close', () => rej(new Error('closed')));
      sock.send({ ...msg, id: 0 });
    });
  }

  /** Connect, authenticate, and (if configured) keep reconnecting with backoff. */
  async start(): Promise<void> {
    this.#stopped = false;
    await this.#connectOnce().catch((e) => { if (!this.c.reconnect) throw e; this.#scheduleRetry(); });
  }
  async #connectOnce() {
    this.#setState('connecting');
    try {
      const sock = await this.#open();
      this.#sock = sock;
      sock.on('error', () => {});
      sock.on('close', () => this.#onClose());
      sock.on('message', (m: any) => {
        const p = m.id ? this.#pending.get(m.id) : undefined;
        if (p) { clearTimeout(p.t); this.#pending.delete(m.id); p.res(m); } else this.emit('message', m);
      });
      if (this.c.credentials) {
        const r = await this.request({ t: 'login', ...this.c.credentials });
        if (r.t !== 'login.ok') { this.#stopped = true; sock.close(); throw new Error(`login failed: ${r.error}`); }
        this.loginInfo = r;
      }
      this.#attempt = 0;
      this.#setState('online');
      this.#hb = setInterval(() => { this.request({ t: 'hb' }).catch(() => sock.close()); }, this.c.heartbeatMs ?? 10000).unref();
    } catch (e) { this.#setState('offline'); throw e; }
  }
  #onClose() {
    clearInterval(this.#hb);
    for (const [, p] of this.#pending) { clearTimeout(p.t); p.rej(new Error('connection closed')); }
    this.#pending.clear();
    this.#setState('offline');
    if (!this.#stopped && this.c.reconnect) this.#scheduleRetry();
  }
  #scheduleRetry() {
    const delay = Math.min(this.c.maxBackoffMs ?? 30000, 250 * 2 ** this.#attempt++) * (0.75 + Math.random() * 0.5);
    this.#retry = setTimeout(() => { if (!this.#stopped) this.#connectOnce().catch(() => this.#scheduleRetry()); }, delay);
  }

  request(msg: Record<string, unknown>): Promise<any> {
    return new Promise((res, rej) => {
      if (!this.#sock?.open) return rej(new Error('not connected'));
      const id = this.#nextId++;
      const t = setTimeout(() => { this.#pending.delete(id); rej(new Error('request timeout')); }, this.c.requestTimeoutMs ?? 10000);
      this.#pending.set(id, { res, rej, t });
      this.#sock.send({ ...msg, id });
    });
  }
  send(msg: Record<string, unknown>) { this.#sock?.send(msg); }
  stop() { this.#stopped = true; clearTimeout(this.#retry); clearInterval(this.#hb); this.#sock?.close(); }
}
