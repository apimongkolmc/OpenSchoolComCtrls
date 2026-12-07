import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LoggerOptions {
  level?: Level;
  file?: string;
  console?: boolean;
  component?: string;
}

/** Structured JSON-lines logger. Never log secrets. */
export class Logger {
  #opts: Required<Omit<LoggerOptions, 'file'>> & { file?: string };
  constructor(opts: LoggerOptions = {}) {
    this.#opts = { level: opts.level ?? 'info', console: opts.console ?? true, component: opts.component ?? 'app', file: opts.file };
    if (this.#opts.file) mkdirSync(dirname(this.#opts.file), { recursive: true });
  }
  child(component: string): Logger {
    return new Logger({ ...this.#opts, component });
  }
  #write(level: Level, msg: string, fields?: Record<string, unknown>) {
    if (ORDER[level] < ORDER[this.#opts.level]) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level, component: this.#opts.component, msg, ...fields });
    if (this.#opts.console) (level === 'error' ? process.stderr : process.stdout).write(line + '\n');
    if (this.#opts.file) appendFileSync(this.#opts.file, line + '\n');
  }
  debug(m: string, f?: Record<string, unknown>) { this.#write('debug', m, f); }
  info(m: string, f?: Record<string, unknown>) { this.#write('info', m, f); }
  warn(m: string, f?: Record<string, unknown>) { this.#write('warn', m, f); }
  error(m: string, f?: Record<string, unknown>) { this.#write('error', m, f); }
}
