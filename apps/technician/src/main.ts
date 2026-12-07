import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { HubClient, dataDir, loadConfig, startUiBridge } from '@oscc/core';

const UI_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'index.html');
const USAGE = `commands: devices | software <id> | group <id> <name> | audit | close-app <id> <process> | ui
options: --host H --port P --fingerprint FP --user U [--json]    (password: OSCC_PASSWORD env, never argv)`;

async function main() {
  const [cmd = 'devices', ...rest] = process.argv.slice(2);
  const { values: v, positionals: pos } = parseArgs({ args: rest, allowPositionals: true, options: { host: { type: 'string', default: '127.0.0.1' }, port: { type: 'string', default: '47810' }, fingerprint: { type: 'string' }, user: { type: 'string' }, json: { type: 'boolean' } } });
  if (!v.fingerprint || !v.user || !process.env.OSCC_PASSWORD) throw new Error(`--fingerprint, --user and OSCC_PASSWORD are required\n${USAGE}`);
  const c = new HubClient({ host: v.host!, port: Number(v.port), fingerprint: v.fingerprint, credentials: { username: v.user, password: process.env.OSCC_PASSWORD }, reconnect: cmd === 'ui' });
  await c.start();
  const out = (x: unknown) => console.log(JSON.stringify(x, null, 2));
  const must = (r: any) => { if (r.t === 'error') throw new Error(r.error); return r; };
  try {
    switch (cmd) {
      case 'devices': {
        const r = must(await c.request({ t: 'list', scope: 'devices' }));
        if (v.json) return out(r.devices);
        for (const d of r.devices) {
          const i = d.inventory, m = d.metrics;
          console.log(`${d.online ? '●' : '○'} ${d.id}  ${d.name.padEnd(18)} ${d.role.padEnd(8)} ${(d.group ?? '-').padEnd(10)} ${i ? `${i.platform} ${i.arch} ${i.cpuCores}c ${i.memTotalMB}MB` : 'no inventory'}${m ? `  load ${m.load1}` : ''}`);
        }
        return;
      }
      case 'software': { const r = must(await c.request({ t: 'device.software', deviceId: pos[0] })); return v.json ? out(r.software) : r.software.forEach((s: any) => console.log(`${s.name} ${s.version ?? ''}`)); }
      case 'group': must(await c.request({ t: 'group.set', deviceId: pos[0], group: pos[1] })); return console.log('ok');
      case 'audit': { const r = must(await c.request({ t: 'audit.list', limit: 100 })); return r.entries.forEach((e: any) => console.log(`${e.ts} ${e.actor} ${e.action} ${e.detail ?? ''}`)); }
      case 'close-app': must(await c.request({ t: 'app.close', deviceId: pos[0], name: pos[1] })); return console.log('requested (student is notified)');
      case 'ui': {
        const cfg = loadConfig('technician', { uiPort: 47840 }, dataDir('technician'));
        const ui = await startUiBridge({ client: c, htmlFile: UI_FILE, port: cfg.uiPort, meta: { user: v.user, hub: `${v.host}:${v.port}` } });
        console.log(`OpenSchoolComCtrls Technician running.\n  Open: http://localhost:${ui.port}/?token=${ui.token}`);
        process.on('SIGINT', () => { c.stop(); ui.close(); process.exit(0); });
        return new Promise(() => {});
      }
      default: throw new Error(USAGE);
    }
  } finally { if (cmd !== 'ui') c.stop(); }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
