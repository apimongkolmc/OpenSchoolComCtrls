import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { HubClient, Logger, collectInventory, dataDir, discover, loadConfig } from '@oscc/core';

const defaults = { deviceName: hostname(), logLevel: 'info' };
interface State { host: string; port: number; fingerprint: string; deviceId: string; secret: string }

async function main() {
  const [cmd = 'run', ...rest] = process.argv.slice(2);
  const dir = dataDir('student');
  const cfg = loadConfig('student', defaults, dir);
  const log = new Logger({ component: 'student', level: cfg.logLevel as any, file: join(dir, 'student.log') });
  const stateFile = join(dir, 'state.json');
  const { values: v } = parseArgs({ args: rest, options: { host: { type: 'string' }, port: { type: 'string' }, token: { type: 'string' }, fingerprint: { type: 'string' } }, allowPositionals: true });

  if (cmd === 'discover') {
    const found = await discover();
    if (!found.length) return console.log('No classrooms found (broadcast may be blocked; use --host/--port).');
    for (const f of found) console.log(`${f.name} / ${f.classroom}  ${f.address}:${f.port}  fingerprint ${f.fingerprint}`);
    return;
  }
  if (cmd === 'enroll') {
    if (!v.host || !v.token || !v.fingerprint) throw new Error('usage: enroll --host H [--port P] --token T --fingerprint FP (fingerprint is shown by the tutor; it authenticates the server)');
    const port = Number(v.port ?? 47810);
    const c = await new HubClient({ host: v.host, port, fingerprint: v.fingerprint }).enroll(v.token, cfg.deviceName);
    const st: State = { host: v.host, port, fingerprint: c.fingerprint, deviceId: c.deviceId, secret: c.secret };
    writeFileSync(stateFile, JSON.stringify(st), { mode: 0o600 }); chmodSync(stateFile, 0o600);
    return console.log(`Enrolled as ${c.deviceId}`);
  }
  if (cmd !== 'run') throw new Error('commands: discover | enroll | run');
  if (!existsSync(stateFile)) throw new Error('Not enrolled. Run: enroll --host ... --token ... --fingerprint ...');
  const st: State = JSON.parse(readFileSync(stateFile, 'utf8'));
  const client = new HubClient({ host: st.host, port: st.port, fingerprint: st.fingerprint, credentials: { deviceId: st.deviceId, secret: st.secret }, reconnect: true });
  client.on('state', async (s) => {
    log.info('connection state', { state: s });
    if (s === 'online') await client.request({ t: 'inventory', data: collectInventory() }).catch(() => {});
  });
  client.on('message', (m) => {
    if (m.t === 'announce') console.log(`\n[Announcement from ${m.from}] ${m.text}`);
  });
  await client.start();
  console.log('Student connected. Type "help <note>" to ask the teacher for assistance, "quit" to exit.');
  // Visible-monitoring policy: no screen capture exists yet; when added it MUST show an on-screen indicator.
  createInterface({ input: process.stdin }).on('line', async (l) => {
    if (l.trim() === 'quit') { client.stop(); process.exit(0); }
    if (l.startsWith('help')) console.log((await client.request({ t: 'help', note: l.slice(4).trim() }).catch((e) => ({ error: e.message }))).t === 'ok' ? 'Teacher notified.' : 'Could not send request.');
  });
}
main().catch((e) => { console.error(e.message); process.exit(1); });
