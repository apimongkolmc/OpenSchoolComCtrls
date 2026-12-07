import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Database } from './db.ts';

export type Role = 'admin' | 'tutor' | 'student' | 'technician';
export type Permission =
  | 'message.send' | 'students.view' | 'devices.view' | 'devices.manage' | 'enroll.create' | 'users.manage' | 'audit.view'
  | 'help.request' | 'quiz.manage' | 'quiz.answer' | 'reward.give' | 'reward.view' | 'journal.write' | 'journal.read.all'
  | 'lesson.manage' | 'file.send' | 'file.submit' | 'policy.manage' | 'attendance.view' | 'wb.manage' | 'wb.draw';

const TEACHER: Permission[] = ['message.send', 'students.view', 'enroll.create', 'quiz.manage', 'reward.give', 'reward.view', 'journal.read.all',
  'lesson.manage', 'file.send', 'policy.manage', 'attendance.view', 'wb.manage', 'wb.draw'];
/** Role-based permission matrix. Deny by default. */
export const PERMISSIONS: Record<Role, readonly Permission[]> = {
  admin: [...TEACHER, 'devices.view', 'devices.manage', 'users.manage', 'audit.view'],
  tutor: TEACHER,
  technician: ['devices.view', 'devices.manage', 'audit.view'],
  student: ['help.request', 'quiz.answer', 'reward.view', 'journal.write', 'file.submit', 'wb.draw'],
};
export const can = (role: Role, p: Permission) => PERMISSIONS[role].includes(p);

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(pw, salt, 32).toString('hex')}`;
}
export function verifyPassword(pw: string, stored: string): boolean {
  const [alg, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const a = scryptSync(pw, Buffer.from(salt, 'hex'), 32), b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface Principal { kind: 'user' | 'device'; id: string; name: string; role: Role; classroom?: string }

export class AuthService {
  readonly db: Database;
  constructor(db: Database) { this.db = db; }

  createUser(username: string, password: string, role: Role, displayName = username) {
    if (password.length < 8) throw new Error('Password must be at least 8 characters');
    this.db.run('INSERT INTO users (username, password_hash, role, display_name, created_at) VALUES (?,?,?,?,?)',
      username, hashPassword(password), role, displayName, new Date().toISOString());
    this.db.audit('system', 'user.create', { username, role });
  }

  authenticateUser(username: string, password: string): Principal | null {
    const u = this.db.get<any>('SELECT * FROM users WHERE username = ?', username);
    // Always run a hash comparison to limit user-enumeration timing.
    const ok = verifyPassword(password, u?.password_hash ?? 'scrypt$00$00');
    if (!u || !ok) { this.db.audit(username, 'login.fail', { kind: 'user' }); return null; }
    this.db.audit(username, 'login.ok', { kind: 'user' });
    return { kind: 'user', id: String(u.id), name: u.display_name, role: u.role };
  }

  ensureClassroom(name: string): number {
    this.db.run('INSERT OR IGNORE INTO classrooms (name, created_at) VALUES (?,?)', name, new Date().toISOString());
    return this.db.get<{ id: number }>('SELECT id FROM classrooms WHERE name = ?', name)!.id;
  }

  /** One-time enrollment token for a device. Returned in plaintext once; only its hash is stored. */
  createEnrollmentToken(role: Role, classroom?: string, ttlMinutes = 60): string {
    const token = randomBytes(18).toString('base64url');
    const cid = classroom ? this.ensureClassroom(classroom) : null;
    this.db.run('INSERT INTO enrollment_tokens (token_hash, role, classroom_id, expires_at) VALUES (?,?,?,?)',
      sha256(token), role, cid, new Date(Date.now() + ttlMinutes * 60e3).toISOString());
    this.db.audit('system', 'enroll.token.create', { role, classroom });
    return token;
  }

  /** Consume a token and register a device; returns credentials shown once. */
  enrollDevice(token: string, name: string): { deviceId: string; secret: string } | null {
    const row = this.db.get<any>('SELECT * FROM enrollment_tokens WHERE token_hash = ?', sha256(token));
    if (!row || row.used_at || row.expires_at < new Date().toISOString()) {
      this.db.audit(name, 'enroll.fail');
      return null;
    }
    const deviceId = randomBytes(8).toString('hex'), secret = randomBytes(32).toString('base64url');
    const now = new Date().toISOString();
    this.db.run('UPDATE enrollment_tokens SET used_at = ? WHERE token_hash = ?', now, row.token_hash);
    this.db.run('INSERT INTO devices (id, name, role, secret_hash, classroom_id, created_at) VALUES (?,?,?,?,?,?)',
      deviceId, name, row.role, sha256(secret), row.classroom_id, now);
    this.db.audit(deviceId, 'enroll.ok', { name, role: row.role });
    return { deviceId, secret };
  }

  authenticateDevice(deviceId: string, secret: string): Principal | null {
    const d = this.db.get<any>(
      `SELECT d.*, c.name AS classroom FROM devices d LEFT JOIN classrooms c ON c.id = d.classroom_id WHERE d.id = ?`, deviceId);
    const a = Buffer.from(sha256(secret)), b = Buffer.from(d?.secret_hash ?? '0'.repeat(64));
    if (!d || a.length !== b.length || !timingSafeEqual(a, b)) { this.db.audit(deviceId, 'login.fail', { kind: 'device' }); return null; }
    this.db.run('UPDATE devices SET last_seen = ? WHERE id = ?', new Date().toISOString(), deviceId);
    return { kind: 'device', id: d.id, name: d.name, role: d.role, classroom: d.classroom ?? undefined };
  }
}
