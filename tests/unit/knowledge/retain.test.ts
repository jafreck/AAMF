import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { cleanupOrphans } from '../../../src/knowledge/index.ts';

const created: string[] = [];

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-lore-cleanup-'));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  while (created.length) {
    await rm(created.pop()!, { recursive: true, force: true });
  }
});

it('sweeps orphaned source-* and aamf-input-* directories including read-only subdirectories', async () => {
  const stateDir = await tempDir();
  const sourceOrphan = join(stateDir, 'source-orphan', 'snapshot');
  const inputOrphan = join(stateDir, 'aamf-input-orphan');
  await mkdir(sourceOrphan, { recursive: true });
  await writeFile(join(sourceOrphan, 'file.ts'), 'export const a = 1;');
  await chmod(sourceOrphan, 0o500);
  await mkdir(inputOrphan, { recursive: true });
  await writeFile(join(inputOrphan, 'prompt.txt'), 'hi');
  await writeFile(join(stateDir, 'lore.db'), 'keep');
  await writeFile(join(stateDir, 'run.db'), 'keep');

  await cleanupOrphans(stateDir);
  expect((await readdir(stateDir)).sort()).toEqual(['lore.db', 'run.db']);
});
