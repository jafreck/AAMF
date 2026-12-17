import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseMigrationSpec, type UnitCertificate } from '../../src/spec/index.js';
import { MergeQueue, RunLedger } from '../../src/workspace/index.js';
import { resolveTargetLanguagePack } from '../../src/languages/registry.js';
import { AamfRuntime, createLanguageExcludeMatcher } from '../../src/pipeline/index.js';
import { MockAdapter, createFailCapableMockSandbox as createMockSandbox, createFakeSourceIndex, createStage3Harness, writeTargetFile } from '../helpers/stage3-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage3Harness('recovery-and-evolution-regressions');

afterAll(async () => {
  await cleanup();
});

describe.concurrent('Crash Recovery, WIP Health & API Evolution Regressions', () => {
  it('Issue 3 & 4: crash-recovery replays provisional unit-publish and api-evolution faithfully, and rewindToSafePoint resets stale unit/cert refs', async () => {
    const root = await makeTempDir('issue3-4-recovery-rewind');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-i34' });
    const init = await repo.initIntegration({ planHash: 'plan-i34' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    ledger.initRun({ runId: 'run-i34', planHash: 'plan-i34', activeCommit: init.commitOid });
    const gitDir = await repo.getGitDir();
    const pool = fakeWs.createWorktreePool({ gitDir, stateDir, runId: 'run-i34' });
    const queue = new MergeQueue({ gitRepo: repo, ledger, worktreePool: pool });

    try {
      ledger.upsertUnit(0, { unitId: 'core', targetPath: 'crates/core', status: 'pending' });
      ledger.upsertUnit(0, { unitId: 'app', targetPath: 'crates/app', status: 'pending' });

      // 1. Publish core@v1 cleanly + record cut-1 safe point
      const l1 = await pool.acquire(init.commitOid);
      await writeTargetFile(l1.path, 'crates/core/src/lib.rs', 'pub fn c() -> i32 { 1 }\n');
      const coreTree = await repo.writeTreeFromDir(l1.path);
      await l1.release();

      let cut1Commit = '';
      const corePub = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-i34',
        unitId: 'core',
        unitVersion: 1,
        baseCommit: init.commitOid,
        authoredTreeOid: coreTree,
        ownedUnitPaths: ['crates/core'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [{ gateName: 'unit-build:core', tier: 2, passed: true, treeOid: coreTree, durationMs: 1, findings: [] }],
        buildUnitMeta: () => ({
          status: 'certified',
          unitVersion: 1,
          dependencyVersions: {},
          evidenceClass: 'unit-tests-only',
          prerequisiteContracts: {},
        }),
        onProject: ({ commitOid, treeOid, receipt }) => {
          const cert: UnitCertificate = {
            unitId: 'core',
            generation: 0,
            planHash: 'plan-i34',
            treeOid,
            commitOid,
            status: 'certified',
            unitVersion: 1,
            dependencyVersions: {},
            evidenceClass: 'unit-tests-only',
            prerequisiteContracts: {},
            checks: [],
            certifiedAt: receipt.timestamp,
          };
          ledger.recordUnitCertificate(0, cert);
        },
        recordSafeCut: {
          nextCutName: () => 'cut-1',
          onRecorded: (sp) => {
            cut1Commit = sp.commitOid;
          },
        },
      });
      expect(corePub.status).toBe('merged');
      if (corePub.status !== 'merged') throw new Error('expected core merged');
      expect(cut1Commit).toBe(corePub.commitOid);

      // 2. Inject crash RIGHT AFTER Git CAS on a PROVISIONAL unit-publish for `app`!
      const l2 = await pool.acquire(corePub.commitOid);
      await writeTargetFile(l2.path, 'crates/app/src/lib.rs', 'pub fn a() -> i32 { 2 }\n');
      const appTree = await repo.writeTreeFromDir(l2.path);
      await l2.release();

      repo.setFaultInjector({
        afterGitCas() {
          throw new Error('CRASH_AFTER_PROVISIONAL_CAS');
        },
      });

      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-i34',
          unitId: 'app',
          unitVersion: 1,
          baseCommit: corePub.commitOid,
          authoredTreeOid: appTree,
          ownedUnitPaths: ['crates/app'],
          pinnedDependencyVersions: { core: corePub.commitOid },
          getCurrentUpstreamTips: async () => ({ core: (await repo.getUnitTip('core'))! }),
          initialGateResults: [{ gateName: 'unit-build:app', tier: 2, passed: true, treeOid: appTree, durationMs: 1, findings: [] }],
          buildUnitMeta: ({ dependencyVersions }) => ({
            status: 'provisional',
            unitVersion: 1,
            dependencyVersions: { ...dependencyVersions },
            evidenceClass: 'unit-oracle',
            openAuditDebt: [{ id: 'debt-1', severity: 'major', category: 'parity', message: 'contested edge' }],
            prerequisiteContracts: { core: corePub.treeOid },
          }),
        }),
      ).rejects.toThrow('CRASH_AFTER_PROVISIONAL_CAS');

      repo.setFaultInjector(undefined);

      // Reconcile MUST faithfully replay `app` as PROVISIONAL (never upgraded to certified!) + restore unit/cert refs!
      const recon = await repo.reconcile(ledger);
      expect(recon.status).toBe('replayed');
      const appRow = ledger.getUnit('app');
      expect(appRow?.status).toBe('provisional');
      expect(appRow?.cert?.status).toBe('provisional');
      expect(appRow?.cert?.evidenceClass).toBe('unit-oracle');
      expect(appRow?.cert?.openAuditDebt?.map((d) => d.id)).toEqual(['debt-1']);
      expect(await repo.getUnitTip('app')).toBe(recon.tipCommit);
      expect(await repo.getRef(repo.unitCertRef('app'))).toBe(recon.tipCommit);
      expect(ledger.listObligations({ unitId: 'app' }).some((o) => o.id === 'audit-debt:app:debt-1' && o.status === 'open')).toBe(true);

      // A rewind resets live refs without deleting immutable publication history.
      await repo.rewindToSafePoint(ledger, 'cut-1', 'test rewind');
      expect(await repo.getUnitTip('app')).toBeUndefined();
      expect(await repo.getRef(repo.unitCertRef('app'))).toBeUndefined();
      expect(await repo.getRef(repo.unitVersionRef('app', 1))).toBe(recon.tipCommit);
      expect(await repo.getUnitTip('core')).toBe(corePub.commitOid);
      expect(await repo.getRef(repo.unitCertRef('core'))).toBe(corePub.commitOid);
    } finally {
      ledger.close();
    }
  });

  it('Issue 3 (api-evolution crash-recovery): replays api-evolution receipts including co-evolved dependent certificates & Git refs', async () => {
    const root = await makeTempDir('issue3-api-evo-crash');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-i3-evo' });
    const init = await repo.initIntegration({ planHash: 'plan-i3-evo' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    ledger.initRun({ runId: 'run-i3-evo', planHash: 'plan-i3-evo', activeCommit: init.commitOid });
    const gitDir = await repo.getGitDir();
    const pool = fakeWs.createWorktreePool({ gitDir, stateDir, runId: 'run-i3-evo' });
    const queue = new MergeQueue({ gitRepo: repo, ledger, worktreePool: pool });

    try {
      // Seed certified core@v1 and certified dep@v1
      const l1 = await pool.acquire(init.commitOid);
      await writeTargetFile(l1.path, 'crates/core/src/lib.rs', 'pub fn c() -> i32 { 1 }\n');
      await writeTargetFile(l1.path, 'crates/dep/src/lib.rs', 'pub fn d() -> i32 { 1 }\n');
      const v1Tree = await repo.writeTreeFromDir(l1.path);
      await l1.release();

      const pub1 = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-i3-evo',
        unitId: 'core',
        unitVersion: 1,
        baseCommit: init.commitOid,
        authoredTreeOid: v1Tree,
        ownedUnitPaths: ['crates/core', 'crates/dep'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [{ gateName: 'unit-build:core', tier: 2, passed: true, treeOid: v1Tree, durationMs: 1, findings: [] }],
        onProject: ({ commitOid, treeOid, receipt }) => {
          ledger.recordUnitCertificate(0, {
            unitId: 'core',
            generation: 0,
            planHash: 'plan-i3-evo',
            treeOid,
            commitOid,
            status: 'certified',
            unitVersion: 1,
            dependencyVersions: {},
            evidenceClass: 'unit-tests-only',
            prerequisiteContracts: {},
            checks: [],
            certifiedAt: receipt.timestamp,
          });
          ledger.recordUnitCertificate(0, {
            unitId: 'dep',
            generation: 0,
            planHash: 'plan-i3-evo',
            treeOid,
            commitOid,
            status: 'certified',
            unitVersion: 1,
            dependencyVersions: { core: commitOid },
            evidenceClass: 'unit-tests-only',
            prerequisiteContracts: { core: treeOid },
            checks: [],
            certifiedAt: receipt.timestamp,
          });
        },
      });
      expect(pub1.status).toBe('merged');
      if (pub1.status !== 'merged') throw new Error('expected merged');

      // Now simulate crash right after Git CAS on an api-evolution co-evolving core@v2 and dep@v2!
      const l2 = await pool.acquire(pub1.commitOid);
      await writeTargetFile(l2.path, 'crates/core/src/lib.rs', 'pub fn c(x: i32) -> i32 { x }\n');
      await writeTargetFile(l2.path, 'crates/dep/src/lib.rs', 'pub fn d() -> i32 { 2 }\n');
      const v2Tree = await repo.writeTreeFromDir(l2.path);
      await l2.release();

      repo.setFaultInjector({
        afterGitCas() {
          throw new Error('CRASH_AFTER_API_EVO_CAS');
        },
      });

      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-i3-evo',
          kind: 'api-evolution',
          unitId: 'core',
          unitVersion: 2,
          baseCommit: pub1.commitOid,
          authoredTreeOid: v2Tree,
          ownedUnitPaths: ['crates/core', 'crates/dep'],
          pinnedDependencyVersions: {},
          additionalUnitRefUpdates: [{ unitId: 'dep', version: 2 }],
          getCurrentUpstreamTips: async () => ({}),
          initialGateResults: [{ gateName: 'api-evo-build:core', tier: 2, passed: true, treeOid: v2Tree, durationMs: 1, findings: [] }],
          buildUnitMeta: () => ({
            status: 'certified',
            unitVersion: 2,
            dependencyVersions: {},
            evidenceClass: 'unit-tests-only',
            prerequisiteContracts: {},
            upgradedDependents: [{ unitId: 'dep', coEvolved: true, unitVersion: 2 }],
          }),
        }),
      ).rejects.toThrow('CRASH_AFTER_API_EVO_CAS');

      repo.setFaultInjector(undefined);

      const recon = await repo.reconcile(ledger);
      expect(recon.status).toBe('replayed');
      expect(ledger.getUnit('core')?.unitVersion).toBe(2);
      expect(ledger.getUnit('core')?.cert?.commitOid).toBe(recon.tipCommit);
      expect(ledger.getUnit('dep')?.unitVersion).toBe(2);
      expect(ledger.getUnit('dep')?.cert?.dependencyVersions['core']).toBe(recon.tipCommit);
      expect(await repo.getUnitTip('core')).toBe(recon.tipCommit);
      expect(await repo.getUnitTip('dep')).toBe(recon.tipCommit);
      expect(await repo.getRef(repo.unitCertRef('dep'))).toBe(recon.tipCommit);
    } finally {
      ledger.close();
    }
  });

  it('Issue 12: runtime.retry() invalidates api-evolution commits touching invalidated units and reopens/retires obligations cleanly', async () => {
    const root = await makeTempDir('issue12-retry-obligations');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'issue12-retry',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
    });

    let appPassAudit = false;
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-i12',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/app.c', symbol: 'app_fn', calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '2 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const uid = req.unitId!;
          await writeTargetFile(req.cwd, `crates/${uid}/src/${uid}.rs`, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return { json: { status: 'completed', summary: uid, taskId: req.taskId, implementedFiles: [`crates/${uid}/src/${uid}.rs`], testFiles: [`crates/${uid}/src/${uid}.rs`], dischargedPlaceholders: [] } };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'app' && !appPassAudit) {
            // Make app provisional with open audit-debt on initial run
            return {
              json: {
                status: 'completed',
                summary: 'contested app finding',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                findings: [{ id: 'parity:crates/app/src/app.rs:app_fn', severity: 'major', category: 'parity', message: 'stale debt', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
              },
            };
          }
          const uid = req.unitId ?? 'core';
          return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/${uid}.rs`], checkedSymbols: [`${uid}_fn`] }, findings: [] } };
        }
        if (req.role === 'resolver') {
          await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// tuned\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'tuned', resolvedFindingIds: [], unresolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'], modifiedFiles: ['crates/app/src/app.rs'] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const initial = await rt.run({ until: 'unit:app' });
    expect(initial.status).toBe('stopped');
    expect(initial.stage3?.certifiedUnits.find((c) => c.unitId === 'app')?.status).toBe('provisional');

    // Now retry `app` cleanly -> stale audit-debt MUST be retired and source-file re-discharged!
    appPassAudit = true;
    const retryRes = await rt.retry('app', { guidance: 'fix stale debt cleanly' });
    expect(retryRes.status).toBe('completed');

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      expect(ledger.getUnit('app')?.status).toBe('certified');
      expect(ledger.listObligations({ unitId: 'app' }).filter((o) => o.kind === 'audit-debt')).toHaveLength(0);
      expect(ledger.listObligations().filter((o) => o.kind === 'source-file').every((o) => o.status === 'discharged')).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it('API evolution restores auto-generated Cargo.lock during both maintainer and co-evolution paths', async () => {
    const root = await makeTempDir('api-evo-cargo-lock');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/dep.c'), 'int dep_fn(int x) { return core_fn(x); }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'api-evo-lockfile-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    let appAttempts = 0;
    let depCoEvolved = false;
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-api-evo-lockfile',
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/dep.c', symbol: 'dep_fn', calls: ['core_fn'] },
        { path: 'src/app.c', symbol: 'app_fn', calls: ['core_fn'] },
      ]),
      backend: new MockAdapter(),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '3 units',
                outputFiles: [],
                units: [
                  { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                  { id: 'dep', name: 'Dep', targetPath: 'crates/dep', sourceFiles: ['src/dep.c'], dependsOn: ['core'] },
                  { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core', 'dep'] },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
            }
            if (req.unitId === 'dep') {
              await writeTargetFile(req.cwd, 'crates/dep/src/dep.rs', '// DEP_V1\npub fn dep_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'dep', taskId: req.taskId, implementedFiles: ['crates/dep/src/dep.rs'], testFiles: ['crates/dep/src/dep.rs'], dischargedPlaceholders: [] } };
            }
            appAttempts += 1;
            if (appAttempts === 1) {
              return {
                json: {
                  status: 'needs-review',
                  summary: 'need v2 core_fn',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: { targetUnit: 'core', kind: 'breaking', reason: 'update core_fn signature', proposedApi: 'pub fn core_fn(x: i32, y: i32) -> i32' },
                },
              };
            }
            await writeTargetFile(req.cwd, 'crates/app/src/app.rs', 'pub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'app', taskId: req.taskId, implementedFiles: ['crates/app/src/app.rs'], testFiles: ['crates/app/src/app.rs'], dischargedPlaceholders: [] } };
          }
          if (req.role === 'resolver' && req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'Cargo.lock', '# auto-generated by cargo\nversion = 4\n');
            if (req.prompt.includes('Co-Evolution') || req.prompt.includes('broken')) {
              depCoEvolved = true;
              await writeTargetFile(req.cwd, 'crates/dep/src/dep.rs', '// DEP_V2\npub fn dep_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'co-evolved dep', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/dep/src/dep.rs'] } };
            }
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// CORE_V2\npub fn core_fn(x: i32, _y: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'updated core', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] } };
          }
          if (req.role === 'auditor') {
            const uid = req.unitId!;
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/${uid}.rs`], checkedSymbols: [`${uid}_fn`] }, findings: [] } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (execReq) => {
          if (execReq.command.includes('mock-build -p dep') || execReq.command.includes('mock-test -p dep')) {
            const coreTxt = await readFile(join(execReq.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
            const depTxt = await readFile(join(execReq.cwd, 'crates/dep/src/dep.rs'), 'utf-8').catch(() => '');
            if (coreTxt.includes('CORE_V2') && depTxt.includes('DEP_V1')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0061]: core_fn takes 2 arguments', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:app' });
    expect(res.status).toBe('stopped');
    expect(depCoEvolved).toBe(true);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.unitVersion).toBe(2);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'dep')?.unitVersion).toBe(2);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'app')?.status).toBe('certified');
  });

  it('Resumed task hydration snapshots onto fresh checkpointTreeOid so retry rollback never deletes newer sibling units', async () => {
    const root = await makeTempDir('hydrate-fresh-checkpoint');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int b_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'hydrate-fresh-base-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/a.c', symbol: 'a_fn' },
      { path: 'src/b.c', symbol: 'b_fn' },
    ]);

    // Run 1: unit `b` fails and pins its authoredTree BEFORE unit `a` finishes certifying onto integration
    let bShouldFailBuild = true;
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-hydrate-fresh-base',
      sourceIndexService,
      backend: new MockAdapter(),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '2 parallel units',
                outputFiles: [],
                units: [
                  { id: 'ua', name: 'Unit A', targetPath: 'crates/ua', sourceFiles: ['src/a.c'], dependsOn: [] },
                  { id: 'ub', name: 'Unit B', targetPath: 'crates/ub', sourceFiles: ['src/b.c'], dependsOn: [] },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            const stem = uid === 'ua' ? 'a' : 'b';
            if (uid === 'ua') {
              await new Promise((r) => setTimeout(r, 80));
            }
            await writeTargetFile(req.cwd, `crates/${uid}/src/${stem}.rs`, `// ${uid.toUpperCase()}_RUN1\npub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return { json: { status: 'completed', summary: uid, taskId: req.taskId, implementedFiles: [`crates/${uid}/src/${stem}.rs`], testFiles: [`crates/${uid}/src/${stem}.rs`], dischargedPlaceholders: [] } };
          }
          if (req.role === 'auditor') {
            const uid = req.unitId!;
            const stem = uid === 'ua' ? 'a' : 'b';
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/${stem}.rs`], checkedSymbols: [`${stem}_fn`] }, findings: [] } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (execReq) => {
          if (bShouldFailBuild && execReq.command.includes('mock-build -p ub')) {
            return { exitCode: 1, stdout: '', stderr: 'simulated ub build failure', durationMs: 2, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    await expect(rt1.run({ until: 'verified' })).rejects.toThrow();

    // Run 2 (resume): `ua` is already certified on integration; `ub` hydrates its stale pre-ua attempt tree.
    // On attempt 1, `ub` submits a rejected apiChangeRequest triggering rollback to lastValidAttemptTreeOid.
    // Attempt 2 MUST still see `crates/ua/src/a.rs` intact and succeed without pathViolation!
    bShouldFailBuild = false;
    let ubResumeAttempts = 0;
    let ubAttempt2SawUaFile = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-hydrate-fresh-base',
      sourceIndexService,
      backend: new MockAdapter(),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'implementer' && req.unitId === 'ub') {
          ubResumeAttempts += 1;
          if (ubResumeAttempts === 1) {
            return {
              json: {
                status: 'needs-review',
                summary: 'invalid downstream api change request',
                taskId: req.taskId,
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: { targetUnit: 'ua', kind: 'additive', reason: 'not an ancestor', proposedApi: 'pub fn x()' },
              },
            };
          }
          ubAttempt2SawUaFile = await readFile(join(req.cwd, 'crates/ua/src/a.rs'), 'utf-8').then(() => true, () => false);
          await writeTargetFile(req.cwd, 'crates/ub/src/b.rs', '// UB_FIXED\npub fn b_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'ub fixed', taskId: req.taskId, implementedFiles: ['crates/ub/src/b.rs'], testFiles: ['crates/ub/src/b.rs'], dischargedPlaceholders: [] } };
        }
        if (req.role === 'auditor') {
          const uid = req.unitId!;
          const stem = uid === 'ua' ? 'a' : 'b';
          return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/${stem}.rs`], checkedSymbols: [`${stem}_fn`] }, findings: [] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const resumed = await rt2.resume({ until: 'verified' });
    expect(resumed.status).toBe('stopped');
    expect(ubResumeAttempts).toBe(2);
    expect(ubAttempt2SawUaFile).toBe(true);
  });

  it('Resume-time WIP health-check/repair handles both liveTip !== forkCommit and already-rebased broken liveTip === forkCommit without leaking temp wiring', async () => {
    const runResumeCase = async (opts: {
      readonly label: string;
      readonly advanceTipBeforeResume: boolean;
      readonly failRepair?: boolean;
    }) => {
      const root = await makeTempDir(`resume-wip-${opts.label}`);
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
      for (const f of ['a', 'b', 'c']) {
        await writeFile(join(sourceDir, `src/${f}.c`), `int fn_${f}(int x) { return core_fn(x); }\n`);
      }

      const spec = parseMigrationSpec({
        projectName: `resume-wip-${opts.label}`,
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: {
            build: 'mock-build',
            test: 'mock-test',
            unitBuild: 'mock-unit-build -p {unit}',
            unitTest: 'mock-unit-test -p {unit}',
          },
        },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: {
          stateDir,
          coalesceSmallTasks: false,
          wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
          confinement: { enabled: false },
        },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
      });

      const sourceIndexService = createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 50 },
        { path: 'src/a.c', symbol: 'fn_a', lines: 400, calls: ['core_fn'] },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400, calls: ['core_fn'] },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400, calls: ['core_fn'] },
      ]);

      // Run 1: certify `core`, complete spine + leaf `a` in `wide` (saving Wide-Unit WIP), then crash on leaf `b`!
      const rt1 = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: `run-rw-${opts.label}`,
        backend: new MockAdapter(),
        sourceIndexService,
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '2 units',
                outputFiles: [],
                units: [
                  { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                  { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: ['core'] },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// CORE_V1\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
            }
            if (req.taskId === 'spine:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', '// PURE_UNWIRED_WIDE_ROOT\npub mod spine;\n');
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
              return { json: { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/lib.rs', 'crates/wide/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] } };
            }
            if (req.prompt.includes('src/a.c')) {
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// LEAF_A_NEEDS_REPAIR\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return {
                json: {
                  status: 'completed',
                  summary: 'leaf a',
                  taskId: req.taskId,
                  implementedFiles: ['crates/wide/src/a.rs'],
                  testFiles: ['crates/wide/src/a.rs'],
                  dischargedPlaceholders: [],
                  wiringDelta: { modules: ['a'] },
                },
              };
            }
            // Crash on leaf b so wide stops with a durable WIP ref!
            return { fail: 'simulated crash on leaf b' };
          }
          if (req.role === 'auditor') {
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        }),
      });
      await expect(rt1.run({ until: 'unit:wide' })).rejects.toThrow();

      // Inspect saved WIP and optionally advance integration tip (core -> v2) to test liveTip !== forkCommit!
      const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: `run-rw-${opts.label}` });
      const ledger = new RunLedger(join(stateDir, 'run.db'));
      ledger.startSession({ sessionId: 'fixture-external-promotion', generation: ledger.getRunMeta()!.generation, pid: process.pid, hostname: 'fixture', command: 'retry' });
      const runMeta = ledger.getRunMeta()!;
      const savedWipBefore = await gitRepo.loadUnitWip('wide', { generation: runMeta.generation, planHash: runMeta.planHash });
      expect(savedWipBefore).toBeDefined();
      const origForkCommit = savedWipBefore!.state.forkCommit;

      let advancedTipCommit = origForkCommit;
      if (opts.advanceTipBeforeResume) {
        const gitDir = await gitRepo.getGitDir();
        const pool = fakeWs.createWorktreePool({ gitDir, stateDir, runId: `run-rw-${opts.label}` });
        const tip = await gitRepo.getTipCommit();
        const l = await pool.acquire(tip);
        await writeTargetFile(l.path, 'crates/core/src/core.rs', '// CORE_V2_ON_INTEGRATION\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
        const nextTree = await gitRepo.writeTreeFromDir(l.path, createLanguageExcludeMatcher(resolveTargetLanguagePack('rust')));
        await l.release();
        const promoted = await gitRepo.promote(ledger, {
          generation: runMeta.generation,
          planHash: runMeta.planHash,
          kind: 'api-evolution',
          unitId: 'core',
          expectedParentCommit: tip,
          resultTreeOid: nextTree,
        });
        await gitRepo.updateUnitRef('core', promoted.commitOid, 2);
        advancedTipCommit = promoted.commitOid;
      }
      ledger.close();

      // Run 2 (resume): wide WIP fails build until repaired; inspect saved WIP right after repair (before Step B leaf b runs)!
      let repairResolverCalls = 0;
      let repairSawTempWiring = false;
      let repairSawChangelog = false;
      let wipAfterRepairLib = '';
      let wipAfterRepairLeafA = '';
      let wipAfterRepairForkCommit = '';

      const rt2 = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: `run-rw-${opts.label}`,
        backend: new MockAdapter(),
        sourceIndexService,
        sandbox: createMockSandbox(
          async (req) => {
            if (req.role === 'resolver') {
              repairResolverCalls += 1;
              const libContent = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
              if (libContent.includes('pub mod a;')) repairSawTempWiring = true;
              if (req.prompt.includes('CORE_V2_ON_INTEGRATION')) repairSawChangelog = true;
              if (opts.failRepair) {
                return { json: { status: 'completed', summary: 'unfixed', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// LEAF_A_REPAIRED\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'repaired a', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/a.rs'] } };
            }
            if (req.role === 'implementer') {
              // Capture the persisted unit-wip BEFORE leaf b merges so we prove zero temp-wiring leakage!
              if (!wipAfterRepairLib && req.prompt.includes('src/b.c')) {
                const wipNow = await gitRepo.loadUnitWip('wide', { generation: runMeta.generation, planHash: runMeta.planHash });
                if (wipNow) {
                  const entries = await gitRepo.readTreeEntries(wipNow.treeOid);
                  wipAfterRepairLib = await gitRepo.readBlob(entries.get('crates/wide/src/lib.rs')!.oid);
                  wipAfterRepairLeafA = await gitRepo.readBlob(entries.get('crates/wide/src/a.rs')!.oid);
                  wipAfterRepairForkCommit = wipNow.state.forkCommit;
                }
              }
              if (req.taskId === 'integrate:wide') {
                return { json: { status: 'completed', summary: 'integrated', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] } };
              }
              const stem = req.prompt.includes('src/b.c') ? 'b' : 'c';
              const rel = `crates/wide/src/${stem}.rs`;
              await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
              return { json: { status: 'completed', summary: stem, taskId: req.taskId, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] } };
            }
            if (req.role === 'auditor') {
              return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c'] }, findings: [] } };
            }
            return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
          },
          async (req) => {
            if (req.command.includes('mock-unit-build -p wide')) {
              const libRs = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
              const aRs = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
              if (aRs.includes('LEAF_A_NEEDS_REPAIR')) {
                if (!libRs.includes('pub mod a;')) {
                  return { exitCode: 1, stdout: '', stderr: 'missing temp wiring for a', durationMs: 1, timedOut: false };
                }
                return { exitCode: 1, stdout: '', stderr: 'error[E0308]: leaf a broken against upstream', durationMs: 1, timedOut: false };
              }
            }
            return undefined;
          },
        ),
      });

      if (opts.failRepair) {
        await expect(rt2.resume({ until: 'unit:wide' })).rejects.toThrow(/WIP health repair failed/);
        const wipStillOld = await gitRepo.loadUnitWip('wide', { generation: runMeta.generation, planHash: runMeta.planHash });
        return {
          repairResolverCalls,
          wipForkAfterFail: wipStillOld!.state.forkCommit,
          origForkCommit,
          advancedTipCommit,
        };
      }

      const res2 = await rt2.resume({ until: 'unit:wide' });
      expect(res2.status).toBe('stopped');
      return {
        repairResolverCalls,
        repairSawTempWiring,
        repairSawChangelog,
        wipAfterRepairLib,
        wipAfterRepairLeafA,
        wipAfterRepairForkCommit,
        origForkCommit,
        advancedTipCommit,
      };
    };

    // Case 1: liveTip !== forkCommit (upstream evolved while paused)
    const rebasedRepair = await runResumeCase({ label: 'tip-advanced', advanceTipBeforeResume: true });
    expect(rebasedRepair.repairResolverCalls).toBe(1);
    expect(rebasedRepair.repairSawTempWiring).toBe(true);
    expect(rebasedRepair.repairSawChangelog).toBe(true);
    expect(rebasedRepair.wipAfterRepairForkCommit).toBe(rebasedRepair.advancedTipCommit);
    expect(rebasedRepair.wipAfterRepairLeafA).toContain('LEAF_A_REPAIRED');
    // Zero temp-wiring leakage into persisted unit-wip!
    expect(rebasedRepair.wipAfterRepairLib).toBe('// PURE_UNWIRED_WIDE_ROOT\npub mod spine;\n');

    // Case 2: already-rebased broken WIP (liveTip === forkCommit)
    const sameTipRepair = await runResumeCase({ label: 'same-tip', advanceTipBeforeResume: false });
    expect(sameTipRepair.repairResolverCalls).toBe(1);
    expect(sameTipRepair.repairSawTempWiring).toBe(true);
    expect(sameTipRepair.wipAfterRepairLeafA).toContain('LEAF_A_REPAIRED');
    expect(sameTipRepair.wipAfterRepairLib).toBe('// PURE_UNWIRED_WIDE_ROOT\npub mod spine;\n');

    // Case 3: fail-closed when repair exhausts 2 rounds (unit-wip forkCommit is NOT advanced!)
    const failedRepair = await runResumeCase({ label: 'fail-closed', advanceTipBeforeResume: true, failRepair: true });
    expect(failedRepair.repairResolverCalls).toBe(2);
    expect(failedRepair.wipForkAfterFail).toBe(failedRepair.origForkCommit);
  });
});
