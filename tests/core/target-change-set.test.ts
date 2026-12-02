import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { TargetChangeSetManager } from '../../src/core/target-change-set.js';
import { fileExists } from '../../src/util/fs.js';

let root: string;
let target: string;
let state: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'aamf-target-change-set-'));
  target = join(root, 'target');
  state = join(root, 'state');
  await mkdir(join(target, '.git'), { recursive: true });
  await writeFile(join(target, '.git', 'HEAD'), 'unchanged-head\n');
  await writeFile(join(target, 'existing.ts'), 'export const value = 1;\n');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function manager(): TargetChangeSetManager {
  return new TargetChangeSetManager(target, state, {
    info: vi.fn(),
    warn: vi.fn(),
  });
}

describe('TargetChangeSetManager', () => {
  it('restores modified, deleted, and newly created files without changing Git HEAD', async () => {
    const changes = manager();
    await changes.begin('task-1');
    await writeFile(join(target, 'existing.ts'), 'export const value = 2;\n');
    await writeFile(join(target, 'created.ts'), 'created\n');

    await changes.rollback('task-1');

    expect(await readFile(join(target, 'existing.ts'), 'utf-8')).toBe('export const value = 1;\n');
    expect(await fileExists(join(target, 'created.ts'))).toBe(false);
    expect(await readFile(join(target, '.git', 'HEAD'), 'utf-8')).toBe('unchanged-head\n');
  });

  it('accepts successful changes and removes rollback state', async () => {
    const changes = manager();
    await changes.begin('task-1');
    await writeFile(join(target, 'existing.ts'), 'accepted\n');

    await changes.accept('task-1');
    await changes.rollback('task-1');

    expect(await readFile(join(target, 'existing.ts'), 'utf-8')).toBe('accepted\n');
    expect(await changes.has('task-1')).toBe(false);
  });

  it('recovers the outermost persisted snapshot after a crash', async () => {
    const beforeCrash = manager();
    beforeCrash.bindTask('task-1', 'task-1');
    await beforeCrash.begin('task-1');
    await writeFile(join(target, 'existing.ts'), 'partial attempt\n');
    await beforeCrash.begin('task-1/minor-repass');
    await writeFile(join(target, 'existing.ts'), 'regression\n');

    const afterCrash = manager();
    await expect(afterCrash.recoverPending()).resolves.toEqual({
      scopeId: 'task-1', taskIds: ['task-1'],
    });

    expect(await readFile(join(target, 'existing.ts'), 'utf-8')).toBe('export const value = 1;\n');
    expect(await afterCrash.has('task-1')).toBe(false);
    expect(await afterCrash.has('task-1/minor-repass')).toBe(false);
  });

  it('rolls back concurrent tracked scopes without restoring sibling files', async () => {
    const changes = manager();
    await changes.begin('task-a', { mode: 'tracked', files: ['a.ts'] });
    await writeFile(join(target, 'a.ts'), 'candidate a\n');
    await changes.begin('task-b', { mode: 'tracked', files: ['b.ts'] });
    await writeFile(join(target, 'b.ts'), 'candidate b\n');

    await changes.rollback('task-a');
    expect(await fileExists(join(target, 'a.ts'))).toBe(false);
    expect(await readFile(join(target, 'b.ts'), 'utf-8')).toBe('candidate b\n');

    await changes.rollback('task-b');
    expect(await fileExists(join(target, 'b.ts'))).toBe(false);
  });

  it('fails closed for corrupt persisted state', async () => {
    await mkdir(join(state, 'target-change-sets', 'broken'), { recursive: true });
    await writeFile(join(state, 'target-change-sets', 'broken', 'manifest.json'), '{broken');

    await expect(manager().recoverPending()).rejects.toThrow('no valid manifest');
    expect(await readFile(join(target, 'existing.ts'), 'utf-8')).toContain('value = 1');
  });

  it('restores Git HEAD and index after a committed candidate is rejected', async () => {
    await rm(join(target, '.git'), { recursive: true, force: true });
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: target, encoding: 'utf-8' }).trim();
    git('init', '--quiet');
    git('config', 'user.name', 'AAMF Test');
    git('config', 'user.email', 'aamf-test@local.invalid');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'baseline');
    const baselineHead = git('rev-parse', 'HEAD');

    const changes = manager();
    await changes.begin('committed-candidate', { mode: 'full' });
    await writeFile(join(target, 'existing.ts'), 'committed candidate\n');
    await writeFile(join(target, 'created.ts'), 'created\n');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'candidate');

    await changes.rollback('committed-candidate');

    expect(git('rev-parse', 'HEAD')).toBe(baselineHead);
    expect(git('status', '--porcelain')).toBe('');
    expect(await readFile(join(target, 'existing.ts'), 'utf-8')).toBe('export const value = 1;\n');
    expect(await fileExists(join(target, 'created.ts'))).toBe(false);
  });

  it('skips heavy build/dependency directories during full snapshots and preserves them across rollback', async () => {
    await writeFile(join(target, 'Cargo.toml'), '[package]\nname = "demo"\n');
    await mkdir(join(target, 'target', 'debug'), { recursive: true });
    await writeFile(join(target, 'target', 'debug', 'artifact.rlib'), 'cargo-cache\n');
    await mkdir(join(target, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(target, 'node_modules', 'pkg', 'index.js'), 'dep\n');

    const changes = manager();
    await changes.begin('rust-wave', { mode: 'full' });

    // Verify excluded directories were NOT copied into snapshot storage
    const snapshotDirs = await (await import('node:fs/promises')).readdir(join(state, 'target-change-sets'));
    const treeDir = join(state, 'target-change-sets', snapshotDirs[0]!, 'tree');
    expect(await fileExists(join(treeDir, 'Cargo.toml'))).toBe(true);
    expect(await fileExists(join(treeDir, 'target'))).toBe(false);
    expect(await fileExists(join(treeDir, 'node_modules'))).toBe(false);

    await writeFile(join(target, 'existing.ts'), 'mutated\n');
    await writeFile(join(target, 'new-source.rs'), 'fn main() {}\n');

    await changes.rollback('rust-wave');

    expect(await readFile(join(target, 'existing.ts'), 'utf-8')).toBe('export const value = 1;\n');
    expect(await fileExists(join(target, 'new-source.rs'))).toBe(false);
    expect(await readFile(join(target, 'target', 'debug', 'artifact.rlib'), 'utf-8')).toBe('cargo-cache\n');
    expect(await readFile(join(target, 'node_modules', 'pkg', 'index.js'), 'utf-8')).toBe('dep\n');
  });

  it('still snapshots and rolls back a plain target/ directory when no Cargo.toml or pom.xml is present', async () => {
    await mkdir(join(target, 'target'), { recursive: true });
    await writeFile(join(target, 'target', 'module.ts'), 'export const original = true;\n');

    const changes = manager();
    await changes.begin('non-cargo-scope', { mode: 'full' });
    await writeFile(join(target, 'target', 'module.ts'), 'export const original = false;\n');

    await changes.rollback('non-cargo-scope');

    expect(await readFile(join(target, 'target', 'module.ts'), 'utf-8')).toBe('export const original = true;\n');
  });

  it('snapshots only declared files in tracked mode and restores late-tracked Git files from HEAD', async () => {
    await rm(join(target, '.git'), { recursive: true, force: true });
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: target, encoding: 'utf-8' }).trim();
    git('init', '--quiet');
    git('config', 'user.name', 'AAMF Test');
    git('config', 'user.email', 'aamf-test@local.invalid');
    await writeFile(join(target, 'unrelated.ts'), 'export const big = true;\n');
    await writeFile(join(target, 'late.ts'), 'export const before = 1;\n');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'baseline');

    const changes = manager();
    await changes.begin('repass-1', { mode: 'tracked', files: ['existing.ts'] });

    const snapshotDirs = await (await import('node:fs/promises')).readdir(join(state, 'target-change-sets'));
    const treeDir = join(state, 'target-change-sets', snapshotDirs[0]!, 'tree');
    expect(await fileExists(join(treeDir, 'existing.ts'))).toBe(true);
    expect(await fileExists(join(treeDir, 'unrelated.ts'))).toBe(false);

    await writeFile(join(target, 'existing.ts'), 'export const value = 99;\n');
    await writeFile(join(target, 'late.ts'), 'export const before = 2;\n');
    await writeFile(join(target, 'created.ts'), 'new\n');
    await changes.trackFiles('repass-1', ['late.ts', 'created.ts']);

    await changes.rollback('repass-1');

    expect(await readFile(join(target, 'existing.ts'), 'utf-8')).toBe('export const value = 1;\n');
    expect(await readFile(join(target, 'late.ts'), 'utf-8')).toBe('export const before = 1;\n');
    expect(await fileExists(join(target, 'created.ts'))).toBe(false);
    expect(await readFile(join(target, 'unrelated.ts'), 'utf-8')).toBe('export const big = true;\n');
  });
});
