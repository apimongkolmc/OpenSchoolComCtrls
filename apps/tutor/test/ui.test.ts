import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService, Database, Hub, HubClient, Logger, loadOrCreateIdentity } from '@oscc/core';
import { startUiServer } from '../src/ui-server.ts';

test('tutor UI server: token auth, student list, announce end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oscc-'));
  const db = new Database(':memory:'); const auth = new AuthService(db);
  const identity = loadOrCreateIdentity(join(dir, 'id.pem'));
  const hub = new Hub({ auth, identity, log: new Logger({ console: false }) });
  const port = await hub.listen(0, '127.0.0.1');
  auth.createUser('ui', 'password1', 'tutor');
  const client = new HubClient({ host: '127.0.0.1', port, fingerprint: identity.fingerprint, credentials: { username: 'ui', password: 'password1' } });
  await client.start();
  const base = { host: '127.0.0.1', port, fingerprint: identity.fingerprint };
  const creds = await new HubClient(base).enroll(auth.createEnrollmentToken('student', 'R1'), 'pc-1');
  const student = new HubClient({ ...base, credentials: creds });
  const got: any[] = []; student.on('message', (m) => got.push(m));
  await student.start();

  const ui = await startUiServer(hub, client, 0, { name: 'T', classroom: 'R1' });
  const u = `http://127.0.0.1:${ui.port}`;
  assert.equal((await fetch(`${u}/api/students`)).status, 401);
  assert.equal((await fetch(`${u}/api/students`, { headers: { 'x-oscc-token': 'wrong' } })).status, 401);
  const H = { 'x-oscc-token': ui.token, 'content-type': 'application/json' };
  const list = await (await fetch(`${u}/api/students`, { headers: H })).json();
  assert.equal(list[0].name, 'pc-1'); assert.equal(list[0].online, true);
  const r = await (await fetch(`${u}/api/announce`, { method: 'POST', headers: H, body: JSON.stringify({ text: 'hi' }) })).json();
  assert.equal(r.delivered, 1);
  await new Promise((res) => setTimeout(res, 100));
  assert.ok(got.some((m) => m.t === 'announce' && m.text === 'hi'));
  assert.match(await (await fetch(u + '/')).text(), /OpenSchoolComCtrls Tutor/);
  student.stop(); client.stop(); ui.close(); hub.close(); db.close();
});
