import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorkspaceRepo, MergeQueue, resolveCanonicalTargetLockPath, RunLedger, RunLockSet, UnitVersionConflictError, WorktreePool } from '../../src/workspace/index.js';
import type { GateResult, UnitCertificate } from '../../src/spec/contracts.js';
import { publish } from '../../src/workspace/publication-gateway.js';

function okGate(treeOid: string): GateResult {
  return { gateName: 'unit-build', tier: 1, passed: true, treeOid, durationMs: 1, findings: [] };
}

const dirs: string[] = [];
let sequence = 0;

async function stack(label: string) {
  const root = join(process.cwd(), '.audit-state-tests', `${label}-${process.pid}-${sequence++}`);
  dirs.push(root);
  const target = join(root, 'target');
  const state = join(root, 'state');
  await mkdir(target, { recursive: true });
  const repo = new GitWorkspaceRepo({ targetRoot: target, stateDir: state, runId: 'state-run' });
  const ledger = new RunLedger(join(state, 'run.db'));
  const init = await repo.initRun(ledger, { planHash: 'plan' });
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
      expect(h.ledger.getHead()).toBe(h.init.commitOid);
      const result = await publish(h.repo, h.ledger, { type: 'verified', request,
        verification: { ...verification, results: [gate] } });
      expect(h.ledger.getReceipt(result.commitOid)?.gateEvidence).toEqual([gate]);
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

  it('keys pin refs by OID, encodes unsafe run IDs, and never rebinds an immutable unit version', async () => {
    const h = await stack('refs');
    try {
      const unsafeRun = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId: 'a/b' });
      const safeRun = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId: 'a_b' });
      expect(unsafeRun.pinNamespace).toMatch(/^refs\/aamf\/runs\/encoded-[0-9a-f]{64}\/pins$/);
      expect(safeRun.pinNamespace).toBe('refs/aamf/runs/a_b/pins');
      expect(h.repo.pinNamespace).toBe('refs/aamf/runs/state-run/pins');
      expect(await h.repo.getRef(`${h.repo.pinNamespace}/${h.init.commitOid}`)).toBe(h.init.commitOid);

      // Unit IDs are ledger keys, so IDs that are invalid or colliding as ref names stay distinct.
      const ids = ['a/b', 'a_b', 'a', 'id-thing', 'bad name', 'a.lock', 'a..b', '@'];
      const first = await h.repo.promote(h.ledger, { generation: 0, planHash: 'plan', kind: 'stage',
        expectedParentCommit: h.init.commitOid, resultTreeOid: h.init.treeOid,
        unitVersionRefs: ids.map(unitId => ({ unitId, version: 1, commitOid: h.init.commitOid })) });
      expect(h.ledger.listUnitVersions()).toHaveLength(ids.length);
      for (const id of ids) expect(h.ledger.getUnitVersion(id, 1)).toBe(h.init.commitOid);

      await expect(h.repo.promote(h.ledger, { generation: 0, planHash: 'plan', kind: 'stage',
        expectedParentCommit: first.commitOid, resultTreeOid: h.init.treeOid,
        unitVersionRefs: [{ unitId: 'a/b', version: 1 }] })).rejects.toBeInstanceOf(UnitVersionConflictError);
      expect(h.ledger.getHead()).toBe(first.commitOid);
      expect(h.ledger.getUnitVersion('a/b', 1)).toBe(h.init.commitOid);
      const second = await h.repo.promote(h.ledger, { generation: 0, planHash: 'plan', kind: 'stage',
        expectedParentCommit: first.commitOid, resultTreeOid: h.init.treeOid,
        unitVersionRefs: [{ unitId: 'a/b', version: 1, commitOid: h.init.commitOid }, { unitId: 'a/b', version: 2 }] });
      expect(h.ledger.getUnitVersion('a/b', 2)).toBe(second.commitOid);
      expect(h.ledger.nextUnitVersion('a/b')).toBe(3);

      await expect(h.repo.getRef('refs/aamf/bad..ref')).rejects.toThrow();
      await rm(join(h.target, '.git'), { recursive: true });
      await expect(h.repo.getRef(`${h.repo.pinNamespace}/${h.init.commitOid}`)).rejects.toThrow();
    } finally { h.ledger.close(); }
  });

  it('finishes a rewind interrupted after intent, fencing, pinning or projection at session start', async () => {
    for (const phase of ['intent', 'fence', 'pin', 'projection'] as const) {
      const h = await stack(phase);
      try {
        await h.repo.recordSafePoint(h.ledger, { generation: 0, name: 'init', kind: 'stage', commitOid: h.init.commitOid, treeOid: h.init.treeOid, unitCerts: [] });
        const next = await h.repo.promote(h.ledger, { generation: 0, planHash: 'plan', kind: 'stage', expectedParentCommit: h.init.commitOid, resultTreeOid: h.init.treeOid });
        h.repo.setFaultInjector({
          afterRecoveryIntent: () => { if (phase === 'intent') throw new Error('crash'); },
          afterFence: () => { if (phase === 'fence') throw new Error('crash'); },
          beforeCommit: ({ kind }) => { if (phase === 'pin' && kind === 'rewind') throw new Error('crash'); },
          afterProjection: ({ kind }) => { if (phase === 'projection' && kind === 'rewind') throw new Error('crash'); },
        });

        await expect(h.repo.rewindToSafePoint(h.ledger, 'init')).rejects.toThrow('crash');
        const interrupted = h.ledger.getRecovery()!;
        expect(interrupted.state).toBe(phase === 'intent' ? 'pending' : 'fenced');
        expect(h.ledger.getIntent(interrupted.id) !== undefined).toBe(phase === 'projection');
        h.repo.setFaultInjector();
        const result = await h.repo.verifyIntegrity(h.ledger);
        expect(result.head).not.toBe(next.commitOid);
        expect(h.ledger.getRecovery()).toMatchObject({ id: interrupted.id, state: 'done', commitOid: result.head });
        expect(h.ledger.getIntent(interrupted.id)?.commitOid).toBe(result.head);
        expect(await h.repo.getCommitTree(result.head)).toBe(h.init.treeOid);
        expect((await h.repo.verifyIntegrity(h.ledger))).toEqual({ head: result.head, sweptPins: [] });
      } finally { h.ledger.close(); }
    }
  });

  it('keeps version identities across rewinds and finishes an interrupted restore of a retained cut', async () => {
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
      const nextVersion = h.ledger.nextUnitVersion(unit);
      expect(nextVersion).toBe(2);
      const second = await h.repo.promote(h.ledger, { generation: reset.generation, planHash: 'plan', kind: 'stage', expectedParentCommit: reset.commitOid, resultTreeOid: reset.treeOid });
      await h.repo.recordUnitCertificate(h.ledger, { generation: reset.generation, cert: {
        ...cert(unit, second.commitOid, second.treeOid), generation: reset.generation, unitVersion: nextVersion,
      } });
      expect(h.ledger.getSafePoint('cut-1')?.unitCerts[0]?.commitOid).toBe(first.commitOid);
      expect(h.ledger.getUnitVersion(unit, 1)).toBe(first.commitOid);
      expect(h.ledger.getUnitVersion(unit, 2)).toBe(second.commitOid);
      h.repo.setFaultInjector({ beforeCommit: ({ kind }) => { if (kind === 'rewind') throw new Error('crash'); } });
      await expect(h.repo.rewindToSafePoint(h.ledger, 'cut-1')).rejects.toThrow('crash');
      expect(h.ledger.getHead()).toBe(second.commitOid);
      h.repo.setFaultInjector();
      const { head } = await h.repo.verifyIntegrity(h.ledger);
      expect(h.ledger.getRecovery()?.state).toBe('done');
      expect(await h.repo.getCommitTree(head)).toBe(first.treeOid);
      expect(h.ledger.getUnitTip(unit)).toBe(first.commitOid);
      expect(h.ledger.getUnit(unit)?.cert?.commitOid).toBe(first.commitOid);
      expect(h.ledger.getUnitVersion(unit, 1)).toBe(first.commitOid);
      expect(h.ledger.getUnitVersion(unit, 2)).toBe(second.commitOid);
      expect(h.ledger.nextUnitVersion(unit)).toBe(3);
    } finally { h.ledger.close(); }
  });

  it('reuses an explicit rewind for the same target after fencing or pinning', async () => {
    for (const phase of ['fence', 'pin'] as const) {
      const h = await stack(`repeat-rewind-${phase}`);
      try {
        await h.repo.recordSafePoint(h.ledger, { generation: 0, name: 'init', kind: 'stage', commitOid: h.init.commitOid, treeOid: h.init.treeOid, unitCerts: [] });
        const oldTip = await h.repo.promote(h.ledger, { generation: 0, planHash: 'plan', kind: 'stage', expectedParentCommit: h.init.commitOid, resultTreeOid: h.init.treeOid });
        h.repo.setFaultInjector({
          afterFence: () => { if (phase === 'fence') throw new Error('crash'); },
          beforeCommit: ({ kind }) => { if (phase === 'pin' && kind === 'rewind') throw new Error('crash'); },
        });
        await expect(h.repo.rewindToSafePoint(h.ledger, 'init')).rejects.toThrow('crash');
        const pending = h.ledger.getRecovery()!;
        expect(pending.state).toBe('fenced');
        h.repo.setFaultInjector();
        const repeated = await h.repo.rewindToSafePoint(h.ledger, 'init');
        expect(repeated.generation).toBe(1);
        expect(repeated.commitOid).not.toBe(oldTip.commitOid);
        expect(h.ledger.getRecovery()).toMatchObject({ id: pending.id, generation: 1, state: 'done', commitOid: repeated.commitOid });
        expect(h.ledger.getHead()).toBe(repeated.commitOid);
        expect((await h.repo.verifyIntegrity(h.ledger)).head).toBe(repeated.commitOid);
      } finally { h.ledger.close(); }
    }
  });

  it('accepts the publication, unit tip, certificate and safe cut together before projection hooks run', async () => {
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
      h.repo.setFaultInjector();
      const head = h.ledger.getHead();
      expect(head).not.toBe(h.init.commitOid);
      expect(h.ledger.getSafePoint('cut-1')).toMatchObject({ kind: 'cut', commitOid: head });
      expect(h.ledger.getUnitTip('u')).toBe(head);
      expect(h.ledger.getUnit('u')?.cert?.commitOid).toBe(head);
      expect(h.ledger.getUnitVersion('u', 1)).toBe(head);
      expect(await h.repo.verifyIntegrity(h.ledger)).toEqual({ head, sweptPins: [h.init.commitOid] });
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
      h.repo.setFaultInjector({ beforeCommit: ({ kind }) => { if (kind === 'task') throw new Error('crash'); } });
      await expect(h.repo.finishRecovery(h.ledger, recovery)).rejects.toThrow('crash');
      expect(h.ledger.getRecovery()?.state).toBe('promoted');
      const op = `${recovery.id}:task:t`;
      expect(h.ledger.getIntent(op)).toBeUndefined();
      h.repo.setFaultInjector();
      await h.repo.verifyIntegrity(h.ledger);
      expect(h.ledger.getRecovery()?.state).toBe('done');
      expect(h.ledger.getIntent(op)?.candidateTree).toBe(h.init.treeOid);
      expect(h.ledger.getTask('t')).toMatchObject({ status: 'integrated', authoredTree: h.init.treeOid });
    } finally { h.ledger.close(); }
  });

  it('rejects a disappearing dependency rather than treating it as unchanged', async () => {
    const h = await stack('dependencies');
    try {
      const pool = new WorktreePool({ gitDir: await h.repo.getGitDir(), stateDir: h.state, runId: 'state-run' });
      const queue = new MergeQueue({ gitRepo: h.repo, ledger: h.ledger, worktreePool: pool });
      await expect(queue.submitUnitBranch({ generation: 0, planHash: 'plan', unitId: 'u',
        baseCommit: h.init.commitOid, authoredTreeOid: h.init.treeOid, ownedUnitPaths: ['u'],
        pinnedDependencyVersions: { dep: h.init.commitOid },
        initialGateResults: [okGate(h.init.treeOid)],
        getCurrentUpstreamTips: async () => h.ledger.getUnitTips(['dep']),
      })).rejects.toThrow(/missing \[dep\]/);
      await expect(queue.submitUnitBranch({ generation: 0, planHash: 'plan', unitId: 'u',
        baseCommit: h.init.commitOid, authoredTreeOid: h.init.treeOid, ownedUnitPaths: ['u'],
        pinnedDependencyVersions: { dep: h.init.commitOid }, getCurrentUpstreamTips: async () => ({ dep: h.init.commitOid }),
        initialGateResults: [okGate(h.init.treeOid)],
      })).rejects.toThrow(/Dependency unit tip disappeared: dep/);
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
      expect(h.ledger.getIntent('stable-publication')?.commitOid).toBe(h.ledger.getHead());
      expect(h.ledger.getSafePoint('cut-1')).toBeDefined();
      if (result.status === 'merged') expect(result.receipt.opId).toBe('stable-publication');
    } finally { h.ledger.close(); }
  });

  it('reuses a stable operation ID after a rejection or crash before the ledger commit', async () => {
    const h = await stack('before-commit');
    try {
      const candidateDir = join(h.root, 'candidate');
      await mkdir(candidateDir);
      await writeFile(join(candidateDir, 'file'), 'new WIP');
      const candidate = await h.repo.writeTreeFromDir(candidateDir);
      const request = { opId: 'stable', generation: 0, planHash: 'plan', kind: 'unit-publish' as const, unitId: 'u',
        expectedParentCommit: h.init.commitOid, candidateTreeOid: h.init.treeOid, resultTreeOid: h.init.treeOid };
      h.repo.setFaultInjector({ beforeCommit: () => { throw new Error('wip-dependents-changed:u'); } });
      await expect(h.repo.promote(h.ledger, request)).rejects.toThrow('wip-dependents-changed:u');
      expect(h.ledger.getIntent('stable')).toBeUndefined();
      h.repo.setFaultInjector({ beforeCommit: () => { throw new Error('crash'); } });
      await expect(h.repo.promote(h.ledger, request)).rejects.toThrow('crash');
      expect(h.ledger.getIntent('stable')).toBeUndefined();
      expect(h.ledger.getHead()).toBe(h.init.commitOid);
      h.repo.setFaultInjector();
      const result = await h.repo.promote(h.ledger, { ...request, candidateTreeOid: candidate, resultTreeOid: candidate });
      expect(h.ledger.getIntent('stable')).toMatchObject({ commitOid: result.commitOid, candidateTree: candidate, resultTree: candidate });
      expect(h.ledger.getHead()).toBe(result.commitOid);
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
        baseCommit: h.ledger.getHead(), authoredTreeOid: h.init.treeOid, ownedUnitPaths: ['v'], pinnedDependencyVersions: {},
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

  it.each([false, true])('commits authored trees, obligation effects and the same cut certificate (crash after projection: %s)', async crash => {
    const h = await stack(`parity-${crash}`);
    try {
      h.ledger.upsertTask(0, { taskId: 't', unitId: 'u', ownedPaths: ['u'], dependsOn: [], status: 'pending' });
      h.ledger.upsertObligation(0, { id: 'audit-debt:u:task:t:f', kind: 'audit-debt', subject: 'deferred', unitId: 'u', status: 'open' });
      h.ledger.upsertObligation(0, { id: 'audit-debt:u:task:t:g', kind: 'audit-debt', subject: 'unrelated', unitId: 'u', status: 'open' });
      if (crash) h.repo.setFaultInjector({ afterProjection: () => { throw new Error('crash'); } });
      const candidateDir = join(h.root, 'candidate');
      await mkdir(candidateDir);
      await writeFile(join(candidateDir, 'file'), 'candidate');
      const candidate = await h.repo.writeTreeFromDir(candidateDir);
      const promotion = h.repo.promote(h.ledger, { opId: 'unit-publish', generation: 0, planHash: 'plan', kind: 'unit-publish', unitId: 'u',
        expectedParentCommit: h.init.commitOid, candidateTreeOid: candidate, resultTreeOid: h.init.treeOid,
        unitMeta: { status: 'certified', unitVersion: 1, dependencyVersions: {}, evidenceClass: 'unit-tests-only',
          certificatePlanHash: 'frozen-executable-plan', prerequisiteContracts: {},
          obligationEffects: [{ kind: 'audit-debt', id: 'audit-debt:u:task:t:f' }] },
        safePoint: { name: 'cut-1', kind: 'cut' },
      });
      if (crash) {
        await expect(promotion).rejects.toThrow('crash');
        h.repo.setFaultInjector();
        await h.repo.verifyIntegrity(h.ledger);
      } else {
        expect((await promotion).safePoint).toEqual(h.ledger.getSafePoint('cut-1'));
      }
      const tip = h.ledger.getHead();
      expect(h.ledger.getIntent('unit-publish')?.commitOid).toBe(tip);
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
