import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { Environment } from '../contracts.ts';
import { makeWritableRecursive } from '../platform.ts';
import type { Spec } from '../spec.ts';
import { sha256, type Request } from './roles.ts';

// Only the digest locators enter the prompt. A new private directory is granted
// to this invocation, never the run state, the ledger or a shared input cache.
export async function withInputs<T>(spec: Spec, env: Environment, files: Request['files'],
  run: (root?: string) => Promise<T>): Promise<T> {
  if (!files.length) return run();
  const { signal } = env;
  signal.throwIfAborted();
  const state = resolve(spec.pipeline.stateDir);
  const roots = await Promise.all([env.cwd, env.sourceRoot, spec.target.outputPath].map(async dir => {
    try { return await realpath(dir); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return resolve(dir);
    }
  }));
  function outsideCheckout(dir: string) {
    if (roots.some(root => dir === root || dir.startsWith(`${root}${sep}`))) {
      throw new Error('Agent input directory overlaps a checkout');
    }
  }
  outsideCheckout(state);
  await mkdir(state, { recursive: true, mode: 0o700 });
  const parent = await realpath(state);
  outsideCheckout(parent);
  const root = join(parent, `aamf-input-${randomUUID()}`);
  await mkdir(root, { mode: 0o700 });
  try {
    for (const file of files) {
      await writeFile(join(root, file.name), file.content, { flag: 'wx', mode: 0o400, signal });
    }
    await chmod(root, 0o500);
    const result = await run(root);
    for (const file of files) {
      const path = join(root, file.name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o222) || stat.size !== file.bytes
        || sha256(await readFile(path, { signal })) !== file.sha256) {
        throw new Error('Agent input changed during dispatch');
      }
    }
    return result;
  } finally {
    await makeWritableRecursive(root);
    await rm(root, { recursive: true, force: true });
  }
}
