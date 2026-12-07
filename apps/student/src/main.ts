import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { HubClient, Logger, dataDir, discover, loadConfig, sendFile, startUiBridge } from '@oscc/core';
import { StudentRuntime } from './runtime.ts';

const defaults = { deviceName: hostname(), logLevel: 'info', uiPort: 47830 };
interface State { host: string; port: number; fingerprint: string; deviceId: string; secret: string }
const UI_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'index.html');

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
    if (!v.host || !v.token || !v.fingerprint) throw new Error('usage: enroll --host H(ostname or IP) [--port P] --token T --fingerprint FP (fingerprint is shown by the tutor; it authenticates the server)');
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
  const rt = new StudentRuntime(client, dir, log);
  await client.start();
  rt.startMetrics();
  const ui = await startUiBridge({
    client, htmlFile: UI_FILE, port: cfg.uiPort, meta: { name: cfg.deviceName, hub: `${st.host}:${st.port}`, monitoring: 'No screen capture or remote viewing is active in this version.' },
    routes: async (url, req, res, { json, body }) => {
      if (url.pathname === '/api/state') { json(res, 200, rt.state); return true; }
      if (url.pathname === '/api/submit' && req.method === 'POST') {
        const name = url.searchParams.get('name') ?? '';
        if (!name) { json(res, 400, { error: 'name required' }); return true; }
        json(res, 200, await sendFile(client, await body(50 * 1024 * 1024), { name, kind: 'submit' })); return true;
      }
      return false;
    },
  });
  rt.on('update', () => ui.push('state', {}));
  console.log(`OpenSchoolComCtrls Student running.\n  Open: http://localhost:${ui.port}/?token=${ui.token}`);
  const stop = () => { rt.stop(); ui.close(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
