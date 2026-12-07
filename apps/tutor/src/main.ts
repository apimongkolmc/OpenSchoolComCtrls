import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AuthService, Database, Hub, HubClient, Logger, dataDir, loadConfig, loadOrCreateIdentity, startResponder, type Role } from '@oscc/core';
import { startUiServer } from './ui-server.ts';

const defaults = { name: hostname(), classroom: 'Classroom 1', hubPort: 47810, uiPort: 47820, bindHost: '0.0.0.0', auditRetentionDays: 90, logLevel: 'info' };

async function main() {
  const [cmd = 'start', ...rest] = process.argv.slice(2);
  const dir = dataDir('tutor');
  const cfg = loadConfig('tutor', defaults, dir);
  const log = new Logger({ component: 'tutor', level: cfg.logLevel as any, file: join(dir, 'tutor.log') });
  const db = new Database(join(dir, 'tutor.db'));
  const auth = new AuthService(db);
  const removed = db.purgeAudit(cfg.auditRetentionDays);
  if (removed) log.info('audit retention purge', { removed });

  switch (cmd) {
    case 'create-user': {
      const [username, password, role = 'tutor'] = rest;
      if (!username || !password) throw new Error('usage: create-user <username> <password> [tutor|admin|technician]');
      auth.createUser(username, password, role as Role);
      return console.log(`created ${role} ${username}`);
    }
    case 'token': {
      const t = auth.createEnrollmentToken(((rest[1] as Role) ?? 'student'), rest[0] ?? cfg.classroom);
      const id = loadOrCreateIdentity(join(dir, 'identity.pem'));
      return console.log(`Enrollment token (one-time, 60 min): ${t}\nHub fingerprint: ${id.fingerprint}\nStudent: npm run student -- enroll --host <this-ip> --port ${cfg.hubPort} --token ${t} --fingerprint ${id.fingerprint}`);
    }
    case 'start': {
      const identity = loadOrCreateIdentity(join(dir, 'identity.pem'));
      const hub = new Hub({ auth, identity, log: log.child('hub') });
      hub.on('presence', (d) => log.info('presence', { id: d.id, name: d.name, online: d.online }));
      const port = await hub.listen(cfg.hubPort, cfg.bindHost);
      const responder = await startResponder({ name: cfg.name, classroom: cfg.classroom, port, fingerprint: identity.fingerprint }).catch((e) => { log.warn('discovery unavailable', { err: e.message }); return null; });

      // Local UI authenticates as an auto-provisioned tutor account over the normal protocol.
      const credFile = join(dir, 'local-ui.secret');
      if (!existsSync(credFile)) {
        const pw = randomBytes(24).toString('base64url');
        auth.createUser('local-ui', pw, 'tutor', 'Tutor Console');
        writeFileSync(credFile, pw, { mode: 0o600 });
      }
      const client = new HubClient({ host: '127.0.0.1', port, fingerprint: identity.fingerprint, reconnect: true, credentials: { username: 'local-ui', password: readFileSync(credFile, 'utf8') } });
      await client.start();
      const ui = await startUiServer(hub, client, cfg.uiPort, { name: cfg.name, classroom: cfg.classroom }, join(dir, 'submissions'));
      log.info('tutor started', { hubPort: port, fingerprint: identity.fingerprint, discovery: !!responder });
      console.log(`\nOpenSchoolComCtrls Tutor running.\n  Dashboard: http://localhost:${ui.port}/?token=${ui.token}\n  Hub port: ${port}  fingerprint: ${identity.fingerprint}\n`);
      const stop = () => { client.stop(); responder?.stop(); ui.close(); hub.close(); db.close(); process.exit(0); };
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
      return;
    }
    case 'serve': {
      // Central school server: hub + discovery only (no local UI). Tutors/Technicians connect as clients.
      const identity = loadOrCreateIdentity(join(dir, 'identity.pem'));
      const hub = new Hub({ auth, identity, log: log.child('hub') });
      const port = await hub.listen(cfg.hubPort, cfg.bindHost);
      const responder = await startResponder({ name: cfg.name, classroom: 'school-server', port, fingerprint: identity.fingerprint }).catch(() => null);
      console.log(`School server on port ${port}\nfingerprint: ${identity.fingerprint}`);
      const stop = () => { responder?.stop(); hub.close(); db.close(); process.exit(0); };
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
      return;
    }
    default: throw new Error(`unknown command ${cmd}. Commands: start | serve | create-user | token`);
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
