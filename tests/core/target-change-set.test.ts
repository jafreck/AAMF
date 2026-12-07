import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ActiveTransactionError,
  TargetChangeSetManager,
  UnexpectedGitMutationError,
  UnsupportedTargetEntryError,
} from '../../src/core/target-change-set.js';
import {
  assertValidGitConfiguration,
  ensureGitRepositoryReady,
  finalizeAcceptedTransaction,
  finalizeEpochTransaction,
  finalizePhaseTransaction,
  finalizeTaskTransaction,
  GitPublicationError,
  publishAcceptedTransaction,
} from '../../src/flow/steps/git-automation.js';
import { FlowRunner, defineFlow, step } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../../src/flow/context.js';
import { Phase4CheckpointAdapter } from '../../src/flow/checkpoint-adapter.js';
import { CheckpointManager } from '../../src/core/checkpoint.js';
import { NativeGitRun } from '../../src/core/native-git-run.js';
import { PER_TASK_FLOW_ID } from '../../src/flow/steps/phase4-per-task.js';
import { SYNC_EPOCH_FLOW_ID } from '../../src/flow/steps/phase4-sync-epoch.js';
import { launchAgentWithEvents, buildInvocation } from '../../src/flow/steps/model-routing.js';
import { PHASE } from '../../src/flow/phases.js';
import { createSilentLogger } from '../helpers/mocks.js';
import { setupFlowTest, makeTask } from '../helpers/flow-mocks.js';
import { fileExists } from '../../src/util/fs.js';

const dirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

async function initRepo(targetDir: string): Promise<string> {
  await mkdir(targetDir, { recursive: true });
  git(targetDir, 'init', '--quiet');
  git(targetDir, 'config', 'user.name', 'AAMF Test');
  git(targetDir, 'config', 'user.email', 'aamf-test@local.invalid');
  await writeFile(join(targetDir, 'base.txt'), 'baseline\n');
  git(targetDir, 'add', '-A');
  git(targetDir, 'commit', '--quiet', '-m', 'initial');
  return git(targetDir, 'rev-parse', 'HEAD');
}

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('TargetChangeSetManager (shadow-Git transaction engine)', () => {
  it('snapshots and rolls back managed files, symlinks, executable bits, dirty/untracked files, and path-type swaps without a target .git repo', async () => {
    const root = await makeTempDir('aamf-shadow-nogit-');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(targetDir, 'dir-to-file'), { recursive: true });
    await mkdir(join(targetDir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(targetDir, 'keep.txt'), 'original\r\nbytes\n');
    await writeFile(join(targetDir, '.gitattributes'), '* text=auto eol=lf\n');
    await writeFile(join(targetDir, 'script.sh'), '#!/bin/sh\necho hi\n');
    await chmod(join(targetDir, 'script.sh'), 0o755);
    await writeFile(join(targetDir, 'dir-to-file', 'nested.txt'), 'inside\n');
    await writeFile(join(targetDir, 'file-to-dir'), 'was-a-file\n');
    await symlink('keep.txt', join(targetDir, 'link.txt'));
    await writeFile(join(targetDir, 'node_modules', 'pkg', 'dep.js'), 'cached\n');

    const mgr = new TargetChangeSetManager(targetDir, stateDir, createSilentLogger(root));
    await mgr.begin('tx-1');

    // Mutate everything: edit, delete, flip exec bit, swap file<->dir, swap symlink, add new file, mutate excluded cache
    await writeFile(join(targetDir, 'keep.txt'), 'corrupted\n');
    await rm(join(targetDir, 'script.sh'));
    await writeFile(join(targetDir, 'script.sh'), 'not-exec\n');
    await chmod(join(targetDir, 'script.sh'), 0o644);
    await rm(join(targetDir, 'dir-to-file'), { recursive: true, force: true });
    await writeFile(join(targetDir, 'dir-to-file'), 'now-a-file\n');
    await rm(join(targetDir, 'file-to-dir'));
    await mkdir(join(targetDir, 'file-to-dir'), { recursive: true });
    await writeFile(join(targetDir, 'file-to-dir', 'child.txt'), 'child\n');
    await rm(join(targetDir, 'link.txt'));
    await writeFile(join(targetDir, 'link.txt'), 'regular-file-now\n');
    await writeFile(join(targetDir, 'added.txt'), 'should-disappear\n');
    await writeFile(join(targetDir, 'node_modules', 'pkg', 'dep.js'), 'cache-updated\n');

    await mgr.rollback('tx-1');

    // Exact raw bytes (CRLF preserved despite .gitattributes!), exec bit, symlinks, swaps restored
    expect(await readFile(join(targetDir, 'keep.txt'), 'utf-8')).toBe('original\r\nbytes\n');
    expect(await readFile(join(targetDir, 'script.sh'), 'utf-8')).toBe('#!/bin/sh\necho hi\n');
    expect((await stat(join(targetDir, 'script.sh'))).mode & 0o111).not.toBe(0);
    expect(await readFile(join(targetDir, 'dir-to-file', 'nested.txt'), 'utf-8')).toBe('inside\n');
    expect((await lstat(join(targetDir, 'file-to-dir'))).isFile()).toBe(true);
    expect(await readFile(join(targetDir, 'file-to-dir'), 'utf-8')).toBe('was-a-file\n');
    expect((await lstat(join(targetDir, 'link.txt'))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(targetDir, 'link.txt'))).toBe('keep.txt');
    expect(await fileExists(join(targetDir, 'added.txt'))).toBe(false);
    // Excluded cache directory is preserved untouched across rollback
    expect(await readFile(join(targetDir, 'node_modules', 'pkg', 'dep.js'), 'utf-8')).toBe('cache-updated\n');
  });

  it('leaves target Git HEAD, index, and refs completely untouched across snapshot and rollback', async () => {
    const root = await makeTempDir('aamf-shadow-git-untouched-');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const initialHead = await initRepo(targetDir);

    // Leave dirty & untracked files in target (valid when Git publication is disabled)
    await writeFile(join(targetDir, 'base.txt'), 'dirty-baseline\n');
    await writeFile(join(targetDir, 'untracked-baseline.txt'), 'keep-me\n');
    const indexBefore = await readFile(join(targetDir, '.git', 'index'));
    const headBefore = await readFile(join(targetDir, '.git', 'HEAD'), 'utf-8');

    const mgr = new TargetChangeSetManager(targetDir, stateDir, createSilentLogger(root));
    await mgr.begin('tx-git');
    await writeFile(join(targetDir, 'base.txt'), 'mutated\n');
    await writeFile(join(targetDir, 'ephemeral.txt'), 'temp\n');
    await mgr.rollback('tx-git');

    expect(git(targetDir, 'rev-parse', 'HEAD')).toBe(initialHead);
    expect(await readFile(join(targetDir, '.git', 'HEAD'), 'utf-8')).toBe(headBefore);
    expect(await readFile(join(targetDir, '.git', 'index'))).toEqual(indexBefore);
    expect(await readFile(join(targetDir, 'base.txt'), 'utf-8')).toBe('dirty-baseline\n');
    expect(await readFile(join(targetDir, 'untracked-baseline.txt'), 'utf-8')).toBe('keep-me\n');
    expect(await fileExists(join(targetDir, 'ephemeral.txt'))).toBe(false);
  });

  it('rejects concurrent active transactions against the same target working tree', async () => {
    const root = await makeTempDir('aamf-shadow-concurrent-');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const mgr = new TargetChangeSetManager(targetDir, stateDir, createSilentLogger(root));

    await mgr.begin('tx-a');
    await expect(mgr.begin('tx-b')).rejects.toBeInstanceOf(ActiveTransactionError);
    await mgr.rollback('tx-a');
  });

  it('detects unexpected agent Git metadata mutations on accept and refuses to rewrite history', async () => {
    const root = await makeTempDir('aamf-shadow-git-mutate-');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await initRepo(targetDir);

    const mgr = new TargetChangeSetManager(targetDir, stateDir, createSilentLogger(root));
    await mgr.begin('tx-rogue');

    // Simulate a rogue agent running git add + git commit inside targetDir
    await writeFile(join(targetDir, 'rogue.txt'), 'rogue\n');
    git(targetDir, 'add', 'rogue.txt');
    git(targetDir, 'commit', '--quiet', '-m', 'rogue agent commit');
    const rogueHead = git(targetDir, 'rev-parse', 'HEAD');

    await expect(mgr.accept('tx-rogue')).rejects.toBeInstanceOf(UnexpectedGitMutationError);
    // Target HEAD was NOT automatically rewritten
    expect(git(targetDir, 'rev-parse', 'HEAD')).toBe(rogueHead);
  });

  it('explicitly rejects nested .git repositories inside managed target tree', async () => {
    const root = await makeTempDir('aamf-shadow-nested-git-');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(targetDir, 'subrepo', '.git'), { recursive: true });
    await writeFile(join(targetDir, 'subrepo', '.git', 'HEAD'), 'ref: refs/heads/main\n');

    const mgr = new TargetChangeSetManager(targetDir, stateDir, createSilentLogger(root));
    await expect(mgr.begin('tx-nested')).rejects.toBeInstanceOf(UnsupportedTargetEntryError);
  });

  it('distinguishes unaccepted vs accepted vs published crashes during recovery without losing accepted work or duplicating commits', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: '', exitCode: 0, success: true,
      timedOut: false, duration: 1, stdout: '', stderr: '', tokenUsage: null,
      outputPath: '', outputExists: false, extensions: {},
    }), {
      target: { git: { enabled: true, autoInit: true, commitPerTask: true, allowEmptyTaskCommits: false } },
    });

    try {
      const targetDir = env.ctx.config.target.outputPath;
      const initialHead = await initRepo(targetDir);

      // 1. Unaccepted crash ('active') -> rollback to baseline
      await env.ctx.targetChanges.begin('tx-active', { taskIds: ['task-1'] });
      await writeFile(join(targetDir, 'unaccepted.txt'), 'draft\n');
      await expect(env.ctx.targetChanges.recoverPending()).rejects.toThrow(/Nothing was overwritten/);
      expect(await readFile(join(targetDir, 'unaccepted.txt'), 'utf8')).toBe('draft\n');
      await rm(join(targetDir, 'unaccepted.txt'));
      const activeRecovery = await env.ctx.targetChanges.recoverPending();
      expect(activeRecovery).toMatchObject({ outcome: 'rolled-back', scopeId: 'tx-active', taskIds: ['task-1'] });
      await env.ctx.targetChanges.release('tx-active');
      expect(await fileExists(join(targetDir, 'unaccepted.txt'))).toBe(false);
      expect(git(targetDir, 'rev-parse', 'HEAD')).toBe(initialHead);

      // 2. Crash after durable accept, BEFORE publication -> preserves accepted work, publishes idempotently
      await env.ctx.targetChanges.begin('tx-accepted', { taskIds: ['task-2'] });
      await writeFile(join(targetDir, 'accepted.txt'), 'validated\n');
      await env.ctx.targetChanges.accept('tx-accepted', {
        publish: { commitMessage: 'aamf: complete task-2', allowEmpty: false },
      });

      // Cannot roll back an accepted transaction
      await expect(env.ctx.targetChanges.rollback('tx-accepted')).rejects.toThrow(/Refusing to roll back/);

      // Recover after crash -> retains accepted candidate
      const acceptedRecovery = await env.ctx.targetChanges.recoverPending();
      expect(acceptedRecovery?.outcome).toBe('accepted-pending-publish');
      expect(await readFile(join(targetDir, 'accepted.txt'), 'utf-8')).toBe('validated\n');

      // Finish publication + verify commit created once
      const commitSha = await publishAcceptedTransaction(env.ctx, 'tx-accepted');
      expect(commitSha).toBeTruthy();
      expect(git(targetDir, 'log', '-1', '--pretty=%s')).toBe('aamf: complete task-2');
      const countAfterFirstPublish = Number(git(targetDir, 'rev-list', '--count', 'HEAD'));

      // 3. Crash after publication BEFORE release -> idempotent recovery does NOT duplicate commit
      const publishedRecovery = await env.ctx.targetChanges.recoverPending();
      expect(publishedRecovery?.outcome).toBe('published-pending-release');
      const secondSha = await publishAcceptedTransaction(env.ctx, 'tx-accepted');
      expect(secondSha).toBe(commitSha);
      expect(Number(git(targetDir, 'rev-list', '--count', 'HEAD'))).toBe(countAfterFirstPublish);
      await env.ctx.targetChanges.release('tx-accepted');
      expect(await env.ctx.targetChanges.has('tx-accepted')).toBe(false);
    } finally {
      await env.cleanup();
    }
  });

  it('requires clean initial working tree when Git publication is enabled and publishes only the exact accepted change set', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: '', exitCode: 0, success: true,
      timedOut: false, duration: 1, stdout: '', stderr: '', tokenUsage: null,
      outputPath: '', outputExists: false, extensions: {},
    }), {
      target: { git: { enabled: true, autoInit: true, commitPerTask: true, allowEmptyTaskCommits: false } },
    });

    try {
      const targetDir = env.ctx.config.target.outputPath;
      await initRepo(targetDir);

      // Dirty existing repo fails fast when requireCleanExisting=true
      await writeFile(join(targetDir, 'dirty.txt'), 'uncommitted\n');
      await expect(ensureGitRepositoryReady(env.ctx, { requireCleanExisting: true }))
        .rejects.toThrow(/clean initial working tree/);

      // Clean it up and verify accepted sibling + rejected sibling isolation
      await rm(join(targetDir, 'dirty.txt'));
      await ensureGitRepositoryReady(env.ctx, { requireCleanExisting: true });

      // Accepted sibling 1
      await env.ctx.targetChanges.begin('sibling-1');
      await writeFile(join(targetDir, 'accepted-sibling.ts'), 'export const ok = 1;\n');
      await finalizeAcceptedTransaction(env.ctx, 'sibling-1', {
        commitMessage: 'aamf: accept sibling-1',
      });
      const acceptedHead = git(targetDir, 'rev-parse', 'HEAD');

      // Rejected sibling 2
      await env.ctx.targetChanges.begin('sibling-2');
      await writeFile(join(targetDir, 'rejected-sibling.ts'), 'export const bad = 2;\n');
      await writeFile(join(targetDir, 'accepted-sibling.ts'), 'export const corrupted = 99;\n');
      await env.ctx.targetChanges.rollback('sibling-2');

      // Accepted sibling and published history are completely unaffected
      expect(git(targetDir, 'rev-parse', 'HEAD')).toBe(acceptedHead);
      expect(git(targetDir, 'status', '--porcelain')).toBe('');
      expect(await readFile(join(targetDir, 'accepted-sibling.ts'), 'utf-8')).toBe('export const ok = 1;\n');
      expect(await fileExists(join(targetDir, 'rejected-sibling.ts'))).toBe(false);
    } finally {
      await env.cleanup();
    }
  });

  it.each(['stage-unrelated', 'unstage-accepted', 'change-assume-unchanged'])('preserves an interleaved operator index change after pinning the immutable commit: %s', async race => {
      const env = await setupFlowTest(async () => { throw new Error('No live agent'); }, { target: { git: { enabled: true } } });
      try {
        const { targetChanges: changes } = env.ctx, root = env.ctx.config.target.outputPath;
        await initRepo(root);
        const op = join(root, 'operator.md');
        await writeFile(op, 'original\n'); git(root, 'add', 'operator.md'); git(root, 'commit', '-qm', 'operator baseline');
        const parent = git(root, 'rev-parse', 'HEAD');
        if (race === 'unstage-accepted') {
          await writeFile(join(root, 'a.ts'), 'accepted\n');
          git(root, 'add', 'a.ts'); await rm(join(root, 'a.ts'));
        }
        await changes.begin('immutable-race');
        await writeFile(join(root, 'a.ts'), 'accepted\n');
        await changes.accept('immutable-race', { publish: { commitMessage: 'immutable accepted' } });
        const link = fs.link.bind(fs);
        let observed: Buffer | undefined;
        const raceAtLock = vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
          if (String(to).endsWith('/index.lock')) {
            if (race === 'stage-unrelated') {
              await writeFile(op, 'operator staged\n'); git(root, 'add', 'operator.md'); await writeFile(op, 'original\n');
            } else if (race === 'change-assume-unchanged') git(root, 'update-index', '--assume-unchanged', 'operator.md');
            else git(root, 'reset', '-q', 'HEAD', '--', 'a.ts');
            observed = await readFile(join(root, '.git/index'));
          }
          return link(from, to);
        });
        try { await expect(publishAcceptedTransaction(env.ctx, 'immutable-race')).rejects.toThrow(/Operator Git index changed/); }
        finally { raceAtLock.mockRestore(); }
        expect(await readFile(join(root, '.git/index'))).toEqual(observed);
        expect(git(root, 'rev-parse', 'HEAD')).toBe(parent);
        const wal = (await changes.inspectPending())!;
        expect(wal.status).toBe('accepted');
        const planned = wal.publication!.prepared!;
        expect(git(root, 'show', `${planned.commit}:a.ts`)).toBe('accepted');
        expect(git(root, 'show', `${planned.commit}:operator.md`)).toBe('original');
        expect(git(root, 'diff', '--cached', '--name-only')).toBe(race === 'stage-unrelated' ? 'operator.md' : '');
        // The operator explicitly backs up the conflicting index and stages the intended tree.
        await writeFile(join(env.tempDir, 'operator.index.backup'), observed!);
        if (race === 'change-assume-unchanged') git(root, 'update-index', '--no-assume-unchanged', 'operator.md');
        git(root, 'read-tree', planned.tree);
        expect(await publishAcceptedTransaction(env.ctx, 'immutable-race')).toBe(planned.commit);
        expect(git(root, 'rev-parse', 'HEAD^')).toBe(parent);
        expect(git(root, 'status', '--porcelain')).toBe('');
      } finally { await env.cleanup(); }
    });

  it('logical evidence distinguishes intent-to-add from staging an empty blob with the same path, mode and OID', async () => {
    const root = await makeTempDir('aamf-logical-index-');
    const target = join(root, 'target');
    await initRepo(target);
    const changes = new TargetChangeSetManager(target, join(root, 'state'), createSilentLogger(root));
    await writeFile(join(target, 'empty'), '');
    git(target, 'add', '-N', 'empty');
    const manifest = git(target, 'ls-files', '--stage'), before = await changes.logicalIndexIdentity();
    git(target, 'update-index', '--index-version', '4');
    expect(await changes.logicalIndexIdentity()).toBe(before);
    git(target, 'add', 'empty');
    expect(git(target, 'ls-files', '--stage')).toBe(manifest);
    expect(await changes.logicalIndexIdentity()).not.toBe(before);
  });

  it('does not install an index over operator changes after ref CAS and unlock, even when it exactly matches the earlier index', async () => {
    const env = await setupFlowTest(async () => { throw new Error('No live agent'); }, { target: { git: { enabled: true } } });
    try {
      const { targetChanges: changes } = env.ctx, root = env.ctx.config.target.outputPath;
      const parent = await initRepo(root);
      const beforeBytes = await readFile(join(root, '.git/index'));
      await changes.begin('late-operator');
      await writeFile(join(root, 'a.ts'), 'approved'); await changes.accept('late-operator', { publish: { commitMessage: 'immutable A' } });
      const acknowledge = changes.markPublished.bind(changes);
      const stop = vi.spyOn(changes, 'markPublished').mockImplementationOnce(async (...args) => {
        git(root, 'reset', '-q', parent, '--', 'a.ts');
        // Simulate an IDE restoring its exact saved staging snapshot after unlock.
        await writeFile(join(root, '.git/index'), beforeBytes);
        return acknowledge(...args);
      });
      try { await expect(publishAcceptedTransaction(env.ctx, 'late-operator')).rejects.toThrow(/index was modified/i); }
      finally { stop.mockRestore(); }
      expect(git(root, 'show', 'HEAD:a.ts')).toBe('approved');
      await expect(publishAcceptedTransaction(env.ctx, 'late-operator')).rejects.toThrow(/Operator Git index changed/);
      expect(await readFile(join(root, '.git/index'))).toEqual(beforeBytes);
      git(root, 'update-index', '--index-version', '4');
      const restored = await readFile(join(root, '.git/index'));
      await expect(publishAcceptedTransaction(env.ctx, 'late-operator')).rejects.toThrow(/Operator Git index changed/);
      expect(await readFile(join(root, '.git/index'))).toEqual(restored);
      expect((await changes.inspectPending())?.status).toBe('accepted');
    } finally { await env.cleanup(); }
  });

  it('preserves accepted work on disk and blocks advancement when Git publication fails', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: '', exitCode: 0, success: true,
      timedOut: false, duration: 1, stdout: '', stderr: '', tokenUsage: null,
      outputPath: '', outputExists: false, extensions: {},
    }), {
      target: { git: { enabled: true, autoInit: false, commitPerTask: true, allowEmptyTaskCommits: false } },
    });
    try {
      const targetDir = env.ctx.config.target.outputPath;
      // Target is NOT a git repo and autoInit=false -> publication fails
      await env.ctx.targetChanges.begin('tx-pub-fail');
      await writeFile(join(targetDir, 'good.ts'), 'export const preserved = true;\n');

      await expect(
        finalizeAcceptedTransaction(env.ctx, 'tx-pub-fail', {
          commitMessage: 'aamf: publish fails',
        }),
      ).rejects.toBeInstanceOf(GitPublicationError);

      // Accepted work is preserved on disk and journal remains 'accepted'
      expect(await readFile(join(targetDir, 'good.ts'), 'utf-8')).toBe('export const preserved = true;\n');
      const entry = await env.ctx.targetChanges.getJournalEntry('tx-pub-fail');
      expect(entry?.status).toBe('accepted');
    } finally {
      await env.cleanup();
    }
  });

  it.each(['branch', 'detached'])('projects tracked deletions/modifications and skips only untracked ignored paths on %s HEAD', async checkout => {
    const env = await setupFlowTest(async () => { throw new Error('No live agent'); }, { target: { git: { enabled: true } } });
    try {
      const { targetChanges: changes } = env.ctx, root = env.ctx.config.target.outputPath;
      await initRepo(root);
      await writeFile(join(root, '.gitignore'), '*.generated\n');
      await writeFile(join(root, 'tracked.generated'), 'v1');
      git(root, 'add', '.gitignore'); git(root, 'add', '-f', 'tracked.generated'); git(root, 'commit', '-qm', 'baseline');
      const parent = git(root, 'rev-parse', 'HEAD');
      if (checkout === 'detached') git(root, 'switch', '--detach', '-q', parent);
      await changes.begin('private-index');
      await rm(join(root, 'base.txt')); await writeFile(join(root, 'tracked.generated'), 'v2');
      await writeFile(join(root, 'skipped.generated'), 'private cache');
      await changes.accept('private-index', { publish: { commitMessage: 'stage exact images' } });
      const published = await publishAcceptedTransaction(env.ctx, 'private-index');
      expect(git(root, 'rev-parse', 'HEAD')).toBe(published);
      expect(git(root, 'rev-parse', 'HEAD^')).toBe(parent);
      expect(git(root, 'show', 'HEAD:tracked.generated')).toBe('v2');
      expect(git(root, 'ls-tree', '--name-only', 'HEAD').split('\n')).toEqual(['.gitignore', 'tracked.generated']);
      expect(git(root, 'status', '--porcelain')).toBe('');
    } finally { await env.cleanup(); }
  });

  it('projects publication policy from accepted ignore/attribute blobs even during interleaved working-tree edits', async () => {
    const env = await setupFlowTest(async () => { throw new Error('No live agent'); }, { target: { git: { enabled: true } } });
    try {
      const { targetChanges: changes } = env.ctx, root = env.ctx.config.target.outputPath;
      await initRepo(root);
      const ignore = join(root, '.gitignore'), attrs = join(root, '.gitattributes');
      await changes.begin('immutable-rules');
      await writeFile(ignore, 'excluded.data\n'); await writeFile(attrs, '*.data text eol=crlf\n');
      await writeFile(join(root, 'keep.data'), 'accepted\r\nvalue\r\n'); await writeFile(join(root, 'excluded.data'), 'skip');
      await changes.accept('immutable-rules', { publish: { commitMessage: 'frozen conversion rules' } });
      const paths = changes.publicationPaths.bind(changes);
      vi.spyOn(changes, 'publicationPaths').mockImplementationOnce(async entry => {
        await writeFile(ignore, '*.data\n'); try { return await paths(entry); } finally { await writeFile(ignore, 'excluded.data\n'); }
      });
      const project = changes.projectPublicationIndex.bind(changes);
      vi.spyOn(changes, 'projectPublicationIndex').mockImplementationOnce(async (...args) => {
        await writeFile(attrs, '*.data -text\n'); try { return await project(...args); } finally { await writeFile(attrs, '*.data text eol=crlf\n'); }
      });
      await publishAcceptedTransaction(env.ctx, 'immutable-rules');
      expect(execFileSync('git', ['show', 'HEAD:keep.data'], { cwd: root, encoding: 'utf8' })).toBe('accepted\nvalue\n');
      expect(git(root, 'ls-tree', '--name-only', 'HEAD')).not.toContain('excluded.data');
      expect(git(root, 'status', '--porcelain')).toBe('');
    } finally { await env.cleanup(); }
  });

  it('retains the operator index representation when recovering after acknowledgement but before release', async () => {
    const env = await setupFlowTest(async () => { throw new Error('No live agent'); }, { target: { git: { enabled: true } } });
    try {
      const { targetChanges: changes } = env.ctx, root = env.ctx.config.target.outputPath;
      await initRepo(root); await changes.begin('published-index');
      await writeFile(join(root, 'a'), 'approved'); await changes.accept('published-index', { publish: { commitMessage: 'approved' } });
      const commit = await publishAcceptedTransaction(env.ctx, 'published-index');
      git(root, 'update-index', '--index-version', '4');
      const before = await readFile(join(root, '.git/index'));
      expect((await changes.recoverPending())?.outcome).toBe('published-pending-release');
      expect(await readFile(join(root, '.git/index'))).toEqual(before);
      expect(git(root, 'rev-parse', 'HEAD')).toBe(commit);
    } finally { await env.cleanup(); }
  });

  it('CAS never advances over an intervening operator commit, and a foreign index.lock is never removed', async () => {
    const env = await setupFlowTest(async () => { throw new Error('No live agent'); }, { target: { git: { enabled: true } } });
    try {
      const { targetChanges: changes } = env.ctx, root = env.ctx.config.target.outputPath;
      const parent = await initRepo(root);
      const beforeIndex = await readFile(join(root, '.git/index'));
      await changes.begin('ref-race');
      await writeFile(join(root, 'a.ts'), 'approved'); await changes.accept('ref-race', { publish: { commitMessage: 'approved' } });
      const lock = join(root, '.git/index.lock');
      await writeFile(lock, 'operator lock');
      await expect(publishAcceptedTransaction(env.ctx, 'ref-race')).rejects.toThrow(/Another Git operation/);
      expect(await readFile(lock, 'utf8')).toBe('operator lock');
      await rm(lock);
      const processModule = await import('../../src/util/process.js');
      const spawn = processModule.spawnWithTimeout;
      let operatorHead = '';
      const interleave = vi.spyOn(processModule, 'spawnWithTimeout').mockImplementation(async (cmd, args, options) => {
        if (cmd === 'git' && args[0] === 'update-ref') {
          operatorHead = git(root, 'commit-tree', `${parent}^{tree}`, '-p', parent, '-m', 'operator');
          git(root, 'update-ref', 'HEAD', operatorHead, parent);
        }
        return spawn(cmd, args, options);
      });

      try { await expect(publishAcceptedTransaction(env.ctx, 'ref-race')).rejects.toThrow(/update-ref failed/); }
      finally { interleave.mockRestore(); }
      expect(git(root, 'rev-parse', 'HEAD')).toBe(operatorHead);
      expect(await readFile(join(root, '.git/index'))).toEqual(beforeIndex);
      expect((await changes.inspectPending())?.status).toBe('accepted');
    } finally { await env.cleanup(); }
  });

  it('does not unlink a foreign native lock that replaced the acquisition during durable retirement', async () => {
    const env = await setupFlowTest(async () => { throw new Error('No live agent'); }, { target: { git: { enabled: true } } });
    try {
      const { targetChanges: changes } = env.ctx, root = env.ctx.config.target.outputPath;
      await initRepo(root); await changes.begin('foreign-retirement');
      await writeFile(join(root, 'new.ts'), 'accepted');
      await changes.accept('foreign-retirement', { publish: { commitMessage: 'accepted' } });
      const lock = join(root, '.git/index.lock'), accept = changes.accept.bind(changes);
      vi.spyOn(changes, 'accept').mockImplementation(async (...args) => {
        const result = await accept(...args);
        if (args[1]?.indexProjection && !args[1].indexProjection.lockGeneration) {
          await rm(lock); await writeFile(lock, 'operator lock');
        }
        return result;
      });
      await expect(publishAcceptedTransaction(env.ctx, 'foreign-retirement')).rejects.toThrow(/preserving the external lock/);
      expect(await readFile(lock, 'utf8')).toBe('operator lock');
      expect((await changes.inspectPending())?.status).toBe('accepted');
      expect(git(root, 'show', 'HEAD:new.ts')).toBe('accepted');
    } finally { await env.cleanup(); }
  });

  it('survives a crash between targetChanges.release() and Cadre post-node checkpoint save without re-entering commit on missing journal', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: '', exitCode: 0, success: true,
      timedOut: false, duration: 1, stdout: '', stderr: '', tokenUsage: null,
      outputPath: '', outputExists: false, extensions: {},
    }), {
      target: { git: { enabled: true, autoInit: true, commitPerTask: true, allowEmptyTaskCommits: false } },
      pipeline: { migration: { mode: 'per-task' } },
    });

    try {
      const targetDir = env.ctx.config.target.outputPath;
      await initRepo(targetDir);
      const task1 = { ...makeTask('task-1', []), name: 'Task One', targetFiles: ['src/one.ts'] };
      const task2 = { ...makeTask('task-2', ['task-1']), name: 'Task Two', targetFiles: ['src/two.ts'] };

      let task1CompleteCalls = 0;
      let task2CompleteCalls = 0;
      const buildTestFlow = (simulateCrashAfterRelease: boolean) => defineFlow<MigrationFlowContext>(PER_TASK_FLOW_ID, [
        step<MigrationFlowContext>({
          id: 'task-1/migrate',
          run: async (c) => {
            await c.context.targetChanges.begin('phase-4-task-task-1', {
              taskIds: ['task-1'],
              executionScopePrefix: `${PER_TASK_FLOW_ID}/task-1/`,
              completionRef: {
                executionId: `${PER_TASK_FLOW_ID}/task-1/complete`,
                flowId: PER_TASK_FLOW_ID,
                ownerPhase: 4,
                subflowKey: 'phase-4',
              },
            });
            await mkdir(join(targetDir, 'src'), { recursive: true });
            await writeFile(join(targetDir, 'src', 'one.ts'), 'export const one = 1;\n');
          },
        }),
        step<MigrationFlowContext>({
          id: 'task-1/complete',
          dependsOn: ['task-1/migrate'],
          run: async (c) => {
            task1CompleteCalls++;
            await finalizeTaskTransaction(
              c.context,
              'phase-4-task-task-1',
              task1,
              async () => {
                await c.context.checkpoint.completeTask('task-1');
              },
              {
                executionId: c.executionId,
                flowId: c.flowId,
                ownerPhase: 4,
                subflowKey: 'phase-4',
              },
            );
            if (simulateCrashAfterRelease) {
              // Simulate a hard crash right after release() BEFORE Cadre's post-node persistCheckpoint runs.
              // Snapshot the on-disk checkpoint right now (as SIGKILL would leave it) and abort the runner.
              throw new Error('SIMULATED_CRASH_AFTER_RELEASE');
            }
          },
        }),
        step<MigrationFlowContext>({
          id: 'task-2/migrate',
          dependsOn: ['task-1/complete'],
          run: async (c) => {
            await c.context.targetChanges.begin('phase-4-task-task-2', {
              taskIds: ['task-2'],
              executionScopePrefix: `${PER_TASK_FLOW_ID}/task-2/`,
              completionRef: {
                executionId: `${PER_TASK_FLOW_ID}/task-2/complete`,
                flowId: PER_TASK_FLOW_ID,
                ownerPhase: 4,
                subflowKey: 'phase-4',
              },
            });
            await writeFile(join(targetDir, 'src', 'two.ts'), 'export const two = 2;\n');
          },
        }),
        step<MigrationFlowContext>({
          id: 'task-2/complete',
          dependsOn: ['task-2/migrate'],
          run: async (c) => {
            task2CompleteCalls++;
            await finalizeTaskTransaction(
              c.context,
              'phase-4-task-task-2',
              task2,
              async () => {
                await c.context.checkpoint.completeTask('task-2');
              },
              {
                executionId: c.executionId,
                flowId: c.flowId,
                ownerPhase: 4,
                subflowKey: 'phase-4',
              },
            );
          },
        }),
      ]);

      // 1. Run with simulated crash immediately after release() — capture the exact on-disk checkpoint before Cadre's catch handler runs
      const adapter1 = new Phase4CheckpointAdapter(env.checkpoint);
      const originalSave = adapter1.save.bind(adapter1);
      let freezeDiskAfterCrash = false;
      adapter1.save = async (snapshot) => {
        if (freezeDiskAfterCrash) return;
        await originalSave(snapshot);
      };

      const runner1 = new FlowRunner<MigrationFlowContext>();
      // Freeze adapter writes as soon as release() finishes (simulating hard crash before Cadre's post-node save)
      const origRelease = env.ctx.targetChanges.release.bind(env.ctx.targetChanges);
      env.ctx.targetChanges.release = async (scopeId) => {
        await origRelease(scopeId);
        if (scopeId === 'phase-4-task-task-1') {
          freezeDiskAfterCrash = true;
        }
      };

      await expect(
        runner1.run(buildTestFlow(true), env.ctx, { checkpoint: adapter1, concurrency: 1 }),
      ).rejects.toThrow(/SIMULATED_CRASH_AFTER_RELEASE/);

      // Journal is already gone, yet on-disk checkpoint already has task-1/complete recorded!
      expect(await env.ctx.targetChanges.has('phase-4-task-task-1')).toBe(false);
      const reloadedCheckpoint = new CheckpointManager(env.ctx.paths.root, env.logger);
      await reloadedCheckpoint.load(env.ctx.config.projectName);
      expect(reloadedCheckpoint.getState().completedTasks).toContain('task-1');
      expect(
        reloadedCheckpoint.hasCompletedExecution({
          executionId: `${PER_TASK_FLOW_ID}/task-1/complete`,
          flowId: PER_TASK_FLOW_ID,
          ownerPhase: 4,
          subflowKey: 'phase-4',
        }),
      ).toBe(true);

      // 2. Resume with a fresh FlowRunner + reloaded checkpoint: task-1/complete is skipped, task-2 completes cleanly!
      env.ctx.targetChanges.release = origRelease;
      const resumedCtx: MigrationFlowContext = {
        ...env.ctx,
        checkpoint: reloadedCheckpoint,
      };
      const runner2 = new FlowRunner<MigrationFlowContext>();
      const resumed = await runner2.run(buildTestFlow(false), resumedCtx, {
        checkpoint: new Phase4CheckpointAdapter(reloadedCheckpoint),
        concurrency: 1,
      });

      expect(resumed.status).toBe('completed');
      expect(task1CompleteCalls).toBe(1);
      expect(task2CompleteCalls).toBe(1);
      expect(reloadedCheckpoint.getState().completedTasks).toEqual(['task-1', 'task-2']);
      expect(git(targetDir, 'status', '--porcelain')).toBe('');
    } finally {
      await env.cleanup();
    }
  });

  it('makes finalizeTaskTransaction, finalizeEpochTransaction, and finalizePhaseTransaction idempotent when already completed, but fails closed when unaccepted', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: '', exitCode: 0, success: true,
      timedOut: false, duration: 1, stdout: '', stderr: '', tokenUsage: null,
      outputPath: '', outputExists: false, extensions: {},
    }), {
      target: { git: { enabled: false, autoInit: false, commitPerTask: true, allowEmptyTaskCommits: false } },
    });

    try {
      const task1 = { ...makeTask('task-1'), name: 'Task 1' };
      const taskRef = {
        executionId: `${PER_TASK_FLOW_ID}/task-1/complete`,
        flowId: PER_TASK_FLOW_ID,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      };
      const epochRef = {
        executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-0-commit`,
        flowId: SYNC_EPOCH_FLOW_ID,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      };

      // Missing journal for UNCOMPLETED task/epoch/phase MUST fail closed
      await expect(finalizeTaskTransaction(env.ctx, 'phase-4-task-task-1', task1, undefined, taskRef))
        .rejects.toThrow(/Cannot accept unknown target transaction/);
      await expect(finalizeEpochTransaction(env.ctx, 'phase-4-epoch-0', 0, ['task-1', 'task-2'], undefined, epochRef))
        .rejects.toThrow(/Cannot accept unknown target transaction/);
      await expect(finalizePhaseTransaction(env.ctx, 'phase-6-docs', PHASE.FINALIZATION, 'docs'))
        .rejects.toThrow(/Cannot accept unknown target transaction/);

      // Once task-1 is durably completed in checkpoint, re-running finalizeTaskTransaction with missing journal is idempotent
      await env.checkpoint.completeTask('task-1');
      await expect(
        finalizeTaskTransaction(env.ctx, 'phase-4-task-task-1', task1, undefined, taskRef),
      ).resolves.toBeUndefined();
      expect(env.checkpoint.hasCompletedExecution(taskRef)).toBe(true);

      // Epoch still fails closed when only 1 of 2 tasks is complete
      await expect(finalizeEpochTransaction(env.ctx, 'phase-4-epoch-0', 0, ['task-1', 'task-2'], undefined, epochRef))
        .rejects.toThrow(/Cannot accept unknown target transaction/);

      // Once all epoch tasks are completed, finalizeEpochTransaction is idempotent
      await env.checkpoint.completeTask('task-2');
      await expect(
        finalizeEpochTransaction(env.ctx, 'phase-4-epoch-0', 0, ['task-1', 'task-2'], undefined, epochRef),
      ).resolves.toBeUndefined();
      expect(env.checkpoint.hasCompletedExecution(epochRef)).toBe(true);

      // Once phase is completed, finalizePhaseTransaction is idempotent
      await env.checkpoint.completePhase(PHASE.FINALIZATION, '/out/docs');
      await expect(
        finalizePhaseTransaction(env.ctx, 'phase-6-docs', PHASE.FINALIZATION, 'docs'),
      ).resolves.toBeUndefined();
    } finally {
      await env.cleanup();
    }
  });

  it('rejects incompatible git.enabled=true + commitPerTask=false in per-task mode', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: '', exitCode: 0, success: true,
      timedOut: false, duration: 1, stdout: '', stderr: '', tokenUsage: null,
      outputPath: '', outputExists: false, extensions: {},
    }), {
      target: { git: { enabled: true, autoInit: true, commitPerTask: false, allowEmptyTaskCommits: false } },
      pipeline: { migration: { mode: 'per-task' } },
    });

    try {
      expect(() => assertValidGitConfiguration(env.ctx.config)).toThrow(/commitPerTask=false/);
      await expect(ensureGitRepositoryReady(env.ctx, { requireCleanExisting: true }))
        .rejects.toThrow(/commitPerTask=false/);
    } finally {
      await env.cleanup();
    }
  });

  it('updates metricsCount in memory without rewriting checkpoint files on every agent invocation', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: 'task-1', exitCode: 0, success: true,
      timedOut: false, duration: 5, stdout: '', stderr: '', tokenUsage: { input: 10, output: 5 },
      outputPath: '', outputExists: false, extensions: {},
    }));

    try {
      let saveCalls = 0;
      const origSave = env.checkpoint.save.bind(env.checkpoint);
      env.checkpoint.save = async (st) => {
        saveCalls++;
        await origSave(st);
      };

      const inv = buildInvocation(
        env.ctx,
        'code-migrator',
        { contextPath: join(env.tempDir, 'ctx.json'), outputPath: join(env.tempDir, 'out.json') },
        PHASE.MIGRATION,
        'task-1',
      );
      await launchAgentWithEvents(env.ctx, inv);
      await launchAgentWithEvents(env.ctx, inv);
      await launchAgentWithEvents(env.ctx, inv);

      expect(saveCalls).toBe(0);
      expect(env.checkpoint.getState().metricsCount).toBe(3);

      const jsonl = await readFile(join(env.ctx.paths.metricsDir, 'invocations.jsonl'), 'utf-8');
      expect(jsonl.trim().split('\n')).toHaveLength(3);
    } finally {
      await env.cleanup();
    }
  });

  it('diffTreesUnified computes deterministic unified diffs with path filtering, empty/binary handling, and byte truncation', async () => {
    const root = await makeTempDir('aamf-shadow-unified-diff-');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(targetDir, 'src'), { recursive: true });
    await writeFile(join(targetDir, 'src', 'a.rs'), 'fn a() -> u32 {\n    1\n}\n', 'utf-8');
    await writeFile(join(targetDir, 'src', 'b.rs'), 'fn b() -> u32 {\n    2\n}\n', 'utf-8');
    await writeFile(join(targetDir, 'src', 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));

    const mgr = new TargetChangeSetManager(targetDir, stateDir, createSilentLogger(root));
    const tree1 = await mgr.captureSnapshotTree();

    // Identical trees -> empty diff
    expect(await mgr.diffTreesUnified(tree1, tree1)).toEqual({ diff: '', truncated: false });

    await writeFile(join(targetDir, 'src', 'a.rs'), 'fn a() -> u32 {\n    42\n}\n', 'utf-8');
    await writeFile(join(targetDir, 'src', 'b.rs'), 'fn b() -> u32 {\n    99\n}\n', 'utf-8');
    await writeFile(join(targetDir, 'src', 'blob.bin'), Buffer.from([0x00, 0x05, 0x06, 0xfe]));
    const tree2 = await mgr.captureSnapshotTree();

    // Unfiltered diff includes all changed files (and binary marker cleanly)
    const full = await mgr.diffTreesUnified(tree1, tree2);
    expect(full.truncated).toBe(false);
    expect(full.diff).toContain('a/src/a.rs');
    expect(full.diff).toContain('-    1');
    expect(full.diff).toContain('+    42');
    expect(full.diff).toContain('a/src/b.rs');
    expect(full.diff).toContain('Binary files a/src/blob.bin and b/src/blob.bin differ');

    // Scoped path filter accepts relative & absolute inside targetRoot and ignores paths outside targetRoot
    const scoped = await mgr.diffTreesUnified(tree1, tree2, {
      paths: ['src/a.rs', join(targetDir, 'src', 'a.rs'), '../outside.rs', '/etc/passwd'],
    });
    expect(scoped.truncated).toBe(false);
    expect(scoped.diff).toContain('a/src/a.rs');
    expect(scoped.diff).not.toContain('a/src/b.rs');

    // All scoped paths outside targetRoot -> empty diff (never leaks full-tree diff)
    expect(await mgr.diffTreesUnified(tree1, tree2, { paths: ['../outside.rs', '/etc/passwd'] })).toEqual({
      diff: '',
      truncated: false,
    });

    // Huge diff truncated strictly within maxBytes with explicit notice
    await writeFile(
      join(targetDir, 'src', 'a.rs'),
      Array.from({ length: 200 }, (_, i) => `fn line_${i}() -> &'static str { "${'α'.repeat(30)}" }`).join('\n') + '\n',
      'utf-8',
    );
    const tree3 = await mgr.captureSnapshotTree();
    const capped = await mgr.diffTreesUnified(tree1, tree3, { paths: ['src/a.rs'], maxBytes: 400 });
    expect(capped.truncated).toBe(true);
    expect(Buffer.byteLength(capped.diff, 'utf-8')).toBeLessThanOrEqual(400);
    expect(capped.diff).toContain('diff truncated at 400 bytes');
    expect(capped.diff).not.toContain('\uFFFD');
  });

  it('batches shadow blobs for multi-file binary/empty/symlink trees and verifies private directories via matchesSnapshotTreeFrom', async () => {
    const root = await makeTempDir('aamf-shadow-batch-');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(targetDir, 'src'), { recursive: true });
    const binary = Buffer.from([0x00, 0x0a, 0x0d, 0xff, 0x42, 0x00, 0x7f]);
    await writeFile(join(targetDir, 'src', 'empty.bin'), Buffer.alloc(0));
    await writeFile(join(targetDir, 'src', 'raw.bin'), binary);
    await writeFile(join(targetDir, 'src', 'raw-copy.bin'), binary);
    await writeFile(join(targetDir, 'src', 'code.rs'), 'pub fn ok() -> u8 { 1 }\n', 'utf-8');
    await symlink('code.rs', join(targetDir, 'src', 'alias.rs'));

    const mgr = new TargetChangeSetManager(targetDir, stateDir, createSilentLogger(root));
    const tree = await mgr.captureSnapshotTree();

    const privateDir = join(stateDir, 'workspaces', 'batch-check', 'target');
    await mgr.materializeTreeToDirectory(tree, privateDir);
    expect(await readFile(join(privateDir, 'src', 'empty.bin'))).toEqual(Buffer.alloc(0));
    expect(await readFile(join(privateDir, 'src', 'raw.bin'))).toEqual(binary);
    expect(await readFile(join(privateDir, 'src', 'raw-copy.bin'))).toEqual(binary);
    expect(await readlink(join(privateDir, 'src', 'alias.rs'))).toBe('code.rs');
    expect(await mgr.matchesSnapshotTreeFrom(privateDir, tree)).toBe(true);

    await writeFile(join(privateDir, 'src', 'raw.bin'), Buffer.from([1, 2, 3]));
    expect(await mgr.matchesSnapshotTreeFrom(privateDir, tree)).toBe(false);
    await expect(mgr.matchesSnapshotTreeFrom(root, tree)).rejects.toThrow(/Not a private materialization directory/);

    await writeFile(join(targetDir, 'src', 'raw.bin'), Buffer.from([9, 9]));
    await rm(join(targetDir, 'src', 'empty.bin'));
    await mgr.restoreSnapshotTree(tree);
    expect(await readFile(join(targetDir, 'src', 'empty.bin'))).toEqual(Buffer.alloc(0));
    expect(await readFile(join(targetDir, 'src', 'raw.bin'))).toEqual(binary);
    expect(await mgr.matchesSnapshotTree(tree)).toBe(true);
  });

  it('detects an ignored tracked file reappearing after the worker candidate deleted it', async () => {
    const root = await fs.realpath(await makeTempDir('aamf-native-compare-'));
    const targetRoot = join(root, 'target'), stateDir = join(root, 'state');
    await initRepo(targetRoot);
    await writeFile(join(targetRoot, '.gitignore'), 'base.txt\n');
    git(targetRoot, 'add', '.gitignore');
    git(targetRoot, 'commit', '-qm', 'ignore the already tracked file');
    const run = await NativeGitRun.open({ targetRoot, stateDir, projectName: 'compare', autoInit: false,
      authorName: 'AAMF Test', authorEmail: 'aamf-test@local.invalid' }, false);
    const mgr = new TargetChangeSetManager(run.controlDir, stateDir, createSilentLogger(root), undefined, run);
    const worker = join(stateDir, 'workspaces', 'compare', 'target');
    const base = await run.verified();
    await mgr.materializeTreeToDirectory(base.tree, worker, base.commit);
    await rm(join(worker, 'base.txt'));
    const deleted = await mgr.captureSnapshotTreeFrom(worker);
    expect(await mgr.matchesSnapshotTreeFrom(worker, deleted)).toBe(true);
    await writeFile(join(worker, 'base.txt'), 'unexpected verifier output\n');
    expect(await mgr.matchesSnapshotTreeFrom(worker, deleted)).toBe(false);
  });

  it('resolves target Git repo state and HEAD OID consistently across non-git, unborn, branch, and detached HEAD', async () => {
    const root = await makeTempDir('aamf-git-fp-');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(targetDir, { recursive: true });
    const mgr = new TargetChangeSetManager(targetDir, stateDir, createSilentLogger(root));

    expect(await mgr.hasTargetGitRepo()).toBe(false);
    expect(await mgr.captureGitMetadataFingerprint()).toEqual({ isGitRepo: false });

    git(targetDir, 'init');
    git(targetDir, 'config', 'user.name', 'Test User');
    git(targetDir, 'config', 'user.email', 'test@example.com');
    expect(await mgr.hasTargetGitRepo()).toBe(true);
    const unborn = await mgr.captureGitMetadataFingerprint();
    expect(unborn.isGitRepo).toBe(true);
    expect(unborn.headSha).toBeNull();
    expect(unborn.refsSha256).toBeNull();

    await writeFile(join(targetDir, 'a.txt'), 'one\n', 'utf-8');
    git(targetDir, 'add', 'a.txt');
    git(targetDir, 'commit', '--no-verify', '-m', 'first');
    const commitSha = git(targetDir, 'rev-parse', 'HEAD');
    const onBranch = await mgr.captureGitMetadataFingerprint();
    expect(onBranch.headSha).toBe(commitSha);
    expect(onBranch.headFile).toMatch(/^ref: refs\/heads\//);

    git(targetDir, 'checkout', '-q', '--detach', 'HEAD');
    const detached = await mgr.captureGitMetadataFingerprint();
    expect(detached.headSha).toBe(commitSha);
    expect(detached.headFile).toBe(commitSha);

    git(targetDir, 'checkout', '-q', '--orphan', 'unborn-branch');
    const orphan = await mgr.captureGitMetadataFingerprint();
    expect(orphan.headSha).toBeNull();
    expect(orphan.headFile).toBe('ref: refs/heads/unborn-branch');
    expect(orphan.refsSha256).toBeTruthy();
  });
});
