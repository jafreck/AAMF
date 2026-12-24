import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { nullDevice } from '../platform.ts';
import type { Spec } from '../spec.ts';
import type { Run } from './trees.ts';

export function runner(spec: Spec, cwd = spec.target.outputPath): Run {
  const { authorName, authorEmail } = spec.target.git;
  const sink = nullDevice();
  const env = {
    PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: sink,
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: authorName, GIT_AUTHOR_EMAIL: authorEmail, GIT_AUTHOR_DATE: '@946684800 +0000',
    GIT_COMMITTER_NAME: authorName, GIT_COMMITTER_EMAIL: authorEmail, GIT_COMMITTER_DATE: '@946684800 +0000',
  };
  const options = ['-c', 'core.fsync=all', '-c', 'core.fsyncMethod=fsync', '-c', `core.hooksPath=${sink}`,
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false',
    '-c', 'core.ignoreCase=false', '-c', 'core.sparseCheckout=false', '-c', 'core.commitGraph=false',
    '-c', `core.attributesFile=${sink}`, '-c', 'commit.gpgSign=false', '--literal-pathspecs'];
  return (args, input, index) => new Promise((resolve, reject) => {
    const repo = args[0] === 'init' ? [] : ['--git-dir=.git'];
    const git = execFile('git', [...options, ...repo, ...args], {
      cwd, env: { ...env, GIT_INDEX_FILE: index }, encoding: 'buffer', maxBuffer: 512 * 1024 * 1024,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    git.stdin!.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error);
    }).end(input);
  });
}

export async function repository(spec: Spec) {
  const directory = join(await realpath(spec.target.outputPath), '.git');
  const stat = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return { common: directory, exists: false };
  if (!stat.isDirectory() && !stat.isFile()) throw new Error(`Invalid Git directory: ${directory}`);
  const common = await runner(spec)(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return { common: await realpath(common.toString().replace(/\r?\n$/, '')), exists: true };
}
