import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { targetTools } from '../../../src/preflight.ts';
import { cloneDirectory, directCommand } from '../../../src/verification/sandbox.ts';

describe('sandbox directCommand parser', () => {
  it('parses simple commands without invoking a shell', () => {
    expect(directCommand('cargo test --workspace')).toEqual({
      command: 'cargo',
      args: ['test', '--workspace'],
    });
    expect(directCommand('pytest "tests/unit"')).toEqual({
      command: 'pytest',
      args: ['tests/unit'],
    });
  });

  it('falls back to shell for pipelines, env vars, or shell builtins', () => {
    expect(directCommand('cmake -S . -B build && cmake --build build')).toBeUndefined();
    expect(directCommand('echo hello')).toBeUndefined();
    expect(directCommand('node $AAMF_SOURCE_PATH/oracle.mjs')).toBeUndefined();
  });

  it('skips shell builtins in preflight targetTools validation', () => {
    const spec = parseConfig({
      name: 'builtin-cmd',
      source: { path: './src', languages: ['typescript'] },
      target: {
        path: './out',
        language: 'javascript',
        commands: {
          build: 'cd . && node --version',
          test: 'true',
        },
      },
    }, '/workspace');
    expect(targetTools(spec)).toEqual([]);
  });

  it('skips lint and format.fix tools when disabled by checks config', () => {
    const disabledSpec = parseConfig({
      name: 'disabled-tools',
      source: { path: './src', languages: ['typescript'] },
      target: {
        path: './out',
        language: 'javascript',
        commands: {
          build: 'true',
          test: 'true',
          lint: 'definitely-missing-linter-bin --check',
          format: { fix: 'definitely-missing-formatter-bin --write' },
        },
      },
      checks: { lint: 'off', autoFormat: false },
    }, '/workspace');
    expect(targetTools(disabledSpec)).toEqual([]);

    const lintEnabledSpec = parseConfig({
      name: 'lint-enabled',
      source: { path: './src', languages: ['typescript'] },
      target: {
        path: './out',
        language: 'javascript',
        commands: {
          build: 'true',
          test: 'true',
          lint: 'definitely-missing-linter-bin --check',
        },
      },
      checks: { lint: 'advisory', autoFormat: false },
    }, '/workspace');
    expect(() => targetTools(lintEnabledSpec)).toThrow(/definitely-missing-linter-bin/);

    const formatEnabledSpec = parseConfig({
      name: 'format-enabled',
      source: { path: './src', languages: ['typescript'] },
      target: {
        path: './out',
        language: 'javascript',
        commands: {
          build: 'true',
          test: 'true',
          format: { fix: 'definitely-missing-formatter-bin --write' },
        },
      },
      checks: { lint: 'off', autoFormat: true },
    }, '/workspace');
    expect(() => targetTools(formatEnabledSpec)).toThrow(/definitely-missing-formatter-bin/);
  });

  it('rejects top-level and nested symlinks when cloning into a sandbox', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-unit-clone-'));
    try {
      const hostSecret = join(root, 'secret.txt');
      await writeFile(hostSecret, 'top-secret', 'utf8');

      const srcTop = join(root, 'src-top');
      const destTop = join(root, 'dest-top');
      await mkdir(srcTop, { recursive: true });
      await mkdir(destTop, { recursive: true });
      await symlink(hostSecret, join(srcTop, 'leak.txt'));

      await expect(
        cloneDirectory(srcTop, destTop, [], new AbortController().signal),
      ).rejects.toThrow(/symlink/i);

      const srcNested = join(root, 'src-nested');
      const destNested = join(root, 'dest-nested');
      await mkdir(join(srcNested, 'sub'), { recursive: true });
      await mkdir(destNested, { recursive: true });
      await writeFile(join(srcNested, 'ok.txt'), 'ok', 'utf8');
      await symlink(hostSecret, join(srcNested, 'sub', 'nested-leak.txt'));

      await expect(
        cloneDirectory(srcNested, destNested, [], new AbortController().signal),
      ).rejects.toThrow(/symlink/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
