import { constants, type WriteStream } from 'node:fs';
import {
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
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { Sandbox, type NetworkPolicy, type SandboxExecResult } from '@cadre-dev/framework/sandbox';
import { cloneDirCow } from '@cadre-dev/workspace';
import type { OracleConfinement, OracleNetwork, Spec } from '../config.ts';
import { verifyConfinement } from '../confinement.ts';
import { path as relPath } from '../contracts.ts';
import {
  containsPath,
  fsPathsOverlap,
  lstatIfPresent,
  realpathIfPresent,
  removeTree as removeDirectoryTree,
  resolveCanonicalPath,
  withTempDir,
} from '../fs.ts';
import {
  cacheEnvironment,
  isIgnoredPath,
  language,
  sharedCacheEnvironment,
  sourceAdapters,
  type CommandOutput,
  type LanguageAdapter,
  type SandboxCommandRunner,
} from '../languages/index.ts';
import { errorCode, preservesPosixMode } from '../platform.ts';

const SHELL_BUILTINS = new Set([
  'assoc', 'break', 'call', 'cd', 'chdir', 'cls', 'color', 'copy', 'date', 'del', 'dir',
  'echo', 'endlocal', 'erase', 'exit', 'for', 'ftype', 'goto', 'if', 'md', 'mkdir', 'mklink',
  'move', 'path', 'pause', 'popd', 'prompt', 'pushd', 'rd', 'rem', 'ren', 'rename', 'rmdir',
  'set', 'setlocal', 'shift', 'start', 'time', 'title', 'type', 'ver', 'verify', 'vol',
  'export', 'source', 'test', 'true', 'false', 'pwd', 'eval', 'exec',
]);

export function isShellBuiltin(name: string): boolean {
  return SHELL_BUILTINS.has(name.toLowerCase());
}

export function directCommand(command: string): { command: string; args: string[] } | undefined {
  if (!command.trim() || /[&|<>^%$`\r\n\\]/.test(command) || /![A-Za-z_]\w*!/.test(command)) return undefined;
  const tokens: string[] = [];
  let i = 0;
  while (i < command.length) {
    while (i < command.length && (command[i] === ' ' || command[i] === '\t')) i++;
    if (i >= command.length) break;
    if (command[i] === '"') {
      i++;
      let token = '';
      let closed = false;
      while (i < command.length) {
        if (command[i] === '"') {
          i++;
          closed = true;
          break;
        }
        token += command[i++];
      }
      if (!closed || (i < command.length && command[i] !== ' ' && command[i] !== '\t')) return undefined;
      tokens.push(token);
    } else {
      let token = '';
      while (i < command.length && command[i] !== ' ' && command[i] !== '\t') {
        if (/["';*?[\]~#(){}]/.test(command[i])) return undefined;
        token += command[i++];
      }
      tokens.push(token);
    }
  }
  const executable = tokens[0];
  if (
    !executable
    || /^[A-Za-z_][A-Za-z0-9_]*=/.test(executable)
    || SHELL_BUILTINS.has(executable.toLowerCase())
    || /\.(?:cmd|bat)$/i.test(executable)
  ) {
    return undefined;
  }
  return { command: executable, args: tokens.slice(1) };
}

async function assertSafeSymlink(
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
        if (!await cloneDirCow(from, to, { fallbackToCopy: true })) {
          throw new Error(`Cannot copy ${from}`);
        }
      }
    }
  }

  await walk(canonicalSrc, dest);
}

function warnRemoveTreeFailure(root: string, error: unknown): void {
  process.emitWarning(`Failed to remove sandbox directory ${root}: ${error instanceof Error ? error.message : String(error)}`);
}

async function removeTree(root: string) {
  try {
    await removeDirectoryTree(root);
  } catch (error) {
    warnRemoveTreeFailure(root, error);
  }
}

async function listFiles(root: string, adapters: readonly LanguageAdapter[] = []): Promise<string[]> {
  const result: string[] = [];
  async function walk(dir: string) {
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      if (!dir && entry.name === '.git') continue;
      const rel = dir ? posix.join(dir, entry.name) : entry.name;
      if (adapters.some(adapter => isIgnoredPath(adapter, rel, entry.isDirectory()))) continue;
      if (entry.isDirectory()) await walk(rel);
      else if (entry.isFile() || entry.isSymbolicLink()) result.push(rel);
    }
  }
  await walk('');
  return result.sort();
}

function resolveSandboxNetwork(
  network: OracleNetwork | undefined,
  forwardHostPorts?: readonly number[],
): NetworkPolicy {
  if (network === 'loopback') {
    return forwardHostPorts?.length
      ? { mode: 'loopback', forwardHostPorts }
      : { mode: 'loopback' };
  }
  return { mode: 'none' };
}

function composeSignals(...signals: readonly (AbortSignal | undefined)[]): AbortSignal {
  const active = signals.filter((item): item is AbortSignal => item !== undefined);
  return active.length > 1 ? AbortSignal.any(active) : active[0]!;
}

function mergeAdapterEnv(
  adapters: readonly LanguageAdapter[],
  select: (adapter: LanguageAdapter) => Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const adapter of adapters) {
    for (const [key, value] of Object.entries(select(adapter))) {
      if (!(key in merged)) merged[key] = value;
    }
  }
  return merged;
}

async function prepareSharedCache(
  state: string,
  root: string,
  adapters: readonly LanguageAdapter[],
): Promise<{ readonly root?: string; readonly env: Record<string, string> }> {
  if (!adapters.some(adapter => Object.keys(adapter.env.sharedCache).length > 0)) {
    return { env: {} };
  }
  const sharedCacheSource = join(state, 'sandbox', 'shared-cache');
  const sharedCacheStat = await lstatIfPresent(sharedCacheSource);
  if (sharedCacheStat?.isSymbolicLink()) {
    throw new Error(`Refusing to clone symlinked shared cache: ${sharedCacheSource}`);
  }
  if (!sharedCacheStat?.isDirectory()) return { env: {} };
  const sharedCacheRoot = join(root, 'shared-cache');
  const canonicalShared = await realpath(sharedCacheSource);
  if (!await cloneDirCow(canonicalShared, sharedCacheRoot, { fallbackToCopy: true })) {
    throw new Error(`Cannot clone shared cache ${sharedCacheSource}`);
  }
  return {
    root: sharedCacheRoot,
    env: mergeAdapterEnv(adapters, adapter => sharedCacheEnvironment(adapter, sharedCacheRoot)),
  };
}

export async function resolveReadablePathRoots(
  paths: readonly string[],
  stateDir: string,
  options: { readonly ignoreMissing?: boolean } = {},
): Promise<string[]> {
  const canonicalState = await resolveCanonicalPath(stateDir, { allowUnresolvable: true });
  const roots: string[] = [];
  for (const rawPath of paths) {
    const resolved = resolve(rawPath);
    const canonical = options.ignoreMissing
      ? await realpathIfPresent(resolved)
      : await realpath(resolved);
    if (canonical === undefined) continue;
    if (fsPathsOverlap(canonicalState, resolved) || fsPathsOverlap(canonicalState, canonical)) {
      throw new Error(`Readable path cannot overlap stateDir: ${rawPath}`);
    }
    roots.push(resolved);
    if (canonical !== resolved) roots.push(canonical);
  }
  return [...new Set(roots)];
}

export async function resolveLanguageHostPaths(
  spec: Spec,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  languages: readonly string[] = [...spec.source.languages, spec.target.language],
): Promise<{ readonly roots: readonly string[]; readonly env: Record<string, string> }> {
  const candidates = new Map<string, string>();
  for (const name of new Set(languages)) {
    const resolved = await language(spec, name).env.resolveHostPaths?.(sourceEnv);
    if (!resolved) continue;
    for (const [envVar, value] of Object.entries(resolved)) {
      if (value && !candidates.has(envVar)) candidates.set(envVar, value);
    }
  }
  const roots: string[] = [];
  const env: Record<string, string> = {};
  for (const [varName, value] of candidates) {
    const resolved = await resolveReadablePathRoots([value], spec.stateDir, { ignoreMissing: true });
    if (resolved.length > 0) {
      roots.push(...resolved);
      env[varName] = value;
    }
  }
  return { roots: [...new Set(roots)], env };
}

export const ORACLE_SUMMARY_BUFFER_BYTES = 32 * 1024;
export const NON_ORACLE_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_ORACLE_LOG_BYTES = 128 * 1024 * 1024;

interface OracleLogStream {
  write(chunk: string): void;
  close(): Promise<void>;
}

export interface OracleLogCapture {
  readonly logDir: string;
  readonly onOutput: (chunk: string, stream: 'stdout' | 'stderr') => void;
  keep(): void;
}

export async function openExclusiveLogStream(
  filePath: string,
  maxBytes = MAX_ORACLE_LOG_BYTES,
): Promise<OracleLogStream> {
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

export async function withOracleLogs<T>(
  stateDir: string,
  prefix: string,
  fn: (logs: OracleLogCapture) => Promise<T>,
): Promise<{ readonly value: T; readonly logDir?: string }> {
  const oracleLogsBase = join(resolve(stateDir), 'oracle-logs');
  await mkdir(oracleLogsBase, { recursive: true, mode: 0o700 });
  const logDir = await mkdtemp(join(oracleLogsBase, prefix));
  let stdoutLog: OracleLogStream | undefined;
  let stderrLog: OracleLogStream | undefined;
  let kept = false;
  try {
    [stdoutLog, stderrLog] = await Promise.all([
      openExclusiveLogStream(join(logDir, 'oracle.stdout.log')),
      openExclusiveLogStream(join(logDir, 'oracle.stderr.log')),
    ]);
    const value = await fn({
      logDir,
      onOutput: (chunk, stream) => {
        if (stream === 'stdout') stdoutLog?.write(chunk);
        else stderrLog?.write(chunk);
      },
      keep() {
        kept = true;
      },
    });
    await Promise.all([stdoutLog.close(), stderrLog.close()]);
    if (!kept) {
      await removeTree(logDir);
      return { value };
    }
    return { value, logDir };
  } catch (error) {
    await Promise.allSettled([stdoutLog?.close(), stderrLog?.close()]);
    if (!kept) await removeTree(logDir);
    throw error;
  }
}

const MAX_SYMLINK_HOPS = 40;
const TOOLCHAIN_PREFIX_MARKERS = ['lib', 'Lib', 'lib64', 'Frameworks'] as const;

async function realpathIfResolvable(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

async function pathVariants(target: string): Promise<string[]> {
  const resolved = resolve(target);
  const canonical = await resolveCanonicalPath(resolved, { allowUnresolvable: true });
  return canonical === resolved ? [resolved] : [resolved, canonical];
}

function isDisallowedBinReadRoot(
  candidate: string,
  blockedAncestors: readonly string[],
  stateRoots: readonly string[],
): boolean {
  if (dirname(candidate) === candidate) return true;
  if (blockedAncestors.some(root => containsPath(candidate, root))) return true;
  if (stateRoots.some(state => fsPathsOverlap(candidate, state))) return true;
  return false;
}

function isShallowRoot(candidate: string): boolean {
  const parent = dirname(candidate);
  return parent === candidate || dirname(parent) === parent;
}

async function hasToolchainLayout(dir: string): Promise<boolean> {
  for (const marker of TOOLCHAIN_PREFIX_MARKERS) {
    if (await lstatIfPresent(join(dir, marker))) return true;
  }
  return false;
}

async function resolveToolchainPrefix(
  binDir: string,
  blockedAncestors: readonly string[],
  stateRoots: readonly string[],
): Promise<string | undefined> {
  if (!/^(?:bin|scripts)$/i.test(basename(binDir))) return undefined;
  const prefix = dirname(binDir);
  if (isShallowRoot(prefix) || isDisallowedBinReadRoot(prefix, blockedAncestors, stateRoots)) {
    return undefined;
  }
  return await hasToolchainLayout(prefix) ? prefix : undefined;
}

async function narrowTargetRoot(
  targetPath: string,
  isDirectory: boolean,
  allowPrefixAscent: boolean,
  blockedAncestors: readonly string[],
  stateRoots: readonly string[],
): Promise<string | undefined> {
  if (stateRoots.some(state => fsPathsOverlap(state, targetPath))) return undefined;
  if (isDirectory) {
    if (isDisallowedBinReadRoot(targetPath, blockedAncestors, stateRoots)) return undefined;
    if (allowPrefixAscent) {
      const prefix = await resolveToolchainPrefix(targetPath, blockedAncestors, stateRoots);
      if (prefix) return prefix;
    }
    return targetPath;
  }
  const parentDir = dirname(targetPath);
  if (isDisallowedBinReadRoot(parentDir, blockedAncestors, stateRoots)) {
    return isDisallowedBinReadRoot(targetPath, blockedAncestors, stateRoots) ? undefined : targetPath;
  }
  if (allowPrefixAscent) {
    const prefix = await resolveToolchainPrefix(parentDir, blockedAncestors, stateRoots);
    if (prefix) return prefix;
  }
  return parentDir;
}

export async function collectLocalBinReadRoots(
  sourceRoot: string,
  localBinDirs: readonly string[],
  stateDir: string,
  homeDir: string = homedir(),
): Promise<{ readonly binDirs: readonly string[]; readonly readRoots: readonly string[] }> {
  const canonicalSourceRoot = await realpath(resolve(sourceRoot));
  const [homeVariants, tmpVariants, stateRoots] = await Promise.all([
    homeDir ? pathVariants(homeDir) : Promise.resolve<string[]>([]),
    pathVariants(tmpdir()),
    pathVariants(stateDir),
  ]);
  const blockedAncestors = [...new Set([...homeVariants, ...tmpVariants])];
  const binDirs: string[] = [];
  const seenBinDirs = new Set<string>();
  const readRoots = new Set<string>();

  for (const relDir of localBinDirs) {
    const candidate = resolve(canonicalSourceRoot, relDir);
    if (!containsPath(canonicalSourceRoot, candidate) || seenBinDirs.has(candidate)) continue;
    const canonicalBinDir = await realpathIfResolvable(candidate);
    if (!canonicalBinDir) continue;
    if (!(await lstatIfPresent(canonicalBinDir))?.isDirectory()) continue;
    if (!containsPath(canonicalSourceRoot, canonicalBinDir)) {
      const dirRoot = await narrowTargetRoot(canonicalBinDir, true, true, blockedAncestors, stateRoots);
      if (!dirRoot) continue;
      readRoots.add(dirRoot);
    }
    seenBinDirs.add(candidate);
    binDirs.push(candidate);

    for (const entry of await readdir(canonicalBinDir, { withFileTypes: true })) {
      if (!entry.isSymbolicLink()) continue;
      const entryPath = join(canonicalBinDir, entry.name);
      const pendingHopRoots: string[] = [];
      let traversesState = false;
      let current = entryPath;
      for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
        let linkTarget: string;
        try {
          linkTarget = await readlink(current);
        } catch (error) {
          const code = errorCode(error);
          if (code === 'EINVAL' || code === 'ENOENT' || code === 'ENOTDIR') break;
          throw error;
        }
        const lexicalNext = resolve(dirname(current), linkTarget);
        const lexicalParent = dirname(lexicalNext);
        const canonicalParent = await realpathIfResolvable(lexicalParent);
        if (!canonicalParent) break;
        const canonicalNext = join(canonicalParent, basename(lexicalNext));
        if (stateRoots.some(state => fsPathsOverlap(state, canonicalNext))) {
          traversesState = true;
          break;
        }
        if (
          lexicalParent !== canonicalParent
          && !containsPath(canonicalSourceRoot, lexicalParent)
          && !isDisallowedBinReadRoot(canonicalParent, blockedAncestors, stateRoots)
        ) {
          const aliasRoot = await narrowTargetRoot(lexicalParent, true, true, blockedAncestors, stateRoots);
          if (aliasRoot) pendingHopRoots.push(aliasRoot);
        }
        const nextStat = await lstatIfPresent(canonicalNext);
        if (!nextStat?.isSymbolicLink()) break;
        if (!containsPath(canonicalSourceRoot, canonicalNext)) {
          const hopRoot = await narrowTargetRoot(canonicalNext, false, false, blockedAncestors, stateRoots);
          if (hopRoot) pendingHopRoots.push(hopRoot);
        }
        current = canonicalNext;
      }
      if (traversesState) continue;
      const canonicalTarget = await realpathIfResolvable(entryPath);
      if (!canonicalTarget) continue;
      if (stateRoots.some(state => fsPathsOverlap(state, canonicalTarget))) continue;
      if (containsPath(canonicalSourceRoot, canonicalTarget)) {
        for (const hopRoot of pendingHopRoots) readRoots.add(hopRoot);
        continue;
      }
      const targetInfo = await lstatIfPresent(canonicalTarget);
      if (!targetInfo) continue;
      const targetRoot = await narrowTargetRoot(
        canonicalTarget,
        targetInfo.isDirectory(),
        true,
        blockedAncestors,
        stateRoots,
      );
      if (targetRoot) {
        for (const hopRoot of pendingHopRoots) readRoots.add(hopRoot);
        readRoots.add(targetRoot);
      }
    }
  }

  return { binDirs, readRoots: [...readRoots] };
}

export type SandboxWorkspace =
  | { readonly kind: 'clone'; readonly sourceCwd: string }
  | { readonly kind: 'read-only'; readonly mountPath: string };

export interface SandboxSessionOptions {
  readonly prefix?: string;
  readonly workspace: SandboxWorkspace;
  readonly hostPathLanguages?: readonly string[];
  readonly sharedCache?: boolean;
  readonly confinement?: OracleConfinement;
  readonly network?: OracleNetwork;
  readonly readableRoots?: readonly string[];
  readonly managedReadableRoots?: readonly string[];
  readonly extraWritableRoots?: readonly string[];
  readonly timeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
}

export interface SandboxExecOptions {
  readonly cwd?: string;
  readonly defaultVars?: Readonly<Record<string, string | undefined>>;
  readonly vars?: Readonly<Record<string, string | undefined>>;
  readonly readOnlyCwd?: boolean;
  readonly extraWritableRoots?: readonly string[];
  readonly readableRoots?: readonly string[];
  readonly managedReadableRoots?: readonly string[];
  readonly timeoutMs?: number;
  readonly network?: OracleNetwork;
  readonly confinement?: OracleConfinement;
  readonly forwardHostPorts?: readonly number[];
  readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  readonly maxBuffer?: number;
  readonly signal?: AbortSignal;
}

export interface SandboxSession {
  readonly cwd: string;
  readonly scratch: string;
  readonly mountRoot?: string;
  readonly socketDir?: string;
  readonly adapters: readonly LanguageAdapter[];
  readonly hostEnv: Readonly<Record<string, string>>;
  getFiles(): Promise<readonly string[]>;
  exec(command: string, options?: SandboxExecOptions): Promise<SandboxExecResult>;
}

export async function withSandboxSession<T>(
  spec: Spec,
  signal: AbortSignal,
  options: SandboxSessionOptions,
  fn: (session: SandboxSession) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const state = resolve(spec.stateDir);
  const canonicalState = await resolveCanonicalPath(state, { allowUnresolvable: true });
  const isReadOnly = options.workspace.kind === 'read-only';
  const adapters = isReadOnly ? sourceAdapters(spec) : [language(spec, spec.target.language)];
  const sessionConfinement: OracleConfinement = options.confinement ?? 'confined';
  const mountRoot = isReadOnly ? await realpath(resolve(options.workspace.mountPath)) : undefined;
  const hostPathLanguages = options.hostPathLanguages ?? (isReadOnly ? spec.source.languages : []);
  const requestedReadable = isReadOnly
    ? [options.workspace.mountPath, ...(options.readableRoots ?? [])]
    : (options.readableRoots ?? []);

  const [baseReadableRoots, localBins, languageHostPaths] = await Promise.all([
    requestedReadable.length ? resolveReadablePathRoots(requestedReadable, state) : Promise.resolve<string[]>([]),
    mountRoot
      ? collectLocalBinReadRoots(mountRoot, adapters.flatMap(adapter => adapter.env.localBinDirs), state)
      : Promise.resolve<{ readonly binDirs: readonly string[]; readonly readRoots: readonly string[] }>({ binDirs: [], readRoots: [] }),
    hostPathLanguages.length
      ? resolveLanguageHostPaths(spec, process.env, hostPathLanguages)
      : Promise.resolve<{ readonly roots: readonly string[]; readonly env: Record<string, string> }>({ roots: [], env: {} }),
  ]);

  const base = join(state, 'checks');
  const prefix = options.prefix ?? (isReadOnly ? 'certify-' : 'check-');
  return withTempDir(base, prefix, async root => {
    const cwd = join(root, isReadOnly ? 'work' : 'tree');
    const scratch = join(root, 'scratch');
    await mkdir(cwd);
    await mkdir(scratch);
    let oracleNetworkDir: string | undefined;
    let oracleSocketDir: string | undefined;
    const ensureOracleSocketDir = async (): Promise<{ readonly networkDir: string; readonly socketDir: string }> => {
      if (!oracleNetworkDir || !oracleSocketDir) {
        oracleNetworkDir = join(root, 'oracle-network');
        oracleSocketDir = join(oracleNetworkDir, 'sockets');
        await mkdir(oracleSocketDir, { recursive: true, mode: 0o700 });
      }
      return { networkDir: oracleNetworkDir, socketDir: oracleSocketDir };
    };
    if (options.network === 'unix-socket') {
      await ensureOracleSocketDir();
    }

    if (options.workspace.kind === 'clone') {
      await cloneDirectory(
        resolve(options.workspace.sourceCwd),
        cwd,
        [join(resolve(options.workspace.sourceCwd), '.git'), state],
        signal,
      );
    }

    const sharedCache = options.sharedCache
      ? await prepareSharedCache(state, root, adapters)
      : { root: undefined, env: {} };
    const cacheEnv = mergeAdapterEnv(adapters, adapter => cacheEnvironment(adapter, scratch));
    const offlineEnv = mergeAdapterEnv(adapters, adapter => adapter.env.offline);
    const localBinDirs = mountRoot
      ? localBins.binDirs
      : adapters.flatMap(adapter => adapter.env.localBinDirs.map(dir => join(cwd, dir)));
    const pathEnv = [
      ...localBinDirs,
      dirname(process.execPath),
      process.env.PATH ?? '',
    ].filter(Boolean).join(delimiter);

    const deniedWriteRoots = [
      ...new Set([spec.target.path, spec.source.path, ...(mountRoot ? [mountRoot] : [])]),
    ];
    const scopeKey = mountRoot
      ? `certify:${spec.target.path}:${mountRoot}`
      : `sandbox:${spec.target.path}:${spec.source.path}`;

    let confinedSandbox: Sandbox | undefined;
    let unconfinedSandbox: Sandbox | undefined;
    const ensureConfinedSandbox = async (): Promise<Sandbox> => {
      if (!confinedSandbox) {
        const created = new Sandbox({
          mode: 'auto',
          scratchBaseDir: scratch,
          protectedRoots: {
            defaultDenyParentRoots: [state],
            deniedWriteRoots,
          },
        });
        await verifyConfinement(created, state, scopeKey);
        confinedSandbox = created;
      }
      return confinedSandbox;
    };
    if (sessionConfinement !== 'none') {
      await ensureConfinedSandbox();
    }

    const baseWritableRoots = [
      scratch,
      ...(sharedCache.root ? [sharedCache.root] : []),
    ];
    const staticReadableRoots = [
      ...new Set([
        root,
        ...baseReadableRoots,
        ...(options.managedReadableRoots ?? []),
        ...localBins.readRoots,
        ...languageHostPaths.roots,
      ]),
    ];

    const allowedStateSubroots = [
      root,
      ...(options.extraWritableRoots ?? []),
      ...(options.managedReadableRoots ?? []),
    ];

    let cachedFiles: Promise<readonly string[]> | undefined;
    return fn({
      cwd,
      scratch,
      ...(mountRoot ? { mountRoot } : undefined),
      ...(oracleSocketDir ? { socketDir: oracleSocketDir } : undefined),
      adapters,
      hostEnv: languageHostPaths.env,
      getFiles() {
        cachedFiles ??= listFiles(cwd, adapters);
        return cachedFiles;
      },
      async exec(command, execOptions = {}) {
        const execSignal = composeSignals(signal, execOptions.signal);
        execSignal.throwIfAborted();
        const confinement = execOptions.confinement ?? sessionConfinement;
        const unconfined = confinement === 'none';
        const effectiveNetwork = execOptions.network ?? options.network;
        const unixSocket = effectiveNetwork === 'unix-socket' ? await ensureOracleSocketDir() : undefined;
        const extraReadableRoots = execOptions.readableRoots?.length
          ? await resolveReadablePathRoots(execOptions.readableRoots, state)
          : [];
        const execCwd = execOptions.cwd ? resolve(cwd, execOptions.cwd) : cwd;
        if (execOptions.cwd) {
          const canonicalExecCwd = await resolveCanonicalPath(execCwd, { allowUnresolvable: true });
          const permittedStateRoots = [
            ...allowedStateSubroots,
            ...(execOptions.extraWritableRoots ?? []),
            ...(execOptions.managedReadableRoots ?? []),
          ];
          const allowedInState = permittedStateRoots.some(
            allowed => containsPath(allowed, execCwd) || containsPath(allowed, canonicalExecCwd),
          );
          if ((fsPathsOverlap(canonicalState, execCwd) || fsPathsOverlap(canonicalState, canonicalExecCwd)) && !allowedInState) {
            throw new Error(`Sandbox cwd cannot overlap stateDir: ${execOptions.cwd}`);
          }
        }
        const direct = directCommand(command);
        const env: Record<string, string | undefined> = {
          ...execOptions.defaultVars,
          CI: '1',
          ...cacheEnv,
          ...sharedCache.env,
          PATH: pathEnv,
          ...(unconfined && !spec.checks.offline ? undefined : offlineEnv),
          ...languageHostPaths.env,
          ...(mountRoot ? { RAA_SOURCE_PATH: mountRoot } : undefined),
          ...(unixSocket ? { RAA_ORACLE_SOCKET_DIR: unixSocket.socketDir } : undefined),
          ...options.extraEnv,
          ...execOptions.vars,
        };
        const baseExec = {
          command: direct ? direct.command : command,
          args: direct?.args,
          cwd: execCwd,
          shell: !direct,
          signal: execSignal,
          timeout: { totalMs: execOptions.timeoutMs ?? options.timeoutMs ?? spec.checks.timeoutMs },
          onOutput: execOptions.onOutput,
          maxBuffer: execOptions.maxBuffer ?? NON_ORACLE_MAX_BUFFER_BYTES,
          env,
        };
        if (unconfined) {
          unconfinedSandbox ??= new Sandbox({ mode: 'disabled', scratchBaseDir: scratch });
          return unconfinedSandbox.exec({
            ...baseExec,
            network: { mode: 'none' },
          });
        }
        const readableRoots = extraReadableRoots.length || execOptions.managedReadableRoots?.length
          ? [...new Set([...staticReadableRoots, ...extraReadableRoots, ...(execOptions.managedReadableRoots ?? [])])]
          : staticReadableRoots;
        const writableRoots = [
          ...new Set([
            ...baseWritableRoots,
            ...(execOptions.readOnlyCwd ? [] : [cwd]),
            ...(unixSocket ? [unixSocket.networkDir] : []),
            ...(options.extraWritableRoots ?? []),
            ...(execOptions.extraWritableRoots ?? []),
          ]),
        ];
        const sandbox = await ensureConfinedSandbox();
        return sandbox.exec({
          ...baseExec,
          network: resolveSandboxNetwork(effectiveNetwork, execOptions.forwardHostPorts),
          writableRoots,
          readableRoots,
          unixSocketDir: unixSocket?.socketDir,
        });
      },
    });
  }, {
    onCleanupError: warnRemoveTreeFailure,
  });
}

function isSafeGitPath(value: string): boolean {
  if (/[\0\\:\r\n*?]/.test(value)) return false;
  const parts = value.split('/');
  return parts.every(part => part && part !== '.' && part !== '..')
    && parts.some(part => part.toLowerCase() === '.git');
}

export async function formatInSandbox(
  spec: Spec,
  cwd: string,
  targetPaths: readonly string[],
  command: string,
  signal: AbortSignal,
): Promise<void> {
  if (!targetPaths.length) return;
  const formatAll = targetPaths.includes('.');
  const validatedPaths: string[] = [];
  for (const raw of new Set(targetPaths)) {
    if (raw === '.' || isSafeGitPath(raw)) continue;
    validatedPaths.push(relPath.parse(raw));
  }
  if (!formatAll && !validatedPaths.length) return;
  await withSandboxSession(spec, signal, {
    prefix: 'fmt-',
    workspace: { kind: 'clone', sourceCwd: cwd },
  }, async session => {
    const adapter = session.adapters[0]!;
    let allowed: string[];
    if (formatAll) {
      allowed = [...await session.getFiles()];
    } else {
      allowed = [];
      for (const file of validatedPaths) {
        if (isIgnoredPath(adapter, file)) continue;
        if ((await lstatIfPresent(join(session.cwd, file)))?.isFile()) allowed.push(file);
      }
    }
    if (!allowed.length) return;
    const result = await session.exec(command, { maxBuffer: NON_ORACLE_MAX_BUFFER_BYTES });
    signal.throwIfAborted();
    if (result.timedOut || result.cancelled || result.signal || result.exitCode !== 0) return;
    for (const file of allowed) {
      const src = join(session.cwd, file);
      if (!(await lstatIfPresent(src))?.isFile()) continue;
      const dst = join(cwd, file);
      const dstStat = await lstatIfPresent(dst);
      if (dstStat && !dstStat.isFile()) {
        throw new Error(`Refusing to overwrite non-file path during formatting: ${file}`);
      }
      const next = await readFile(src);
      const prior = dstStat ? await readFile(dst) : undefined;
      if (!prior || !next.equals(prior)) await writeFile(dst, next);
    }
  });
}

export async function reconcileInSandbox(
  spec: Spec,
  cwd: string,
  signal: AbortSignal,
  fn: (
    cwd: string,
    files: readonly string[],
    run: SandboxCommandRunner,
  ) => Promise<readonly string[]>,
): Promise<readonly string[]> {
  return withSandboxSession(spec, signal, {
    prefix: 'rec-',
    workspace: { kind: 'clone', sourceCwd: cwd },
    sharedCache: true,
  }, async session => {
    const files = await session.getFiles();
    const runner: SandboxCommandRunner = async (command, vars, options) => {
      const result = await session.exec(command, {
        vars,
        readOnlyCwd: options?.readOnly,
        maxBuffer: NON_ORACLE_MAX_BUFFER_BYTES,
      });
      signal.throwIfAborted();
      if (result.timedOut || result.cancelled || result.signal) {
        throw new Error('Lockfile reconciliation timed out or was interrupted');
      }
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode } satisfies CommandOutput;
    };
    const candidates = await fn(session.cwd, files, runner);
    signal.throwIfAborted();
    const updated: string[] = [];
    for (const raw of new Set(candidates)) {
      const file = relPath.parse(raw);
      const src = join(session.cwd, file);
      const dst = join(cwd, file);
      const srcStat = await lstatIfPresent(src);
      const dstStat = await lstatIfPresent(dst);
      if (dstStat && !dstStat.isFile()) {
        throw new Error(`Refusing to modify non-file path during lockfile reconciliation: ${file}`);
      }
      if (!srcStat) {
        if (dstStat) {
          await rm(dst, { force: true });
          updated.push(file);
        }
        continue;
      }
      if (!srcStat.isFile()) continue;
      const next = await readFile(src);
      const prior = dstStat ? await readFile(dst) : undefined;
      const srcMode = preservesPosixMode() ? (srcStat.mode & 0o100 ? 0o755 : 0o644) : undefined;
      const dstMode = preservesPosixMode() && dstStat ? (dstStat.mode & 0o100 ? 0o755 : 0o644) : undefined;
      if (!prior || !next.equals(prior) || srcMode !== dstMode) {
        await mkdir(dirname(dst), { recursive: true });
        await writeFile(dst, next);
        if (srcMode !== undefined) await chmod(dst, srcMode);
        updated.push(file);
      }
    }
    return updated.sort();
  });
}
