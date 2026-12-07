import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, chmodSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService, Database, Hub, HubClient, Logger, loadOrCreateIdentity, sendFile, startUiBridge } from '@oscc/core';
import { StudentRuntime } from '../src/runtime.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 8000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout'); await wait(50); } }

test('student runtime: receives class activity, saves files, enforces app policy, UI bridge exposes state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oscc-'));
  const log = new Logger({ console: false });
  const db = new Database(':memory:'); const auth = new AuthService(db);
  const identity = loadOrCreateIdentity(join(dir, 'id.pem'));
  const hub = new Hub({ auth, identity, log });
  const port = await hub.listen(0, '127.0.0.1');
  const base = { host: '127.0.0.1', port, fingerprint: identity.fingerprint };
  auth.createUser('t', 'password1', 'tutor');
  const teacher = new HubClient({ ...base, credentials: { username: 't', password: 'password1' } }); await teacher.start();
  const creds = await new HubClient(base).enroll(auth.createEnrollmentToken('student', 'R1'), 'kid');
  const client = new HubClient({ ...base, credentials: creds });
  const rt = new StudentRuntime(client, join(dir, 'student'), log);
  await client.start();

  await teacher.request({ t: 'announce', text: 'welcome' });
  await teacher.request({ t: 'lesson.save', title: 'Maths', body: 'Fractions' }).then((l) => teacher.request({ t: 'lesson.start', lessonId: l.lessonId }));
  await teacher.request({ t: 'quiz.start', quiz: { title: 'Q', kind: 'poll', questions: [{ text: 'Fav?', options: ['a', 'b'] }] } });
  await sendFile(teacher, Buffer.from('worksheet'), { name: 'ws.txt', kind: 'send' });
  await until(() => rt.state.files.length === 1 && !!rt.state.quiz && !!rt.state.lesson && rt.state.announcements.length === 1);
  assert.equal(readFileSync(rt.state.files[0]!.path, 'utf8'), 'worksheet');

  const bridge = await startUiBridge({ client, htmlFile: join(dir, 'x.html'), port: 0, meta: {}, routes: (url, _q, res, { json }) => { if (url.pathname === '/api/state') { json(res, 200, rt.state); return true; } return false; } });
  const u = `http://127.0.0.1:${bridge.port}`;
  assert.equal((await fetch(`${u}/api/state`)).status, 401);
  assert.equal((await (await fetch(`${u}/api/state`, { headers: { 'x-oscc-token': bridge.token } })).json()).lesson.title, 'Maths');
  const r = await (await fetch(`${u}/api/rpc`, { method: 'POST', headers: { 'x-oscc-token': bridge.token }, body: JSON.stringify({ t: 'quiz.answer', quizId: rt.state.quiz.id, answers: [1] }) })).json();
  assert.equal(r.t, 'ok');
  bridge.close();

  if (process.platform !== 'win32' && existsSync('/bin/sleep')) {
    const fake = join(dir, 'osccsleeper'); copyFileSync('/bin/sleep', fake); chmodSync(fake, 0o755);
    const child = spawn(fake, ['60']); let exited = false; child.on('exit', () => { exited = true; });
    await wait(200);
    await teacher.request({ t: 'policy.set', blockedApps: ['osccsleeper'], blockedSites: [] });
    await until(() => exited);
    assert.ok(rt.state.notices.some((n) => n.text.includes('osccsleeper')));
    child.kill();
  }
  rt.stop(); teacher.stop(); hub.close(); db.close();
});
