import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { Spec } from '../config.ts';
import { nullDevice } from '../platform.ts';

export interface GitExecResult {
  readonly exitCode: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export type GitRun = (
  args: readonly string[],
  options?: {
    readonly input?: string | Buffer;
    readonly cwd?: string;
    readonly indexFile?: string;
    readonly allowExitCodes?: readonly number[];
  },
) => Promise<GitExecResult>;

function gitEnv(spec: Spec) {
  const { authorName, authorEmail } = spec.target.git;
  const sink = nullDevice();
  return {
    sink,
    env: {
      PATH: process.env.PATH,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: sink,
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_NO_LAZY_FETCH: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_AUTHOR_DATE: '@946684800 +0000',
      GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail,
      GIT_COMMITTER_DATE: '@946684800 +0000',
    },
  };
}

export function runner(spec: Spec, defaultCwd = spec.target.path): GitRun {
  const { sink, env } = gitEnv(spec);
  const baseOptions = [
    '-c', 'core.fsync=all',
    '-c', 'core.fsyncMethod=fsync',
    '-c', `core.hooksPath=${sink}`,
    '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false',
    '-c', 'core.splitIndex=false',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.ignoreCase=false',
    '-c', 'core.sparseCheckout=false',
    '-c', 'core.commitGraph=false',
    '-c', `core.attributesFile=${sink}`,
    '-c', 'commit.gpgSign=false',
    '--literal-pathspecs',
  ];
  return (args, options = {}) => new Promise((resolvePromise, rejectPromise) => {
    const cwd = options.cwd ?? defaultCwd;
    const isInit = args[0] === 'init';
    const gitDirArgs = isInit || options.cwd ? [] : ['--git-dir=.git'];
    const child = execFile(
      'git',
      [...baseOptions, ...gitDirArgs, ...args],
      {
        cwd,
        env: {
          ...env,
          ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}),
        },
        encoding: 'buffer',
        maxBuffer: 512 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ exitCode: 0, stdout, stderr });
          return;
        }
        const code = typeof error.code === 'number' ? error.code : -1;
        if (options.allowExitCodes?.includes(code)) {
          resolvePromise({ exitCode: code, stdout, stderr });
          return;
        }
        const detail = stderr.toString('utf8').trim();
        rejectPromise(new Error(`git ${args[0]} failed (exit ${code}): ${detail || error.message}`, { cause: error }));
      },
    );
    child.stdin!.on('error', err => {
      if ((err as NodeJS.ErrnoException).code !== 'EPIPE') rejectPromise(err);
    }).end(options.input);
  });
}

export async function repository(spec: Spec) {
  const directory = join(await realpath(spec.target.path), '.git');
  const stat = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return { common: directory, exists: false };
  if (!stat.isDirectory() && !stat.isFile()) throw new Error(`Invalid Git directory: ${directory}`);
  const common = (await runner(spec)(['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout
    .toString('utf8')
    .trim();
  return { common: await realpath(common), exists: true };
}
