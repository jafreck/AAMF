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
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { Sandbox, type NetworkPolicy, type SandboxExecResult } from '@cadre-dev/framework/sandbox';
import { cloneDirCow } from '@cadre-dev/workspace';
import {
  isManualOracle,
  type OracleConfinement,
  type OracleNetwork,
  type OracleService,
  type RuntimeOracleConfig,
  type Spec,
} from '../config.ts';
import { path as relPath, type Environment } from '../contracts.ts';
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
import { containsPath, errorCode, preservesPosixMode, removeTree as removeDirectoryTree, verifyConfinement } from '../platform.ts';
import { sanitizeServiceHostEnv, selectOracleServices, startOracleServices, type OracleServiceCluster } from './services.ts';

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
  const tail: string[] = [basename(resolved)];
  let ancestor = parent;
  for (;;) {
    try {
      const canonicalAncestor = await realpath(ancestor);
      return join(canonicalAncestor, ...tail);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      const next = dirname(ancestor);
      if (next === ancestor) return join(ancestor, ...tail);
      tail.unshift(basename(ancestor));
      ancestor = next;
    }
  }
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

async function removeTree(root: string) {
  try {
    await removeDirectoryTree(root);
  } catch (error) {
    process.emitWarning(`Failed to remove sandbox directory ${root}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function statIfPresent(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function listFiles(root: string, adapter?: LanguageAdapter): Promise<string[]> {
  const result: string[] = [];
  async function walk(dir: string) {
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      if (!dir && entry.name === '.git') continue;
      const rel = dir ? posix.join(dir, entry.name) : entry.name;
      if (adapter && isIgnoredPath(adapter, rel, entry.isDirectory())) continue;
      if (entry.isDirectory()) await walk(rel);
      else if (entry.isFile() || entry.isSymbolicLink()) result.push(rel);
    }
  }
  await walk('');
  return result.sort();
}

export interface SandboxJobResult extends SandboxExecResult {
  readonly logDir?: string;
}

export interface SandboxJob {
  readonly cwd: string;
  readonly adapter: LanguageAdapter;
  getFiles(): Promise<readonly string[]>;
  exec(
    command: string,
    vars?: Record<string, string | undefined>,
    options?: {
      readonly oracle?: boolean;
      readonly readableRoots?: readonly string[];
    },
  ): Promise<SandboxJobResult>;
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

interface SandboxContext {
  readonly root: string;
  readonly cwd: string;
  readonly scratch: string;
  readonly adapter: LanguageAdapter;
  exec(
    command: string,
    options?: {
      readonly defaultVars?: Record<string, string | undefined>;
      readonly vars?: Record<string, string | undefined>;
      readonly writableRoots?: readonly string[];
      readonly readableRoots?: readonly string[];
      readonly timeoutMs?: number;
      readonly network?: OracleNetwork;
      readonly confinement?: OracleConfinement;
      readonly unixSocketDir?: string;
      readonly forwardHostPorts?: readonly number[];
      readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
      readonly maxBuffer?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<SandboxExecResult>;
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
  const sharedCacheStat = await statIfPresent(sharedCacheSource);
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

async function withSandbox<T>(
  spec: Spec,
  prefix: string,
  sourceCwd: string,
  signal: AbortSignal,
  options: { readonly sharedCache?: boolean; readonly beforeClone?: (root: string) => Promise<void> },
  fn: (ctx: SandboxContext) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const state = resolve(spec.stateDir);
  const base = join(state, 'checks');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, prefix));
  try {
    const cwd = join(root, 'tree');
    const scratch = join(root, 'scratch');
    await mkdir(cwd);
    await mkdir(scratch);
    await options.beforeClone?.(root);
    const adapter = language(spec, spec.target.language);
    await cloneDirectory(
      resolve(sourceCwd),
      cwd,
      [join(resolve(sourceCwd), '.git'), state],
      signal,
    );
    const sharedCache = options.sharedCache
      ? await prepareSharedCache(state, root, [adapter])
      : { root: undefined, env: {} };
    const sharedCacheRoot = sharedCache.root;
    const sandbox = new Sandbox({
      mode: 'auto',
      scratchBaseDir: scratch,
      protectedRoots: {
        defaultDenyParentRoots: [state],
        deniedWriteRoots: [spec.target.path, spec.source.path],
      },
    });
    await verifyConfinement(sandbox, state, `sandbox:${spec.target.path}:${spec.source.path}`);
    let unconfinedSandbox: Sandbox | undefined;
    return await fn({
      root,
      cwd,
      scratch,
      adapter,
      async exec(command, execOptions = {}) {
        const execSignal = execOptions.signal ? AbortSignal.any([signal, execOptions.signal]) : signal;
        execSignal.throwIfAborted();
        const direct = directCommand(command);
        const env = {
          ...execOptions.defaultVars,
          CI: '1',
          ...cacheEnvironment(adapter, scratch),
          ...sharedCache.env,
          PATH: [
            ...adapter.env.localBinDirs.map(dir => join(cwd, dir)),
            dirname(process.execPath),
            process.env.PATH ?? '',
          ].join(delimiter),
          ...(execOptions.confinement === 'none' && !spec.checks.offline ? undefined : adapter.env.offline),
          ...execOptions.vars,
        };
        if (execOptions.confinement === 'none') {
          unconfinedSandbox ??= new Sandbox({ mode: 'disabled', scratchBaseDir: scratch });
          return unconfinedSandbox.exec({
            command: direct ? direct.command : command,
            args: direct?.args,
            cwd,
            shell: !direct,
            signal: execSignal,
            network: { mode: 'none' },
            timeout: { totalMs: execOptions.timeoutMs ?? spec.checks.timeoutMs },
            onOutput: execOptions.onOutput,
            maxBuffer: execOptions.maxBuffer,
            env,
          });
        }
        return sandbox.exec({
          command: direct ? direct.command : command,
          args: direct?.args,
          cwd,
          shell: !direct,
          signal: execSignal,
          network: resolveSandboxNetwork(
            execOptions.network,
            execOptions.forwardHostPorts,
          ),
          writableRoots: [
            scratch,
            ...(sharedCacheRoot ? [sharedCacheRoot] : []),
            ...(execOptions.writableRoots ?? [cwd]),
          ],
          readableRoots: [root, ...(execOptions.readableRoots ?? [])],
          timeout: { totalMs: execOptions.timeoutMs ?? spec.checks.timeoutMs },
          unixSocketDir: execOptions.unixSocketDir,
          onOutput: execOptions.onOutput,
          maxBuffer: execOptions.maxBuffer,
          env,
        });
      },
    });
  } finally {
    await removeTree(root);
  }
}

async function resolveReadablePathRoots(
  paths: readonly string[],
  stateDir: string,
  options: { readonly ignoreMissing?: boolean } = {},
): Promise<string[]> {
  const canonicalState = await realpath(resolve(stateDir)).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return resolve(stateDir);
    throw error;
  });
  const roots: string[] = [];
  for (const rawPath of paths) {
    const resolved = resolve(rawPath);
    let canonical: string;
    try {
      canonical = await realpath(resolved);
    } catch (error) {
      const code = errorCode(error);
      if (options.ignoreMissing && (code === 'ENOENT' || code === 'ENOTDIR')) continue;
      throw error;
    }
    if (
      containsPath(canonicalState, resolved)
      || containsPath(resolved, canonicalState)
      || containsPath(canonicalState, canonical)
      || containsPath(canonical, canonicalState)
    ) {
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

const ORACLE_SUMMARY_BUFFER_BYTES = 32 * 1024;
const NON_ORACLE_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_ORACLE_LOG_BYTES = 128 * 1024 * 1024;

interface OracleLogStream {
  write(chunk: string): void;
  close(): Promise<void>;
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

const MAX_SYMLINK_HOPS = 40;

async function pathVariants(target: string): Promise<string[]> {
  const resolved = resolve(target);
  const canonical = await realpath(resolved).catch((error: unknown) => {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return resolved;
    throw error;
  });
  return canonical === resolved ? [resolved] : [resolved, canonical];
}

function isDisallowedBinReadRoot(
  candidate: string,
  blockedAncestors: readonly string[],
  stateRoots: readonly string[],
): boolean {
  if (dirname(candidate) === candidate) return true;
  if (blockedAncestors.some(root => containsPath(candidate, root))) return true;
  if (stateRoots.some(state => containsPath(candidate, state) || containsPath(state, candidate))) return true;
  return false;
}

function isShallowRoot(candidate: string): boolean {
  const parent = dirname(candidate);
  return parent === candidate || dirname(parent) === parent;
}

async function hasToolchainLayout(dir: string): Promise<boolean> {
  for (const marker of ['lib', 'Lib', 'Frameworks', 'pyvenv.cfg']) {
    if (await statIfPresent(join(dir, marker))) return true;
  }
  return false;
}

async function narrowTargetRoot(
  targetPath: string,
  isDirectory: boolean,
  allowPrefixAscent: boolean,
  blockedAncestors: readonly string[],
  stateRoots: readonly string[],
): Promise<string | undefined> {
  if (stateRoots.some(state => containsPath(state, targetPath) || containsPath(targetPath, state))) {
    return undefined;
  }
  if (isDirectory) {
    if (isDisallowedBinReadRoot(targetPath, blockedAncestors, stateRoots)) return undefined;
    if (allowPrefixAscent && /^(?:bin|scripts)$/i.test(basename(targetPath))) {
      const prefix = dirname(targetPath);
      if (
        !isShallowRoot(prefix)
        && !isDisallowedBinReadRoot(prefix, blockedAncestors, stateRoots)
        && await hasToolchainLayout(prefix)
      ) {
        return prefix;
      }
    }
    return targetPath;
  }
  const parentDir = dirname(targetPath);
  if (isDisallowedBinReadRoot(parentDir, blockedAncestors, stateRoots)) {
    return isDisallowedBinReadRoot(targetPath, blockedAncestors, stateRoots) ? undefined : targetPath;
  }
  if (allowPrefixAscent && /^(?:bin|scripts)$/i.test(basename(parentDir))) {
    const prefix = dirname(parentDir);
    if (
      !isShallowRoot(prefix)
      && !isDisallowedBinReadRoot(prefix, blockedAncestors, stateRoots)
      && await hasToolchainLayout(prefix)
    ) {
      return prefix;
    }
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
    let candidateStat;
    try {
      candidateStat = await stat(candidate);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') continue;
      throw error;
    }
    if (!candidateStat.isDirectory()) continue;
    const canonicalBinDir = await realpath(candidate);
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
        const next = resolve(dirname(current), linkTarget);
        let nextStat;
        try {
          nextStat = await lstat(next);
        } catch (error) {
          const code = errorCode(error);
          if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') break;
          throw error;
        }
        if (!nextStat.isSymbolicLink()) break;
        if (!containsPath(canonicalSourceRoot, next)) {
          const hopRoot = await narrowTargetRoot(next, false, false, blockedAncestors, stateRoots);
          if (hopRoot) readRoots.add(hopRoot);
        }
        current = next;
      }
      let canonicalTarget: string;
      try {
        canonicalTarget = await realpath(entryPath);
      } catch (error) {
        const code = errorCode(error);
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') continue;
        throw error;
      }
      if (containsPath(canonicalSourceRoot, canonicalTarget)) continue;
      const targetInfo = await lstat(canonicalTarget);
      const targetRoot = await narrowTargetRoot(
        canonicalTarget,
        targetInfo.isDirectory(),
        true,
        blockedAncestors,
        stateRoots,
      );
      if (targetRoot) readRoots.add(targetRoot);
    }
  }

  return { binDirs, readRoots: [...readRoots] };
}

export interface CertifySandboxOptions {
  readonly confinement?: OracleConfinement;
  readonly network?: OracleNetwork;
  readonly services?: readonly OracleService[];
  readonly oracleFilter?: string;
  readonly readableRoots?: readonly string[];
  readonly managedReadableRoots?: readonly string[];
  readonly extraWritableRoots?: readonly string[];
  readonly languages?: readonly string[];
  readonly timeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
}

export interface CertifySandboxExecOptions {
  readonly cwd?: string;
  readonly vars?: Readonly<Record<string, string | undefined>>;
  readonly readableRoots?: readonly string[];
  readonly timeoutMs?: number;
  readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  readonly maxBuffer?: number;
  readonly signal?: AbortSignal;
}

export interface CertifySandboxJob {
  readonly sourceRoot: string;
  readonly workDir: string;
  readonly scratch: string;
  readonly socketDir?: string;
  exec(
    command: string,
    options?: CertifySandboxExecOptions,
  ): Promise<SandboxExecResult>;
}

export async function runCertifyInSandbox<T>(
  spec: Spec,
  signal: AbortSignal,
  options: CertifySandboxOptions,
  fn: (job: CertifySandboxJob) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const confinement: OracleConfinement = options.confinement ?? 'confined';
  const selectedServices = selectOracleServices(options.services ?? [], options.oracleFilter);
  if (selectedServices.length > 0 && confinement !== 'none' && options.network !== 'loopback') {
    throw new Error('Certify sandbox services require network: loopback when confined');
  }
  const sourceRoot = await realpath(resolve(spec.source.path));
  const state = resolve(spec.stateDir);
  const adapters = sourceAdapters(spec);
  const extraLanguages = options.languages ?? [];
  const [baseReadableRoots, localBins, languageHostPaths] = await Promise.all([
    resolveReadablePathRoots([spec.source.path, ...(options.readableRoots ?? [])], state),
    collectLocalBinReadRoots(
      sourceRoot,
      adapters.flatMap(adapter => adapter.env.localBinDirs),
      state,
    ),
    resolveLanguageHostPaths(spec, process.env, [...spec.source.languages, ...extraLanguages]),
  ]);
  const base = join(state, 'checks');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, 'certify-'));
  let services: OracleServiceCluster | undefined;
  try {
    const workDir = join(root, 'work');
    const scratch = join(root, 'scratch');
    await mkdir(workDir);
    await mkdir(scratch);
    const oracleNetworkDir = options.network === 'unix-socket' ? join(root, 'oracle-network') : undefined;
    const oracleSocketDir = oracleNetworkDir ? join(oracleNetworkDir, 'sockets') : undefined;
    if (oracleSocketDir) await mkdir(oracleSocketDir, { recursive: true, mode: 0o700 });

    const sharedCache = confinement !== 'none' || spec.checks.offline
      ? await prepareSharedCache(state, root, adapters)
      : { root: undefined, env: {} };
    const cacheEnv = mergeAdapterEnv(adapters, adapter => cacheEnvironment(adapter, scratch));
    const offlineEnv = confinement === 'none' && !spec.checks.offline
      ? {}
      : mergeAdapterEnv(adapters, adapter => adapter.env.offline);

    const sandbox = confinement === 'none'
      ? new Sandbox({ mode: 'disabled', scratchBaseDir: scratch })
      : new Sandbox({
          mode: 'auto',
          scratchBaseDir: scratch,
          protectedRoots: {
            defaultDenyParentRoots: [state],
            deniedWriteRoots: [...new Set([spec.target.path, spec.source.path, sourceRoot])],
          },
        });
    if (confinement !== 'none') {
      await verifyConfinement(sandbox, state, `certify:${spec.target.path}:${sourceRoot}`);
    }

    if (selectedServices.length > 0) {
      services = await startOracleServices(selectedServices, {
        cwd: workDir,
        env: sanitizeServiceHostEnv(process.env, {
          ...languageHostPaths.env,
          RAA_SOURCE_PATH: sourceRoot,
          ...(oracleSocketDir ? { RAA_ORACLE_SOCKET_DIR: oracleSocketDir } : undefined),
        }),
        signal,
      });
    }

    const baseEnv: Record<string, string | undefined> = {
      ...services?.env,
      CI: '1',
      ...cacheEnv,
      ...sharedCache.env,
      PATH: [
        ...localBins.binDirs,
        dirname(process.execPath),
        process.env.PATH ?? '',
      ].filter(Boolean).join(delimiter),
      ...offlineEnv,
      ...languageHostPaths.env,
      RAA_SOURCE_PATH: sourceRoot,
      ...(oracleSocketDir ? { RAA_ORACLE_SOCKET_DIR: oracleSocketDir } : undefined),
      ...options.extraEnv,
    };

    const writableRoots = [
      scratch,
      workDir,
      ...(sharedCache.root ? [sharedCache.root] : []),
      ...(oracleNetworkDir ? [oracleNetworkDir] : []),
      ...(options.extraWritableRoots ?? []),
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

    return await fn({
      sourceRoot,
      workDir,
      scratch,
      ...(oracleSocketDir ? { socketDir: oracleSocketDir } : undefined),
      async exec(command, execOptions = {}) {
        const signals = [signal, services?.signal, execOptions.signal].filter(
          (item): item is AbortSignal => item !== undefined,
        );
        const execSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]!;
        execSignal.throwIfAborted();
        const extraReadableRoots = execOptions.readableRoots?.length
          ? await resolveReadablePathRoots(execOptions.readableRoots, state)
          : [];
        const cwd = execOptions.cwd ? resolve(workDir, execOptions.cwd) : workDir;
        const direct = directCommand(command);
        const timeoutMs = execOptions.timeoutMs ?? options.timeoutMs ?? spec.checks.timeoutMs;
        const env = { ...baseEnv, ...execOptions.vars };
        const result = confinement === 'none'
          ? await sandbox.exec({
              command: direct ? direct.command : command,
              args: direct?.args,
              cwd,
              shell: !direct,
              signal: execSignal,
              network: { mode: 'none' },
              timeout: { totalMs: timeoutMs },
              onOutput: execOptions.onOutput,
              maxBuffer: execOptions.maxBuffer ?? NON_ORACLE_MAX_BUFFER_BYTES,
              env,
            })
          : await sandbox.exec({
              command: direct ? direct.command : command,
              args: direct?.args,
              cwd,
              shell: !direct,
              signal: execSignal,
              network: resolveSandboxNetwork(options.network, services?.ports),
              writableRoots,
              readableRoots: extraReadableRoots.length
                ? [...new Set([...staticReadableRoots, ...extraReadableRoots])]
                : staticReadableRoots,
              timeout: { totalMs: timeoutMs },
              unixSocketDir: oracleSocketDir,
              onOutput: execOptions.onOutput,
              maxBuffer: execOptions.maxBuffer ?? NON_ORACLE_MAX_BUFFER_BYTES,
              env,
            });
        if (services?.signal.aborted && !signal.aborted) {
          services.signal.throwIfAborted();
        }
        return result;
      },
    });
  } finally {
    await services?.close();
    await removeTree(root);
  }
}

export async function runInSandbox<T>(
  spec: Spec,
  env: Environment,
  fn: (job: SandboxJob) => Promise<T>,
  runtimeOracle?: RuntimeOracleConfig,
): Promise<T> {
  const effectiveOracle: RuntimeOracleConfig | undefined = runtimeOracle
    ?? (isManualOracle(spec.target.oracle) ? spec.target.oracle : undefined);
  const oracleNetwork = effectiveOracle?.network === 'unix-socket';
  let targetLanguageHostPaths: Awaited<ReturnType<typeof resolveLanguageHostPaths>> | undefined;
  let oracleLanguageHostPaths: Awaited<ReturnType<typeof resolveLanguageHostPaths>> | undefined;
  const oracleLogsBase = join(resolve(spec.stateDir), 'oracle-logs');
  let oracleSocketDir: string | undefined;
  let oracleNetworkDir: string | undefined;
  return withSandbox(spec, 'check-', env.cwd, env.signal, {
    sharedCache: true,
    beforeClone: async root => {
      oracleNetworkDir = oracleNetwork ? join(root, 'oracle-network') : undefined;
      oracleSocketDir = oracleNetworkDir && join(oracleNetworkDir, 'sockets');
      if (oracleSocketDir) await mkdir(oracleSocketDir, { recursive: true, mode: 0o700 });
    },
  }, async ctx => {
    let cachedFiles: Promise<readonly string[]> | undefined;
    return fn({
      cwd: ctx.cwd,
      adapter: ctx.adapter,
      getFiles() {
        cachedFiles ??= listFiles(ctx.cwd, ctx.adapter);
        return cachedFiles;
      },
      async exec(command, vars, options = {}) {
        let oracleLogDir: string | undefined;
        let stdoutLog: OracleLogStream | undefined;
        let stderrLog: OracleLogStream | undefined;
        let oracleReadableRoots: string[] = [];
        let services: OracleServiceCluster | undefined;
        let result: SandboxExecResult;
        try {
          const languageHostPaths = options.oracle
            ? (oracleLanguageHostPaths ??= await resolveLanguageHostPaths(
                spec,
                process.env,
                [...spec.source.languages, spec.target.language],
              ))
            : (targetLanguageHostPaths ??= await resolveLanguageHostPaths(
                spec,
                process.env,
                [spec.target.language],
              ));
          if (options.oracle) {
            oracleReadableRoots = await resolveReadablePathRoots(
              [spec.source.path, ...(effectiveOracle?.readablePaths ?? [])],
              spec.stateDir,
            );
            await mkdir(oracleLogsBase, { recursive: true, mode: 0o700 });
            oracleLogDir = await mkdtemp(join(oracleLogsBase, 'run-'));
            [stdoutLog, stderrLog] = await Promise.all([
              openExclusiveLogStream(join(oracleLogDir, 'oracle.stdout.log')),
              openExclusiveLogStream(join(oracleLogDir, 'oracle.stderr.log')),
            ]);
            const selectedServices = selectOracleServices(
              effectiveOracle?.services ?? [],
              vars?.RAA_ORACLE_FILTER,
            );
            if (selectedServices.length) {
              services = await startOracleServices(selectedServices, {
                cwd: ctx.cwd,
                env: sanitizeServiceHostEnv(process.env, {
                  ...languageHostPaths.env,
                  ...effectiveOracle?.extraEnv,
                  RAA_SOURCE_PATH: spec.source.path,
                  RAA_TARGET_PATH: ctx.cwd,
                  RAA_ORACLE_LOG_DIR: oracleLogDir,
                }),
                signal: env.signal,
              });
            }
          }
          result = await ctx.exec(command, {
            writableRoots: [
              ctx.cwd,
              ...(options.oracle && oracleNetworkDir ? [oracleNetworkDir] : []),
              ...(oracleLogDir ? [oracleLogDir] : []),
            ],
            readableRoots: [
              ...(options.oracle ? oracleReadableRoots : [env.sourceRoot]),
              ...(options.oracle && effectiveOracle?.managedReadablePaths ? effectiveOracle.managedReadablePaths : []),
              ...languageHostPaths.roots,
              ...(oracleLogDir ? [oracleLogDir] : []),
              ...(options.readableRoots ?? []),
            ],
            timeoutMs: options.oracle ? effectiveOracle?.timeoutMs : undefined,
            network: options.oracle ? effectiveOracle?.network : undefined,
            confinement: options.oracle ? effectiveOracle?.confinement : undefined,
            unixSocketDir: options.oracle ? oracleSocketDir : undefined,
            forwardHostPorts: options.oracle ? services?.ports : undefined,
            defaultVars: options.oracle ? services?.env : undefined,
            signal: options.oracle ? services?.signal : undefined,
            onOutput: oracleLogDir
              ? (chunk, stream) => {
                  if (stream === 'stdout') stdoutLog?.write(chunk);
                  else stderrLog?.write(chunk);
                }
              : undefined,
            maxBuffer: oracleLogDir ? ORACLE_SUMMARY_BUFFER_BYTES : NON_ORACLE_MAX_BUFFER_BYTES,
            vars: {
              ...languageHostPaths.env,
              ...(options.oracle ? effectiveOracle?.extraEnv : undefined),
              RAA_SOURCE_PATH: options.oracle ? spec.source.path : env.sourceRoot,
              RAA_TARGET_PATH: ctx.cwd,
              RAA_ORACLE_SOCKET_DIR: options.oracle ? oracleSocketDir : undefined,
              RAA_ORACLE_LOG_DIR: oracleLogDir,
              ...vars,
            },
          });
          if (services?.signal.aborted && !env.signal.aborted) {
            services.signal.throwIfAborted();
          }
        } catch (error) {
          await Promise.allSettled([stdoutLog?.close(), stderrLog?.close()]);
          const serviceCrashed = Boolean(services?.signal.aborted && !env.signal.aborted);
          if (oracleLogDir && !serviceCrashed) await removeTree(oracleLogDir);
          throw error;
        } finally {
          await services?.close();
        }
        if (oracleLogDir) {
          await Promise.all([stdoutLog?.close(), stderrLog?.close()]);
          const shouldDiscard = result.cancelled
            || (!result.timedOut && !result.signal && result.exitCode === 0);
          if (shouldDiscard) {
            await removeTree(oracleLogDir);
            return result;
          }
          return { ...result, logDir: oracleLogDir };
        }
        return result;
      },
    });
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
  await withSandbox(spec, 'fmt-', cwd, signal, {}, async ctx => {
    let allowed: string[];
    if (formatAll) {
      allowed = await listFiles(ctx.cwd, ctx.adapter);
    } else {
      allowed = [];
      for (const file of validatedPaths) {
        if (isIgnoredPath(ctx.adapter, file)) continue;
        if ((await statIfPresent(join(ctx.cwd, file)))?.isFile()) allowed.push(file);
      }
    }
    if (!allowed.length) return;
    const result = await ctx.exec(command, { maxBuffer: NON_ORACLE_MAX_BUFFER_BYTES });
    signal.throwIfAborted();
    if (result.timedOut || result.cancelled || result.signal || result.exitCode !== 0) return;
    for (const file of allowed) {
      const src = join(ctx.cwd, file);
      if (!(await statIfPresent(src))?.isFile()) continue;
      const dst = join(cwd, file);
      const dstStat = await statIfPresent(dst);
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
  return withSandbox(spec, 'rec-', cwd, signal, { sharedCache: true }, async ctx => {
    const files = await listFiles(ctx.cwd, ctx.adapter);
    const runner: SandboxCommandRunner = async (command, vars, options) => {
      const result = await ctx.exec(command, {
        vars,
        writableRoots: options?.readOnly ? [] : [ctx.cwd],
        maxBuffer: NON_ORACLE_MAX_BUFFER_BYTES,
      });
      signal.throwIfAborted();
      if (result.timedOut || result.cancelled || result.signal) {
        throw new Error('Lockfile reconciliation timed out or was interrupted');
      }
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode } satisfies CommandOutput;
    };
    const candidates = await fn(ctx.cwd, files, runner);
    signal.throwIfAborted();
    const updated: string[] = [];
    for (const raw of new Set(candidates)) {
      const file = relPath.parse(raw);
      const src = join(ctx.cwd, file);
      const dst = join(cwd, file);
      const srcStat = await statIfPresent(src);
      const dstStat = await statIfPresent(dst);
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
