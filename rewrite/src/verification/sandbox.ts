import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { SandboxService, type SandboxExecResult } from '@cadre-dev/framework/runtime';
import type { Environment } from '../contracts.ts';
import type { Spec } from '../spec.ts';

export async function files(root: string, exclude?: string, subdir = ''): Promise<string[]> {
  const dir = join(root, subdir);
  if (!(await lstat(dir)).isDirectory()) throw new Error(`Not a directory: ${dir}`);
  const result: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(subdir, entry.name);
    if (entry.name === '.git' || resolve(root, path) === exclude) continue;
    if (entry.isDirectory()) result.push(...await files(root, exclude, path));
    else if (entry.isFile()) result.push(path);
    else throw new Error(`Unsupported link or special file: ${path}`);
  }
  return result.sort();
}

async function digest(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile()) throw new Error(`Not a regular file: ${path}`);
  return `${stat.mode}:${createHash('sha256').update(await readFile(path)).digest('hex')}`;
}

export interface Job {
  cwd: string;
  root: string;
  oracle: string;
  paths: string[];
  changed(): Promise<string[]>;
  run(command: string, vars?: Record<string, string>, options?: {
    oracle?: boolean; capture?: boolean; reports?: string; alternateExit?: number;
  }): Promise<SandboxExecResult>;
}

export async function disposable<T>(spec: Spec, env: Environment, fn: (job: Job) => Promise<T>): Promise<T> {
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
    const original = new Map<string, string>();
    for (const path of paths) {
      env.signal.throwIfAborted();
      const dest = join(cwd, path);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(join(env.cwd, path), dest);
      original.set(path, await digest(dest));
    }
    async function changed() {
      const changes = [];
      for (const [path, hash] of original) {
        if (hash !== await digest(join(cwd, path)).catch(() => null)) changes.push(path);
      }
      return changes;
    }
    const sandbox = new SandboxService({
      confinementEnabled: spec.pipeline.confinement.enabled, scratchBaseDir: scratch,
      protectedRoots: { defaultDenyParentRoots: [state] },
    });
    const offline = spec.verification.offlineVerify;
    return await fn({
      root, cwd, paths, oracle, changed,
      async run(command, vars, options = {}) {
        env.signal.throwIfAborted();
        if (!command.trim()) throw new Error('Missing verification command');
        const result = await sandbox.exec({
          command, cwd, shell: true, signal: env.signal, profile: 'offline-verify',
          writableRoots: [cwd, ...(options.capture ? [oracle] : []), ...(options.reports ? [options.reports] : [])],
          readableRoots: [env.sourceRoot, oracle, root],
          timeoutMs: (options.oracle && spec.oracle?.timeoutMs) || spec.verification.commandTimeoutMs,
          env: {
            CI: '1', AAMF_SOURCE_PATH: env.sourceRoot, AAMF_TARGET_PATH: cwd,
            AAMF_ORACLE_DIR: oracle, AAMF_TEST_REPORT_DIR: options.reports,
            PATH: `${join(cwd, 'node_modules', '.bin')}:${process.env.PATH}`,
            ...(!sandbox.confined && { TMPDIR: scratch }),
            ...(offline && { CARGO_NET_OFFLINE: 'true', npm_config_offline: 'true', GOPROXY: 'off', PIP_NO_INDEX: '1' }),
            ...vars,
          },
        });
        env.signal.throwIfAborted();
        const reason = result.timedOut ? 'Timed out' : result.cancelled ? 'Cancelled' : result.signal
          ? `Signal ${result.signal}` : result.exitCode !== 0 && options.alternateExit !== result.exitCode
            ? `Exit ${result.exitCode}` : '';
        if (reason) throw new Error(`${reason}: ${command}\n${result.stderr}\n${result.stdout}`.trim());
        return result;
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
