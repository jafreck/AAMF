import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { openGit } from '../../../src/workspace/index.ts';

describe('real Git state store and selective replay undo', () => {
  it('commits worktree edits excluding ignorePatterns, preserves siblings on undo, and resolves conflicts via callback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-sys-git-'));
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
      const conflictReplay = await git.replayExcluding(
        c1,
        c5,
        new Set([c4.commit]),
        async ctx => git.checkout(ctx.conflictRevision, async cwd => {
          const text = await readFile(join(cwd, 'src/shared.js'), 'utf8');
          sawMarkers = text.includes('<<<<<<<') && text.includes('>>>>>>>');
          await writeFile(join(cwd, 'src/shared.js'), 'line1-resolved\nline2\n', 'utf8');
          return (await git.commitWorktree(cwd, ctx.ours, 'resolved conflict', { kind: 'conflict' })).revision;
        }),
      );
      expect(sawMarkers).toBe(true);
      expect(conflictReplay.conflictResolved).toHaveLength(1);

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
});
