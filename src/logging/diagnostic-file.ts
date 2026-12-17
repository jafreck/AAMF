import { constants } from 'node:fs';
import { mkdir, open, realpath, rename, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DiagnosticRecordSchema, type DiagnosticCorrelation, type LogEntry } from './events.js';

export const DIAGNOSTIC_SEGMENT_BYTES = 2 * 1024 * 1024;
export const DIAGNOSTIC_CLOSED_SEGMENTS = 3;
export const DIAGNOSTIC_SEARCH_BYTES = 512 * 1024;
const MAX_QUEUED_BYTES = 512 * 1024;
const MAX_RECORD_BYTES = 64 * 1024;
const SECRET_KEY = /^(?:authorization|password|accessToken|refreshToken|apiKey|secret|cookie)$/i;

function redactDiagnostic(key: string, value: unknown): unknown {
  if (SECRET_KEY.test(key)) return '[redacted]';
  return typeof value === 'string'
    ? value.replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [redacted]')
    : value;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function segmentPath(dir: string, segment: number): string {
  return join(dir, segment === 0 ? 'migration.log' : `migration.log.${segment}`);
}

export async function readFileTail(path: string, maxBytes: number): Promise<{ buffer: Buffer; truncated: boolean }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error('Evidence is not a regular file');
    const start = Math.max(0, info.size - maxBytes);
    const buffer = Buffer.alloc(info.size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    return { buffer: buffer.subarray(0, bytesRead), truncated: start > 0 };
  } finally {
    await file.close();
  }
}

export async function readContainedEvidence(rootDir: string, locator: string, maxBytes: number): Promise<{ buffer: Buffer; truncated: boolean }> {
  const root = await realpath(rootDir);
  const within = (path: string) => {
    const sub = relative(root, path);
    return sub !== '' && sub !== '..' && !sub.startsWith(`..${sep}`) && !isAbsolute(sub);
  };
  if (isAbsolute(locator) || !within(resolve(root, locator))) throw new Error('Evidence locator is not contained in the run directory');
  const canonical = await realpath(resolve(root, locator));
  if (!within(canonical)) throw new Error('Evidence resolves outside the run directory');
  return readFileTail(canonical, maxBytes);
}
export class DiagnosticFileWriter {
  private queue = Promise.resolve();
  private bytes?: number;
  private queuedBytes = 0;
  private dropped = 0;
  private failed = false;

  constructor(
    private readonly directory: string,
    private readonly reportError: (message: string) => void,
  ) {}

  append(record: LogEntry): void {
    if (this.failed) return;
    let line: string;
    try {
      line = JSON.stringify(record, redactDiagnostic) + '\n';
    } catch (error) {
      this.reportError(`Cannot serialize migration diagnostic: ${String(error)}`);
      return;
    }
    const bytes = Buffer.byteLength(line);
    if (bytes > MAX_RECORD_BYTES || this.queuedBytes + bytes > MAX_QUEUED_BYTES) {
      this.dropped += 1;
      if (this.dropped === 1) this.reportError('Migration diagnostic dropped: record or queue byte limit exceeded');
      return;
    }
    this.queuedBytes += bytes;
    this.queue = this.queue.then(async () => {
      try {
        if (!this.failed) await this.write(line, bytes);
      } catch (error) {
        this.failed = true;
        this.reportError(`Migration diagnostic writer disabled: ${String(error)}`);
      } finally {
        this.queuedBytes -= bytes;
      }
    });
  }

  async flush(): Promise<void> {
    await this.queue;
    if (this.dropped > 1) this.reportError(`Migration diagnostic writer dropped ${this.dropped} records`);
    this.dropped = 0;
  }

  private async write(line: string, bytes: number): Promise<void> {
    const active = segmentPath(this.directory, 0);
    if (this.bytes === undefined) {
      await mkdir(this.directory, { recursive: true });
      this.bytes = await stat(active).then(info => info.size, error => {
        if (isMissing(error)) return 0;
        throw error;
      });
      if (this.bytes > 0) {
        const tail = await readFileTail(active, 1);
        if (tail.buffer[0] !== 10) this.bytes = DIAGNOSTIC_SEGMENT_BYTES;
      }
    }
    if (this.bytes + bytes > DIAGNOSTIC_SEGMENT_BYTES) {
      for (let segment = DIAGNOSTIC_CLOSED_SEGMENTS; segment > 0; segment--) {
        try {
          await rename(segmentPath(this.directory, segment - 1), segmentPath(this.directory, segment));
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }
      this.bytes = 0;
    }
    const file = await open(active, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try {
      await file.writeFile(line, 'utf8');
    } finally {
      await file.close();
    }
    this.bytes += bytes;
  }
}

export interface DiagnosticTail {
  readonly state: 'available' | 'absent' | 'unreadable';
  readonly records: readonly LogEntry[];
  readonly bytesRead: number;
  readonly byteLimit: number;
  readonly completeWithinRetention: boolean;
  readonly retentionBytes: number;
  readonly error?: string;
}

export async function readDiagnosticTail(
  directory: string,
  filter: Readonly<DiagnosticCorrelation> = {},
): Promise<DiagnosticTail> {
  const records: LogEntry[] = [];
  let bytesRead = 0;
  let completeWithinRetention = true;
  let foundSegment = false;
  const limits = {
    byteLimit: DIAGNOSTIC_SEARCH_BYTES,
    retentionBytes: DIAGNOSTIC_SEGMENT_BYTES * (DIAGNOSTIC_CLOSED_SEGMENTS + 1),
  };
  try {
    for (let segment = 0; segment <= DIAGNOSTIC_CLOSED_SEGMENTS; segment++) {
      const remaining = DIAGNOSTIC_SEARCH_BYTES - bytesRead;
      if (remaining === 0) {
        completeWithinRetention = false;
        break;
      }
      let tail;
      try {
        tail = await readFileTail(segmentPath(directory, segment), remaining);
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      foundSegment = true;
      bytesRead += tail.buffer.length;
      const lines = tail.buffer.toString('utf8').split('\n');
      if (lines.pop() !== '') completeWithinRetention = false;
      if (tail.truncated) {
        lines.shift();
        completeWithinRetention = false;
      }
      for (const line of lines.reverse()) {
        try {
          const checked = DiagnosticRecordSchema.safeParse(JSON.parse(line));
          if (!checked.success) {
            completeWithinRetention = false;
            continue;
          }
          if (Object.entries(filter).every(([key, value]) => Object.hasOwn(checked.data, key)
            && Reflect.get(checked.data, key) === value)) records.push(checked.data);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          completeWithinRetention = false;
        }
      }
    }
  } catch (error) {
    return { ...limits, state: 'unreadable', records, bytesRead, completeWithinRetention: false, error: String(error) };
  }
  return { ...limits, state: foundSegment ? 'available' : 'absent', records, bytesRead, completeWithinRetention };
}
