import { open, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export type EvidenceState = 'available' | 'absent' | 'unavailable' | 'unreadable' | 'not-included';
export type EvidenceLocator = { kind: 'diagnostic' | 'transcript' | 'artifact'; path: string; included?: boolean };
export interface EvidenceOptions { limit?: number; offline?: boolean }
export type EvidenceResult<T = string> = { state: EvidenceState; value?: T; bytes?: number; truncated?: boolean; reason?: string };
export interface EvidenceReader {
  read(locator: EvidenceLocator | undefined, options?: EvidenceOptions): Promise<EvidenceResult>;
}

export const evidenceLimit = 32 * 1024;

function failure(error: unknown): EvidenceState {
  return error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT' ? 'absent' : 'unreadable';
}

function within(root: string, file: string) {
  const path = relative(root, file);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export function fileEvidenceReader(root: string): EvidenceReader {
  return {
    async read(locator, options = {}) {
      if (!locator) return { state: 'unavailable' };
      if (locator.included === false || (options.offline && locator.kind === 'transcript')) return { state: 'not-included' };
      const limit = options.limit ?? evidenceLimit;
      if (!Number.isInteger(limit) || limit < 1 || limit > evidenceLimit) throw new Error('Invalid evidence limit');
      try {
        const file = resolve(root, locator.path);
        if (!within(root, file)) return { state: 'unreadable' };
        const actual = await realpath(file);
        if (!within(await realpath(root), actual)) return { state: 'unreadable' };
        const metadata = await stat(actual);
        if (!metadata.isFile()) return { state: 'unreadable' };
        const handle = await open(actual, 'r');
        try {
          const data = Buffer.alloc(limit + 1);
          let bytes = 0;
          while (bytes < data.length) {
            const part = await handle.read(data, bytes, data.length - bytes, bytes);
            if (!part.bytesRead) break;
            bytes += part.bytesRead;
          }
          const truncated = bytes > limit;
          const value = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true })
            .decode(data.subarray(0, Math.min(bytes, limit)), { stream: truncated });
          return { state: 'available', value, bytes: Buffer.byteLength(value), truncated };
        } finally {
          await handle.close();
        }
      } catch (error) {
        return { state: failure(error) };
      }
    },
  };
}

export const observationsEvidence = (file: string) => fileEvidenceReader(dirname(resolve(file)));
