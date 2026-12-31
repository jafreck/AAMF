import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { makeWritableRecursive, nullDevice, preservesPosixMode } from '../../../src/platform.ts';
import { lock, openGit } from '../../../src/workspace/index.ts';
import { targetLockDirectory } from '../../../src/workspace/lock.ts';

const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: nullDevice(),
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

describe('real Git state store and selective replay undo', () => {
  it('commits worktree edits excluding ignorePatterns, preserves siblings on undo, and resolves conflicts via callback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-git-'));
    try {
      await mkdir(join(root, 'source'), { recursive: true });
      const spec = parseConfig({
        name: 'git-sys',
        stateDir: join(root, 'state'),
        source: { path: join(root, 'source'), languages: ['typescript'] },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);

      await using git = await openGit(spec, 'run-1');
      const init = await git.initial();

      const c1 = await git.checkout(init, async cwd => {
        await mkdir(join(cwd, 'src'), { recursive: true });
        await mkdir(join(cwd, 'node_modules/pkg'), { recursive: true });
        await writeFile(join(cwd, 'src/shared.js'), 'line1\nline2\n', 'utf8');
        await writeFile(join(cwd, 'src/a.js'), 'export const a = 1;\n', 'utf8');
        await writeFile(join(cwd, 'node_modules/pkg/ignored.js'), 'ignored\n', 'utf8');
        return (await git.commitWorktree(cwd, init, 'task(u/a): add a', { unitId: 'u', taskId: 'a', kind: 'task' })).revision;
      });

      const filesAfterC1 = await git.listFiles(c1);
      expect(filesAfterC1).toEqual(['src/a.js', 'src/shared.js']);

      const c2 = await git.checkout(c1, async cwd => {
        await writeFile(join(cwd, 'src/b.js'), 'export const b = 2;\n', 'utf8');
        return (await git.commitWorktree(cwd, c1, 'task(u/b): add b', { unitId: 'u', taskId: 'b', kind: 'task' })).revision;
      });

      const c3 = await git.checkout(c2, async cwd => {
        await writeFile(join(cwd, 'src/c.js'), 'export const c = 3;\n', 'utf8');
        return (await git.commitWorktree(cwd, c2, 'task(u/c): add c', { unitId: 'u', taskId: 'c', kind: 'task' })).revision;
      });

      const cleanReplay = await git.replayExcluding(
        init,
        c3,
        new Set([c2.commit]),
        async () => { throw new Error('unexpected conflict'); },
      );
      expect(await git.listFiles(cleanReplay.revision)).toEqual(['src/a.js', 'src/c.js', 'src/shared.js']);
      expect(cleanReplay.conflictResolved).toHaveLength(0);

      const c4 = await git.checkout(c1, async cwd => {
        await writeFile(join(cwd, 'src/shared.js'), 'line1-from-task-d\nline2\n', 'utf8');
        return (await git.commitWorktree(cwd, c1, 'task(u/d): edit shared', { unitId: 'u', taskId: 'd', kind: 'task' })).revision;
      });
      const c5 = await git.checkout(c4, async cwd => {
        await writeFile(join(cwd, 'src/shared.js'), 'line1-from-task-e\nline2\n', 'utf8');
        return (await git.commitWorktree(cwd, c4, 'task(u/e): edit shared again', { unitId: 'u', taskId: 'e', kind: 'task' })).revision;
      });

      let sawMarkers = false;
      let reportedConflicts: readonly string[] = [];
      const conflictReplay = await git.replayExcluding(
        c1,
        c5,
        new Set([c4.commit]),
        async ctx => {
          reportedConflicts = ctx.conflicts;
          return git.checkout(ctx.conflictRevision, async cwd => {
            const text = await readFile(join(cwd, 'src/shared.js'), 'utf8');
            sawMarkers = text.includes('<<<<<<<') && text.includes('>>>>>>>');
            await writeFile(join(cwd, 'src/shared.js'), 'line1-resolved\nline2\n', 'utf8');
            return (await git.commitWorktree(cwd, ctx.ours, 'resolved conflict', { kind: 'conflict' })).revision;
          });
        },
      );
      expect(sawMarkers).toBe(true);
      expect(reportedConflicts).toEqual(['src/shared.js']);
      expect(conflictReplay.conflictResolved).toHaveLength(1);
      const resolvedContent = await git.checkout(
        conflictReplay.revision,
        cwd => readFile(join(cwd, 'src/shared.js'), 'utf8'),
      );
      expect(resolvedContent).toBe('line1-resolved\nline2\n');

      const headRef = `${git.runPrefix}/head`;
      await git.setRef(headRef, conflictReplay.revision);
      const archived = await git.archiveRef(headRef, `${git.runPrefix}/archive/test-1`);
      expect(archived).toBe(conflictReplay.revision.commit);

      const expectedOld = await git.observeRef('refs/heads/exported-result');
      await git.exportRef(conflictReplay.revision, 'refs/heads/exported-result', expectedOld);
      expect(await git.observeRef('refs/heads/exported-result')).toBe(conflictReplay.revision.commit);

      await expect(
        git.checkout(init, async cwd => {
          const target = join(root, 'outside.txt');
          await writeFile(target, 'outside', 'utf8');
          await symlink(target, join(cwd, 'evil-link.js'));
          await git.commitWorktree(cwd, init, 'attempt symlink commit', { kind: 'task' });
        }),
      ).rejects.toThrow(/symlink/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves commit trailers on zero-diff replay', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-zerodiff-'));
    try {
      await mkdir(join(root, 'source'), { recursive: true });
      const spec = parseConfig({
        name: 'git-zerodiff',
        stateDir: join(root, 'state'),
        source: { path: join(root, 'source'), languages: ['typescript'] },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);

      await using git = await openGit(spec, 'run-zerodiff');
      const init = await git.initial();

      const c1 = await git.checkout(init, async cwd => {
        await writeFile(join(cwd, 'a.js'), 'v1\n', 'utf8');
        return (await git.commitWorktree(cwd, init, 'unit-1', { unitId: 'u1', kind: 'unit' })).revision;
      });
      const c2 = await git.checkout(c1, async cwd => {
        await writeFile(join(cwd, 'a.js'), 'v2\n', 'utf8');
        return (await git.commitWorktree(cwd, c1, 'unit-2', { unitId: 'u2', kind: 'unit' })).revision;
      });
      const c3 = await git.checkout(c2, async cwd => {
        await writeFile(join(cwd, 'a.js'), 'v1\n', 'utf8');
        return (await git.commitWorktree(cwd, c2, 'unit-3', { unitId: 'u3', kind: 'unit' })).revision;
      });

      const outcome = await git.replayExcluding(
        c1,
        c3,
        new Set([c2.commit]),
        async () => { throw new Error('unexpected conflict'); },
      );

      expect(outcome.replayed).toHaveLength(1);
      expect(outcome.revision.tree).toBe(c1.tree);
      expect(outcome.revision.commit).not.toBe(c1.commit);
      const history = await git.listCommits(c1.commit, outcome.revision.commit);
      expect(history).toHaveLength(1);
      expect(history[0].trailers.unitId).toBe('u3');
      expect(history[0].trailers.kind).toBe('unit');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('replays onto a non-default anchor preserving empty commits and lists refs scoped by prefix', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-anchor-refs-'));
    try {
      await mkdir(join(root, 'source'), { recursive: true });
      const spec = parseConfig({
        name: 'git-anchor-refs',
        stateDir: join(root, 'state'),
        source: { path: join(root, 'source'), languages: ['typescript'] },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);

      await using git = await openGit(spec, 'run-anchor');
      const init = await git.initial();

      const base = await git.checkout(init, async cwd => {
        await writeFile(join(cwd, 'base.js'), 'export const base = 1;\n', 'utf8');
        return (await git.commitWorktree(cwd, init, 'base', { kind: 'init' })).revision;
      });
      const anchor = await git.checkout(base, async cwd => {
        await writeFile(join(cwd, 'anchor.js'), 'export const anchor = 1;\n', 'utf8');
        return (await git.commitWorktree(cwd, base, 'anchor', { unitId: 'other', kind: 'unit' })).revision;
      });

      const t1 = await git.checkout(base, async cwd => {
        await writeFile(join(cwd, 'u.js'), 'v1\n', 'utf8');
        return (await git.commitWorktree(cwd, base, 'task t1', { unitId: 'u', taskId: 't1', kind: 'task' })).revision;
      });
      const t2 = await git.checkout(t1, async cwd => {
        await writeFile(join(cwd, 'u.js'), 'v2\n', 'utf8');
        return (await git.commitWorktree(cwd, t1, 'task t2', { unitId: 'u', taskId: 't2', kind: 'task' })).revision;
      });
      const t3 = await git.checkout(t2, async cwd => {
        await writeFile(join(cwd, 'u.js'), 'v1\n', 'utf8');
        return (await git.commitWorktree(cwd, t2, 'task t3', { unitId: 'u', taskId: 't3', kind: 'task' })).revision;
      });

      const replayed = await git.replayExcluding(
        base,
        t3,
        new Set([t2.commit]),
        async () => { throw new Error('unexpected conflict'); },
        anchor,
      );

      expect(replayed.replayed).toHaveLength(2);
      expect(await git.listFiles(replayed.revision)).toEqual(['anchor.js', 'base.js', 'u.js']);
      expect(replayed.replayed[1].replayed.tree).toBe(replayed.replayed[0].replayed.tree);
      expect(replayed.replayed[1].replayed.commit).not.toBe(replayed.replayed[0].replayed.commit);
      const history = await git.listCommits(anchor.commit, replayed.revision.commit);
      expect(history.map(entry => entry.trailers.taskId)).toEqual(['t1', 't3']);

      await git.setRef(`${git.runPrefix}/head`, replayed.revision);
      await git.setRef(`${git.runPrefix}/units/u`, replayed.revision);
      await git.setRef(`${git.runPrefix}/checkpoints/init`, base);
      await git.setRef(`${git.runPrefix}-sibling/head`, anchor);

      const runRefs = await git.listRefs(git.runPrefix);
      expect(Object.fromEntries(runRefs)).toEqual({
        [`${git.runPrefix}/checkpoints/init`]: base.commit,
        [`${git.runPrefix}/head`]: replayed.revision.commit,
        [`${git.runPrefix}/units/u`]: replayed.revision.commit,
      });

      const unitRefs = await git.listRefs(`${git.runPrefix}/units/`);
      expect(Object.fromEntries(unitRefs)).toEqual({
        [`${git.runPrefix}/units/u`]: replayed.revision.commit,
      });

      expect((await git.listRefs(`${git.runPrefix}/missing`)).size).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves tracked ignored files from parent tree and locks uninitialized repos consistently across stateDirs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-tracked-ignored-'));
    try {
      const targetDir = join(root, 'target');
      await mkdir(join(root, 'source'), { recursive: true });

      const uninitSpecA = parseConfig({
        name: 'git-lock-a',
        stateDir: join(root, 'state-a'),
        source: { path: join(root, 'source'), languages: ['typescript'] },
        target: { path: targetDir, language: 'javascript' },
      }, root);
      const uninitSpecB = parseConfig({
        name: 'git-lock-b',
        stateDir: join(root, 'state-b'),
        source: { path: join(root, 'source'), languages: ['typescript'] },
        target: { path: targetDir, language: 'javascript' },
      }, root);

      const releaseA = await lock(uninitSpecA);
      try {
        await expect(lock(uninitSpecB)).rejects.toThrow(/Workspace locked:/);
        await mkdir(join(targetDir, 'dist'), { recursive: true });
        await writeFile(join(targetDir, 'dist/tracked.js'), 'original-tracked\n', 'utf8');
        await writeFile(join(targetDir, 'app.js'), 'v1\n', 'utf8');

        execFileSync('git', ['init', '-q', '--initial-branch=main'], { cwd: targetDir, env: gitEnv });
        execFileSync('git', ['add', '-f', 'dist/tracked.js', 'app.js'], { cwd: targetDir, env: gitEnv });
        execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: targetDir, env: gitEnv });

        await expect(lock(uninitSpecB)).rejects.toThrow(/Workspace locked:/);
      } finally {
        await releaseA();
      }
      expect((await readdir(root)).some(name => name.startsWith('.raa-'))).toBe(false);

      const spec = parseConfig({
        name: 'git-tracked-ignored',
        stateDir: join(root, 'state'),
        source: { path: join(root, 'source'), languages: ['typescript'] },
        target: { path: targetDir, language: 'javascript' },
      }, root);

      await using git = await openGit(spec, 'run-tracked');
      const init = await git.initial();
      expect(await git.listFiles(init)).toEqual(['app.js', 'dist/tracked.js']);

      const committed = await git.checkout(init, async cwd => {
        await writeFile(join(cwd, 'dist/tracked.js'), 'modified-in-worktree\n', 'utf8');
        await writeFile(join(cwd, 'dist/untracked.js'), 'should-be-ignored\n', 'utf8');
        await writeFile(join(cwd, 'app.js'), 'v2\n', 'utf8');
        return git.commitWorktree(cwd, init, 'edit app only', { unitId: 'u1', kind: 'task' });
      });

      expect(committed.changed).toEqual(['app.js']);
      expect(await git.listFiles(committed.revision)).toEqual(['app.js', 'dist/tracked.js']);
      const trackedContent = await git.checkout(committed.revision, cwd => readFile(join(cwd, 'dist/tracked.js'), 'utf8'));
      expect(trackedContent).toBe('original-tracked\n');

      const stateEntries = await readdir(spec.stateDir);
      expect(stateEntries.some(name => name.startsWith('raa-stage-'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resolves the linked worktree HEAD instead of the main repository HEAD in openGit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-linked-wt-'));
    try {
      const mainRepo = join(root, 'main-repo');
      const linkedWt = join(root, 'linked-wt');
      await mkdir(join(root, 'source'), { recursive: true });
      await mkdir(mainRepo, { recursive: true });

      execFileSync('git', ['init', '-q', '--initial-branch=main'], { cwd: mainRepo, env: gitEnv });
      await writeFile(join(mainRepo, 'base.js'), 'export const base = 1;\n', 'utf8');
      execFileSync('git', ['add', 'base.js'], { cwd: mainRepo, env: gitEnv });
      execFileSync('git', ['commit', '-q', '-m', 'base commit'], { cwd: mainRepo, env: gitEnv });

      execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', linkedWt], { cwd: mainRepo, env: gitEnv });

      await writeFile(join(linkedWt, 'feature.js'), 'export const feat = 2;\n', 'utf8');
      execFileSync('git', ['add', 'feature.js'], { cwd: linkedWt, env: gitEnv });
      execFileSync('git', ['commit', '-q', '-m', 'feature commit'], { cwd: linkedWt, env: gitEnv });

      await writeFile(join(mainRepo, 'main-only.js'), 'export const mainOnly = 3;\n', 'utf8');
      execFileSync('git', ['add', 'main-only.js'], { cwd: mainRepo, env: gitEnv });
      execFileSync('git', ['commit', '-q', '-m', 'main-only commit'], { cwd: mainRepo, env: gitEnv });

      const mainHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: mainRepo, env: gitEnv, encoding: 'utf8' }).trim();
      const wtHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: linkedWt, env: gitEnv, encoding: 'utf8' }).trim();
      expect(wtHead).not.toBe(mainHead);

      const wtSpec = parseConfig({
        name: 'git-linked-wt',
        stateDir: join(root, 'state'),
        source: { path: join(root, 'source'), languages: ['typescript'] },
        target: { path: linkedWt, language: 'javascript' },
      }, root);

      await using git = await openGit(wtSpec, 'run-linked-wt');
      const init = await git.initial();
      expect(init.commit).toBe(wtHead);
      expect(init.commit).not.toBe(mainHead);
      expect(await git.listFiles(init)).toEqual(['base.js', 'feature.js']);

      const committed = await git.checkout(init, async cwd => {
        await writeFile(join(cwd, 'extra.js'), 'export const extra = 4;\n', 'utf8');
        return git.commitWorktree(cwd, init, 'add extra on linked wt', { unitId: 'u1', kind: 'task' });
      });
      expect(await git.listFiles(committed.revision)).toEqual(['base.js', 'extra.js', 'feature.js']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('anchors target lock directory to user home independent of TMPDIR and enforces private permissions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-lock-dir-'));
    const roHome = join(root, 'ro-home');
    try {
      const homeDir = join(root, 'home');
      const localAppData = join(root, 'appdata');
      const tmpA = join(root, 'tmp-a');
      const tmpB = join(root, 'tmp-b');
      await Promise.all([
        mkdir(homeDir, { recursive: true }),
        mkdir(localAppData, { recursive: true }),
        mkdir(tmpA, { recursive: true }),
        mkdir(tmpB, { recursive: true }),
      ]);

      const dirA = await targetLockDirectory({ homeDir, localAppData, tempDir: tmpA });
      const dirB = await targetLockDirectory({ homeDir, localAppData, tempDir: tmpB });
      expect(dirA).toBe(dirB);
      expect(dirA).not.toContain('tmp-a');
      expect(dirA).not.toContain('tmp-b');

      const fileHome = join(root, 'file-home');
      await mkdir(join(fileHome, '.raa'), { recursive: true });
      await writeFile(join(fileHome, '.raa', 'locks'), 'not-a-dir\n', 'utf8');
      await expect(
        targetLockDirectory({ homeDir: fileHome, localAppData: '', tempDir: tmpA }),
      ).rejects.toThrow(/Invalid workspace lock directory/);

      if (preservesPosixMode()) {
        const looseHome = join(root, 'loose-home');
        const looseLocks = join(looseHome, '.raa', 'locks');
        await mkdir(looseLocks, { recursive: true });
        await chmod(looseLocks, 0o755);
        await expect(
          targetLockDirectory({ homeDir: looseHome, tempDir: tmpA }),
        ).rejects.toThrow(/Invalid workspace lock directory/);

        const symlinkHome = join(root, 'symlink-home');
        const targetDir = join(root, 'decoy');
        await mkdir(join(symlinkHome, '.raa'), { recursive: true });
        await mkdir(targetDir, { recursive: true, mode: 0o700 });
        await symlink(targetDir, join(symlinkHome, '.raa', 'locks'));
        await expect(
          targetLockDirectory({ homeDir: symlinkHome, tempDir: tmpA }),
        ).rejects.toThrow(/Invalid workspace lock directory/);

        if (process.getuid?.() !== 0) {
          await mkdir(roHome, { recursive: true });
          await chmod(roHome, 0o500);
          const fallback = await targetLockDirectory({ homeDir: roHome, tempDir: tmpA });
          expect(fallback).toBe(join(await realpath(tmpA), `raa-locks-${process.getuid!()}`));
        }
      }
    } finally {
      await makeWritableRecursive(roHome);
      await rm(root, { recursive: true, force: true });
    }
  });
});
