import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { Sandbox, type LoopbackListener, type NetworkPolicy, type SandboxExecResult } from '@cadre-dev/framework/sandbox';
import { cloneDirCow } from '@cadre-dev/workspace';
import type { OracleConfinement, OracleNetwork, Spec } from '../config.ts';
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
import { containsPath, errorCode, makeWritableRecursive, preservesPosixMode, verifyConfinement } from '../platform.ts';
import { resolveRuntimeOracle, type ResolvedRuntimeOracle } from './oracle-manifest.ts';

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
    await rm(root, { recursive: true, force: true });
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'EACCES' && code !== 'EPERM') {
      process.emitWarning(`Failed to remove sandbox directory ${root}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    try {
      await makeWritableRecursive(root);
    } catch (chmodError) {
      process.emitWarning(`Failed to relax permissions in ${root}: ${chmodError instanceof Error ? chmodError.message : String(chmodError)}`);
    }
    try {
      await rm(root, { recursive: true, force: true });
    } catch (retryError) {
      process.emitWarning(`Failed to remove sandbox directory ${root}: ${retryError instanceof Error ? retryError.message : String(retryError)}`);
    }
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

export interface SandboxJob {
  readonly cwd: string;
  readonly files: readonly string[];
  readonly adapter: LanguageAdapter;
  exec(
    command: string,
    vars?: Record<string, string | undefined>,
    options?: {
      readonly oracle?: boolean;
      readonly readableRoots?: readonly string[];
    },
  ): Promise<SandboxExecResult>;
}

function resolveSandboxNetwork(
  network: OracleNetwork | undefined,
  loopbackListeners: readonly LoopbackListener[] | undefined,
): NetworkPolicy {
  if (network === 'loopback') {
    if (loopbackListeners?.length) {
      throw new Error('loopback network mode cannot be combined with explicit loopbackListeners');
    }
    return { mode: 'loopback' };
  }
  return { mode: 'none', listeners: loopbackListeners };
}

interface SandboxContext {
  readonly root: string;
  readonly cwd: string;
  readonly scratch: string;
  readonly adapter: LanguageAdapter;
  exec(
    command: string,
    options?: {
      readonly vars?: Record<string, string | undefined>;
      readonly writableRoots?: readonly string[];
      readonly readableRoots?: readonly string[];
      readonly timeoutMs?: number;
      readonly network?: OracleNetwork;
      readonly confinement?: OracleConfinement;
      readonly unixSocketDir?: string;
      readonly loopbackListeners?: readonly LoopbackListener[];
    },
  ): Promise<SandboxExecResult>;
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
    const sharedCacheSource = join(state, 'sandbox', 'shared-cache');
    const sharedCacheStat = options.sharedCache
      && !spec.checks.offline
      && Object.keys(adapter.env.sharedCache).length > 0
      ? await statIfPresent(sharedCacheSource)
      : undefined;
    if (sharedCacheStat?.isSymbolicLink()) {
      throw new Error(`Refusing to clone symlinked shared cache: ${sharedCacheSource}`);
    }
    const sharedCacheRoot = sharedCacheStat?.isDirectory()
      ? join(root, 'shared-cache')
      : undefined;
    if (sharedCacheRoot) {
      const canonicalShared = await realpath(sharedCacheSource);
      if (!await cloneDirCow(canonicalShared, sharedCacheRoot, { fallbackToCopy: true })) {
        throw new Error(`Cannot clone shared cache ${sharedCacheSource}`);
      }
    }
    const sharedCache = sharedCacheRoot ? sharedCacheEnvironment(adapter, sharedCacheRoot) : undefined;
    const sandbox = new Sandbox({
      mode: 'auto',
      scratchBaseDir: scratch,
      protectedRoots: {
        defaultDenyParentRoots: [state],
        deniedWriteRoots: [spec.target.path, spec.source.path],
      },
    });
    await verifyConfinement(sandbox, state);
    let unconfinedSandbox: Sandbox | undefined;
    return await fn({
      root,
      cwd,
      scratch,
      adapter,
      async exec(command, execOptions = {}) {
        signal.throwIfAborted();
        const direct = directCommand(command);
        const env = {
          CI: '1',
          ...cacheEnvironment(adapter, scratch),
          ...sharedCache,
          PATH: [
            ...adapter.env.localBinDirs.map(dir => join(cwd, dir)),
            dirname(process.execPath),
            process.env.PATH ?? '',
          ].join(delimiter),
          ...(execOptions.confinement === 'none' && !spec.checks.offline ? undefined : adapter.env.offline),
          ...execOptions.vars,
        };
        if (execOptions.confinement === 'none') {
          if (execOptions.loopbackListeners?.length) {
            throw new Error('loopbackListeners requires OS confinement');
          }
          unconfinedSandbox ??= new Sandbox({ mode: 'disabled', scratchBaseDir: scratch });
          return unconfinedSandbox.exec({
            command: direct ? direct.command : command,
            args: direct?.args,
            cwd,
            shell: !direct,
            signal,
            network: { mode: 'none' },
            timeout: { totalMs: execOptions.timeoutMs ?? spec.checks.timeoutMs },
            env,
          });
        }
        return sandbox.exec({
          command: direct ? direct.command : command,
          args: direct?.args,
          cwd,
          shell: !direct,
          signal,
          network: resolveSandboxNetwork(execOptions.network, execOptions.loopbackListeners),
          writableRoots: [
            scratch,
            ...(sharedCacheRoot ? [sharedCacheRoot] : []),
            ...(execOptions.writableRoots ?? [cwd]),
          ],
          readableRoots: [root, ...(execOptions.readableRoots ?? [])],
          timeout: { totalMs: execOptions.timeoutMs ?? spec.checks.timeoutMs },
          unixSocketDir: execOptions.unixSocketDir,
          env,
        });
      },
    });
  } finally {
    await removeTree(root);
  }
}

export async function runInSandbox<T>(
  spec: Spec,
  env: Environment,
  fn: (job: SandboxJob) => Promise<T>,
  oracleOverride?: ResolvedRuntimeOracle,
): Promise<T> {
  const oracle = oracleOverride ?? resolveRuntimeOracle(spec, { allowMissingAuto: true });
  const oracleAssets = oracle?.assetsPath;
  const oracleHarness = oracle?.harnessPath;
  const oracleNetwork = oracle?.network === 'unix-socket';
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
    const files = await listFiles(ctx.cwd, ctx.adapter);
    return fn({
      cwd: ctx.cwd,
      files,
      adapter: ctx.adapter,
      exec(command, vars, options = {}) {
        return ctx.exec(command, {
          writableRoots: [
            ctx.cwd,
            ...(options.oracle && oracleNetworkDir ? [oracleNetworkDir] : []),
          ],
          readableRoots: [
            env.sourceRoot,
            ...(oracleAssets ? [oracleAssets] : []),
            ...(oracleHarness ? [oracleHarness] : []),
            ...(options.readableRoots ?? []),
          ],
          timeoutMs: options.oracle ? oracle?.timeoutMs : undefined,
          network: options.oracle ? oracle?.network : undefined,
          confinement: options.oracle ? oracle?.confinement : undefined,
          unixSocketDir: options.oracle ? oracleSocketDir : undefined,
          loopbackListeners: options.oracle ? oracle?.loopbackListeners : undefined,
          vars: {
            RAA_SOURCE_PATH: env.sourceRoot,
            RAA_TARGET_PATH: ctx.cwd,
            RAA_ORACLE_ASSETS: oracleAssets,
            RAA_ORACLE_HARNESS: options.oracle ? oracleHarness : undefined,
            RAA_ORACLE_SOCKET_DIR: options.oracle ? oracleSocketDir : undefined,
            ...vars,
          },
        });
      },
    });
  });
}

async function collectLocalBinContext(
  sourceRoot: string,
  adapters: readonly LanguageAdapter[],
): Promise<{ readonly pathDirs: string[]; readonly readRoots: string[] }> {
  const pathDirs: string[] = [];
  const readRoots = new Set<string>();
  const userHome = resolve(homedir());
  const seenDirs = new Set<string>();

  for (const adapter of adapters) {
    for (const rel of adapter.env.localBinDirs) {
      const binDir = join(sourceRoot, rel);
      if (seenDirs.has(binDir)) continue;
      seenDirs.add(binDir);
      const binStat = await statIfPresent(binDir);
      if (!binStat?.isDirectory()) continue;
      pathDirs.push(binDir);
      let entries;
      try {
        entries = await readdir(binDir, { withFileTypes: true });
      } catch (error) {
        if (errorCode(error) === 'ENOENT' || errorCode(error) === 'EACCES') continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isSymbolicLink()) continue;
        let resolvedTarget: string;
        try {
          resolvedTarget = await realpath(join(binDir, entry.name));
        } catch (error) {
          if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') continue;
          throw error;
        }
        if (containsPath(sourceRoot, resolvedTarget)) continue;
        const targetDir = dirname(resolvedTarget);
        if (targetDir !== userHome && !containsPath(targetDir, userHome)) {
          readRoots.add(targetDir);
        }
        const dirName = basename(targetDir).toLowerCase();
        if (dirName === 'bin' || dirName === 'scripts') {
          const prefixDir = dirname(targetDir);
          if (
            prefixDir !== targetDir
            && prefixDir !== userHome
            && dirname(prefixDir) !== userHome
            && !containsPath(prefixDir, userHome)
            && dirname(prefixDir) !== prefixDir
          ) {
            readRoots.add(prefixDir);
          }
        }
      }
    }
  }
  return { pathDirs, readRoots: [...readRoots] };
}

async function copyCaptureTree(stagingDir: string, destDir: string, signal: AbortSignal): Promise<string[]> {
  const copied: string[] = [];
  async function walk(relDir: string): Promise<void> {
    const current = relDir ? join(stagingDir, relDir) : stagingDir;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      signal.throwIfAborted();
      const rel = relDir ? posix.join(relDir, entry.name) : entry.name;
      const src = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Refusing to copy symlink from capture directory: ${rel}`);
      }
      if (entry.isDirectory()) {
        await walk(rel);
      } else if (entry.isFile()) {
        const safeRel = relPath.parse(rel);
        const dst = join(destDir, safeRel);
        const dstStat = await statIfPresent(dst);
        if (dstStat && (dstStat.isSymbolicLink() || !dstStat.isFile())) {
          throw new Error(`Refusing to overwrite non-file path during capture copy-back: ${safeRel}`);
        }
        await mkdir(dirname(dst), { recursive: true });
        await copyFile(src, dst);
        copied.push(safeRel);
      }
    }
  }
  await walk('');
  return copied.sort();
}

export interface CertifySandboxOptions {
  readonly oracleAssets?: string;
  readonly captureDestDir?: string;
  readonly network?: OracleNetwork;
  readonly confinement?: OracleConfinement;
  readonly loopbackListeners?: readonly LoopbackListener[];
  readonly timeoutMs?: number;
  readonly readableRoots?: readonly string[];
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
}

export interface CertifySandboxJob {
  readonly cwd: string;
  readonly sourceRoot: string;
  readonly scratch: string;
  readonly captureDir?: string;
  exec(
    command: string,
    options?: {
      readonly cwd?: string;
      readonly vars?: Readonly<Record<string, string | undefined>>;
      readonly timeoutMs?: number;
      readonly network?: OracleNetwork;
      readonly confinement?: OracleConfinement;
      readonly loopbackListeners?: readonly LoopbackListener[];
      readonly readableRoots?: readonly string[];
    },
  ): Promise<SandboxExecResult>;
  commitCapture(): Promise<readonly string[]>;
}

export async function runCertifyInSandbox<T>(
  spec: Spec,
  signal: AbortSignal,
  options: CertifySandboxOptions,
  fn: (job: CertifySandboxJob) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const state = resolve(spec.stateDir);
  const sourceRoot = await realpath(spec.source.path);
  const base = join(state, 'checks');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, 'certify-'));
  try {
    const workDir = join(root, 'work');
    const scratch = join(root, 'scratch');
    await mkdir(workDir, { mode: 0o700 });
    await mkdir(scratch, { mode: 0o700 });
    const captureStagingDir = options.captureDestDir ? join(root, 'capture') : undefined;
    if (captureStagingDir) await mkdir(captureStagingDir, { mode: 0o700 });
    const oracleNetworkDir = options.network === 'unix-socket' ? join(root, 'oracle-network') : undefined;
    const oracleSocketDir = oracleNetworkDir ? join(oracleNetworkDir, 'sockets') : undefined;
    if (oracleSocketDir) await mkdir(oracleSocketDir, { recursive: true, mode: 0o700 });

    const adapters = sourceAdapters(spec);
    const localBin = await collectLocalBinContext(sourceRoot, adapters);
    const cacheEnv: Record<string, string> = {};
    const offlineEnv: Record<string, string> = {};
    for (const adapter of adapters) {
      Object.assign(cacheEnv, cacheEnvironment(adapter, join(scratch, 'cache', adapter.id)));
      Object.assign(offlineEnv, adapter.env.offline);
    }

    const sharedCacheSource = join(state, 'sandbox', 'shared-cache');
    const hasSharedCache = adapters.some(adapter => Object.keys(adapter.env.sharedCache).length > 0);
    const sharedCacheStat = !spec.checks.offline && hasSharedCache
      ? await statIfPresent(sharedCacheSource)
      : undefined;
    if (sharedCacheStat?.isSymbolicLink()) {
      throw new Error(`Refusing to clone symlinked shared cache: ${sharedCacheSource}`);
    }
    const sharedCacheRoot = sharedCacheStat?.isDirectory() ? join(root, 'shared-cache') : undefined;
    if (sharedCacheRoot) {
      const canonicalShared = await realpath(sharedCacheSource);
      if (!await cloneDirCow(canonicalShared, sharedCacheRoot, { fallbackToCopy: true })) {
        throw new Error(`Cannot clone shared cache ${sharedCacheSource}`);
      }
    }
    const sharedCacheEnv: Record<string, string> = {};
    if (sharedCacheRoot) {
      for (const adapter of adapters) {
        Object.assign(sharedCacheEnv, sharedCacheEnvironment(adapter, sharedCacheRoot));
      }
    }

    let confinedSandbox: Sandbox | undefined;
    let unconfinedSandbox: Sandbox | undefined;
    const getConfinedSandbox = async () => {
      if (!confinedSandbox) {
        confinedSandbox = new Sandbox({
          mode: 'auto',
          scratchBaseDir: scratch,
          protectedRoots: {
            defaultDenyParentRoots: [state],
            deniedWriteRoots: [spec.target.path, spec.source.path, sourceRoot],
          },
        });
        await verifyConfinement(confinedSandbox, state);
      }
      return confinedSandbox;
    };

    const job: CertifySandboxJob = {
      cwd: workDir,
      sourceRoot,
      scratch,
      captureDir: captureStagingDir,
      async exec(command, execOptions = {}) {
        signal.throwIfAborted();
        const direct = directCommand(command);
        const effectiveConfinement = execOptions.confinement ?? options.confinement ?? 'confined';
        const effectiveNetwork = execOptions.network ?? options.network;
        const effectiveListeners = execOptions.loopbackListeners ?? options.loopbackListeners;
        const effectiveTimeout = execOptions.timeoutMs ?? options.timeoutMs ?? spec.checks.timeoutMs;
        const execCwd = execOptions.cwd ?? workDir;
        const env: Record<string, string | undefined> = {
          CI: '1',
          ...cacheEnv,
          ...sharedCacheEnv,
          PATH: [
            ...localBin.pathDirs,
            dirname(process.execPath),
            process.env.PATH ?? '',
          ].join(delimiter),
          ...(effectiveConfinement === 'none' && !spec.checks.offline ? undefined : offlineEnv),
          RAA_SOURCE_PATH: sourceRoot,
          RAA_ORACLE_ASSETS: options.oracleAssets,
          RAA_ORACLE_CAPTURE_DIR: captureStagingDir,
          RAA_ORACLE_SOCKET_DIR: oracleSocketDir,
          ...options.extraEnv,
          ...execOptions.vars,
        };
        if (effectiveConfinement === 'none') {
          if (effectiveListeners?.length) {
            throw new Error('loopbackListeners requires OS confinement');
          }
          unconfinedSandbox ??= new Sandbox({ mode: 'disabled', scratchBaseDir: scratch });
          return unconfinedSandbox.exec({
            command: direct ? direct.command : command,
            args: direct?.args,
            cwd: execCwd,
            shell: !direct,
            signal,
            network: { mode: 'none' },
            timeout: { totalMs: effectiveTimeout },
            env,
          });
        }
        const sandbox = await getConfinedSandbox();
        return sandbox.exec({
          command: direct ? direct.command : command,
          args: direct?.args,
          cwd: execCwd,
          shell: !direct,
          signal,
          network: resolveSandboxNetwork(effectiveNetwork, effectiveListeners),
          writableRoots: [
            workDir,
            scratch,
            ...(captureStagingDir ? [captureStagingDir] : []),
            ...(sharedCacheRoot ? [sharedCacheRoot] : []),
            ...(oracleNetworkDir ? [oracleNetworkDir] : []),
          ],
          readableRoots: [
            root,
            sourceRoot,
            ...localBin.readRoots,
            ...(options.oracleAssets ? [options.oracleAssets] : []),
            ...(options.readableRoots ?? []),
            ...(execOptions.readableRoots ?? []),
          ],
          timeout: { totalMs: effectiveTimeout },
          unixSocketDir: oracleSocketDir,
          env,
        });
      },
      async commitCapture() {
        if (!captureStagingDir || !options.captureDestDir) return [];
        return copyCaptureTree(captureStagingDir, options.captureDestDir, signal);
      },
    };

    return await fn(job);
  } finally {
    await removeTree(root);
  }
}

export async function formatInSandbox(
  spec: Spec,
  cwd: string,
  targetPaths: readonly string[],
  command: string,
  signal: AbortSignal,
): Promise<void> {
  if (!targetPaths.length) return;
  await withSandbox(spec, 'fmt-', cwd, signal, {}, async ctx => {
    const existing = new Set(await listFiles(ctx.cwd, ctx.adapter));
    const allowed = targetPaths.includes('.') ? [...existing] : targetPaths.filter(file => existing.has(file));
    if (!allowed.length) return;
    const result = await ctx.exec(command);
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
