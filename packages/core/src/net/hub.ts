/** Classroom hub: authenticated session server used by Tutor (and optionally a central school server). */
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:net';
import { can, type AuthService, type Permission, type Principal } from '../auth.ts';
import type { Logger } from '../logger.ts';
import { SecureSocket, type Identity } from './secure-channel.ts';
import { currentLesson, handlers, policyFor, wb, type FeatureCtx } from './features.ts';

export interface DeviceInfo {
  id: string; name: string; role: string; classroom?: string; online: boolean; lastSeen?: string; inventory?: unknown;
}
interface Session { sock: SecureSocket; principal?: Principal; lastSeen: number; failures: number }

export interface HubOptions {
  auth: AuthService; identity: Identity; log: Logger;
  authTimeoutMs?: number; heartbeatTimeoutMs?: number;
}

/**
 * Events: 'presence'(DeviceInfo), 'help'(DeviceInfo), 'inventory'(DeviceInfo).
 * Wire protocol is JSON objects with `t` (type) and optional `id` (request correlation).
 */
export class Hub extends EventEmitter {
  #server: Server;
  #sessions = new Set<Session>();
  #sweeper?: NodeJS.Timeout;
  #closed = false;
  readonly metrics = new Map<string, unknown>();
  private o: HubOptions;
  constructor(o: HubOptions) {
    super();
    this.o = o;
    this.#server = createServer((s) => this.#accept(s));
  }

  listen(port: number, host = '0.0.0.0'): Promise<number> {
    return new Promise((res, rej) => {
      this.#server.once('error', rej);
      this.#server.listen(port, host, () => {
        const hb = this.o.heartbeatTimeoutMs ?? 30000;
        this.#sweeper = setInterval(() => this.#sweep(hb), Math.max(250, hb / 3)).unref();
        res((this.#server.address() as any).port);
      });
    });
  }
  close() {
    this.#closed = true;
    clearInterval(this.#sweeper);
    this.#server.close();
    for (const s of this.#sessions) s.sock.close();
  }

  #sweep(timeout: number) {
    const now = Date.now();
    for (const s of this.#sessions) if (now - s.lastSeen > timeout) { this.o.log.warn('session timed out', { id: s.principal?.id }); s.sock.close(); }
  }

  #accept(raw: import('node:net').Socket) {
    const sock = new SecureSocket(raw, 'server', { identity: this.o.identity });
    const s: Session = { sock, lastSeen: Date.now(), failures: 0 };
    this.#sessions.add(s);
    const authTimer = setTimeout(() => { if (!s.principal) sock.close(); }, this.o.authTimeoutMs ?? 10000).unref();
    sock.on('error', (e) => this.o.log.debug('socket error', { err: e.message }));
    sock.on('close', () => {
      clearTimeout(authTimer);
      this.#sessions.delete(s);
      if (!this.#closed && s.principal?.kind === 'device' && !this.#isOnline(s.principal.id)) this.emit('presence', this.#info(s.principal, false));
    });
    sock.on('message', (m) => {
      s.lastSeen = Date.now();
      try { this.#handle(s, m); }
      catch (e) { this.o.log.error('handler failure', { err: (e as Error).message }); this.#reply(s, m, { t: 'error', error: 'internal' }); }
    });
  }

  get #ctx(): FeatureCtx {
    return { db: this.o.auth.db, metrics: this.metrics, isOnline: (id) => this.#isOnline(id), broadcast: (f, m) => this.#broadcast(f, m),
      sendTo: (id, m) => this.#broadcast((q) => q.id === id, m) > 0 };
  }
  /** Attendance record + catch-up state for a student who just connected. */
  #studentJoined(s: Session, p: Principal) {
    const db = this.o.auth.db, now = new Date().toISOString(), date = now.slice(0, 10);
    db.run('INSERT INTO attendance (date, device_id, device_name, first_seen, last_seen) VALUES (?,?,?,?,?) ON CONFLICT(date, device_id) DO UPDATE SET last_seen = excluded.last_seen, device_name = excluded.device_name', date, p.id, p.name, now, now);
    s.sock.send({ t: 'policy', ...policyFor(db, p.classroom) });
    if (currentLesson) s.sock.send({ t: 'lesson', ...currentLesson });
    if (wb.open) s.sock.send({ t: 'wb.state', ...wb });
  }
  #reply(s: Session, req: any, body: object) { if (s.sock.open) s.sock.send({ ...body, ...(req?.id !== undefined ? { id: req.id } : {}) }); }
  #isOnline(id: string) { for (const s of this.#sessions) if (s.principal?.id === id && s.sock.open) return true; return false; }
  #info(p: Principal, online: boolean): DeviceInfo {
    const row = this.o.auth.db.get<any>('SELECT inventory, last_seen FROM devices WHERE id = ?', p.id);
    return { id: p.id, name: p.name, role: p.role, classroom: p.classroom, online, lastSeen: row?.last_seen, inventory: row?.inventory ? JSON.parse(row.inventory) : undefined };
  }
  #allow(s: Session, perm: Permission, req: any): boolean {
    if (s.principal && can(s.principal.role, perm)) return true;
    this.o.auth.db.audit(s.principal?.id ?? 'anon', 'permission.denied', { perm });
    this.#reply(s, req, { t: 'error', error: 'forbidden' });
    return false;
  }

  #handle(s: Session, m: any) {
    const { auth } = this.o;
    if (!s.principal) {
      if (m.t === 'enroll') {
        const r = typeof m.token === 'string' && typeof m.name === 'string' ? auth.enrollDevice(m.token, m.name.slice(0, 64)) : null;
        return this.#reply(s, m, r ? { t: 'enrolled', ...r } : { t: 'error', error: 'enroll-denied' });
      }
      if (m.t === 'login') {
        const p = typeof m.deviceId === 'string' ? auth.authenticateDevice(m.deviceId, String(m.secret))
          : typeof m.username === 'string' ? auth.authenticateUser(m.username, String(m.password)) : null;
        if (!p) {
          if (++s.failures >= 5) s.sock.close();
          return this.#reply(s, m, { t: 'error', error: 'login-denied' });
        }
        s.principal = p;
        this.#reply(s, m, { t: 'login.ok', userId: p.id, name: p.name, role: p.role, classroom: p.classroom });
        if (p.kind === 'device') {
          this.emit('presence', this.#info(p, true));
          if (p.role === 'student') this.#studentJoined(s, p);
        }
        return;
      }
      return this.#reply(s, m, { t: 'error', error: 'unauthenticated' });
    }
    const p = s.principal;
    switch (m.t) {
      case 'hb':
        if (p.kind === 'device' && m.metrics && typeof m.metrics === 'object') this.metrics.set(p.id, { ...m.metrics, ts: Date.now() });
        return this.#reply(s, m, { t: 'hb.ok' });
      case 'software':
        if (p.kind !== 'device') return;
        auth.db.run('UPDATE devices SET software = ? WHERE id = ?', JSON.stringify(Array.isArray(m.data) ? m.data.slice(0, 5000) : []).slice(0, 400000), p.id);
        return this.#reply(s, m, { t: 'ok' });
      case 'inventory':
        if (p.kind !== 'device') return;
        auth.db.run('UPDATE devices SET inventory = ? WHERE id = ?', JSON.stringify(m.data ?? {}).slice(0, 65536), p.id);
        this.emit('inventory', this.#info(p, true));
        return this.#reply(s, m, { t: 'ok' });
      case 'help':
        if (!this.#allow(s, 'help.request', m)) return;
        this.#broadcast((q) => can(q.role, 'students.view') && q.kind === 'user', { t: 'help', from: p.id, name: p.name, note: String(m.note ?? '').slice(0, 500) });
        this.emit('help', this.#info(p, true));
        return this.#reply(s, m, { t: 'ok' });
      case 'announce': {
        if (!this.#allow(s, 'message.send', m)) return;
        const text = String(m.text ?? '').slice(0, 2000);
        const n = this.#broadcast((q) => q.role === 'student' && (!m.classroom || q.classroom === m.classroom), { t: 'announce', from: p.name, text });
        auth.db.audit(p.id, 'announce', { classroom: m.classroom, recipients: n });
        return this.#reply(s, m, { t: 'ok', delivered: n });
      }
      case 'list': {
        const perm: Permission = m.scope === 'devices' ? 'devices.view' : 'students.view';
        if (!this.#allow(s, perm, m)) return;
        return this.#reply(s, m, { t: 'list.result', devices: this.listDevices(m.scope === 'devices' ? undefined : 'student') });
      }
      default: {
        const h = handlers[m.t];
        if (!h) return this.#reply(s, m, { t: 'error', error: 'unknown-type' });
        if (![h.perm].flat().some((q) => can(p.role, q)) && !this.#allow(s, [h.perm].flat()[0]!, m)) return;
        try { return h.run(this.#ctx, p, m, (b) => this.#reply(s, m, b)); }
        catch (e) { return this.#reply(s, m, { t: 'error', error: (e as Error).message }); }
      }
    }
  }

  #broadcast(filter: (p: Principal) => boolean, msg: object): number {
    let n = 0;
    for (const q of this.#sessions) if (q.principal && q.sock.open && filter(q.principal)) { q.sock.send(msg); n++; }
    return n;
  }

  /** All enrolled devices with live presence. */
  listDevices(role?: string): DeviceInfo[] {
    const rows = this.o.auth.db.all<any>(
      `SELECT d.id, d.name, d.role, d.inventory, d.last_seen, d.grp, c.name AS classroom FROM devices d
       LEFT JOIN classrooms c ON c.id = d.classroom_id ${role ? 'WHERE d.role = ?' : ''} ORDER BY d.name`, ...(role ? [role] : []));
    return rows.map((r) => ({ id: r.id, name: r.name, role: r.role, classroom: r.classroom ?? undefined, online: this.#isOnline(r.id), lastSeen: r.last_seen ?? undefined, inventory: r.inventory ? JSON.parse(r.inventory) : undefined, group: r.grp ?? undefined, metrics: this.metrics.get(r.id) }));
  }
}
