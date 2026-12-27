import { constants, existsSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { posix } from 'node:path';
import { Sandbox, type LoopbackListener, type SandboxExecResult } from '@cadre-dev/framework/sandbox';
import { cloneDirCow } from '@cadre-dev/workspace';
import type { Spec } from '../config.ts';
import { path as relPath, type Environment } from '../contracts.ts';
import {
  cacheEnvironment,
  language,
  sharedCacheEnvironment,
  type CommandOutput,
  type LanguageAdapter,
  type SandboxCommandRunner,
} from '../languages/index.ts';
import { makeWritableRecursive, preservesPosixMode } from '../platform.ts';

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
  if (!command.trim() || /[&|<>^%$`\r\n]/.test(command) || /![A-Za-z_]\w*!/.test(command)) return undefined;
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
          if (token.endsWith('\\')) return undefined;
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
        if (command[i] === '"' || command[i] === "'" || command[i] === ';') return undefined;
        token += command[i++];
      }
      tokens.push(token);
    }
  }
  const executable = tokens[0];
  if (!executable || SHELL_BUILTINS.has(executable.toLowerCase()) || /\.(?:cmd|bat)$/i.test(executable)) {
    return undefined;
  }
  return { command: executable, args: tokens.slice(1) };
}

async function assertNoSymlinks(src: string, exclude: readonly string[], signal: AbortSignal): Promise<void> {
  for (const entry of await readdir(src, { withFileTypes: true })) {
    signal.throwIfAborted();
    const from = join(src, entry.name);
    if (exclude.includes(from)) continue;
    if (entry.isSymbolicLink()) throw new Error(`Refusing to copy symlink into sandbox: ${from}`);
    if (entry.isDirectory()) await assertNoSymlinks(from, exclude, signal);
  }
}

export async function cloneDirectory(src: string, dest: string, exclude: readonly string[], signal: AbortSignal) {
  for (const entry of await readdir(src, { withFileTypes: true })) {
    signal.throwIfAborted();
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (exclude.includes(from)) continue;
    if (entry.isSymbolicLink()) throw new Error(`Refusing to copy symlink into sandbox: ${from}`);
    if (!entry.isDirectory()) {
      await copyFile(from, to, constants.COPYFILE_FICLONE);
    } else if (exclude.some(item => item.startsWith(from + sep))) {
      await mkdir(to);
      await cloneDirectory(from, to, exclude, signal);
    } else {
      await assertNoSymlinks(from, exclude, signal);
      if (!await cloneDirCow(from, to, { fallbackToCopy: true })) {
        throw new Error(`Cannot copy ${from}`);
      }
    }
  }
}

async function removeTree(root: string) {
  try {
    await rm(root, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM') throw error;
    await makeWritableRecursive(root);
    await rm(root, { recursive: true, force: true });
  }
}

async function statIfPresent(target: string) {
  return lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

export async function listFiles(root: string, excludeAbs?: string): Promise<string[]> {
  const result: string[] = [];
  const skip = excludeAbs ? resolve(excludeAbs) : undefined;
  async function walk(dir: string) {
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      if (!dir && entry.name === '.git') continue;
      const rel = dir ? posix.join(dir, entry.name) : entry.name;
      const abs = join(root, rel);
      if (skip && abs === skip) continue;
      if (entry.isDirectory()) await walk(rel);
      else if (entry.isFile() || entry.isSymbolicLink()) result.push(rel);
    }
  }
  await walk('');
  return result.sort();
}

export interface SandboxJob {
  readonly cwd: string;
  readonly root: string;
  readonly files: readonly string[];
  readonly adapter: LanguageAdapter;
  exec(
    command: string,
    vars?: Record<string, string | undefined>,
    options?: {
      readonly oracle?: boolean;
      readonly readOnly?: boolean;
      readonly timeoutMs?: number;
      readonly readableRoots?: readonly string[];
    },
  ): Promise<SandboxExecResult>;
}

interface SandboxContext {
  readonly root: string;
  readonly cwd: string;
  readonly scratch: string;
  readonly adapter: LanguageAdapter;
  readonly offline: boolean;
  exec(
    command: string,
    options?: {
      readonly vars?: Record<string, string | undefined>;
      readonly writableRoots?: readonly string[];
      readonly readableRoots?: readonly string[];
      readonly timeoutMs?: number;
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
    await cloneDirectory(resolve(sourceCwd), cwd, [join(resolve(sourceCwd), '.git'), state], signal);
    const offline = spec.checks.offline;
    const sharedCacheSource = join(state, 'sandbox', 'shared-cache');
    const sharedCacheRoot = options.sharedCache
      && !offline
      && Object.keys(adapter.env.sharedCache).length > 0
      && existsSync(sharedCacheSource)
      ? join(scratch, 'shared-cache')
      : undefined;
    if (sharedCacheRoot && !await cloneDirCow(sharedCacheSource, sharedCacheRoot, { fallbackToCopy: true })) {
      throw new Error(`Cannot clone shared cache ${sharedCacheSource}`);
    }
    const sharedCache = sharedCacheRoot ? sharedCacheEnvironment(adapter, sharedCacheRoot) : undefined;
    const sandbox = new Sandbox({
      mode: 'auto',
      scratchBaseDir: scratch,
      protectedRoots: { defaultDenyParentRoots: [state] },
    });
    return await fn({
      root,
      cwd,
      scratch,
      adapter,
      offline,
      async exec(command, execOptions = {}) {
        signal.throwIfAborted();
        const direct = directCommand(command);
        return sandbox.exec({
          command: direct ? direct.command : command,
          args: direct?.args,
          cwd,
          shell: !direct,
          signal,
          network: {
            mode: 'none',
            ...(execOptions.loopbackListeners ? { listeners: execOptions.loopbackListeners } : {}),
          },
          writableRoots: [scratch, ...(execOptions.writableRoots ?? [cwd])],
          readableRoots: [root, ...(execOptions.readableRoots ?? [])],
          timeout: { totalMs: execOptions.timeoutMs ?? spec.checks.timeoutMs },
          unixSocketDir: execOptions.unixSocketDir,
          env: {
            CI: '1',
            ...cacheEnvironment(adapter, scratch),
            ...sharedCache,
            PATH: [
              ...adapter.env.localBinDirs.map(dir => join(cwd, dir)),
              dirname(process.execPath),
              process.env.PATH ?? '',
            ].join(delimiter),
            ...(!sandbox.confined && { TMPDIR: scratch, ...(!preservesPosixMode() && { TEMP: scratch, TMP: scratch }) }),
            ...(offline && adapter.env.offline),
            ...execOptions.vars,
          },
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
): Promise<T> {
  const oracleAssets = spec.target.oracle?.assetsPath;
  const oracleNetwork = spec.target.oracle?.network === 'unix-socket';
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
    const files = await listFiles(ctx.cwd);
    return fn({
      cwd: ctx.cwd,
      root: ctx.root,
      files,
      adapter: ctx.adapter,
      exec(command, vars, options = {}) {
        return ctx.exec(command, {
          writableRoots: [
            ...(options.readOnly ? [] : [ctx.cwd]),
            ...(options.oracle && oracleNetworkDir ? [oracleNetworkDir] : []),
          ],
          readableRoots: [
            env.sourceRoot,
            ...(oracleAssets ? [oracleAssets] : []),
            ...(options.readableRoots ?? []),
          ],
          timeoutMs: options.timeoutMs ?? (options.oracle ? spec.target.oracle?.timeoutMs : undefined),
          unixSocketDir: options.oracle ? oracleSocketDir : undefined,
          loopbackListeners: options.oracle ? spec.target.oracle?.loopbackListeners : undefined,
          vars: {
            AAMF_SOURCE_PATH: env.sourceRoot,
            AAMF_TARGET_PATH: ctx.cwd,
            AAMF_ORACLE_ASSETS: oracleAssets,
            AAMF_ORACLE_SOCKET_DIR: options.oracle ? oracleSocketDir : undefined,
            ...vars,
          },
        });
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
  await withSandbox(spec, 'fmt-', cwd, signal, {}, async ctx => {
    const existing = new Set(await listFiles(ctx.cwd));
    const allowed = targetPaths.includes('.') ? [...existing] : targetPaths.filter(file => existing.has(file));
    if (!allowed.length) return;
    const result = await ctx.exec(command);
    signal.throwIfAborted();
    if (result.timedOut || result.cancelled || result.signal || result.exitCode !== 0) return;
    for (const file of allowed) {
      const src = join(ctx.cwd, file);
      if (!(await statIfPresent(src))?.isFile()) continue;
      const dst = join(cwd, file);
      const next = await readFile(src);
      const prior = await readFile(dst).catch(() => undefined);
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
    offline: boolean,
  ) => Promise<readonly string[]>,
): Promise<readonly string[]> {
  return withSandbox(spec, 'rec-', cwd, signal, { sharedCache: true }, async ctx => {
    const files = await listFiles(ctx.cwd);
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
    const candidates = await fn(ctx.cwd, files, runner, ctx.offline);
    signal.throwIfAborted();
    const updated: string[] = [];
    for (const raw of new Set(candidates)) {
      const file = relPath.parse(raw);
      const src = join(ctx.cwd, file);
      const dst = join(cwd, file);
      const srcStat = await statIfPresent(src);
      const dstStat = await statIfPresent(dst);
      if (!srcStat) {
        if (dstStat) {
          await rm(dst, { force: true });
          updated.push(file);
        }
        continue;
      }
      if (!srcStat.isFile()) continue;
      const next = await readFile(src);
      const prior = dstStat?.isFile() ? await readFile(dst) : undefined;
      const srcMode = preservesPosixMode() ? (srcStat.mode & 0o100 ? 0o755 : 0o644) : undefined;
      const dstMode = preservesPosixMode() && dstStat?.isFile() ? (dstStat.mode & 0o100 ? 0o755 : 0o644) : undefined;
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
