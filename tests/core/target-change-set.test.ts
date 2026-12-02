import { afterEach, describe, expect, it } from 'vitest';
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
  ensureGitRepositoryReady,
  finalizeAcceptedTransaction,
  GitPublicationError,
  publishAcceptedTransaction,
} from '../../src/flow/steps/git-automation.js';
import { createSilentLogger } from '../helpers/mocks.js';
import { setupFlowTest } from '../helpers/flow-mocks.js';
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
      options: { git: { enabled: true, autoInit: true, commitPerTask: true, allowEmptyTaskCommits: false } },
    });

    try {
      const targetDir = env.ctx.config.target.outputPath;
      const initialHead = await initRepo(targetDir);

      // 1. Unaccepted crash ('active') -> rollback to baseline
      await env.ctx.targetChanges.begin('tx-active', { taskIds: ['task-1'] });
      await writeFile(join(targetDir, 'unaccepted.txt'), 'draft\n');
      const activeRecovery = await env.ctx.targetChanges.recoverPending();
      expect(activeRecovery).toMatchObject({ outcome: 'rolled-back', scopeId: 'tx-active', taskIds: ['task-1'] });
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
      options: { git: { enabled: true, autoInit: true, commitPerTask: true, allowEmptyTaskCommits: false } },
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

  it('preserves accepted work on disk and blocks advancement when Git publication fails', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: '', exitCode: 0, success: true,
      timedOut: false, duration: 1, stdout: '', stderr: '', tokenUsage: null,
      outputPath: '', outputExists: false, extensions: {},
    }), {
      options: { git: { enabled: true, autoInit: false, commitPerTask: true, allowEmptyTaskCommits: false } },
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
});
