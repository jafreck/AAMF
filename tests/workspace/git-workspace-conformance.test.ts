/**
 * Contract conformance suite proving behavioral parity between:
 *   1. Real `GitWorkspaceRepo` + real Cadre `WorktreePool` (`checkoutStrategy: 'auto'`), and
 *   2. In-memory `FakeGitWorkspaceRepo` + `FakeWorktreePool`.
 *
 * Any pipeline orchestration test that injects `createKeyedFakeWorkspace()` relies
 * on this suite to guarantee the fake never drifts from real Git semantics.
 */

import { randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { UnitCertificate, UnitWipState } from '../../src/spec/contracts.js';
import {
  CasConflictError,
  ExportConflictError,
  GitWorkspaceRepo,
  ObjectIntegrityError,
  RunLedger,
  WorktreePool,
  type WorkspaceCacheSeedSpec,
  type WorkspaceGitRepo,
  type WorkspaceWorktreePool,
} from '../../src/workspace/index.js';
import { FakeGitStore, FakeGitWorkspaceRepo, FakeWorktreePool } from '../helpers/fake-git-workspace.js';

const diskLstat = lstat;
const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'workspace', 'conformance');
const createdDirs: string[] = [];

function pinRow(ledger: RunLedger, holder: string) {
  return ledger.listObjectPins().filter((pin) => pin.holder === holder);
}

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    await rm(createdDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface ConformanceBackend {
  readonly name: string;
  create(input: {
    readonly targetRoot: string;
    readonly stateDir: string;
    readonly runId: string;
    readonly autoInit?: boolean;
  }): Promise<{
    readonly repo: WorkspaceGitRepo & Pick<GitWorkspaceRepo, 'listPinRefs'>;
    readonly pool: WorkspaceWorktreePool;
    readonly workspaceRoot: string;
    /** Simulate repository corruption by dropping one object. */
    readonly deleteObject: (oid: string) => Promise<void>;
  }>;
}

const BACKENDS: readonly ConformanceBackend[] = [
  {
    name: 'Real GitWorkspaceRepo + WorktreePool (auto)',
    async create({ targetRoot, stateDir, runId, autoInit }) {
      const repo = new GitWorkspaceRepo({ targetRoot, stateDir, runId, autoInit });
      const gitDir = await repo.ensureRepository();
      const pool = new WorktreePool({ gitDir, stateDir, runId });
      return {
        repo,
        pool,
        workspaceRoot: dirname(targetRoot),
        async deleteObject(oid) {
          await rm(join(gitDir, 'objects', oid.slice(0, 2), oid.slice(2)));
        },
      };
    },
  },
  {
    name: 'FakeGitWorkspaceRepo + FakeWorktreePool',
    async create({ targetRoot, stateDir, runId, autoInit }) {
      const store = new FakeGitStore();
      const repo = new FakeGitWorkspaceRepo({ targetRoot, stateDir, runId, autoInit }, store);
      const gitDir = await repo.ensureRepository();
      const pool = new FakeWorktreePool({ gitDir, stateDir, runId }, store);
      return {
        repo,
        pool,
        workspaceRoot: store.workspaceRoot,
        async deleteObject(oid) {
          repo.deleteObject(oid);
        },
      };
    },
  },
];

for (const backend of BACKENDS) {
  describe(`Git/Worktree contract conformance: ${backend.name}`, () => {
    it('supports tree write/read/materialize/diff/patch with exclusions, executables, and symlinks', async () => {
      const root = await makeTempDir('tree-ops');
      const { repo, workspaceRoot } = await backend.create({
        targetRoot: join(root, 'target'),
        stateDir: join(root, 'state'),
        runId: 'run-conf-tree',
      });

      const workDir = join(root, 'work');
      const matDir = join(workspaceRoot, 'mat');
      await mkdir(join(workDir, 'src', 'sub'), { recursive: true });
      await mkdir(join(workDir, 'ignored_dir'), { recursive: true });
      await writeFile(join(workDir, 'src', 'a.ts'), 'export const a = 1;\n');
      await writeFile(join(workDir, 'src', 'run.sh'), '#!/bin/sh\necho hi\n');
      await chmod(join(workDir, 'src', 'run.sh'), 0o755);
      await symlink('a.ts', join(workDir, 'src', 'link.ts'));
      await writeFile(join(workDir, 'ignored_dir', 'skip.txt'), 'skip\n');

      const t1 = await repo.writeTreeFromDir(workDir, (rel) => rel === 'ignored_dir');
      const entries1 = await repo.readTreeEntries(t1);
      expect([...entries1.keys()].sort()).toEqual(['src/a.ts', 'src/link.ts', 'src/run.sh']);
      expect(entries1.get('src/a.ts')?.mode).toBe('100644');
      expect(entries1.get('src/run.sh')?.mode).toBe('100755');
      expect(entries1.get('src/link.ts')?.mode).toBe('120000');
      expect(await repo.readBlob(entries1.get('src/a.ts')!.oid)).toBe('export const a = 1;\n');
      expect(await repo.readBlob(entries1.get('src/link.ts')!.oid)).toBe('a.ts');

      // Materialize preserves `.git` marker while refreshing files/modes/symlinks
      await mkdir(matDir, { recursive: true });
      await writeFile(join(matDir, '.git'), 'gitdir: /keep\n');
      await writeFile(join(matDir, 'stale.txt'), 'remove-me\n');
      await repo.materializeTreeToDir(t1, matDir);

      expect(await readFile(join(matDir, '.git'), 'utf-8')).toBe('gitdir: /keep\n');
      expect(await stat(join(matDir, 'stale.txt')).then(() => true, () => false)).toBe(false);
      expect(await readFile(join(matDir, 'src', 'a.ts'), 'utf-8')).toBe('export const a = 1;\n');
      expect((await stat(join(matDir, 'src', 'run.sh'))).mode & 0o111).not.toBe(0);
      expect((await lstat(join(matDir, 'src', 'link.ts'))).isSymbolicLink()).toBe(true);
      expect(await readlink(join(matDir, 'src', 'link.ts'))).toBe('a.ts');

      // Modify, add, delete, and type-change (symlink -> regular file)
      await writeFile(join(workDir, 'src', 'a.ts'), 'export const a = 2;\n');
      await writeFile(join(workDir, 'src', 'sub', 'b.ts'), 'export const b = 3;\n');
      await rm(join(workDir, 'src', 'run.sh'));
      await rm(join(workDir, 'src', 'link.ts'));
      await writeFile(join(workDir, 'src', 'link.ts'), 'regular now\n');

      const t2 = await repo.writeTreeFromDir(workDir, (rel) => rel === 'ignored_dir');
      const diffs = await repo.diffTrees(t1, t2);
      expect(diffs.map((d) => `${d.status}:${d.path}`)).toEqual([
        'M:src/a.ts',
        'T:src/link.ts',
        'D:src/run.sh',
        'A:src/sub/b.ts',
      ]);

      const patch = await repo.diffTreesPatch(t1, t2, ['src/a.ts']);
      expect(patch).toContain('src/a.ts');
      expect(patch).not.toContain('src/sub/b.ts');
    });

    it('applies a commit patch atomically to the matching worktree preimage', async () => {
      const root = await makeTempDir('operator-patch');
      const { repo, workspaceRoot, pool } = await backend.create({
        targetRoot: join(root, 'target'), stateDir: join(root, 'state'), runId: 'run-conf-adopt',
      });
      const content = join(workspaceRoot, 'operator-content');
      await mkdir(content, { recursive: true });
      await writeFile(join(content, 'change.txt'), 'previous\n');
      await writeFile(join(content, 'remove.txt'), 'delete this\n');
      const ledger = new RunLedger(join(root, 'run.db'));
      const base = await repo.initRun(ledger, { planHash: 'patch-fixture', initialTreeOid: await repo.writeTreeFromDir(content) });
      ledger.close();
      await writeFile(join(content, 'change.txt'), 'next');
      await writeFile(join(content, 'add.txt'), 'add this\n');
      await rm(join(content, 'remove.txt'));
      const expectedTree = await repo.writeTreeFromDir(content);
      const commit = await repo.createLocalCheckpointCommit(base.commitOid, expectedTree, 'operator patch');
      const patch = await repo.readCommitPatch(commit);
      expect(await repo.readCommitPatch('definitely-not-a-ref')).toBeUndefined();
      if (!patch) throw new Error('Missing patch for fixture commit');
      const lease = await pool.acquire(base.commitOid);
      try {
        await writeFile(join(lease.path, 'change.txt'), 'conflicting\n');
        const conflicting = await repo.writeTreeFromDir(lease.path);
        await expect(repo.applyPatch(lease.path, patch)).rejects.toThrow();
        expect(await repo.writeTreeFromDir(lease.path)).toBe(conflicting);
        await writeFile(join(lease.path, 'change.txt'), 'previous\n');
        await repo.applyPatch(lease.path, patch);
        expect(await repo.writeTreeFromDir(lease.path)).toBe(expectedTree);
      } finally {
        await lease.release();
      }
    });

    it('merges disjoint, non-overlapping same-file, and conflicting 3-way trees identically', async () => {
      const root = await makeTempDir('merge-trees');
      const { repo } = await backend.create({
        targetRoot: join(root, 'target'),
        stateDir: join(root, 'state'),
        runId: 'run-conf-merge',
      });

      const dBase = join(root, 'base');
      const dOurs = join(root, 'ours');
      const dTheirs = join(root, 'theirs');
      const dConflict = join(root, 'conflict');
      for (const d of [dBase, dOurs, dTheirs, dConflict]) await mkdir(d, { recursive: true });

      const baseLines = 'line1\nline2\nline3\nline4\nline5\n';
      await writeFile(join(dBase, 'shared.txt'), baseLines);
      await writeFile(join(dBase, 'keep.txt'), 'keep\n');

      await writeFile(join(dOurs, 'shared.txt'), 'LINE1_OURS\nline2\nline3\nline4\nline5\n');
      await writeFile(join(dOurs, 'keep.txt'), 'keep\n');
      await writeFile(join(dOurs, 'only-ours.txt'), 'ours\n');

      await writeFile(join(dTheirs, 'shared.txt'), 'line1\nline2\nline3\nline4\nLINE5_THEIRS\n');
      await writeFile(join(dTheirs, 'keep.txt'), 'keep\n');
      await writeFile(join(dTheirs, 'only-theirs.txt'), 'theirs\n');

      await writeFile(join(dConflict, 'shared.txt'), 'LINE1_THEIRS_CONFLICT\nline2\nline3\nline4\nline5\n');
      await writeFile(join(dConflict, 'keep.txt'), 'keep\n');

      const tBase = await repo.writeTreeFromDir(dBase);
      const tOurs = await repo.writeTreeFromDir(dOurs);
      const tTheirs = await repo.writeTreeFromDir(dTheirs);
      const tConflict = await repo.writeTreeFromDir(dConflict);

      const cleanMerge = await repo.mergeTrees(tBase, tOurs, tTheirs);
      expect(cleanMerge.clean).toBe(true);
      expect(cleanMerge.conflictedPaths).toEqual([]);
      const mergedEntries = await repo.readTreeEntries(cleanMerge.treeOid!);
      expect([...mergedEntries.keys()].sort()).toEqual([
        'keep.txt',
        'only-ours.txt',
        'only-theirs.txt',
        'shared.txt',
      ]);
      expect(await repo.readBlob(mergedEntries.get('shared.txt')!.oid)).toBe(
        'LINE1_OURS\nline2\nline3\nline4\nLINE5_THEIRS\n',
      );

      const badMerge = await repo.mergeTrees(tBase, tOurs, tConflict);
      expect(badMerge.clean).toBe(false);
      expect(badMerge.conflictedPaths).toContain('shared.txt');
    });

    it('accepts publications through run.db with head CAS, object pins, WIP, export, orphan sweep, and rewind', async () => {
      const root = await makeTempDir('protocol');
      const stateDir = join(root, 'state');
      const { repo, deleteObject } = await backend.create({
        targetRoot: join(root, 'target'),
        stateDir,
        runId: 'run-conf-proto',
      });
      const ledger = new RunLedger(join(stateDir, 'run.db'));
      const heldOids = () => new Set(ledger.listObjectPins().map((pin) => pin.oid));
      try {
        const init = await repo.initRun(ledger, { planHash: 'plan-c' });
        expect(init.created).toBe(true);
        expect(await repo.initRun(ledger, { planHash: 'plan-c' })).toEqual({ ...init, created: false });
        expect(ledger.getHead()).toBe(init.commitOid);
        expect(ledger.listObjectPins()).toEqual([{ holder: 'head', oid: init.commitOid }]);
        expect(await repo.listPinRefs()).toEqual(new Set([init.commitOid]));

        const w1 = join(root, 'w1');
        const w2 = join(root, 'w2');
        await mkdir(w1, { recursive: true });
        await mkdir(w2, { recursive: true });
        await writeFile(join(w1, 'a.ts'), 'export const a = 1;\n');
        await writeFile(join(w2, 'b.ts'), 'export const b = 2;\n');
        const t1 = await repo.writeTreeFromDir(w1);
        const t2 = await repo.writeTreeFromDir(w2);

        const p1 = await repo.promote(ledger, {
          generation: 0,
          planHash: 'plan-c',
          kind: 'task',
          taskId: 'T1',
          unitId: 'U1',
          expectedParentCommit: init.commitOid,
          resultTreeOid: t1,
          authoredDelta: { added: ['a.ts'], modified: [], deleted: [] },
        });
        expect(await repo.getCommitParents(p1.commitOid)).toEqual([init.commitOid]);
        expect(ledger.getHead()).toBe(p1.commitOid);
        expect(ledger.getReceipt(p1.commitOid)).toEqual(p1.receipt);
        expect(ledger.getIntent(p1.receipt.opId)?.commitOid).toBe(p1.commitOid);
        expect(ledger.listReceiptsSince(init.commitOid, p1.commitOid).map((r) => r.commitOid)).toEqual([p1.commitOid]);
        expect(pinRow(ledger, 'head')).toEqual([{ holder: 'head', oid: p1.commitOid }]);
        expect((await repo.listPinRefs()).has(p1.commitOid)).toBe(true);

        // Stale head is rejected before any commit is built or accepted.
        const staleRequest = {
          generation: 0,
          planHash: 'plan-c',
          kind: 'task' as const,
          taskId: 'T2',
          expectedParentCommit: init.commitOid,
          resultTreeOid: t2,
        };
        await expect(repo.promote(ledger, staleRequest)).rejects.toThrow(CasConflictError);
        await expect(repo.promote(ledger, staleRequest)).rejects.toMatchObject({
          subject: 'run head', expected: init.commitOid, actual: p1.commitOid,
        });
        expect(ledger.getHead()).toBe(p1.commitOid);

        const cert: UnitCertificate = {
          unitId: 'U1',
          generation: 0,
          planHash: 'plan-c',
          treeOid: t1,
          commitOid: p1.commitOid,
          status: 'certified',
          unitVersion: 1,
          dependencyVersions: {},
          evidenceClass: 'unit-tests-only',
          prerequisiteContracts: {},
          checks: [],
          certifiedAt: new Date().toISOString(),
        };
        await repo.recordUnitCertificate(ledger, { generation: 0, cert });
        await repo.recordSafePoint(ledger, {
          generation: 0,
          name: 'cut-1',
          kind: 'cut',
          commitOid: p1.commitOid,
          treeOid: t1,
          unitCerts: [cert],
        });
        expect(ledger.getUnit('U1')?.cert?.commitOid).toBe(p1.commitOid);

        // Baseline and attempt objects are held by run.db rows and pinned in Git.
        const baseline = await repo.storeBaseline(ledger, 'source', t2);
        expect(await repo.getCommitTree(baseline)).toBe(t2);
        expect(await repo.storeBaseline(ledger, 'source', t2)).toBe(baseline);
        expect(pinRow(ledger, 'baseline:source')).toEqual([{ holder: 'baseline:source', oid: baseline }]);
        const attempt = await repo.pinAttemptTree(ledger, 'T2', t2);
        expect(await repo.getCommitTree(attempt)).toBe(t2);
        expect(pinRow(ledger, 'attempt:T2')).toEqual([{ holder: 'attempt:T2', oid: attempt, generation: 0 }]);
        const pinsAfterAttempt = await repo.listPinRefs();
        expect(pinsAfterAttempt.has(baseline) && pinsAfterAttempt.has(attempt)).toBe(true);
        await repo.clearAttemptRef(ledger, 'T2');
        expect(pinRow(ledger, 'attempt:T2')).toEqual([]);
        expect(await repo.pinAttemptTree(ledger, 'T2', t2)).toBe(attempt);

        // WIP checkpoints: save, chain, load, clear.
        const wipState: UnitWipState = {
          version: 1,
          runId: 'run-conf-proto',
          generation: 0,
          planHash: 'plan-c',
          unitId: 'U2',
          mode: 'stateful-unit-branch',
          forkCommit: p1.commitOid,
          forkTreeOid: t1,
          completedTaskIds: ['T2'],
          spineDone: false,
          integrateDone: false,
          wiringDeltas: [],
          dischargedObligationIds: [],
          updatedAt: new Date().toISOString(),
        };
        const savedWip = await repo.saveUnitWip({ ledger, state: wipState, treeOid: t2, expectedOldCommit: '' });
        expect(ledger.getUnitWip('U2', 0)?.commitOid).toBe(savedWip.commitOid);
        expect(pinRow(ledger, 'wip:U2')).toEqual([{ holder: 'wip:U2', oid: savedWip.commitOid, generation: 0 }]);
        const loadedWip = await repo.loadUnitWip('U2', { generation: 0, planHash: 'plan-c' }, ledger);
        expect(loadedWip?.commitOid).toBe(savedWip.commitOid);
        expect(loadedWip?.treeOid).toBe(t2);
        expect(loadedWip?.state.completedTaskIds).toEqual(['T2']);
        await expect(
          repo.saveUnitWip({ ledger, state: wipState, treeOid: t1, expectedOldCommit: '' }),
        ).rejects.toThrow(/Stale unit WIP writer/);
        const chainedWip = await repo.saveUnitWip({ ledger, state: wipState, treeOid: t1, expectedOldCommit: savedWip.commitOid });
        expect(await repo.getCommitParents(chainedWip.commitOid)).toContain(savedWip.commitOid);
        expect(pinRow(ledger, 'wip:U2')).toEqual([{ holder: 'wip:U2', oid: chainedWip.commitOid, generation: 0 }]);
        await repo.clearUnitWip('U2', 0, ledger, chainedWip.commitOid);
        expect(await repo.loadUnitWip('U2', { generation: 0, planHash: 'plan-c' }, ledger)).toBeUndefined();
        expect(pinRow(ledger, 'wip:U2')).toEqual([]);
        const liveWip = await repo.saveUnitWip({
          ledger,
          state: { ...wipState, updatedAt: new Date(Date.parse(wipState.updatedAt) + 1000).toISOString() },
          treeOid: t2,
          expectedOldCommit: '',
        });

        // A crash after pinning but before the ledger commit leaves only an orphan pin.
        let orphan: string | undefined;
        repo.setFaultInjector({
          beforeCommit: ({ commitOid }) => {
            orphan = commitOid;
            throw new Error('BOOM_BEFORE_COMMIT');
          },
        });
        await expect(repo.promote(ledger, { ...staleRequest, unitId: 'U2', expectedParentCommit: p1.commitOid }))
          .rejects.toThrow('BOOM_BEFORE_COMMIT');
        repo.setFaultInjector(undefined);
        expect(orphan).toBeDefined();
        expect(ledger.getHead()).toBe(p1.commitOid);
        expect(ledger.getReceipt(orphan!)).toBeUndefined();
        expect((await repo.listPinRefs()).has(orphan!)).toBe(true);

        const integrity = await repo.verifyIntegrity(ledger);
        expect(integrity.head).toBe(p1.commitOid);
        expect(integrity.sweptPins).toEqual(expect.arrayContaining([
          init.commitOid, orphan!, savedWip.commitOid, chainedWip.commitOid,
        ]));
        expect(integrity.sweptPins).not.toContain(liveWip.commitOid);
        expect(await repo.listPinRefs()).toEqual(heldOids());
        expect((await repo.verifyIntegrity(ledger)).sweptPins).toEqual([]);

        const p2 = await repo.promote(ledger, { ...staleRequest, unitId: 'U2', expectedParentCommit: p1.commitOid });
        expect(ledger.getHead()).toBe(p2.commitOid);
        expect(await repo.getCommitParents(p2.commitOid)).toEqual([p1.commitOid]);

        // Export is the only writer of operator refs and never moves run state.
        await expect(repo.exportRef({ ref: 'refs/heads/port', commitOid: p1.commitOid }))
          .resolves.toEqual({ ref: 'refs/heads/port', commitOid: p1.commitOid, changed: true });
        expect(await repo.getRef('refs/heads/port')).toBe(p1.commitOid);
        await expect(repo.exportRef({ ref: 'refs/heads/port', commitOid: p1.commitOid }))
          .resolves.toMatchObject({ changed: false });
        await expect(repo.exportRef({ ref: 'refs/heads/port', commitOid: p2.commitOid }))
          .rejects.toThrow(ExportConflictError);
        await expect(repo.exportRef({ ref: 'refs/heads/port', commitOid: p2.commitOid, expectedOld: p1.commitOid }))
          .resolves.toEqual({ ref: 'refs/heads/port', commitOid: p2.commitOid, previous: p1.commitOid, changed: true });
        await expect(repo.exportRef({ ref: `${repo.pinNamespace}/${p2.commitOid}`, commitOid: p2.commitOid }))
          .rejects.toThrow(/AAMF namespace/);
        await expect(repo.exportRef({ ref: 'refs/heads/main', commitOid: p2.commitOid }))
          .rejects.toThrow(/checked out/);
        expect(await repo.getRef('refs/heads/main')).toBeUndefined();
        expect(ledger.getHead()).toBe(p2.commitOid);

        // Rewind publishes on top of the head and releases generation-scoped pins.
        const rewound = await repo.rewindToSafePoint(ledger, 'cut-1');
        expect(rewound.generation).toBe(1);
        expect(rewound.treeOid).toBe(t1);
        expect(ledger.getHead()).toBe(rewound.commitOid);
        expect(await repo.getCommitParents(rewound.commitOid)).toEqual([p2.commitOid]);
        expect(ledger.listObjectPins().filter((pin) => pin.generation !== undefined)).toEqual([]);
        expect(pinRow(ledger, 'baseline:source')).toEqual([{ holder: 'baseline:source', oid: baseline }]);
        expect(await repo.loadUnitWip('U2', { generation: 0, planHash: 'plan-c' }, ledger)).toBeUndefined();
        expect((await repo.verifyIntegrity(ledger)).sweptPins).toEqual(expect.arrayContaining([attempt, liveWip.commitOid]));
        expect(await repo.listPinRefs()).toEqual(heldOids());

        // A ledger-referenced object that disappears from Git fails closed.
        await deleteObject(p1.commitOid);
        const missing = await repo.verifyIntegrity(ledger).catch((error: unknown) => error);
        expect(missing).toBeInstanceOf(ObjectIntegrityError);
        expect((missing as ObjectIntegrityError).oids).toEqual([p1.commitOid]);
      } finally {
        ledger.close();
      }
    });

    it('publishes and rewinds distinct unit IDs that would sanitize to the same name', async () => {
      const root = await makeTempDir('ref-identity');
      const stateDir = join(root, 'state');
      const runId = 'path/identity';
      const { repo } = await backend.create({ targetRoot: join(root, 'target'), stateDir, runId });
      const ledger = new RunLedger(join(stateDir, 'run.db'));
      try {
        const planHash = 'ref-fixture';
        const base = await repo.initRun(ledger, { planHash });
        expect(repo.pinNamespace).toMatch(/^refs\/aamf\/runs\/encoded-[0-9a-f]{64}\/pins$/);
        const files = join(root, 'source');
        await mkdir(files);
        const publish = async (unitId: string, version: number, previous: string, file: string) => {
          await writeFile(join(files, file), `${unitId}@${version}\n`);
          const resultTreeOid = await repo.writeTreeFromDir(files);
          const targetPath = file.split('.')[0]!;
          const result = await repo.promote(ledger, {
            kind: 'unit-publish',
            generation: 0,
            planHash,
            expectedParentCommit: previous,
            resultTreeOid,
            unitId,
            unitVersionRefs: [{ unitId, version }],
            unitMeta: {
              status: 'certified', unitVersion: version, dependencyVersions: {},
              prerequisiteContracts: {}, evidenceClass: 'unit-tests-only', targetPath,
            },
            authoredDelta: { added: version === 1 ? [file] : [], modified: version > 1 ? [file] : [], deleted: [] },
          });
          await repo.verifyIntegrity(ledger);
          return result;
        };
        const first = await publish('a/b', 1, base.commitOid, 'one.ts');
        const second = await publish('a_b', 1, first.commitOid, 'two.ts');
        const certs = ledger.listUnits().flatMap(unit => unit.cert ? [unit.cert] : []);
        expect(certs).toHaveLength(2);
        await repo.recordSafePoint(ledger, {
          generation: 0, name: 'cut/encoded', kind: 'cut',
          commitOid: second.commitOid, treeOid: second.treeOid, unitCerts: certs,
        });
        const third = await publish('a/b', 2, second.commitOid, 'one.ts');
        expect(ledger.getUnitTips(['a/b', 'a_b', 'missing'])).toEqual({ 'a/b': third.commitOid, a_b: second.commitOid });
        const firstAttempt = await repo.pinAttemptTree(ledger, 'a/b', first.treeOid);
        const secondAttempt = await repo.pinAttemptTree(ledger, 'a_b', second.treeOid);
        expect(firstAttempt).not.toBe(secondAttempt);
        expect(pinRow(ledger, 'attempt:a/b')).toEqual([{ holder: 'attempt:a/b', oid: firstAttempt, generation: 0 }]);
        expect(pinRow(ledger, 'attempt:a_b')).toEqual([{ holder: 'attempt:a_b', oid: secondAttempt, generation: 0 }]);
        const pins = await repo.listPinRefs();
        expect(pins.has(firstAttempt) && pins.has(secondAttempt)).toBe(true);
        await expect(repo.rewindToSafePoint(ledger, 'cut/encoded')).resolves.toMatchObject({
          generation: 1, treeOid: second.treeOid,
        });
        for (const [unitId, commit] of [['a/b', first.commitOid], ['a_b', second.commitOid]] as const) {
          expect(ledger.getUnitTip(unitId)).toBe(commit);
          expect(ledger.getUnitVersion(unitId, 1)).toBe(commit);
          expect(ledger.getUnit(unitId)?.cert?.commitOid).toBe(commit);
          expect(pinRow(ledger, `attempt:${unitId}`)).toEqual([]);
        }
        expect(ledger.getUnitVersion('a/b', 2)).toBe(third.commitOid);
        expect(ledger.nextUnitVersion('a/b')).toBe(3);
      } finally {
        ledger.close();
      }
    });

    it('acquires isolated worktree leases, promotes/strips cache seeds, and cleans orphans', async () => {
      const root = await makeTempDir('worktree-pool');
      const stateDir = join(root, 'state');
      const { repo, pool } = await backend.create({
        targetRoot: join(root, 'target'),
        stateDir,
        runId: 'run-conf-wt',
      });
      const ledger = new RunLedger(join(stateDir, 'run.db'));
      const cacheSeed: WorkspaceCacheSeedSpec = {
        envVar: 'TEST_CACHE_DIR',
        seedSubdir: 'cache-v1',
        lockfiles: ['package.json'],
        stripPaths: ['.cache-lock'],
      };

      try {
        const init = await repo.initRun(ledger, { planHash: 'plan-wt' });

        const seedDir = join(root, 'seed');
        await mkdir(join(seedDir, 'src'), { recursive: true });
        await writeFile(join(seedDir, 'src', 'index.ts'), 'export const v = 1;\n');
        const tree = await repo.writeTreeFromDir(seedDir);
        const promoted = await repo.promote(ledger, {
          generation: 0,
          planHash: 'plan-wt',
          kind: 'stage',
          expectedParentCommit: init.commitOid,
          resultTreeOid: tree,
        });

        const lease1 = await pool.acquire(promoted.commitOid, { cacheSeed });
        expect(await readFile(join(lease1.path, 'src', 'index.ts'), 'utf-8')).toBe('export const v = 1;\n');
        expect(lease1.env[cacheSeed.envVar]).toBe(lease1.cacheDir);
        await writeFile(join(lease1.cacheDir!, 'obj.o'), 'warm');
        await writeFile(join(lease1.cacheDir!, '.cache-lock'), 'strip-me');
        expect(await pool.promoteSeed(lease1.cacheDir!, 'key-1', cacheSeed)).toBe(true);

        // Mutating lease1 does not leak to lease2
        await writeFile(join(lease1.path, 'src', 'index.ts'), 'export const v = 99;\n');
        const lease2 = await pool.acquire(promoted.commitOid, { cacheSeed, cacheKey: 'key-1' });
        expect(await readFile(join(lease2.path, 'src', 'index.ts'), 'utf-8')).toBe('export const v = 1;\n');
        expect(await readFile(join(lease2.cacheDir!, 'obj.o'), 'utf-8')).toBe('warm');
        expect(await stat(join(lease2.cacheDir!, '.cache-lock')).then(() => true, () => false)).toBe(false);

        await lease1.release();
        await lease2.release();
        expect(await stat(lease1.leaseRoot).then(() => true, () => false)).toBe(false);

        // Orphan cleanup removes stale directories under runWorktreesDir
        const orphanDir = join(pool.runWorktreesDir, 'orphan-lease');
        await mkdir(orphanDir, { recursive: true });
        expect(await pool.cleanupOrphans()).toBeGreaterThanOrEqual(1);
        expect(await stat(orphanDir).then(() => true, () => false)).toBe(false);
      } finally {
        ledger.close();
      }
    });
  });
}

it('rejects unsupported Git patch metadata before applying any text edits in a fake worktree', async () => {
  const store = new FakeGitStore();
  const root = store.workspaceRoot;
  const worktree = join(root, 'worktree');
  const repo = new FakeGitWorkspaceRepo({ targetRoot: join(root, 'target'), stateDir: join(root, 'state'), runId: 'mixed-patch' }, store);
  try {
    await mkdir(worktree, { recursive: true });
    await writeFile(join(worktree, 'ordinary'), 'before\n');
    const mixed = [
      'diff --git a/ordinary b/ordinary', '--- a/ordinary', '+++ b/ordinary', '@@ -1 +1 @@', '-before', '+after',
      'diff --git a/executable b/executable', 'new file mode 100755', '--- /dev/null', '+++ b/executable', '@@ -0,0 +1 @@', '+not an ordinary file',
      '',
    ].join('\n');
    await expect(repo.applyPatch(worktree, mixed)).rejects.toThrow('mode patches');
    expect(await readFile(join(worktree, 'ordinary'), 'utf8')).toBe('before\n');
    await expect(lstat(join(worktree, 'executable'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps fake Git metadata, materialized trees, leases, and cache seeds off disk', async () => {
  const root = await makeTempDir('memory-only');
  const targetRoot = join(root, 'target');
  const stateDir = join(root, 'state');
  const runId = 'run-memory';
  const store = new FakeGitStore();
  const repo = new FakeGitWorkspaceRepo({ targetRoot, stateDir, runId }, store);
  const gitDir = await repo.ensureRepository();
  const pool = new FakeWorktreePool({ gitDir, stateDir, runId }, store);
  const ledger = new RunLedger(join(root, 'run.db'));
  const { commitOid, treeOid } = await repo.initRun(ledger, { planHash: 'plan-memory' });
  ledger.close();
  const cacheSeed = { envVar: 'TEST_CACHE_DIR', seedSubdir: 'seed', lockfiles: [] };
  const lease = await pool.acquire(commitOid, { cacheSeed });
  try {
    const asset = join(root, 'input.ts');
    await writeFile(asset, 'export {};\n');
    await copyFile(asset, join(lease.path, 'file.ts'));
    const scratch = join(store.workspaceRoot, 'scratch');
    await repo.materializeTreeToDir(await repo.writeTreeFromDir(lease.path), scratch);
    expect(await readFile(join(scratch, 'file.ts'), 'utf-8')).toBe('export {};\n');
    const cacheDir = lease.env[cacheSeed.envVar]!;
    await writeFile(join(cacheDir, 'cache-entry'), 'warm cache');
    await pool.promoteSeed(cacheDir, 'key', cacheSeed);

    await expect(repo.materializeTreeToDir(treeOid, targetRoot)).rejects.toThrow(/in-memory workspace/);
    for (const path of [store.workspaceRoot, targetRoot, stateDir]) {
      await expect(diskLstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  } finally {
    await lease.release();
  }
});
