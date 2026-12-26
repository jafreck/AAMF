import { existsSync } from 'node:fs';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { SandboxService, type SandboxExecResult } from '@cadre-dev/framework/runtime';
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

export async function formatInSandbox(
  spec: Spec,
  cwd: string,
  paths: readonly string[],
  signal: AbortSignal,
  fn: (job: ToolJob, allowed: readonly string[]) => Promise<void>,
): Promise<void> {
  signal.throwIfAborted();
  const state = resolve(spec.pipeline.stateDir);
  const base = join(state, 'verification');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, 'fmt-'));
  let completed = true;
  try {
    const copy = join(root, 'tree');
    const scratch = join(root, 'scratch');
    await mkdir(copy);
    await mkdir(scratch);
    await clone(resolve(cwd), copy, [join(resolve(cwd), '.git'), state], signal);
    const toolPaths = await files(copy);
    const existing = new Set(toolPaths);
    const allowed = paths.filter(file => existing.has(file));
    if (!allowed.length) return;
    const pack = language(spec, spec.target.language);
    const sandbox = new SandboxService({
      confinementEnabled: spec.pipeline.confinement.enabled, scratchBaseDir: scratch,
      protectedRoots: { defaultDenyParentRoots: [state] },
    });
    await fn({
      root, cwd: copy, paths: toolPaths,
      async run(command, vars) {
        signal.throwIfAborted();
        const direct = directCommand(command);
        const result = await sandbox.exec({
          command: direct ? direct.command : command, args: direct?.args,
          cwd: copy, shell: !direct, signal, profile: 'offline-verify',
          writableRoots: [scratch, copy],
          readableRoots: [root, ...(pack.environment.toolReadableRoots?.() ?? [])],
          timeoutMs: spec.verification.commandTimeoutMs,
          env: {
            CI: '1', ...cacheEnvironment(pack, scratch),
            PATH: [...pack.environment.localBinDirs.map(dir => join(copy, dir)), dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
            ...(!sandbox.confined && { TMPDIR: scratch, ...(!preservesPosixMode() && { TEMP: scratch, TMP: scratch }) }),
            ...(spec.verification.offlineVerify && pack.environment.offlineEnv),
            ...vars,
          },
        });
        signal.throwIfAborted();
        if (result.timedOut || result.cancelled || result.signal) completed = false;
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
      },
    }, allowed);
    signal.throwIfAborted();
    if (!completed) return;
    for (const file of allowed) {
      const src = join(copy, file);
      const stat = await lstat(src).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!stat?.isFile()) continue;
      const dst = join(cwd, file);
      const next = await readFile(src);
      if (!next.equals(await readFile(dst))) await writeFile(dst, next);
    }
  } finally {
    await removeTree(root);
  }
}

export async function reconcileInSandbox(
  spec: Spec,
  cwd: string,
  changedPaths: readonly string[],
  signal: AbortSignal,
  fn: (job: ToolJob, changed: readonly string[], options: { readonly offline: boolean }) => Promise<readonly string[]>,
): Promise<readonly string[]> {
  signal.throwIfAborted();
  const state = resolve(spec.pipeline.stateDir);
  const base = join(state, 'verification');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, 'rec-'));
  let completed = true;
  try {
    const copy = join(root, 'tree');
    const scratch = join(root, 'scratch');
    await mkdir(copy);
    await mkdir(scratch);
    await clone(resolve(cwd), copy, [join(resolve(cwd), '.git'), state], signal);
    const toolPaths = await files(copy);
    const pack = language(spec, spec.target.language);
    const offline = spec.verification.offlineVerify;
    const sharedCacheSource = join(state, 'sandbox', 'shared-cache');
    const sharedCacheRoot = !offline && Object.keys(pack.environment.sharedCacheEnv).length > 0 && existsSync(sharedCacheSource)
      ? join(scratch, 'shared-cache') : undefined;
    if (sharedCacheRoot && !await cloneDirCow(sharedCacheSource, sharedCacheRoot, { fallbackToCopy: true })) {
      throw new Error(`Cannot clone shared cache ${sharedCacheSource}`);
    }
    const sharedCache = sharedCacheRoot ? sharedCacheEnvironment(pack, sharedCacheRoot) : undefined;
    const sandbox = new SandboxService({
      confinementEnabled: spec.pipeline.confinement.enabled, scratchBaseDir: scratch,
      protectedRoots: { defaultDenyParentRoots: [state] },
    });
    const candidates = await fn({
      root, cwd: copy, paths: toolPaths,
      async run(command, vars) {
        signal.throwIfAborted();
        const direct = directCommand(command);
        const result = await sandbox.exec({
          command: direct ? direct.command : command, args: direct?.args,
          cwd: copy, shell: !direct, signal, profile: 'offline-verify',
          writableRoots: [scratch, copy],
          readableRoots: [root, ...(pack.environment.toolReadableRoots?.() ?? [])],
          timeoutMs: spec.verification.commandTimeoutMs,
          env: {
            CI: '1', ...cacheEnvironment(pack, scratch),
            ...sharedCache,
            PATH: [...pack.environment.localBinDirs.map(dir => join(copy, dir)), dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
            ...(!sandbox.confined && { TMPDIR: scratch, ...(!preservesPosixMode() && { TEMP: scratch, TMP: scratch }) }),
            ...(offline && pack.environment.offlineEnv),
            ...vars,
          },
        });
        signal.throwIfAborted();
        if (result.timedOut || result.cancelled || result.signal) completed = false;
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
      },
    }, changedPaths, { offline });
    signal.throwIfAborted();
    if (!completed) throw new Error('Reconciliation command timed out or was interrupted');
    const updated: string[] = [];
    for (const raw of new Set(candidates)) {
      const file = relPath.parse(raw);
      const src = join(copy, file);
      const stat = await lstat(src).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!stat?.isFile()) continue;
      const dst = join(cwd, file);
      const next = await readFile(src);
      const prior = await readFile(dst).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!prior || !next.equals(prior)) {
        await mkdir(dirname(dst), { recursive: true });
        await writeFile(dst, next);
        updated.push(file);
      }
    }
    return updated.sort();
  } finally {
    await removeTree(root);
  }
}

export async function disposable<T>(spec: Spec, env: Lease, fn: (job: Job) => Promise<T>): Promise<T> {
  env.signal.throwIfAborted();
  const state = resolve(spec.pipeline.stateDir);
  const base = join(state, 'verification');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, 'run-'));
  try {
    const cwd = join(root, 'tree');
    const oracle = join(root, 'oracle');
    const scratch = join(root, 'scratch');
    for (const dir of [cwd, oracle, scratch]) await mkdir(dir);
    const oracleAssets = spec.oracle?.assetsPath;
    const oracleNetworkDir = spec.oracle?.network === 'unix-socket' ? join(root, 'oracle-network') : undefined;
    const oracleSocketDir = oracleNetworkDir && join(oracleNetworkDir, 'sockets');
    if (oracleSocketDir) await mkdir(oracleSocketDir, { recursive: true, mode: 0o700 });
    const pack = language(spec, spec.target.language);
    for (const item of builtins) {
      for (const [file, content] of Object.entries(item.environment.scopeGuardFiles)) {
        await writeFile(join(root, file), content);
      }
    }
    const paths = await files(env.cwd, state);
    await clone(resolve(env.cwd), cwd, [join(resolve(env.cwd), '.git'), state], env.signal);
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
    if (env.scope && env.scope !== 'cold') await seedCache(pack, cwd, scratch);
    const sandbox = new SandboxService({
      confinementEnabled: spec.pipeline.confinement.enabled, scratchBaseDir: scratch,
      protectedRoots: { defaultDenyParentRoots: [state] },
    });
    const offline = spec.verification.offlineVerify;
    const sharedCacheSource = join(state, 'sandbox', 'shared-cache');
    const sharedCacheRoot = !offline && Object.keys(pack.environment.sharedCacheEnv).length > 0 && existsSync(sharedCacheSource)
      ? join(scratch, 'shared-cache') : undefined;
    if (sharedCacheRoot && !await cloneDirCow(sharedCacheSource, sharedCacheRoot, { fallbackToCopy: true })) {
      throw new Error(`Cannot clone shared cache ${sharedCacheSource}`);
    }
    const sharedCache = sharedCacheRoot ? sharedCacheEnvironment(pack, sharedCacheRoot) : undefined;
    return await fn({
      root, cwd, paths, oracle, tree: expected.tree,
      async run(command, vars, options = {}) {
        env.signal.throwIfAborted();
        if (!command.trim()) throw new Error('Missing verification command');
        await integrity();
        const direct = directCommand(command);
        const result = await sandbox.exec({
          command: direct ? direct.command : command,
          args: direct?.args,
          cwd, shell: !direct, signal: env.signal, profile: 'offline-verify', stdin: options.stdin,
          writableRoots: [scratch, ...(options.readOnly ? [] : [cwd]), ...(options.capture ? [oracle] : []),
            ...(options.reports ? [options.reports] : []), ...(options.oracle && oracleNetworkDir ? [oracleNetworkDir] : [])],
          readableRoots: [
            env.sourceRoot,
            oracle,
            root,
            ...(oracleAssets ? [oracleAssets] : []),
            ...(pack.environment.toolReadableRoots?.() ?? []),
            ...(options.readableRoots ?? []),
          ],
          timeoutMs: (options.oracle && spec.oracle?.timeoutMs) || spec.verification.commandTimeoutMs,
          unixSocketDir: options.oracle ? oracleSocketDir : undefined,
          loopbackListeners: options.oracle ? spec.oracle?.loopbackListeners : undefined,
          env: {
            CI: '1', AAMF_SOURCE_PATH: env.sourceRoot, AAMF_TARGET_PATH: cwd,
            AAMF_ORACLE_DIR: oracle, AAMF_TEST_REPORT_DIR: options.reports,
            AAMF_ORACLE_ASSETS: oracleAssets,
            AAMF_ORACLE_SOCKET_DIR: options.oracle ? oracleSocketDir : undefined,
            ...cacheEnvironment(pack, scratch),
            ...sharedCache,
            PATH: [...pack.environment.localBinDirs.map(dir => join(cwd, dir)), dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
            ...(!sandbox.confined && {
              TMPDIR: scratch,
              ...(!preservesPosixMode() && { TEMP: scratch, TMP: scratch }),
            }),
            ...(offline && pack.environment.offlineEnv),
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
  } finally {
    await removeTree(root);
  }
}
