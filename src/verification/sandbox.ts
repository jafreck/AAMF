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
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  Sandbox,
  type LoopbackListener,
  type NetworkPolicy,
  type SandboxExecResult,
} from '@cadre-dev/framework/sandbox';
import { cloneDirCow } from '@cadre-dev/workspace';
import type { OracleConfinement, OracleNetwork, Spec } from '../config.ts';
import {
  oracleReportSchema,
  path as relPath,
  type Environment,
  type OracleReport,
  type OracleServiceLease,
  type OracleServiceSession,
} from '../contracts.ts';
import {
  cacheEnvironment,
  isIgnoredPath,
  language,
  sharedCacheEnvironment,
  type CommandOutput,
  type LanguageAdapter,
  type SandboxCommandRunner,
} from '../languages/index.ts';
import { containsPath, errorCode, makeWritableRecursive, preservesPosixMode, verifyConfinement } from '../platform.ts';
import {
  selectServicesForFilter,
  startOracleServices,
  type OracleServiceCluster,
} from './services.ts';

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

export interface SandboxJobResult extends SandboxExecResult {
  readonly logDir?: string;
  readonly oracleReport?: OracleReport;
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
      readonly oracleFilter?: string;
      readonly serviceSession?: OracleServiceSession;
      readonly readableRoots?: readonly string[];
    },
  ): Promise<SandboxJobResult>;
}

function resolveSandboxNetwork(
  network: OracleNetwork | undefined,
  loopbackListeners: readonly LoopbackListener[] | undefined,
  forwardHostPorts?: readonly number[],
): NetworkPolicy {
  if (network === 'loopback') {
    if (loopbackListeners?.length) {
      throw new Error('loopback network mode cannot be combined with explicit loopbackListeners');
    }
    return forwardHostPorts?.length
      ? { mode: 'loopback', forwardHostPorts }
      : { mode: 'loopback' };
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
      readonly forwardHostPorts?: readonly number[];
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
          network: resolveSandboxNetwork(
            execOptions.network,
            execOptions.loopbackListeners,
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
          env,
        });
      },
    });
  } finally {
    await removeTree(root);
  }
}

async function resolveExistingReadableRoots(rawPath: string | undefined): Promise<string[]> {
  if (!rawPath) return [];
  const resolved = resolve(rawPath);
  try {
    const canonical = await realpath(resolved);
    return canonical === resolved ? [resolved] : [resolved, canonical];
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
}

async function readOracleReportIfPresent(
  oracleLogDir: string,
  reportFile: string | undefined,
): Promise<OracleReport | undefined> {
  const rel = reportFile ?? 'report.json';
  const lexicalTarget = resolve(oracleLogDir, rel);
  if (!containsPath(oracleLogDir, lexicalTarget)) return undefined;
  let canonicalDir: string;
  let canonicalTarget: string;
  try {
    [canonicalDir, canonicalTarget] = await Promise.all([
      realpath(oracleLogDir),
      realpath(lexicalTarget),
    ]);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  if (!containsPath(canonicalDir, canonicalTarget)) return undefined;
  let raw: string;
  try {
    raw = await readFile(canonicalTarget, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = oracleReportSchema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

export async function runInSandbox<T>(
  spec: Spec,
  env: Environment,
  fn: (job: SandboxJob) => Promise<T>,
): Promise<T> {
  const oracleAssets = spec.target.oracle?.assetsPath;
  const oracleNetwork = spec.target.oracle?.network === 'unix-socket';
  const envPathNames = spec.target.oracle?.readableEnvPaths ?? [];
  const envPathRoots: string[] = [];
  const envPathVars: Record<string, string> = {};
  for (const name of envPathNames) {
    const raw = process.env[name];
    if (!raw) continue;
    const roots = await resolveExistingReadableRoots(raw);
    if (roots.length > 0) {
      envPathRoots.push(...roots);
      envPathVars[name] = raw;
    }
  }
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
    const files = await listFiles(ctx.cwd, ctx.adapter);
    return fn({
      cwd: ctx.cwd,
      files,
      adapter: ctx.adapter,
      async exec(command, vars, options = {}) {
        let oracleLogDir: string | undefined;
        let transientServices: OracleServiceCluster | undefined;
        let serviceLease: OracleServiceLease | undefined;
        let result: SandboxExecResult;
        try {
          if (options.oracle) {
            await mkdir(oracleLogsBase, { recursive: true, mode: 0o700 });
            oracleLogDir = await mkdtemp(join(oracleLogsBase, 'run-'));
            const configuredServices = spec.target.oracle?.services;
            if (configuredServices?.length) {
              if (options.serviceSession) {
                serviceLease = await options.serviceSession.acquire({
                  cwd: env.sourceRoot,
                  env: {
                    ...process.env,
                    RAA_SOURCE_PATH: env.sourceRoot,
                    RAA_ORACLE_ASSETS: oracleAssets,
                  },
                  oracleFilter: options.oracleFilter,
                  signal: env.signal,
                });
              } else {
                const selectedServices = selectServicesForFilter(configuredServices, options.oracleFilter);
                if (selectedServices.length > 0) {
                  transientServices = await startOracleServices(selectedServices, {
                    cwd: env.cwd,
                    env: {
                      ...process.env,
                      RAA_SOURCE_PATH: env.sourceRoot,
                      RAA_TARGET_PATH: ctx.cwd,
                      RAA_ORACLE_ASSETS: oracleAssets,
                      RAA_ORACLE_LOG_DIR: oracleLogDir,
                    },
                    signal: env.signal,
                  });
                  serviceLease = transientServices;
                }
              }
            }
          }
          result = await ctx.exec(command, {
            writableRoots: [
              ctx.cwd,
              ...(options.oracle && oracleNetworkDir ? [oracleNetworkDir] : []),
              ...(oracleLogDir ? [oracleLogDir] : []),
            ],
            readableRoots: [
              env.sourceRoot,
              ...(oracleAssets ? [oracleAssets] : []),
              ...(options.oracle ? envPathRoots : []),
              ...(oracleLogDir ? [oracleLogDir] : []),
              ...(options.readableRoots ?? []),
            ],
            timeoutMs: options.oracle ? spec.target.oracle?.timeoutMs : undefined,
            network: options.oracle ? spec.target.oracle?.network : undefined,
            confinement: options.oracle ? spec.target.oracle?.confinement : undefined,
            unixSocketDir: options.oracle ? oracleSocketDir : undefined,
            loopbackListeners: options.oracle ? spec.target.oracle?.loopbackListeners : undefined,
            forwardHostPorts: options.oracle ? serviceLease?.ports : undefined,
            vars: {
              RAA_SOURCE_PATH: env.sourceRoot,
              RAA_TARGET_PATH: ctx.cwd,
              RAA_ORACLE_ASSETS: oracleAssets,
              RAA_ORACLE_SOCKET_DIR: options.oracle ? oracleSocketDir : undefined,
              RAA_ORACLE_LOG_DIR: oracleLogDir,
              ...(options.oracle ? envPathVars : undefined),
              ...serviceLease?.env,
              ...vars,
            },
          });
        } catch (error) {
          if (oracleLogDir) await removeTree(oracleLogDir);
          throw error;
        } finally {
          await transientServices?.close();
        }
        if (oracleLogDir) {
          const oracleReport = await readOracleReportIfPresent(oracleLogDir, spec.target.oracle?.reportFile);
          if (
            !result.timedOut
            && !result.cancelled
            && !result.signal
            && result.exitCode === 0
          ) {
            await removeTree(oracleLogDir);
            return oracleReport ? { ...result, oracleReport } : result;
          }
          await Promise.all([
            writeFile(join(oracleLogDir, 'oracle.stdout.log'), result.stdout, 'utf8'),
            writeFile(join(oracleLogDir, 'oracle.stderr.log'), result.stderr, 'utf8'),
          ]);
          return { ...result, logDir: oracleLogDir, ...(oracleReport ? { oracleReport } : {}) };
        }
        return result;
      },
    });
  });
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
