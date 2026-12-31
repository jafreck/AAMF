import { randomBytes } from 'node:crypto';
import {
  accessSync,
  constants,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, resolve, sep, win32 } from 'node:path';
import { DEFAULT_IO_CONCURRENCY, runBounded, traverseBounded } from './concurrency.ts';
import { errorCode, preservesPosixMode } from './platform.ts';

const UNRESOLVABLE_PATH_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

interface CanonicalPathOptions {
  readonly allowUnresolvable?: boolean;
}

interface AtomicWriteOptions {
  readonly mode?: number;
  readonly signal?: AbortSignal;
}

interface WithTempDirOptions {
  readonly onCleanupError?: (dir: string, error: unknown) => void;
}

export interface BoundedPreview {
  readonly bytes: Buffer;
  readonly truncated: boolean;
}

export class PathConfinementError extends Error {
  readonly code: 'INVALID_PATH' | 'ESCAPE' | 'NOT_REGULAR_FILE';

  constructor(code: 'INVALID_PATH' | 'ESCAPE' | 'NOT_REGULAR_FILE', message: string) {
    super(message);
    this.name = 'PathConfinementError';
    this.code = code;
  }
}

function isMissingPathError(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

export function toPosixPath(value: string): string {
  return value.split(sep).join('/').replaceAll('\\', '/');
}

export function normalizeComparablePath(value: string, platform: NodeJS.Platform = process.platform): string {
  const pathApi = platform === 'win32' ? win32 : posix;
  const normalized = platform === process.platform ? resolve(value) : pathApi.resolve(value);
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

export function containsPath(parent: string, child: string, platform: NodeJS.Platform = process.platform): boolean {
  const separator = platform === 'win32' ? win32.sep : posix.sep;
  const root = normalizeComparablePath(parent, platform);
  const target = normalizeComparablePath(child, platform);
  return root === target || target.startsWith(root.endsWith(separator) ? root : root + separator);
}

export function fsPathsOverlap(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return containsPath(a, b, platform) || containsPath(b, a, platform);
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

export async function realpathIfPresent(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

export async function statIfPresent(target: string): Promise<Stats | undefined> {
  try {
    return await stat(target);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

export function statIfPresentSync(target: string): Stats | undefined {
  try {
    return statSync(target);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

export async function lstatIfPresent(target: string): Promise<Stats | undefined> {
  try {
    return await lstat(target);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

export function lstatIfPresentSync(target: string): Stats | undefined {
  try {
    return lstatSync(target);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

export function isExistingFileSync(target: string): boolean {
  return statIfPresentSync(target)?.isFile() ?? false;
}

export function isExistingDirSync(target: string): boolean {
  return statIfPresentSync(target)?.isDirectory() ?? false;
}

export async function resolveCanonicalPath(
  target: string,
  options: CanonicalPathOptions = {},
): Promise<string> {
  const tail: string[] = [];
  let current = resolve(target);
  for (;;) {
    try {
      const canonical = await realpath(current);
      return tail.length ? join(canonical, ...tail) : canonical;
    } catch (error) {
      const code = errorCode(error);
      const parent = dirname(current);
      if (parent === current) {
        if (options.allowUnresolvable && code && UNRESOLVABLE_PATH_CODES.has(code)) {
          return tail.length ? join(current, ...tail) : current;
        }
        throw error;
      }
      if (code === 'ENOENT') {
        const entry = await lstatIfPresent(current);
        if (entry && !options.allowUnresolvable) throw error;
        tail.unshift(basename(current));
        current = parent;
        continue;
      }
      if (options.allowUnresolvable && code && UNRESOLVABLE_PATH_CODES.has(code)) {
        tail.unshift(basename(current));
        current = parent;
        continue;
      }
      throw error;
    }
  }
}

export function resolveCanonicalPathSync(
  target: string,
  options: CanonicalPathOptions = {},
): string {
  const tail: string[] = [];
  let current = resolve(target);
  for (;;) {
    try {
      const canonical = realpathSync(current);
      return tail.length ? join(canonical, ...tail) : canonical;
    } catch (error) {
      const code = errorCode(error);
      const parent = dirname(current);
      if (parent === current) {
        if (options.allowUnresolvable && code && UNRESOLVABLE_PATH_CODES.has(code)) {
          return tail.length ? join(current, ...tail) : current;
        }
        throw error;
      }
      if (code === 'ENOENT') {
        const entry = lstatIfPresentSync(current);
        if (entry && !options.allowUnresolvable) throw error;
        tail.unshift(basename(current));
        current = parent;
        continue;
      }
      if (options.allowUnresolvable && code && UNRESOLVABLE_PATH_CODES.has(code)) {
        tail.unshift(basename(current));
        current = parent;
        continue;
      }
      throw error;
    }
  }
}

export async function readdirIfPresent(dir: string, options: { readonly withFileTypes: true }): Promise<Dirent[]>;
export async function readdirIfPresent(dir: string, options?: { readonly withFileTypes?: false }): Promise<string[]>;
export async function readdirIfPresent(
  dir: string,
  options?: { readonly withFileTypes?: boolean },
): Promise<string[] | Dirent[]> {
  try {
    return options?.withFileTypes
      ? await readdir(dir, { withFileTypes: true })
      : await readdir(dir);
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
}

export async function unlinkIfPresent(target: string): Promise<void> {
  try {
    await unlink(target);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }
}

export function unlinkIfPresentSync(target: string): void {
  try {
    unlinkSync(target);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }
}

export async function readTextFileIfPresent(
  target: string,
  options?: { readonly signal?: AbortSignal },
): Promise<string | undefined> {
  try {
    return await readFile(target, { encoding: 'utf8', ...(options?.signal ? { signal: options.signal } : {}) });
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

export function readTextFileIfPresentSync(target: string): string | undefined {
  try {
    return readFileSync(target, 'utf8');
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

export async function copyFileIfPresent(src: string, dest: string): Promise<boolean> {
  try {
    await copyFile(src, dest);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

export async function ensureDirectories(
  dirs: Iterable<string>,
  mode = 0o700,
  signal?: AbortSignal,
  concurrency = DEFAULT_IO_CONCURRENCY,
): Promise<void> {
  await runBounded([...new Set(dirs)], concurrency, async (dir, laneSignal) => {
    laneSignal.throwIfAborted();
    await mkdir(dir, { recursive: true, mode });
  }, signal);
}

export async function createTempDir(parentDir: string, prefix: string): Promise<string> {
  await mkdir(parentDir, { recursive: true, mode: 0o700 });
  return mkdtemp(join(parentDir, prefix));
}

export async function withTempDir<T>(
  parentDir: string,
  prefix: string,
  fn: (dir: string) => Promise<T>,
  options: WithTempDirOptions = {},
): Promise<T> {
  const dir = await createTempDir(parentDir, prefix);
  try {
    return await fn(dir);
  } finally {
    if (options.onCleanupError) {
      try {
        await removeTree(dir);
      } catch (error) {
        options.onCleanupError(dir, error);
      }
    } else {
      await removeTree(dir);
    }
  }
}

function stagedTempPath(target: string): string {
  return join(dirname(target), `.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
}

export async function atomicWriteFile(
  target: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const staged = stagedTempPath(target);
  const mode = options.mode ?? 0o600;
  try {
    await writeFile(staged, content, {
      flag: 'wx',
      mode,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    options.signal?.throwIfAborted();
    await rename(staged, target);
  } catch (error) {
    try {
      await unlinkIfPresent(staged);
    } catch (cleanupError) {
      process.emitWarning(`Failed to clean up staged file ${staged}: ${String(cleanupError)}`, { code: 'RAA_FS_CLEANUP' });
    }
    throw error;
  }
}

export function atomicWriteFileSync(
  target: string,
  content: string | Uint8Array,
  options: { readonly mode?: number } = {},
): void {
  const staged = stagedTempPath(target);
  const mode = options.mode ?? 0o600;
  try {
    writeFileSync(staged, content, { flag: 'wx', mode });
    renameSync(staged, target);
  } catch (error) {
    try {
      unlinkIfPresentSync(staged);
    } catch (cleanupError) {
      process.emitWarning(`Failed to clean up staged file ${staged}: ${String(cleanupError)}`, { code: 'RAA_FS_CLEANUP' });
    }
    throw error;
  }
}

async function prepareTree(root: string, includeFiles: boolean): Promise<void> {
  await traverseBounded([root], DEFAULT_IO_CONCURRENCY, async (current, enqueue) => {
    const info = await lstatIfPresent(current);
    if (!info || info.isSymbolicLink()) return;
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
    const entries = await readdirIfPresent(current, { withFileTypes: true });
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
  try {
    await rm(root, { recursive: true, force: true });
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'EACCES' && code !== 'EPERM') throw error;
    await prepareTree(root, !preservesPosixMode());
    await rm(root, { recursive: true, force: true });
  }
}

export async function openConfinedRead(root: string, relPath: string): Promise<FileHandle> {
  if (
    !relPath
    || relPath.includes('\0')
    || relPath.includes('\\')
    || isAbsolute(relPath)
    || relPath.split('/').some(part => part === '' || part === '.' || part === '..')
  ) {
    throw new PathConfinementError('INVALID_PATH', `Invalid relative path: ${relPath}`);
  }
  const canonicalRoot = await realpath(root);
  const canonicalCandidate = resolve(canonicalRoot, relPath);
  if (!containsPath(canonicalRoot, canonicalCandidate)) {
    throw new PathConfinementError('ESCAPE', `Path escapes confined root: ${relPath}`);
  }
  const canonicalFile = await realpath(canonicalCandidate);
  if (!containsPath(canonicalRoot, canonicalFile)) {
    throw new PathConfinementError('ESCAPE', `Symlink escapes confined root: ${relPath}`);
  }
  const preStat = await lstat(canonicalFile);
  if (!preStat.isFile()) {
    throw new PathConfinementError('NOT_REGULAR_FILE', `Target is not a regular file: ${relPath}`);
  }
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const nonBlock = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
  const handle = await open(canonicalFile, constants.O_RDONLY | noFollow | nonBlock);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new PathConfinementError('NOT_REGULAR_FILE', `Target is not a regular file: ${relPath}`);
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readBoundedPreview(
  root: string,
  relPath: string,
  maxBytes: number,
): Promise<BoundedPreview | null> {
  let handle: FileHandle;
  try {
    handle = await openConfinedRead(root, relPath);
  } catch (error) {
    if (error instanceof PathConfinementError) return null;
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP') return null;
    throw error;
  }
  try {
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const truncated = offset > maxBytes;
    return {
      bytes: buffer.subarray(0, truncated ? maxBytes : offset),
      truncated,
    };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return null;
    throw error;
  } finally {
    await handle.close();
  }
}
