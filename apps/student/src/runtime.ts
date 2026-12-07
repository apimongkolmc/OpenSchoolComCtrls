/** Student runtime: connection, state inbox, file receiving, policy enforcement, reporting. Used by CLI and local UI. */
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { FileReceiver, HubClient, collectInventory, collectMetrics, collectSoftware, enforceAppPolicy, type Logger } from '@oscc/core';

export interface StudentState {
  announcements: { from: string; text: string; ts: string; direct?: boolean }[];
  quiz?: any; lesson?: { title: string; body: string };
  policy: { blockedApps: string[]; blockedSites: string[] };
  rewards: { points: number; reason: string; from: string; total: number; ts: string }[];
  files: { name: string; path: string; ts: string }[];
  notices: { text: string; ts: string }[];
  whiteboard: { open: boolean; studentsCanDraw: boolean; strokes: unknown[] };
}

/** Events: 'update' (any state change), 'notice'(text). */
export class StudentRuntime extends EventEmitter {
  readonly state: StudentState = { announcements: [], policy: { blockedApps: [], blockedSites: [] }, rewards: [], files: [], notices: [], whiteboard: { open: false, studentsCanDraw: false, strokes: [] } };
  readonly receiver: FileReceiver;
  #enforcer?: NodeJS.Timeout;
  readonly client: HubClient; readonly dataDir: string; readonly log: Logger;
  constructor(client: HubClient, dataDir: string, log: Logger) {
    super();
    this.client = client; this.dataDir = dataDir; this.log = log;
    this.receiver = new FileReceiver(join(dataDir, 'received'));
    this.receiver.on('done', (d) => { this.state.files.unshift({ name: d.name, path: d.path, ts: new Date().toISOString() }); this.#notice(`Received file: ${d.name}`); });
    this.receiver.on('failed', (f) => this.#notice(`File transfer failed: ${f.reason}`));
    client.on('message', (m) => this.#onMessage(m));
    client.on('state', (s) => { if (s === 'online') void this.#report(); this.emit('update'); });
  }

  #notice(text: string) { const n = { text, ts: new Date().toISOString() }; this.state.notices.unshift(n); this.state.notices.length = Math.min(this.state.notices.length, 50); this.log.info('notice', { text }); this.emit('notice', text); this.emit('update'); }

  async #report() {
    await this.client.request({ t: 'inventory', data: collectInventory() }).catch(() => {});
    await this.client.request({ t: 'software', data: await collectSoftware() }).catch(() => {});
  }

  #onMessage(m: any) {
    if (this.receiver.handle(m)) return;
    const s = this.state, ts = new Date().toISOString();
    switch (m.t) {
      case 'announce': s.announcements.unshift({ from: m.from, text: m.text, ts, direct: m.direct }); s.announcements.length = Math.min(s.announcements.length, 100); break;
      case 'quiz': s.quiz = m; this.#notice(`New ${m.kind}: ${m.title}`); return;
      case 'lesson': s.lesson = { title: m.title, body: m.body }; this.#notice(`Lesson started: ${m.title}`); return;
      case 'policy': s.policy = { blockedApps: m.blockedApps, blockedSites: m.blockedSites }; this.#applyPolicy(); break;
      case 'reward': s.rewards.unshift({ points: m.points, reason: m.reason, from: m.from, total: m.total, ts }); this.#notice(`${m.points >= 0 ? '+' : ''}${m.points} points: ${m.reason || 'from your teacher'}`); return;
      case 'wb.state': s.whiteboard = { open: m.open, studentsCanDraw: m.studentsCanDraw, strokes: m.strokes ?? [] }; break;
      case 'wb.stroke': s.whiteboard.strokes.push(m.stroke); break;
      case 'remote.closeApp':
        // Visible, audited remote-management action: the student is told who closed what.
        void enforceAppPolicy([m.name]).then((k) => this.#notice(`${m.by} (IT) closed "${m.name}"${k.length ? '' : ' (not running)'}`));
        return;
      default: return;
    }
    this.emit('update');
  }

  /** Blocked-app enforcement loop; the student is always notified when something is closed. */
  #applyPolicy() {
    clearInterval(this.#enforcer);
    if (!this.state.policy.blockedApps.length) return;
    const tick = async () => { for (const k of await enforceAppPolicy(this.state.policy.blockedApps).catch(() => [])) this.#notice(`"${k}" is blocked by your teacher and was closed`); };
    void tick(); this.#enforcer = setInterval(tick, 5000); this.#enforcer.unref();
  }

  startMetrics(ms = 10000) { const t = setInterval(() => this.client.request({ t: 'hb', metrics: collectMetrics() }).catch(() => {}), ms); t.unref(); return t; }
  stop() { clearInterval(this.#enforcer); this.client.stop(); }
}
