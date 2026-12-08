import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeGitRun, verifyNativeWorktreeOwnership, type EpochTip, type NativeGitRunOptions } from '../../src/core/native-git-run.js';
import * as plumbing from '../../src/core/native-git-worktrees.js';
import { TargetChangeSetManager, type TransactionJournalEntry } from '../../src/core/target-change-set.js';
import { IsolatedWorkspaceManager } from '../../src/core/isolated-workspace.js';

const fixtures: string[] = [];
const identity = { authorName: 'AAMF Test', authorEmail: 'aamf@example.test' };
const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
function git(dir: string, args: string[], input?: string): string {
  return execFileSync('git', ['--no-pager', '-c', `core.hooksPath=${nullDevice}`, '-c', 'commit.gpgSign=false', '-C', dir, ...args], {
    encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: nullDevice, GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Operator', GIT_AUTHOR_EMAIL: 'operator@example.test',
      GIT_COMMITTER_NAME: 'Operator', GIT_COMMITTER_EMAIL: 'operator@example.test' },
  });
}
async function fixture(repo = true, format: 'sha1' | 'sha256' = 'sha1') {
  const parent = resolve('.vitest-fixtures');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'native-git-'));
  fixtures.push(root);
  const targetRoot = join(root, 'target'), stateDir = join(root, 'state');
  const options: NativeGitRunOptions = { projectName: '../demo/unsafe@{name}', ...identity, targetRoot, stateDir, autoInit: true };
  if (repo) {
    await mkdir(targetRoot);
    git(targetRoot, ['init', '-q', '--template=', '--initial-branch=operator', `--object-format=${format}`]);
    await writeFile(join(targetRoot, 'source.txt'), 'original\n');
    git(targetRoot, ['add', '--', 'source.txt']);
    git(targetRoot, ['commit', '-qm', 'operator base']);
  }
  return { root, options, targetRoot, stateDir };
}
afterEach(async () => { await Promise.all(fixtures.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

function tree(dir: string, files: Record<string, string>): string {
  const input = Object.entries(files).map(([name, value]) => {
    const blob = git(dir, ['hash-object', '-w', '--stdin'], value).trim();
    return `100644 blob ${blob}\t${name}\0`;
  }).join('');
  return git(dir, ['mktree', '-z'], input).trim();
}
function changed(dir: string, a: string, b: string): string[] {
  return git(dir, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', a, b]).split('\0').filter(Boolean).sort();
}
function integration(run: NativeGitRun, tip: EpochTip, id: string, candidateTree = tip.tree): TransactionJournalEntry {
  const ref = { flowId: 'flow', executionId: `flow/epoch-${tip.epoch}-task-${id}-integrate`, ownerPhase: 4, subflowKey: 'phase-4' };
  return { version: 2, scopeId: `phase-4-epoch-${tip.epoch}-task-${id}`, createdAt: new Date().toISOString(), status: 'accepted',
    baselineTree: tip.tree, candidateTree, targetPath: run.controlDir, changedPaths: changed(run.targetRoot, tip.tree, candidateTree),
    taskIds: [id], gitFingerprint: { isGitRepo: true, headFile: run.verifiedRef, headSha: tip.verifiedCommit }, completionRef: ref,
    provisional: { kind: 'task', epochIndex: tip.epoch, planFingerprint: tip.plan, intendedTree: candidateTree, executionRefs: [ref],
      validationPaths: ['source.txt'], revalidatedReceiptIds: [], historicalTaskIds: [], deferredHistoricalTaskIds: [] },
    publication: { required: false, commitMessage: '', allowEmpty: false } };
}
async function publication(run: NativeGitRun, scopeId: string, candidateTree: string, head?: EpochTip): Promise<TransactionJournalEntry> {
  const v = await run.verified();
  const evidence = head ? (await run.integrations(head)).map(r => r.entry) : [];
  return { version: 2, scopeId, status: 'accepted', createdAt: new Date().toISOString(), baselineTree: head?.tree ?? v.tree,
    candidateTree, changedPaths: changed(run.targetRoot, v.tree, candidateTree), taskIds: evidence.flatMap(r => r.taskIds),
    gitFingerprint: { isGitRepo: true, headFile: run.verifiedRef, headSha: v.commit }, targetPath: run.controlDir,
    publication: { required: true, commitMessage: 'aamf: accepted output', allowEmpty: false },
    ...(head ? { epochSeal: { epochIndex: head.epoch, planFingerprint: head.plan, integratedTreeOid: head.tree, candidateTreeOid: candidateTree,
      receipts: evidence.map(r => ({ taskId: r.taskIds[0]!, receiptId: r.scopeId })), reverifiedTaskIds: evidence.flatMap(r => r.taskIds) } } : {}) };
}
function privateRefs(run: NativeGitRun) {
  const ns = `refs/aamf/runs/${run.runId}`;
  return { ns, i: `${ns}/integrated`, v: `${ns}/verified`, cursor: `${ns}/cursor` };
}
function refs(dir: string) { return git(dir, ['for-each-ref', '--format=%(refname) %(objectname)']); }

describe('isolated native Git migration', () => {
  it('pins exactly one semantic graph before any epoch, without publishing or touching operator state', async () => {
    const { options, targetRoot } = await fixture();
    const a = await NativeGitRun.open(options, false);
    await a.publishVerified(await publication(a, 'phase-3-scaffold', (await a.verified()).tree));
    const b = await NativeGitRun.open(options, true), before = await a.verified(), index = await readFile(join(targetRoot, '.git', 'index'));
    const digests = ['src/a', 'src/b'].map(owned => createHash('sha256').update(JSON.stringify({ taskId: 'same-task', owned })).digest('hex'));
    const attempts = await Promise.allSettled([a.bindTaskGraph(digests[0]!), b.bindTaskGraph(digests[1]!)]);
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const winner = attempts[0]!.status === 'fulfilled' ? 0 : 1, pinned = digests[winner]!, changed = digests[1 - winner]!;
    const graph = `${privateRefs(a).ns}/task-graph`, authorization = git(targetRoot, ['rev-parse', graph]).trim();
    const resume = await NativeGitRun.open(options, true);
    await Promise.all([a.bindTaskGraph(pinned), resume.bindTaskGraph(pinned)]);
    await expect(resume.bindTaskGraph(changed)).rejects.toThrow(/digest/);
    await expect(resume.bindTaskGraph('../invalid')).rejects.toThrow();
    expect(await resume.verified()).toEqual(before);
    expect(await readFile(join(targetRoot, '.git', 'index'))).toEqual(index);
    expect(await readFile(join(targetRoot, 'source.txt'), 'utf8')).toBe('original\n');
    const epoch = await resume.beginEpoch(0, 'same-frozen-scheduler-plan');
    await resume.rewind(epoch, 'stop');
    await resume.bindTaskGraph(pinned);
    git(targetRoot, ['update-ref', '-d', graph, authorization]);
    await expect(resume.bindTaskGraph(pinned)).rejects.toThrow(/task graph binding/);
    expect(git(targetRoot, ['for-each-ref', '--format=%(refname)', graph])).toBe('');
  });

  it('never backfills an unbound direct-plumbing run, including after a rewind leaves I equal to V', async () => {
    const { options } = await fixture();
    const run = await NativeGitRun.open(options, false), epoch = await run.beginEpoch(0, 'plan');
    await expect(run.bindTaskGraph('a'.repeat(64))).rejects.toThrow(/backfill/);
    await run.rewind(epoch, 'stop');
    const resume = await NativeGitRun.open(options, true);
    expect(await resume.currentEpoch()).toBeUndefined();
    await expect(resume.bindTaskGraph('b'.repeat(64))).rejects.toThrow(/backfill/);
  });

  it('starts on committed HEAD and never changes the operator branch, staged index, dirty bytes or untracked files', async () => {
    const { targetRoot, options, root } = await fixture();
    const head = git(targetRoot, ['rev-parse', 'HEAD']).trim();
    git(targetRoot, ['branch', 'unrelated']);
    await writeFile(join(targetRoot, 'source.txt'), 'staged only\n');
    git(targetRoot, ['add', '--', 'source.txt']);
    await writeFile(join(targetRoot, 'source.txt'), 'working only\n');
    await writeFile(join(targetRoot, 'untracked.txt'), 'leave alone');
    const operatorIndex = await readFile(join(targetRoot, '.git', 'index'));
    const hooks = join(root, 'hooks');
    await mkdir(hooks);
    for (const hook of ['reference-transaction', 'post-checkout']) await writeFile(join(hooks, hook), '#!/bin/sh\nexit 91\n', { mode: 0o755 });
    git(targetRoot, ['config', 'core.hooksPath', hooks]);
    git(targetRoot, ['config', 'commit.gpgSign', 'true']);
    const run = await NativeGitRun.open(options, false);
    expect(await run.verified()).toEqual({ commit: head, tree: git(targetRoot, ['rev-parse', 'HEAD^{tree}']).trim() });
    await run.attachWorktree(run.controlDir, (await run.verified()).tree, head);
    expect(git(run.controlDir, ['diff', '--cached', '--name-only'])).toBe('');
    const output = tree(targetRoot, { 'output.txt': 'generated\n' });
    const entry = await publication(run, 'phase-3', output);
    await plumbing.withCheckoutGuards(run.gitDir, run.verifiedRef, async () => {
      expect(await readdir(run.gitDir)).toContain('HEAD.lock');
      expect(git(targetRoot, ['symbolic-ref', 'HEAD']).trim()).toBe('refs/heads/operator');
    });
    const sha = await run.publishVerified(entry);
    expect(await run.publishVerified(entry)).toBe(sha);
    expect(await run.verifiedReceipt()).toEqual(entry);
    expect(git(targetRoot, ['rev-parse', `${sha}^`]).trim()).toBe(head);
    expect(git(targetRoot, ['rev-parse', `${sha}^{tree}`]).trim()).toBe(output);
    expect(git(targetRoot, ['symbolic-ref', 'HEAD']).trim()).toBe('refs/heads/operator');
    expect(git(targetRoot, ['rev-parse', 'HEAD', 'unrelated']).trim().split('\n')).toEqual([head, head]);
    expect(await readFile(join(targetRoot, '.git', 'index'))).toEqual(operatorIndex);
    expect(await readFile(join(targetRoot, 'source.txt'), 'utf8')).toBe('working only\n');
    expect(await readFile(join(targetRoot, 'untracked.txt'), 'utf8')).toBe('leave alone');
    expect(await readdir(targetRoot)).not.toContain('output.txt');
    const empty = await publication(run, 'phase-5', output);
    const noop = await run.publishVerified(empty);
    expect(noop).not.toBe(sha);
    expect(git(targetRoot, ['rev-list', '--count', `${head}..${noop}`]).trim()).toBe('2');
    expect(await run.verifiedHistory()).toEqual([entry, empty]);
    await expect(run.publishVerified(await publication(run, 'phase-3', output))).rejects.toThrow(/already committed/);
  });

  it('pins real private candidate trees and preserves distinct evidence across sibling integrations and contexts', async () => {
    const { options, targetRoot } = await fixture();
    const run = await NativeGitRun.open(options, false);
    const base = await run.beginEpoch(3, 'plan');
    expect(await run.beginEpoch(3, 'plan')).toEqual(base);
    await expect(run.beginEpoch(3, 'wrong')).rejects.toThrow();
    const task = '../../outside/@{bad}', output = tree(targetRoot, { 'candidate.txt': 'task bytes' });
    const ownershipBlocker = { entryPoint: 'lib', reason: 'needs a facade', facadeFile: 'lib.rs', relatedFiles: ['mod.rs'] };
    const first = integration(run, base, 'sibling');
    await run.integrate(base, first);
    const current = (await run.currentEpoch())!;
    expect(current.commit).not.toBe(base.commit);
    expect(current.tree).toBe(base.tree);
    await run.saveTask(base, task, output, 'ctx/one', ownershipBlocker);
    await run.saveTask(base, task, output, 'ctx/one', ownershipBlocker);
    await expect(run.saveTask(base, task, base.tree, 'ctx/one')).rejects.toThrow(/conflict/i);
    await run.saveTask(base, task, base.tree, 'ctx/two');
    const reopen = await NativeGitRun.open(options, true);
    expect(await reopen.savedTask(current, task, 'ctx/one')).toEqual({ baseCommit: base.commit, baseTree: base.tree, tree: output, ownershipBlocker });
    expect(await reopen.savedTask(current, task, 'wrong')).toBeUndefined();
    expect((await reopen.savedTask(current, task, 'ctx/two'))?.tree).toBe(base.tree);
    await reopen.saveTask(current, task, current.tree, 'ctx/one');
    expect((await reopen.savedTask(current, task, 'ctx/one'))?.baseCommit).toBe(current.commit);
    expect((await reopen.savedTask(base, task, 'ctx/one'))?.tree).toBe(output);
    expect(refs(targetRoot)).not.toMatch(/outside|ctx\/one/);
    await expect(reopen.savedTask({ ...current, generation: crypto.randomUUID() }, task, 'ctx/one')).rejects.toThrow();
    await expect(reopen.saveTask({ ...current, plan: 'foreign' }, task, output, 'ctx/one')).rejects.toThrow();
    expect(await reopen.integrations(current)).toEqual([{ commit: current.commit, parent: base.commit, entry: first }]);
  });

  it('uses the exact commit as its CAS; rejects invalid preimages, membership and execution receipts without moving I', async () => {
    const { options, targetRoot } = await fixture();
    const run = await NativeGitRun.open(options, false), other = await NativeGitRun.open(options, true);
    const base = await run.beginEpoch(0, 'plan');
    const a = integration(run, base, 'a'), b = integration(run, base, 'b', tree(targetRoot, { b: 'b' }));
    for (const invalid of [
      { ...a, status: 'active' as const }, { ...a, taskIds: ['b'] }, { ...a, baselineTree: b.candidateTree! },
      { ...a, changedPaths: ['fabricated'] }, { ...a, gitFingerprint: { ...a.gitFingerprint!, headFile: 'refs/heads/operator' } },
      { ...a, provisional: { ...a.provisional!, planFingerprint: 'foreign' } },
      { ...a, provisional: { ...a.provisional!, epochIndex: 1 } }, { ...a, provisional: { ...a.provisional!, intendedTree: b.candidateTree! } },
      { ...a, provisional: { ...a.provisional!, executionRefs: [{ ...a.completionRef!, ownerPhase: 3 }] } },
      { ...a, completionRef: undefined, provisional: { ...a.provisional!, executionRefs: [{ ...a.completionRef!, executionId: 'flow/epoch-0-task-b-integrate' }] } },
    ]) await expect(run.integrate(base, invalid)).rejects.toThrow();
    const results = await Promise.allSettled([run.integrate(base, a), other.integrate(base, b)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const winner = results[0]!.status === 'fulfilled' ? a : b;
    await expect(run.integrate(base, a)).rejects.toThrow();
    const tip = (await run.currentEpoch())!;
    expect(await run.integrations(tip)).toEqual([{ commit: tip.commit, parent: base.commit, entry: winner }]);
    expect(git(targetRoot, ['rev-parse', `${tip.commit}^`]).trim()).toBe(base.commit);
    const second = integration(run, tip, 'noop');
    await run.integrate(tip, second);
    const last = (await other.currentEpoch())!;
    expect(await other.integrations(last)).toEqual([{ commit: tip.commit, parent: base.commit, entry: winner },
      { commit: last.commit, parent: tip.commit, entry: second }]);
  });

  it('rewinds without moving V, survives retries and excludes old work even after the same epoch reopens', async () => {
    const { options, targetRoot } = await fixture();
    const run = await NativeGitRun.open(options, false), v = await run.verified();
    const base = await run.beginEpoch(7, 'unchanged');
    await run.saveTask(base, 'a', base.tree, 'ctx');
    await run.integrate(base, integration(run, base, 'a'));
    const old = (await run.currentEpoch())!;
    await expect(run.rewind(base, 'wrong-preimage')).rejects.toThrow();
    await run.rewind(old, '../operation/1');
    expect(await run.currentEpoch()).toBeUndefined();
    expect(await run.verified()).toEqual(v);
    // Reconstruct a crash after the authorized rewind changed I but not the generation cursor.
    git(targetRoot, ['update-ref', privateRefs(run).cursor, base.commit, v.commit]);
    expect(await run.currentEpoch()).toBeUndefined();
    const reopen = await NativeGitRun.open(options, true);
    expect(git(targetRoot, ['rev-parse', privateRefs(run).cursor]).trim()).toBe(v.commit);
    await reopen.rewind(old, '../operation/1');
    const fresh = await reopen.beginEpoch(7, 'unchanged');
    expect(fresh.tree).toBe(old.tree);
    expect(fresh.generation).not.toBe(old.generation);
    expect(await reopen.savedTask(fresh, 'a', 'ctx')).toBeUndefined();
    await expect(reopen.saveTask(old, 'a', old.tree, 'ctx')).rejects.toThrow();
    await expect(reopen.integrate(old, integration(run, old, 'delayed'))).rejects.toThrow();
    await expect(reopen.rewind(fresh, '../operation/1')).rejects.toThrow();
    await reopen.rewind(old, '../operation/1');
    expect(await reopen.currentEpoch()).toEqual(fresh);
  });

  it('seals exact post-task bytes in one public commit, archives private receipts, and reconciles the branch/I crash gap', async () => {
    const { options, targetRoot } = await fixture();
    const run = await NativeGitRun.open(options, false), v = await run.verified(), base = await run.beginEpoch(1, 'frozen');
    const entry = integration(run, base, 'a', tree(targetRoot, { x: 'provisional' }));
    await run.integrate(base, entry);
    const tip = (await run.currentEpoch())!;
    const output = tree(targetRoot, { x: 'provisional', y: 'post-task bytes' });
    const seal = await publication(run, 'phase-4-epoch-1', output, tip);
    for (const invalid of [
      { ...seal, epochSeal: undefined }, { ...seal, baselineTree: v.tree }, { ...seal, scopeId: 'foreign' },
      { ...seal, epochSeal: { ...seal.epochSeal!, planFingerprint: 'other' } },
      { ...seal, epochSeal: { ...seal.epochSeal!, receipts: [{ taskId: 'a', receiptId: 'other' }] } },
      { ...seal, epochSeal: { ...seal.epochSeal!, reverifiedTaskIds: [] } },
      { ...seal, epochSeal: { ...seal.epochSeal!, integratedTreeOid: v.tree } },
    ]) await expect(run.publishVerified(invalid)).rejects.toThrow();
    const sha = await run.publishVerified(seal), r = privateRefs(run);
    await expect(run.publishVerified(await publication(run, 'phase-4-epoch-2', output))).rejects.toThrow(/seal/);
    expect(await run.currentEpoch()).toBeUndefined();
    expect(git(targetRoot, ['rev-list', '--parents', '-1', sha]).trim()).toBe(`${sha} ${v.commit}`);
    expect(git(targetRoot, ['rev-parse', `${sha}^{tree}`]).trim()).toBe(output);
    expect(git(targetRoot, ['for-each-ref', '--format=%(objectname)', `${r.ns}/epochs/`]).trim()).toBe(tip.commit);
    // Reconstruct the durable state immediately after public update-ref, before the private cursor handoff.
    git(targetRoot, ['update-ref', '--stdin'], `update ${r.v} ${v.commit} ${sha}\nupdate ${r.i} ${tip.commit} ${sha}\nupdate ${r.cursor} ${base.commit} ${sha}\n`);
    const before = refs(targetRoot), inspected = (await NativeGitRun.inspect(options))!;
    expect(await inspected.currentEpoch()).toBeUndefined();
    expect(await inspected.verifiedReceipt()).toEqual(seal);
    expect(refs(targetRoot)).toBe(before);
    const resume = await NativeGitRun.open(options, true);
    expect(await resume.publishVerified(seal)).toBe(sha);
    expect(git(targetRoot, ['rev-parse', r.i, r.v, r.cursor]).trim().split('\n')).toEqual([sha, sha, sha]);
    expect(await resume.integrations(await resume.beginEpoch(2, 'frozen'))).toEqual([]);
    await expect(resume.publishVerified({ ...seal, scopeId: 'same-message-different-scope' })).rejects.toThrow();
    expect(git(targetRoot, ['rev-list', '--count', `${v.commit}..${run.verifiedRef}`]).trim()).toBe('1');
    git(targetRoot, ['gc', '--prune=now']);
    expect(git(targetRoot, ['rev-parse', `${tip.commit}^`]).trim()).toBe(base.commit);
    expect(await resume.verifiedHistory()).toEqual([seal]);
  });

  it('resolves concurrent identical intents once, including a restart after authorization but before public CAS', async () => {
    const { options, targetRoot } = await fixture();
    const a = await NativeGitRun.open(options, false), b = await NativeGitRun.open(options, true);
    const v = await a.verified();
    const [left, right] = await Promise.all([a.beginEpoch(2, 'plan'), b.beginEpoch(2, 'plan')]);
    expect(left).toEqual(right);
    await Promise.all([a.saveTask(left, 'task', left.tree, 'context'), b.saveTask(right, 'task', right.tree, 'context')]);
    await Promise.all([a.rewind(left, 'same operation'), b.rewind(right, 'same operation')]);
    const entry = await publication(a, 'phase-3', v.tree);
    const [one, two] = await Promise.all([a.publishVerified(entry), b.publishVerified(entry)]);
    expect(one).toBe(two);
    const p = privateRefs(a);
    git(targetRoot, ['update-ref', '--stdin'], [a.verifiedRef, p.v, p.i, p.cursor].map(ref => `update ${ref} ${v.commit} ${one}\n`).join(''));
    expect(await (await NativeGitRun.inspect(options))!.verifiedHistory()).toEqual([]);
    const resume = await NativeGitRun.open(options, true);
    expect(await resume.verifiedHistory()).toEqual([entry]);
    expect(await resume.publishVerified(entry)).toBe(one);
  });

  it('accepts post-integration seal attested via workspaceRegression matching exact candidateTree, while rejecting foreign treeOid', async () => {
    const { options, targetRoot } = await fixture();
    const run = await NativeGitRun.open(options, false), base = await run.beginEpoch(1, 'frozen');
    const entry = integration(run, base, 'a', tree(targetRoot, { 'a.rs': 'pub fn a() {}\n' }));
    await run.integrate(base, entry);
    const tip = (await run.currentEpoch())!;
    const output = tree(targetRoot, { 'a.rs': 'pub fn a() {}\n#[cfg(test)] mod t {}\n' });
    const baseSeal = await publication(run, 'phase-4-epoch-1', output, tip);
    // Reject mismatched workspaceRegression.treeOid when reverifiedTaskIds is empty
    const foreignTreeSeal = {
      ...baseSeal,
      epochSeal: {
        ...baseSeal.epochSeal!,
        reverifiedTaskIds: [],
        workspaceRegression: { treeOid: tip.tree, taskIds: ['a'] },
      },
    };
    await expect(run.publishVerified(foreignTreeSeal)).rejects.toThrow();
    // Accept matching workspaceRegression.treeOid covering task 'a'
    const validRegressionSeal = {
      ...baseSeal,
      epochSeal: {
        ...baseSeal.epochSeal!,
        reverifiedTaskIds: [],
        workspaceRegression: { treeOid: output, taskIds: ['a'] },
      },
    };
    const sha = await run.publishVerified(validRegressionSeal);
    expect(git(targetRoot, ['rev-parse', `${sha}^{tree}`]).trim()).toBe(output);
  });

  it('retries an actual prepare lock collision without adopting or removing a persistent lock', { timeout: 15_000 }, async () => {
    const { options, targetRoot } = await fixture();
    const a = await NativeGitRun.open(options, false), b = await NativeGitRun.open(options, true);
    const v = await a.verified(), entry = await publication(a, 'phase-3', v.tree);
    const ref = `${privateRefs(a).ns}/publications/${v.commit}`, lock = join(a.gitDir, `${ref}.lock`);
    await mkdir(dirname(lock), { recursive: true });
    await writeFile(lock, 'fixture holds this lock', { flag: 'wx' });
    const before = refs(targetRoot);
    await expect(a.publishVerified(entry)).rejects.toThrow(/\.lock.*File exists/);
    expect(await readFile(lock, 'utf8')).toBe('fixture holds this lock');
    expect(refs(targetRoot)).toBe(before);

    // Release our fixture lock only after real Git reports that a contender hit it.
    const gitCommand = plumbing.nativeGit;
    let released = false;
    const probe = vi.spyOn(plumbing, 'nativeGit').mockImplementation(async (...args) => {
      try { return await gitCommand(...args); } catch (error) {
        if (!released && args[1]?.includes(`create ${ref} `) && String(error).includes(`${lock}': File exists`)) {
          released = true;
          await unlink(lock);
        }
        throw error;
      }
    });
    try {
      const [left, right] = await Promise.all([a.publishVerified(entry), b.publishVerified(entry)]);
      expect(released).toBe(true);
      expect(left).toBe(right);
      expect(git(targetRoot, ['rev-list', '--parents', '-1', left]).trim()).toBe(`${left} ${v.commit}`);
      expect(await b.verifiedHistory()).toEqual([entry]);
    } finally { probe.mockRestore(); }
  });

  it('worker cleanup leaves an unowned checkout beside the claimed target and its files intact', async () => {
    const { options, stateDir, targetRoot } = await fixture();
    const run = await NativeGitRun.open(options, false), v = await run.verified();
    const changes = new TargetChangeSetManager(run.controlDir, stateDir, { info: vi.fn(), warn: vi.fn() }, undefined, run);
    const workspace = await new IsolatedWorkspaceManager(changes, stateDir, run.controlDir, targetRoot).createWorkspace('task', v.tree, v.commit);
    const foreign = join(workspace.rootDir, 'review');
    git(targetRoot, ['worktree', 'add', '--detach', '--', foreign, v.commit]);
    await writeFile(join(foreign, 'notes'), 'operator notes');
    await workspace.cleanup();
    expect(await readFile(join(foreign, 'notes'), 'utf8')).toBe('operator notes');
    expect(git(foreign, ['rev-parse', 'HEAD']).trim()).toBe(v.commit);
    await expect(readdir(workspace.targetDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps already published files tracked when a later gate adds ignore rules and rejects a WAL-only publication', async () => {
    const { options, stateDir, targetRoot } = await fixture();
    const run = await NativeGitRun.open(options, false), v = await run.verified();
    const changes = new TargetChangeSetManager(run.controlDir, stateDir, { info: vi.fn(), warn: vi.fn() }, undefined, run);
    await changes.materializeTreeToDirectory(v.tree, run.controlDir, v.commit);
    await writeFile(join(run.controlDir, 'generated.ts'), 'export const generated = true;');
    const generated = await changes.captureSnapshotTree();
    const published = await run.publishVerified(await publication(run, 'phase-3-scaffold', generated));
    await run.attachWorktree(run.controlDir, generated, published);
    await changes.begin('phase-5');
    await writeFile(join(run.controlDir, '.gitignore'), '*.ts\n');
    await writeFile(join(run.controlDir, 'ignored.ts'), 'build product');
    const accepted = await changes.accept('phase-5', { publish: { commitMessage: 'gate', allowEmpty: false } });
    expect(accepted.changedPaths).toEqual(['.gitignore']);
    await changes.markPublished('phase-5', published); // missing Git publication, despite WAL status
    await expect(changes.recoverPending()).rejects.toThrow(/retaining the transaction/);
    expect((await changes.inspectPending())?.status).toBe('published');
    expect(git(targetRoot, ['rev-parse', run.verifiedRef]).trim()).toBe(published);
  });

  it('rejects private receipt bodies with a fabricated preimage or wrong Git parent even when the archive ref also moved', async () => {
    const { options, targetRoot } = await fixture();
    const run = await NativeGitRun.open(options, false), marker = await run.beginEpoch(4, 'plan');
    const other = tree(targetRoot, { x: 'other' }), entry = integration(run, marker, 'task', other);
    const integrated = await run.integrate(marker, entry), raw = git(targetRoot, ['cat-file', 'commit', integrated.commit]);
    const p = privateRefs(run), archive = `${p.ns}/epochs/4/${marker.generation}`;
    for (const bad of [raw.replace(`"baselineTree":"${marker.tree}"`, `"baselineTree":"${other}"`),
      raw.replace(`parent ${marker.commit}`, `parent ${marker.verifiedCommit}`),
      raw.replace(`"generation":"${marker.generation}"`, `"generation":"${crypto.randomUUID()}"`)]) {
      const corrupt = git(targetRoot, ['hash-object', '-t', 'commit', '-w', '--stdin'], bad).trim();
      git(targetRoot, ['update-ref', '--stdin'], `update ${p.i} ${corrupt}\nupdate ${archive} ${corrupt}\n`);
      await expect(run.currentEpoch()).rejects.toThrow();
      git(targetRoot, ['update-ref', '--stdin'], `update ${p.i} ${integrated.commit}\nupdate ${archive} ${integrated.commit}\n`);
    }
    expect((await run.integrations((await run.currentEpoch())!))[0]?.entry).toEqual(entry);
  });

  it('does not trust an operator commit, copied receipt on the wrong parent, edited metadata, symbolic refs or a checked-out migration branch', async () => {
    const { options, targetRoot, root } = await fixture();
    const run = await NativeGitRun.open(options, false), v = await run.verified(), p = privateRefs(run);
    const entry = await publication(run, 'scope', v.tree), sha = await run.publishVerified(entry);
    const raw = git(targetRoot, ['cat-file', 'commit', sha]);
    const fakeCommits = [git(targetRoot, ['commit-tree', v.tree, '-p', v.commit], 'aamf: accepted output\n').trim(),
      ...[raw.replace(`parent ${v.commit}`, `parent ${sha}`), raw.replace('committer AAMF Test', 'committer Operator'),
        raw.replace(/"version":1(?=[,}])/, '"version":42')].map(img => git(targetRoot, ['hash-object', '-t', 'commit', '-w', '--stdin'], img).trim())];
    for (const fake of fakeCommits) {
      git(targetRoot, ['update-ref', run.verifiedRef, fake, sha]);
      await expect(NativeGitRun.inspect(options)).rejects.toThrow();
      git(targetRoot, ['update-ref', run.verifiedRef, sha, fake]);
    }
    // Even changing the authorization alongside the public pointer does not bless a foreign committer.
    const copied = fakeCommits[2]!;
    git(targetRoot, ['update-ref', '--stdin'], `update ${run.verifiedRef} ${copied} ${sha}\nupdate ${p.ns}/publications/${v.commit} ${copied} ${sha}\n`);
    await expect(run.publishVerified(entry)).rejects.toThrow(/metadata/);
    git(targetRoot, ['update-ref', '--stdin'], `update ${run.verifiedRef} ${sha} ${copied}\nupdate ${p.ns}/publications/${v.commit} ${sha} ${copied}\n`);
    git(targetRoot, ['symbolic-ref', p.i, 'refs/heads/operator']);
    await expect(run.currentEpoch()).rejects.toThrow(/symbolic/);
    expect(git(targetRoot, ['rev-parse', 'HEAD']).trim()).toBe(v.commit);
    git(targetRoot, ['update-ref', '--no-deref', p.i, sha]);
    const next = await publication(run, 'another scope', tree(targetRoot, { 'replacement': 'runtime output' }));
    const checkedOut = join(root, 'operator-inspection');
    git(targetRoot, ['worktree', 'add', '-q', checkedOut, run.verifiedRef.slice('refs/heads/'.length)]);
    await writeFile(join(checkedOut, 'source.txt'), 'operator staged');
    git(checkedOut, ['add', '--', 'source.txt']);
    await writeFile(join(checkedOut, 'source.txt'), 'operator unstaged');
    const indexPath = git(checkedOut, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim();
    const indexBytes = await readFile(indexPath);
    await expect(NativeGitRun.open(options, true)).rejects.toThrow(/checked out/);
    await expect(run.publishVerified(next)).rejects.toThrow(/checked out/);
    expect(git(checkedOut, ['rev-parse', 'HEAD']).trim()).toBe(sha);
    expect(await readFile(indexPath)).toEqual(indexBytes);
    expect(await readFile(join(checkedOut, 'source.txt'), 'utf8')).toBe('operator unstaged');
  });

  it('verifies registered detached worktrees in both directions, retargets without checkout and never removes unowned paths', async () => {
    const { options, root, targetRoot, stateDir } = await fixture();
    const run = await NativeGitRun.open(options, false), v = await run.verified();
    const worker = join(stateDir, 'workspaces', 'a', 'target'), check = join(stateDir, 'integrator-verify', 'test');
    await run.attachWorktree(run.controlDir, v.tree, v.commit);
    await run.attachWorktree(worker, v.tree, v.commit);
    await run.attachWorktree(check, v.tree);
    expect((await readdir(worker)).sort()).toEqual(['.git']);
    await verifyNativeWorktreeOwnership(stateDir, run.gitDir, worker, targetRoot);
    await expect(verifyNativeWorktreeOwnership(stateDir, run.gitDir, worker, root)).rejects.toThrow(/operator/);
    expect(git(worker, ['write-tree']).trim()).toBe(v.tree);
    await writeFile(join(worker, 'source.txt'), 'original\n'); // normally populated by raw materialization
    expect(git(worker, ['status', '--porcelain'])).toBe('');
    const otherTree = tree(targetRoot, { 'smudged.txt': 'raw' });
    await expect(run.attachWorktree(worker, otherTree, v.commit)).rejects.toThrow();
    await writeFile(join(worker, 'local'), 'keep until materialized');
    await run.attachWorktree(worker, otherTree);
    expect(await readFile(join(worker, 'local'), 'utf8')).toBe('keep until materialized');
    expect(git(worker, ['rev-parse', 'HEAD^{tree}']).trim()).toBe(otherTree);
    expect(git(worker, ['write-tree']).trim()).toBe(otherTree);
    expect(await readdir(worker)).not.toContain('smudged.txt');
    const marker = join(worker, '.git'), link = await readFile(marker, 'utf8');
    await writeFile(marker, await readFile(join(run.controlDir, '.git'), 'utf8'));
    await expect(run.assertWorktree(worker)).rejects.toThrow();
    await expect(run.removeWorktree(worker)).rejects.toThrow();
    await expect(run.attachWorktree(worker, v.tree)).rejects.toThrow();
    await writeFile(marker, link);
    await writeFile(marker, `${link.trimEnd()}  \n`);
    await expect(run.assertWorktree(worker)).rejects.toThrow();
    await unlink(marker);
    await symlink(join(run.controlDir, '.git'), marker);
    await expect(run.assertWorktree(worker)).rejects.toThrow();
    await unlink(marker); await writeFile(marker, link);
    const moved = join(root, 'saved-worker');
    await rename(worker, moved);
    await mkdir(worker); await writeFile(marker, link);
    await expect(run.removeWorktree(worker)).rejects.toThrow(/replaced/);
    await rm(worker, { recursive: true }); await rename(moved, worker);
    const alien = join(stateDir, 'workspaces', 'foreign');
    git(targetRoot, ['worktree', 'add', '-q', '--detach', '--no-checkout', alien, v.commit]);
    const outside = join(root, 'untouched');
    await mkdir(outside); await writeFile(join(outside, 'sentinel'), 'safe');
    const alias = join(stateDir, 'workspaces', 'alias');
    await symlink(outside, alias);
    for (const dir of [targetRoot, join(stateDir, 'workspaces'), alien, join(alias, 'child'), outside]) {
      await expect(run.attachWorktree(dir, v.tree)).rejects.toThrow();
      await expect(run.removeWorktree(dir)).rejects.toThrow();
    }
    const resume = await NativeGitRun.open(options, true);
    await resume.removeWorktree(worker); await resume.removeWorktree(worker);
    await rm(check, { recursive: true }); // stale registered admin, but no working directory
    await resume.removeWorktree(check);
    await resume.assertWorktree(run.controlDir);
    await resume.removeWorktree(run.controlDir);
    expect(git(targetRoot, ['worktree', 'list', '--porcelain'])).toContain(`worktree ${alien}`);
    expect(await readFile(join(outside, 'sentinel'), 'utf8')).toBe('safe');
    await mkdir(worker); await writeFile(join(worker, 'stranger'), 'safe');
    await expect(resume.removeWorktree(worker)).rejects.toThrow();
  });

  it('startup cleanup reclaims only authenticated abandoned registrations and claims, never control or operator worktrees', async () => {
    const { options, root, targetRoot, stateDir } = await fixture();
    const run = await NativeGitRun.open(options, false), v = await run.verified();
    const worker = join(stateDir, 'workspaces', 'killed', 'target'), verifier = join(stateDir, 'integrator-verify', 'stale');
    await run.attachWorktree(run.controlDir, v.tree, v.commit);
    await run.attachWorktree(worker, v.tree); await run.attachWorktree(verifier, v.tree);
    await writeFile(join(worker, 'scratch'), 'uncommitted worker output');
    await rm(verifier, { recursive: true }); // registered but physically missing
    const operator = join(root, 'operator-checkout'), foreign = join(stateDir, 'workspaces', 'not-an-owned-checkout');
    for (const dir of [operator, foreign]) git(targetRoot, ['worktree', 'add', '--detach', '--no-checkout', dir, v.commit]);
    await writeFile(join(foreign, 'keep'), 'operator data');
    const resume = await NativeGitRun.open(options, true);
    await resume.cleanupStaleWorktrees(); await resume.cleanupStaleWorktrees();
    const registered = git(targetRoot, ['worktree', 'list', '--porcelain']);
    expect(registered).not.toContain(worker); expect(registered).not.toContain(verifier);
    for (const dir of [targetRoot, operator, foreign, run.controlDir]) expect(registered).toContain(`worktree ${dir}\n`);
    await expect(readdir(worker)).rejects.toThrow();
    expect(await readFile(join(foreign, 'keep'), 'utf8')).toBe('operator data');
    expect(await readdir(join(stateDir, 'native-git-worktree-owners'))).toHaveLength(2); // control claim and binding
    await resume.assertWorktree(run.controlDir);
    await resume.removeWorktree(run.controlDir);
    expect(await readdir(join(stateDir, 'native-git-worktree-owners'))).toEqual([]);
  });

  it('accepts a genuinely registered linked target but rejects copied gitfiles and nested writable state', async () => {
    const { options, targetRoot, root } = await fixture();
    const linked = join(root, 'linked'), alias = join(root, 'misdirected');
    git(targetRoot, ['worktree', 'add', '-q', '--detach', linked, 'HEAD']);
    const opts = { ...options, targetRoot: linked };
    for (const stateDir of [join(targetRoot, 'runtime'), join(targetRoot, '.git', 'aamf-state'), join(linked, 'nested')]) {
      await expect(NativeGitRun.open({ ...opts, stateDir }, false)).rejects.toThrow();
      await expect(readdir(stateDir)).rejects.toThrow();
    }
    await mkdir(alias);
    await writeFile(join(alias, '.git'), await readFile(join(linked, '.git')));
    const before = refs(targetRoot);
    await expect(NativeGitRun.open({ ...opts, targetRoot: alias }, false)).rejects.toThrow(/(registered|incompatible)/);
    expect(refs(targetRoot)).toBe(before);
    const run = await NativeGitRun.open(opts, false), v = await run.verified();
    expect(run.gitDir).toBe(join(targetRoot, '.git'));
    expect(v.commit).toBe(git(linked, ['rev-parse', 'HEAD']).trim());
    await run.attachWorktree(run.controlDir, v.tree, v.commit);
    await run.assertWorktree(run.controlDir);
    expect((await NativeGitRun.open(opts, true)).runId).toBe(run.runId);
  });

  it('fails closed on missing/malformed/mismatched locators and auto-initializes an empty target without checking out migration', async () => {
    const { options, targetRoot, stateDir } = await fixture(false);
    expect(await NativeGitRun.inspect(options)).toBeUndefined();
    await expect(NativeGitRun.open(options, true)).rejects.toThrow(/locator/);
    await expect(NativeGitRun.open({ ...options, autoInit: false }, false)).rejects.toThrow();
    await expect(readdir(targetRoot)).rejects.toThrow();
    await expect(readdir(stateDir)).rejects.toThrow();
    await mkdir(targetRoot); await writeFile(join(targetRoot, 'operator-data'), 'do not adopt');
    await expect(NativeGitRun.open(options, false)).rejects.toThrow(/empty directory/);
    expect(await readdir(targetRoot)).toEqual(['operator-data']);
    await unlink(join(targetRoot, 'operator-data'));
    const run = await NativeGitRun.open(options, false), v = await run.verified();
    expect(v.tree).toBe(run.emptyTreeOid);
    expect(git(targetRoot, ['rev-list', '--parents', '-1', v.commit]).trim()).toBe(v.commit);
    expect(git(targetRoot, ['symbolic-ref', 'HEAD']).trim()).toBe('refs/heads/main');
    expect(() => git(targetRoot, ['rev-parse', '--verify', 'HEAD'])).toThrow();
    expect(await readdir(targetRoot)).toEqual(['.git']);
    await run.publishVerified(await publication(run, 'empty operator checkout', v.tree));
    expect(() => git(targetRoot, ['rev-parse', '--verify', 'HEAD'])).toThrow();
    const locator = join(stateDir, 'native-git-run.json'), original = await readFile(locator, 'utf8'), oldRefs = refs(targetRoot);
    expect((await NativeGitRun.inspect(options))?.runId).toBe(run.runId);
    await expect(NativeGitRun.open(options, false)).rejects.toThrow(/already exists/);
    await expect(NativeGitRun.inspect({ ...options, projectName: 'other' })).rejects.toThrow(/mismatch/);
    await writeFile(locator, '{malformed');
    await expect(NativeGitRun.inspect(options)).rejects.toThrow();
    await expect(NativeGitRun.open(options, false)).rejects.toThrow();
    expect(await readFile(locator, 'utf8')).toBe('{malformed');
    await writeFile(locator, original);
    git(targetRoot, ['update-ref', '-d', privateRefs(run).i]);
    await expect(NativeGitRun.open(options, true)).rejects.toThrow(/missing/);
    expect(refs(targetRoot)).not.toBe(oldRefs);
  });

  it('uses repository-native SHA-256 trees and commit lengths', async () => {
    const { options, targetRoot } = await fixture(true, 'sha256');
    const run = await NativeGitRun.open(options, false);
    expect(run.emptyTreeOid).toBe(tree(targetRoot, {}));
    const marker = await run.beginEpoch(0, 'plan');
    expect(marker.commit).toHaveLength(64);
    await run.integrate(marker, integration(run, marker, 'sha256'));
    expect(await run.integrations((await run.currentEpoch())!)).toHaveLength(1);
  });

  it('persists optional wiringPaths on task receipts, validates subset invariant, and remains compatible with legacy receipts', async () => {
    const { options, targetRoot } = await fixture();
    const run = await NativeGitRun.open(options, false);
    const base = await run.beginEpoch(0, 'plan');
    const t1 = tree(targetRoot, { 'a.rs': 'pub fn a() {}', 'lib.rs': 'pub mod a;\n' });
    const legacy = integration(run, base, 'legacy', t1);
    delete legacy.provisional!.wiringPaths;
    await run.integrate(base, legacy);
    const tip1 = (await run.currentEpoch())!;

    const t2 = tree(targetRoot, { 'a.rs': 'pub fn a() {}', 'b.rs': 'pub fn b() {}', 'lib.rs': 'pub mod a;\npub mod b;\n' });
    const invalidWiring = integration(run, tip1, 'bad', t2);
    invalidWiring.provisional!.wiringPaths = ['not-changed.rs'];
    await expect(run.integrate(tip1, invalidWiring)).rejects.toThrow(/inconsistent provisional validation evidence/);

    const wired = integration(run, tip1, 'wired', t2);
    wired.provisional!.wiringPaths = ['lib.rs'];
    await run.integrate(tip1, wired);
    const reopened = await NativeGitRun.open(options, true);
    const entries = await reopened.integrations((await reopened.currentEpoch())!);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.entry.provisional?.wiringPaths).toBeUndefined();
    expect(entries[1]?.entry.provisional?.wiringPaths).toEqual(['lib.rs']);
  });

  it('tolerates legacy stubContract and stubContractChecks fields on existing Git commit frames', async () => {
    const { options, targetRoot } = await fixture();
    const run = await NativeGitRun.open(options, false);
    const base = await run.beginEpoch(0, 'plan');
    const t1 = tree(targetRoot, { 'stub.rs': 'pub fn stub() {}' });
    const legacyEntry = integration(run, base, 'stub-a', t1);
    (legacyEntry.provisional as Record<string, unknown>).stubContract = {
      taskId: 'stub-a',
      originTreeOid: t1,
    };
    await run.integrate(base, legacyEntry);
    const tip = (await run.currentEpoch())!;
    const seal = await publication(run, 'phase-4-epoch-0', t1, tip);
    (seal.epochSeal as unknown as Record<string, unknown>).stubContractChecks = {
      'stub-a': { originTreeOid: t1 },
    };
    await run.publishVerified(seal);

    const inspected = await NativeGitRun.inspect(options);
    expect(inspected).toBeDefined();
    const history = await inspected!.verifiedHistory();
    expect(history).toHaveLength(1);
    expect((history[0]!.epochSeal as unknown as Record<string, unknown>).stubContractChecks).toEqual({
      'stub-a': { originTreeOid: t1 },
    });
  });
});
