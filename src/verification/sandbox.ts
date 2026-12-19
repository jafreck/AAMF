import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { SandboxService, type SandboxExecResult } from '@cadre-dev/framework/runtime';
import type { Environment, Verification } from '../contracts.ts';
import { cacheEnvironment, isBuildArtifact, language, seedCache } from '../languages/index.ts';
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
    mutation?: boolean; stdin?: string; readOnly?: boolean;
  }): Promise<SandboxExecResult>;
}

type Lease = Environment & Partial<Pick<Verification, 'scope' | 'tree'>>;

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
    // Stop Node package-scope lookup before it reaches unrelated host manifests.
    await writeFile(join(root, 'package.json'), '{}');
    const paths = await files(env.cwd, state);
    for (const path of paths) {
      env.signal.throwIfAborted();
      const dest = join(cwd, path);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(join(env.cwd, path), dest);
    }
    const pack = language(spec, spec.target.language);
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
            ...(options.reports ? [options.reports] : [])],
          readableRoots: [env.sourceRoot, oracle, root],
          timeoutMs: (options.oracle && spec.oracle?.timeoutMs) || spec.verification.commandTimeoutMs,
          env: {
            CI: '1', AAMF_SOURCE_PATH: env.sourceRoot, AAMF_TARGET_PATH: cwd,
            AAMF_ORACLE_DIR: oracle, AAMF_TEST_REPORT_DIR: options.reports,
            ...cacheEnvironment(pack, scratch),
            PATH: `${join(cwd, 'node_modules', '.bin')}:${process.env.PATH}`,
            ...(!sandbox.confined && { TMPDIR: scratch }),
            ...(offline && { CARGO_NET_OFFLINE: 'true', npm_config_offline: 'true', GOPROXY: 'off', PIP_NO_INDEX: '1' }),
            ...vars,
          },
        });
        env.signal.throwIfAborted();
        await integrity(options.mutation);
        const reason = result.timedOut ? 'Timed out' : result.cancelled ? 'Cancelled' : result.signal
          ? `Signal ${result.signal}` : result.exitCode !== 0 && options.alternateExit !== result.exitCode
            ? `Exit ${result.exitCode}` : '';
        if (result.timedOut || result.cancelled || result.signal) throw new GateFailure(reason);
        const output = commandOutput(result.stdout, !!options.oracle);
        if (reason || (output.messages.length && !result.exitCode)) {
          const diagnostics = [reason || 'Command reported findings', result.stderr, output.stdout, ...output.messages];
          const scoped = !options.readOnly && !options.mutation && (!options.oracle || result.exitCode === 1);
          throw new GateFailure(diagnostics.join('\n').trim(), scoped ? output.findings : [], result.exitCode);
        }
        return { ...result, stdout: output.stdout };
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
