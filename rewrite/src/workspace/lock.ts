import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Spec } from '../spec.ts';

export async function prepare(spec: Spec) {
  const directory = resolve(spec.pipeline.stateDir, 'workspaces');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error(`Invalid workspace directory: ${directory}`);
  return directory;
}

export async function lock(spec: Spec): Promise<() => Promise<void>> {
  const locks: DatabaseSync[] = [];
  const release = async () => {
    while (locks.length) locks.pop()!.close();
  };
  // Empty files only. The OS releases SQLite's advisory locks on process exit,
  // including SIGKILL. Never unlink a lock inode while other openers exist.
  function acquire(file: string) {
    const db = new DatabaseSync(file);
    locks.push(db);
    try {
      db.exec('BEGIN EXCLUSIVE');
    } catch (cause) {
      throw new Error(`Workspace locked: ${file}`, { cause });
    }
  }
  try {
    await mkdir(spec.pipeline.stateDir, { recursive: true });
    acquire(join(spec.pipeline.stateDir, 'run.lock'));
    await mkdir(spec.target.outputPath, { recursive: true });
    const target = await realpath(spec.target.outputPath);
    const key = createHash('sha256').update(target).digest('hex');
    acquire(join(dirname(target), `.aamf-${key}.lock`));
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
