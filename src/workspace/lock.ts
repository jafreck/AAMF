import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Spec } from '../spec.ts';
import { repository } from './repository.ts';

export async function prepare(spec: Spec) {
  const directory = resolve(spec.pipeline.stateDir, 'workspaces');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error(`Invalid workspace directory: ${directory}`);
  return directory;
}

export async function lock(spec: Spec, clean = true): Promise<() => Promise<void>> {
  const locks: DatabaseSync[] = [];
  const release = async () => {
    while (locks.length) locks.pop()!.close();
  };
  // Empty files only. The OS releases SQLite's advisory locks on process exit,
  // including SIGKILL. Never unlink a lock inode while other openers exist.
  async function acquire(file: string) {
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && (!info.isFile() || info.nlink !== 1 || info.size !== 0)) throw new Error(`Invalid workspace lock: ${file}`);
    const db = new DatabaseSync(file);
    locks.push(db);
    try {
      db.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    } catch (cause) {
      throw new Error(`Workspace locked: ${file}`, { cause });
    }
  }
  try {
    await mkdir(spec.pipeline.stateDir, { recursive: true });
    await acquire(join(spec.pipeline.stateDir, 'run.lock'));
    await mkdir(spec.target.outputPath, { recursive: true });
    const { common } = await repository(spec);
    const key = createHash('sha256').update(common).digest('hex');
    // Linked worktrees and aliases share one common object/ref store.
    await acquire(join(basename(common) === '.git' ? dirname(dirname(common)) : dirname(common), `.aamf-${key}.lock`));
    if (!clean) return release;
    const directory = await prepare(spec);
    for (const file of await readdir(directory)) {
      if (/^git-[a-zA-Z0-9]{6}$/.test(file)) await rm(join(directory, file), { recursive: true, force: true });
    }
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}
