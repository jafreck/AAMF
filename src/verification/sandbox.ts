import { existsSync } from 'node:fs';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { SandboxService, type SandboxExecResult } from '@cadre-dev/framework/runtime';
import { cloneDirCow } from '@cadre-dev/framework/workspace';
import type { Attribution, Environment, Verification } from '../contracts.ts';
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

function failureDiagnostics(result: SandboxExecResult) {
  if (result.timedOut) return ['Timed out', result.stderr, result.stdout].filter(Boolean).join('\n').trim();
  if (result.cancelled) return 'Cancelled';
  if (result.signal) return [`Signal ${result.signal}`, result.stderr, result.stdout].filter(Boolean).join('\n').trim();
  return undefined;
}

async function openSandbox(
  spec: Spec,
  signal: AbortSignal,
  state: string,
  options: { sourceRoot?: string; oracleAssets?: string; oracleNetwork?: boolean; oracle?: boolean; sharedCache?: boolean } = {},
) {
  signal.throwIfAborted();
  const base = join(state, 'verification');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, 'run-'));
  try {
    const cwd = join(root, 'tree');
    const oracle = join(root, 'oracle');
    const scratch = join(root, 'scratch');
    const useOracle = options.oracle !== false;
    for (const dir of useOracle ? [cwd, oracle, scratch] : [cwd, scratch]) await mkdir(dir);
    const oracleNetworkDir = options.oracleNetwork ? join(root, 'oracle-network') : undefined;
    const oracleSocketDir = oracleNetworkDir && join(oracleNetworkDir, 'sockets');
    if (oracleSocketDir) await mkdir(oracleSocketDir, { recursive: true, mode: 0o700 });
    const pack = language(spec, spec.target.language);
    const sandbox = new SandboxService({
      confinementEnabled: spec.pipeline.confinement.enabled, scratchBaseDir: scratch,
      protectedRoots: { defaultDenyParentRoots: [state] },
    });
    const offline = spec.verification.offlineVerify;
    const sharedCacheSource = join(state, 'sandbox', 'shared-cache');
    const useSharedCache = options.sharedCache !== false;
    const sharedCacheRoot = useSharedCache && !offline && Object.keys(pack.environment.sharedCacheEnv).length > 0 && existsSync(sharedCacheSource)
      ? join(scratch, 'shared-cache') : undefined;
    if (sharedCacheRoot && !await cloneDirCow(sharedCacheSource, sharedCacheRoot, { fallbackToCopy: true })) {
      throw new Error(`Cannot clone shared cache ${sharedCacheSource}`);
    }
    const sharedCache = sharedCacheRoot ? sharedCacheEnvironment(pack, sharedCacheRoot) : undefined;
    const exec = async (command: string, vars: Record<string, string> | undefined, execOptions: {
      oracle?: boolean; capture?: boolean; reports?: string; stdin?: string; readOnly?: boolean;
      readableRoots?: readonly string[];
    } = {}) => {
      const direct = directCommand(command);
      return sandbox.exec({
        command: direct ? direct.command : command,
        args: direct?.args,
        cwd, shell: !direct, signal, profile: 'offline-verify', stdin: execOptions.stdin,
        writableRoots: [scratch, ...(execOptions.readOnly ? [] : [cwd]), ...(execOptions.capture ? [oracle] : []),
          ...(execOptions.reports ? [execOptions.reports] : []), ...(execOptions.oracle && oracleNetworkDir ? [oracleNetworkDir] : [])],
        readableRoots: [
          ...(options.sourceRoot ? [options.sourceRoot] : []),
          ...(useOracle ? [oracle] : []),
          root,
          ...(options.oracleAssets ? [options.oracleAssets] : []),
          ...(pack.environment.toolReadableRoots?.() ?? []),
          ...(execOptions.readableRoots ?? []),
        ],
        timeoutMs: (execOptions.oracle && spec.oracle?.timeoutMs) || spec.verification.commandTimeoutMs,
        unixSocketDir: execOptions.oracle ? oracleSocketDir : undefined,
        loopbackListeners: execOptions.oracle ? spec.oracle?.loopbackListeners : undefined,
        env: {
          CI: '1', AAMF_SOURCE_PATH: options.sourceRoot, AAMF_TARGET_PATH: cwd,
          ...(useOracle ? { AAMF_ORACLE_DIR: oracle } : {}), AAMF_TEST_REPORT_DIR: execOptions.reports,
          AAMF_ORACLE_ASSETS: options.oracleAssets,
          AAMF_ORACLE_SOCKET_DIR: execOptions.oracle ? oracleSocketDir : undefined,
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
    };
    return { root, cwd, oracle, scratch, pack, exec, dispose: () => removeTree(root) };
  } catch (error) {
    await removeTree(root);
    throw error;
  }
}

export async function formatCopy(
  spec: Spec,
  request: { cwd: string; signal: AbortSignal },
  sourcePaths: readonly string[],
  fn: (job: ToolJob, completed: () => boolean) => Promise<void>,
): Promise<void> {
  const state = resolve(spec.pipeline.stateDir);
  const sandbox = await openSandbox(spec, request.signal, state, { oracle: false, sharedCache: false });
  let aborted = false;
  try {
    await clone(resolve(request.cwd), sandbox.cwd, [join(resolve(request.cwd), '.git'), state], request.signal);
    await fn({
      root: sandbox.root, cwd: sandbox.cwd, paths: sourcePaths,
      async run(command, vars, options = {}) {
        request.signal.throwIfAborted();
        if (!command.trim()) throw new Error('Missing format command');
        const result = await sandbox.exec(command, vars, options);
        request.signal.throwIfAborted();
        if (result.timedOut || result.cancelled || result.signal) aborted = true;
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
      },
    }, () => !aborted);
  } finally {
    await sandbox.dispose();
  }
}

export async function disposable<T>(spec: Spec, env: Lease, fn: (job: Job) => Promise<T>): Promise<T> {
  const state = resolve(spec.pipeline.stateDir);
  const sandbox = await openSandbox(spec, env.signal, state, {
    sourceRoot: env.sourceRoot,
    oracleAssets: spec.oracle?.assetsPath,
    oracleNetwork: spec.oracle?.network === 'unix-socket',
  });
  try {
    const { root, cwd, oracle, scratch, pack } = sandbox;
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
    return await fn({
      root, cwd, paths, oracle, tree: expected.tree,
      async run(command, vars, options = {}) {
        env.signal.throwIfAborted();
        if (!command.trim()) throw new Error('Missing verification command');
        await integrity();
        const result = await sandbox.exec(command, vars, options);
        env.signal.throwIfAborted();
        await integrity();
        const failure = failureDiagnostics(result);
        if (failure) {
          const attribution = !result.timedOut && !result.cancelled && result.signal
            ? { kind: 'unattributable' as const, reason: 'non-assertion' as const } : undefined;
          throw new GateFailure(failure, [], undefined, attribution);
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
    await sandbox.dispose();
  }
}
