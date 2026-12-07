import { parseArgs } from 'node:util';
import { HubClient } from '@oscc/core';

/** Technician CLI: reads inventory of all enrolled devices. Password via OSCC_PASSWORD (never argv). */
async function main() {
  const [cmd = 'devices', ...rest] = process.argv.slice(2);
  const { values: v } = parseArgs({ args: rest, options: { host: { type: 'string', default: '127.0.0.1' }, port: { type: 'string', default: '47810' }, fingerprint: { type: 'string' }, user: { type: 'string' }, json: { type: 'boolean' } } });
  if (cmd !== 'devices') throw new Error('commands: devices --host H --port P --fingerprint FP --user U (OSCC_PASSWORD env)');
  if (!v.fingerprint || !v.user || !process.env.OSCC_PASSWORD) throw new Error('--fingerprint, --user and OSCC_PASSWORD are required');
  const c = new HubClient({ host: v.host!, port: Number(v.port), fingerprint: v.fingerprint, credentials: { username: v.user, password: process.env.OSCC_PASSWORD } });
  await c.start();
  const r = await c.request({ t: 'list', scope: 'devices' });
  c.stop();
  if (r.t !== 'list.result') throw new Error(r.error);
  if (v.json) return console.log(JSON.stringify(r.devices, null, 2));
  for (const d of r.devices) {
    const i = d.inventory;
    console.log(`${d.online ? '●' : '○'} ${d.name.padEnd(20)} ${d.role.padEnd(8)} ${i ? `${i.platform} ${i.arch} ${i.cpuCores}c ${i.memTotalMB}MB` : 'no inventory'}`);
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
