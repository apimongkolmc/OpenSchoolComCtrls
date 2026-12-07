import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type AppName = 'tutor' | 'student' | 'technician';

/** Per-user data directory (override with OSCC_DATA_DIR). */
export function dataDir(app: AppName): string {
  const base = process.env.OSCC_DATA_DIR ?? join(homedir(), '.openschoolcomctrls');
  const dir = join(base, app);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Load JSON config merged over defaults, then OSCC_<KEY> env overrides
 * (string/number/boolean only). Writes defaults on first run.
 */
export function loadConfig<T extends Record<string, string | number | boolean>>(app: AppName, defaults: T, dir = dataDir(app)): T {
  const file = join(dir, 'config.json');
  let fromFile: Partial<T> = {};
  if (existsSync(file)) {
    try { fromFile = JSON.parse(readFileSync(file, 'utf8')); }
    catch (e) { throw new Error(`Invalid config file ${file}: ${(e as Error).message}`); }
  } else {
    writeFileSync(file, JSON.stringify(defaults, null, 2));
  }
  const out: Record<string, unknown> = { ...defaults, ...fromFile };
  for (const key of Object.keys(defaults)) {
    const env = process.env[`OSCC_${key.toUpperCase()}`];
    if (env === undefined) continue;
    const t = typeof defaults[key];
    out[key] = t === 'number' ? Number(env) : t === 'boolean' ? env === 'true' : env;
    if (t === 'number' && Number.isNaN(out[key])) throw new Error(`OSCC_${key.toUpperCase()} must be a number`);
  }
  return out as T;
}
