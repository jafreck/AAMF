/**
 * Phase 5 — Final Parity Verification (step-level tests)
 * Phase 6 — E2E Testing & Documentation (step-level tests)
 * Phase 7 — Idiomatic Refactor (step-level tests)
 * Phase 8 — Completion (step-level tests)
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { join, resolve } from 'node:path';
import { writeFile, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  runFinalParityEntryGate,
  runFinalParityCheck,
  runFinalParityIteration,
  buildFinalParityFixSubflow,
  buildFinalParityAuditInventory,
  computeFinalParityFindingId,
  noFixesNeeded,
  hasFinalParityFixes,
  readFinalParityCheckOutput,
  extractIterationNumber,
  resolveFinalParityLoopMaxIterations,
  finalParityUnitArtifactPath,
  finalParityHistoryArtifactPath,
  finalParityCoverageArtifactPath,
  finalParityInventoryArtifactPath,
  finalParityEntryGateArtifactPath,
  finalParityFixPlanArtifactPath,
  finalParityIterationsArtifactPath,
  FINAL_PARITY_ENTRY_GATE_SCOPE,
} from '../../../src/flow/steps/final-parity.js';
import { TargetIndexer } from '../../../src/core/target-indexer.js';
import { launchE2eTestCrafter, launchE2eSuiteWriters, launchDocWriter } from '../../../src/flow/steps/finalization.js';
import {
  runIdiomaticRefactorPipeline,
  runIdiomaticReview,
  hasIdiomaticTasks,
  idiomaticReviewUnitArtifactPath,
} from '../../../src/flow/steps/idiomatic-refactor.js';
import { finalizeAndReport } from '../../../src/flow/steps/completion.js';
import { fileExists } from '../../../src/util/fs.js';
import {
  commitBaselineTargetFiles,
  setupFlowTest,
  setupFlowTestWithTasks,
  createMockLauncher,
  makeAgentResult,
  writeE2eTestPlan,
} from '../../helpers/flow-mocks.js';
import type { FlowTestEnv } from '../../helpers/flow-mocks.js';

let env: FlowTestEnv;
let phase5EditSeq = 0;

function makeScopeCoverage(scopeId: string, hasBlockingFixes = false) {
  const id = scopeId || 'whole-repo';
  return [{
    scopeId: id,
    status: hasBlockingFixes ? ('failed' as const) : ('passed' as const),
    evidence: `Inspected assigned scope ${id}`,
  }];
}

function touchPhase5FixTarget(targetRoot: string, relFile = 'src/phase5-fix.ts'): void {
  const full = join(targetRoot, relFile);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, `export const phase5Fix = ${++phase5EditSeq};\n`);
}

afterEach(async () => {
  if (env) await env.cleanup();
});

// ─── Phase 5 — Final Parity Verification ────────────────────────────────────

describe('runFinalParityIteration', () => {
  it('should return a converged result when parity checker finds no issues', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: { fixes: [], coverage: makeScopeCoverage(inv.workItemId) },
          },
        };
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);

    const result = await runFinalParityIteration(env.flowCtx);

    expect(result).toEqual({ detected: 0, applied: 0, failed: 0, remaining: 0 });
  });

  it('should return fixes count and launch parity-failure-resolver for each fix', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: { outputParsed: true, structuredOutput: {
            fixes: [
              { description: 'Missing error handling', sourceFile: 'src/auth.py', targetFile: 'src/auth.ts' },
              { description: 'Wrong import', sourceFile: 'src/db.py', targetFile: 'src/db.ts' },
            ],
            coverage: makeScopeCoverage(inv.workItemId, true),
          } },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        touchPhase5FixTarget(env.ctx.config.target.outputPath, `src/${inv.workItemId}.ts`);
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);

    const result = await runFinalParityIteration(env.flowCtx);

    expect(result).toEqual({ detected: 2, applied: 2, failed: 0, remaining: 2 });
    const resolverInPhase5 = env.mockLauncher.invocations.filter(
      i => i.agent === 'parity-failure-resolver' && i.phase === 5,
    );
    expect(resolverInPhase5).toHaveLength(2);
  });

  it('should resume from native Phase 5 subflow checkpoint skipping completed fix batches', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: { outputParsed: true, structuredOutput: {
            fixes: [
              { description: 'fix a', sourceFile: 'src/a.py', targetFile: 'src/a.ts' },
              { description: 'fix b', sourceFile: 'src/b.py', targetFile: 'src/b.ts' },
            ],
            coverage: makeScopeCoverage(inv.workItemId, true),
          } },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        touchPhase5FixTarget(env.ctx.config.target.outputPath, 'src/b.ts');
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);

    // Pre-populate native Phase 5 subflow checkpoint using a frozen fix-group plan marking group 0 complete
    const firstPassSubflow = await buildFinalParityFixSubflow(env.flowCtx, { subflowKey: 'phase-5-fixes:direct' });
    // Actually trigger freeze via first check + fix plan artifact:
    const fixesPath = join(env.ctx.paths.artifactsPlanningDir, 'final-parity-fixes.json');
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(fixesPath, JSON.stringify([
      { description: 'fix a', sourceFile: 'src/a.py', targetFile: 'src/a.ts' },
      { description: 'fix b', sourceFile: 'src/b.py', targetFile: 'src/b.ts' },
    ]));
    const frozenSubflow = await buildFinalParityFixSubflow(env.flowCtx, { subflowKey: 'phase-5-fixes:direct' });
    expect(firstPassSubflow.nodes).toHaveLength(0);
    const firstGroupId = frozenSubflow.nodes[0]!.id;

    const state = env.checkpoint.getState();
    state.subflowCheckpoints = {
      'phase-5-fixes:direct': {
        ownerPhase: 5,
        snapshot: {
          flowId: 'phase-5-fix-batches',
          status: 'running',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedExecutionIds: [`phase-5-fix-batches/${firstGroupId}`],
          outputs: {},
          executionOutputs: {},
        },
      },
    };
    await env.checkpoint.save(state);

    await runFinalParityIteration(env.flowCtx);

    // Only group 1 (fix-1) runs; group 0 (fix-0) is natively skipped!
    const fixTaskIds = env.mockLauncher.invocations
      .filter(i => i.agent === 'parity-failure-resolver' && i.phase === 5)
      .map(i => i.workItemId);
    expect(fixTaskIds).toContain('fix-1');
    expect(fixTaskIds).not.toContain('fix-0');
  });

  it('should apply actionable fixes when final-parity-checker reports status needs-review', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          success: false,
          exitCode: 0,
          error: 'Agent reported status "needs-review"',
          extensions: {
            outputParsed: true,
            structuredStatus: 'needs-review',
            failureKind: 'review-required',
            structuredOutput: {
              status: 'needs-review',
              outputFiles: [],
              fixes: [{
                description: 'Missing type: module in package.json',
                details: 'Set "type": "module".',
                sourceFile: 'src/main.py',
                targetFile: 'target/package.json',
                sourceLocation: 'main.py:1',
              }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        touchPhase5FixTarget(env.ctx.config.target.outputPath, 'package.json');
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);

    const result = await runFinalParityIteration(env.flowCtx);

    expect(result).toEqual({ detected: 1, applied: 1, failed: 0, remaining: 1 });
    expect(env.mockLauncher.invocations.filter(i => i.agent === 'parity-failure-resolver' && i.phase === 5)).toHaveLength(1);
  });

  it('should still fail when final-parity-checker reports needs-review with no actionable fixes', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          success: false,
          exitCode: 0,
          error: 'Agent reported status "needs-review"',
          extensions: {
            outputParsed: true,
            structuredStatus: 'needs-review',
            failureKind: 'review-required',
            structuredOutput: {
              status: 'needs-review',
              outputFiles: [],
              fixes: [],
              coverage: makeScopeCoverage(inv.workItemId),
            },
          },
        };
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);

    await expect(runFinalParityIteration(env.flowCtx)).rejects.toThrow(/Phase 5.*failed/);
  });

  it('should run format/build/lint/test gates and refresh targetIndexer after applying fixes', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              fixes: [{ description: 'Fix bug', sourceFile: 'src/a.py', targetFile: 'src/a.ts' }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        touchPhase5FixTarget(env.ctx.config.target.outputPath, 'src/a.ts');
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        formatCommand: 'npm run format',
        buildCommand: 'npm run build',
        lintCommand: 'npm run lint',
        testCommand: 'npm test',
      },
    });
    const updateForFiles = vi.fn().mockResolvedValue(undefined);
    env.ctx.targetIndexer = { updateForFiles, invalidate: vi.fn() } as any;

    const ranCommands: string[] = [];
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      ranCommands.push((args ?? []).join(' '));
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runFinalParityIteration(env.flowCtx);
      expect(result).toEqual({ detected: 1, applied: 1, failed: 0, remaining: 1 });
      expect(ranCommands.some(c => c.includes('format'))).toBe(true);
      expect(ranCommands.some(c => c.includes('build'))).toBe(true);
      expect(ranCommands.some(c => c.includes('lint'))).toBe(true);
      expect(ranCommands.some(c => c.includes('test'))).toBe(true);
      expect(updateForFiles).toHaveBeenCalledTimes(1);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should roll back Phase 5 candidate when build/lint/test gate fails after fixes', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              fixes: [{ description: 'Fix bug', sourceFile: 'src/a.py', targetFile: 'src/a.ts' }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.workItemId.startsWith('fix-')) {
        mkdirSync(join(env.ctx.config.target.outputPath, 'src'), { recursive: true });
        writeFileSync(join(env.ctx.config.target.outputPath, 'src', 'a.ts'), 'broken fix\n');
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
      },
    });
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 1, stdout: '', stderr: 'compile error', killed: false, duration: 0,
    });

    try {
      await expect(runFinalParityIteration(env.flowCtx)).rejects.toThrow(/Phase 5 build gate failed/);
      expect(await env.ctx.targetChanges.has('phase-5-final-parity-fixes')).toBe(false);
      expect(await fileExists(join(env.ctx.config.target.outputPath, 'src', 'a.ts'))).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should take fast path when compilation-units.json has a single unit', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: { fixes: [], coverage: makeScopeCoverage(inv.workItemId) },
          },
        };
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
      { id: 'main', name: 'Main', targetPath: '.', sourceFiles: ['src/main.py'], dependsOn: [] },
    ]));

    const result = await runFinalParityIteration(env.flowCtx);
    expect(result).toEqual({ detected: 0, applied: 0, failed: 0, remaining: 0 });
    const checkerInvs = env.mockLauncher.invocations.filter(i => i.agent === 'final-parity-checker');
    expect(checkerInvs).toHaveLength(1);
    expect(checkerInvs[0]!.workItemId).toBe('');
  });

  it('should chunk final-parity-checker per compilation unit and deduplicate fixes across units', async () => {
    const seenContexts: Array<{ workItemId: string; context: Record<string, unknown> }> = [];
    const baseLauncher = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        if (inv.workItemId === 'core') {
          return {
            tokenUsage: { input: 100, output: 50 },
            extensions: {
              outputParsed: true,
              structuredOutput: {
                fixes: [
                  {
                    description: 'Shared boundary mismatch',
                    sourceFile: 'src/shared.py',
                    targetFile: 'crates/core/src/shared.rs',
                    sourceLocation: 'src/shared.py:10-20',
                  },
                  {
                    description: 'Core error handling gap',
                    sourceFile: 'src/core.py',
                    targetFile: 'crates/core/src/core.rs',
                    sourceLocation: 'src/core.py:5-12',
                  },
                ],
                coverage: makeScopeCoverage('core', true),
              },
            },
          };
        }
        if (inv.workItemId === 'workspace') {
          return {
            tokenUsage: { input: 30, output: 15 },
            extensions: {
              outputParsed: true,
              structuredOutput: {
                fixes: [],
                coverage: makeScopeCoverage('workspace'),
              },
            },
          };
        }
        return {
          tokenUsage: { input: 120, output: 60 },
          extensions: {
            outputParsed: true,
            structuredOutput: {
              fixes: [
                // Duplicate of core's fix (same sourceFile:targetFile:sourceLocation:description)
                {
                  description: 'Shared boundary mismatch',
                  sourceFile: 'src/shared.py',
                  targetFile: 'crates/core/src/shared.rs',
                  sourceLocation: 'src/shared.py:10-20',
                },
                {
                  description: 'App CLI flag missing',
                  sourceFile: 'src/app.py',
                  targetFile: 'crates/app/src/main.rs',
                  sourceLocation: 'src/app.py:42',
                },
              ],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        touchPhase5FixTarget(env.ctx.config.target.outputPath, `crates/${inv.workItemId}.rs`);
      }
      return { tokenUsage: { input: 50, output: 25 } };
    });
    const launcherFn = async (inv: Parameters<typeof baseLauncher>[0]) => {
      if (inv.agent === 'final-parity-checker') {
        const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as Record<string, unknown>;
        seenContexts.push({ workItemId: inv.workItemId, context: ctxJson });
      }
      return baseLauncher(inv);
    };
    env = await setupFlowTestWithTasks(launcherFn);
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
      { id: 'core', name: 'Core Library', targetPath: 'crates/core', sourceFiles: ['src/core.py', 'src/shared.py'], dependsOn: [] },
      { id: 'app', name: 'App Binary', targetPath: 'crates/app', sourceFiles: ['src/app.py'], dependsOn: ['core'] },
    ]));

    const result = await runFinalParityIteration(env.flowCtx);

    // 4 raw fixes across 2 units + workspace -> 3 unique fixes after deduplication
    expect(result).toEqual({ detected: 3, applied: 3, failed: 0, remaining: 3 });
    expect(env.ctx.peakConcurrency).toBeGreaterThanOrEqual(1);

    const checkerInvs = env.mockLauncher.invocations.filter(i => i.agent === 'final-parity-checker');
    expect(checkerInvs).toHaveLength(3);
    expect(checkerInvs.map(i => i.workItemId).sort()).toEqual(['app', 'core', 'workspace']);

    const coreCtx = seenContexts.find(c => c.workItemId === 'core')!.context;
    expect((coreCtx.payload as Record<string, unknown>).scope).toEqual(expect.objectContaining({
      scopeId: 'core',
      kind: 'unit',
      unitId: 'core',
      unitName: 'Core Library',
      targetPath: 'crates/core',
      sourceFiles: ['src/core.py', 'src/shared.py'],
    }));
    expect(coreCtx.inputFiles).not.toContain(env.ctx.config.source.path);
    expect(coreCtx.inputFiles).not.toContain(env.ctx.config.target.outputPath);

    // Exactly 3 parity-failure-resolver invocations for the 3 deduplicated fixes
    const fixInvs = env.mockLauncher.invocations.filter(i => i.agent === 'parity-failure-resolver' && i.phase === 5);
    expect(fixInvs).toHaveLength(3);
    // Tokens recorded for all 3 checkers (150 + 180 + 45) and all 3 fixes (3 * 75 = 225)
    expect(env.ctx.tokenTracker.getTotal()).toBe(600);
  });

  it('should fail Phase 5 if any scoped unit parity checker fails', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        if (inv.workItemId === 'app') {
          return { success: false, exitCode: 1, error: 'checker crashed', tokenUsage: { input: 40, output: 10 } };
        }
        return {
          tokenUsage: { input: 60, output: 20 },
          extensions: {
            outputParsed: true,
            structuredOutput: { fixes: [], coverage: makeScopeCoverage(inv.workItemId) },
          },
        };
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.py'], dependsOn: [] },
      { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.py'], dependsOn: ['core'] },
    ]));

    await expect(runFinalParityIteration(env.flowCtx)).rejects.toThrow(/unit app: checker crashed/);
    // Tokens from completed checkers + failing checker recorded
    expect(env.ctx.tokenTracker.getTotal()).toBeGreaterThanOrEqual(130);
  });

  it('should fail Phase 5 if a scoped unit parity checker omits structured fixes', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        if (inv.workItemId === 'app') {
          return { extensions: { outputParsed: false, structuredOutput: undefined } };
        }
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: { fixes: [], coverage: makeScopeCoverage(inv.workItemId) },
          },
        };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn);
    vi.spyOn(env.ctx.launcher, 'launchAgent').mockImplementation(launcherFn);
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.py'], dependsOn: [] },
      { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.py'], dependsOn: ['core'] },
    ]));

    await expect(runFinalParityIteration(env.flowCtx)).rejects.toThrow(/No structured output with fixes array for unit app/);
  });

  it('triggers a single SCIP rebuild at Phase 5 entry when target index is not SCIP-fresh and skips when already fresh', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: { fixes: [], coverage: makeScopeCoverage(inv.workItemId) },
          },
        };
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      kb: { execution: { allowSubprocessExecution: true } },
    });

    const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const indexer = new TargetIndexer(
      env.ctx.paths.kbTargetDbFile,
      env.ctx.config.target.outputPath,
      env.logger,
      vi.fn().mockResolvedValue(builder),
      { execution: { allowSubprocessExecution: true } },
    );
    const rebuildSpy = vi.spyOn(indexer, 'rebuildWithScip');
    env.ctx.targetIndexer = indexer;

    // First Phase 5 check: not SCIP-fresh -> triggers rebuildWithScip() once
    await runFinalParityCheck(env.flowCtx);
    expect(rebuildSpy).toHaveBeenCalledTimes(1);
    expect(indexer.isScipFresh).toBe(true);

    // Second check with no intervening changes -> already SCIP-fresh -> skipped
    await runFinalParityCheck(env.flowCtx);
    expect(rebuildSpy).toHaveBeenCalledTimes(1);
  });

  it('indexes actual accepted diff paths in Phase 5 fix batches', async () => {
    const baseLauncher = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              fixes: [{ description: 'Fix auth helper', sourceFile: 'src/auth.py', targetFile: 'src/auth.ts' }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      return {};
    });
    const launcherFn = async (inv: Parameters<typeof baseLauncher>[0]) => {
      if (inv.agent === 'parity-failure-resolver') {
        const outDir = env.ctx.config.target.outputPath;
        await mkdir(join(outDir, 'src'), { recursive: true });
        await writeFile(join(outDir, 'src/auth.ts'), 'export const fixed = true;\n');
        await writeFile(join(outDir, 'src/auth-helper.ts'), 'export const helper = true;\n');
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn);
    const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const indexer = new TargetIndexer(
      env.ctx.paths.kbTargetDbFile,
      env.ctx.config.target.outputPath,
      env.logger,
      vi.fn().mockResolvedValue(builder),
    );
    const updateSpy = vi.spyOn(indexer, 'updateForFiles');
    env.ctx.targetIndexer = indexer;

    await runFinalParityIteration(env.flowCtx);

    expect(updateSpy).toHaveBeenCalledTimes(1);
    const outRoot = env.ctx.config.target.outputPath;
    expect(updateSpy.mock.calls[0]![0]!.sort()).toEqual([
      resolve(outRoot, 'src/auth-helper.ts'),
      resolve(outRoot, 'src/auth.ts'),
    ].sort());
  });

  it('retries final-parity-checker on transient rate-limit/transport errors and retries code-migrator fixes on transient and logical failures', async () => {
    let checkerAttempts = 0;
    let fixAttempts = 0;
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        checkerAttempts++;
        if (checkerAttempts === 1) {
          return {
            success: false,
            exitCode: 1,
            error: '429 rate limit exceeded',
            extensions: { failureKind: 'rate-limit' },
          };
        }
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              fixes: [{ description: 'Fix edge case', sourceFile: 'src/a.py', targetFile: 'src/a.ts' }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        fixAttempts++;
        if (fixAttempts === 1) {
          return {
            success: false,
            exitCode: 1,
            error: 'HTTP/2 GOAWAY transport reset',
            extensions: { failureKind: 'transport' },
          };
        }
        if (fixAttempts === 2) {
          return {
            success: false,
            exitCode: 1,
            error: 'Logical patch conflict',
            extensions: { failureKind: 'process' },
          };
        }
        touchPhase5FixTarget(env.ctx.config.target.outputPath, 'src/a.ts');
        return {};
      }
      return {};
    });

    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      agent: {
        retryEscalation: { model: 'claude-opus-5.5', onAttempt: 2 },
        rateLimitBackoff: {
          initialDelayMs: 0,
          maxDelayMs: 0,
          backoffMultiplier: 2,
          maxRetries: 3,
        },
      },
      execution: {
        maxRetriesPerTask: 3,
      },
    });

    const result = await runFinalParityIteration(env.flowCtx);
    expect(result).toEqual({ detected: 1, applied: 1, failed: 0, remaining: 1 });
    expect(checkerAttempts).toBe(2);
    expect(fixAttempts).toBe(3);

    const fixInvs = env.mockLauncher.invocations.filter(i => i.agent === 'parity-failure-resolver' && i.phase === 5);
    expect(fixInvs).toHaveLength(3);
    expect(fixInvs[2]?.modelOverride).toBe('claude-opus-5.5');
  });

  it('recovers post-fix verification gate failures via runCommandWithRecovery before committing the Phase 5 batch', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              fixes: [{ description: 'Fix bug', sourceFile: 'src/a.py', targetFile: 'src/a.ts' }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5 && inv.workItemId === 'fix-0') {
        mkdirSync(join(env.ctx.config.target.outputPath, 'src'), { recursive: true });
        writeFileSync(join(env.ctx.config.target.outputPath, 'src', 'a.ts'), 'export const fixed = 1;\n');
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
        testCommand: 'npm test',
      },
      agent: {
        rateLimitBackoff: {
          initialDelayMs: 0,
          maxDelayMs: 0,
          backoffMultiplier: 2,
          maxRetries: 2,
        },
      },
      execution: {
        maxRetriesPerTask: 2,
      },
    });

    let testRuns = 0;
    let buildRuns = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmdStr = (args ?? []).join(' ');
      if (cmdStr.includes('build')) {
        buildRuns++;
        return { exitCode: 0, stdout: 'built', stderr: '', killed: false, duration: 0 };
      }
      testRuns++;
      // Initial test fails; recovery after parity-failure-resolver succeeds; post-recovery re-verify succeeds
      if (testRuns === 1) {
        return { exitCode: 1, stdout: '', stderr: 'AssertionError in a.test.ts', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'tests passed', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runFinalParityIteration(env.flowCtx);
      expect(result).toEqual({ detected: 1, applied: 1, failed: 0, remaining: 1 });
      // Recovery invoked parity-failure-resolver for gate recovery in Phase 5
      const resolvers = env.mockLauncher.invocations.filter(
        i => i.agent === 'parity-failure-resolver' && i.phase === 5 && i.workItemId.startsWith('phase-5-fix-group'),
      );
      expect(resolvers).toHaveLength(1);
      // Build ran initially AND re-verified after test recovery
      expect(buildRuns).toBe(2);
      expect(testRuns).toBe(3);
      // Fix file persisted after accepted transaction
      expect(await fileExists(join(env.ctx.config.target.outputPath, 'src', 'a.ts'))).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('executes chunked unit final-parity-checker steps concurrently (peakConcurrency >= 2)', async () => {
    let entered = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>(resolve => { releaseBarrier = resolve; });

    const baseLauncher = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: { fixes: [], coverage: makeScopeCoverage(inv.workItemId) },
          },
        };
      }
      return {};
    });
    const launcherFn = async (inv: Parameters<typeof baseLauncher>[0]) => {
      if (inv.agent === 'final-parity-checker') {
        entered++;
        if (entered === 2) releaseBarrier();
        await Promise.race([
          barrier,
          new Promise<void>(resolve => setTimeout(resolve, 1000)),
        ]);
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      execution: { maxParallelAgents: 4 },
    });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.py'], dependsOn: [] },
      { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.py'], dependsOn: ['core'] },
    ]));

    const result = await runFinalParityCheck(env.flowCtx);
    expect(result.fixCount).toBe(0);
    expect(env.ctx.peakConcurrency).toBeGreaterThanOrEqual(2);
  });

  it('retries final-parity-checker once on structured-output parse failure and rebuilds targetIndexer via tree-sitter fallback when SCIP is disabled', async () => {
    let checkerCalls = 0;
    const rawLauncher = async (inv: Parameters<Parameters<typeof setupFlowTest>[0]>[0]) => {
      if (inv.agent === 'final-parity-checker') {
        checkerCalls++;
        if (checkerCalls === 1) {
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            success: false,
            exitCode: 0,
            error: 'malformed JSON in aamf-json block',
            extensions: {
              outputParsed: false,
              failureKind: 'structured-output',
              structuredOutput: undefined,
            },
          });
        }
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [],
              coverage: makeScopeCoverage(inv.workItemId),
            },
          },
        });
      }
      return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
    };
    env = await setupFlowTest(rawLauncher, {
      kb: { execution: { allowSubprocessExecution: false } },
    });
    vi.spyOn(env.ctx.launcher, 'launchAgent').mockImplementation(rawLauncher);
    const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const indexer = new TargetIndexer(
      env.ctx.paths.kbTargetDbFile,
      env.ctx.config.target.outputPath,
      env.logger,
      vi.fn().mockResolvedValue(builder),
      { execution: { allowSubprocessExecution: false } },
    );
    const buildSpy = vi.spyOn(indexer, 'build');
    env.ctx.targetIndexer = indexer;

    const result = await runFinalParityCheck(env.flowCtx);
    expect(result.fixCount).toBe(0);
    expect(checkerCalls).toBe(2);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(indexer.isBuilt).toBe(true);
  });

  it('forwards fix details, locations, and resolved sourceFile to parity-failure-resolver and syncs Rust modules before verification gates', async () => {
    const capturedContexts: Array<Record<string, unknown>> = [];
    const baseLauncher = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              fixes: [{
                description: 'Wire prepared dictionary into encoder',
                details: 'CompressionDictionary::new panics and encode.rs rejects registered dictionaries.',
                sourceFile: 'lib/compress/zstd_compress.c',
                targetFile: 'crates/codec/src/dictionary.rs',
                sourceLocation: 'lib/compress/zstd_compress.c:5551-5600',
                targetLocation: 'crates/codec/src/dictionary.rs:25-48',
              }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      return {};
    });
    const launcherFn = async (inv: Parameters<typeof baseLauncher>[0]) => {
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as Record<string, unknown>;
        capturedContexts.push(ctxJson);
        const crateSrc = join(env.ctx.config.target.outputPath, 'crates', 'codec', 'src');
        await mkdir(crateSrc, { recursive: true });
        await writeFile(join(env.ctx.config.target.outputPath, 'crates', 'codec', 'Cargo.toml'), '[package]\nname = "codec"\nversion = "0.1.0"\n');
        await writeFile(join(crateSrc, 'lib.rs'), 'pub mod existing;\n');
        await writeFile(join(crateSrc, 'dictionary.rs'), 'pub struct CompressionDictionary;\n');
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      target: {
        language: 'rust',
        outputPath: '/tmp/target',
        buildCommand: 'cargo build',
      },
    });
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });

    try {
      await runFinalParityIteration(env.flowCtx);
      expect(capturedContexts).toHaveLength(1);
      const payload = capturedContexts[0]!.payload as {
        sourceFiles: string[];
        taskScope: { description: string };
        remediationContext: { parityIssues: Array<Record<string, unknown>> };
      };
      expect(payload.sourceFiles).toEqual([resolve(env.ctx.config.source.path, 'lib/compress/zstd_compress.c')]);
      expect(payload.taskScope.description).toContain('CompressionDictionary::new panics');
      expect(payload.taskScope.description).toContain('lib/compress/zstd_compress.c:5551-5600');
      expect(payload.taskScope.description).toContain('crates/codec/src/dictionary.rs:25-48');
      expect(payload.remediationContext.parityIssues).toEqual([
        expect.objectContaining({
          description: 'Wire prepared dictionary into encoder',
          details: 'CompressionDictionary::new panics and encode.rs rejects registered dictionaries.',
          sourceLocation: 'lib/compress/zstd_compress.c:5551-5600',
          targetLocation: 'crates/codec/src/dictionary.rs:25-48',
        }),
      ]);

      const libRs = await readFile(join(env.ctx.config.target.outputPath, 'crates', 'codec', 'src', 'lib.rs'), 'utf-8');
      expect(libRs).toContain('mod dictionary;');
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('does not re-declare pre-existing excluded Rust modules when a Phase 5 fix intentionally removes them', async () => {
    const baseLauncher = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              fixes: [{
                description: 'Exclude legacy v01 module from crate root',
                details: 'Remove pub mod v01 while retaining v01.rs on disk.',
                sourceFile: 'lib/legacy/legacy.h',
                targetFile: 'crates/legacy/src/lib.rs',
                sourceLocation: 'lib/legacy/legacy.h:1-10',
                targetLocation: 'crates/legacy/src/lib.rs:1-2',
              }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      return {};
    });
    const launcherFn = async (inv: Parameters<typeof baseLauncher>[0]) => {
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        const crateSrc = join(env.ctx.config.target.outputPath, 'crates', 'legacy', 'src');
        // Resolver intentionally removes `pub mod v01;` while keeping `v01.rs` on disk
        await writeFile(join(crateSrc, 'lib.rs'), 'pub mod v05;\n');
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      target: {
        language: 'rust',
        outputPath: '/tmp/target',
        buildCommand: 'cargo build',
      },
    });
    // Pre-populate baseline crate BEFORE Phase 5 transaction starts
    const crateRoot = join(env.ctx.config.target.outputPath, 'crates', 'legacy');
    const crateSrc = join(crateRoot, 'src');
    await mkdir(crateSrc, { recursive: true });
    await writeFile(join(crateRoot, 'Cargo.toml'), '[package]\nname = "legacy"\nversion = "0.1.0"\n');
    await writeFile(join(crateSrc, 'lib.rs'), 'pub mod v01;\npub mod v05;\n');
    await writeFile(join(crateSrc, 'v01.rs'), 'pub fn legacy_v01() {}\n');
    await writeFile(join(crateSrc, 'v05.rs'), 'pub fn legacy_v05() {}\n');
    await commitBaselineTargetFiles(env);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });

    try {
      await runFinalParityIteration(env.flowCtx);
      const libRs = await readFile(join(crateSrc, 'lib.rs'), 'utf-8');
      expect(libRs).toBe('pub mod v05;\n');
      expect(libRs).not.toContain('v01');
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('re-runs deterministic verification gates even when both build (idx 0) and test (idx 1) required recovery', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              fixes: [{ description: 'Fix bug', sourceFile: 'src/a.py', targetFile: 'src/a.ts' }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        touchPhase5FixTarget(env.ctx.config.target.outputPath, 'src/a.ts');
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
        testCommand: 'npm test',
      },
      execution: {
        maxRetriesPerTask: 2,
      },
      agent: {
        rateLimitBackoff: {
          initialDelayMs: 0,
          maxDelayMs: 0,
          backoffMultiplier: 2,
          maxRetries: 2,
        },
      },
    });

    let buildRuns = 0;
    let testRuns = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmdStr = (args ?? []).join(' ');
      if (cmdStr.includes('build')) {
        buildRuns++;
        // Initial build fails (idx 0), recovery passes (run 2), final regression re-check passes (run 3)
        if (buildRuns === 1) {
          return { exitCode: 1, stdout: '', stderr: 'tsc error', killed: false, duration: 0 };
        }
        return { exitCode: 0, stdout: 'built', stderr: '', killed: false, duration: 0 };
      }
      testRuns++;
      // Initial test fails (idx 1), recovery passes (run 2), final regression re-check passes (run 3)
      if (testRuns === 1) {
        return { exitCode: 1, stdout: '', stderr: 'test error', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'tested', stderr: '', killed: false, duration: 0 };
    });

    try {
      await runFinalParityIteration(env.flowCtx);
      // Previously buildRuns stayed at 2 because passedBeforeRecovery was 0 after build recovered.
      expect(buildRuns).toBe(3);
      expect(testRuns).toBe(3);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('halts Phase 5 immediately with BudgetExceededError when tokenBudget is exhausted', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return { extensions: { outputParsed: true, structuredOutput: { fixes: [] } } };
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      execution: { tokenBudget: 100 },
    });
    env.ctx.tokenTracker.record('code-migrator', 4, 150);

    await expect(runFinalParityCheck(env.flowCtx)).rejects.toThrow(/Token budget exceeded/);
    expect(env.mockLauncher.invocations).toHaveLength(0);
  });

  it('treats minor fixes as non-blocking advisories, merges exact targetLocation duplicates, and forwards scopeReduced resolutions to subsequent checks', async () => {
    const checkerPayloads: Array<Record<string, unknown>> = [];
    let iter = 0;
    const baseLauncher = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        if (iter === 0) {
          return {
            extensions: {
              outputParsed: true,
              structuredOutput: {
                status: 'completed',
                fixes: [
                  {
                    severity: 'minor',
                    description: 'Omitted debug log line',
                    details: 'Optional debug tracing.',
                    sourceFile: 'src/a.c',
                    targetFile: 'crates/core/src/a.rs',
                    sourceLocation: 'src/a.c:10',
                  },
                  {
                    severity: 'major',
                    description: 'Stubbed dictionary constructor',
                    details: 'Constructor panics.',
                    sourceFile: 'src/compress.c',
                    targetFile: 'crates/codec/src/dict.rs',
                    sourceLocation: 'src/compress.c:100',
                    targetLocation: 'crates/codec/src/dict.rs:25-48',
                  },
                  {
                    severity: 'critical',
                    description: 'Prepared dictionary blocked for training',
                    details: 'Training optimizer also blocked.',
                    sourceFile: 'src/train.c',
                    targetFile: 'crates/codec/src/dict.rs',
                    sourceLocation: 'src/train.c:50',
                    targetLocation: 'crates/codec/src/dict.rs:25-48',
                  },
                  {
                    severity: 'major',
                    description: 'Raw async signal handler',
                    details: 'Cannot install raw POSIX signal trap in safe language.',
                    sourceFile: 'src/cli.c',
                    targetFile: 'crates/app/src/cli.rs',
                    sourceLocation: 'src/cli.c:20',
                    targetLocation: 'crates/app/src/cli.rs:10-20',
                  },
                ],
                coverage: makeScopeCoverage(inv.workItemId, true),
              },
            },
          };
        }
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [{
                severity: 'minor',
                description: 'Style nit only',
                details: 'Non-blocking nit.',
                sourceFile: 'src/a.c',
                targetFile: 'crates/core/src/a.rs',
                sourceLocation: 'src/a.c:12',
              }],
              coverage: makeScopeCoverage(inv.workItemId, false),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        if (inv.workItemId === 'fix-1') {
          return {
            extensions: {
              outputParsed: true,
              structuredOutput: {
                status: 'completed',
                outputFiles: [],
                failureType: 'parity',
                strategyApplied: 'Adjudicated constraint boundary',
                attempts: 1,
                scopeReduced: true,
                notes: 'Raw async signal traps are forbidden by no-FFI policy; Drop cleanup is verified.',
              },
            },
          };
        }
        touchPhase5FixTarget(env.ctx.config.target.outputPath, 'crates/codec/src/dict.rs');
      }
      return {};
    });
    const launcherFn = async (inv: Parameters<typeof baseLauncher>[0]) => {
      if (inv.agent === 'final-parity-checker') {
        const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as Record<string, unknown>;
        checkerPayloads.push((ctxJson.payload as Record<string, unknown>) ?? {});
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn);
    // Iteration 1: 4 raw fixes -> 1 minor advisory + 2 merged blocking fixes (dict.rs merged + cli.rs)
    const first = await runFinalParityIteration(env.flowCtx);
    expect(first).toEqual({ detected: 2, applied: 2, failed: 0, remaining: 2 });

    const advisories = JSON.parse(
      await readFile(join(env.ctx.paths.artifactsPlanningDir, 'final-parity-advisories.json'), 'utf-8'),
    ) as Array<{ description: string }>;
    expect(advisories.map(a => a.description)).toEqual(['Omitted debug log line']);

    const history = JSON.parse(
      await readFile(join(env.ctx.paths.artifactsPlanningDir, 'final-parity-history.json'), 'utf-8'),
    ) as Array<{ description: string; scopeReduced: boolean }>;
    expect(history).toEqual(expect.arrayContaining([
      expect.objectContaining({ description: 'Raw async signal handler', scopeReduced: true }),
    ]));

    // Iteration 2: receives priorResolutions and converges cleanly with only a minor finding
    iter = 1;
    const second = await runFinalParityCheck({
      ...env.flowCtx,
      executionPath: [...env.flowCtx.executionPath, 'iteration-2'],
    });
    expect(second.fixCount).toBe(0);
    expect(checkerPayloads[1]?.priorResolutions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ description: 'Raw async signal handler', scopeReduced: true }),
      ]),
    );
  });

  it('deduplicates cross-unit overlapping target line ranges and forwards multi-file targetFiles to parity-failure-resolver', async () => {
    const resolverContexts: Array<Record<string, unknown>> = [];
    const baseLauncher = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [
                {
                  severity: 'major',
                  description: 'Wire prepared dictionary into encoder',
                  details: 'Codec reports panic on prepared dictionary.',
                  sourceFile: 'src/codec.c',
                  targetFile: 'crates/codec/src/encode.rs',
                  targetFiles: ['crates/codec/src/dict.rs'],
                  sourceLocation: 'src/codec.c:100-120',
                  targetLocation: 'crates/codec/src/encode.rs:4079-4085',
                },
                {
                  severity: 'critical',
                  description: 'Trainer blocked by prepared dictionary stub',
                  details: 'Trainer reports overlapping line range for the same stub.',
                  sourceFile: 'src/trainer.c',
                  targetFile: 'crates/codec/src/encode.rs',
                  targetFiles: ['crates/codec/src/lib.rs'],
                  sourceLocation: 'src/trainer.c:50-70',
                  targetLocation: 'crates/codec/src/encode.rs:4076-4085',
                },
              ],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        touchPhase5FixTarget(env.ctx.config.target.outputPath, 'crates/codec/src/encode.rs');
      }
      return {};
    });

    const launcherFn = async (inv: Parameters<typeof baseLauncher>[0]) => {
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as Record<string, unknown>;
        resolverContexts.push((ctxJson.payload as Record<string, unknown>) ?? {});
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTestWithTasks(launcherFn);
    const result = await runFinalParityIteration(env.flowCtx);

    // Both overlapping cross-unit fixes targeting dict.rs merge into a single fix carrying all targetFiles
    expect(result).toEqual({ detected: 1, applied: 1, failed: 0, remaining: 1 });
    expect(resolverContexts).toHaveLength(1);
    const resolvedTargets = resolverContexts[0]?.targetFiles as string[];
    expect(resolvedTargets).toEqual(expect.arrayContaining([
      resolve(env.ctx.config.target.outputPath, 'crates/codec/src/dict.rs'),
      resolve(env.ctx.config.target.outputPath, 'crates/codec/src/encode.rs'),
      resolve(env.ctx.config.target.outputPath, 'crates/codec/src/lib.rs'),
    ]));
  });
});

describe('noFixesNeeded', () => {
  it('should return true when last check had zero fixes', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);
    (env.flowCtx as any).getStepOutput = () => ({ fixCount: 0, fixesPath: '/tmp/fixes.json' });
    expect(noFixesNeeded(env.flowCtx)).toBe(true);
  });

  it('should return false when last check had fixes', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);
    (env.flowCtx as any).getStepOutput = () => ({ fixCount: 3, fixesPath: '/tmp/fixes.json' });
    expect(noFixesNeeded(env.flowCtx)).toBe(false);
  });

  it('should return false when no step output exists (first call)', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);
    (env.flowCtx as any).getStepOutput = () => null;
    expect(noFixesNeeded(env.flowCtx)).toBe(false);
  });
});

describe('Phase 5 iteration-scoped output, fix-round cap, and crash-safe history persistence', () => {
  function mockFlowCtx(
    base: FlowTestEnv['flowCtx'],
    overrides: {
      executionPath: readonly string[];
      stepOutput?: unknown;
      executionOutputs?: Record<string, unknown>;
    },
  ): FlowTestEnv['flowCtx'] {
    const execMap = overrides.executionOutputs ?? {};
    return {
      ...base,
      executionPath: overrides.executionPath,
      executionOutputs: execMap,
      getStepOutput: <T = unknown>() => overrides.stepOutput as T | undefined,
      getExecutionOutput: <T = unknown>(id: string) => execMap[id] as T | undefined,
    };
  }

  it('reads current iteration execution output without falling back to stale earlier iteration output', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      pipeline: { finalParity: { maxIterations: 1 } },
    });

    const staleIter1 = { fixCount: 2, fixesPath: '/tmp/fixes.json' };
    const iter2Clean = { fixCount: 0, fixesPath: '/tmp/fixes.json' };

    // Iteration 2 with missing iteration-2 execution output must NOT read stale iteration-1 step output
    const missingIter2Ctx = mockFlowCtx(env.flowCtx, {
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-2', 'final-parity-fix-gate'],
      stepOutput: staleIter1,
      executionOutputs: {
        'aamf-migration/final-parity-loop/iteration-1/final-parity-check': staleIter1,
      },
    });
    expect(readFinalParityCheckOutput(missingIter2Ctx)).toBeUndefined();
    expect(noFixesNeeded(missingIter2Ctx)).toBe(false);
    expect(hasFinalParityFixes(missingIter2Ctx)).toBe(false);

    // Iteration 2 with fresh iteration-2 execution output reads iteration-2 rather than stale step output
    const freshIter2Ctx = mockFlowCtx(env.flowCtx, {
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-2', 'final-parity-fix-gate'],
      stepOutput: staleIter1,
      executionOutputs: {
        'aamf-migration/final-parity-loop/iteration-1/final-parity-check': staleIter1,
        'aamf-migration/final-parity-loop/iteration-2/final-parity-check': iter2Clean,
      },
    });
    expect(readFinalParityCheckOutput(freshIter2Ctx)).toEqual(iter2Clean);
    expect(noFixesNeeded(freshIter2Ctx)).toBe(true);

    // Post-loop context (no iteration-K segment) falls back cleanly to getStepOutput
    const postLoopCtx = mockFlowCtx(env.flowCtx, {
      executionPath: ['aamf-migration', 'final-parity-convergence-gate'],
      stepOutput: iter2Clean,
    });
    expect(readFinalParityCheckOutput(postLoopCtx)).toEqual(iter2Clean);
  });

  it('caps hasFinalParityFixes after maxFixRounds while allowing unlimited rounds when finalParityMaxIterations=0', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      pipeline: { finalParity: { maxIterations: 0 } },
    });
    expect(resolveFinalParityLoopMaxIterations(0)).toBe(Infinity);
    expect(resolveFinalParityLoopMaxIterations(1)).toBe(2);
    expect(resolveFinalParityLoopMaxIterations(undefined)).toBe(4);
    expect(extractIterationNumber(['aamf-migration', 'final-parity-loop', 'iteration-10', 'final-parity-fix-gate'])).toBe(10);
    expect(extractIterationNumber(['aamf-migration', 'final-parity-convergence-gate'])).toBeUndefined();

    const iter10Ctx = mockFlowCtx(env.flowCtx, {
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-10', 'final-parity-fix-gate'],
      executionOutputs: {
        'aamf-migration/final-parity-loop/iteration-10/final-parity-check': { fixCount: 1, fixesPath: '/tmp/fixes.json' },
      },
    });
    expect(hasFinalParityFixes(iter10Ctx)).toBe(true);

    env.ctx.config.pipeline.finalParity.maxIterations = 2;
    expect(hasFinalParityFixes(mockFlowCtx(env.flowCtx, {
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-2', 'final-parity-fix-gate'],
      executionOutputs: {
        'aamf-migration/final-parity-loop/iteration-2/final-parity-check': { fixCount: 1, fixesPath: '/tmp/fixes.json' },
      },
    }))).toBe(true);
    expect(hasFinalParityFixes(mockFlowCtx(env.flowCtx, {
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-3', 'final-parity-fix-gate'],
      executionOutputs: {
        'aamf-migration/final-parity-loop/iteration-3/final-parity-check': { fixCount: 1, fixesPath: '/tmp/fixes.json' },
      },
    }))).toBe(false);
  });

  it('persists final-parity-history.json before recordCompletedExecution and never pollutes it on rollback', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [{
                severity: 'major',
                description: 'Persist history before checkpoint completion',
                sourceFile: 'src/a.py',
                targetFile: 'src/a.ts',
                sourceLocation: 'src/a.py:1',
              }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        touchPhase5FixTarget(env.ctx.config.target.outputPath, 'src/a.ts');
      }
      return {};
    });

    env = await setupFlowTestWithTasks(launcherFn);
    const historyPath = finalParityHistoryArtifactPath(env.ctx);
    let historyExistedAtRecordCompleted = false;
    let historyContentsAtRecordCompleted: Array<{ description: string }> = [];
    const origRecord = env.checkpoint.recordCompletedExecution.bind(env.checkpoint);
    const recordSpy = vi.spyOn(env.checkpoint, 'recordCompletedExecution').mockImplementation(async (ref) => {
      historyExistedAtRecordCompleted = await fileExists(historyPath);
      if (historyExistedAtRecordCompleted) {
        historyContentsAtRecordCompleted = JSON.parse(await readFile(historyPath, 'utf-8'));
      }
      return origRecord(ref);
    });

    await runFinalParityIteration(env.flowCtx);
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(historyExistedAtRecordCompleted).toBe(true);
    expect(historyContentsAtRecordCompleted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ description: 'Persist history before checkpoint completion' }),
      ]),
    );
    await env.cleanup();

    // Now verify rollback on verification gate failure never writes history
    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
      },
    });
    const rollbackHistoryPath = finalParityHistoryArtifactPath(env.ctx);
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 1, stdout: '', stderr: 'compile error', killed: false, duration: 0,
    });
    try {
      await expect(runFinalParityIteration(env.flowCtx)).rejects.toThrow(/Phase 5 build gate failed/);
      expect(await fileExists(rollbackHistoryPath)).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });
});

// ─── Issue #347: Bounded Sharding, Evidence Coverage, Entry Gate, Frozen Plans & Stagnation ──

describe('Phase 5 bounded audit inventory, sharding & oversized handling', () => {
  it('subdivides a large single-unit repository into bounded shards plus workspace scope and persists inventory', async () => {
    const seenScopes: Array<{ workItemId: string; scope: Record<string, unknown> }> = [];
    const baseLauncher = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [],
              coverage: makeScopeCoverage(inv.workItemId),
            },
          },
        };
      }
      return {};
    });
    const launcherFn = async (inv: Parameters<typeof baseLauncher>[0]) => {
      if (inv.agent === 'final-parity-checker') {
        const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as Record<string, unknown>;
        seenScopes.push({
          workItemId: inv.workItemId,
          scope: ((ctxJson.payload as Record<string, unknown>)?.scope as Record<string, unknown>) ?? {},
        });
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTest(launcherFn, {
      source: {
        path: '/tmp/source',
        language: 'python',
        excludePatterns: ['excluded/**'],
        buildProfiles: [{ name: 'release', defines: ['NDEBUG'] }],
        nonCodeAssets: [{ path: 'fixtures/sample.bin', kind: 'fixture' }],
      },
    });
    // Point source.path at a real temp directory inside env.tempDir
    const realSourceDir = join(env.tempDir, 'real-source');
    env.ctx.config.source.path = realSourceDir;
    await mkdir(join(realSourceDir, 'mod_a'), { recursive: true });
    await mkdir(join(realSourceDir, 'mod_b'), { recursive: true });
    await mkdir(join(realSourceDir, 'excluded'), { recursive: true });
    await mkdir(env.ctx.config.target.outputPath, { recursive: true });
    await writeFile(join(realSourceDir, 'pyproject.toml'), '[project]\nname = "demo"\n');
    await writeFile(join(env.ctx.config.target.outputPath, 'package.json'), '{"name":"demo"}\n');
    await writeFile(join(realSourceDir, 'excluded', 'ignored.py'), 'x = 1\n'.repeat(50));

    // Create 5 real source files (exceeding custom maxSourceFilesPerShard: 2)
    const files = ['mod_a/a1.py', 'mod_a/a2.py', 'mod_a/a3.py', 'mod_b/b1.py', 'mod_b/b2.py'];
    for (const f of files) {
      await writeFile(join(realSourceDir, f), 'def f():\n    return 1\n'.repeat(10));
    }

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify([{ id: 'mono', name: 'Monolith', targetPath: '.', sourceFiles: files, dependsOn: [] }]),
    );
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'tasks-merged.json'),
      JSON.stringify([
        {
          id: 'task-a', name: 'Mod A', sourceFiles: ['mod_a/a1.py', 'mod_a/a2.py'],
          targetFiles: ['src/alpha/bundle.ts'], knowledgeBaseRef: 'kb/a.md',
          dependencies: [], complexity: 'simple', description: 'A', acceptanceCriteria: [], parityChecks: [],
        },
      ]),
    );

    const checkResult = await runFinalParityCheck(env.flowCtx, {
      maxSourceFilesPerShard: 2,
      maxLinesPerShard: 500,
    });
    expect(checkResult.fixCount).toBe(0);

    const inventoryPath = finalParityInventoryArtifactPath(env.ctx);
    expect(await fileExists(inventoryPath)).toBe(true);
    const inventory = JSON.parse(await readFile(inventoryPath, 'utf-8')) as {
      mode: string;
      rootManifests: string[];
      scopes: Array<{ scopeId: string; stepId: string; kind: string; sourceFiles: string[]; targetFiles: string[] }>;
    };

    expect(inventory.mode).toBe('sharded');
    expect(inventory.rootManifests).toEqual(expect.arrayContaining(['package.json', 'pyproject.toml']));
    // Never includes excluded files
    const allAuditedSources = inventory.scopes.flatMap(s => s.sourceFiles);
    expect(allAuditedSources).not.toContain('excluded/ignored.py');
    for (const f of files) {
      expect(allAuditedSources).toContain(f);
    }
    // Every shard obeys the file cap and there is a dedicated workspace scope
    const shardScopes = inventory.scopes.filter(s => s.kind === 'shard');
    expect(shardScopes.length).toBeGreaterThanOrEqual(3);
    for (const s of shardScopes) {
      expect(s.sourceFiles.length).toBeLessThanOrEqual(2);
      expect(s.stepId).toMatch(/^check-shard-/);
    }
    const workspaceScope = inventory.scopes.find(s => s.kind === 'workspace');
    expect(workspaceScope).toBeDefined();
    expect(workspaceScope!.stepId).toBe('check-workspace');
    // Non-1:1 target mapping from tasks-merged.json preserved on the shard containing mod_a/a1.py
    const modAShard = shardScopes.find(s => s.sourceFiles.includes('mod_a/a1.py'))!;
    expect(modAShard.targetFiles).toContain('src/alpha/bundle.ts');
    // Checker received both shard scopes and workspace scope
    expect(seenScopes.some(s => s.workItemId === 'workspace')).toBe(true);
    expect(seenScopes.some(s => s.workItemId.startsWith('shard-mono-'))).toBe(true);
  });

  it('subdivides an oversized file by task/symbol boundaries when valid, and fails closed when unsubdividable', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [],
              coverage: makeScopeCoverage(inv.workItemId),
            },
          },
        };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn);
    const realSourceDir = join(env.tempDir, 'oversized-src');
    env.ctx.config.source.path = realSourceDir;
    await mkdir(realSourceDir, { recursive: true });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });

    // Case 1: 120-line file with two 60-line symbols under maxLinesPerShard=80 -> validly subdivided
    await writeFile(join(realSourceDir, 'subdividable.py'), 'x = 1\n'.repeat(120));
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'tasks-merged.json'),
      JSON.stringify([{
        id: 'task-split',
        name: 'Split File',
        sourceFiles: ['subdividable.py'],
        targetFiles: ['src/subdividable.ts'],
        knowledgeBaseRef: 'kb/sub.md',
        dependencies: [],
        complexity: 'moderate',
        description: 'Split',
        acceptanceCriteria: [],
        parityChecks: [],
        lineRange: { start: 1, end: 120 },
        symbols: [
          { name: 'part_a', kind: 'function', file: 'subdividable.py', startLine: 1, endLine: 60 },
          { name: 'part_b', kind: 'function', file: 'subdividable.py', startLine: 61, endLine: 120 },
        ],
      }]),
    );

    const subdivInventory = await buildFinalParityAuditInventory(env.ctx, {
      maxSourceFilesPerShard: 5,
      maxLinesPerShard: 80,
    });
    expect(subdivInventory.oversizedItems).toHaveLength(0);
    expect(subdivInventory.mode).toBe('sharded');
    const shardScopes = subdivInventory.scopes.filter(s => s.kind === 'shard');
    expect(shardScopes).toHaveLength(2);
    expect(shardScopes[0]!.lineRanges).toEqual([
      expect.objectContaining({ sourceFile: 'subdividable.py', start: 1, end: 60 }),
    ]);
    expect(shardScopes[1]!.lineRanges).toEqual([
      expect.objectContaining({ sourceFile: 'subdividable.py', start: 61, end: 120 }),
    ]);

    // Case 2: Monolithic 200-line file with no valid subdivision under maxLinesPerShard=80 -> fails closed
    await writeFile(join(realSourceDir, 'monolith.py'), 'y = 2\n'.repeat(200));
    await expect(
      runFinalParityCheck(env.flowCtx, { maxSourceFilesPerShard: 5, maxLinesPerShard: 80 }),
    ).rejects.toThrow(/Oversized source item "monolith\.py"/);
  });
});

describe('Phase 5 fail-closed coverage accounting & target-tree OID invalidation', () => {
  it('fails closed when fixes is empty but coverage is missing, empty, or marks a required scope not-checked', async () => {
    // 1. Missing coverage array
    env = await setupFlowTestWithTasks(createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return { extensions: { outputParsed: true, structuredOutput: { status: 'completed', fixes: [] } } };
      }
      return {};
    }));
    await expect(runFinalParityCheck(env.flowCtx)).rejects.toThrow(/coverage array is missing/i);
    await env.cleanup();

    // 2. Empty coverage array
    env = await setupFlowTestWithTasks(createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: { status: 'completed', fixes: [], coverage: [] },
          },
        };
      }
      return {};
    }));
    await expect(runFinalParityCheck(env.flowCtx)).rejects.toThrow(/empty coverage evidence/i);
    const covSummary = JSON.parse(await readFile(finalParityCoverageArtifactPath(env.ctx), 'utf-8')) as {
      status: string;
      failures: string[];
    };
    expect(covSummary.status).toBe('failed');
    expect(covSummary.failures.length).toBeGreaterThan(0);
    await env.cleanup();

    // 3. Required scope marked not-checked without valid exclusion
    env = await setupFlowTestWithTasks(createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [],
              coverage: [{ scopeId: 'whole-repo', status: 'not-checked', reason: 'ran out of time' }],
            },
          },
        };
      }
      return {};
    }));
    await expect(runFinalParityCheck(env.flowCtx)).rejects.toThrow(/not-checked.*without a valid explicit exclusion/i);
    await env.cleanup();

    // 4. Passed entry with explicit valid exclusion on an excluded path passes cleanly
    env = await setupFlowTestWithTasks(createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [],
              coverage: [
                { scopeId: 'whole-repo', status: 'passed', evidence: 'Checked all in-scope files' },
                { scopeId: 'excluded/gen.py', status: 'not-checked', reason: 'Excluded by excludePatterns' },
              ],
            },
          },
        };
      }
      return {};
    }), undefined, {
      source: { path: '/tmp/source', language: 'python', excludePatterns: ['excluded/**'] },
    });
    const ok = await runFinalParityCheck(env.flowCtx);
    expect(ok.fixCount).toBe(0);
  });

  it('binds coverage to shadow-Git targetTreeOid and invalidates stale checkpointed scopes when target files change before resume', async () => {
    let failUnitBOnce = true;
    const unitCalls: Record<string, number> = {};
    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'final-parity-checker') {
        unitCalls[inv.workItemId] = (unitCalls[inv.workItemId] ?? 0) + 1;
        if (inv.workItemId === 'unit-b' && failUnitBOnce) {
          failUnitBOnce = false;
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            success: false,
            exitCode: 1,
            error: 'transient failure on unit-b',
          });
        }
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [],
              coverage: makeScopeCoverage(inv.workItemId),
            },
          },
        });
      }
      return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
    }, {
      agent: { rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 } },
      execution: { maxParallelAgents: 1 },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify([
        { id: 'unit-a', name: 'Unit A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
        { id: 'unit-b', name: 'Unit B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: [] },
      ]),
    );
    await mkdir(join(env.ctx.config.target.outputPath, 'crates', 'a'), { recursive: true });
    await writeFile(join(env.ctx.config.target.outputPath, 'crates', 'a', 'lib.rs'), 'pub fn a() {}\n');

    // Run 1: unit-a succeeds on tree T1, unit-b fails
    await expect(runFinalParityCheck(env.flowCtx)).rejects.toThrow(/unit-b/);
    expect(unitCalls['unit-a']).toBe(1);
    const treeBeforeEdit = await env.ctx.targetChanges.captureSnapshotTree();

    // Mutate target files before resume -> tree becomes T2 != T1
    await writeFile(join(env.ctx.config.target.outputPath, 'crates', 'a', 'lib.rs'), 'pub fn a() { /* edited */ }\n');
    const treeAfterEdit = await env.ctx.targetChanges.captureSnapshotTree();
    expect(treeAfterEdit).not.toBe(treeBeforeEdit);

    // Run 2 (resume): stale unit-a checkpoint MUST be invalidated and re-audited on T2!
    const resumed = await runFinalParityCheck(env.flowCtx);
    expect(resumed.fixCount).toBe(0);
    expect(unitCalls['unit-a']).toBe(2);
    expect(unitCalls['unit-b']).toBe(2);
    expect(unitCalls['workspace']).toBe(1);

    const summary = JSON.parse(await readFile(finalParityCoverageArtifactPath(env.ctx), 'utf-8')) as {
      status: string;
      targetTreeOid: string;
      verifiedScopes: Array<{ scopeId: string; targetTreeOid: string }>;
    };
    expect(summary.status).toBe('passed');
    expect(summary.targetTreeOid).toBe(treeAfterEdit);
    expect(summary.verifiedScopes.every(s => s.targetTreeOid === treeAfterEdit)).toBe(true);
  });
});

describe('Phase 5 entry build/lint/test gate', () => {
  it('passes cleanly without opening a transaction when build/lint/test succeed', async () => {
    env = await setupFlowTestWithTasks(createMockLauncher(), undefined, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
        lintCommand: 'npm run lint',
        testCommand: 'npm test',
      },
    });
    const ran: string[] = [];
    const spawnMod = await import('../../../src/util/process.js');
    const spy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      ran.push((args ?? []).join(' '));
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const res = await runFinalParityEntryGate(env.flowCtx);
      expect(res.status).toBe('passed');
      expect(res.recovered).toBe(false);
      expect(res.checks.map(c => c.label)).toEqual(['build', 'lint', 'test']);
      expect(ran).toHaveLength(3);
      expect(await fileExists(finalParityEntryGateArtifactPath(env.ctx))).toBe(true);
      expect(await env.ctx.targetChanges.has(FINAL_PARITY_ENTRY_GATE_SCOPE)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('recovers a failing entry gate inside a bounded transaction and re-verifies all gates', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        touchPhase5FixTarget(env.ctx.config.target.outputPath, 'src/entry-recovered.ts');
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
        testCommand: 'npm test',
      },
      execution: { maxRetriesPerTask: 2 },
      agent: { rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 1 } },
    });

    let buildCalls = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmdStr = (args ?? []).join(' ');
      if (cmdStr.includes('build')) {
        buildCalls++;
        if (buildCalls === 1) {
          return { exitCode: 1, stdout: '', stderr: 'TS2304: missing symbol', killed: false, duration: 0 };
        }
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const res = await runFinalParityEntryGate(env.flowCtx);
      expect(res.status).toBe('passed');
      expect(res.recovered).toBe(true);
      expect(await fileExists(join(env.ctx.config.target.outputPath, 'src', 'entry-recovered.ts'))).toBe(true);
      expect(await env.ctx.targetChanges.has(FINAL_PARITY_ENTRY_GATE_SCOPE)).toBe(false);
      // Initial fail + recovery re-check + full post-recovery verification gate
      expect(buildCalls).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('rolls back the bounded entry gate transaction cleanly when recovery exhausts', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        touchPhase5FixTarget(env.ctx.config.target.outputPath, 'src/unrecovered-dirty.ts');
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn, undefined, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
      },
      execution: { maxRetriesPerTask: 1 },
      agent: { rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 } },
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 1, stdout: '', stderr: 'permanent build failure', killed: false, duration: 0,
    });

    try {
      await expect(runFinalParityEntryGate(env.flowCtx)).rejects.toThrow(/Phase 5 entry build gate failed/);
      expect(await env.ctx.targetChanges.has(FINAL_PARITY_ENTRY_GATE_SCOPE)).toBe(false);
      expect(await fileExists(join(env.ctx.config.target.outputPath, 'src', 'unrecovered-dirty.ts'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Phase 5 frozen fix-batch plans, stable finding IDs, stagnation & zero-diff circuit breaker', () => {
  it('computes deterministic stable finding IDs and freezes fix-group-* plans across resumes', async () => {
    env = await setupFlowTestWithTasks(createMockLauncher());

    const id1 = computeFinalParityFindingId({
      description: '  Missing   bounds check  ',
      sourceFile: 'src/a.py',
      targetFile: 'src/a.ts',
      sourceLocation: 'src/a.py:10-20',
      targetLocation: 'src/a.ts:15-25',
    }, env.ctx);
    const id2 = computeFinalParityFindingId({
      description: 'missing bounds check',
      sourceFile: resolve(env.ctx.config.source.path, 'src/a.py'),
      targetFile: resolve(env.ctx.config.target.outputPath, 'src/a.ts'),
      sourceLocation: 'src/a.py:10-20',
      targetLocation: 'L15-L25',
    }, env.ctx);
    expect(id1).toMatch(/^fp-[0-9a-f]{16}$/);
    expect(id1).toBe(id2);

    // Write fixes and freeze plan for iteration-1
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'final-parity-fixes.json'),
      JSON.stringify([
        { severity: 'major', description: 'Fix A', sourceFile: 'src/a.py', targetFile: 'src/a.ts', sourceLocation: 'src/a.py:1' },
        { severity: 'major', description: 'Fix B', sourceFile: 'src/b.py', targetFile: 'src/b.ts', sourceLocation: 'src/b.py:1' },
      ]),
    );
    const iter1Ctx = {
      ...env.flowCtx,
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-1', 'final-parity-fix-batches'],
    };
    const subflow1 = await buildFinalParityFixSubflow(iter1Ctx);
    const groupNodeIds = subflow1.nodes.filter(n => n.id.startsWith('fix-group-')).map(n => n.id);
    expect(groupNodeIds).toHaveLength(2);
    expect(subflow1.nodes.some(n => n.id === 'final-parity-fix-finalize')).toBe(true);

    const planPath = finalParityFixPlanArtifactPath(env.ctx, 'iteration-1');
    expect(await fileExists(planPath)).toBe(true);
    const frozenPlan = JSON.parse(await readFile(planPath, 'utf-8')) as {
      nodeIdMode: string;
      groups: Array<{ nodeId: string }>;
    };
    expect(frozenPlan.nodeIdMode).toBe('fix-group');
    expect(frozenPlan.groups.map(g => g.nodeId)).toEqual(groupNodeIds);

    // Rebuilding on resume with reversed fixes order reuses the exact frozen plan node IDs
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'final-parity-fixes.json'),
      JSON.stringify([
        { severity: 'major', description: 'Fix B', sourceFile: 'src/b.py', targetFile: 'src/b.ts', sourceLocation: 'src/b.py:1' },
        { severity: 'major', description: 'Fix A', sourceFile: 'src/a.py', targetFile: 'src/a.ts', sourceLocation: 'src/a.py:1' },
      ]),
    );
    const subflow2 = await buildFinalParityFixSubflow(iter1Ctx);
    expect(subflow2.nodes.filter(n => n.id.startsWith('fix-group-')).map(n => n.id)).toEqual(groupNodeIds);
  });

  it('fails closed on consecutive iteration stagnation when blocking finding fingerprints do not progress', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [{
                severity: 'critical',
                description: 'Unresolved protocol checksum mismatch',
                sourceFile: 'src/proto.py',
                targetFile: 'src/proto.ts',
                sourceLocation: 'src/proto.py:42',
                targetLocation: 'src/proto.ts:50',
              }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);

    const iter1 = await runFinalParityCheck({
      ...env.flowCtx,
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-1', 'final-parity-check'],
    });
    expect(iter1.fixCount).toBe(1);

    await expect(
      runFinalParityCheck({
        ...env.flowCtx,
        executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-2', 'final-parity-check'],
      }),
    ).rejects.toThrow(/stagnated across consecutive iterations/i);

    const iterations = JSON.parse(
      await readFile(finalParityIterationsArtifactPath(env.ctx), 'utf-8'),
    ) as Array<{ iterationKey: string; stagnated?: boolean; blockingFindingIds: string[] }>;
    expect(iterations).toHaveLength(2);
    expect(iterations[1]!.stagnated).toBe(true);
    expect(iterations[1]!.blockingFindingIds).toEqual(iterations[0]!.blockingFindingIds);
  });

  it('fails closed when a fix iteration produces zero target file diffs for non-scopeReduced blocking issues, but permits zero diffs when all issues are scopeReduced', async () => {
    // Case 1: non-scopeReduced fix produces zero file diffs -> MUST fail closed
    env = await setupFlowTestWithTasks(createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [{
                severity: 'major',
                description: 'No-op fix attempt',
                sourceFile: 'src/a.py',
                targetFile: 'src/a.ts',
                sourceLocation: 'src/a.py:1',
              }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      // parity-failure-resolver succeeds without editing any file and scopeReduced is false
      return {};
    }));
    await expect(runFinalParityIteration(env.flowCtx)).rejects.toThrow(/produced zero target file diffs/i);
    const iterLog = JSON.parse(await readFile(finalParityIterationsArtifactPath(env.ctx), 'utf-8')) as Array<{
      zeroDiffFailure?: boolean;
      diffCount: number;
      nonScopeReducedCount: number;
    }>;
    expect(iterLog[0]!.zeroDiffFailure).toBe(true);
    expect(iterLog[0]!.diffCount).toBe(0);
    expect(iterLog[0]!.nonScopeReducedCount).toBe(1);
    await env.cleanup();

    // Case 2: all blocking fixes adjudicated as scopeReduced=true -> zero diff is permitted
    env = await setupFlowTestWithTasks(createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [{
                severity: 'major',
                description: 'Impossible raw OS signal handler',
                sourceFile: 'src/sig.c',
                targetFile: 'src/sig.rs',
                sourceLocation: 'src/sig.c:10',
              }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              outputFiles: [],
              failureType: 'parity',
              strategyApplied: 'Adjudicated out of scope',
              attempts: 1,
              scopeReduced: true,
              notes: 'Forbidden by no-FFI policy',
            },
          },
        };
      }
      return {};
    }));
    const res = await runFinalParityIteration(env.flowCtx);
    expect(res).toEqual({ detected: 1, applied: 1, failed: 0, remaining: 1 });
  });

  it('rejects Phase 5 scopeReduced waivers when policy.waivers is "disallow"', async () => {
    env = await setupFlowTest(createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [{
                severity: 'major',
                description: 'Required signal behavior',
                sourceFile: 'src/sig.c',
                targetFile: 'src/sig.rs',
                sourceLocation: 'src/sig.c:10',
              }],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              outputFiles: [],
              failureType: 'parity',
              strategyApplied: 'Adjudicated out of scope',
              attempts: 1,
              scopeReduced: true,
              notes: 'Attempted waiver',
            },
          },
        };
      }
      return {};
    }), {
      policy: {
        style: 'native-rewrite',
        apiCompatibility: 'idiomatic',
        waivers: 'disallow',
        prohibitedDependencies: [],
        nonFunctionalRequirements: [],
      },
    });

    await expect(runFinalParityIteration(env.flowCtx)).rejects.toThrow(/prohibited by policy\.waivers="disallow"/);
  });
});

describe('Phase 5 review hardening regressions (#347)', () => {
  it('1. sharded --resume re-runs only the shard with invalid/empty coverage while keeping valid shards cached', async () => {
    let unitBEmptyOnce = true;
    const calls: Record<string, number> = {};
    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'final-parity-checker') {
        calls[inv.workItemId] = (calls[inv.workItemId] ?? 0) + 1;
        if (inv.workItemId === 'unit-b' && unitBEmptyOnce) {
          unitBEmptyOnce = false;
          // Shard returns empty coverage array: sidecar gets written & step completes, aggregate fails closed
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            extensions: {
              outputParsed: true,
              structuredOutput: { status: 'completed', fixes: [], coverage: [] },
            },
          });
        }
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [],
              coverage: makeScopeCoverage(inv.workItemId),
            },
          },
        });
      }
      return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
    }, {
      execution: { maxParallelAgents: 1 },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify([
        { id: 'unit-a', name: 'Unit A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
        { id: 'unit-b', name: 'Unit B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: [] },
      ]),
    );

    // Run 1: unit-a & workspace produce valid coverage; unit-b produces empty coverage -> aggregate fails closed
    await expect(runFinalParityCheck(env.flowCtx)).rejects.toThrow(/empty coverage evidence/i);
    expect(calls['unit-a']).toBe(1);
    expect(calls['unit-b']).toBe(1);
    expect(calls['workspace']).toBe(1);

    // Run 2 (--resume on unmodified target tree): MUST re-run ONLY unit-b while keeping unit-a and workspace cached!
    const resumed = await runFinalParityCheck(env.flowCtx);
    expect(resumed.fixCount).toBe(0);
    expect(calls['unit-a']).toBe(1);
    expect(calls['workspace']).toBe(1);
    expect(calls['unit-b']).toBe(2);
  });

  it('2. filters multi-file task symbols by sourceFile, resolves fileRanges, and never drops lines on sparse oversized files', async () => {
    env = await setupFlowTest(createMockLauncher());
    const realSourceDir = join(env.tempDir, 'multifile-src');
    env.ctx.config.source.path = realSourceDir;
    await mkdir(realSourceDir, { recursive: true });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });

    // File A: 200 lines with two small symbols at lines 10..20 and 25..35 (lines 36..200 uncovered -> 165 lines > maxLinesPerShard=80)
    await writeFile(join(realSourceDir, 'sparse.py'), 'a = 1\n'.repeat(200));
    // File B: 120 lines in same multi-file task, with fileRanges AND its own 2 symbols covering 1..120
    await writeFile(join(realSourceDir, 'dense.py'), 'b = 2\n'.repeat(120));

    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'tasks-merged.json'),
      JSON.stringify([{
        id: 'task-multi',
        name: 'Multi-file task',
        sourceFiles: ['sparse.py', 'dense.py'],
        targetFiles: ['src/bundle.ts'],
        knowledgeBaseRef: 'kb/multi.md',
        dependencies: [],
        complexity: 'complex',
        description: 'Multi-file',
        acceptanceCriteria: [],
        parityChecks: [],
        // Primary lineRange belongs to sparse.py only; fileRanges specifies per-file ranges
        lineRange: { start: 1, end: 200 },
        fileRanges: {
          'sparse.py': { start: 1, end: 200 },
          'dense.py': { start: 1, end: 120 },
        },
        symbols: [
          // Sparse symbols in sparse.py leave 165 trailing lines > maxLinesPerShard (80)
          { name: 'tiny_1', kind: 'function', file: 'sparse.py', startLine: 10, endLine: 20 },
          { name: 'tiny_2', kind: 'function', file: 'sparse.py', startLine: 25, endLine: 35 },
          // Dense symbols in dense.py cleanly cover 1..120 in two 60-line chunks
          { name: 'dense_1', kind: 'function', file: 'dense.py', startLine: 1, endLine: 60 },
          { name: 'dense_2', kind: 'function', file: 'dense.py', startLine: 61, endLine: 120 },
        ],
      }]),
    );

    const inventory = await buildFinalParityAuditInventory(env.ctx, {
      maxSourceFilesPerShard: 5,
      maxLinesPerShard: 80,
    });

    // dense.py is validly subdivided into 2 bounded 60-line shards using ONLY dense.py's symbols
    const denseShards = inventory.scopes.filter(s => s.sourceFiles.includes('dense.py'));
    expect(denseShards.every(s => !s.oversized)).toBe(true);
    const denseRanges = denseShards.flatMap(s => s.lineRanges.filter(r => r.sourceFile === 'dense.py'));
    expect(denseRanges).toEqual([
      expect.objectContaining({ sourceFile: 'dense.py', start: 1, end: 60 }),
      expect.objectContaining({ sourceFile: 'dense.py', start: 61, end: 120 }),
    ]);

    // sparse.py MUST fail closed as oversized rather than dropping lines 36..200 or borrowing dense.py's symbols!
    expect(inventory.oversizedItems.some(item => item.sourceFile === 'sparse.py')).toBe(true);
    const sparseScope = inventory.scopes.find(s => s.sourceFiles.includes('sparse.py'));
    expect(sparseScope?.oversized).toBe(true);
  });

  it('3. resets stale final-parity-iterations.json on --from-phase 5 and ignores stale higher-numbered iterations and groupDiffs', async () => {
    const blockingFix = {
      severity: 'major' as const,
      description: 'Persistent issue from prior run',
      sourceFile: 'src/a.py',
      targetFile: 'src/a.ts',
      sourceLocation: 'src/a.py:10',
    };
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [blockingFix],
              coverage: makeScopeCoverage(inv.workItemId, true),
            },
          },
        };
      }
      // Deliberately produce zero target diffs in fix step to verify stale groupDiffs are NOT carried over
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);
    const findingId = computeFinalParityFindingId(blockingFix, env.ctx);

    // Pre-populate stale iteration-1 (with fake diffCount=5) and stale future iteration-2 (with same findingId!)
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      finalParityIterationsArtifactPath(env.ctx),
      JSON.stringify([
        {
          iterationKey: 'iteration-1',
          iterationNumber: 1,
          recordedAt: new Date().toISOString(),
          targetTreeOid: 'old-tree-1',
          blockingFindingIds: [findingId],
          advisoryCount: 0,
          diffCount: 5,
          nonScopeReducedCount: 1,
          scopeReducedCount: 0,
          groupDiffs: { 'fix-group-0-old': { changedPathsCount: 5, nonScopeReducedCount: 1, scopeReducedCount: 0 } },
        },
        {
          iterationKey: 'iteration-2',
          iterationNumber: 2,
          recordedAt: new Date().toISOString(),
          targetTreeOid: 'old-tree-2',
          blockingFindingIds: [findingId],
          advisoryCount: 0,
          diffCount: 0,
          nonScopeReducedCount: 0,
          scopeReducedCount: 0,
          groupDiffs: {},
        },
      ]),
    );

    // Running iteration-1 check directly (even before entry gate) MUST NOT falsely stagnate against stale iteration-2
    // and MUST clear stale groupDiffs from iteration-1
    const iter1Ctx = {
      ...env.flowCtx,
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-1', 'final-parity-check'],
    };
    const check = await runFinalParityCheck(iter1Ctx);
    expect(check.fixCount).toBe(1);

    const afterCheck = JSON.parse(
      await readFile(finalParityIterationsArtifactPath(env.ctx), 'utf-8'),
    ) as Array<{ iterationKey: string; diffCount: number; groupDiffs: Record<string, unknown> }>;
    expect(afterCheck).toHaveLength(1);
    expect(afterCheck[0]!.iterationKey).toBe('iteration-1');
    expect(afterCheck[0]!.diffCount).toBe(0);
    expect(afterCheck[0]!.groupDiffs).toEqual({});

    // Zero-diff fix iteration MUST now still be caught (cannot bypass via stale groupDiffs)
    const fixCtx = {
      ...env.flowCtx,
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-1', 'final-parity-fix-batches'],
    };
    const fixSubflow = await buildFinalParityFixSubflow(fixCtx);
    const { FlowRunner } = await import('@cadre-dev/framework/flow');
    const runner = new FlowRunner<typeof env.ctx>();
    await expect(runner.run(fixSubflow, env.ctx)).rejects.toThrow(/produced zero target file diffs/i);

    // Entry gate also explicitly resets final-parity-iterations.json when starting Phase 5
    await runFinalParityEntryGate(env.flowCtx);
    const afterEntryGate = JSON.parse(
      await readFile(finalParityIterationsArtifactPath(env.ctx), 'utf-8'),
    ) as unknown[];
    expect(afterEntryGate).toEqual([]);
  });

  it('4. stale shard invalidation preserves top-level final-parity-entry-gate and prior loop iterations in __flowCheckpoint', async () => {
    let failUnitBOnce = true;
    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'final-parity-checker') {
        if (inv.workItemId === 'unit-b' && failUnitBOnce) {
          failUnitBOnce = false;
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            success: false,
            exitCode: 1,
            error: 'unit-b failed',
          });
        }
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [],
              coverage: makeScopeCoverage(inv.workItemId),
            },
          },
        });
      }
      return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
    }, {
      agent: { rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 } },
      execution: { maxParallelAgents: 1 },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify([
        { id: 'unit-a', name: 'Unit A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
        { id: 'unit-b', name: 'Unit B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: [] },
      ]),
    );
    await mkdir(join(env.ctx.config.target.outputPath, 'crates', 'a'), { recursive: true });
    await writeFile(join(env.ctx.config.target.outputPath, 'crates', 'a', 'lib.rs'), 'pub fn a() {}\n');

    // Seed top-level __flowCheckpoint with completed final-parity-entry-gate and iteration-1
    const state = env.checkpoint.getState();
    state.__flowCheckpoint = {
      flowId: 'aamf-migration',
      status: 'running',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        'aamf-migration/budget-check-4',
        'aamf-migration/final-parity-entry-gate',
        'aamf-migration/final-parity-loop/iteration-1/final-parity-check',
        'aamf-migration/final-parity-loop/iteration-1/final-parity-fix-batches',
      ],
      outputs: {},
      executionOutputs: {},
    };
    await env.checkpoint.save(state);

    const iter2Ctx = {
      ...env.flowCtx,
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-2', 'final-parity-check'],
    };
    await expect(runFinalParityCheck(iter2Ctx)).rejects.toThrow(/unit-b/);

    // Mutate target so unit-a becomes stale before resume
    await writeFile(join(env.ctx.config.target.outputPath, 'crates', 'a', 'lib.rs'), 'pub fn a() { /* v2 */ }\n');
    const resumed = await runFinalParityCheck(iter2Ctx);
    expect(resumed.fixCount).toBe(0);

    // Top-level __flowCheckpoint MUST still contain final-parity-entry-gate and iteration-1!
    const completedTop = env.checkpoint.getState().__flowCheckpoint?.completedExecutionIds ?? [];
    expect(completedTop).toContain('aamf-migration/final-parity-entry-gate');
    expect(completedTop).toContain('aamf-migration/final-parity-loop/iteration-1/final-parity-check');
    expect(completedTop).toContain('aamf-migration/final-parity-loop/iteration-1/final-parity-fix-batches');
  });

  it('5. canonicalizes symlinked source and target roots without duplicate discovery or missed task mappings', async () => {
    env = await setupFlowTest(createMockLauncher());
    const realSource = join(env.tempDir, 'real-src');
    const linkSource = join(env.tempDir, 'link-src');
    const realTarget = join(env.tempDir, 'real-tgt');
    const linkTarget = join(env.tempDir, 'link-tgt');
    await mkdir(join(realSource, 'pkg'), { recursive: true });
    await mkdir(join(realTarget, 'out'), { recursive: true });
    await writeFile(join(realSource, 'pkg', 'core.py'), 'def run():\n    return 1\n');
    await symlink(realSource, linkSource);
    await symlink(realTarget, linkTarget);

    // Config points to the symlinked roots while tasks-merged.json uses canonical realpath paths
    env.ctx.config.source.path = linkSource;
    env.ctx.config.target.outputPath = linkTarget;
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'tasks-merged.json'),
      JSON.stringify([{
        id: 'task-symlink',
        name: 'Core',
        sourceFiles: [join(realSource, 'pkg', 'core.py')],
        targetFiles: [join(realTarget, 'out', 'core.ts')],
        knowledgeBaseRef: 'kb/core.md',
        dependencies: [],
        complexity: 'simple',
        description: 'Core',
        acceptanceCriteria: [],
        parityChecks: [],
      }]),
    );

    const inventory = await buildFinalParityAuditInventory(env.ctx);
    expect(inventory.sourceFileCount).toBe(1);
    expect(inventory.scopes[0]!.sourceFiles).toEqual(['pkg/core.py']);
    expect(inventory.scopes[0]!.targetFiles).toEqual(['out/core.ts']);
  });

  it('6. rejects not-checked for a required in-scope source file even when paired with an excluded target path', async () => {
    env = await setupFlowTestWithTasks(createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: [],
              coverage: [
                { scopeId: 'whole-repo', status: 'passed', evidence: 'Checked repo' },
                // Attempt to skip required in-scope source file by attaching an excluded target path
                {
                  scopeId: 'src/task-001.py',
                  target: 'dist/task-001.js',
                  status: 'not-checked',
                  reason: 'Skipped claiming dist exclusion',
                },
              ],
            },
          },
        };
      }
      return {};
    }), undefined, {
      source: { path: '/tmp/source', language: 'python', excludePatterns: ['dist/**'] },
    });

    await expect(runFinalParityCheck(env.flowCtx)).rejects.toThrow(
      /marked required item "src\/task-001\.py" as "not-checked" without a valid explicit exclusion/i,
    );
  });
});

// ─── Phase 6 — E2E Testing & Documentation ──────────────────────────────────

describe('launchE2eTestCrafter', () => {
  it('should invoke e2e-test-crafter agent and persist e2e-test-plan.json', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const out = await launchE2eTestCrafter(env.flowCtx);

    const crafterInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'e2e-test-crafter');
    expect(crafterInvocations).toHaveLength(1);
    expect(out.suiteCount).toBe(1);
    expect(await fileExists(out.planPath)).toBe(true);
  });
});

describe('launchE2eSuiteWriters', () => {
  it('should fan out one test-writer per suite', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      target: { language: 'typescript', outputPath: env?.tempDir ?? '/tmp/target' },
    });

    await writeE2eTestPlan(env.ctx.paths.artifactsPlanningDir, [
      { id: 'suite-001', name: 'Auth E2E' },
      { id: 'suite-002', name: 'API E2E' },
      { id: 'suite-003', name: 'UI E2E' },
    ]);

    await launchE2eSuiteWriters(env.flowCtx);

    const testWriterInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'test-writer');
    expect(testWriterInvocations).toHaveLength(3);
    const suiteIds = testWriterInvocations.map(i => i.workItemId);
    expect(suiteIds).toEqual(expect.arrayContaining(['suite-001', 'suite-002', 'suite-003']));
  });

  it('should skip completed suite batches via native subflow checkpoint on resume', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      execution: { maxParallelAgents: 1 },
      target: { language: 'typescript', outputPath: env?.tempDir ?? '/tmp/target' },
    });

    await writeE2eTestPlan(env.ctx.paths.artifactsPlanningDir, [
      { id: 'suite-001', name: 'Auth E2E' },
      { id: 'suite-002', name: 'API E2E' },
    ]);

    const state = env.checkpoint.getState();
    state.subflowCheckpoints = {
      'phase-6-e2e': {
        ownerPhase: 6,
        snapshot: {
          flowId: 'phase-6-e2e-suites',
          status: 'running',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedExecutionIds: ['phase-6-e2e-suites/suite-batch-suite-001'],
          outputs: {},
          executionOutputs: {},
        },
      },
    };
    await env.checkpoint.save(state);

    await launchE2eSuiteWriters(env.flowCtx);

    const suiteIds = env.mockLauncher.invocations
      .filter(i => i.agent === 'test-writer')
      .map(i => i.workItemId);
    expect(suiteIds).not.toContain('suite-001');
    expect(suiteIds).toContain('suite-002');
  });

  it('creates only the suite output parent directory (not root e2e/), passes testCommand, and recovers Phase 6 suite gate failures', async () => {
    let seenTestWriterContext: Record<string, unknown> | undefined;
    const baseLauncher = createMockLauncher((inv) => {
      if (inv.agent === 'test-writer') {
        const outPath = join(env.ctx.config.target.outputPath, 'crates', 'app', 'tests', 'e2e_cli.rs');
        mkdirSync(join(env.ctx.config.target.outputPath, 'crates', 'app', 'tests'), { recursive: true });
        writeFileSync(outPath, '#[test] fn smoke() {}\n');
      }
      return {};
    });
    const launcherFn = async (inv: Parameters<typeof baseLauncher>[0]) => {
      if (inv.agent === 'test-writer') {
        seenTestWriterContext = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as Record<string, unknown>;
      }
      return baseLauncher(inv);
    };

    env = await setupFlowTest(launcherFn, {
      target: {
        language: 'rust',
        outputPath: '/tmp/target',
        buildCommand: 'cargo build',
        testCommand: 'cargo test',
      },
      execution: { maxRetriesPerTask: 2 },
    });
    await writeE2eTestPlan(env.ctx.paths.artifactsPlanningDir, [{
      id: 'suite-cli',
      name: 'CLI E2E',
      outputLocation: 'crates/app/tests/e2e_cli.rs',
    }]);

    let testRuns = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmdStr = (args ?? []).join(' ');
      if (cmdStr.includes('test')) {
        testRuns++;
        if (testRuns === 1) {
          return { exitCode: 1, stdout: '', stderr: 'e2e test compile error', killed: false, duration: 0 };
        }
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const res = await launchE2eSuiteWriters(env.flowCtx);
      expect(res).toEqual({ suites: 1, completed: 1 });
      expect((seenTestWriterContext?.payload as Record<string, unknown>)?.testCommand).toBe('cargo test');
      expect(await fileExists(join(env.ctx.config.target.outputPath, 'e2e'))).toBe(false);
      expect(
        env.mockLauncher.invocations.some(i => i.agent === 'parity-failure-resolver' && i.phase === 6),
      ).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should fail when the required suite plan does not exist', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    await expect(launchE2eSuiteWriters(env.flowCtx)).rejects.toThrow(/Phase 6.*failed/);

    const testWriterInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'test-writer');
    expect(testWriterInvocations).toHaveLength(0);
  });
});

describe('launchDocWriter', () => {
  it('should invoke documentation-writer agent', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    await launchDocWriter(env.flowCtx);

    const docInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'documentation-writer');
    expect(docInvocations).toHaveLength(1);
  });

  it('defers Phase 6 Git commits until promotePhase6Changes', async () => {
    const launcherFn = createMockLauncher((inv) => {
      const targetDir = env.ctx.config.target.outputPath;
      if (inv.agent === 'test-writer') {
        mkdirSync(join(targetDir, 'e2e'), { recursive: true });
        writeFileSync(join(targetDir, 'e2e', 'auth.test.ts'), 'export const ok = true;\n');
      } else if (inv.agent === 'documentation-writer') {
        mkdirSync(join(targetDir, 'docs'), { recursive: true });
        writeFileSync(join(targetDir, 'docs', 'guide.md'), '# Guide\n');
      }
      return {};
    });
    env = await setupFlowTest(launcherFn, {
      target: { git: { autoInit: true } },
    });
    const baselineHead = (await env.nativeGit.verified()).commit;

    await launchE2eTestCrafter(env.flowCtx);
    await writeE2eTestPlan(env.ctx.paths.artifactsPlanningDir, [{ id: 'suite-001', name: 'Auth E2E' }]);
    await launchE2eSuiteWriters(env.flowCtx);
    const afterE2eHead = (await env.nativeGit.verified()).commit;
    expect(afterE2eHead).not.toBe(baselineHead);

    await launchDocWriter(env.flowCtx);
    expect((await env.nativeGit.verified()).commit).not.toBe(afterE2eHead);
  });

  it('fails cleanly when e2e-test-crafter fails without starting a target mutation transaction', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'e2e-test-crafter') {
        return { success: false, exitCode: 1, error: 'crafter exploded' };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn);

    await expect(launchE2eTestCrafter(env.flowCtx)).rejects.toThrow(/Phase 6.*failed/);
    expect(await env.ctx.targetChanges.has('phase-6-finalization')).toBe(false);
  });

  it('rolls back bounded E2E suite batch changes when verification gate fails', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'test-writer') {
        mkdirSync(join(env.ctx.config.target.outputPath, 'e2e'), { recursive: true });
        writeFileSync(join(env.ctx.config.target.outputPath, 'e2e', 'broken.test.ts'), 'broken\n');
      }
      return {};
    });
    env = await setupFlowTest(launcherFn, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
        testCommand: 'npm test',
      },
    });
    await launchE2eTestCrafter(env.flowCtx);
    await writeE2eTestPlan(env.ctx.paths.artifactsPlanningDir, [{ id: 'suite-001', name: 'Auth E2E' }]);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const cmdStr = (args ?? []).join(' ');
      if (cmdStr.includes('test')) {
        return { exitCode: 1, stdout: '', stderr: 'e2e test failed', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      await expect(launchE2eSuiteWriters(env.flowCtx)).rejects.toThrow(/Phase 6 test gate failed/);
      expect(await env.ctx.targetChanges.has('phase-6-e2e-suite-001')).toBe(false);
      expect(await fileExists(join(env.ctx.config.target.outputPath, 'e2e', 'broken.test.ts'))).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });
});

// ─── Phase 7 — Idiomatic Refactor ───────────────────────────────────────────

describe('runIdiomaticRefactorPipeline', () => {
  it('should return tasksCompleted: 0 when no idiomatic issues found', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'idiomatic-reviewer') {
        return { extensions: { outputParsed: true, structuredOutput: { issues: [] } } };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn);

    const result = await runIdiomaticRefactorPipeline(env.flowCtx);

    expect(result).toEqual({ tasksCompleted: 0 });
    // No planner or refactorer should have been invoked
    const plannerInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'idiomatic-planner');
    const refactorerInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'idiomatic-refactorer');
    expect(plannerInvocations).toHaveLength(0);
    expect(refactorerInvocations).toHaveLength(0);
  });

  it('should invoke planner and then refactorer for each planned task', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'idiomatic-reviewer') {
        return {
          extensions: { outputParsed: true, structuredOutput: {
            issues: [
              { file: 'src/main.ts', issue: 'use const', suggestion: 'replace let with const', category: 'style' },
              { file: 'src/utils.ts', issue: 'use map', suggestion: 'replace for loop with map', category: 'style' },
            ],
          } },
        };
      }
      if (inv.agent === 'idiomatic-planner') {
        return {
          extensions: { outputParsed: true, structuredOutput: {
            tasks: [
              {
                id: 'idiomatic-1', name: 'Modernize iteration patterns',
                description: 'Replace imperative loops with functional patterns',
                files: ['src/main.ts', 'src/utils.ts'],
                issues: [
                  { file: 'src/main.ts', location: '1-5', issue: 'use const', suggestion: 'replace let with const' },
                  { file: 'src/utils.ts', location: '10-20', issue: 'use map', suggestion: 'replace for loop with map' },
                ],
                dependencies: [],
              },
            ],
          } },
        };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn);

    const result = await runIdiomaticRefactorPipeline(env.flowCtx);

    expect(result).toEqual({ tasksCompleted: 1 });
    const plannerInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'idiomatic-planner');
    expect(plannerInvocations).toHaveLength(1);
    const refactorerInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'idiomatic-refactorer');
    expect(refactorerInvocations).toHaveLength(1);
  });

  it('should resume Phase 7 refactor batches via native subflow checkpoint skipping completed batches', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'idiomatic-reviewer') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              issues: [{ file: 'a.ts', location: '1', issue: 'x', suggestion: 'y', details: 'd' }],
            },
          },
        };
      }
      if (inv.agent === 'idiomatic-planner') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              tasks: [
                { id: 'idiomatic-1', name: 'Task A', description: 'A', files: ['a.ts'], issues: [{ file: 'a.ts', location: '1', issue: 'x', suggestion: 'y' }], dependencies: [] },
                { id: 'idiomatic-2', name: 'Task B', description: 'B', files: ['a.ts'], issues: [{ file: 'a.ts', location: '2', issue: 'x', suggestion: 'y' }], dependencies: ['idiomatic-1'] },
              ],
            },
          },
        };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn);

    const state = env.checkpoint.getState();
    state.subflowCheckpoints = {
      'phase-7-refactor:iter-0': {
        ownerPhase: 7,
        snapshot: {
          flowId: 'phase-7-idiomatic-batches',
          status: 'running',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedExecutionIds: ['phase-7-idiomatic-batches/batch-0-idiomatic-1'],
          outputs: {},
          executionOutputs: {},
        },
      },
    };
    await env.checkpoint.save(state);

    await runIdiomaticRefactorPipeline(env.flowCtx);

    const refactorerInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'idiomatic-refactorer');
    expect(refactorerInvocations).toHaveLength(1);
    expect(refactorerInvocations[0]!.workItemId).toBe('idiomatic-2');
  });

  it('should roll back Phase 7 changes when build/lint/test gate fails after refactoring', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'idiomatic-reviewer') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              issues: [{ file: 'src/a.ts', location: '1', issue: 'use const', suggestion: 'const', details: 'd' }],
            },
          },
        };
      }
      if (inv.agent === 'idiomatic-planner') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              tasks: [{
                id: 'idiomatic-1', name: 'Refactor', description: 'd', files: ['src/a.ts'],
                issues: [{ file: 'src/a.ts', location: '1', issue: 'use const', suggestion: 'const' }],
                dependencies: [],
              }],
            },
          },
        };
      }
      if (inv.agent === 'idiomatic-refactorer') {
        mkdirSync(join(env.ctx.config.target.outputPath, 'src'), { recursive: true });
        writeFileSync(join(env.ctx.config.target.outputPath, 'src', 'a.ts'), 'broken refactor\n');
      }
      return {};
    });
    env = await setupFlowTest(launcherFn, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        buildCommand: 'npm run build',
        testCommand: 'npm test',
      },
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      if ((args ?? []).join(' ').includes('test')) {
        return { exitCode: 1, stdout: '', stderr: 'regression', killed: false, duration: 0 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      await expect(runIdiomaticRefactorPipeline(env.flowCtx)).rejects.toThrow(/Phase 7 test gate failed/);
      expect(await env.ctx.targetChanges.has('phase-7-idiomatic-refactor')).toBe(false);
      expect(await fileExists(join(env.ctx.config.target.outputPath, 'src', 'a.ts'))).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should loop up to idiomaticRefactor.maxIterations and stop early when issues clear', async () => {
    let reviewCalls = 0;
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'idiomatic-reviewer') {
        reviewCalls++;
        if (reviewCalls === 1) {
          return {
            extensions: {
              outputParsed: true,
              structuredOutput: {
                issues: [{ file: 'src/a.ts', location: '1', issue: 'nit', suggestion: 'fix', details: 'd' }],
              },
            },
          };
        }
        return { extensions: { outputParsed: true, structuredOutput: { issues: [] } } };
      }
      if (inv.agent === 'idiomatic-planner') {
        return {
          extensions: {
            outputParsed: true,
            structuredOutput: {
              tasks: [{
                id: 'idiomatic-1', name: 'Fix nit', description: 'd', files: ['src/a.ts'],
                issues: [{ file: 'src/a.ts', location: '1', issue: 'nit', suggestion: 'fix' }],
                dependencies: [],
              }],
            },
          },
        };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn, {
      pipeline: { idiomaticRefactor: { enabled: true, maxIterations: 3 } },
    });

    const result = await runIdiomaticRefactorPipeline(env.flowCtx);

    expect(result).toEqual({ tasksCompleted: 1 });
    expect(reviewCalls).toBe(2);
    expect(env.mockLauncher.invocations.filter(i => i.agent === 'idiomatic-refactorer')).toHaveLength(1);
  });
});

// ─── Phase 8 — Completion ───────────────────────────────────────────────────

describe('finalizeAndReport', () => {
  it('should return success with phase 8', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const result = await finalizeAndReport(env.flowCtx);

    expect(result.phase).toBe(8);
    expect(result.name).toBe('Completion');
    expect(result.success).toBe(true);
  });

  it('should retain output, runtime artifacts, and unrelated files', async () => {
    const retentionRoot = await mkdtemp(join(tmpdir(), 'aamf-retention-'));
    try {
      const outputPath = join(retentionRoot, 'target');
      env = await setupFlowTest(createMockLauncher(), { target: { outputPath } });
      const outputFile = join(outputPath, 'generated.ts');
      const artifactFile = join(env.ctx.paths.artifactsDir, 'retained.txt');
      const unrelatedFile = join(retentionRoot, 'unrelated.txt');
      await mkdir(outputPath, { recursive: true });
      await mkdir(env.ctx.paths.artifactsDir, { recursive: true });
      await writeFile(outputFile, 'export const generated = true;\n');
      await writeFile(artifactFile, 'artifact\n');
      await writeFile(unrelatedFile, 'unrelated\n');

      await finalizeAndReport(env.flowCtx);

      expect(await fileExists(outputFile)).toBe(true);
      expect(await fileExists(artifactFile)).toBe(true);
      expect(await fileExists(unrelatedFile)).toBe(true);
    } finally {
      await rm(retentionRoot, { recursive: true, force: true });
    }
  });

  it('resumes multi-unit Phase 5 final-parity-check without re-running completed units', async () => {
    let failUnit2Once = true;
    const unitCalls: Record<string, number> = {};
    env = await setupFlowTest(async (inv) => {
      unitCalls[inv.workItemId] = (unitCalls[inv.workItemId] ?? 0) + 1;
      if (inv.workItemId === 'unit-b' && failUnit2Once) {
        failUnit2Once = false;
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId, success: false, exitCode: 1, error: 'unit-b parity check failed' });
      }
      return makeAgentResult({
        agent: inv.agent,
        workItemId: inv.workItemId,
        extensions: {
          outputParsed: true,
          structuredOutput: {
            status: 'completed',
            fixes: inv.workItemId === 'unit-a'
              ? [{ description: 'fix a', sourceFile: 'src/a.c', targetFile: 'src/a.rs' }]
              : [],
            coverage: makeScopeCoverage(inv.workItemId, inv.workItemId === 'unit-a'),
          },
        },
      });
    }, {
      agent: {
        rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
      },
      execution: {
        maxParallelAgents: 1,
      },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify([
        { id: 'unit-a', name: 'Unit A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
        { id: 'unit-b', name: 'Unit B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: [] },
      ]),
    );

    await expect(runFinalParityCheck(env.flowCtx)).rejects.toThrow(/unit-b/);
    expect(unitCalls['unit-a']).toBe(1);
    expect(unitCalls['unit-b']).toBe(1);

    const resumed = await runFinalParityCheck(env.flowCtx);
    expect(resumed.fixCount).toBe(1);
    expect(unitCalls['unit-a']).toBe(1);
    expect(unitCalls['unit-b']).toBe(2);
  });

  it('resumes multi-unit Phase 7 idiomatic-review without re-running completed units', async () => {
    let failUnit2Once = true;
    const unitCalls: Record<string, number> = {};
    env = await setupFlowTest(async (inv) => {
      unitCalls[inv.workItemId] = (unitCalls[inv.workItemId] ?? 0) + 1;
      if (inv.workItemId === 'unit-b' && failUnit2Once) {
        failUnit2Once = false;
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId, success: false, exitCode: 1, error: 'unit-b review failed' });
      }
      return makeAgentResult({
        agent: inv.agent,
        workItemId: inv.workItemId,
        extensions: {
          outputParsed: true,
          structuredOutput: {
            status: 'completed',
            issues: inv.workItemId === 'unit-a'
              ? [{ file: 'crates/a/src/lib.rs', location: '1:1', issue: 'non-idiomatic loop', suggestion: 'use iterator' }]
              : [],
          },
        },
      });
    }, {
      agent: {
        rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
      },
      execution: {
        maxParallelAgents: 1,
      },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify([
        { id: 'unit-a', name: 'Unit A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
        { id: 'unit-b', name: 'Unit B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: [] },
      ]),
    );

    await expect(runIdiomaticReview(env.flowCtx)).rejects.toThrow(/unit-b/);
    expect(unitCalls['unit-a']).toBe(1);
    expect(unitCalls['unit-b']).toBe(1);

    const resumed = await runIdiomaticReview(env.flowCtx);
    expect(resumed.issueCount).toBe(1);
    expect(unitCalls['unit-a']).toBe(1);
    expect(unitCalls['unit-b']).toBe(2);
  });

  it('isolates per-iteration sidecar files and subflow keys across Phase 5 and Phase 7 loop iterations and guards hasIdiomaticTasks', async () => {
    let parityIter = 0;
    let reviewIter = 0;
    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'final-parity-checker') {
        if (inv.workItemId === 'unit-a') parityIter++;
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              fixes: parityIter === 1 && inv.workItemId === 'unit-a'
                ? [{ description: 'iter-1 fix', sourceFile: 'src/a.c', targetFile: 'src/a.rs' }]
                : [],
              coverage: makeScopeCoverage(inv.workItemId, parityIter === 1 && inv.workItemId === 'unit-a'),
            },
          },
        });
      }
      if (inv.agent === 'idiomatic-reviewer') {
        if (inv.workItemId === 'unit-a') reviewIter++;
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          extensions: {
            outputParsed: true,
            structuredOutput: {
              status: 'completed',
              issues: reviewIter === 1 && inv.workItemId === 'unit-a'
                ? [{ file: 'crates/a/src/lib.rs', location: '1:1', issue: 'iter-1 issue', suggestion: 'fix' }]
                : [],
            },
          },
        });
      }
      return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
    }, {
      agent: {
        rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
      },
      execution: {
        maxParallelAgents: 1,
      },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify([
        { id: 'unit-a', name: 'Unit A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
        { id: 'unit-b', name: 'Unit B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: [] },
      ]),
    );

    // Phase 5: iteration 1 vs iteration 2 use distinct checkpoint keys & sidecar files
    const p5Iter1 = await runFinalParityCheck({
      ...env.flowCtx,
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-1', 'final-parity-check'],
    });
    const p5Iter2 = await runFinalParityCheck({
      ...env.flowCtx,
      executionPath: ['aamf-migration', 'final-parity-loop', 'iteration-2', 'final-parity-check'],
    });
    expect(p5Iter1.fixCount).toBe(1);
    expect(p5Iter2.fixCount).toBe(0);
    expect(await fileExists(finalParityUnitArtifactPath(env.ctx, 'unit-a', 'iteration-1'))).toBe(true);
    expect(await fileExists(finalParityUnitArtifactPath(env.ctx, 'unit-a', 'iteration-2'))).toBe(true);

    // Phase 7: iteration 1 vs iteration 2 use distinct checkpoint keys & sidecar files
    const p7Iter1 = await runIdiomaticReview({
      ...env.flowCtx,
      executionPath: ['aamf-migration', 'idiomatic-refactor-loop', 'iteration-1', 'idiomatic-review'],
    });
    const p7Iter2 = await runIdiomaticReview({
      ...env.flowCtx,
      executionPath: ['aamf-migration', 'idiomatic-refactor-loop', 'iteration-2', 'idiomatic-review'],
    });
    expect(p7Iter1.issueCount).toBe(1);
    expect(p7Iter2.issueCount).toBe(0);
    expect(await fileExists(idiomaticReviewUnitArtifactPath(env.ctx, 'unit-a', 'iteration-1'))).toBe(true);
    expect(await fileExists(idiomaticReviewUnitArtifactPath(env.ctx, 'unit-a', 'iteration-2'))).toBe(true);

    // Stale iteration-1 idiomatic-plan output must NOT trigger idiomatic-batches when iteration-2 review has 0 issues
    const stalePlanCtx = {
      ...env.flowCtx,
      getStepOutput: <T,>(stepId: string): T | undefined => {
        if (stepId === 'idiomatic-review') {
          return { outputs: { 'idiomatic-review-aggregate': { issueCount: 0, reviewArtifact: 'r.json' } } } as T;
        }
        if (stepId === 'idiomatic-plan') {
          return { taskCount: 3, taskArtifact: 't.json' } as T;
        }
        return undefined;
      },
    };
    expect(hasIdiomaticTasks(stalePlanCtx)).toBe(false);
  });
});
