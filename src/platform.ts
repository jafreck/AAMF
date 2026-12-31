import { posix, resolve, win32 } from 'node:path';
import type { ConfinementCheckResult, Sandbox } from '@cadre-dev/framework/sandbox';

export const DEFAULT_IO_CONCURRENCY = 32;

export function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

export function nullDevice(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null';
}

export function preservesPosixMode(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32';
}

export function normalizeComparablePath(value: string, platform: NodeJS.Platform = process.platform): string {
  const pathApi = platform === 'win32' ? win32 : posix;
  const normalized = platform === process.platform ? resolve(value) : pathApi.resolve(value);
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

const verifiedConfinement = new Map<string, Promise<ConfinementCheckResult>>();

export function verifyConfinement(
  sandbox: Pick<Sandbox, 'verify'>,
  keyDir: string,
  scopeKey = '',
): Promise<ConfinementCheckResult> {
  const key = `${normalizeComparablePath(keyDir)}\0${scopeKey}`;
  const cached = verifiedConfinement.get(key);
  if (cached) return cached;
  const check = sandbox.verify().then(result => {
    if (!result.confined || !result.ok) {
      verifiedConfinement.delete(key);
      throw new Error('OS confinement is required');
    }
    return result;
  }, error => {
    verifiedConfinement.delete(key);
    throw error;
  });
  verifiedConfinement.set(key, check);
  return check;
}

export async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (!items.length) return;
  const limit = Math.max(1, Math.min(Number.isFinite(concurrency) ? Math.trunc(concurrency) : items.length, items.length));
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;
  const lanes = Array.from({ length: limit }, async () => {
    while (!failed) {
      try {
        controller.signal.throwIfAborted();
        const index = nextIndex++;
        if (index >= items.length) return;
        await worker(items[index]!, controller.signal);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
          controller.abort(error);
        }
        return;
      }
    }
  });
  try {
    await Promise.all(lanes);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  if (failed) throw firstError;
}

export async function traverseBounded<T>(
  initial: readonly T[],
  concurrency: number,
  worker: (item: T, enqueue: (next: T) => void, signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  let frontier: readonly T[] = initial;
  while (frontier.length) {
    const next: T[] = [];
    await runBounded(frontier, concurrency, (item, laneSignal) => worker(item, value => {
      next.push(value);
    }, laneSignal), signal);
    frontier = next;
  }
}
