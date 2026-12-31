import { delimiter, dirname, join, resolve } from 'node:path';
import { Sandbox, type NetworkPolicy, type SandboxExecResult } from '@cadre-dev/framework/sandbox';
import type { OracleConfinement, OracleNetwork, Spec } from '../config.ts';
import { path as relPath, type Environment } from '../contracts.ts';
import {
  chmodPath,
  cloneDirectory,
  cloneDirectoryCow,
  createDir,
  createTempDir,
  ensureDir,
  listFilesBounded,
  lstatIfPresent,
  openExclusiveLogStream,
  pathsOverlap,
  readBytesFile,
  realpathIfPresent,
  realpathPath,
  removeTree as removeDirectoryTree,
  resolveCanonicalPath,
  unlinkIfPresent,
  withTempDir,
  writeBytesFile,
  type ExclusiveLogStream,
} from '../fs.ts';
import {
  cacheEnvironment,
  isIgnoredPath,
  language,
  sharedCacheEnvironment,
  type CommandOutput,
  type LanguageAdapter,
  type SandboxCommandRunner,
} from '../languages/index.ts';
import { preservesPosixMode, verifyConfinement } from '../platform.ts';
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

async function removeTree(root: string) {
  try {
    await removeDirectoryTree(root);
  } catch (error) {
    process.emitWarning(`Failed to remove sandbox directory ${root}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function listFiles(root: string, adapter?: LanguageAdapter): Promise<string[]> {
  return listFilesBounded(root, {
    includeSymlinks: true,
    exclude: (rel, isDir) => rel === '.git' || Boolean(adapter && isIgnoredPath(adapter, rel, isDir)),
  });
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
  return withTempDir(base, prefix, async root => {
    const cwd = join(root, 'tree');
    const scratch = join(root, 'scratch');
    await createDir(cwd);
    await createDir(scratch);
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
      && Object.keys(adapter.env.sharedCache).length > 0
      ? await lstatIfPresent(sharedCacheSource)
      : undefined;
    if (sharedCacheStat?.isSymbolicLink()) {
      throw new Error(`Refusing to clone symlinked shared cache: ${sharedCacheSource}`);
    }
    const sharedCacheRoot = sharedCacheStat?.isDirectory()
      ? join(root, 'shared-cache')
      : undefined;
    if (sharedCacheRoot) {
      const canonicalShared = await realpathPath(sharedCacheSource);
      if (!await cloneDirectoryCow(canonicalShared, sharedCacheRoot)) {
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
    await verifyConfinement(sandbox, state, `sandbox:${spec.target.path}:${spec.source.path}`);
    let unconfinedSandbox: Sandbox | undefined;
    return fn({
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
  }, {
    onCleanupError: (dir, error) => {
      process.emitWarning(`Failed to remove sandbox directory ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    },
  });
}

async function resolveReadablePathRoots(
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
      : await realpathPath(resolved);
    if (canonical === undefined) continue;
    if (pathsOverlap(canonicalState, resolved) || pathsOverlap(canonicalState, canonical)) {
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

export async function runInSandbox<T>(
  spec: Spec,
  env: Environment,
  fn: (job: SandboxJob) => Promise<T>,
): Promise<T> {
  const oracleNetwork = spec.target.oracle?.network === 'unix-socket';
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
      if (oracleSocketDir) await ensureDir(oracleSocketDir, 0o700);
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
        let stdoutLog: ExclusiveLogStream | undefined;
        let stderrLog: ExclusiveLogStream | undefined;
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
              [spec.source.path, ...(spec.target.oracle?.readablePaths ?? [])],
              spec.stateDir,
            );
            oracleLogDir = await createTempDir(oracleLogsBase, 'run-');
            [stdoutLog, stderrLog] = await Promise.all([
              openExclusiveLogStream(join(oracleLogDir, 'oracle.stdout.log')),
              openExclusiveLogStream(join(oracleLogDir, 'oracle.stderr.log')),
            ]);
            const selectedServices = selectOracleServices(
              spec.target.oracle?.services ?? [],
              vars?.RAA_ORACLE_FILTER,
            );
            if (selectedServices.length) {
              services = await startOracleServices(selectedServices, {
                cwd: ctx.cwd,
                env: sanitizeServiceHostEnv(process.env, {
                  ...languageHostPaths.env,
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
              ...languageHostPaths.roots,
              ...(oracleLogDir ? [oracleLogDir] : []),
              ...(options.readableRoots ?? []),
            ],
            timeoutMs: options.oracle ? spec.target.oracle?.timeoutMs : undefined,
            network: options.oracle ? spec.target.oracle?.network : undefined,
            confinement: options.oracle ? spec.target.oracle?.confinement : undefined,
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
        if ((await lstatIfPresent(join(ctx.cwd, file)))?.isFile()) allowed.push(file);
      }
    }
    if (!allowed.length) return;
    const result = await ctx.exec(command, { maxBuffer: NON_ORACLE_MAX_BUFFER_BYTES });
    signal.throwIfAborted();
    if (result.timedOut || result.cancelled || result.signal || result.exitCode !== 0) return;
    for (const file of allowed) {
      const src = join(ctx.cwd, file);
      if (!(await lstatIfPresent(src))?.isFile()) continue;
      const dst = join(cwd, file);
      const dstStat = await lstatIfPresent(dst);
      if (dstStat && !dstStat.isFile()) {
        throw new Error(`Refusing to overwrite non-file path during formatting: ${file}`);
      }
      const next = await readBytesFile(src);
      const prior = dstStat ? await readBytesFile(dst) : undefined;
      if (!prior || !next.equals(prior)) await writeBytesFile(dst, next);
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
      const srcStat = await lstatIfPresent(src);
      const dstStat = await lstatIfPresent(dst);
      if (dstStat && !dstStat.isFile()) {
        throw new Error(`Refusing to modify non-file path during lockfile reconciliation: ${file}`);
      }
      if (!srcStat) {
        if (dstStat) {
          await unlinkIfPresent(dst);
          updated.push(file);
        }
        continue;
      }
      if (!srcStat.isFile()) continue;
      const next = await readBytesFile(src);
      const prior = dstStat ? await readBytesFile(dst) : undefined;
      const srcMode = preservesPosixMode() ? (srcStat.mode & 0o100 ? 0o755 : 0o644) : undefined;
      const dstMode = preservesPosixMode() && dstStat ? (dstStat.mode & 0o100 ? 0o755 : 0o644) : undefined;
      if (!prior || !next.equals(prior) || srcMode !== dstMode) {
        await ensureDir(dirname(dst));
        await writeBytesFile(dst, next);
        if (srcMode !== undefined) await chmodPath(dst, srcMode);
        updated.push(file);
      }
    }
    return updated.sort();
  });
}
