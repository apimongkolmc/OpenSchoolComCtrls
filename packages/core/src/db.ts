import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS: string[] = [
  `CREATE TABLE users (
     id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
     role TEXT NOT NULL, display_name TEXT NOT NULL, created_at TEXT NOT NULL);
   CREATE TABLE classrooms (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL);
   CREATE TABLE devices (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, secret_hash TEXT NOT NULL,
     classroom_id INTEGER REFERENCES classrooms(id), inventory TEXT, last_seen TEXT, created_at TEXT NOT NULL);
   CREATE TABLE enrollment_tokens (
     token_hash TEXT PRIMARY KEY, role TEXT NOT NULL, classroom_id INTEGER, expires_at TEXT NOT NULL, used_at TEXT);
   CREATE TABLE audit_log (
     id INTEGER PRIMARY KEY, ts TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT);`,
  `ALTER TABLE devices ADD COLUMN grp TEXT;
   ALTER TABLE devices ADD COLUMN software TEXT;
   CREATE TABLE quizzes (id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, questions TEXT NOT NULL, created_at TEXT NOT NULL, closed INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE quiz_responses (quiz_id TEXT NOT NULL, device_id TEXT NOT NULL, device_name TEXT NOT NULL, answers TEXT NOT NULL, submitted_at TEXT NOT NULL, PRIMARY KEY (quiz_id, device_id));
   CREATE TABLE attendance (date TEXT NOT NULL, device_id TEXT NOT NULL, device_name TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, PRIMARY KEY (date, device_id));
   CREATE TABLE rewards (id INTEGER PRIMARY KEY, device_id TEXT NOT NULL, points INTEGER NOT NULL, reason TEXT, by_actor TEXT NOT NULL, ts TEXT NOT NULL);
   CREATE TABLE journal (id INTEGER PRIMARY KEY, device_id TEXT NOT NULL, text TEXT NOT NULL, ts TEXT NOT NULL);
   CREATE TABLE lessons (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
   CREATE TABLE policies (classroom TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL);`,
];

/** SQLite wrapper with ordered, versioned migrations (PRAGMA user_version). */
export class Database {
  readonly raw: DatabaseSync;
  constructor(path: string) {
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.#migrate();
  }
  #migrate() {
    const row = this.raw.prepare('PRAGMA user_version').get() as { user_version: number };
    for (let v = row.user_version; v < MIGRATIONS.length; v++) {
      this.raw.exec('BEGIN');
      try {
        this.raw.exec(MIGRATIONS[v]!);
        this.raw.exec(`PRAGMA user_version = ${v + 1}`);
        this.raw.exec('COMMIT');
      } catch (e) { this.raw.exec('ROLLBACK'); throw e; }
    }
  }
  get<T>(sql: string, ...p: any[]): T | undefined { return this.raw.prepare(sql).get(...p) as T | undefined; }
  all<T>(sql: string, ...p: any[]): T[] { return this.raw.prepare(sql).all(...p) as T[]; }
  run(sql: string, ...p: any[]) { return this.raw.prepare(sql).run(...p); }
  close() { this.raw.close(); }

  audit(actor: string, action: string, detail?: unknown) {
    this.run('INSERT INTO audit_log (ts, actor, action, detail) VALUES (?,?,?,?)',
      new Date().toISOString(), actor, action, detail === undefined ? null : JSON.stringify(detail));
  }
  /** Configurable data retention: delete audit entries older than `days`. */
  purgeAudit(days: number): number {
    const cutoff = new Date(Date.now() - days * 864e5).toISOString();
    return Number(this.run('DELETE FROM audit_log WHERE ts < ?', cutoff).changes);
  }
}
