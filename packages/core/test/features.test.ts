import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService, Database, FileReceiver, Hub, HubClient, Logger, checkForUpdate, compareVersions, downloadUpdate, enforceAppPolicy, isSiteBlocked, loadOrCreateIdentity, matchBlocked, sanitizeFileName, sendFile } from '../src/index.ts';
import { createHash } from 'node:crypto';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 3000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout'); await wait(20); } }

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'oscc-'));
  const db = new Database(':memory:'); const auth = new AuthService(db);
  const identity = loadOrCreateIdentity(join(dir, 'id.pem'));
  const hub = new Hub({ auth, identity, log: new Logger({ console: false }) });
  const port = await hub.listen(0, '127.0.0.1');
  const base = { host: '127.0.0.1', port, fingerprint: identity.fingerprint };
  auth.createUser('teach', 'password1', 'tutor'); auth.createUser('tech', 'password2', 'technician');
  const clients: HubClient[] = [];
  const mk = (c: HubClient) => { clients.push(c); return c; };
  const teacher = mk(new HubClient({ ...base, credentials: { username: 'teach', password: 'password1' } }));
  const tech = mk(new HubClient({ ...base, credentials: { username: 'tech', password: 'password2' } }));
  const student = async (name: string, room = 'R1') => {
    const creds = await new HubClient(base).enroll(auth.createEnrollmentToken('student', room), name);
    const c = mk(new HubClient({ ...base, credentials: creds })); const inbox: any[] = []; c.on('message', (m) => inbox.push(m));
    await c.start(); return { c, inbox, id: creds.deviceId };
  };
  const tmsgs: any[] = []; teacher.on('message', (m) => tmsgs.push(m));
  await teacher.start(); await tech.start();
  return { dir, db, hub, teacher, tech, student, tmsgs, close: () => { clients.forEach((c) => c.stop()); hub.close(); db.close(); } };
}

test('quiz: broadcast hides answers, one response per student, grading and tally', async () => {
  const w = await world(); const s1 = await w.student('a'); const s2 = await w.student('b');
  const r = await w.teacher.request({ t: 'quiz.start', quiz: { title: 'Q', kind: 'quiz', questions: [{ text: '1+1?', options: ['1', '2'], correct: 1 }] } });
  assert.equal(r.delivered, 2);
  await until(() => s1.inbox.some((m) => m.t === 'quiz'));
  const q = s1.inbox.find((m) => m.t === 'quiz'); assert.equal(q.questions[0].correct, undefined);
  assert.equal((await s1.c.request({ t: 'quiz.answer', quizId: r.quizId, answers: [1] })).t, 'ok');
  assert.equal((await s1.c.request({ t: 'quiz.answer', quizId: r.quizId, answers: [0] })).error, 'already-answered');
  assert.equal((await s2.c.request({ t: 'quiz.answer', quizId: r.quizId, answers: [0] })).t, 'ok');
  assert.equal((await s2.c.request({ t: 'quiz.answer', quizId: r.quizId, answers: [5] })).error, 'bad number');
  const res = await w.teacher.request({ t: 'quiz.results', quizId: r.quizId });
  assert.deepEqual(res.tally, [[1, 1]]); assert.deepEqual(res.responses.map((x: any) => x.score), [1, 0]);
  await w.teacher.request({ t: 'quiz.close', quizId: r.quizId });
  assert.equal((await (await w.student('c')).c.request({ t: 'quiz.answer', quizId: r.quizId, answers: [1] })).error, 'quiz-closed');
  assert.equal((await s1.c.request({ t: 'quiz.start', quiz: {} })).error, 'forbidden');
  w.close();
});

test('attendance, rewards, journal, lesson, direct message', async () => {
  const w = await world(); const s1 = await w.student('a'); const s2 = await w.student('b');
  s2.c.stop(); await wait(100);
  const att = await w.teacher.request({ t: 'attendance.list' });
  assert.equal(att.present.length, 2); // both connected today (b has since left)
  const rw = await w.teacher.request({ t: 'reward.give', to: s1.id, points: 5, reason: 'great' });
  assert.equal(rw.total, 5);
  assert.equal((await w.teacher.request({ t: 'reward.give', to: s1.id, points: 9999 })).error, 'bad number');
  await until(() => s1.inbox.some((m) => m.t === 'reward' && m.total === 5));
  assert.equal((await s1.c.request({ t: 'reward.list' })).total, 5);
  assert.equal((await w.teacher.request({ t: 'reward.list' })).totals.find((x: any) => x.id === s1.id).total, 5);
  assert.equal((await s1.c.request({ t: 'reward.give', to: s1.id, points: 5 })).error, 'forbidden');
  await s1.c.request({ t: 'journal.add', text: 'learned fractions' });
  assert.equal((await s1.c.request({ t: 'journal.list' })).entries.length, 1);
  assert.equal((await w.teacher.request({ t: 'journal.read', studentId: s1.id })).entries[0].name, 'a');
  const l = await w.teacher.request({ t: 'lesson.save', title: 'L1', body: 'Read chapter 1' });
  { const d = (await w.teacher.request({ t: 'lesson.start', lessonId: l.lessonId })); assert.equal(d.delivered, 1, JSON.stringify(d)); }
  await until(() => s1.inbox.some((m) => m.t === 'lesson' && m.title === 'L1'));
  const late = await w.student('late'); await until(() => late.inbox.some((m) => m.t === 'lesson')); // catch-up on join
  assert.equal((await w.teacher.request({ t: 'msg.direct', to: s1.id, text: 'psst' })).t, 'ok');
  await until(() => s1.inbox.some((m) => m.direct));
  w.close();
});

test('whiteboard: teacher strokes reach students; student drawing gated; validation', async () => {
  const w = await world(); const s = await w.student('a');
  assert.equal((await s.c.request({ t: 'wb.stroke', stroke: { points: [[0, 0]] } })).error, 'whiteboard-unavailable');
  await w.teacher.request({ t: 'wb.open', studentsCanDraw: false });
  await until(() => s.inbox.some((m) => m.t === 'wb.state' && m.open));
  await w.teacher.request({ t: 'wb.stroke', stroke: { points: [[1, 2], [3, 4]], color: '#ff0000', width: 3 } });
  await until(() => s.inbox.some((m) => m.t === 'wb.stroke'));
  assert.equal((await s.c.request({ t: 'wb.stroke', stroke: { points: [[0, 0]] } })).error, 'whiteboard-unavailable');
  await w.teacher.request({ t: 'wb.open', studentsCanDraw: true });
  assert.equal((await s.c.request({ t: 'wb.stroke', stroke: { points: [[0, 0], [1, 1]], color: '#00ff00' } })).t, 'ok');
  await until(() => w.tmsgs.some((m) => m.t === 'wb.stroke'));
  assert.equal((await s.c.request({ t: 'wb.stroke', stroke: { points: [['x', 1]] } })).error, 'bad-stroke');
  w.close();
});

test('policy: set, push to students and delivered on join; enforcement helpers', async () => {
  const w = await world(); const s = await w.student('a');
  await w.teacher.request({ t: 'policy.set', blockedApps: ['Game.exe', 'steam'], blockedSites: ['Example.com'] });
  await until(() => s.inbox.some((m) => m.t === 'policy' && m.blockedApps.includes('steam')));
  const late = await w.student('b'); await until(() => late.inbox.some((m) => m.t === 'policy' && m.blockedSites[0] === 'example.com'));
  const procs = [{ pid: 1, name: 'steam' }, { pid: 2, name: 'C:\\x\\Game.exe' }, { pid: 3, name: 'bash' }];
  assert.deepEqual(matchBlocked(procs, ['game', 'Steam']).map((p) => p.pid), [1, 2]);
  const killed: number[] = [];
  assert.deepEqual(await enforceAppPolicy(['steam'], { list: async () => procs, kill: (p) => { killed.push(p); } }), ['steam']);
  assert.deepEqual(killed, [1]);
  assert.ok(isSiteBlocked('https://www.example.com/a', ['example.com']) && !isSiteBlocked('https://notexample.com', ['example.com']));
  w.close();
});

test('file transfer: tutor->students and student submission, integrity, sanitization', async () => {
  const w = await world(); const s = await w.student('a');
  const sdir = mkdtempSync(join(tmpdir(), 'oscc-s-')), tdir = mkdtempSync(join(tmpdir(), 'oscc-t-'));
  const sr = new FileReceiver(sdir), tr = new FileReceiver(tdir);
  s.c.on('message', (m) => sr.handle(m)); w.teacher.on('message', (m) => tr.handle(m));
  const big = Buffer.alloc(700_000, 7); // spans 3 chunks
  const done: any[] = []; sr.on('done', (d) => done.push(d)); tr.on('done', (d) => done.push(d));
  const out = await sendFile(w.teacher, big, { name: '../../evil/worksheet.bin', kind: 'send' });
  assert.equal(out.delivered, 1);
  await until(() => done.length === 1);
  assert.ok(done[0].path.startsWith(sdir) && done[0].name === 'worksheet.bin');
  assert.equal(createHash('sha256').update(readFileSync(done[0].path)).digest('hex'), out.sha256);
  await sendFile(s.c, Buffer.from('my homework'), { name: 'hw.txt', kind: 'submit' });
  await until(() => done.length === 2);
  assert.equal(readFileSync(done[1].path, 'utf8'), 'my homework');
  // corrupted transfer rejected
  const failed: any[] = []; sr.on('failed', (f) => failed.push(f));
  sr.handle({ t: 'file.offer', transferId: 'x', from: 'z', name: 'bad', size: 3, sha256: '0'.repeat(64) });
  sr.handle({ t: 'file.chunk', transferId: 'x', from: 'z', data: Buffer.from('abc').toString('base64') });
  sr.handle({ t: 'file.end', transferId: 'x', from: 'z' });
  assert.equal(failed.length, 1);
  assert.ok(!readdirSync(join(sdir, 'z')).length);
  assert.equal(sanitizeFileName('..\\..\\a:b.txt'), 'a_b.txt');
  assert.equal((await s.c.request({ t: 'file.offer', transferId: 'q', name: 'x', size: 1 })).error, 'forbidden');
  assert.equal((await w.teacher.request({ t: 'file.offer', transferId: 'q', name: 'x', size: 10 ** 10 })).error, 'bad-offer');
  w.close();
});

test('technician: groups, software, metrics, audit, remote app close', async () => {
  const w = await world(); const s = await w.student('a');
  await s.c.request({ t: 'software', data: [{ name: 'firefox', version: '1' }] });
  await s.c.request({ t: 'hb', metrics: { load1: 0.5 } });
  await w.tech.request({ t: 'group.set', deviceId: s.id, group: 'Lab A' });
  const l = await w.tech.request({ t: 'list', scope: 'devices' });
  assert.equal(l.devices[0].group, 'Lab A'); assert.equal(l.devices[0].metrics.load1, 0.5);
  assert.equal((await w.tech.request({ t: 'device.software', deviceId: s.id })).software[0].name, 'firefox');
  assert.equal((await w.teacher.request({ t: 'group.set', deviceId: s.id, group: 'x' })).error, 'forbidden');
  assert.equal((await w.tech.request({ t: 'app.close', deviceId: s.id, name: 'chrome' })).t, 'ok');
  await until(() => s.inbox.some((m) => m.t === 'remote.closeApp' && m.name === 'chrome'));
  const a = await w.tech.request({ t: 'audit.list' });
  assert.ok(a.entries.some((e: any) => e.action === 'app.close'));
  w.close();
});

test('update: version compare, manifest check, hash-verified download', async () => {
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1); assert.equal(compareVersions('1.0', '1.0.0'), 0);
  const artifact = Buffer.from('new-build');
  const sha = createHash('sha256').update(artifact).digest('hex');
  const srv = createServer((req, res) => {
    if (req.url === '/m.json') res.end(JSON.stringify({ version: '9.0.0', url: `http://127.0.0.1:${(srv.address() as any).port}/a`, sha256: sha }));
    else if (req.url === '/bad.json') res.end(JSON.stringify({ version: '9.0.0', url: `http://127.0.0.1:${(srv.address() as any).port}/a`, sha256: '0'.repeat(64) }));
    else res.end(artifact);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const m = (await checkForUpdate(`${base}/m.json`, '0.1.0'))!;
  const dest = join(mkdtempSync(join(tmpdir(), 'oscc-')), 'u.bin');
  await downloadUpdate(m, dest); assert.equal(readFileSync(dest, 'utf8'), 'new-build');
  assert.equal(await checkForUpdate(`${base}/m.json`, '9.0.0'), null);
  await assert.rejects(downloadUpdate((await checkForUpdate(`${base}/bad.json`, '0.1.0'))!, dest), /mismatch/);
  await assert.rejects(checkForUpdate('http://example.com/m.json', '0.1.0'), /https/);
  srv.close();
});
