import { randomUUID } from 'node:crypto';
import {
  accessSync,
  appendFileSync,
  constants,
  createReadStream,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
  type ReadStream,
  type Stats,
  type WriteStream,
} from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  symlink,
  unlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { cloneDirCow } from '@cadre-dev/workspace';
import { DEFAULT_IO_CONCURRENCY, runBounded, traverseBounded } from './concurrency.ts';
import { errorCode, preservesPosixMode } from './platform.ts';

const UNRESOLVABLE_PATH_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
const DEFAULT_MAX_LOG_BYTES = 128 * 1024 * 1024;

export type AccessKind = 'read' | 'read-dir' | 'write-dir';

export interface CanonicalPathOptions {
  readonly allowUnresolvable?: boolean;
}

export interface AtomicWriteOptions {
  readonly mode?: number;
  readonly signal?: AbortSignal;
}

export interface WithTempDirOptions {
  readonly mode?: number;
  readonly onCleanupError?: (dir: string, error: unknown) => void;
}

export interface ExclusiveLogStream {
  write(chunk: string): void;
  close(): Promise<void>;
}

export interface BoundedPreview {
  readonly bytes: Buffer;
  readonly truncated: boolean;
}

export interface ListedFileEntry {
  readonly path: string;
  readonly bytes: number;
}

export interface ListFilesOptions {
  readonly includeSymlinks?: boolean;
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly exclude?: (relPath: string, isDirectory: boolean) => boolean;
}

export class PathConfinementError extends Error {
  readonly code: 'INVALID_PATH' | 'ESCAPE' | 'NOT_REGULAR_FILE';

  constructor(code: 'INVALID_PATH' | 'ESCAPE' | 'NOT_REGULAR_FILE', message: string) {
    super(message);
    this.name = 'PathConfinementError';
    this.code = code;
  }
}

export function isMissingPathError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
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

export function pathsOverlap(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return containsPath(a, b, platform) || containsPath(b, a, platform);
}

export function assertNoPathOverlap(
  a: string,
  b: string,
  errorOrMessage: string | (() => Error),
  platform: NodeJS.Platform = process.platform,
): void {
  if (pathsOverlap(a, b, platform)) {
    throw typeof errorOrMessage === 'function' ? errorOrMessage() : new Error(errorOrMessage);
  }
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

export function statPath(target: string): Promise<Stats> {
  return stat(target);
}

export function lstatPath(target: string): Promise<Stats> {
  return lstat(target);
}

export function realpathPath(target: string): Promise<string> {
  return realpath(target);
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

export async function resolveExistingDirectoryAnchor(
  target: string,
): Promise<{ readonly existing: string; readonly path: string }> {
  const parts: string[] = [];
  let root = resolve(target);
  for (;;) {
    try {
      await lstat(root);
      break;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT' || root === dirname(root)) throw error;
      parts.unshift(basename(root));
      root = dirname(root);
    }
  }
  if (!(await stat(root)).isDirectory()) throw new Error(`Not a directory: ${root}`);
  const existing = await realpath(root);
  return { existing, path: join(existing, ...parts) };
}

export function readDirectory(dir: string, options: { readonly withFileTypes: true }): Promise<Dirent[]>;
export function readDirectory(dir: string, options?: { readonly withFileTypes?: false }): Promise<string[]>;
export function readDirectory(
  dir: string,
  options?: { readonly withFileTypes?: boolean },
): Promise<string[] | Dirent[]> {
  return options?.withFileTypes
    ? readdir(dir, { withFileTypes: true })
    : readdir(dir);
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

export async function ensureDir(dir: string, mode?: number): Promise<void> {
  await mkdir(dir, mode === undefined ? { recursive: true } : { recursive: true, mode });
}

export function ensureDirSync(dir: string, mode?: number): void {
  mkdirSync(dir, mode === undefined ? { recursive: true } : { recursive: true, mode });
}

export async function createDir(dir: string, mode?: number): Promise<void> {
  await mkdir(dir, mode === undefined ? undefined : { mode });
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

export async function createTempDir(parentDir: string, prefix: string, mode = 0o700): Promise<string> {
  await ensureDir(parentDir, mode);
  return mkdtemp(join(parentDir, prefix));
}

export async function withTempDir<T>(
  parentDir: string,
  prefix: string,
  fn: (dir: string) => Promise<T>,
  options: WithTempDirOptions = {},
): Promise<T> {
  const dir = await createTempDir(parentDir, prefix, options.mode ?? 0o700);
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

export async function atomicWriteFile(
  target: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const staged = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const mode = options.mode ?? 0o600;
  try {
    await writeFile(staged, content, {
      mode,
      ...(options.signal ? { signal: options.signal } : {}),
    });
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
  const staged = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const mode = options.mode ?? 0o600;
  try {
    writeFileSync(staged, content, { mode });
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

export async function promoteDir(staged: string, target: string, mode = 0o700): Promise<void> {
  await ensureDir(dirname(target), mode);
  try {
    await rename(staged, target);
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EPERM' && code !== 'EACCES') {
      throw error;
    }
    const info = await lstatIfPresent(target);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) throw error;
  }
}

export function renamePath(from: string, to: string): Promise<void> {
  return rename(from, to);
}

export function readTextFile(target: string, options?: { readonly signal?: AbortSignal }): Promise<string> {
  return readFile(target, { encoding: 'utf8', ...(options?.signal ? { signal: options.signal } : {}) });
}

export function readTextFileSync(target: string | URL): string {
  return readFileSync(target, 'utf8');
}

export async function readTextFileIfPresent(
  target: string,
  options?: { readonly signal?: AbortSignal },
): Promise<string | undefined> {
  try {
    return await readTextFile(target, options);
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

export function readBytesFile(target: string, options?: { readonly signal?: AbortSignal }): Promise<Buffer> {
  return readFile(target, options?.signal ? { signal: options.signal } : undefined);
}

export async function writeTextFile(
  target: string,
  content: string,
  options?: { readonly mode?: number; readonly signal?: AbortSignal },
): Promise<void> {
  await writeFile(target, content, {
    encoding: 'utf8',
    ...(options?.mode !== undefined ? { mode: options.mode } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
}

export async function writeBytesFile(
  target: string,
  content: Uint8Array,
  options?: { readonly mode?: number; readonly signal?: AbortSignal },
): Promise<void> {
  await writeFile(target, content, {
    ...(options?.mode !== undefined ? { mode: options.mode } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
}

export async function writeFileExclusive(
  target: string,
  content: string | Uint8Array,
  options?: { readonly mode?: number; readonly signal?: AbortSignal },
): Promise<void> {
  await writeFile(target, content, {
    flag: 'wx',
    ...(options?.mode !== undefined ? { mode: options.mode } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
}

export function appendLineSync(target: string, line: string, mode = 0o600): void {
  appendFileSync(target, `${line}\n`, { mode });
}

export async function copyFilePath(
  src: string,
  dest: string,
  options: { readonly cow?: boolean; readonly exclusive?: boolean } = {},
): Promise<void> {
  const mode = (options.cow ? constants.COPYFILE_FICLONE : 0) | (options.exclusive ? constants.COPYFILE_EXCL : 0);
  await copyFile(src, dest, mode);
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

export function chmodPath(target: string, mode: number): Promise<void> {
  return chmod(target, mode);
}

function accessModeFor(kind: AccessKind): number {
  if (kind === 'read') return constants.R_OK;
  if (kind === 'read-dir') return preservesPosixMode() ? constants.R_OK | constants.X_OK : constants.R_OK;
  return preservesPosixMode() ? constants.W_OK | constants.X_OK : constants.W_OK;
}

export function accessPath(target: string, kind: AccessKind): Promise<void> {
  return access(target, accessModeFor(kind));
}

export async function hasDiskSpace(dir: string): Promise<boolean> {
  return Boolean((await statfs(dir)).bavail);
}

export function openExclusiveWrite(target: string, mode?: number): Promise<FileHandle> {
  return open(target, 'wx', mode);
}

export function createFileReadStream(target: string): ReadStream {
  return createReadStream(target);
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

export async function assertSafeSymlink(
  entryPath: string,
  srcRoot: string,
): Promise<{ readonly target: string; readonly isDirectory: boolean }> {
  const linkTarget = await readlink(entryPath);
  if (isAbsolute(linkTarget) || (process.platform === 'win32' && /^[A-Za-z]:/.test(linkTarget))) {
    throw new Error(`Refusing to copy absolute symlink into sandbox: ${entryPath}`);
  }
  const relDir = relative(srcRoot, dirname(entryPath));
  const sepPattern = process.platform === 'win32' ? /[/\\]/ : /\//;
  let depth = relDir ? relDir.split(sepPattern).filter(Boolean).length : 0;
  for (const segment of linkTarget.split(sepPattern)) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      depth -= 1;
      if (depth < 0) {
        throw new Error(`Refusing to copy escaping symlink into sandbox: ${entryPath}`);
      }
    } else {
      depth += 1;
    }
  }
  const lexicalTarget = resolve(dirname(entryPath), linkTarget);
  if (!containsPath(srcRoot, lexicalTarget)) {
    throw new Error(`Refusing to copy escaping symlink into sandbox: ${entryPath}`);
  }
  let resolvedTarget: string;
  try {
    resolvedTarget = await realpath(entryPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      throw new Error(`Refusing to copy broken symlink into sandbox: ${entryPath}`, { cause: error });
    }
    throw error;
  }
  if (!containsPath(srcRoot, resolvedTarget)) {
    throw new Error(`Refusing to copy escaping symlink into sandbox: ${entryPath}`);
  }
  const targetStat = await lstat(resolvedTarget);
  return { target: linkTarget, isDirectory: targetStat.isDirectory() };
}

async function canonicalizeExcludePath(item: string): Promise<string> {
  const resolved = resolve(item);
  const parent = dirname(resolved);
  if (parent === resolved) return resolved;
  return join(await resolveCanonicalPath(parent, { allowUnresolvable: true }), basename(resolved));
}

async function assertSafeSymlinks(
  src: string,
  srcRoot: string,
  exclude: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  for (const entry of await readdir(src, { withFileTypes: true })) {
    signal.throwIfAborted();
    const from = join(src, entry.name);
    if (exclude.includes(from)) continue;
    if (entry.isSymbolicLink()) await assertSafeSymlink(from, srcRoot);
    else if (entry.isDirectory()) await assertSafeSymlinks(from, srcRoot, exclude, signal);
  }
}

export function cloneDirectoryCow(src: string, dest: string): Promise<boolean> {
  return cloneDirCow(src, dest, { fallbackToCopy: true });
}

export async function cloneDirectory(
  src: string,
  dest: string,
  exclude: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  const canonicalSrc = await realpath(src);
  const canonicalExclude = await Promise.all(exclude.map(canonicalizeExcludePath));

  async function walk(currentSrc: string, currentDest: string): Promise<void> {
    for (const entry of await readdir(currentSrc, { withFileTypes: true })) {
      signal.throwIfAborted();
      const from = join(currentSrc, entry.name);
      const to = join(currentDest, entry.name);
      if (canonicalExclude.includes(from)) continue;
      if (entry.isSymbolicLink()) {
        const link = await assertSafeSymlink(from, canonicalSrc);
        if (process.platform === 'win32') {
          await symlink(link.target, to, link.isDirectory ? 'dir' : 'file');
        } else {
          await symlink(link.target, to);
        }
      } else if (!entry.isDirectory()) {
        await copyFile(from, to, constants.COPYFILE_FICLONE);
      } else if (canonicalExclude.some(item => item.startsWith(from + sep))) {
        await mkdir(to);
        await walk(from, to);
      } else {
        await assertSafeSymlinks(from, canonicalSrc, canonicalExclude, signal);
        if (!await cloneDirectoryCow(from, to)) {
          throw new Error(`Cannot copy ${from}`);
        }
      }
    }
  }

  await walk(canonicalSrc, dest);
}

export async function openExclusiveLogStream(
  filePath: string,
  maxBytes = DEFAULT_MAX_LOG_BYTES,
): Promise<ExclusiveLogStream> {
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow;
  const handle = await open(filePath, flags, 0o600);
  const stream: WriteStream = handle.createWriteStream({ autoClose: true });
  let streamError: Error | undefined;
  stream.on('error', error => {
    streamError ??= error;
  });
  let closed = false;
  let bytesWritten = 0;
  let truncated = false;
  return {
    write(chunk: string) {
      if (closed || stream.destroyed || stream.writableEnded || truncated) return;
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      if (bytesWritten + chunkBytes > maxBytes) {
        truncated = true;
        const limitLabel = maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))}MB` : `${maxBytes}B`;
        stream.write(`\n... [oracle log truncated at ${limitLabel} limit] ...\n`, 'utf8');
        return;
      }
      bytesWritten += chunkBytes;
      stream.write(chunk, 'utf8');
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise<void>((resolveClose, rejectClose) => {
        if (streamError) {
          rejectClose(streamError);
          return;
        }
        if (stream.writableFinished || stream.destroyed) {
          resolveClose();
          return;
        }
        const onFinish = (): void => {
          stream.off('error', onError);
          resolveClose();
        };
        const onError = (error: Error): void => {
          stream.off('finish', onFinish);
          rejectClose(error);
        };
        stream.once('finish', onFinish);
        stream.once('error', onError);
        stream.end();
      });
    },
  };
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
  const lexicalCandidate = resolve(root, relPath);
  if (!containsPath(root, lexicalCandidate)) {
    throw new PathConfinementError('ESCAPE', `Path escapes confined root: ${relPath}`);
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
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const truncated = bytesRead > maxBytes;
    return {
      bytes: buffer.subarray(0, truncated ? maxBytes : bytesRead),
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

export async function listFilesBounded(
  rootDir: string,
  options: ListFilesOptions = {},
): Promise<string[]> {
  const maxDepth = options.maxDepth ?? Infinity;
  const maxEntries = options.maxEntries ?? Infinity;
  const result: string[] = [];
  async function walk(rel: string, depth: number): Promise<void> {
    if (depth > maxDepth || result.length >= maxEntries) return;
    const dir = rel ? join(rootDir, rel) : rootDir;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (result.length >= maxEntries) break;
      const nextRel = rel ? posix.join(rel, entry.name) : entry.name;
      const isDir = entry.isDirectory();
      if (options.exclude?.(nextRel, isDir)) continue;
      if (isDir) await walk(nextRel, depth + 1);
      else if (entry.isFile() || (options.includeSymlinks && entry.isSymbolicLink())) {
        result.push(nextRel);
      }
    }
  }
  await walk('', 0);
  return result.sort();
}

export async function listFilesWithSize(
  rootDir: string,
  options: { readonly maxDepth?: number; readonly maxEntries?: number } = {},
): Promise<ListedFileEntry[]> {
  const maxDepth = options.maxDepth ?? Infinity;
  const maxEntries = options.maxEntries ?? Infinity;
  const entries: ListedFileEntry[] = [];
  async function walk(rel: string, depth: number): Promise<void> {
    if (depth > maxDepth || entries.length >= maxEntries) return;
    const dir = rel ? join(rootDir, rel) : rootDir;
    for (const dirent of await readdir(dir, { withFileTypes: true })) {
      if (entries.length >= maxEntries) break;
      const nextRel = rel ? posix.join(rel, dirent.name) : dirent.name;
      const fullPath = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        await walk(nextRel, depth + 1);
      } else if (dirent.isFile()) {
        const info = await lstat(fullPath);
        if (info.isFile()) {
          entries.push({ path: nextRel, bytes: info.size });
        }
      }
    }
  }
  await walk('', 0);
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}
