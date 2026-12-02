import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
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

  it('does not revert concurrent Git commits when rolling back a tracked scope', async () => {
    await rm(join(target, '.git'), { recursive: true, force: true });
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: target, encoding: 'utf-8' }).trim();
    git('init', '--quiet');
    git('config', 'user.name', 'AAMF Test');
    git('config', 'user.email', 'aamf-test@local.invalid');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'baseline');

    const changes = manager();
    await changes.begin('task-a', { mode: 'tracked', files: ['a.ts'] });
    await writeFile(join(target, 'a.ts'), 'candidate a\n');

    // Concurrent task-b commits while task-a is in flight
    await writeFile(join(target, 'b.ts'), 'committed b\n');
    git('add', 'b.ts');
    git('commit', '--quiet', '-m', 'task-b complete');
    const headAfterB = git('rev-parse', 'HEAD');

    await changes.rollback('task-a');

    expect(await fileExists(join(target, 'a.ts'))).toBe(false);
    expect(git('rev-parse', 'HEAD')).toBe(headAfterB);
    expect(await readFile(join(target, 'b.ts'), 'utf-8')).toBe('committed b\n');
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

  describe('git-tree snapshot mode', () => {
    function initGitRepo(dir: string): (...args: string[]) => string {
      const git = (...args: string[]): string =>
        execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
      git('init', '--quiet');
      git('config', 'user.name', 'AAMF Test');
      git('config', 'user.email', 'aamf-test@local.invalid');
      return git;
    }

    it('uses git-tree mode without copying files to disk and preserves HEAD, dirty, untracked, ignored caches, and .aamf on rollback', async () => {
      await rm(join(target, '.git'), { recursive: true, force: true });
      const git = initGitRepo(target);

      await writeFile(join(target, '.gitignore'), 'target/\nnode_modules/\n');
      await writeFile(join(target, 'tracked-clean.ts'), 'export const clean = 1;\n');
      await writeFile(join(target, 'tracked-dirty.ts'), 'export const dirty = 1;\n');
      await writeFile(join(target, 'tracked-deleted.ts'), 'export const gone = true;\n');
      git('add', '-A');
      git('commit', '--quiet', '-m', 'baseline');
      const baselineHead = git('rev-parse', 'HEAD');

      // Mutate working tree before snapshot: dirty tracked, deleted tracked, untracked baseline, ignored caches, .aamf
      await writeFile(join(target, 'tracked-dirty.ts'), 'export const dirty = 2;\n');
      await rm(join(target, 'tracked-deleted.ts'));
      await writeFile(join(target, 'untracked-baseline.ts'), 'export const baseline = true;\n');
      await mkdir(join(target, 'target', 'debug'), { recursive: true });
      await writeFile(join(target, 'target', 'debug', 'artifact.rlib'), 'cargo-cache\n');
      await mkdir(join(target, 'node_modules', 'pkg'), { recursive: true });
      await writeFile(join(target, 'node_modules', 'pkg', 'index.js'), 'dep-cache\n');
      await mkdir(join(target, '.aamf'), { recursive: true });
      await writeFile(join(target, '.aamf', 'state.json'), '{"keep":true}\n');

      const changes = manager();
      await changes.begin('git-wave', { mode: 'full' });

      // Verify manifest uses git-tree mode with treeHash and NO full-tree copy on disk
      const scopeDirs = await readdir(join(state, 'target-change-sets'));
      expect(scopeDirs).toHaveLength(1);
      const scopeDir = join(state, 'target-change-sets', scopeDirs[0]!);
      const manifest = JSON.parse(await readFile(join(scopeDir, 'manifest.json'), 'utf-8')) as {
        mode: string;
        treeHash?: string;
      };
      expect(manifest.mode).toBe('git-tree');
      expect(manifest.treeHash).toMatch(/^[0-9a-f]{40}$/);
      expect(await fileExists(join(scopeDir, 'tree'))).toBe(false);
      expect(await fileExists(join(scopeDir, 'snapshot.index'))).toBe(false);

      // Candidate modifies baseline files, deletes baseline files, creates nested files, tampers with .gitignore, and commits
      await writeFile(join(target, 'tracked-clean.ts'), 'export const clean = 999;\n');
      await rm(join(target, 'tracked-dirty.ts'));
      await writeFile(join(target, 'tracked-deleted.ts'), 'recreated by candidate\n');
      await writeFile(join(target, 'untracked-baseline.ts'), 'corrupted\n');
      await mkdir(join(target, 'nested', 'deep'), { recursive: true });
      await writeFile(join(target, 'nested', 'deep', 'candidate.ts'), 'candidate\n');
      await writeFile(join(target, '.gitignore'), '# emptied by candidate\n');
      git('add', 'tracked-clean.ts', 'tracked-deleted.ts', 'nested/deep/candidate.ts');
      git('commit', '--quiet', '-m', 'candidate commit');

      await changes.rollback('git-wave');

      expect(git('rev-parse', 'HEAD')).toBe(baselineHead);
      expect(await readFile(join(target, '.gitignore'), 'utf-8')).toBe('target/\nnode_modules/\n');
      expect(await readFile(join(target, 'tracked-clean.ts'), 'utf-8')).toBe('export const clean = 1;\n');
      expect(await readFile(join(target, 'tracked-dirty.ts'), 'utf-8')).toBe('export const dirty = 2;\n');
      expect(await fileExists(join(target, 'tracked-deleted.ts'))).toBe(false);
      expect(await readFile(join(target, 'untracked-baseline.ts'), 'utf-8')).toBe('export const baseline = true;\n');
      expect(await fileExists(join(target, 'nested', 'deep', 'candidate.ts'))).toBe(false);
      expect(await fileExists(join(target, 'nested'))).toBe(false);
      expect(await readFile(join(target, 'target', 'debug', 'artifact.rlib'), 'utf-8')).toBe('cargo-cache\n');
      expect(await readFile(join(target, 'node_modules', 'pkg', 'index.js'), 'utf-8')).toBe('dep-cache\n');
      expect(await readFile(join(target, '.aamf', 'state.json'), 'utf-8')).toBe('{"keep":true}\n');
    });

    it('round-trips unborn HEAD repos with untracked baseline files and candidate commits', async () => {
      await rm(join(target, '.git'), { recursive: true, force: true });
      const git = initGitRepo(target);

      const changes = manager();
      await changes.begin('unborn-scope', { mode: 'full' });

      // Candidate modifies existing untracked file, adds a new file, and creates the first commit
      await writeFile(join(target, 'existing.ts'), 'export const value = 42;\n');
      await writeFile(join(target, 'added.ts'), 'new file\n');
      git('add', '-A');
      git('commit', '--quiet', '-m', 'first commit by candidate');

      await changes.rollback('unborn-scope');

      // HEAD must be unborn again and baseline untracked file restored
      expect(() => git('rev-parse', '--verify', 'HEAD')).toThrow();
      expect(await readFile(join(target, 'existing.ts'), 'utf-8')).toBe('export const value = 1;\n');
      expect(await fileExists(join(target, 'added.ts'))).toBe(false);
    });

    it('round-trips an empty unborn HEAD repo with zero baseline files', async () => {
      await rm(target, { recursive: true, force: true });
      await mkdir(target, { recursive: true });
      const git = initGitRepo(target);

      const changes = manager();
      await changes.begin('empty-unborn', { mode: 'full' });

      const scopeDirs = await readdir(join(state, 'target-change-sets'));
      const manifest = JSON.parse(
        await readFile(join(state, 'target-change-sets', scopeDirs[0]!, 'manifest.json'), 'utf-8'),
      ) as { mode: string; treeHash?: string };
      expect(manifest.mode).toBe('git-tree');
      expect(manifest.treeHash).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');

      await writeFile(join(target, 'created.ts'), 'candidate\n');
      await changes.rollback('empty-unborn');

      expect(() => git('rev-parse', '--verify', 'HEAD')).toThrow();
      expect(await fileExists(join(target, 'created.ts'))).toBe(false);
    });

    it('captures same-length dirty edits even when file mtime matches the committed index entry (racy-git)', async () => {
      await rm(join(target, '.git'), { recursive: true, force: true });
      const git = initGitRepo(target);
      git('config', 'core.trustctime', 'false');

      const filePath = join(target, 'racy.ts');
      const baselineContent = 'export const dirty = 1;\n';
      const dirtyContent = 'export const dirty = 2;\n';
      expect(dirtyContent.length).toBe(baselineContent.length);

      await writeFile(filePath, baselineContent);
      const fixedTime = new Date(Date.now() - 10_000);
      await utimes(filePath, fixedTime, fixedTime);
      git('add', '-A');
      git('commit', '--quiet', '-m', 'baseline');

      // Overwrite with same-length content and preserve the exact committed mtime.
      const beforeStat = await stat(filePath);
      await writeFile(filePath, dirtyContent);
      await utimes(filePath, beforeStat.atime, beforeStat.mtime);

      const changes = manager();
      await changes.begin('racy-scope', { mode: 'full' });

      await writeFile(filePath, 'export const dirty = 999;\n');
      await changes.rollback('racy-scope');

      expect(await readFile(filePath, 'utf-8')).toBe(dirtyContent);
    });

    it('round-trips a committed repo whose working tree has all files deleted before snapshot', async () => {
      await rm(join(target, '.git'), { recursive: true, force: true });
      const git = initGitRepo(target);
      git('add', '-A');
      git('commit', '--quiet', '-m', 'baseline');
      const baselineHead = git('rev-parse', 'HEAD');

      await rm(join(target, 'existing.ts'));

      const changes = manager();
      await changes.begin('empty-working-tree', { mode: 'full' });

      const scopeDirs = await readdir(join(state, 'target-change-sets'));
      const manifest = JSON.parse(
        await readFile(join(state, 'target-change-sets', scopeDirs[0]!, 'manifest.json'), 'utf-8'),
      ) as { mode: string; treeHash?: string };
      expect(manifest.mode).toBe('git-tree');
      expect(manifest.treeHash).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');

      await writeFile(join(target, 'existing.ts'), 'recreated by candidate\n');
      await writeFile(join(target, 'extra.ts'), 'candidate\n');
      await changes.rollback('empty-working-tree');

      expect(git('rev-parse', 'HEAD')).toBe(baselineHead);
      expect(await fileExists(join(target, 'existing.ts'))).toBe(false);
      expect(await fileExists(join(target, 'extra.ts'))).toBe(false);
    });

    it('handles file-to-directory and directory-to-file path swaps during git-tree rollback', async () => {
      await rm(join(target, '.git'), { recursive: true, force: true });
      const git = initGitRepo(target);
      await mkdir(join(target, 'dir-was'), { recursive: true });
      await writeFile(join(target, 'dir-was', 'child.ts'), 'child\n');
      await writeFile(join(target, 'file-was'), 'file content\n');
      git('add', '-A');
      git('commit', '--quiet', '-m', 'baseline');

      const changes = manager();
      await changes.begin('swap-scope', { mode: 'full' });

      await rm(join(target, 'dir-was'), { recursive: true, force: true });
      await writeFile(join(target, 'dir-was'), 'now a file\n');
      await rm(join(target, 'file-was'));
      await mkdir(join(target, 'file-was'), { recursive: true });
      await writeFile(join(target, 'file-was', 'nested.ts'), 'now a dir\n');

      await changes.rollback('swap-scope');

      expect(await readFile(join(target, 'dir-was', 'child.ts'), 'utf-8')).toBe('child\n');
      expect(await readFile(join(target, 'file-was'), 'utf-8')).toBe('file content\n');
    });

    it('falls back to filesystem copy when targetRoot is a subdirectory of a parent git repo', async () => {
      await rm(join(target, '.git'), { recursive: true, force: true });
      const parentGit = initGitRepo(root);
      const subTarget = join(root, 'nested-target');
      await mkdir(subTarget, { recursive: true });
      await writeFile(join(subTarget, 'app.ts'), 'export const v = 1;\n');
      parentGit('add', '-A');
      parentGit('commit', '--quiet', '-m', 'parent commit');
      const parentHead = parentGit('rev-parse', 'HEAD');

      const subChanges = new TargetChangeSetManager(subTarget, state, {
        info: vi.fn(),
        warn: vi.fn(),
      });
      await subChanges.begin('sub-scope', { mode: 'full' });

      const scopeDirs = await readdir(join(state, 'target-change-sets'));
      const manifest = JSON.parse(
        await readFile(join(state, 'target-change-sets', scopeDirs[0]!, 'manifest.json'), 'utf-8'),
      ) as { mode: string; git?: unknown };
      expect(manifest.mode).toBe('full');
      expect(manifest.git).toBeUndefined();

      await writeFile(join(subTarget, 'app.ts'), 'export const v = 2;\n');
      await subChanges.rollback('sub-scope');

      expect(await readFile(join(subTarget, 'app.ts'), 'utf-8')).toBe('export const v = 1;\n');
      expect(parentGit('rev-parse', 'HEAD')).toBe(parentHead);
    });

    it('recovers pending git-tree snapshots via recoverPending after a crash', async () => {
      await rm(join(target, '.git'), { recursive: true, force: true });
      const git = initGitRepo(target);
      git('add', '-A');
      git('commit', '--quiet', '-m', 'baseline');
      const baselineHead = git('rev-parse', 'HEAD');

      const beforeCrash = manager();
      beforeCrash.bindTask('task-1', 'wave-0');
      await beforeCrash.begin('wave-0', { mode: 'full' });
      await writeFile(join(target, 'existing.ts'), 'partial wave\n');
      await writeFile(join(target, 'extra.ts'), 'extra\n');
      await beforeCrash.begin('task-1/minor-repass', { mode: 'tracked', files: ['existing.ts'] });
      await writeFile(join(target, 'existing.ts'), 'repass regression\n');

      const afterCrash = manager();
      await expect(afterCrash.recoverPending()).resolves.toEqual({
        scopeId: 'wave-0',
        taskIds: ['task-1'],
      });

      expect(git('rev-parse', 'HEAD')).toBe(baselineHead);
      expect(await readFile(join(target, 'existing.ts'), 'utf-8')).toBe('export const value = 1;\n');
      expect(await fileExists(join(target, 'extra.ts'))).toBe(false);
      expect(await afterCrash.has('wave-0')).toBe(false);
    });
  });
});
