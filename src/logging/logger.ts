import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import chalk from 'chalk';
import { format } from 'date-fns';
import { DiagnosticFileWriter } from './diagnostic-file.js';
import type { DiagnosticCorrelation, LogLevel } from './events.js';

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
  fileLevel?: LogLevel;
}

interface LoggerWriteState {
  sink?: {
    readonly writer: DiagnosticFileWriter;
    readonly correlation: () => DiagnosticCorrelation;
  };
}

export class Logger {
  private readonly logDir: string;
  private readonly minLevel: number;
  private readonly fileLevel: number;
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
      this.fileLevel = optsOrParent.fileLevel;
      this.consoleEnabled = optsOrParent.consoleEnabled;
      this.dirReady = optsOrParent.dirReady;
      this.source = source!;
      // Share the write state with parent so all children serialize through one queue.
      this.writeState = optsOrParent.writeState;
    } else {
      this.logDir = optsOrParent.logDir;
      this.minLevel = LEVEL_PRIORITY[optsOrParent.level];
      this.fileLevel = LEVEL_PRIORITY[optsOrParent.fileLevel ?? 'debug'];
      this.consoleEnabled = optsOrParent.console;
      this.source = 'runtime';
      this.writeState = {};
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

  ownRunDiagnostics(logDir: string, correlation: () => DiagnosticCorrelation): () => Promise<void> {
    if (this.writeState.sink) throw new Error('Logger already has a run diagnostic owner');
    const writer = new DiagnosticFileWriter(logDir, message => process.stderr.write(`${message}\n`));
    const sink = { writer, correlation };
    this.writeState.sink = sink;
    return async () => {
      if (this.writeState.sink !== sink) return;
      this.writeState.sink = undefined;
      await writer.flush();
    };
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
    const now = new Date();

    if (this.consoleEnabled && LEVEL_PRIORITY[level] >= this.minLevel) {
      const time = format(now, 'HH:mm:ss');
      const tag = level.toUpperCase().padEnd(5);
      const colorize = LEVEL_COLOR[level];
      const line = `${chalk.dim(`[${time}]`)} ${colorize(tag)} ${chalk.cyan(this.source)}: ${message}`;
      // eslint-disable-next-line no-console
      console.log(line);
    }

    const sink = this.writeState.sink;
    if (sink && LEVEL_PRIORITY[level] >= this.fileLevel) {
      try {
        sink.writer.append({
          ...sink.correlation(),
          version: 1,
          timestamp: now.toISOString(),
          level,
          source: this.source,
          message,
          ...(data !== undefined && { data }),
        });
      } catch (error) {
        process.stderr.write(`Could not record migration diagnostic: ${String(error)}\n`);
      }
    }
  }

  /** Await all pending log writes. Call during graceful shutdown. */
  async flush(): Promise<void> {
    await this.writeState.sink?.writer.flush();
  }

  private async ensureLogDir(): Promise<void> {
    if (this.dirReady) return;
    await mkdir(this.logDir, { recursive: true });
    this.dirReady = true;
  }
}
