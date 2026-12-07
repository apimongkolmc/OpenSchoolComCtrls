/** Classroom feature handlers (quizzes, attendance, rewards, journals, lessons, whiteboard, policy, files, technician ops). */
import { randomBytes } from 'node:crypto';
import { can, type Permission, type Principal } from '../auth.ts';
import type { Database } from '../db.ts';

export interface FeatureCtx {
  db: Database;
  /** Send to every open session whose principal matches. Returns count. */
  broadcast(filter: (p: Principal) => boolean, msg: object): number;
  sendTo(id: string, msg: object): boolean;
  isOnline(id: string): boolean;
  metrics: Map<string, unknown>;
}
type Reply = (body: object) => void;
type Handler = { perm: Permission | Permission[]; run(ctx: FeatureCtx, p: Principal, m: any, reply: Reply): void };

const MAX_FILE = 100 * 1024 * 1024;
const today = () => new Date().toISOString().slice(0, 10);
const isStudent = (p: Principal) => p.role === 'student';
const isTeacher = (p: Principal) => p.kind === 'user' && can(p.role, 'students.view');
const inRoom = (m: any) => (p: Principal) => isStudent(p) && (!m.classroom || p.classroom === m.classroom);
const str = (v: unknown, max: number) => String(v ?? '').slice(0, max);
const int = (v: unknown, lo: number, hi: number) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw new Error('bad number'); return n; };

/** Whiteboard state is intentionally in-memory (ephemeral per session). */
export const wb = { open: false, studentsCanDraw: false, strokes: [] as unknown[] };
const transfers = new Map<string, { to: 'students' | 'tutors'; classroom?: string; from: string; size: number; got: number }>();

function quizPublic(q: any) {
  return { id: q.id, title: q.title, kind: q.kind, questions: JSON.parse(q.questions).map((x: any) => ({ text: x.text, options: x.options })) };
}

export const handlers: Record<string, Handler> = {
  // ---- quizzes & polls ----
  'quiz.start': { perm: 'quiz.manage', run(c, p, m, reply) {
    const qz = m.quiz;
    if (!qz || !Array.isArray(qz.questions) || !qz.questions.length || qz.questions.length > 100) return reply({ t: 'error', error: 'bad-quiz' });
    const questions = qz.questions.map((x: any) => {
      if (!Array.isArray(x.options) || x.options.length < 2 || x.options.length > 10) throw new Error('bad options');
      const correct = x.correct === undefined ? undefined : int(x.correct, 0, x.options.length - 1);
      return { text: str(x.text, 500), options: x.options.map((o: unknown) => str(o, 200)), correct };
    });
    const row = { id: randomBytes(6).toString('hex'), title: str(qz.title, 200), kind: qz.kind === 'poll' ? 'poll' : 'quiz', questions: JSON.stringify(questions) };
    c.db.run('INSERT INTO quizzes (id, title, kind, questions, created_at) VALUES (?,?,?,?,?)', row.id, row.title, row.kind, row.questions, new Date().toISOString());
    const n = c.broadcast(inRoom(m), { t: 'quiz', ...quizPublic(row) });
    c.db.audit(p.id, 'quiz.start', { id: row.id, kind: row.kind, recipients: n });
    reply({ t: 'ok', quizId: row.id, delivered: n });
  } },
  'quiz.answer': { perm: 'quiz.answer', run(c, p, m, reply) {
    const q = c.db.get<any>('SELECT * FROM quizzes WHERE id = ?', str(m.quizId, 32));
    if (!q) return reply({ t: 'error', error: 'no-such-quiz' });
    if (q.closed) return reply({ t: 'error', error: 'quiz-closed' });
    const qs = JSON.parse(q.questions);
    if (!Array.isArray(m.answers) || m.answers.length !== qs.length) return reply({ t: 'error', error: 'bad-answers' });
    const answers = m.answers.map((a: unknown, i: number) => int(a, 0, qs[i].options.length - 1));
    try {
      c.db.run('INSERT INTO quiz_responses (quiz_id, device_id, device_name, answers, submitted_at) VALUES (?,?,?,?,?)', q.id, p.id, p.name, JSON.stringify(answers), new Date().toISOString());
    } catch { return reply({ t: 'error', error: 'already-answered' }); }
    c.broadcast(isTeacher, { t: 'quiz.response', quizId: q.id, from: p.id, name: p.name });
    reply({ t: 'ok' });
  } },
  'quiz.results': { perm: 'quiz.manage', run(c, _p, m, reply) {
    const q = c.db.get<any>('SELECT * FROM quizzes WHERE id = ?', str(m.quizId, 32));
    if (!q) return reply({ t: 'error', error: 'no-such-quiz' });
    const qs = JSON.parse(q.questions);
    const rows = c.db.all<any>('SELECT * FROM quiz_responses WHERE quiz_id = ? ORDER BY device_name', q.id);
    const tally = qs.map((x: any) => x.options.map(() => 0));
    const responses = rows.map((r) => {
      const answers: number[] = JSON.parse(r.answers);
      answers.forEach((a, i) => tally[i][a]++);
      const graded = q.kind === 'quiz' && qs.every((x: any) => x.correct !== undefined);
      return { deviceId: r.device_id, name: r.device_name, answers, score: graded ? answers.filter((a, i) => a === qs[i].correct).length : undefined };
    });
    reply({ t: 'quiz.results', quiz: { id: q.id, title: q.title, kind: q.kind, closed: !!q.closed, questions: qs }, responses, tally });
  } },
  'quiz.close': { perm: 'quiz.manage', run(c, p, m, reply) {
    c.db.run('UPDATE quizzes SET closed = 1 WHERE id = ?', str(m.quizId, 32));
    c.db.audit(p.id, 'quiz.close', { id: m.quizId });
    reply({ t: 'ok' });
  } },
  // ---- attendance ----
  'attendance.list': { perm: 'attendance.view', run(c, _p, m, reply) {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(m.date) ? m.date : today();
    const present = c.db.all<any>('SELECT device_id AS id, device_name AS name, first_seen, last_seen FROM attendance WHERE date = ? ORDER BY device_name', date);
    const ids = new Set(present.map((r) => r.id));
    const absent = c.db.all<any>("SELECT id, name FROM devices WHERE role = 'student' ORDER BY name").filter((r) => !ids.has(r.id));
    reply({ t: 'attendance.result', date, present, absent });
  } },
  // ---- rewards ----
  'reward.give': { perm: 'reward.give', run(c, p, m, reply) {
    const d = c.db.get<any>("SELECT id FROM devices WHERE id = ? AND role = 'student'", str(m.to, 32));
    if (!d) return reply({ t: 'error', error: 'no-such-student' });
    const points = int(m.points, -100, 100);
    c.db.run('INSERT INTO rewards (device_id, points, reason, by_actor, ts) VALUES (?,?,?,?,?)', d.id, points, str(m.reason, 200), p.id, new Date().toISOString());
    const total = c.db.get<any>('SELECT SUM(points) AS s FROM rewards WHERE device_id = ?', d.id)!.s;
    c.sendTo(d.id, { t: 'reward', points, reason: str(m.reason, 200), total, from: p.name });
    c.db.audit(p.id, 'reward.give', { to: d.id, points });
    reply({ t: 'ok', total });
  } },
  'reward.list': { perm: 'reward.view', run(c, p, _m, reply) {
    if (isStudent(p)) {
      const entries = c.db.all<any>('SELECT points, reason, ts FROM rewards WHERE device_id = ? ORDER BY id DESC LIMIT 100', p.id);
      return reply({ t: 'reward.result', total: entries.reduce((a, e) => a + e.points, 0), entries });
    }
    reply({ t: 'reward.result', totals: c.db.all("SELECT d.id, d.name, COALESCE(SUM(r.points),0) AS total FROM devices d LEFT JOIN rewards r ON r.device_id = d.id WHERE d.role='student' GROUP BY d.id ORDER BY total DESC") });
  } },
  // ---- journals ----
  'journal.add': { perm: 'journal.write', run(c, p, m, reply) {
    const text = str(m.text, 5000).trim();
    if (!text) return reply({ t: 'error', error: 'empty' });
    c.db.run('INSERT INTO journal (device_id, text, ts) VALUES (?,?,?)', p.id, text, new Date().toISOString());
    reply({ t: 'ok' });
  } },
  'journal.list': { perm: 'journal.write', run(c, p, _m, reply) {
    reply({ t: 'journal.result', entries: c.db.all('SELECT id, text, ts FROM journal WHERE device_id = ? ORDER BY id DESC LIMIT 200', p.id) });
  } },
  'journal.read': { perm: 'journal.read.all', run(c, _p, m, reply) {
    reply({ t: 'journal.result', entries: c.db.all('SELECT j.id, j.text, j.ts, d.name FROM journal j JOIN devices d ON d.id = j.device_id WHERE (? = \'\' OR j.device_id = ?) ORDER BY j.id DESC LIMIT 500', str(m.studentId, 32), str(m.studentId, 32)) });
  } },
  // ---- lessons ----
  'lesson.save': { perm: 'lesson.manage', run(c, _p, m, reply) {
    const id = typeof m.lessonId === 'string' && m.lessonId ? m.lessonId.slice(0, 32) : randomBytes(6).toString('hex');
    c.db.run('INSERT INTO lessons (id, title, body, created_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, body=excluded.body',
      id, str(m.title, 200), str(m.body, 20000), new Date().toISOString());
    reply({ t: 'ok', lessonId: id });
  } },
  'lesson.list': { perm: 'lesson.manage', run(c, _p, _m, reply) { reply({ t: 'lesson.result', lessons: c.db.all('SELECT * FROM lessons ORDER BY created_at DESC') }); } },
  'lesson.start': { perm: 'lesson.manage', run(c, p, m, reply) {
    const l = c.db.get<any>('SELECT * FROM lessons WHERE id = ?', str(m.lessonId, 32));
    if (!l) return reply({ t: 'error', error: 'no-such-lesson' });
    currentLesson = { title: l.title, body: l.body };
    const n = c.broadcast(inRoom(m), { t: 'lesson', ...currentLesson });
    c.db.audit(p.id, 'lesson.start', { id: l.id, recipients: n });
    reply({ t: 'ok', delivered: n });
  } },
  // ---- whiteboard ----
  'wb.open': { perm: 'wb.manage', run(c, _p, m, reply) {
    wb.open = true; wb.studentsCanDraw = !!m.studentsCanDraw; wb.strokes = [];
    reply({ t: 'ok', delivered: c.broadcast(isAny, { t: 'wb.state', ...wb }) });
  } },
  'wb.close': { perm: 'wb.manage', run(c, _p, _m, reply) { wb.open = false; wb.strokes = []; reply({ t: 'ok', delivered: c.broadcast(isAny, { t: 'wb.state', ...wb }) }); } },
  'wb.clear': { perm: 'wb.manage', run(c, _p, _m, reply) { wb.strokes = []; reply({ t: 'ok', delivered: c.broadcast(isAny, { t: 'wb.state', ...wb }) }); } },
  'wb.stroke': { perm: 'wb.draw', run(c, p, m, reply) {
    if (!wb.open || (isStudent(p) && !wb.studentsCanDraw)) return reply({ t: 'error', error: 'whiteboard-unavailable' });
    const s = m.stroke;
    if (!s || !Array.isArray(s.points) || s.points.length > 500 || !s.points.every((q: any) => Array.isArray(q) && q.length === 2 && q.every(Number.isFinite))) return reply({ t: 'error', error: 'bad-stroke' });
    const stroke = { points: s.points, color: /^#[0-9a-fA-F]{6}$/.test(s.color) ? s.color : '#000000', width: Math.min(40, Math.max(1, Number(s.width) || 2)) };
    if (wb.strokes.length < 5000) wb.strokes.push(stroke);
    c.broadcast((q) => q.id !== p.id && (isStudent(q) || isTeacher(q)), { t: 'wb.stroke', from: p.name, stroke });
    reply({ t: 'ok' });
  } },
  // ---- policy (app / website restrictions) ----
  'policy.set': { perm: 'policy.manage', run(c, p, m, reply) {
    const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => str(x, 200).trim().toLowerCase()).filter(Boolean).slice(0, 500) : []);
    const policy = { blockedApps: list(m.blockedApps), blockedSites: list(m.blockedSites) };
    const room = typeof m.classroom === 'string' && m.classroom ? m.classroom.slice(0, 100) : '*';
    c.db.run('INSERT INTO policies (classroom, data, updated_at) VALUES (?,?,?) ON CONFLICT(classroom) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at', room, JSON.stringify(policy), new Date().toISOString());
    const n = c.broadcast((q) => isStudent(q) && (room === '*' || q.classroom === room), { t: 'policy', ...policy });
    c.db.audit(p.id, 'policy.set', { room, ...policy });
    reply({ t: 'ok', delivered: n });
  } },
  'policy.get': { perm: 'policy.manage', run(c, _p, m, reply) { reply({ t: 'policy.result', ...policyFor(c.db, typeof m.classroom === 'string' ? m.classroom : undefined) }); } },
  // ---- direct messaging ----
  'msg.direct': { perm: 'message.send', run(c, p, m, reply) {
    const ok = c.sendTo(str(m.to, 32), { t: 'announce', from: p.name, text: str(m.text, 2000), direct: true });
    c.db.audit(p.id, 'msg.direct', { to: m.to });
    reply(ok ? { t: 'ok' } : { t: 'error', error: 'recipient-offline' });
  } },
  // ---- file transfer (tutor -> students; student -> tutors submission) ----
  'file.offer': { perm: 'file.send', run(c, p, m, reply) { offer(c, p, m, reply, 'students'); } },
  'file.submit': { perm: 'file.submit', run(c, p, m, reply) { offer(c, p, m, reply, 'tutors'); } },
  'file.chunk': { perm: ['file.send', 'file.submit'], run: (c, p, m, reply) => relay(c, p, m, reply, 'chunk') },
  'file.end': { perm: ['file.send', 'file.submit'], run: (c, p, m, reply) => relay(c, p, m, reply, 'end') },
  // ---- technician ----
  'group.set': { perm: 'devices.manage', run(c, p, m, reply) {
    c.db.run('UPDATE devices SET grp = ? WHERE id = ?', str(m.group, 100) || null, str(m.deviceId, 32));
    c.db.audit(p.id, 'group.set', { deviceId: m.deviceId, group: m.group });
    reply({ t: 'ok' });
  } },
  'device.software': { perm: 'devices.view', run(c, _p, m, reply) {
    const r = c.db.get<any>('SELECT software FROM devices WHERE id = ?', str(m.deviceId, 32));
    reply({ t: 'software.result', software: r?.software ? JSON.parse(r.software) : [] });
  } },
  'app.close': { perm: 'devices.manage', run(c, p, m, reply) {
    const ok = c.sendTo(str(m.deviceId, 32), { t: 'remote.closeApp', name: str(m.name, 100), by: p.name });
    c.db.audit(p.id, 'app.close', { deviceId: m.deviceId, name: m.name, delivered: ok });
    reply(ok ? { t: 'ok' } : { t: 'error', error: 'device-offline' });
  } },
  'audit.list': { perm: 'audit.view', run(c, _p, m, reply) {
    reply({ t: 'audit.result', entries: c.db.all('SELECT ts, actor, action, detail FROM audit_log ORDER BY id DESC LIMIT ?', Math.min(500, Number(m.limit) || 100)) });
  } },
};

const isAny = (p: Principal) => isStudent(p) || isTeacher(p);
export let currentLesson: { title: string; body: string } | undefined;

export function policyFor(db: Database, classroom?: string): { blockedApps: string[]; blockedSites: string[] } {
  const row = (classroom && db.get<any>('SELECT data FROM policies WHERE classroom = ?', classroom)) || db.get<any>("SELECT data FROM policies WHERE classroom = '*'");
  return row ? JSON.parse(row.data) : { blockedApps: [], blockedSites: [] };
}

function offer(c: FeatureCtx, p: Principal, m: any, reply: Reply, to: 'students' | 'tutors') {
  const size = Number(m.size);
  const id = str(m.transferId, 64);
  if (!id || !Number.isInteger(size) || size < 0 || size > MAX_FILE) return reply({ t: 'error', error: 'bad-offer' });
  transfers.set(`${p.id}:${id}`, { to, classroom: m.classroom, from: p.id, size, got: 0 });
  const msg = { t: 'file.offer', transferId: id, from: p.id, name: str(m.name, 255), size, sha256: str(m.sha256, 64) };
  const n = to === 'students' ? c.broadcast(inRoom(m), msg) : c.broadcast(isTeacher, { ...msg, fromName: p.name });
  c.db.audit(p.id, 'file.offer', { name: msg.name, size, to, recipients: n });
  reply({ t: 'ok', delivered: n });
}
function relay(c: FeatureCtx, p: Principal, m: any, reply: Reply, kind: 'chunk' | 'end') {
  const tr = transfers.get(`${p.id}:${str(m.transferId, 64)}`);
  if (!tr) return reply({ t: 'error', error: 'no-such-transfer' });
  let msg: any;
  if (kind === 'chunk') {
    const data = str(m.data, 700000);
    tr.got += Buffer.byteLength(data, 'base64');
    if (tr.got > tr.size) { transfers.delete(`${p.id}:${m.transferId}`); return reply({ t: 'error', error: 'size-exceeded' }); }
    msg = { t: 'file.chunk', transferId: m.transferId, from: p.id, seq: m.seq, data };
  } else { transfers.delete(`${p.id}:${m.transferId}`); msg = { t: 'file.end', transferId: m.transferId, from: p.id }; }
  if (tr.to === 'students') c.broadcast(inRoom(tr), msg); else c.broadcast(isTeacher, msg);
  reply({ t: 'ok' });
}
