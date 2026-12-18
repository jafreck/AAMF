/**
 * Contract conformance suite proving behavioral parity between:
 *   1. Real `GitWorkspaceRepo` + real Cadre `WorktreePool` (`checkoutStrategy: 'auto'`), and
 *   2. In-memory `FakeGitWorkspaceRepo` + `FakeWorktreePool`.
 *
 * Any pipeline orchestration test that injects `createKeyedFakeWorkspace()` relies
 * on this suite to guarantee the fake never drifts from real Git semantics.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { UnitCertificate, UnitWipState } from '../../src/spec/contracts.js';
import {
  CasConflictError,
  GitWorkspaceRepo,
  LedgerDivergenceError,
  ReceiptValidationError,
  RunLedger,
  WorktreePool,
  type WorkspaceCacheSeedSpec,
  type WorkspaceGitRepo,
  type WorkspaceWorktreePool,
} from '../../src/workspace/index.js';
import { FakeGitStore, FakeGitWorkspaceRepo, FakeWorktreePool } from '../helpers/fake-git-workspace.js';

const execFileAsync = promisify(execFile);
const diskLstat = lstat;
const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'workspace', 'conformance');
const createdDirs: string[] = [];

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
    readonly repo: WorkspaceGitRepo;
    readonly pool: WorkspaceWorktreePool;
    readonly workspaceRoot: string;
    readonly forceRogueIntegrationCommit: () => Promise<string>;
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
        async forceRogueIntegrationCommit() {
          const empty = await repo.getEmptyTreeOid();
          const { stdout } = await execFileAsync(
            'git',
            [`--git-dir=${gitDir}`, 'commit-tree', empty, '-m', 'rogue'],
            {
              env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'Rogue',
                GIT_AUTHOR_EMAIL: 'rogue@invalid',
                GIT_COMMITTER_NAME: 'Rogue',
                GIT_COMMITTER_EMAIL: 'rogue@invalid',
              },
              encoding: 'utf-8',
            },
          );
          const rogue = stdout.trim();
          await execFileAsync('git', [`--git-dir=${gitDir}`, 'update-ref', repo.integrationRef, rogue]);
          return rogue;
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
        async forceRogueIntegrationCommit() {
          const empty = await repo.getEmptyTreeOid();
          const rogue = repo.putRawCommit({ treeOid: empty, parents: [], message: 'rogue\n' });
          repo.forceSetRef(repo.integrationRef, rogue);
          return rogue;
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
      const base = await repo.initIntegration({ planHash: 'patch-fixture', initialTreeOid: await repo.writeTreeFromDir(content) });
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

    it('enforces 4-step promote CAS, crash reconcile, WIP/attempt refs, unit certs, and rewindToSafePoint', async () => {
      const root = await makeTempDir('protocol');
      const stateDir = join(root, 'state');
      const { repo, forceRogueIntegrationCommit } = await backend.create({
        targetRoot: join(root, 'target'),
        stateDir,
        runId: 'run-conf-proto',
      });
      const ledger = new RunLedger(join(stateDir, 'run.db'));
      try {
        const init = await repo.initIntegration({ planHash: 'plan-c' });
        expect(init.created).toBe(true);
        const initAgain = await repo.initIntegration({ planHash: 'plan-c' });
        expect(initAgain.created).toBe(false);
        expect(initAgain.commitOid).toBe(init.commitOid);

        ledger.initRun({ runId: 'run-conf-proto', planHash: 'plan-c', activeCommit: init.commitOid });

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
        expect(await repo.isAncestor(init.commitOid, p1.commitOid)).toBe(true);
        expect(await repo.readReceipt(p1.commitOid)).toEqual(p1.receipt);
        expect((await repo.listReceiptsSince(init.commitOid, p1.commitOid)).map((r) => r.commitOid)).toEqual([
          p1.commitOid,
        ]);

        // CAS conflict on stale parent
        await expect(
          repo.promote(ledger, {
            generation: 0,
            planHash: 'plan-c',
            kind: 'task',
            taskId: 'T2',
            expectedParentCommit: init.commitOid,
            resultTreeOid: t2,
          }),
        ).rejects.toThrow(CasConflictError);
        expect(ledger.getPendingIntents()).toHaveLength(0);

        // Safe point, unit cert, attempt ref, WIP ref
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
        expect(await repo.getUnitTip('U1')).toBe(p1.commitOid);
        expect(await repo.getRef(repo.unitVersionRef('U1', 1))).toBe(p1.commitOid);

        await repo.pinAttemptTree('T2', t2);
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
        const loadedWip = await repo.loadUnitWip('U2', { generation: 0, planHash: 'plan-c' }, ledger);
        expect(loadedWip?.commitOid).toBe(savedWip.commitOid);
        expect(loadedWip?.treeOid).toBe(t2);
        expect(loadedWip?.state.completedTaskIds).toEqual(['T2']);

        // Crash after Git CAS -> reconcile replays
        ledger.upsertTask(0, {
          taskId: 'T2',
          unitId: 'U2',
          ownedPaths: ['b.ts'],
          dependsOn: [],
          status: 'pending',
        });
        repo.setFaultInjector({
          afterGitCas: () => {
            throw new Error('BOOM_CAS');
          },
        });
        await expect(
          repo.promote(ledger, {
            generation: 0,
            planHash: 'plan-c',
            kind: 'task',
            taskId: 'T2',
            unitId: 'U2',
            expectedParentCommit: p1.commitOid,
            resultTreeOid: t2,
          }),
        ).rejects.toThrow('BOOM_CAS');
        repo.setFaultInjector(undefined);

        const rec = await repo.reconcile(ledger);
        expect(rec.status).toBe('replayed');
        expect(rec.replayedCommits).toHaveLength(1);
        expect(ledger.getTask('T2')?.status).toBe('integrated');

        // Rewind cleans attempt & WIP refs and restores cut-1 tree
        const rewound = await repo.rewindToSafePoint(ledger, 'cut-1');
        expect(rewound.generation).toBe(1);
        expect(rewound.treeOid).toBe(t1);
        expect(await repo.getRef(repo.attemptRef('T2'))).toBeUndefined();
        expect(await repo.loadUnitWip('U2', { generation: 0, planHash: 'plan-c' }, ledger)).toBeUndefined();

        // Rogue commit fails closed with ReceiptValidationError + LedgerDivergenceError
        const rogue = await forceRogueIntegrationCommit();
        await expect(repo.readReceipt(rogue)).rejects.toThrow(ReceiptValidationError);
        await expect(repo.reconcile(ledger)).rejects.toThrow(LedgerDivergenceError);
      } finally {
        ledger.close();
      }
    });

    it('publishes and rewinds distinct unit IDs that sanitize to the same ref', async () => {
      const root = await makeTempDir('ref-identity');
      const stateDir = join(root, 'state');
      const runId = 'path/identity';
      const { repo } = await backend.create({ targetRoot: join(root, 'target'), stateDir, runId });
      const ledger = new RunLedger(join(stateDir, 'run.db'));
      try {
        const planHash = 'ref-fixture';
        const base = await repo.initIntegration({ planHash });
        ledger.initRun({ runId, planHash, activeCommit: base.commitOid });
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
          await repo.reconcile(ledger);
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
        expect(await repo.getUnitTip('a/b')).toBe(third.commitOid);
        await repo.pinAttemptTree('a/b', first.treeOid);
        await repo.pinAttemptTree('a_b', second.treeOid);
        const firstAttempt = await repo.getRef(repo.attemptRef('a/b'));
        const secondAttempt = await repo.getRef(repo.attemptRef('a_b'));
        expect(firstAttempt).toBeDefined();
        expect(secondAttempt).toBeDefined();
        expect(firstAttempt).not.toBe(secondAttempt);
        await expect(repo.rewindToSafePoint(ledger, 'cut/encoded')).resolves.toMatchObject({
          generation: 1, treeOid: second.treeOid,
        });
        for (const [unitId, commit] of [['a/b', first.commitOid], ['a_b', second.commitOid]] as const) {
          expect(await repo.getUnitTip(unitId)).toBe(commit);
          expect(await repo.getRef(repo.unitVersionRef(unitId, 1))).toBe(commit);
          expect(ledger.getUnit(unitId)?.cert?.commitOid).toBe(commit);
          expect(await repo.getRef(repo.attemptRef(unitId))).toBeUndefined();
        }
        expect(await repo.getRef(repo.unitVersionRef('a/b', 2))).toBe(third.commitOid);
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
        const init = await repo.initIntegration({ planHash: 'plan-wt' });
        ledger.initRun({ runId: 'run-conf-wt', planHash: 'plan-wt', activeCommit: init.commitOid });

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
  const { commitOid, treeOid } = await repo.initIntegration({ planHash: 'plan-memory' });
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
