import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { SandboxService, type SandboxExecResult } from '@cadre-dev/framework/runtime';
import { cloneDirCow } from '@cadre-dev/framework/workspace';
import type { Attribution, Environment, Verification } from '../contracts.ts';
import { builtins, cacheEnvironment, isBuildArtifact, language, seedCache } from '../languages/index.ts';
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
    mutation?: boolean; stdin?: string; readOnly?: boolean; readableRoots?: readonly string[];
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

async function makeWritable(directory: string) {
  await chmod(directory, 0o700).catch(() => undefined);
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) await makeWritable(join(directory, entry.name));
  }
}

async function removeTree(root: string) {
  try {
    await rm(root, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM') throw error;
    await makeWritable(root);
    await rm(root, { recursive: true, force: true });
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
    let expected = await snapshot(cwd, paths, algorithm);
    if (env.tree !== undefined && env.tree !== expected.tree) throw new Error('Verification tree mismatch');
    const tracked = new Set(paths.flatMap(name => {
      const parts = name.split('/');
      return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
    }));
    async function integrity(mutation = false) {
      const current = await files(cwd, undefined, name => !tracked.has(name) && isBuildArtifact(pack, name));
      const actual = await snapshot(cwd, current, algorithm);
      const changes = [...new Set([...expected.fingerprints.keys(), ...current])]
        .filter(name => actual.fingerprints.get(name) !== expected.fingerprints.get(name));
      if (mutation) {
        if (!changes.some(name => expected.fingerprints.has(name) && actual.fingerprints.has(name)
          && expected.fingerprints.get(name)!.split(':')[1] !== actual.fingerprints.get(name)!.split(':')[1])) {
          throw new Error('Mutation did not change an existing candidate file');
        }
        expected = actual;
      } else if (changes.length) {
        throw new Error(`Command modified candidate files: ${changes.join(', ')}`);
      }
    }
    if (env.scope && env.scope !== 'cold') await seedCache(pack, cwd, scratch);
    const sandbox = new SandboxService({
      confinementEnabled: spec.pipeline.confinement.enabled, scratchBaseDir: scratch,
      protectedRoots: { defaultDenyParentRoots: [state] },
    });
    const offline = spec.verification.offlineVerify;
    return await fn({
      root, cwd, paths, oracle, tree: expected.tree,
      async run(command, vars, options = {}) {
        env.signal.throwIfAborted();
        if (!command.trim()) throw new Error('Missing verification command');
        await integrity();
        const result = await sandbox.exec({
          command, cwd, shell: true, signal: env.signal, profile: 'offline-verify', stdin: options.stdin,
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
            PATH: [...pack.environment.localBinDirs.map(dir => join(cwd, dir)), process.env.PATH].join(':'),
            ...(!sandbox.confined && { TMPDIR: scratch }),
            ...(offline && pack.environment.offlineEnv),
            ...vars,
          },
        });
        env.signal.throwIfAborted();
        await integrity(options.mutation);
        if (result.timedOut) throw new GateFailure('Timed out');
        if (result.cancelled) throw new GateFailure('Cancelled');
        if (result.signal) throw new GateFailure(`Signal ${result.signal}`, [], undefined, { kind: 'unattributable', reason: 'non-assertion' });
        const failed = result.exitCode !== 0 && options.alternateExit !== result.exitCode;
        const output = commandOutput(result.stdout, !!options.oracle);
        if (failed || (output.messages.length && !result.exitCode)) {
          const diagnostics = [failed ? `Exit ${result.exitCode}` : 'Command reported findings', result.stderr, output.stdout, ...output.messages];
          const scoped = !options.readOnly && !options.mutation && (!options.oracle || result.exitCode === 1);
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
