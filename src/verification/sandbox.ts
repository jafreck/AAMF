import { existsSync } from 'node:fs';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { SandboxService, type SandboxExecRequest, type SandboxExecResult } from '@cadre-dev/framework/runtime';
import { cloneDirCow } from '@cadre-dev/framework/workspace';
import { path as relPath, type Attribution, type Environment, type Verification } from '../contracts.ts';
import { builtins, cacheEnvironment, isBuildArtifact, language, seedCache, sharedCacheEnvironment,
  type ToolJob } from '../languages/index.ts';
import { makeWritableRecursive, preservesPosixMode } from '../platform.ts';
import type { Spec } from '../spec.ts';
import { commandOutput, GateFailure } from './findings.ts';
import { files, snapshot } from './tree.ts';

export { files };

export interface Job {
  cwd: string;
  root: string;
  oracle: string;
  paths: string[];
  tree: string;
  run(command: string, vars?: Record<string, string>, options?: {
    oracle?: boolean; capture?: boolean; reports?: string; alternateExit?: number;
    stdin?: string; readOnly?: boolean; readableRoots?: readonly string[];
    failedTests?: (stdout: string, stderr?: string) => Attribution;
  }): Promise<SandboxExecResult>;
}

type Lease = Environment & Partial<Pick<Verification, 'scope' | 'tree'>>;

// Clone the largest subtrees that contain no excluded path, so copy-on-write filesystems
// share candidate data instead of duplicating it.
async function clone(src: string, dest: string, exclude: readonly string[], signal: AbortSignal) {
  for (const entry of await readdir(src, { withFileTypes: true })) {
    signal.throwIfAborted();
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (exclude.includes(from)) continue;
    if (!entry.isDirectory()) await copyFile(from, to, constants.COPYFILE_FICLONE);
    else if (exclude.some(path => path.startsWith(from + sep))) {
      await mkdir(to);
      await clone(from, to, exclude, signal);
    } else if (!await cloneDirCow(from, to, { fallbackToCopy: true })) throw new Error(`Cannot copy ${from}`);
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

const SHELL_BUILTINS = new Set([
  'assoc', 'break', 'call', 'cd', 'chdir', 'cls', 'color', 'copy', 'date', 'del', 'dir',
  'echo', 'endlocal', 'erase', 'exit', 'for', 'ftype', 'goto', 'if', 'md', 'mkdir', 'mklink',
  'move', 'path', 'pause', 'popd', 'prompt', 'pushd', 'rd', 'rem', 'ren', 'rename', 'rmdir',
  'set', 'setlocal', 'shift', 'start', 'time', 'title', 'type', 'ver', 'verify', 'vol',
  'export', 'source', 'test', 'true', 'false', 'pwd', 'eval', 'exec',
]);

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
  if (!executable || SHELL_BUILTINS.has(executable.toLowerCase()) || /\.(?:cmd|bat)$/i.test(executable)) return undefined;
  return { command: executable, args: tokens.slice(1) };
}

interface SandboxContext {
  readonly root: string;
  readonly cwd: string;
  readonly scratch: string;
  readonly state: string;
  readonly pack: ReturnType<typeof language>;
  readonly offline: boolean;
  exec(command: string, options?: {
    vars?: Record<string, string | undefined>;
    stdin?: string;
    writableRoots?: readonly string[];
    readableRoots?: readonly string[];
    timeoutMs?: number;
    unixSocketDir?: string;
    loopbackListeners?: SandboxExecRequest['loopbackListeners'];
  }): Promise<SandboxExecResult>;
}

async function withSandbox<T>(
  spec: Spec,
  prefix: string,
  sourceCwd: string,
  signal: AbortSignal,
  options: { seed?: boolean; sharedCache?: boolean; beforeClone?: (root: string, scratch: string) => Promise<void> },
  fn: (ctx: SandboxContext) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const state = resolve(spec.pipeline.stateDir);
  const base = join(state, 'verification');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, prefix));
  try {
    const cwd = join(root, 'tree');
    const scratch = join(root, 'scratch');
    await mkdir(cwd);
    await mkdir(scratch);
    await options.beforeClone?.(root, scratch);
    const pack = language(spec, spec.target.language);
    await clone(resolve(sourceCwd), cwd, [join(resolve(sourceCwd), '.git'), state], signal);
    if (options.seed) await seedCache(pack, cwd, scratch);
    const offline = spec.verification.offlineVerify;
    const sharedCacheSource = join(state, 'sandbox', 'shared-cache');
    const sharedCacheRoot = options.sharedCache && !offline && Object.keys(pack.environment.sharedCacheEnv).length > 0 && existsSync(sharedCacheSource)
      ? join(scratch, 'shared-cache') : undefined;
    if (sharedCacheRoot && !await cloneDirCow(sharedCacheSource, sharedCacheRoot, { fallbackToCopy: true })) {
      throw new Error(`Cannot clone shared cache ${sharedCacheSource}`);
    }
    const sharedCache = sharedCacheRoot ? sharedCacheEnvironment(pack, sharedCacheRoot) : undefined;
    const sandbox = new SandboxService({
      confinementEnabled: spec.pipeline.confinement.enabled, scratchBaseDir: scratch,
      protectedRoots: { defaultDenyParentRoots: [state] },
    });
    return await fn({
      root, cwd, scratch, state, pack, offline,
      async exec(command, execOptions = {}) {
        signal.throwIfAborted();
        const direct = directCommand(command);
        return sandbox.exec({
          command: direct ? direct.command : command, args: direct?.args,
          cwd, shell: !direct, signal, profile: 'offline-verify', stdin: execOptions.stdin,
          writableRoots: [scratch, ...(execOptions.writableRoots ?? [cwd])],
          readableRoots: [root, ...(pack.environment.toolReadableRoots?.() ?? []), ...(execOptions.readableRoots ?? [])],
          timeoutMs: execOptions.timeoutMs ?? spec.verification.commandTimeoutMs,
          unixSocketDir: execOptions.unixSocketDir,
          loopbackListeners: execOptions.loopbackListeners,
          env: {
            CI: '1', ...cacheEnvironment(pack, scratch),
            ...sharedCache,
            PATH: [...pack.environment.localBinDirs.map(dir => join(cwd, dir)), dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
            ...(!sandbox.confined && { TMPDIR: scratch, ...(!preservesPosixMode() && { TEMP: scratch, TMP: scratch }) }),
            ...(offline && pack.environment.offlineEnv),
            ...execOptions.vars,
          },
        });
      },
    });
  } finally {
    await removeTree(root);
  }
}

async function statIfPresent(target: string) {
  return lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

export async function formatInSandbox(
  spec: Spec,
  cwd: string,
  paths: readonly string[],
  signal: AbortSignal,
  fn: (job: ToolJob, allowed: readonly string[]) => Promise<void>,
): Promise<void> {
  let completed = true;
  await withSandbox(spec, 'fmt-', cwd, signal, {}, async ctx => {
    const toolPaths = await files(ctx.cwd);
    const existing = new Set(toolPaths);
    const allowed = paths.filter(file => existing.has(file));
    if (!allowed.length) return;
    await fn({
      root: ctx.root, cwd: ctx.cwd, paths: toolPaths,
      async run(command, vars) {
        const result = await ctx.exec(command, { vars });
        signal.throwIfAborted();
        if (result.timedOut || result.cancelled || result.signal) completed = false;
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
      },
    }, allowed);
    signal.throwIfAborted();
    if (!completed) return;
    for (const file of allowed) {
      const src = join(ctx.cwd, file);
      if (!(await statIfPresent(src))?.isFile()) continue;
      const dst = join(cwd, file);
      const next = await readFile(src);
      if (!next.equals(await readFile(dst))) await writeFile(dst, next);
    }
  });
}

export async function reconcileInSandbox(
  spec: Spec,
  cwd: string,
  changedPaths: readonly string[],
  signal: AbortSignal,
  fn: (job: ToolJob, changed: readonly string[], options: { readonly offline: boolean }) => Promise<readonly string[]>,
): Promise<readonly string[]> {
  let completed = true;
  return withSandbox(spec, 'rec-', cwd, signal, { seed: true, sharedCache: true }, async ctx => {
    const toolPaths = await files(ctx.cwd);
    const candidates = await fn({
      root: ctx.root, cwd: ctx.cwd, paths: toolPaths,
      async run(command, vars) {
        const result = await ctx.exec(command, { vars });
        signal.throwIfAborted();
        if (result.timedOut || result.cancelled || result.signal) completed = false;
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
      },
    }, changedPaths, { offline: ctx.offline });
    signal.throwIfAborted();
    if (!completed) throw new Error('Reconciliation command timed out or was interrupted');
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

export async function disposable<T>(spec: Spec, env: Lease, fn: (job: Job) => Promise<T>): Promise<T> {
  const oracleAssets = spec.oracle?.assetsPath;
  const oracleNetwork = spec.oracle?.network === 'unix-socket';
  let oracle = '';
  let oracleSocketDir: string | undefined;
  let oracleNetworkDir: string | undefined;
  let paths: string[] = [];
  const state = resolve(spec.pipeline.stateDir);
  return withSandbox(spec, 'run-', env.cwd, env.signal, {
    seed: Boolean(env.scope && env.scope !== 'cold'),
    sharedCache: true,
    beforeClone: async root => {
      oracle = join(root, 'oracle');
      await mkdir(oracle);
      oracleNetworkDir = oracleNetwork ? join(root, 'oracle-network') : undefined;
      oracleSocketDir = oracleNetworkDir && join(oracleNetworkDir, 'sockets');
      if (oracleSocketDir) await mkdir(oracleSocketDir, { recursive: true, mode: 0o700 });
      for (const item of builtins) {
        for (const [file, content] of Object.entries(item.environment.scopeGuardFiles)) {
          await writeFile(join(root, file), content);
        }
      }
      paths = await files(env.cwd, state);
    },
  }, async ctx => {
    const { root, cwd, pack } = ctx;
    if ((await files(cwd)).join('\0') !== paths.join('\0')) throw new Error('Verification copy mismatch');
    const algorithm = env.tree?.length === 64 ? 'sha256' : 'sha1';
    const expected = await snapshot(cwd, paths, algorithm);
    if (env.tree !== undefined && env.tree !== expected.tree) throw new Error('Verification tree mismatch');
    const tracked = new Set(paths.flatMap(name => {
      const parts = name.split('/');
      return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
    }));
    async function integrity() {
      const current = await files(cwd, undefined, name => !tracked.has(name) && isBuildArtifact(pack, name));
      const actual = await snapshot(cwd, current, algorithm);
      const changes = [...new Set([...expected.fingerprints.keys(), ...current])]
        .filter(name => actual.fingerprints.get(name) !== expected.fingerprints.get(name));
      if (changes.length) {
        throw new Error(`Command modified candidate files: ${changes.join(', ')}`);
      }
    }
    return fn({
      root, cwd, paths, oracle, tree: expected.tree,
      async run(command, vars, options = {}) {
        env.signal.throwIfAborted();
        if (!command.trim()) throw new Error('Missing verification command');
        await integrity();
        const result = await ctx.exec(command, {
          stdin: options.stdin,
          writableRoots: [...(options.readOnly ? [] : [cwd]), ...(options.capture ? [oracle] : []),
            ...(options.reports ? [options.reports] : []), ...(options.oracle && oracleNetworkDir ? [oracleNetworkDir] : [])],
          readableRoots: [
            env.sourceRoot,
            oracle,
            ...(oracleAssets ? [oracleAssets] : []),
            ...(options.readableRoots ?? []),
          ],
          timeoutMs: (options.oracle && spec.oracle?.timeoutMs) || spec.verification.commandTimeoutMs,
          unixSocketDir: options.oracle ? oracleSocketDir : undefined,
          loopbackListeners: options.oracle ? spec.oracle?.loopbackListeners : undefined,
          vars: {
            AAMF_SOURCE_PATH: env.sourceRoot, AAMF_TARGET_PATH: cwd,
            AAMF_ORACLE_DIR: oracle, AAMF_TEST_REPORT_DIR: options.reports,
            AAMF_ORACLE_ASSETS: oracleAssets,
            AAMF_ORACLE_SOCKET_DIR: options.oracle ? oracleSocketDir : undefined,
            ...vars,
          },
        });
        env.signal.throwIfAborted();
        await integrity();
        if (result.timedOut) {
          const diagnostics = ['Timed out', result.stderr, result.stdout].filter(Boolean).join('\n').trim();
          throw new GateFailure(diagnostics);
        }
        if (result.cancelled) throw new GateFailure('Cancelled');
        if (result.signal) {
          const diagnostics = [`Signal ${result.signal}`, result.stderr, result.stdout].filter(Boolean).join('\n').trim();
          throw new GateFailure(diagnostics, [], undefined, { kind: 'unattributable', reason: 'non-assertion' });
        }
        const failed = result.exitCode !== 0 && options.alternateExit !== result.exitCode;
        const output = commandOutput(result.stdout, !!options.oracle);
        if (failed || (output.messages.length && !result.exitCode)) {
          const diagnostics = [failed ? `Exit ${result.exitCode}` : 'Command reported findings', result.stderr, output.stdout, ...output.messages];
          const scoped = !options.oracle || result.exitCode === 1;
          throw new GateFailure(diagnostics.join('\n').trim(), scoped ? output.findings : [], result.exitCode,
            options.failedTests?.(output.stdout, result.stderr));
        }
        return { ...result, stdout: output.stdout };
      },
    });
  });
}
