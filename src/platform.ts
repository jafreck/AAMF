import { accessSync, constants, statSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join, posix, resolve, sep, win32 } from 'node:path';
import type { ConfinementCheckResult, Sandbox } from '@cadre-dev/framework/sandbox';

export const DEFAULT_IO_CONCURRENCY = 32;

const REFLINK_UNSUPPORTED_CODES = new Set([
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EXDEV',
  'EINVAL',
  'EPERM',
  'ENOTTY',
]);

export function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

export function nullDevice(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null';
}

export function preservesPosixMode(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32';
}

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== 'win32') return env[key];
  const target = key.toLowerCase();
  for (const [entryKey, value] of Object.entries(env)) {
    if (entryKey.toLowerCase() === target && value !== undefined) return value;
  }
  return undefined;
}

function executableExtensions(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'win32') return [''];
  const configured = (envValue(env, 'PATHEXT', platform) ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map(ext => ext.trim())
    .filter(Boolean);
  return [...configured, ''];
}

export function resolveExecutable(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathApi = platform === 'win32' ? win32 : posix;
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const hasExt = platform === 'win32' && pathApi.extname(name) !== '';
  const exts = hasExt ? ['', ...executableExtensions(env, platform)] : executableExtensions(env, platform);
  const pathEnv = envValue(env, 'PATH', platform) ?? '';
  const bases = pathApi.isAbsolute(name)
    ? [name]
    : pathEnv
        .split(pathDelimiter)
        .filter(dir => dir && pathApi.isAbsolute(dir))
        .map(dir => join(dir, name));
  const mode = platform === 'win32' ? constants.R_OK : constants.X_OK;
  for (const base of bases) {
    for (const ext of exts) {
      const candidate = `${base}${ext}`;
      try {
        accessSync(candidate, mode);
        if (statSync(candidate).isFile()) return candidate;
      } catch (error) {
        const code = errorCode(error);
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') throw error;
      }
    }
  }
  return null;
}

export function toPosixPath(value: string): string {
  return value.split(sep).join('/').replaceAll('\\', '/');
}

export function normalizeComparablePath(value: string, platform: NodeJS.Platform = process.platform): string {
  const pathApi = platform === 'win32' ? win32 : posix;
  const normalized = platform === process.platform ? resolve(value) : pathApi.resolve(value);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function containsPath(parent: string, child: string, platform: NodeJS.Platform = process.platform): boolean {
  const separator = platform === 'win32' ? win32.sep : posix.sep;
  const root = normalizeComparablePath(parent, platform);
  const target = normalizeComparablePath(child, platform);
  return root === target || target.startsWith(root.endsWith(separator) ? root : root + separator);
}

const verifiedConfinement = new Map<string, Promise<ConfinementCheckResult>>();

export function verifyConfinement(
  sandbox: Pick<Sandbox, 'verify'>,
  keyDir: string,
): Promise<ConfinementCheckResult> {
  const key = normalizeComparablePath(keyDir);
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
  const limit = Math.max(1, Math.min(concurrency, items.length));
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

export async function runBoundedQueue<T>(
  initial: readonly T[],
  concurrency: number,
  worker: (item: T, enqueue: (next: T) => void, signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (!initial.length) return;
  const queue: T[] = [...initial];
  let head = 0;
  let active = 0;
  let failed = false;
  let firstError: unknown;
  const controller = new AbortController();
  const waiters: Array<() => void> = [];
  const wakeAll = () => {
    while (waiters.length) waiters.pop()!();
  };
  const onAbort = () => {
    controller.abort(signal?.reason);
    wakeAll();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const enqueue = (next: T) => {
    if (failed || controller.signal.aborted) return;
    queue.push(next);
    const waiter = waiters.pop();
    if (waiter) waiter();
  };
  const limit = Math.max(1, concurrency);
  const lanes = Array.from({ length: limit }, async () => {
    for (;;) {
      if (failed) return;
      if (controller.signal.aborted) {
        if (!failed) {
          failed = true;
          firstError = controller.signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        wakeAll();
        return;
      }
      if (head >= queue.length) {
        if (active === 0) {
          wakeAll();
          return;
        }
        await new Promise<void>(resolveWaiter => {
          waiters.push(resolveWaiter);
        });
        continue;
      }
      const item = queue[head++]!;
      active += 1;
      try {
        controller.signal.throwIfAborted();
        await worker(item, enqueue, controller.signal);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
          controller.abort(error);
        }
        wakeAll();
        return;
      } finally {
        active -= 1;
        if (active === 0 && head >= queue.length) wakeAll();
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

export async function ensureDirectories(
  dirs: Iterable<string>,
  mode = 0o700,
  signal?: AbortSignal,
  concurrency = DEFAULT_IO_CONCURRENCY,
): Promise<void> {
  signal?.throwIfAborted();
  const unique = [...new Set(dirs)];
  if (!unique.length) return;
  const sorted = unique.sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  const leaves: string[] = [];
  const covered = new Set<string>();
  for (const dir of sorted) {
    if (covered.has(dir)) continue;
    leaves.push(dir);
    let current = dir;
    while (!covered.has(current)) {
      covered.add(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  await runBounded(leaves, concurrency, async (dir, laneSignal) => {
    laneSignal.throwIfAborted();
    await mkdir(dir, { recursive: true, mode });
  }, signal);
}

export interface FileStager {
  tryReflink(src: string, dest: string, mode?: number, signal?: AbortSignal): Promise<boolean>;
  stage(src: string, dest: string, mode?: number, signal?: AbortSignal): Promise<'reflink' | 'copy'>;
}

export interface FileStagerOps {
  readonly copyFile?: typeof copyFile;
  readonly chmod?: typeof chmod;
}

export function createFileStager(ops: FileStagerOps = {}): FileStager {
  const copyFileFn = ops.copyFile ?? copyFile;
  const chmodFn = ops.chmod ?? chmod;
  let canReflink = true;

  async function applyMode(dest: string, mode: number | undefined, signal?: AbortSignal): Promise<void> {
    if (mode !== undefined && preservesPosixMode()) {
      signal?.throwIfAborted();
      await chmodFn(dest, mode);
    }
  }

  async function tryReflink(
    src: string,
    dest: string,
    mode?: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    if (!canReflink) return false;
    try {
      await copyFileFn(src, dest, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL);
    } catch (error) {
      const code = errorCode(error);
      if (!code || !REFLINK_UNSUPPORTED_CODES.has(code)) throw error;
      canReflink = false;
      return false;
    }
    await applyMode(dest, mode, signal);
    return true;
  }

  return {
    tryReflink,
    async stage(src, dest, mode, signal) {
      if (await tryReflink(src, dest, mode, signal)) return 'reflink';
      signal?.throwIfAborted();
      await copyFileFn(src, dest, constants.COPYFILE_EXCL);
      await applyMode(dest, mode, signal);
      return 'copy';
    },
  };
}

async function prepareTree(root: string, includeFiles: boolean): Promise<void> {
  await runBoundedQueue([root], DEFAULT_IO_CONCURRENCY, async (current, enqueue) => {
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    if (info.isSymbolicLink()) return;
    if (!info.isDirectory()) {
      if (includeFiles && info.isFile() && (info.mode & 0o200) === 0) {
        try {
          await chmod(current, info.mode | 0o200);
        } catch (error) {
          if (errorCode(error) !== 'ENOENT') throw error;
        }
      }
      return;
    }
    if ((info.mode & 0o700) !== 0o700) {
      try {
        await chmod(current, 0o700);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return;
        throw error;
      }
    }
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (includeFiles || entry.isDirectory()) enqueue(join(current, entry.name));
    }
  });
}

export async function makeWritableRecursive(root: string): Promise<void> {
  await prepareTree(root, true);
}

export async function removeTree(root: string): Promise<void> {
  await prepareTree(root, !preservesPosixMode());
  await rm(root, { recursive: true, force: true });
}
