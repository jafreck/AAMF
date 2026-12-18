import { projectRunState } from '../../../src/observability/run-state-projector.js';
/**
 * Focused tests for PR 2:
 *   1. Explicit error-handling policy (`src/util/error-policy.ts`)
 *   2. Fail-closed workspace restoration (`WorkspaceRestoreError`) in Stage 3
 *      task execution and unit repair
 *   3. Corrupt WIP ref surfacing in `GitWorkspaceRepo.loadUnitWip` / `hydratePersistedState`
 *   4. Unified `AamfRuntime.run()` / `resume()` lifecycle (partial `--until`
 *      stopped status, failure handling, cancellation handling, and lock release)
 */

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cargoTestReport } from '../../helpers/test-reports.js';
import type { SourceIndexResult } from '../../../src/analysis/index.js';
import { formatRunResult } from '../../../src/index.js';
import { resolveTargetLanguagePack } from '../../../src/languages/registry.js';
import { AamfRuntime, type PipelineContext, type PipelineRecipe } from '../../../src/pipeline/index.js';
import { STAGE_NODE_IDS } from '../../../src/spec/stage-ids.js';
import { runTaskOnUnitBranch } from '../../../src/pipeline/stages/stage3/task.js';
import { ApiEvolutionBudget, type ApiEvolutionCoordinator } from '../../../src/pipeline/units/api-evolution.js';
import { runBoundedUnitResolver } from '../../../src/pipeline/units/repair.js';
import { parseMigrationSpec, type CompilationUnitSpec, type FrozenPlan, type TaskSpec } from '../../../src/spec/index.js';
import { VerificationService } from '../../../src/verification/workspace/gates.js';
import {
  WorkspaceRestoreError,
  bestEffortCleanup,
  bestEffortObservability,
  requireWorkspaceRestore,
} from '../../../src/util/error-policy.js';
import { fileExists } from '../../../src/util/fs.js';
import { GitWorkspaceRepo, RunLedger } from '../../../src/workspace/index.js';

const tempDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(
    process.cwd(),
    '.audit-state-tests',
    `lifecycle-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  );
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('error-policy helpers', () => {
  it('routes bestEffortCleanup failures to debug and bestEffortObservability failures to warn/debug', async () => {
    const debug = vi.fn();
    const warn = vi.fn();

    await bestEffortCleanup('remove temp', () => {
      throw new Error('ENOENT');
    }, { debug, warn });
    expect(debug).toHaveBeenCalledWith('Best-effort cleanup failed (remove temp): ENOENT');
    expect(warn).not.toHaveBeenCalled();

    await bestEffortObservability('write snapshot', async () => {
      throw new Error('ENOSPC');
    }, { debug, warn });
    expect(warn).toHaveBeenCalledWith('Best-effort observability failed (write snapshot): ENOSPC');

    const debugOnly = vi.fn();
    await bestEffortObservability('write snapshot fallback', () => {
      throw 'disk-full';
    }, { debug: debugOnly });
    expect(debugOnly).toHaveBeenCalledWith('Best-effort observability failed (write snapshot fallback): disk-full');
  });

  it('throws WorkspaceRestoreError and invokes onCorruptWorkspace when restore fails', async () => {
    const onCorrupt = vi.fn(async () => {
      throw new Error('handler failure should not mask restore error');
    });
    const warn = vi.fn();
    const debug = vi.fn();
    const original = new Error('original build failure');

    let caught: unknown;
    try {
      await requireWorkspaceRestore(
        'restore pure tree',
        async () => {
          throw new Error('checkout-index failed');
        },
        {
          worktreePath: '/wt/unit-a',
          originalError: original,
          onCorruptWorkspace: onCorrupt,
          logger: { warn, debug },
        },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(WorkspaceRestoreError);
    const restoreErr = caught as WorkspaceRestoreError;
    expect(restoreErr.label).toBe('restore pure tree');
    expect(restoreErr.worktreePath).toBe('/wt/unit-a');
    expect(restoreErr.originalError).toBe(original);
    expect(restoreErr.message).toContain('checkout-index failed');
    expect(restoreErr.message).toContain('original build failure');
    expect(onCorrupt).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledTimes(1);

    // Direct callback overload
    const cb = vi.fn();
    await expect(
      requireWorkspaceRestore('direct cb', () => {
        throw new Error('boom');
      }, cb),
    ).rejects.toThrow(WorkspaceRestoreError);
    expect(cb).toHaveBeenCalledTimes(1);
  });
});

describe('workspace restoration fails closed (no tainted worktree reuse)', () => {
  it('throws WorkspaceRestoreError from runTaskOnUnitBranch when checkpoint restore fails after exhausting attempts', async () => {
    const root = await makeTempDir('task-restore-fail');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const worktreePath = join(root, 'wt');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await mkdir(worktreePath, { recursive: true });

    const spec = parseMigrationSpec({
      projectName: 'restore-fail',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: targetDir, language: 'rust' },
      pipeline: { stateDir, confinement: { enabled: false } },
      agents: { runtime: 'replay' },
      verification: { maxTaskRetries: 0 },
    });

    const unit: CompilationUnitSpec = {
      id: 'core',
      name: 'Core',
      targetPath: 'crates/core',
      sourceFiles: ['src/a.c'],
      dependsOn: [],
    };
    const task: TaskSpec = {
      id: 't1',
      unitId: 'core',
      name: 'T1',
      description: 'Implement a.c',
      sourceFiles: ['src/a.c'],
      symbolNames: ['a'],
      ownedPaths: ['crates/core'],
      dependsOn: [],
      difficulty: 'low',
      estimatedLines: 10,
      acceptanceCriteria: [],
    };
    const plan: FrozenPlan = {
      planHash: 'plan-hash',
      units: [unit],
      tasks: [task],
      effectiveParallelWidth: 1,
      serializationRatio: 1,
      createdAt: new Date().toISOString(),
    };

    const fakeCtx = {
      spec,
      runId: 'run-restore',
      stateDir,
      frozenPlan: plan,
      gitRepo: {
        readTreeEntries: vi.fn(async () => new Map()),
        materializeTreeToDir: vi.fn(async () => {
          throw new Error('simulated EACCES during materializeTreeToDir');
        }),
        writeTreeFromDir: vi.fn(async () => 'tree-base'),
        diffTrees: vi.fn(async () => []),
      },
      ledger: {
        getLatestAttempt: vi.fn(() => undefined),
        listAttempts: vi.fn(() => []),
        recordAttempt: vi.fn(),
      },
      promptAssembler: {
        assemble: vi.fn(async () => ({
          role: 'implementer',
          systemPrompt: 'sys',
          userPrompt: 'usr',
          totalBytes: 6,
        })),
      },
      launcher: {
        launch: vi.fn(async () => ({
          ok: false,
          errorKind: 'runtime',
          error: 'agent failed',
          durationMs: 1,
          costUsd: 0,
        })),
      },
      languagePack: {
        id: 'rust',
        manifestNames: ['Cargo.toml'],
        manifestExtensions: [],
        excludePatterns: [],
        commands: {},
      },
      obligationLedger: {
        list: vi.fn(() => []),
      },
      progress: {
        onTaskStarted: vi.fn(),
        onTaskFailed: vi.fn(),
        writeSnapshot: vi.fn(async () => undefined),
      },
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
      getMcpServers: () => undefined,
      getGeneration: () => 0,
      getRunPlanHash: () => 'plan-hash',
    } as unknown as PipelineContext;

    await expect(
      runTaskOnUnitBranch({
        ctx: fakeCtx,
        plan,
        unit,
        task,
        worktreePath,
        checkpointTreeOid: 'tree-base',
        env: {},
        allowedWritePaths: ['crates/core'],
        workspacePackageNames: ['core'],
        apiEvolution: {} as ApiEvolutionCoordinator,
        apiBudget: new ApiEvolutionBudget('core', 1),
      }),
    ).rejects.toThrow(WorkspaceRestoreError);
  });

  it('throws WorkspaceRestoreError when candidate.restore() fails after temporary leaf wiring on a passing task', async () => {
    const root = await makeTempDir('candidate-restore-fail');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const worktreePath = join(root, 'wt');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await mkdir(join(worktreePath, 'crates', 'core', 'src'), { recursive: true });
    await writeFile(join(worktreePath, 'crates', 'core', 'src', 'lib.rs'), 'pub mod spine;\n');
    await writeFile(join(worktreePath, 'crates', 'core', 'src', 'leaf.rs'), 'pub fn a() -> i32 { 1 }\n');

    const spec = parseMigrationSpec({
      projectName: 'candidate-restore-fail',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: targetDir, language: 'rust' },
      pipeline: { stateDir, confinement: { enabled: false } },
      agents: { runtime: 'replay' },
      verification: { maxTaskRetries: 0 },
    });

    const unit: CompilationUnitSpec = {
      id: 'core',
      name: 'Core',
      targetPath: 'crates/core',
      sourceFiles: ['src/a.c'],
      dependsOn: [],
    };
    const task: TaskSpec = {
      id: 'leaf-1',
      unitId: 'core',
      name: 'Leaf 1',
      description: 'Implement leaf.rs',
      sourceFiles: ['src/a.c'],
      symbolNames: ['a'],
      ownedPaths: ['crates/core/src/leaf.rs'],
      dependsOn: [],
      difficulty: 'low',
      estimatedLines: 10,
      acceptanceCriteria: [],
    };
    const plan: FrozenPlan = {
      planHash: 'plan-hash',
      units: [unit],
      tasks: [task],
      effectiveParallelWidth: 1,
      serializationRatio: 1,
      createdAt: new Date().toISOString(),
    };

    const baseEntries = new Map([
      ['crates/core/src/lib.rs', { mode: '100644', oid: 'oid-lib' }],
    ]);
    const pureEntries = new Map([
      ['crates/core/src/lib.rs', { mode: '100644', oid: 'oid-lib' }],
      ['crates/core/src/leaf.rs', { mode: '100644', oid: 'oid-leaf' }],
    ]);
    const wiredEntries = new Map([
      ['crates/core/src/lib.rs', { mode: '100644', oid: 'oid-lib-wired' }],
      ['crates/core/src/leaf.rs', { mode: '100644', oid: 'oid-leaf' }],
    ]);

    let writeCount = 0;
    const blobs = new Map<string, string>([
      ['oid-lib', 'pub mod spine;\n'],
      ['oid-lib-wired', 'pub mod spine;\npub mod leaf;\n'],
      ['oid-leaf', 'pub fn a() -> i32 { 1 }\n'],
    ]);

    const languagePack = resolveTargetLanguagePack('rust');

    const fakeCtx = {
      spec,
      runId: 'run-cand-restore',
      stateDir,
      frozenPlan: plan,
      gitRepo: {
        readTreeEntries: vi.fn(async (treeOid: string) => {
          if (treeOid === 'tree-base') return new Map(baseEntries);
          if (treeOid === 'tree-pure') return new Map(pureEntries);
          return new Map(wiredEntries);
        }),
        readBlob: vi.fn(async (oid: string) => blobs.get(oid) ?? ''),
        readBlobBytes: vi.fn(async (oid: string) => new TextEncoder().encode(blobs.get(oid) ?? '')),
        writeTreeFromDir: vi.fn(async () => {
          writeCount += 1;
          if (writeCount === 1) return 'tree-prewire';
          if (writeCount === 2) return 'tree-pure';
          return 'tree-wired';
        }),
        diffTrees: vi.fn(async (from: string, to: string) => {
          if (from === 'tree-base' && to === 'tree-prewire') return [];
          if (from === 'tree-base' && to === 'tree-pure') {
            return [{ path: 'crates/core/src/leaf.rs', status: 'A' as const, newOid: 'oid-leaf' }];
          }
          if (from === 'tree-pure' && to === 'tree-wired') {
            return [{ path: 'crates/core/src/lib.rs', status: 'M' as const, oldOid: 'oid-lib', newOid: 'oid-lib-wired' }];
          }
          return [];
        }),
        diffTreesPatch: vi.fn(async () => ''),
        materializeTreeToDir: vi.fn(async (treeOid: string) => {
          if (treeOid === 'tree-pure') {
            throw new Error('simulated failure restoring pure candidate after temp wiring');
          }
        }),
      },
      ledger: {
        getLatestAttempt: vi.fn(() => undefined),
        listAttempts: vi.fn(() => []),
        recordAttempt: vi.fn(),
      },
      promptAssembler: {
        assemble: vi.fn(async () => ({
          role: 'implementer',
          systemPrompt: 'sys',
          userPrompt: 'usr',
          totalBytes: 6,
        })),
      },
      launcher: {
        launch: vi.fn(async (req: { role: string }) => {
          if (req.role === 'auditor') {
            return {
              ok: true,
              output: { status: 'completed', summary: 'clean', findings: [] },
              durationMs: 1,
              costUsd: 0,
            };
          }
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'Implemented leaf',
              outputFiles: ['crates/core/src/leaf.rs'],
            },
            durationMs: 1,
            costUsd: 0,
          };
        }),
      },
      languagePack,
      verification: new VerificationService({
        spec,
        sandbox: {
          confined: false,
          exec: vi.fn(async () => ({
            exitCode: 0,
            stdout: cargoTestReport(1),
            stderr: '',
            durationMs: 1,
            timedOut: false,
          })),
        },
        languagePack,
      }),
      obligationLedger: {
        list: vi.fn(() => []),
      },
      progress: {
        onTaskStarted: vi.fn(),
        onTaskFailed: vi.fn(),
        writeSnapshot: vi.fn(async () => undefined),
      },
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
      getMcpServers: () => undefined,
      getGeneration: () => 0,
      getRunPlanHash: () => 'plan-hash',
    } as unknown as PipelineContext;

    await expect(
      runTaskOnUnitBranch({
        ctx: fakeCtx,
        plan,
        unit,
        task,
        worktreePath,
        checkpointTreeOid: 'tree-base',
        env: {},
        allowedWritePaths: ['crates/core/src/leaf.rs'],
        workspacePackageNames: ['core'],
        apiEvolution: {} as ApiEvolutionCoordinator,
        apiBudget: new ApiEvolutionBudget('core', 1),
      }),
    ).rejects.toThrow(WorkspaceRestoreError);
  });

  it('throws WorkspaceRestoreError from runBoundedUnitResolver when pure-tree restore fails on exhaustion', async () => {
    const root = await makeTempDir('repair-restore-fail');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const worktreePath = join(root, 'wt');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await mkdir(worktreePath, { recursive: true });

    const spec = parseMigrationSpec({
      projectName: 'repair-restore-fail',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: targetDir, language: 'rust' },
      pipeline: { stateDir, confinement: { enabled: false } },
      agents: { runtime: 'replay' },
    });

    const unit: CompilationUnitSpec = {
      id: 'core',
      name: 'Core',
      targetPath: 'crates/core',
      sourceFiles: ['src/a.c'],
      dependsOn: [],
    };

    const materializeTreeToDir = vi.fn(async (treeOid: string) => {
      if (treeOid === 'pure-tree') {
        throw new Error('simulated EIO restoring pure-tree');
      }
    });

    const fakeCtx = {
      spec,
      runId: 'run-repair-restore',
      stateDir,
      gitRepo: {
        materializeTreeToDir,
        writeTreeFromDir: vi.fn(async () => 'wired-tree'),
        diffTrees: vi.fn(async () => []),
        readTreeEntries: vi.fn(async () => new Map()),
      },
      languagePack: {
        id: 'rust',
        manifestNames: ['Cargo.toml'],
        manifestExtensions: [],
        excludePatterns: [],
      },
      promptAssembler: {
        assemble: vi.fn(async () => ({
          role: 'resolver',
          systemPrompt: 'sys',
          userPrompt: 'usr',
          totalBytes: 6,
        })),
      },
      launcher: {
        launch: vi.fn(async () => ({
          ok: false,
          errorKind: 'runtime',
          error: 'resolver failed',
          durationMs: 1,
          costUsd: 0,
        })),
      },
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
      getGeneration: () => 0,
      getMcpServers: () => undefined,
    } as unknown as PipelineContext;

    await expect(
      runBoundedUnitResolver({
        ctx: fakeCtx,
        unit,
        worktreePath,
        env: {},
        pureTreeOid: 'pure-tree',
        wiredTreeOid: 'wired-tree',
        extraSections: { Error: 'Fix it' },
        initialReason: 'compile error',
        initialCommandOutput: 'compile error',
        label: 'unit-repair',
        gatePrefix: 'unit-repair',
      }),
    ).rejects.toThrow(WorkspaceRestoreError);
  });
});

describe('corrupt unit WIP ref surfacing', () => {
  it('rejects WIP recovery when Git does not retain the ledger checkpoint', async () => {
    const root = await makeTempDir('corrupt-wip');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(targetDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const repo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-corrupt-wip' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    const init = await repo.initRun(ledger, { planHash: 'plan-1', generation: 0 });

    // No ledger checkpoint returns undefined
    expect(await repo.loadUnitWip('core', { generation: 0, planHash: 'plan-1' }, ledger)).toBeUndefined();

    const wipDir = join(root, 'wip');
    await mkdir(wipDir, { recursive: true });
    await writeFile(join(wipDir, 'lib.rs'), 'pub fn wip() {}\n');
    const wipTree = await repo.writeTreeFromDir(wipDir);
    const saved = await repo.saveUnitWip({ ledger, expectedOldCommit: '', treeOid: wipTree, state: {
      version: 1, unitId: 'core', runId: 'run-corrupt-wip', planHash: 'plan-1', generation: 0, mode: 'stateful-unit-branch',
      forkCommit: init.commitOid, forkTreeOid: init.treeOid, completedTaskIds: [], spineDone: false, integrateDone: false,
      wiringDeltas: [], dischargedObligationIds: [], updatedAt: new Date().toISOString(),
    } });
    expect(ledger.listObjectPins()).toContainEqual(expect.objectContaining({ holder: 'wip:core', oid: saved.commitOid }));
    expect(await repo.loadUnitWip('core', { generation: 0, planHash: 'plan-1' }, ledger)).toMatchObject({ commitOid: saved.commitOid });

    await repo.deletePinRefs([saved.commitOid]);
    await expect(repo.verifyIntegrity(ledger)).rejects.toMatchObject({
      name: 'ObjectIntegrityError',
      message: expect.stringContaining('run.db holds objects without pin refs'),
      oids: [saved.commitOid],
    });
    ledger.close();
  });
});

describe('unified run() and resume() lifecycle parity', () => {
  async function createMinimalFixture(label: string) {
    const root = await makeTempDir(label);
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });

    const spec = parseMigrationSpec({
      projectName: `proj-${label}`,
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: targetDir, language: 'rust' },
      pipeline: { stateDir, confinement: { enabled: false } },
      agents: { runtime: 'replay' },
    });

    const sourceIndexService = {
      index: async (): Promise<SourceIndexResult> => ({
        dbPath: '',
        fingerprint: 'fp',
        summary: {} as SourceIndexResult['summary'],
        graph: {
          branch: 'main',
          rootDir: sourceDir,
          files: [],
          symbols: [],
          callEdges: [],
          typeRefs: [],
          relationships: [],
          fileByPath: new Map(),
          pathByFileId: new Map(),
          symbolsByFile: new Map(),
          symbolById: new Map(),
          symbolMetricsById: new Map(),
          fileCallAdjacency: new Map(),
          fileSccs: [],
        },
        fileSccs: [],
        obligations: [],
        moduleDocsDir: '',
        mcpUrl: '',
        close: async () => undefined,
      }),
    };

    return { root, sourceDir, targetDir, stateDir, spec, sourceIndexService };
  }

  it('persists stopped status for partial --until in both run() and resume(), and releases locks', async () => {
    const fx = await createMinimalFixture('partial-stop');
    const recipe: PipelineRecipe = {
      id: 'test-partial',
      description: 'Partial stop test recipe',
      buildFlow: () =>
        defineFlow<PipelineContext>('test-partial', [
          step<PipelineContext>({
            id: STAGE_NODE_IDS.stage0,
            run: async () => ({
              safePointCommit: 'a'.repeat(40),
              safePointTree: 'b'.repeat(40),
              fingerprint: 'fp',
              obligationsSeeded: 0,
            }),
          }),
        ]),
    };

    const runtime = new AamfRuntime(fx.spec, {
      runId: 'run-partial-1',
      enableTargetIndex: false,
      sourceIndexService: fx.sourceIndexService,
      recipe,
    });

    const runRes = await runtime.run({ until: 'plan' });
    expect(runRes.status).toBe('stopped');
    expect(runRes.stoppedAt).toBe('plan');
    expect(runRes.stopReason).toBe('Stopped cleanly at --until plan');
    expect(formatRunResult(runRes)).toContain('stopped at --until plan');
    expect(formatRunResult(runRes)).not.toContain('completed');

    const lockPath = join(fx.stateDir, 'run.lock');
    expect(await fileExists(lockPath)).toBe(false);

    const ledger1 = new RunLedger(join(fx.stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledger1.getRunMeta()?.status).toBe('stopped');
      const sessions = ledger1.listSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ command: 'run', exitStatus: 'stopped' });
    } finally {
      ledger1.close();
    }

    const progress1 = (await projectRunState(fx.stateDir))!;
    expect(progress1.runStatus).toBe('stopped');

    // Resume with another partial --until boundary
    const resumeRes = await runtime.resume({ until: 'skeleton' });
    expect(resumeRes.status).toBe('stopped');
    expect(resumeRes.stoppedAt).toBe('skeleton');
    expect(resumeRes.stopReason).toBe('Stopped cleanly at --until skeleton');
    expect(await fileExists(lockPath)).toBe(false);

    const ledger2 = new RunLedger(join(fx.stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledger2.getRunMeta()?.status).toBe('stopped');
      const sessions = ledger2.listSessions();
      expect(sessions).toHaveLength(2);
      expect(sessions[1]).toMatchObject({ command: 'resume', exitStatus: 'stopped' });
    } finally {
      ledger2.close();
    }
  });

  it('enforces identical failure and cancellation teardown across run() and resume()', async () => {
    const fx = await createMinimalFixture('fail-cancel-parity');
    let mode: 'fail' | 'cancel' | 'ok' = 'fail';

    const makeRecipe = (flowId: string): PipelineRecipe => ({
      id: flowId,
      description: 'Failure & cancellation parity recipe',
      buildFlow: () =>
        defineFlow<PipelineContext>(flowId, [
          step<PipelineContext>({
            id: STAGE_NODE_IDS.stage0,
            run: async () => {
              if (mode === 'fail') throw new Error('boom-step');
              if (mode === 'cancel') throw new Error('aborted-step');
              return { ok: true };
            },
          }),
        ]),
    });

    const lockPath = join(fx.stateDir, 'run.lock');

    // 1. run() failure
    mode = 'fail';
    const rtRunFail = new AamfRuntime(fx.spec, {
      runId: 'run-parity-1',
      enableTargetIndex: false,
      sourceIndexService: fx.sourceIndexService,
      recipe: makeRecipe('parity-1'),
    });
    await expect(rtRunFail.run()).rejects.toThrow(/boom-step/);
    expect(await fileExists(lockPath)).toBe(false);
    {
      const ledger = new RunLedger(join(fx.stateDir, 'run.db'), { readOnly: true });
      try {
        expect(ledger.getRunMeta()?.status).toBe('failed');
        expect(ledger.listSessions().at(-1)).toMatchObject({ command: 'run', exitStatus: 'failed' });
      } finally {
        ledger.close();
      }
    }

    // 2. resume() failure
    mode = 'fail';
    const rtResumeFail = new AamfRuntime(fx.spec, {
      runId: 'run-parity-1',
      enableTargetIndex: false,
      sourceIndexService: fx.sourceIndexService,
      recipe: makeRecipe('parity-2'),
    });
    await expect(rtResumeFail.resume()).rejects.toThrow(/boom-step/);
    expect(await fileExists(lockPath)).toBe(false);
    {
      const ledger = new RunLedger(join(fx.stateDir, 'run.db'), { readOnly: true });
      try {
        expect(ledger.getRunMeta()?.status).toBe('failed');
        expect(ledger.listSessions().at(-1)).toMatchObject({ command: 'resume', exitStatus: 'failed' });
      } finally {
        ledger.close();
      }
    }

    // 3. run() cancellation via AbortSignal
    const acRun = new AbortController();
    acRun.abort();
    const rtRunCancel = new AamfRuntime(fx.spec, {
      runId: 'run-parity-1',
      enableTargetIndex: false,
      sourceIndexService: fx.sourceIndexService,
      recipe: makeRecipe('parity-3'),
    });
    await expect(rtRunCancel.run({ signal: acRun.signal })).rejects.toThrow();
    expect(await fileExists(lockPath)).toBe(false);
    {
      const ledger = new RunLedger(join(fx.stateDir, 'run.db'), { readOnly: true });
      try {
        expect(ledger.getRunMeta()?.status).toBe('cancelled');
        expect(ledger.listSessions().at(-1)).toMatchObject({ command: 'run', exitStatus: 'stopped' });
      } finally {
        ledger.close();
      }
    }

    // 4. resume() cancellation via AbortSignal
    const acResume = new AbortController();
    acResume.abort();
    const rtResumeCancel = new AamfRuntime(fx.spec, {
      runId: 'run-parity-1',
      enableTargetIndex: false,
      sourceIndexService: fx.sourceIndexService,
      recipe: makeRecipe('parity-4'),
    });
    await expect(rtResumeCancel.resume({ signal: acResume.signal })).rejects.toThrow();
    expect(await fileExists(lockPath)).toBe(false);
    {
      const ledger = new RunLedger(join(fx.stateDir, 'run.db'), { readOnly: true });
      try {
        expect(ledger.getRunMeta()?.status).toBe('cancelled');
        expect(ledger.listSessions().at(-1)).toMatchObject({ command: 'resume', exitStatus: 'stopped' });
      } finally {
        ledger.close();
      }
    }
  });
});
