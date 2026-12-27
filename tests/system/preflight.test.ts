import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.ts';
import { preservesPosixMode } from '../../src/platform.ts';
import { checkPaths } from '../../src/preflight.ts';

describe('preflight checkPaths oracle assetsPath validation', () => {
  it('accepts a readable oracle assets directory and rejects missing or non-directory paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-sys-preflight-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const assetsDir = join(root, 'oracle-assets');
      const assetsFile = join(root, 'oracle-file.txt');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(targetDir, { recursive: true });
      await mkdir(stateDir, { recursive: true });
      await mkdir(assetsDir, { recursive: true });
      await writeFile(assetsFile, 'fixture\n', 'utf8');

      const validSpec = parseConfig({
        name: 'preflight-valid',
        stateDir: './state',
        source: { path: './source', languages: ['typescript'] },
        target: {
          path: './target',
          language: 'javascript',
          oracle: { command: 'node oracle.mjs', assetsPath: 'oracle-assets' },
        },
      }, root);
      await expect(checkPaths(validSpec)).resolves.toMatchObject({ source: { existing: await realpath(sourceDir) } });

      const missingSpec = parseConfig({
        name: 'preflight-missing',
        stateDir: './state',
        source: { path: './source', languages: ['typescript'] },
        target: {
          path: './target',
          language: 'javascript',
          oracle: { command: 'node oracle.mjs', assetsPath: 'does-not-exist' },
        },
      }, root);
      await expect(checkPaths(missingSpec)).rejects.toMatchObject({ code: 'ENOENT' });

      const fileSpec = parseConfig({
        name: 'preflight-file',
        stateDir: './state',
        source: { path: './source', languages: ['typescript'] },
        target: {
          path: './target',
          language: 'javascript',
          oracle: { command: 'node oracle.mjs', assetsPath: 'oracle-file.txt' },
        },
      }, root);
      await expect(checkPaths(fileSpec)).rejects.toThrow(/Missing oracle assets directory/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects an unreadable oracle assets directory when POSIX modes are enforced', async () => {
    if (!preservesPosixMode() || process.getuid?.() === 0) return;
    const root = await mkdtemp(join(tmpdir(), 'aamf-sys-preflight-perm-'));
    const assetsDir = join(root, 'oracle-assets');
    let locked = false;
    try {
      await mkdir(join(root, 'source'), { recursive: true });
      await mkdir(join(root, 'target'), { recursive: true });
      await mkdir(join(root, 'state'), { recursive: true });
      await mkdir(assetsDir, { recursive: true });
      await chmod(assetsDir, 0o000);
      locked = true;

      const unreadableSpec = parseConfig({
        name: 'preflight-unreadable',
        stateDir: './state',
        source: { path: './source', languages: ['typescript'] },
        target: {
          path: './target',
          language: 'javascript',
          oracle: { command: 'node oracle.mjs', assetsPath: 'oracle-assets' },
        },
      }, root);
      await expect(checkPaths(unreadableSpec)).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      if (locked) await chmod(assetsDir, 0o700);
      await rm(root, { recursive: true, force: true });
    }
  });
});
