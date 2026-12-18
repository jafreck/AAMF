import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorkspaceRepo, ImmutableRefConflictError, MergeQueue, resolveCanonicalTargetLockPath, RunLedger, RunLockSet, WorktreePool } from '../../src/workspace/index.js';
import type { GateResult, UnitCertificate } from '../../src/spec/contracts.js';
import { publish } from '../../src/workspace/publication-gateway.js';

function okGate(treeOid: string): GateResult {
  return { gateName: 'unit-build', tier: 1, passed: true, treeOid, durationMs: 1, findings: [] };
}

const exec = promisify(execFile);
const dirs: string[] = [];
let sequence = 0;

async function stack(label: string) {
  const root = join(process.cwd(), '.audit-state-tests', `${label}-${process.pid}-${sequence++}`);
  dirs.push(root);
  const target = join(root, 'target');
  const state = join(root, 'state');
  await mkdir(target, { recursive: true });
  const repo = new GitWorkspaceRepo({ targetRoot: target, stateDir: state, runId: 'state-run' });
  const init = await repo.initIntegration({ planHash: 'plan' });
  const ledger = new RunLedger(join(state, 'run.db'));
  ledger.initRun({ runId: 'state-run', planHash: 'plan', activeCommit: init.commitOid });
  return { root, target, state, repo, ledger, init };
}

function cert(unitId: string, commitOid: string, treeOid: string): UnitCertificate {
  return { unitId, generation: 0, planHash: 'plan', treeOid, commitOid, status: 'certified', unitVersion: 1,
    dependencyVersions: {}, evidenceClass: 'unit-tests-only', prerequisiteContracts: {}, checks: [], certifiedAt: new Date().toISOString() };
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('durable state recovery', () => {
  it('refuses workspace evidence from a different execution tree before preparing an intent', async () => {
    const h = await stack('exact-publication');
    try {
      const request = { generation: 0, planHash: 'plan', kind: 'repair' as const, opId: 'exact-proof',
        expectedParentCommit: h.init.commitOid, resultTreeOid: h.init.treeOid };
      const gate = okGate(h.init.treeOid);
      const verification = { treeOid: h.init.treeOid, passed: true,
        results: [{ ...gate, evidence: { verificationTreeOid: '2'.repeat(40) } }] };
      await expect(publish(h.repo, h.ledger, { type: 'verified', request, verification })).rejects.toThrow(/exact tree/);
      expect(h.ledger.getIntent('exact-proof')).toBeUndefined();
      expect(await h.repo.getTipCommit()).toBe(h.init.commitOid);
      const result = await publish(h.repo, h.ledger, { type: 'verified', request,
        verification: { ...verification, results: [gate] } });
      expect((await h.repo.readReceipt(result.commitOid)).gateEvidence).toEqual([gate]);
    } finally { h.ledger.close(); }
  });
  it('does not assign targets with uninitialized Git directories the enclosing checkout lock', async () => {
    const h = await stack('nested-locks');
    try {
      const one = join(h.target, 'one');
      const two = join(h.target, 'two');
      await mkdir(join(one, '.git'), { recursive: true });
      await mkdir(join(two, '.git'), { recursive: true });
      const first = await resolveCanonicalTargetLockPath(one);
      const second = await resolveCanonicalTargetLockPath(two);
      expect(first.lockPath).not.toBe(second.lockPath);
    } finally { h.ledger.close(); }
  });

  it('shares a canonical target lock across state roots and preserves an explicit override', async () => {
    const h = await stack('locks');
    const one = join(h.root, 'one');
    const two = join(h.root, 'two');
    const override = join(h.root, 'locks');
    const first = await RunLockSet.acquire({ stateDir: one, targetPath: h.target, projectName: 'p', runId: 'one', targetLockDir: override });
    try {
      await expect(RunLockSet.acquire({ stateDir: two, targetPath: h.target, projectName: 'p', runId: 'two', targetLockDir: override })).rejects.toThrow(/already locked/);
      const linked = join(h.root, 'linked');
      const { symlink } = await import('node:fs/promises');
      await symlink(h.target, linked);
      await expect(RunLockSet.acquire({ stateDir: two, targetPath: linked, projectName: 'p', runId: 'two', targetLockDir: override })).rejects.toThrow(/already locked/);
      const other = await RunLockSet.acquire({ stateDir: two, targetPath: h.target, projectName: 'p', runId: 'two', targetLockDir: join(h.root, 'other') });
      await other.release();
    } finally { await first.release(); h.ledger.close(); }
  });

  it('encodes colliding and invalid Git IDs and never overwrites an immutable version', async () => {
    const h = await stack('refs');
    try {
      const ids = ['a/b', 'a_b', 'a', 'id-thing', 'bad name', 'a.lock', 'a..b', '@'];
      expect(new Set(ids.map((id) => h.repo.unitRef(id))).size).toBe(ids.length);
      expect(h.repo.unitRef('sample.unit')).toBe('refs/aamf/runs/state-run/units/sample.unit');
      expect(h.repo.unitRef('id-foo')).toBe('refs/aamf/runs/state-run/units/id-foo');
      expect(h.repo.unitRef('id-enc-foo')).toBe('refs/aamf/runs/state-run/units/id-enc-foo');
      expect(h.repo.unitRef('_foo-')).toBe('refs/aamf/runs/state-run/units/_foo-');
      const encoded = h.repo.unitRef('a/b').split('/').at(-1)!;
      expect(h.repo.unitRef(encoded)).not.toBe(h.repo.unitRef('a/b'));
      expect(h.repo.unitRef('a/b')).toContain('/units-encoded/');
      expect(h.repo.unitRef('a_b')).toContain('/units/a_b');
      const unsafeRun = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId: 'a/b' });
      const safeRun = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId: 'a_b' });
      expect(unsafeRun.integrationRef).toContain('refs/aamf/runs-encoded/');
      expect(safeRun.integrationRef).toBe('refs/aamf/runs/a_b/integration');
      const legacyRun = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId: 'id-enc-foo' });
      const legacyInit = await legacyRun.initIntegration({ planHash: 'plan' });
      expect(legacyRun.integrationRef).toBe('refs/aamf/runs/id-enc-foo/integration');
      expect(await legacyRun.getRef('refs/aamf/runs/id-enc-foo/integration')).toBe(legacyInit.commitOid);
      for (const id of ids) await h.repo.updateUnitRef(id, h.init.commitOid, 1);
      const second = await h.repo.promote(h.ledger, { generation: 0, planHash: 'plan', kind: 'stage', expectedParentCommit: h.init.commitOid, resultTreeOid: h.init.treeOid });
      await expect(h.repo.updateUnitRef('a/b', second.commitOid, 1)).rejects.toBeInstanceOf(ImmutableRefConflictError);
      await h.repo.updateUnitRef('a/b', h.init.commitOid, 1);
      expect(await h.repo.getRef(h.repo.unitVersionRef('a/b', 1))).toBe(h.init.commitOid);
      await expect(h.repo.getRef('refs/aamf/bad..ref')).rejects.toThrow();
      await h.repo.recordSafePoint(h.ledger, { generation: 0, name: 'init', kind: 'stage', commitOid: h.init.commitOid, treeOid: h.init.treeOid, unitCerts: [] });
      await h.repo.rewindToSafePoint(h.ledger, 'init');
      expect(await h.repo.getRef(h.repo.unitRef('a/b'))).toBeUndefined();
      expect(await h.repo.getRef(h.repo.unitRef('a_b'))).toBeUndefined();
      expect(await h.repo.getRef(h.repo.unitRef('id-enc-foo'))).toBeUndefined();
      await rm(join(h.target, '.git'), { recursive: true });
      await expect(h.repo.getRef(h.repo.unitRef('a/b'))).rejects.toThrow();
    } finally { h.ledger.close(); }
  });

  it('recovers a rewind after intent, fencing, Git CAS and projection without reporting clean on the old tip', async () => {
    for (const phase of ['intent', 'fence', 'cas', 'projection'] as const) {
      const h = await stack(phase);
      try {
        await h.repo.recordSafePoint(h.ledger, { generation: 0, name: 'init', kind: 'stage', commitOid: h.init.commitOid, treeOid: h.init.treeOid, unitCerts: [] });
        const next = await h.repo.promote(h.ledger, { generation: 0, planHash: 'plan', kind: 'stage', expectedParentCommit: h.init.commitOid, resultTreeOid: h.init.treeOid });
        h.repo.setFaultInjector({
          afterRecoveryIntent: () => { if (phase === 'intent') throw new Error('crash'); },
          afterFence: () => { if (phase === 'fence') throw new Error('crash'); },
          afterGitCas: ({ kind }) => { if (phase === 'cas' && kind === 'rewind') throw new Error('crash'); },
          afterProjection: ({ kind }) => { if (phase === 'projection' && kind === 'rewind') throw new Error('crash'); },
        });

        await expect(h.repo.rewindToSafePoint(h.ledger, 'init')).rejects.toThrow('crash');
        expect(h.ledger.getRecovery()?.state).toBe(phase === 'intent' ? 'pending' : 'fenced');
        h.repo.setFaultInjector();
        const result = await h.repo.reconcile(h.ledger);
        expect(result.status).toBe('replayed');
        expect(result.tipCommit).not.toBe(next.commitOid);
        expect(h.ledger.getRecovery()?.state).toBe('done');
        expect((await h.repo.reconcile(h.ledger)).status).toBe('clean');
      } finally { h.ledger.close(); }
    }
  });

  it('keeps version identities across rewinds and reconciles an interrupted restore of a retained cut', async () => {
    const h = await stack('rewind-unit-versions');
    const unit = 'path/to/unit';
    try {
      await h.repo.recordSafePoint(h.ledger, { generation: 0, name: 'init', kind: 'stage', commitOid: h.init.commitOid, treeOid: h.init.treeOid, unitCerts: [] });
      const first = await h.repo.promote(h.ledger, { generation: 0, planHash: 'plan', kind: 'stage', expectedParentCommit: h.init.commitOid, resultTreeOid: h.init.treeOid });
      const firstCert = cert(unit, first.commitOid, first.treeOid);
      await h.repo.recordUnitCertificate(h.ledger, { generation: 0, cert: firstCert });
      await h.repo.recordSafePoint(h.ledger, { generation: 0, name: 'cut-1', kind: 'cut', commitOid: first.commitOid, treeOid: first.treeOid, unitCerts: [firstCert] });
      expect(h.ledger.getSafePoint('cut-1')?.unitCerts[0]?.commitOid).toBe(first.commitOid);
      const reset = await h.repo.rewindToSafePoint(h.ledger, 'init');
      const nextVersion = await h.repo.nextUnitVersion(unit, h.ledger.getUnit(unit)?.unitVersion);
      expect(nextVersion).toBe(2);
      const second = await h.repo.promote(h.ledger, { generation: reset.generation, planHash: 'plan', kind: 'stage', expectedParentCommit: reset.commitOid, resultTreeOid: reset.treeOid });
      await h.repo.recordUnitCertificate(h.ledger, { generation: reset.generation, cert: {
        ...cert(unit, second.commitOid, second.treeOid), generation: reset.generation, unitVersion: nextVersion,
      } });
      expect(h.ledger.getSafePoint('cut-1')?.unitCerts[0]?.commitOid).toBe(first.commitOid);
      const oldVersionRef = h.repo.unitVersionRef(unit, 1);
      const gitDir = `--git-dir=${await h.repo.getGitDir()}`;
      await exec('git', [gitDir, 'update-ref', oldVersionRef, second.commitOid]);
      const recoveryBeforeFailedPreflight = h.ledger.getRecovery();
      await expect(h.repo.rewindToSafePoint(h.ledger, 'cut-1')).rejects.toBeInstanceOf(ImmutableRefConflictError);
      expect(h.ledger.getRecovery()).toEqual(recoveryBeforeFailedPreflight);
      expect(await h.repo.getTipCommit()).toBe(second.commitOid);
      expect(h.ledger.getRunMeta()?.generation).toBe(reset.generation);
      await exec('git', [gitDir, 'update-ref', oldVersionRef, first.commitOid]);
      expect(await h.repo.getRef(oldVersionRef)).toBe(first.commitOid);
      h.repo.setFaultInjector({ afterGitCas: ({ kind }) => { if (kind === 'rewind') throw new Error('crash'); } });
      await expect(h.repo.rewindToSafePoint(h.ledger, 'cut-1')).rejects.toThrow('crash');
      h.repo.setFaultInjector();
      expect((await h.repo.reconcile(h.ledger)).status).toBe('replayed');
      expect((await h.repo.reconcile(h.ledger)).status).toBe('clean');
      expect(await h.repo.getUnitTip(unit)).toBe(first.commitOid);
      expect(h.ledger.getUnit(unit)?.cert?.commitOid).toBe(first.commitOid);
      expect(await h.repo.getRef(h.repo.unitVersionRef(unit, 2))).toBe(second.commitOid);
      expect(await h.repo.nextUnitVersion(unit)).toBe(3);
    } finally { h.ledger.close(); }
  });

  it('reuses an explicit rewind for the same target after fencing or Git CAS', async () => {
    for (const phase of ['fence', 'cas'] as const) {
      const h = await stack(`repeat-rewind-${phase}`);
      try {
        await h.repo.recordSafePoint(h.ledger, { generation: 0, name: 'init', kind: 'stage', commitOid: h.init.commitOid, treeOid: h.init.treeOid, unitCerts: [] });
        const oldTip = await h.repo.promote(h.ledger, { generation: 0, planHash: 'plan', kind: 'stage', expectedParentCommit: h.init.commitOid, resultTreeOid: h.init.treeOid });
        h.repo.setFaultInjector({
          afterFence: () => { if (phase === 'fence') throw new Error('crash'); },
          afterGitCas: ({ kind }) => { if (phase === 'cas' && kind === 'rewind') throw new Error('crash'); },
        });
        await expect(h.repo.rewindToSafePoint(h.ledger, 'init')).rejects.toThrow('crash');
        const pending = h.ledger.getRecovery()!;
        expect(pending.state).toBe('fenced');
        h.repo.setFaultInjector();
        const repeated = await h.repo.rewindToSafePoint(h.ledger, 'init');
        expect(repeated.generation).toBe(1);
        expect(repeated.commitOid).not.toBe(oldTip.commitOid);
        expect(h.ledger.getRecovery()).toMatchObject({ id: pending.id, generation: 1, state: 'done', commitOid: repeated.commitOid });
        expect((await h.repo.reconcile(h.ledger)).status).toBe('clean');
      } finally { h.ledger.close(); }
    }
  });

  it('repairs missing refs and durable cuts at equal Git/ledger tips and preserves immutable versions', async () => {
    const h = await stack('promotion');
    try {
      const pool = new WorktreePool({ gitDir: await h.repo.getGitDir(), stateDir: h.state, runId: 'state-run' });
      const queue = new MergeQueue({ gitRepo: h.repo, ledger: h.ledger, worktreePool: pool });
      h.repo.setFaultInjector({ afterProjection: () => { throw new Error('crash'); } });
      await expect(queue.submitUnitBranch({ generation: 0, planHash: 'plan', unitId: 'u',
        baseCommit: h.init.commitOid, authoredTreeOid: h.init.treeOid, ownedUnitPaths: ['u'], pinnedDependencyVersions: {}, getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [okGate(h.init.treeOid)],
        buildUnitMeta: () => ({ status: 'certified', unitVersion: 1, dependencyVersions: {}, evidenceClass: 'unit-tests-only', prerequisiteContracts: {} }),
        recordSafeCut: { nextCutName: () => 'cut-1' },
      })).rejects.toThrow('crash');
      expect(h.ledger.getSafePoint('cut-1')).toBeUndefined();
      h.repo.setFaultInjector();
      expect((await h.repo.reconcile(h.ledger)).status).toBe('clean');
      expect(h.ledger.getSafePoint('cut-1')).toBeDefined();
      for (const ref of [h.repo.unitRef('u'), h.repo.safePointRef('cut-1')]) {
        await exec('git', [`--git-dir=${await h.repo.getGitDir()}`, 'update-ref', '-d', ref]);
      }
      await h.repo.reconcile(h.ledger);
      expect(await h.repo.getUnitTip('u')).toBe(await h.repo.getTipCommit());
      expect(h.ledger.getUnit('u')?.cert?.commitOid).toBe(await h.repo.getTipCommit());
      expect(await h.repo.getRef(h.repo.safePointRef('cut-1'))).toBe(await h.repo.getTipCommit());
      await exec('git', [`--git-dir=${await h.repo.getGitDir()}`, 'update-ref', h.repo.unitRef('u'), h.init.commitOid]);
      await h.repo.reconcile(h.ledger);
      expect(await h.repo.getUnitTip('u')).toBe(await h.repo.getTipCommit());
      expect(h.ledger.getUnit('u')?.cert?.commitOid).toBe(await h.repo.getTipCommit());
      await exec('git', [`--git-dir=${await h.repo.getGitDir()}`, 'update-ref', h.repo.unitVersionRef('u', 1), h.init.commitOid]);
      await expect(h.repo.reconcile(h.ledger)).rejects.toBeInstanceOf(ImmutableRefConflictError);
      expect(await h.repo.getRef(h.repo.unitVersionRef('u', 1))).toBe(h.init.commitOid);
    } finally { h.ledger.close(); }
  });

  it('replays preserved tasks with the durable recovery tree as authored candidate', async () => {
    const h = await stack('preserved-tree');
    try {
      h.ledger.upsertTask(0, { taskId: 't', unitId: 'u', ownedPaths: ['u'], dependsOn: [], status: 'pending' });
      const recovery = h.ledger.beginRecovery({
        id: 'retry:target:0', kind: 'retry', target: 'target', reason: 'retry', oldTip: h.init.commitOid, oldGeneration: 0,
        targetCommit: h.init.commitOid, treeOid: h.init.treeOid, preservedUnitCerts: [],
        preservedTasks: [{ taskId: 't', unitId: 'u', ownedPaths: ['u'], dependsOn: [] }],
      });
      h.repo.setFaultInjector({ afterGitCas: ({ kind }) => { if (kind === 'task') throw new Error('crash'); } });
      await expect(h.repo.finishRecovery(h.ledger, recovery)).rejects.toThrow('crash');
      expect(h.ledger.getRecovery()?.state).toBe('promoted');
      const op = `${recovery.id}:task:t`;
      expect(h.ledger.getIntent(op)?.candidateTree).toBe(h.init.treeOid);
      h.repo.setFaultInjector();
      await h.repo.reconcile(h.ledger);
      expect(h.ledger.getTask('t')).toMatchObject({ status: 'integrated', authoredTree: h.init.treeOid });
    } finally { h.ledger.close(); }
  });

  it('rejects a disappearing dependency rather than treating it as unchanged', async () => {
    const h = await stack('dependencies');
    try {
      await h.repo.updateUnitRef('dep', h.init.commitOid, 1);
      const pool = new WorktreePool({ gitDir: await h.repo.getGitDir(), stateDir: h.state, runId: 'state-run' });
      const queue = new MergeQueue({ gitRepo: h.repo, ledger: h.ledger, worktreePool: pool });
      await exec('git', [`--git-dir=${await h.repo.getGitDir()}`, 'update-ref', '-d', h.repo.unitRef('dep')]);
      await expect(queue.submitUnitBranch({ generation: 0, planHash: 'plan', unitId: 'u',
        baseCommit: h.init.commitOid, authoredTreeOid: h.init.treeOid, ownedUnitPaths: ['u'],
        pinnedDependencyVersions: { dep: h.init.commitOid },
        initialGateResults: [okGate(h.init.treeOid)],
        getCurrentUpstreamTips: async (): Promise<Record<string, string>> => { const tip = await h.repo.getUnitTip('dep'); return tip ? { dep: tip } : {}; },
      })).rejects.toThrow(/missing \[dep\]/);
      await expect(queue.submitUnitBranch({ generation: 0, planHash: 'plan', unitId: 'u',
        baseCommit: h.init.commitOid, authoredTreeOid: h.init.treeOid, ownedUnitPaths: ['u'],
        pinnedDependencyVersions: { dep: h.init.commitOid }, getCurrentUpstreamTips: async () => ({ dep: h.init.commitOid }),
        initialGateResults: [okGate(h.init.treeOid)],
      })).rejects.toThrow(/Dependency ref disappeared: dep/);
    } finally { h.ledger.close(); }
  });

  it('forwards stable operation IDs and awaits writer guards across CAS retries', async () => {
    const h = await stack('stable-op');
    try {
      const pool = new WorktreePool({ gitDir: await h.repo.getGitDir(), stateDir: h.state, runId: 'state-run' });
      const queue = new MergeQueue({ gitRepo: h.repo, ledger: h.ledger, worktreePool: pool });
      let reads = 0;
      let guards = 0;
      let before = 0;
      const events: string[] = [];
      const result = await queue.submitUnitBranch({
        opId: 'stable-publication', generation: 0, planHash: 'plan', unitId: 'u',
        baseCommit: h.init.commitOid, authoredTreeOid: h.init.treeOid, ownedUnitPaths: ['u'], pinnedDependencyVersions: {},
        initialGateResults: [okGate(h.init.treeOid)],
        getCurrentUpstreamTips: async () => {
          reads++;
          events.push('tips');
          if (reads === 3) await h.repo.promote(h.ledger, { generation: 0, planHash: 'plan', kind: 'stage',
            expectedParentCommit: h.init.commitOid, resultTreeOid: h.init.treeOid, subject: 'advance while queued' });
          return {};
        },
        validateBeforePublication: async () => { before++; events.push('guard'); },
        validateUnderWriterLock: async () => { guards++; return { ok: true }; },
        recordSafeCut: { nextCutName: () => 'cut-1' },
      });
      expect(result.status).toBe('merged');
      expect(guards).toBe(2);
      expect(before).toBe(2);
      expect(events.indexOf('tips')).toBeLessThan(events.indexOf('guard'));
      expect(h.ledger.getIntent('stable-publication')?.state).toBe('committed');
      expect(h.ledger.getSafePoint('cut-1')).toBeDefined();
      if (result.status === 'merged') expect(result.receipt.opId).toBe('stable-publication');
    } finally { h.ledger.close(); }
  });

  it('reopens a stable pending operation after an after-intent WIP rejection or crash', async () => {
    const h = await stack('after-intent');
    try {
      const candidateDir = join(h.root, 'candidate');
      await mkdir(candidateDir);
      await writeFile(join(candidateDir, 'file'), 'new WIP');
      const candidate = await h.repo.writeTreeFromDir(candidateDir);
      const request = { opId: 'stable', generation: 0, planHash: 'plan', kind: 'unit-publish' as const, unitId: 'u',
        expectedParentCommit: h.init.commitOid, candidateTreeOid: h.init.treeOid, resultTreeOid: h.init.treeOid };
      h.repo.setFaultInjector({ afterIntent: () => { throw new Error('wip-dependents-changed:u'); } });
      await expect(h.repo.promote(h.ledger, request)).rejects.toThrow('wip-dependents-changed:u');
      expect(h.ledger.getIntent('stable')?.state).toBe('aborted');
      h.repo.setFaultInjector({ afterIntent: () => { throw new Error('crash'); } });
      await expect(h.repo.promote(h.ledger, request)).rejects.toThrow('crash');
      expect(h.ledger.getIntent('stable')?.state).toBe('pending');
      h.repo.setFaultInjector();
      const result = await h.repo.promote(h.ledger, { ...request, candidateTreeOid: candidate, resultTreeOid: candidate });
      expect(h.ledger.getIntent('stable')).toMatchObject({ state: 'committed', candidateTree: candidate, resultTree: candidate });
      expect(result.receipt.opId).toBe('stable');
    } finally { h.ledger.close(); }
  });

  it('retries a WIP revision change from the prepublication guard without promoting it', async () => {
    const h = await stack('wip-revision');
    try {
      const pool = new WorktreePool({ gitDir: await h.repo.getGitDir(), stateDir: h.state, runId: 'state-run' });
      const queue = new MergeQueue({ gitRepo: h.repo, ledger: h.ledger, worktreePool: pool });
      let guards = 0;
      const result = await queue.submitUnitBranch({
        opId: 'wip-publication', generation: 0, planHash: 'plan', unitId: 'u',
        baseCommit: h.init.commitOid, authoredTreeOid: h.init.treeOid, ownedUnitPaths: ['u'], pinnedDependencyVersions: {},
        initialGateResults: [okGate(h.init.treeOid)],
        getCurrentUpstreamTips: async () => ({}),
        validateBeforePublication: async () => ++guards === 1 ? { ok: false, retryable: true, reason: 'WIP revision changed' } : { ok: true },
      });
      expect(result.status).toBe('merged');
      expect(guards).toBe(2);
      expect(h.ledger.getCommittedReceipts().filter((entry) => entry.receipt.opId === 'wip-publication')).toHaveLength(1);
      guards = 0;
      const thrown = await queue.submitUnitBranch({
        opId: 'wip-thrown', generation: 0, planHash: 'plan', unitId: 'v',
        baseCommit: await h.repo.getTipCommit(), authoredTreeOid: h.init.treeOid, ownedUnitPaths: ['v'], pinnedDependencyVersions: {},
        initialGateResults: [okGate(h.init.treeOid)],
        getCurrentUpstreamTips: async () => ({}),
        validateBeforePublication: async () => {
          if (++guards === 1) throw Object.assign(new Error('revision changed'), { name: 'WipDependentsChangedError' });
        },
      });
      expect(thrown.status).toBe('merged');
      expect(guards).toBe(2);
    } finally { h.ledger.close(); }
  });

  it.each([false, true])('commits authored trees, obligation effects and the same cut certificate (crash after CAS: %s)', async crash => {
    const h = await stack(`parity-${crash}`);
    try {
      h.ledger.upsertTask(0, { taskId: 't', unitId: 'u', ownedPaths: ['u'], dependsOn: [], status: 'pending' });
      h.ledger.upsertObligation(0, { id: 'audit-debt:u:task:t:f', kind: 'audit-debt', subject: 'deferred', unitId: 'u', status: 'open' });
      h.ledger.upsertObligation(0, { id: 'audit-debt:u:task:t:g', kind: 'audit-debt', subject: 'unrelated', unitId: 'u', status: 'open' });
      if (crash) h.repo.setFaultInjector({ afterGitCas: () => { throw new Error('crash'); } });
      const candidateDir = join(h.root, 'candidate');
      await mkdir(candidateDir);
      await writeFile(join(candidateDir, 'file'), 'candidate');
      const candidate = await h.repo.writeTreeFromDir(candidateDir);
      h.ledger.reservePromotionCut(0, 'unit-publish', 'cut-1', []);
      const promotion = h.repo.promote(h.ledger, { opId: 'unit-publish', generation: 0, planHash: 'plan', kind: 'unit-publish', unitId: 'u',
        expectedParentCommit: h.init.commitOid, candidateTreeOid: candidate, resultTreeOid: h.init.treeOid,
        unitMeta: { status: 'certified', unitVersion: 1, dependencyVersions: {}, evidenceClass: 'unit-tests-only',
          certificatePlanHash: 'frozen-executable-plan', prerequisiteContracts: {},
          obligationEffects: [{ kind: 'audit-debt', id: 'audit-debt:u:task:t:f' }] },
      });
      if (crash) {
        await expect(promotion).rejects.toThrow('crash');
        expect(h.ledger.getTask('t')?.status).toBe('pending');
        expect(h.ledger.getObligation('audit-debt:u:task:t:f')?.status).toBe('open');
        h.repo.setFaultInjector();
        await h.repo.reconcile(h.ledger);
      } else {
        const published = await promotion;
        await h.repo.recordSafePoint(h.ledger, {
          generation: 0, name: 'cut-1', kind: 'cut', commitOid: published.commitOid, treeOid: published.treeOid,
          unitCerts: h.ledger.listUnits().flatMap(unit => unit.cert ? [unit.cert] : []),
        });
      }
      const tip = await h.repo.getTipCommit();
      expect(h.ledger.getTask('t')).toMatchObject({ authoredTree: candidate, integratedCommit: tip, status: 'integrated' });
      const certificate = h.ledger.getUnit('u')?.cert;
      expect(certificate).toMatchObject({
        commitOid: tip, treeOid: h.init.treeOid, status: 'certified', planHash: 'frozen-executable-plan',
      });
      expect(h.ledger.getSafePoint('cut-1')?.unitCerts).toEqual([certificate]);
      expect(h.ledger.getObligation('audit-debt:u:task:t:f')).toMatchObject({
        status: 'discharged', witness: { kind: 'unit-certificate', certCommitOid: tip },
      });
      expect(h.ledger.getObligation('audit-debt:u:task:t:g')?.status).toBe('open');
    } finally { h.ledger.close(); }
  });
});
