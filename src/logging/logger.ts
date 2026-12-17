import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import chalk from 'chalk';
import { format } from 'date-fns';
import type { LogLevel, LogEntry } from './events.js';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const LEVEL_COLOR: Record<LogLevel, (s: string) => string> = {
  debug: chalk.gray,
  info: chalk.blue,
  warn: chalk.yellow,
  error: chalk.red,
};

export interface LoggerOptions {
  logDir: string;
  level: LogLevel;
  console: boolean;
}

interface LoggerWriteState {
  chain: Promise<void>;
}

export class Logger {
  private readonly logDir: string;
  private readonly minLevel: number;
  private readonly consoleEnabled: boolean;
  private readonly source: string;
  private dirReady = false;

  /**
   * Write queue — serializes appendFile calls so they never interleave
   * and tracks pending writes so they can be awaited on shutdown.
   */
  private readonly writeState: LoggerWriteState;

  constructor(opts: LoggerOptions);
  constructor(parent: Logger, source: string);
  constructor(optsOrParent: LoggerOptions | Logger, source?: string) {
    if (optsOrParent instanceof Logger) {
      // child constructor
      this.logDir = optsOrParent.logDir;
      this.minLevel = optsOrParent.minLevel;
      this.consoleEnabled = optsOrParent.consoleEnabled;
      this.dirReady = optsOrParent.dirReady;
      this.source = source!;
      // Share the write state with parent so all children serialize through one queue.
      this.writeState = optsOrParent.writeState;
    } else {
      this.logDir = optsOrParent.logDir;
      this.minLevel = LEVEL_PRIORITY[optsOrParent.level];
      this.consoleEnabled = optsOrParent.console;
      this.source = 'runtime';
      this.writeState = { chain: Promise.resolve() };
    }
  }

  /* ── level helpers ───────────────────────────────────────── */

  debug(message: string, data?: Record<string, unknown>): void {
    this.log('debug', message, data);
  }

  info(message: string, data?: Record<string, unknown>): void {
    this.log('info', message, data);
  }

  warn(message: string, data?: Record<string, unknown>): void {
    this.log('warn', message, data);
  }

  error(message: string, data?: Record<string, unknown>): void {
    this.log('error', message, data);
  }

  /* ── child logger ────────────────────────────────────────── */

  child(source: string): Logger {
    return new Logger(this, source);
  }

  /* ── agent log file ──────────────────────────────────────── */

  async writeAgentLog(agent: string, taskId: string, content: string, invocationId?: string): Promise<void> {
    await this.ensureLogDir();
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = invocationId
      ? `${agent}-${taskId}-${invocationId}-${ts}.log`
      : `${agent}-${taskId}-${ts}.log`;
    await writeFile(join(this.logDir, filename), content, 'utf-8');
  }

  /* ── internals ───────────────────────────────────────────── */

  private log(level: LogLevel, message: string, data?: Record<string, unknown>): void {
    if (LEVEL_PRIORITY[level] < this.minLevel) return;

    const now = new Date();
    const entry: LogEntry = {
      timestamp: now.toISOString(),
      level,
      source: this.source,
      message,
      ...(data !== undefined && { data }),
    };

    if (this.consoleEnabled) {
      const time = format(now, 'HH:mm:ss');
      const tag = level.toUpperCase().padEnd(5);
      const colorize = LEVEL_COLOR[level];
      const line = `${chalk.dim(`[${time}]`)} ${colorize(tag)} ${chalk.cyan(this.source)}: ${message}`;
      // eslint-disable-next-line no-console
      console.log(line);
    }

    // Queue the write — serialized through writeChain to prevent interleaving
    this.writeState.chain = this.writeState.chain
      .then(() => this.appendEntry(entry))
      .catch(() => {/* best-effort: swallow write errors to keep the chain alive */});
  }

  /** Await all pending log writes. Call during graceful shutdown. */
  async flush(): Promise<void> {
    await this.writeState.chain;
  }

  private async appendEntry(entry: LogEntry): Promise<void> {
    await this.ensureLogDir();
    const line = JSON.stringify(entry) + '\n';
    await appendFile(join(this.logDir, 'migration.log'), line, 'utf-8');
  }

  private async ensureLogDir(): Promise<void> {
    if (this.dirReady) return;
    await mkdir(this.logDir, { recursive: true });
    this.dirReady = true;
  }
}
