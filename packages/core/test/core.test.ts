import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService, Database, Hub, HubClient, Logger, can, discover, loadConfig, loadOrCreateIdentity, startResponder, verifyPassword, hashPassword, collectInventory } from '../src/index.ts';

const log = new Logger({ console: false });
const tmp = () => mkdtempSync(join(tmpdir(), 'oscc-'));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 3000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout'); await wait(20); } }

async function setup(hubOpts = {}) {
  const dir = tmp();
  const db = new Database(join(dir, 'db.sqlite'));
  const auth = new AuthService(db);
  const identity = loadOrCreateIdentity(join(dir, 'id.pem'));
  const hub = new Hub({ auth, identity, log, ...hubOpts });
  const port = await hub.listen(0, '127.0.0.1');
  return { dir, db, auth, identity, hub, port, close: () => { hub.close(); db.close(); } };
}

test('config: defaults, file, env override', () => {
  const dir = tmp();
  assert.deepEqual(loadConfig('tutor', { port: 1, name: 'a' }, dir), { port: 1, name: 'a' });
  process.env.OSCC_PORT = '9';
  assert.equal(loadConfig('tutor', { port: 1, name: 'a' }, dir).port, 9);
  delete process.env.OSCC_PORT;
});

test('db: migrations idempotent, audit retention', () => {
  const p = join(tmp(), 'x.db');
  new Database(p).close();
  const db = new Database(p);
  db.run('INSERT INTO audit_log (ts, actor, action) VALUES (?,?,?)', '2000-01-01T00:00:00Z', 'a', 'old');
  db.audit('a', 'new');
  assert.equal(db.purgeAudit(30), 1);
  assert.equal(db.all('SELECT * FROM audit_log').length, 1);
});

test('auth: passwords, roles, single-use enrollment tokens', () => {
  const db = new Database(':memory:'); const a = new AuthService(db);
  assert.ok(verifyPassword('hunter22', hashPassword('hunter22')));
  assert.ok(!verifyPassword('wrong', hashPassword('hunter22')));
  assert.throws(() => a.createUser('t', 'short', 'tutor'));
  a.createUser('t', 'longenough', 'tutor');
  assert.ok(a.authenticateUser('t', 'longenough'));
  assert.equal(a.authenticateUser('t', 'nope'), null);
  assert.ok(can('tutor', 'message.send') && !can('student', 'message.send') && !can('tutor', 'devices.view'));
  const tok = a.createEnrollmentToken('student', 'Room 1');
  const d = a.enrollDevice(tok, 'pc1')!;
  assert.equal(a.enrollDevice(tok, 'pc2'), null);
  assert.equal(a.authenticateDevice(d.deviceId, d.secret)?.classroom, 'Room 1');
  assert.equal(a.authenticateDevice(d.deviceId, 'bad'), null);
  assert.equal(a.enrollDevice('bogus', 'x'), null);
});

test('hub: enrollment, login, announce, help, listing over encrypted channel', async () => {
  const s = await setup();
  s.auth.createUser('teach', 'password1', 'tutor');
  s.auth.createUser('tech', 'password2', 'technician');
  const base = { host: '127.0.0.1', port: s.port, fingerprint: s.identity.fingerprint };

  const tok = s.auth.createEnrollmentToken('student', 'Room 1');
  const creds = await new HubClient(base).enroll(tok, 'student-pc');
  assert.equal(creds.fingerprint, s.identity.fingerprint);
  await assert.rejects(new HubClient(base).enroll(tok, 'again'));

  const student = new HubClient({ ...base, credentials: creds });
  const got: any[] = [];
  student.on('message', (m) => got.push(m));
  await student.start();
  assert.equal(student.loginInfo.classroom, 'Room 1');
  await student.request({ t: 'inventory', data: collectInventory() });

  const teacher = new HubClient({ ...base, credentials: { username: 'teach', password: 'password1' } });
  const tmsgs: any[] = [];
  teacher.on('message', (m) => tmsgs.push(m));
  await teacher.start();

  const r = await teacher.request({ t: 'announce', text: 'hello class' });
  assert.equal(r.delivered, 1);
  await until(() => got.some((m) => m.t === 'announce' && m.text === 'hello class'));

  await student.request({ t: 'help', note: 'stuck' });
  await until(() => tmsgs.some((m) => m.t === 'help' && m.note === 'stuck'));

  const list = await teacher.request({ t: 'list' });
  assert.equal(list.devices[0].online, true);
  assert.equal((await teacher.request({ t: 'list', scope: 'devices' })).error, 'forbidden');
  assert.equal((await student.request({ t: 'announce', text: 'x' })).error, 'forbidden');

  const tech = new HubClient({ ...base, credentials: { username: 'tech', password: 'password2' } });
  await tech.start();
  const devs = await tech.request({ t: 'list', scope: 'devices' });
  assert.equal(devs.devices[0].inventory.platform, process.platform);

  [student, teacher, tech].forEach((c) => c.stop());
  s.close();
});

test('channel: wrong pinned fingerprint is rejected; bad login rejected', async () => {
  const s = await setup();
  s.auth.createUser('teach', 'password1', 'tutor');
  const bad = new HubClient({ host: '127.0.0.1', port: s.port, fingerprint: 'ab'.repeat(32), credentials: { username: 'teach', password: 'password1' } });
  await assert.rejects(bad.start());
  const wrongPw = new HubClient({ host: '127.0.0.1', port: s.port, fingerprint: s.identity.fingerprint, credentials: { username: 'teach', password: 'nope' } });
  await assert.rejects(wrongPw.start(), /login failed/);
  s.close();
});

test('client: automatic reconnection after hub restart', async () => {
  const s = await setup();
  s.auth.createUser('teach', 'password1', 'tutor');
  const c = new HubClient({ host: '127.0.0.1', port: s.port, fingerprint: s.identity.fingerprint, credentials: { username: 'teach', password: 'password1' }, reconnect: true, maxBackoffMs: 300 });
  await c.start();
  s.hub.close();
  await until(() => c.state === 'offline');
  const hub2 = new Hub({ auth: s.auth, identity: s.identity, log });
  await hub2.listen(s.port, '127.0.0.1');
  await until(() => c.state === 'online', 5000);
  c.stop(); hub2.close(); s.db.close();
});

test('hub: idle sessions are dropped (presence tracking)', async () => {
  const s = await setup({ heartbeatTimeoutMs: 300 });
  s.auth.createUser('teach', 'password1', 'tutor');
  const c = new HubClient({ host: '127.0.0.1', port: s.port, fingerprint: s.identity.fingerprint, credentials: { username: 'teach', password: 'password1' }, heartbeatMs: 60000 });
  await c.start();
  await until(() => c.state === 'offline', 3000);
  s.close();
});

test('discovery: probe finds responder', async () => {
  const r = await startResponder({ name: 'T', classroom: 'R1', port: 1234, fingerprint: 'ff' }, 0);
  const found = await discover(500, r.port, '127.0.0.1');
  r.stop();
  assert.equal(found.length, 1);
  assert.equal(found[0]!.port, 1234);
});
