/**
 * Phase 2 — Knowledge Base Construction (step-level tests)
 * Phase 3 — Migration Strategy (step-level tests)
 *
 * Tests the individual step functions that replaced the orchestrator's
 * executePhase3() and executePhase4() methods.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { openDb, presentationLineToStorage } from '@jafreck/lore';
import { FlowRunner } from '@cadre-dev/framework/flow';
import { launchKnowledgeBuilder, buildKbChunks, shouldUseChunkedKb } from '../../../src/flow/steps/kb-construction.js';
import type { DependencySummary } from '../../../src/core/task-projector.js';
import {
  computePhase3ContractEpochs,
  launchMigrationPlanner,
  runPhase3Contracts,
  runPhase3Reproject,
  shouldRunPhase3Contracts,
  renderInterfaceContractsMarkdown,
} from '../../../src/flow/steps/planning.js';
import { buildPhase4Subflow, computePhase4Concurrency } from '../../../src/flow/steps/migration.js';
import { Phase4CheckpointAdapter } from '../../../src/flow/checkpoint-adapter.js';
import type { MigrationFlowContext } from '../../../src/flow/context.js';
import type { AgentContext, CompilationUnit, MigrationTask } from '../../../src/agents/types.js';
import { ScenarioPromptCatalog } from '../../../src/agents/prompt-catalog.js';
import { buildScenarioInvocationRequest, toFrameworkInvocation } from '../../../src/core/agent-launcher.js';
import { fileExists } from '../../../src/util/fs.js';
import { ScriptedAgentLauncher } from '../../helpers/scripted-agent-launcher.js';
import {
  commitBaselineTargetFiles,
  setupFlowTest,
  createMockLauncher,
  createFailingLauncher,
  makeAgentResult,
} from '../../helpers/flow-mocks.js';
import type { FlowTestEnv } from '../../helpers/flow-mocks.js';

let env: FlowTestEnv;

afterEach(async () => {
  if (env) await env.cleanup();
});

// ─── Phase 2 — Knowledge Base Construction ──────────────────────────────────

describe('launchKnowledgeBuilder', () => {
  it('should return success when knowledge-builder agent succeeds', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const result = await launchKnowledgeBuilder(env.flowCtx);

    expect(result.phase).toBe(2);
    expect(result.name).toBe('Knowledge Base Construction');
    expect(result.success).toBe(true);
    expect(await fileExists(join(env.ctx.paths.knowledgeBaseDir, 'modules'))).toBe(true);
  });

  it('should throw MigrationError when knowledge-builder fails', async () => {
    const launcherFn = createFailingLauncher(['knowledge-builder']);
    env = await setupFlowTest(launcherFn);

    await expect(launchKnowledgeBuilder(env.flowCtx)).rejects.toThrow(/Phase 2.*failed/);
  });

  it('should skip kb-construction on resume via native Cadre flow checkpoint', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const { FlowRunner, defineFlow, step } = await import('@cadre-dev/framework/flow');
    const { AamfFlowCheckpointAdapter } = await import('../../../src/flow/checkpoint-adapter.js');

    const state = env.checkpoint.getState();
    state.__flowCheckpoint = {
      flowId: 'aamf-migration',
      status: 'running',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: ['aamf-migration/kb-construction'],
      outputs: {},
      executionOutputs: {},
    };
    await env.checkpoint.save(state);

    const miniFlow = defineFlow('aamf-migration', [
      step({ id: 'kb-construction', run: launchKnowledgeBuilder }),
    ]);
    const runner = new FlowRunner<MigrationFlowContext>();
    const res = await runner.run(miniFlow, env.ctx, { checkpoint: new AamfFlowCheckpointAdapter(env.checkpoint) });

    expect(res.status).toBe('completed');
    expect(env.mockLauncher.invocations).toHaveLength(0);
  });

  it('should record token usage from agent result', async () => {
    const launcherFn = createMockLauncher(() => ({
      tokenUsage: { input: 1000, output: 500 },
    }));
    env = await setupFlowTest(launcherFn);

    await launchKnowledgeBuilder(env.flowCtx);

    const total = env.ctx.tokenTracker.getTotal();
    expect(total).toBe(1500);
  });

  it('should take single-agent fast path for small or single-component dependency summaries', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, { kb: { constructionMode: 'full' } });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });

    // Small multi-component codebase (<= 12 files and <= 2000 lines)
    const smallSummary: DependencySummary = {
      fileCount: 6,
      totalLines: 900,
      modules: [
        { id: 'mod-a', files: ['src/a1.ts', 'src/a2.ts', 'src/a3.ts'], lines: 450, symbolCount: 10, symbols: [], dependsOn: [] },
        { id: 'mod-b', files: ['src/b1.ts', 'src/b2.ts', 'src/b3.ts'], lines: 450, symbolCount: 10, symbols: [], dependsOn: [] },
      ],
      connectedComponents: [
        { moduleIds: ['mod-a'], totalLines: 450 },
        { moduleIds: ['mod-b'], totalLines: 450 },
      ],
      sccs: [],
      fileMetrics: {},
    };
    await writeFile(env.ctx.paths.dependencySummaryFile, JSON.stringify(smallSummary));

    const result = await launchKnowledgeBuilder(env.flowCtx);

    expect(result.success).toBe(true);
    expect(env.mockLauncher.invocations).toHaveLength(1);
    expect(env.mockLauncher.invocations[0]!.workItemId).toBe('');

    // Large single-component codebase (connectedComponents.length === 1)
    env.mockLauncher.invocations.length = 0;
    await env.checkpoint.resetAll();
    const singleCompSummary: DependencySummary = {
      fileCount: 40,
      totalLines: 12000,
      modules: [
        { id: 'mono', files: Array.from({ length: 40 }, (_, i) => `src/f${i}.ts`), lines: 12000, symbolCount: 200, symbols: [], dependsOn: [] },
      ],
      connectedComponents: [{ moduleIds: ['mono'], totalLines: 12000 }],
      sccs: [],
      fileMetrics: {},
    };
    await writeFile(env.ctx.paths.dependencySummaryFile, JSON.stringify(singleCompSummary));

    await launchKnowledgeBuilder(env.flowCtx);
    expect(env.mockLauncher.invocations).toHaveLength(1);
  });

  it('should fall back to single-agent fast path if dependency summary is malformed JSON', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(env.ctx.paths.dependencySummaryFile, '{ not valid json');

    const result = await launchKnowledgeBuilder(env.flowCtx);
    expect(result.success).toBe(true);
    expect(env.mockLauncher.invocations).toHaveLength(1);
  });

  it('should run parallel chunk workers then synthesis for large multi-component codebases', async () => {
    const seenContexts: AgentContext[] = [];
    const baseLauncher = createMockLauncher(() => ({ tokenUsage: { input: 200, output: 100 } }));
    const launcherFn = async (inv: Parameters<typeof baseLauncher>[0]) => {
      const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext;
      seenContexts.push(ctxJson);
      if (ctxJson.payload?.synthesisOnly === true) {
        await writeFile(join(env.ctx.paths.knowledgeBaseDir, 'index.md'), '# KB Index\n');
        await writeFile(join(env.ctx.paths.knowledgeBaseDir, 'architecture.md'), '# Architecture\n');
      } else {
        const scope = ctxJson.payload?.chunkScope as { chunkId: string; moduleIds: string[] } | undefined;
        for (const modId of scope?.moduleIds ?? []) {
          await writeFile(join(env.ctx.paths.knowledgeBaseDir, 'modules', `${modId}.md`), `# Module: ${modId}\n`);
        }
      }
      return baseLauncher(inv);
    };
    env = await setupFlowTest(launcherFn, { kb: { constructionMode: 'full' } });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });

    const summary: DependencySummary = {
      fileCount: 24,
      totalLines: 17000,
      modules: [
        { id: 'auth', files: Array.from({ length: 10 }, (_, i) => `src/auth/a${i}.ts`), lines: 6500, symbolCount: 40, symbols: [], dependsOn: [] },
        { id: 'billing', files: Array.from({ length: 10 }, (_, i) => `src/billing/b${i}.ts`), lines: 6500, symbolCount: 40, symbols: [], dependsOn: [] },
        { id: 'utils', files: ['src/utils/u1.ts', 'src/utils/u2.ts', 'src/utils/u3.ts', 'src/utils/u4.ts'], lines: 4000, symbolCount: 15, symbols: [], dependsOn: [] },
      ],
      connectedComponents: [
        { moduleIds: ['auth'], totalLines: 6500 },
        { moduleIds: ['billing'], totalLines: 6500 },
        { moduleIds: ['utils'], totalLines: 4000 },
      ],
      sccs: [],
      fileMetrics: {},
    };
    await writeFile(env.ctx.paths.dependencySummaryFile, JSON.stringify(summary));

    const result = await launchKnowledgeBuilder(env.flowCtx);

    expect(result.phase).toBe(2);
    expect(result.success).toBe(true);
    // 3 chunks (auth=6500, billing=6500, utils=4000 -> auth+utils=10500 > 8000 -> 3 chunks) + 1 synthesis = 4 invocations
    expect(env.mockLauncher.invocations).toHaveLength(4);
    expect(env.ctx.peakConcurrency).toBeGreaterThanOrEqual(1);
    expect(env.ctx.tokenTracker.getTotal()).toBe(1200);

    const chunkContexts = seenContexts.filter(c => c.payload?.synthesisOnly !== true);
    const synthContexts = seenContexts.filter(c => c.payload?.synthesisOnly === true);
    expect(chunkContexts).toHaveLength(3);
    expect(synthContexts).toHaveLength(1);

    for (const chunkCtx of chunkContexts) {
      expect(chunkCtx.taskId).toMatch(/^kb-chunk-\d+$/);
      expect(Array.isArray(chunkCtx.payload?.moduleGroups)).toBe(true);
      expect(chunkCtx.payload?.chunkScope).toBeDefined();
    }

    const synthCtx = synthContexts[0]!;
    expect(synthCtx.taskId).toBe('kb-synthesis');
    const moduleDocs = synthCtx.payload?.moduleDocs as string[];
    expect(moduleDocs).toHaveLength(3);
    expect(moduleDocs.some(p => p.endsWith('auth.md'))).toBe(true);
    expect(moduleDocs.some(p => p.endsWith('billing.md'))).toBe(true);
    expect(moduleDocs.some(p => p.endsWith('utils.md'))).toBe(true);
  });

  it('should fail Phase 2 without running synthesis if any chunk worker fails', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.workItemId === 'kb-chunk-1') {
        return { success: false, exitCode: 1, error: 'worker crashed', tokenUsage: { input: 50, output: 10 } };
      }
      return { tokenUsage: { input: 100, output: 50 } };
    });
    env = await setupFlowTest(launcherFn, { kb: { constructionMode: 'full' } });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });

    const summary: DependencySummary = {
      fileCount: 20,
      totalLines: 12000,
      modules: [
        { id: 'm1', files: Array.from({ length: 10 }, (_, i) => `src/m1_${i}.ts`), lines: 6000, symbolCount: 20, symbols: [], dependsOn: [] },
        { id: 'm2', files: Array.from({ length: 10 }, (_, i) => `src/m2_${i}.ts`), lines: 6000, symbolCount: 20, symbols: [], dependsOn: [] },
      ],
      connectedComponents: [
        { moduleIds: ['m1'], totalLines: 6000 },
        { moduleIds: ['m2'], totalLines: 6000 },
      ],
      sccs: [],
      fileMetrics: {},
    };
    await writeFile(env.ctx.paths.dependencySummaryFile, JSON.stringify(summary));

    await expect(launchKnowledgeBuilder(env.flowCtx)).rejects.toThrow(/kb-chunk-1 failed: worker crashed/);
    // Synthesis must NOT have run
    expect(env.mockLauncher.invocations.some(i => i.workItemId === 'kb-synthesis')).toBe(false);
    // Tokens from both workers were still recorded
    expect(env.ctx.tokenTracker.getTotal()).toBe(210);
  });

  it('should fail cleanly when synthesis succeeds but index.md is missing', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, { kb: { constructionMode: 'full' } });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });

    const summary: DependencySummary = {
      fileCount: 20,
      totalLines: 12000,
      modules: [
        { id: 'm1', files: Array.from({ length: 10 }, (_, i) => `src/m1_${i}.ts`), lines: 6000, symbolCount: 20, symbols: [], dependsOn: [] },
        { id: 'm2', files: Array.from({ length: 10 }, (_, i) => `src/m2_${i}.ts`), lines: 6000, symbolCount: 20, symbols: [], dependsOn: [] },
      ],
      connectedComponents: [
        { moduleIds: ['m1'], totalLines: 6000 },
        { moduleIds: ['m2'], totalLines: 6000 },
      ],
      sccs: [],
      fileMetrics: {},
    };
    await writeFile(env.ctx.paths.dependencySummaryFile, JSON.stringify(summary));

    await expect(launchKnowledgeBuilder(env.flowCtx)).rejects.toThrow(/synthesis did not produce index\.md/);
  });

  it('should fail cleanly when synthesis invocation itself fails', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.workItemId === 'kb-synthesis') {
        return { success: false, exitCode: 1, error: 'synthesis error' };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn, { kb: { constructionMode: 'full' } });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });

    const summary: DependencySummary = {
      fileCount: 20,
      totalLines: 12000,
      modules: [
        { id: 'm1', files: Array.from({ length: 10 }, (_, i) => `src/m1_${i}.ts`), lines: 6000, symbolCount: 20, symbols: [], dependsOn: [] },
        { id: 'm2', files: Array.from({ length: 10 }, (_, i) => `src/m2_${i}.ts`), lines: 6000, symbolCount: 20, symbols: [], dependsOn: [] },
      ],
      connectedComponents: [
        { moduleIds: ['m1'], totalLines: 6000 },
        { moduleIds: ['m2'], totalLines: 6000 },
      ],
      sccs: [],
      fileMetrics: {},
    };
    await writeFile(env.ctx.paths.dependencySummaryFile, JSON.stringify(summary));

    await expect(launchKnowledgeBuilder(env.flowCtx)).rejects.toThrow(/Knowledge base synthesis failed: synthesis error/);
  });

  it('buildKbChunks packs small components and respects maxChunks cap', () => {
    const modules = Array.from({ length: 20 }, (_, i) => ({
      id: `mod-${i}`,
      files: Array.from({ length: 10 }, (__, j) => `src/m${i}/f${j}.ts`),
      lines: 2000,
      symbolCount: 20,
      symbols: [],
      dependsOn: [],
    }));
    const summary: DependencySummary = {
      fileCount: 200,
      totalLines: 40000,
      modules,
      connectedComponents: modules.map(m => ({ moduleIds: [m.id], totalLines: m.lines })),
      sccs: [],
      fileMetrics: {},
    };

    const chunks = buildKbChunks(summary, { maxFilesPerChunk: 15, maxLinesPerChunk: 3000, maxChunks: 4 });
    expect(chunks).toHaveLength(4);
    const totalModules = chunks.reduce((sum, c) => sum + c.moduleIds.length, 0);
    expect(totalModules).toBe(20);
    // Balanced distribution across the 4 capped chunks (5 each)
    expect(chunks.map(c => c.moduleIds.length).sort((a, b) => a - b)).toEqual([5, 5, 5, 5]);
  });

  it('shouldUseChunkedKb enables chunking for a large single connected component with multiple modules', () => {
    const singleComponentMultiModule: DependencySummary = {
      fileCount: 106,
      totalLines: 73305,
      modules: [
        { id: 'c0', files: ['lib/common/a.c'], lines: 40000, symbolCount: 100, symbols: [], dependsOn: ['c1'] },
        { id: 'c1', files: ['lib/compress/b.c'], lines: 33305, symbolCount: 100, symbols: [], dependsOn: [] },
      ],
      connectedComponents: [{ moduleIds: ['c0', 'c1'], totalLines: 73305 }],
      sccs: [],
      fileMetrics: {},
    };
    expect(shouldUseChunkedKb(singleComponentMultiModule)).toBe(true);

    const singleModuleLarge: DependencySummary = {
      fileCount: 40,
      totalLines: 12000,
      modules: [
        { id: 'mono', files: Array.from({ length: 40 }, (_, i) => `src/f${i}.ts`), lines: 12000, symbolCount: 200, symbols: [], dependsOn: [] },
      ],
      connectedComponents: [{ moduleIds: ['mono'], totalLines: 12000 }],
      sccs: [],
      fileMetrics: {},
    };
    expect(shouldUseChunkedKb(singleModuleLarge)).toBe(false);
  });

  it('buildKbChunks splits a Zstd-like giant single connected component into balanced unbounded chunks with cross-chunk dependencies', () => {
    const dirSpecs = [
      { dir: 'lib/common', count: 20, linesPerMod: 500 },
      { dir: 'lib/compress', count: 45, linesPerMod: 850 },
      { dir: 'lib/decompress', count: 18, linesPerMod: 700 },
      { dir: 'lib/dictBuilder', count: 12, linesPerMod: 650 },
      { dir: 'lib/legacy', count: 10, linesPerMod: 465 },
    ];

    const modules: DependencySummary['modules'] = [];
    let modIdx = 0;
    for (const spec of dirSpecs) {
      for (let i = 0; i < spec.count; i++) {
        const id = `c${modIdx}`;
        const dependsOn = modIdx > 0 ? [`c0`, `c${modIdx - 1}`] : [];
        modules.push({
          id,
          files: [`${spec.dir}/mod_${i}.c`],
          lines: spec.linesPerMod,
          symbolCount: 15,
          symbols: [],
          dependsOn,
        });
        modIdx++;
      }
    }

    const totalLines = modules.reduce((sum, m) => sum + m.lines, 0);
    expect(modules.length).toBe(105);
    expect(totalLines).toBeGreaterThan(70000);

    const summary: DependencySummary = {
      fileCount: 105,
      totalLines,
      modules,
      connectedComponents: [{ moduleIds: modules.map(m => m.id), totalLines }],
      sccs: [],
      fileMetrics: {},
    };

    expect(shouldUseChunkedKb(summary)).toBe(true);

    const chunks = buildKbChunks(summary);

    // With raised caps (30 files / 8000 lines), a 105-file / 73k-line codebase packs into ~10-12 balanced chunks
    expect(chunks.length).toBeGreaterThanOrEqual(9);
    expect(chunks.length).toBeLessThanOrEqual(15);

    // Every module appears in exactly one chunk
    const seenModules = new Set<string>();
    for (const chunk of chunks) {
      expect(chunk.files.length).toBeLessThanOrEqual(30);
      expect(chunk.totalLines).toBeLessThanOrEqual(8000);
      for (const id of chunk.moduleIds) {
        expect(seenModules.has(id)).toBe(false);
        seenModules.add(id);
      }
    }
    expect(seenModules.size).toBe(105);

    // Cross-chunk dependencies only reference other chunks, never self, and preserve 100% of cross-chunk edges
    const moduleToChunk = new Map<string, string>();
    for (const chunk of chunks) {
      for (const id of chunk.moduleIds) moduleToChunk.set(id, chunk.chunkId);
    }
    const recordedCrossEdges = new Set<string>();
    const chunksWithCrossDeps = chunks.filter(c => c.crossChunkDependencies.length > 0);
    expect(chunksWithCrossDeps.length).toBeGreaterThan(0);
    for (const chunk of chunksWithCrossDeps) {
      for (const entry of chunk.crossChunkDependencies) {
        expect(chunk.moduleIds).toContain(entry.moduleId);
        expect(entry.dependsOn.length).toBeGreaterThan(0);
        for (const dep of entry.dependsOn) {
          expect(dep.chunkId).not.toBe(chunk.chunkId);
          expect(moduleToChunk.get(dep.moduleId)).toBe(dep.chunkId);
          recordedCrossEdges.add(`${entry.moduleId}->${dep.moduleId}`);
        }
      }
    }
    for (const mod of modules) {
      const modChunk = moduleToChunk.get(mod.id)!;
      for (const depId of mod.dependsOn) {
        const depChunk = moduleToChunk.get(depId);
        if (depChunk && depChunk !== modChunk) {
          expect(
            recordedCrossEdges.has(`${mod.id}->${depId}`),
            `Missing cross-chunk dependency ${mod.id} -> ${depId}`,
          ).toBe(true);
        }
      }
    }
  });

  it('launchKnowledgeBuilder passes crossChunkDependencies in chunkScope for a split single component', async () => {
    const seenContexts: AgentContext[] = [];
    const baseLauncher = createMockLauncher();
    const launcherFn = async (inv: Parameters<typeof baseLauncher>[0]) => {
      const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext;
      seenContexts.push(ctxJson);
      if (ctxJson.payload?.synthesisOnly === true) {
        await writeFile(join(env.ctx.paths.knowledgeBaseDir, 'index.md'), '# KB Index\n');
      } else {
        const scope = ctxJson.payload?.chunkScope as { moduleIds: string[] } | undefined;
        for (const modId of scope?.moduleIds ?? []) {
          await writeFile(join(env.ctx.paths.knowledgeBaseDir, 'modules', `${modId}.md`), `# Module: ${modId}\n`);
        }
      }
      return baseLauncher(inv);
    };
    env = await setupFlowTest(launcherFn, { kb: { constructionMode: 'full' } });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });

    const summary: DependencySummary = {
      fileCount: 16,
      totalLines: 13500,
      modules: [
        { id: 'common-a', files: Array.from({ length: 4 }, (_, i) => `lib/common/a${i}.c`), lines: 4500, symbolCount: 20, symbols: [], dependsOn: [] },
        { id: 'compress-a', files: Array.from({ length: 6 }, (_, i) => `lib/compress/c${i}.c`), lines: 4500, symbolCount: 25, symbols: [], dependsOn: ['common-a'] },
        { id: 'decompress-a', files: Array.from({ length: 6 }, (_, i) => `lib/decompress/d${i}.c`), lines: 4500, symbolCount: 25, symbols: [], dependsOn: ['common-a'] },
      ],
      connectedComponents: [
        { moduleIds: ['common-a', 'compress-a', 'decompress-a'], totalLines: 13500 },
      ],
      sccs: [],
      fileMetrics: {},
    };
    await writeFile(env.ctx.paths.dependencySummaryFile, JSON.stringify(summary));

    const result = await launchKnowledgeBuilder(env.flowCtx);
    expect(result.success).toBe(true);

    const chunkContexts = seenContexts.filter(c => c.payload?.synthesisOnly !== true);
    expect(chunkContexts.length).toBeGreaterThanOrEqual(2);

    const allCrossDeps = chunkContexts.flatMap((c) => {
      const scope = c.payload?.chunkScope as {
        crossChunkDependencies?: Array<{ moduleId: string; dependsOn: Array<{ moduleId: string; chunkId: string }> }>;
      } | undefined;
      return scope?.crossChunkDependencies ?? [];
    });
    expect(allCrossDeps.some(dep =>
      (dep.moduleId === 'compress-a' || dep.moduleId === 'decompress-a') &&
      dep.dependsOn.some(d => d.moduleId === 'common-a'),
    )).toBe(true);
  });
});

// ─── Phase 3 — Migration Strategy ───────────────────────────────────────────

describe('launchMigrationPlanner', () => {
  it('should return success when migration-planner agent succeeds', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const result = await launchMigrationPlanner(env.flowCtx);

    expect(result.phase).toBe(3);
    expect(result.name).toBe('Migration Strategy');
    expect(result.success).toBe(true);
  });

  it('should throw MigrationError when migration-planner fails', async () => {
    const launcherFn = createFailingLauncher(['migration-planner']);
    env = await setupFlowTest(launcherFn);

    await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow(/Phase 3.*failed/);
  });

  it('skips phase-3-strategy on resume via native Cadre flow checkpoint', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const { FlowRunner, defineFlow, step } = await import('@cadre-dev/framework/flow');
    const { AamfFlowCheckpointAdapter } = await import('../../../src/flow/checkpoint-adapter.js');
    const { runPhase3Strategy, runPhase3Scaffold } = await import('../../../src/flow/steps/planning.js');

    const state = env.checkpoint.getState();
    state.__flowCheckpoint = {
      flowId: 'aamf-migration',
      status: 'running',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: ['aamf-migration/phase-3-strategy'],
      outputs: { 'phase-3-strategy': { strategyPath: env.ctx.paths.strategyFile, hasCompetingStrategies: false } },
      executionOutputs: {},
    };
    await env.checkpoint.save(state);

    const miniFlow = defineFlow('aamf-migration', [
      step({ id: 'phase-3-strategy', run: runPhase3Strategy }),
      step({ id: 'phase-3-scaffold', dependsOn: ['phase-3-strategy'], run: runPhase3Scaffold }),
    ]);
    const runner = new FlowRunner<MigrationFlowContext>();
    const res = await runner.run(miniFlow, env.ctx, { checkpoint: new AamfFlowCheckpointAdapter(env.checkpoint) });

    expect(res.status).toBe('completed');
    const plannerInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'migration-planner');
    expect(plannerInvocations).toHaveLength(0);
  });

  it('persists a read-only adjudicator response before completing planning', async () => {
    const scripted = new ScriptedAgentLauncher();
    const catalog = await ScenarioPromptCatalog.load();
    env = await setupFlowTest(async invocation => {
      const result = await scripted.launchAgent(invocation);
      if (invocation.agent === 'adjudicator') {
        const context = JSON.parse(await readFile(invocation.contextPath, 'utf-8'));
        const prompt = catalog.get('adjudicator');
        const request = buildScenarioInvocationRequest(toFrameworkInvocation(invocation), env.tempDir);
        expect(context).not.toHaveProperty('outputPath');
        expect(prompt.capabilities).not.toContain('write');
        expect(prompt.capabilities).not.toContain('execute');
        expect(prompt.instructions).toContain('AAMF validates your decision and persists the report itself');
        expect(request).toContain('Do not create or modify files. Set outputFiles to []');
        expect(request).not.toContain(invocation.outputPath);
        expect(result.success).toBe(true);
        expect(result.outputExists).toBe(false);
        expect(result.extensions.outputFiles).toEqual([]);
        expect(await fileExists(invocation.outputPath)).toBe(false);
      }
      return result;
    });
    await writeFile(env.ctx.paths.competingStrategiesFile, '# Strategy A\n\n# Strategy B\n');

    const result = await launchMigrationPlanner(env.flowCtx);

    const adjudicatorInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'adjudicator');
    expect(adjudicatorInvocations).toHaveLength(1);
    expect(result.success).toBe(true);
    const report = await readFile(join(env.ctx.paths.artifactsAdjudicationDir, 'adjudication-result.md'), 'utf-8');
    expect(report).toContain('## Selected Option\n\nStrategy A');
    expect(report).toContain('Dependency-led migration preserves shared-state contracts.');
    expect(report).toContain('Later complete CLI usability');
    expect(report).toContain('Integration defects');
    expect(report).toContain('Independent interoperability fixtures');
  });

  it.each([
    undefined,
    { status: 'completed', outputFiles: [] },
    { status: 'completed', outputFiles: [], decision: { selectedOption: 'Strategy A' } },
  ])('rejects missing or malformed adjudicator decisions: %j', async (structuredOutput) => {
    env = await setupFlowTest(createMockLauncher(invocation => invocation.agent === 'adjudicator'
      ? { extensions: { outputParsed: true, structuredOutput } }
      : {}));
    await writeFile(env.ctx.paths.competingStrategiesFile, '# Strategy A\n\n# Strategy B\n');

    await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow('Invalid adjudicator decision');

    expect(await fileExists(join(env.ctx.paths.artifactsAdjudicationDir, 'adjudication-result.md'))).toBe(false);
  });

  it('does not treat a failed adjudication as completed when it includes a decision', async () => {
    const scripted = new ScriptedAgentLauncher();
    env = await setupFlowTest(async invocation => {
      const result = await scripted.launchAgent(invocation);
      if (invocation.agent === 'adjudicator') {
        result.success = false;
        result.error = 'Agent reported status "failed"';
        result.extensions.structuredOutput!.status = 'failed';
      }
      return result;
    });
    await writeFile(env.ctx.paths.competingStrategiesFile, '# Competing strategies\n');

    await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow('Agent reported status "failed"');

    expect(await fileExists(join(env.ctx.paths.artifactsAdjudicationDir, 'adjudication-result.md'))).toBe(false);
  });

  it('does not complete planning when the runtime cannot persist the decision', async () => {
    const scripted = new ScriptedAgentLauncher();
    env = await setupFlowTest(invocation => scripted.launchAgent(invocation));
    await writeFile(env.ctx.paths.competingStrategiesFile, '# Competing strategies\n');
    await mkdir(join(env.ctx.paths.artifactsAdjudicationDir, 'adjudication-result.md'), { recursive: true });

    await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow();
  });

  it('should generate scaffold when compilation-units.json exists', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    // Write compilation-units.json to trigger scaffold generation
    const planningDir = env.ctx.paths.artifactsPlanningDir;
    await mkdir(planningDir, { recursive: true });
    const compilationUnitsFile = join(planningDir, 'compilation-units.json');
    await writeFile(compilationUnitsFile, JSON.stringify([
      {
        id: 'cu-1', name: 'Main', targetPath: 'src',
        sourceFiles: ['src/main.py'], dependsOn: [],
      },
    ]));

    const result = await launchMigrationPlanner(env.flowCtx);

    expect(result.success).toBe(true);
    expect(await env.ctx.targetChanges.has('phase-3-scaffold')).toBe(false);
  });

  it('re-projects tasks-merged.json and compilation-units.json and feeds re-projected tasks into Phase 4', async () => {
    const baseLauncher = createMockLauncher();
    const capturedMigratorContexts: AgentContext[] = [];
    const launcherFn = async (invocation: Parameters<typeof baseLauncher>[0]) => {
      if (invocation.agent === 'code-migrator') {
        capturedMigratorContexts.push(JSON.parse(await readFile(invocation.contextPath, 'utf-8')) as AgentContext);
      }
      if (invocation.agent === 'migration-planner') {
        const planningDir = env.ctx.paths.artifactsPlanningDir;
        await mkdir(planningDir, { recursive: true });
        await writeFile(env.ctx.paths.strategyFile, '# Strategy\n');
        await writeFile(join(planningDir, 'compilation-units.json'), JSON.stringify([
          {
            id: 'core', name: 'Core', targetPath: 'crates/core',
            sourceFiles: ['src/core.c'], dependsOn: [],
          },
          {
            id: 'app', name: 'App', targetPath: 'crates/app',
            sourceFiles: ['src/app.c'], dependsOn: [],
          },
        ] satisfies CompilationUnit[], null, 2));
      }
      return baseLauncher(invocation);
    };

    env = await setupFlowTest(launcherFn, {
      source: { language: 'c' },
      target: { language: 'rust' },
    });
    const repoPath = env.ctx.config.source.path;

    // Populate a real Lore SQLite KB with cross-unit dependency app -> core
    const db = openDb(env.ctx.paths.kbDbFile);
    db.prepare(`INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('', 0)`).run();
    const coreFileId = Number(db.prepare('INSERT INTO files (path, language) VALUES (?, ?)').run(`${repoPath}/src/core.c`, 'c').lastInsertRowid);
    const appFileId = Number(db.prepare('INSERT INTO files (path, language) VALUES (?, ?)').run(`${repoPath}/src/app.c`, 'c').lastInsertRowid);
    const coreSymId = Number(db.prepare(
      'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
    ).run(coreFileId, 'core_fn', 'function', presentationLineToStorage(1), presentationLineToStorage(80)).lastInsertRowid);
    const appSymId = Number(db.prepare(
      'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
    ).run(appFileId, 'app_fn', 'function', presentationLineToStorage(1), presentationLineToStorage(80)).lastInsertRowid);
    db.prepare(
      `INSERT INTO symbol_refs (caller_id, callee_id, callee_name, call_line, file_id, resolution_method)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(appSymId, coreSymId, 'core_fn', presentationLineToStorage(10), appFileId, 'name_unique');
    db.close();

    const planResult = await launchMigrationPlanner(env.flowCtx);
    expect(planResult.success).toBe(true);
    expect(planResult.outputPath).toBe(env.ctx.paths.strategyFile);
    expect(planResult.reprojectedTaskGraph).toBeDefined();
    expect(planResult.reprojectedTaskGraph?.taskCount).toBe(2);
    expect(planResult.reprojectedTaskGraph?.compilationUnitCount).toBe(2);

    // Persisted tasks-merged.json and compilation-units.json reflect re-projection
    const persistedTasks = JSON.parse(
      await readFile(join(env.ctx.paths.artifactsPlanningDir, 'tasks-merged.json'), 'utf-8'),
    ) as MigrationTask[];
    const persistedUnits = JSON.parse(
      await readFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), 'utf-8'),
    ) as CompilationUnit[];

    expect(persistedTasks).toHaveLength(2);
    const coreTask = persistedTasks.find(t => t.sourceFiles.includes(`${repoPath}/src/core.c`))!;
    const appTask = persistedTasks.find(t => t.sourceFiles.includes(`${repoPath}/src/app.c`))!;
    expect(coreTask.compilationUnit).toBe('core');
    expect(coreTask.targetFiles).toEqual([join(env.ctx.config.target.outputPath, 'crates/core/src/core.rs')]);
    expect(appTask.compilationUnit).toBe('app');
    expect(appTask.targetFiles).toEqual([join(env.ctx.config.target.outputPath, 'crates/app/src/app.rs')]);
    expect(persistedUnits.find(u => u.id === 'app')!.dependsOn).toContain('core');

    // Phase 4 receives the explicit reprojected TaskGraphArtifactRef from Phase 3
    const subflow = await buildPhase4Subflow(env.flowCtx, planResult.reprojectedTaskGraph);
    const runner = new FlowRunner<MigrationFlowContext>();
    const runResult = await runner.run(subflow, env.ctx, {
      checkpoint: new Phase4CheckpointAdapter(env.checkpoint),
      concurrency: computePhase4Concurrency(env.ctx),
    });
    expect(runResult.status).toBe('completed');

    const migratorInvs = env.mockLauncher.invocations.filter(i => i.agent === 'code-migrator');
    expect(migratorInvs).toHaveLength(2);
    const contexts = capturedMigratorContexts;
    const unitIds = contexts
      .map(c => String((c.payload?.taskScope as Record<string, unknown> | undefined)?.compilationUnit))
      .sort((a, b) => a.localeCompare(b));
    expect(unitIds).toEqual(['app', 'core']);
    expect(contexts.every(c => c.inputFiles.includes(env.ctx.paths.strategyFile))).toBe(true);

    // On resume without step output ref, Phase 4 discovers re-projected tasks-merged.json from disk
    const resumedSubflow = await buildPhase4Subflow(env.flowCtx);
    const resumedTaskIds = resumedSubflow.nodes
      .map(n => /^epoch-\d+-task-(.+)-integrate$/.exec(n.id)?.[1])
      .filter((id): id is string => Boolean(id))
      .sort();
    expect(resumedTaskIds).toEqual(persistedTasks.map(t => t.id).sort());
  });
});

// ─── Phase 3.5 — Compiled Per-Unit Target Interface Contracts ───────────────

describe('runPhase3Contracts', () => {
  it('shouldRunPhase3Contracts reflects options.interfaceContracts.enabled (default false)', async () => {
    env = await setupFlowTest(createMockLauncher());
    expect(shouldRunPhase3Contracts(env.flowCtx)).toBe(false);
    await env.cleanup();

    env = await setupFlowTest(createMockLauncher(), {
      pipeline: { interfaceContracts: { enabled: false } },
    });
    expect(shouldRunPhase3Contracts(env.flowCtx)).toBe(false);
    await env.cleanup();

    env = await setupFlowTest(createMockLauncher(), {
      pipeline: { interfaceContracts: { enabled: true } },
    });
    expect(shouldRunPhase3Contracts(env.flowCtx)).toBe(true);
  });

  it('skips cleanly when compilation-units.json is absent or empty', async () => {
    env = await setupFlowTest(createMockLauncher(), {
      pipeline: { interfaceContracts: { enabled: true } },
    });

    const absent = await runPhase3Contracts(env.flowCtx);
    expect(absent).toEqual({ unitCount: 0, contractCount: 0 });
    expect(env.mockLauncher.invocations).toHaveLength(0);

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), '[]');
    const empty = await runPhase3Contracts(env.flowCtx);
    expect(empty).toEqual({ unitCount: 0, contractCount: 0 });
    expect(env.mockLauncher.invocations).toHaveLength(0);
  });

  it('runs interface-contract-designer in topological order, passes transitive upstreamContracts, verifies build, indexes accepted files, and persists artifacts', async () => {
    const unitOrder: string[] = [];
    const seenUpstreamByUnit = new Map<string, string[]>();
    const indexedBatches: string[][] = [];

    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent !== 'interface-contract-designer') return {};
      const unitId = inv.workItemId.replace(/^contract-/, '');
      unitOrder.push(unitId);
      const relFile = `crates/${unitId}/src/contract.rs`;
      return {
        extensions: {
          outputParsed: true,
          outputFiles: [relFile],
          structuredOutput: {
            status: 'completed',
            outputFiles: [relFile],
            contracts: [
              {
                name: `${unitId}_Api`,
                kind: 'trait',
                modulePath: relFile,
                signature: `pub trait ${unitId}_Api {}`,
                notes: `Public API for ${unitId}`,
              },
            ],
            errorTypes: [`${unitId}Error`],
            notes: `Compiled contract for ${unitId}`,
          },
        },
      };
    });

    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'interface-contract-designer') {
        const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext;
        const unit = ctxJson.payload?.unit as CompilationUnit;
        const upstream = (ctxJson.payload?.upstreamContracts as Array<{ unitId: string }>) ?? [];
        seenUpstreamByUnit.set(unit.id, upstream.map(u => u.unitId));

        // Write a real target file so shadow-Git records changedPaths
        const contractFile = join(env.ctx.config.target.outputPath, 'crates', unit.id, 'src', 'contract.rs');
        await mkdir(join(contractFile, '..'), { recursive: true });
        await writeFile(contractFile, `pub trait ${unit.id}_Api {}\n`, 'utf-8');
      }
      return launcherFn(inv);
    }, {
      target: {
        language: 'rust',
        buildCommand: 'true',
      },
      pipeline: {
        interfaceContracts: { enabled: true },
      },
    });

    env.ctx.targetIndexer = {
      updateForFiles: async (files: string[]) => {
        indexedBatches.push([...files]);
      },
      invalidate: async () => {},
    } as unknown as MigrationFlowContext['targetIndexer'];

    // Intentionally list units in reverse dependency order: app -> mid -> core
    const units: CompilationUnit[] = [
      { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['mid'] },
      { id: 'mid', name: 'Mid', targetPath: 'crates/mid', sourceFiles: ['src/mid.c'], dependsOn: ['core'] },
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify(units, null, 2));

    const result = await runPhase3Contracts(env.flowCtx);

    expect(unitOrder).toEqual(['core', 'mid', 'app']);
    expect(seenUpstreamByUnit.get('core')).toEqual([]);
    expect(seenUpstreamByUnit.get('mid')).toEqual(['core']);
    expect(seenUpstreamByUnit.get('app')).toEqual(['core', 'mid']);
    expect(result.unitCount).toBe(3);
    expect(result.contractCount).toBe(3);
    expect(result.contractsJsonPath).toBe(join(env.ctx.paths.artifactsPlanningDir, 'interface-contracts.json'));
    expect(result.contractsMarkdownPath).toBe(join(env.ctx.paths.artifactsPlanningDir, 'interface-contracts.md'));

    // Persisted JSON & Markdown contracts exist and contain all units
    const persistedJson = JSON.parse(await readFile(result.contractsJsonPath!, 'utf-8')) as Array<{ unitId: string }>;
    expect(persistedJson.map(c => c.unitId)).toEqual(['core', 'mid', 'app']);
    const persistedMd = await readFile(result.contractsMarkdownPath!, 'utf-8');
    expect(persistedMd).toContain('# Target Interface Contracts');
    expect(persistedMd).toContain('core_Api');
    expect(persistedMd).toContain('mid_Api');
    expect(persistedMd).toContain('app_Api');
    expect(persistedMd).toContain('coreError');

    // Target index was updated both between units and with accepted changedPaths
    expect(indexedBatches.length).toBeGreaterThanOrEqual(3);
    const finalIndexed = indexedBatches[indexedBatches.length - 1]!;
    expect(finalIndexed.some(f => f.endsWith(join('crates', 'core', 'src', 'contract.rs')))).toBe(true);
    expect(finalIndexed.some(f => f.endsWith(join('crates', 'app', 'src', 'contract.rs')))).toBe(true);
    expect(await env.ctx.targetChanges.has('phase-3-contracts')).toBe(false);

    // Phase 4 code-migrator context automatically includes interface-contracts.md
    const migratorCtx = env.ctx.contextBuilder.assembleContext('code-migrator', 4, 'task-001', {
      sourceFiles: ['src/core.c'],
      targetFiles: ['crates/core/src/core.rs'],
    });
    expect(migratorCtx.context.inputFiles).toContain(result.contractsMarkdownPath);
  });

  it('rolls back shadow-Git transaction cleanly when build verification or agent output fails', async () => {
    const units: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    // Case 1: buildCommand failure rolls back written contract file
    env = await setupFlowTest(async (inv) => {
      const contractFile = join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'contract.rs');
      await mkdir(join(contractFile, '..'), { recursive: true });
      await writeFile(contractFile, 'broken rust syntax !!!\n', 'utf-8');
      return createMockLauncher(() => ({
        extensions: {
          outputParsed: true,
          outputFiles: ['crates/core/src/contract.rs'],
          structuredOutput: { status: 'completed', outputFiles: ['crates/core/src/contract.rs'], contracts: [], errorTypes: [] },
        },
      }))(inv);
    }, {
      target: { language: 'rust', buildCommand: 'false' },
      pipeline: { interfaceContracts: { enabled: true } },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify(units));

    await expect(runPhase3Contracts(env.flowCtx)).rejects.toThrow(/Interface contract build verification failed/);
    expect(await env.ctx.targetChanges.has('phase-3-contracts')).toBe(false);
    expect(await fileExists(join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'contract.rs'))).toBe(false);
    expect(await fileExists(join(env.ctx.paths.artifactsPlanningDir, 'interface-contracts.json'))).toBe(false);
    await env.cleanup();

    // Case 2: invalid structured output rolls back cleanly
    env = await setupFlowTest(createMockLauncher(() => ({
      extensions: {
        outputParsed: true,
        structuredOutput: { status: 'completed', contracts: [{ name: '' }] },
      },
    })), {
      pipeline: { interfaceContracts: { enabled: true } },
    });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify(units));

    await expect(runPhase3Contracts(env.flowCtx)).rejects.toThrow(/Invalid interface-contract-designer output/);
    expect(await env.ctx.targetChanges.has('phase-3-contracts')).toBe(false);
    await env.cleanup();

    // Case 3: non-completed status rolls back cleanly
    env = await setupFlowTest(createMockLauncher(() => ({
      extensions: {
        outputParsed: true,
        structuredOutput: { status: 'needs-review', outputFiles: [], contracts: [], errorTypes: [] },
      },
    })), {
      pipeline: { interfaceContracts: { enabled: true } },
    });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify(units));

    await expect(runPhase3Contracts(env.flowCtx)).rejects.toThrow(/did not complete for unit core/);
    expect(await env.ctx.targetChanges.has('phase-3-contracts')).toBe(false);
    await env.cleanup();

    // Case 4: agent process failure rolls back cleanly
    env = await setupFlowTest(createFailingLauncher(['interface-contract-designer'], 'agent boom'), {
      pipeline: { interfaceContracts: { enabled: true } },
    });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify(units));

    await expect(runPhase3Contracts(env.flowCtx)).rejects.toThrow(/agent boom/);
    expect(await env.ctx.targetChanges.has('phase-3-contracts')).toBe(false);
    await env.cleanup();

    // Case 5: cyclic compilation units roll back cleanly with MigrationError
    env = await setupFlowTest(createMockLauncher(), {
      pipeline: { interfaceContracts: { enabled: true } },
    });
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
      { id: 'a', name: 'A', targetPath: 'crates/a', sourceFiles: ['a.c'], dependsOn: ['b'] },
      { id: 'b', name: 'B', targetPath: 'crates/b', sourceFiles: ['b.c'], dependsOn: ['a'] },
    ]));

    await expect(runPhase3Contracts(env.flowCtx)).rejects.toThrow(/Circular dependency/);
    expect(await env.ctx.targetChanges.has('phase-3-contracts')).toBe(false);
  });

  it('renderInterfaceContractsMarkdown handles empty lists and notes cleanly', () => {
    const md = renderInterfaceContractsMarkdown([
      {
        unitId: 'core',
        unitName: 'Core',
        targetPath: 'crates/core',
        dependsOn: [],
        outputFiles: [],
        contracts: [],
        errorTypes: [],
      },
    ]);
    expect(md).toContain('## Unit: Core (`core`)');
    expect(md).toContain('**Depends on:** none');
    expect(md).toContain('**Error types:** none');
  });

  it('runPhase3Contracts retries interface-contract-designer when initial build verification fails and succeeds on recovery', async () => {
    const units = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['lib/core.c'], dependsOn: [] },
    ];
    let contractAttempts = 0;
    env = await setupFlowTest(async (inv) => {
      contractAttempts++;
      const marker = join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'ok.marker');
      await mkdir(join(marker, '..'), { recursive: true });
      if (contractAttempts >= 2) {
        await writeFile(marker, 'ok\n', 'utf-8');
      }
      return createMockLauncher(() => ({
        extensions: {
          outputParsed: true,
          outputFiles: ['crates/core/src/lib.rs'],
          structuredOutput: {
            status: 'completed',
            outputFiles: ['crates/core/src/lib.rs'],
            contracts: [{ name: 'CoreError', kind: 'error', modulePath: 'crates/core/src/lib.rs', signature: 'pub enum CoreError {}' }],
            errorTypes: ['CoreError'],
          },
        },
      }))(inv);
    }, {
      target: { language: 'rust', buildCommand: 'test -f crates/core/src/ok.marker' },
      agent: {
        rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 1 },
      },
      execution: {
        maxRetriesPerTask: 2,
      },
      pipeline: {
        interfaceContracts: { enabled: true },
      },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify(units));

    const result = await runPhase3Contracts(env.flowCtx);
    expect(contractAttempts).toBe(2);
    expect(result.unitCount).toBe(1);
    expect(result.contractCount).toBe(1);
    expect(await fileExists(join(env.ctx.paths.artifactsPlanningDir, 'interface-contracts.json'))).toBe(true);
  });

  it('launchKnowledgeBuilder retries transient transport errors in parallel chunk workers', async () => {
    let chunk0Calls = 0;
    env = await setupFlowTest(async (inv) => {
      if (inv.workItemId === 'kb-chunk-0' && chunk0Calls === 0) {
        chunk0Calls++;
        return {
          agent: inv.agent,
          workItemId: inv.workItemId,
          exitCode: 1,
          success: false,
          timedOut: false,
          duration: 10,
          stdout: '',
          stderr: '503 Service Unavailable',
          tokenUsage: null,
          outputPath: inv.outputPath,
          outputExists: false,
          error: '503 Service Unavailable',
          extensions: { failureKind: 'transport' },
        };
      }
      if (inv.workItemId === 'kb-synthesis') {
        await mkdir(env.ctx.paths.knowledgeBaseDir, { recursive: true });
        await writeFile(join(env.ctx.paths.knowledgeBaseDir, 'index.md'), '# KB\n', 'utf-8');
      }
      return createMockLauncher()(inv);
    }, {
      agent: {
        rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 2 },
      },
      kb: { constructionMode: 'full' },
      execution: { maxParallelAgents: 2 },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(env.ctx.paths.dependencySummaryFile, JSON.stringify({
      fileCount: 20,
      totalLines: 12000,
      modules: [
        { id: 'c0', files: Array.from({ length: 10 }, (_, i) => `a/f${i}.c`), lines: 6000, symbolCount: 20, symbols: [], dependsOn: [] },
        { id: 'c1', files: Array.from({ length: 10 }, (_, i) => `b/f${i}.c`), lines: 6000, symbolCount: 20, symbols: [], dependsOn: [] },
      ],
      connectedComponents: [
        { moduleIds: ['c0'], totalLines: 6000 },
        { moduleIds: ['c1'], totalLines: 6000 },
      ],
      sccs: [],
      fileMetrics: {},
    }));

    const result = await launchKnowledgeBuilder(env.flowCtx);
    expect(result.success).toBe(true);
    expect(chunk0Calls).toBe(1);
  });

  it('runPhase3Contracts remaps tasks-merged.json targetFiles from sourceFileMappings while rejecting invalid/manifest paths', async () => {
    const units: CompilationUnit[] = [
      {
        id: 'core',
        name: 'core',
        targetPath: 'crates/core',
        sourceFiles: ['lib/common/xxhash.c', 'lib/common/xxhash.h', 'lib/common/internal.c'],
        dependsOn: [],
      },
    ];

    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'interface-contract-designer') {
        const contractFile = join(env.ctx.config.target.outputPath, 'crates', 'core', 'src', 'xxhash.rs');
        await mkdir(join(env.ctx.config.target.outputPath, 'crates', 'core', 'src'), { recursive: true });
        await writeFile(contractFile, 'pub fn xxh64(_src: &[u8]) -> u64 { todo!() }\n', 'utf-8');
        return {
          agent: inv.agent,
          workItemId: inv.workItemId,
          exitCode: 0,
          success: true,
          timedOut: false,
          duration: 10,
          stdout: '',
          stderr: '',
          tokenUsage: { input: 10, output: 10 },
          outputPath: inv.outputPath,
          outputExists: true,
          extensions: {
            outputParsed: true,
            outputFiles: ['crates/core/src/xxhash.rs'],
            structuredOutput: {
              status: 'completed',
              outputFiles: ['crates/core/src/xxhash.rs'],
              contracts: [
                {
                  name: 'xxh64',
                  kind: 'function',
                  modulePath: 'core::xxhash',
                  signature: 'pub fn xxh64(_src: &[u8]) -> u64',
                },
              ],
              errorTypes: [],
              sourceFileMappings: {
                'lib/common/xxhash.c': 'crates/core/src/xxhash.rs',
                'lib/common/xxhash.h': 'src/xxhash.rs', // relative to unit.targetPath
                'lib/common/internal.c': 'crates/core/Cargo.toml', // protected manifest — ignored
                'lib/other/escape.c': '../../outside.rs', // escapes outputPath — ignored
              },
            },
          },
        };
      }
      return createMockLauncher()(inv);
    }, {
      target: { language: 'rust', buildCommand: undefined },
      pipeline: { interfaceContracts: { enabled: true } },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify(units));
    const initialTasks = [
      {
        id: 'task-1',
        name: 'xxhash',
        sourceFiles: [
          join(env.ctx.config.source.path, 'lib/common/xxhash.c'),
          join(env.ctx.config.source.path, 'lib/common/xxhash.h'),
        ],
        targetFiles: [
          join(env.ctx.config.target.outputPath, 'crates/core/src/lib/common/xxhash.rs'),
        ],
        knowledgeBaseRef: 'kb/xxhash',
        dependencies: [],
        complexity: 'simple',
        description: 'Migrate xxhash',
        acceptanceCriteria: [],
        parityChecks: [],
        compilationUnit: 'core',
      },
      {
        id: 'task-2',
        name: 'internal',
        sourceFiles: [join(env.ctx.config.source.path, 'lib/common/internal.c')],
        targetFiles: [join(env.ctx.config.target.outputPath, 'crates/core/src/lib/common/internal.rs')],
        knowledgeBaseRef: 'kb/internal',
        dependencies: [],
        complexity: 'simple',
        description: 'Migrate internal',
        acceptanceCriteria: [],
        parityChecks: [],
        compilationUnit: 'core',
      },
    ];
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'tasks-merged.json'), JSON.stringify(initialTasks, null, 2));

    const result = await runPhase3Contracts(env.flowCtx);
    expect(result.unitCount).toBe(1);

    const updatedTasks = JSON.parse(
      await readFile(join(env.ctx.paths.artifactsPlanningDir, 'tasks-merged.json'), 'utf-8'),
    ) as Array<{ id: string; targetFiles: string[] }>;
    expect(updatedTasks.find(t => t.id === 'task-1')?.targetFiles).toEqual([
      join(env.ctx.config.target.outputPath, 'crates/core/src/xxhash.rs'),
    ]);
    // Manifest mapping was rejected so task-2 keeps its projected path
    expect(updatedTasks.find(t => t.id === 'task-2')?.targetFiles).toEqual([
      join(env.ctx.config.target.outputPath, 'crates/core/src/lib/common/internal.rs'),
    ]);

    const md = await readFile(result.contractsMarkdownPath!, 'utf-8');
    expect(md).toContain('### Source-to-Target File Mappings');
    expect(md).toContain('`lib/common/xxhash.c` → `crates/core/src/xxhash.rs`');
  });

  it('resumes chunked KB construction without re-running already-completed chunks', async () => {
    let failChunk1Once = true;
    const chunkCalls: Record<string, number> = {};
    env = await setupFlowTest(async (inv) => {
      const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext;
      if (ctxJson.payload?.synthesisOnly === true) {
        await writeFile(join(env.ctx.paths.knowledgeBaseDir, 'index.md'), '# KB Index\n');
        return createMockLauncher()(inv);
      }
      const scope = ctxJson.payload?.chunkScope as { chunkId: string } | undefined;
      const chunkId = scope?.chunkId ?? 'unknown';
      chunkCalls[chunkId] = (chunkCalls[chunkId] ?? 0) + 1;
      if (chunkId === 'kb-chunk-1' && failChunk1Once) {
        failChunk1Once = false;
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId, success: false, exitCode: 1, error: 'chunk 1 failed' });
      }
      await writeFile(join(env.ctx.paths.knowledgeBaseDir, 'modules', `${chunkId}.md`), `# ${chunkId}\n`);
      return createMockLauncher()(inv);
    }, {
      agent: {
        rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
      },
      kb: { constructionMode: 'full' },
      execution: { maxParallelAgents: 1 },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(env.ctx.paths.dependencySummaryFile, JSON.stringify({
      fileCount: 20,
      totalLines: 10000,
      modules: [
        { id: 'c0', files: Array.from({ length: 10 }, (_, i) => `a/f${i}.c`), lines: 5000, symbolCount: 20, symbols: [], dependsOn: [] },
        { id: 'c1', files: Array.from({ length: 10 }, (_, i) => `b/f${i}.c`), lines: 5000, symbolCount: 20, symbols: [], dependsOn: [] },
      ],
      connectedComponents: [
        { moduleIds: ['c0'], totalLines: 5000 },
        { moduleIds: ['c1'], totalLines: 5000 },
      ],
      sccs: [],
      fileMetrics: {},
    }));

    await expect(launchKnowledgeBuilder(env.flowCtx)).rejects.toThrow(/chunk kb-chunk-1 failed/);
    expect(chunkCalls['kb-chunk-0']).toBe(1);
    expect(chunkCalls['kb-chunk-1']).toBe(1);

    // Resume: kb-chunk-0 must NOT re-run; only kb-chunk-1 and kb-synthesis run
    const resumed = await launchKnowledgeBuilder(env.flowCtx);
    expect(resumed.success).toBe(true);
    expect(chunkCalls['kb-chunk-0']).toBe(1);
    expect(chunkCalls['kb-chunk-1']).toBe(2);
  });

  it('resumes Phase 3.5 per-unit contracts without re-running completed units and prefers unitBuildCommand', async () => {
    let failAppOnce = true;
    const unitCalls: Record<string, number> = {};
    const seenUpstreamByUnit: Record<string, string[]> = {};
    const buildCommandsSeen: string[] = [];

    env = await setupFlowTest(async (inv) => {
      const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext;
      const unit = ctxJson.payload?.unit as CompilationUnit;
      const upstream = (ctxJson.payload?.upstreamContracts as Array<{ unitId: string }>) ?? [];
      unitCalls[unit.id] = (unitCalls[unit.id] ?? 0) + 1;
      seenUpstreamByUnit[unit.id] = upstream.map(u => u.unitId);

      if (unit.id === 'app' && failAppOnce) {
        failAppOnce = false;
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId, success: false, exitCode: 1, error: 'app contract failed' });
      }
      const contractPath = join(env.ctx.config.target.outputPath, unit.targetPath, 'src', 'contract.rs');
      await mkdir(join(env.ctx.config.target.outputPath, unit.targetPath, 'src'), { recursive: true });
      await writeFile(contractPath, `pub struct ${unit.id}Api;\n`, 'utf-8');
      return makeAgentResult({
        agent: inv.agent,
        workItemId: inv.workItemId,
        extensions: {
          outputParsed: true,
          outputFiles: [join(unit.targetPath, 'src', 'contract.rs')],
          structuredOutput: {
            status: 'completed',
            unitId: unit.id,
            outputFiles: [join(unit.targetPath, 'src', 'contract.rs')],
            contracts: [{ name: `${unit.id}Api`, kind: 'struct', modulePath: `${unit.id}::contract`, signature: `pub struct ${unit.id}Api` }],
            errorTypes: [],
          },
        },
      });
    }, {
      target: {
        language: 'rust',
        outputPath: '/tmp/target',
        buildCommand: 'cargo check --workspace',
        unitBuildCommand: 'cargo check -p {unit} --manifest-path {unitPath}/Cargo.toml',
        git: { autoInit: true, authorName: 'Test', authorEmail: 'test@local.invalid' },
      },
      agent: {
        rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
      },
      execution: {
        maxRetriesPerTask: 1,
      },
      pipeline: {
        interfaceContracts: { enabled: true },
      },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify([
        { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
        { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
      ]),
    );

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      buildCommandsSeen.push((args ?? []).join(' '));
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      await expect(runPhase3Contracts(env.flowCtx)).rejects.toThrow(/app contract failed/);
      expect(unitCalls['core']).toBe(1);
      expect(unitCalls['app']).toBe(1);

      // Resume: core is NOT re-run, app reloads core from interface-contracts.json
      const result = await runPhase3Contracts(env.flowCtx);
      expect(result.unitCount).toBe(2);
      expect(result.contractCount).toBe(2);
      expect(unitCalls['core']).toBe(1);
      expect(unitCalls['app']).toBe(2);
      expect(seenUpstreamByUnit['app']).toEqual(['core']);
      expect(buildCommandsSeen.some(cmd => cmd.includes('cargo check -p core --manifest-path crates/core/Cargo.toml'))).toBe(true);
      expect(buildCommandsSeen.some(cmd => cmd.includes('cargo check -p app --manifest-path crates/app/Cargo.toml'))).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('resolves {unit} in Phase 3.5 unitBuildCommand from pre-existing Cargo.toml [package].name on resume', async () => {
    const buildCommandsSeen: string[] = [];

    env = await setupFlowTest(async (inv) => {
      const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext;
      const unit = ctxJson.payload?.unit as CompilationUnit;
      const contractPath = join(env.ctx.config.target.outputPath, unit.targetPath, 'src', 'contract.rs');
      await mkdir(join(env.ctx.config.target.outputPath, unit.targetPath, 'src'), { recursive: true });
      await writeFile(contractPath, 'pub struct CoreApi;\n', 'utf-8');
      return makeAgentResult({
        agent: inv.agent,
        workItemId: inv.workItemId,
        extensions: {
          outputParsed: true,
          outputFiles: [join(unit.targetPath, 'src', 'contract.rs')],
          structuredOutput: {
            status: 'completed',
            unitId: unit.id,
            outputFiles: [join(unit.targetPath, 'src', 'contract.rs')],
            contracts: [{ name: 'CoreApi', kind: 'struct', modulePath: 'sqlite_core::contract', signature: 'pub struct CoreApi' }],
            errorTypes: [],
          },
        },
      });
    }, {
      target: {
        language: 'rust',
        buildCommand: 'cargo build --workspace',
        unitBuildCommand: 'cargo build -p {unit}',
        git: { autoInit: true, authorName: 'Test', authorEmail: 'test@local.invalid' },
      },
      execution: { maxRetriesPerTask: 1 },
      pipeline: { interfaceContracts: { enabled: true } },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(
      join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
      JSON.stringify([
        { id: 'sqlite-core', name: 'SQLite Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      ]),
    );
    // Simulate a pre-scaffolded crate committed before `--resume` where
    // `[package].name` ("core") differs from `unit.id` ("sqlite-core").
    const crateDir = join(env.ctx.config.target.outputPath, 'crates', 'core');
    await mkdir(join(crateDir, 'src'), { recursive: true });
    await writeFile(
      join(crateDir, 'Cargo.toml'),
      '[package]\nname = "core"\nversion = "0.1.0"\n\n[lib]\nname = "sqlite_core"\n',
      'utf-8',
    );
    await writeFile(join(crateDir, 'src', 'lib.rs'), '//! SQLite Core\n', 'utf-8');
    await commitBaselineTargetFiles(env);

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      buildCommandsSeen.push((args ?? []).join(' '));
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
    });

    try {
      const result = await runPhase3Contracts(env.flowCtx);
      expect(result.unitCount).toBe(1);
      expect(result.contractCount).toBe(1);
      expect(buildCommandsSeen.some(cmd => cmd.includes('cargo build -p core'))).toBe(true);
      expect(buildCommandsSeen.some(cmd => cmd.includes('cargo build -p sqlite-core'))).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('persists designDecisions in interface-contracts.json and renders them into interface-contracts.md and unit slices', async () => {
    const units: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];
    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'interface-contract-designer') {
        const contractFile = join(env.ctx.config.target.outputPath, 'packages', 'core', 'src', 'index.ts');
        await mkdir(join(env.ctx.config.target.outputPath, 'packages', 'core', 'src'), { recursive: true });
        await writeFile(contractFile, 'export interface Handle { readonly id: number }\n', 'utf-8');
        return {
          ...(await createMockLauncher()(inv)),
          extensions: {
            outputParsed: true,
            outputFiles: ['packages/core/src/index.ts'],
            structuredOutput: {
              status: 'completed',
              outputFiles: ['packages/core/src/index.ts'],
              contracts: [{ name: 'Handle', kind: 'interface', modulePath: 'core', signature: 'export interface Handle { readonly id: number }' }],
              errorTypes: [],
              sourceFileMappings: { 'src/core.c': 'packages/core/src/index.ts' },
              designDecisions: [
                {
                  sourcePattern: 'Manual create/destroy lifecycle hooks',
                  targetRepresentation: 'Standard language ownership and garbage collection',
                  rationale: 'Idiomatic target resource management eliminates manual deallocation APIs',
                },
              ],
            },
          },
        };
      }
      return createMockLauncher()(inv);
    }, {
      target: { language: 'typescript', buildCommand: undefined },
      pipeline: { interfaceContracts: { enabled: true } },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify(units));

    const result = await runPhase3Contracts(env.flowCtx);
    expect(result.unitCount).toBe(1);

    const persistedJson = JSON.parse(await readFile(result.contractsJsonPath!, 'utf-8')) as Array<{
      designDecisions?: Array<{ sourcePattern: string; targetRepresentation: string; rationale: string }>;
    }>;
    expect(persistedJson[0]?.designDecisions).toEqual([
      {
        sourcePattern: 'Manual create/destroy lifecycle hooks',
        targetRepresentation: 'Standard language ownership and garbage collection',
        rationale: 'Idiomatic target resource management eliminates manual deallocation APIs',
      },
    ]);

    const md = await readFile(result.contractsMarkdownPath!, 'utf-8');
    expect(md).toContain('### Design Decisions & Replaced Source APIs');
    expect(md).toContain('Manual create/destroy lifecycle hooks');
    const unitSlice = await readFile(join(env.ctx.paths.artifactsPlanningDir, 'contracts', 'core.md'), 'utf-8');
    expect(unitSlice).toContain('### Design Decisions & Replaced Source APIs');
    expect(unitSlice).toContain('Standard language ownership and garbage collection');
  });

  it('computePhase3ContractEpochs groups disjoint same-layer sibling units together and separates overlapping targetPaths', () => {
    const units: CompilationUnit[] = [
      { id: 'types', name: 'Types', targetPath: 'crates/types', sourceFiles: ['src/types.c'], dependsOn: [] },
      { id: 'vfs', name: 'VFS', targetPath: 'crates/vfs', sourceFiles: ['src/vfs.c'], dependsOn: ['types'] },
      { id: 'syntax', name: 'Syntax', targetPath: 'crates/syntax', sourceFiles: ['src/syntax.c'], dependsOn: ['types'] },
      // Nested inside crates/vfs -> overlaps vfs, must be split into a separate epoch in layer 1
      { id: 'vfs-unix', name: 'VFS Unix', targetPath: 'crates/vfs/unix', sourceFiles: ['src/unix.c'], dependsOn: ['types'] },
      { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['vfs', 'syntax', 'vfs-unix'] },
    ];

    const epochs = computePhase3ContractEpochs(units, '/out');
    expect(epochs.map(e => ({ layer: e.layer, units: e.units.map(u => u.id) }))).toEqual([
      { layer: 0, units: ['types'] },
      { layer: 1, units: ['syntax', 'vfs'] },
      { layer: 1, units: ['vfs-unix'] },
      { layer: 2, units: ['app'] },
    ]);
  });

  it('runs disjoint sibling units concurrently inside a Phase 3.5 contract epoch and retries only the failing unit on build error', async () => {
    const units: CompilationUnit[] = [
      { id: 'types', name: 'Types', targetPath: 'crates/types', sourceFiles: ['src/types.c'], dependsOn: [] },
      { id: 'ext-a', name: 'Ext A', targetPath: 'crates/ext-a', sourceFiles: ['src/a.c'], dependsOn: ['types'] },
      { id: 'ext-b', name: 'Ext B', targetPath: 'crates/ext-b', sourceFiles: ['src/b.c'], dependsOn: ['types'] },
      { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['ext-a', 'ext-b'] },
    ];

    let activeCount = 0;
    let peakConcurrency = 0;
    const callsByUnit: Record<string, number> = {};
    const order: string[] = [];

    env = await setupFlowTest(async (inv) => {
      if (inv.agent !== 'interface-contract-designer') return createMockLauncher()(inv);
      const unitId = inv.workItemId.replace(/^contract-/, '');
      callsByUnit[unitId] = (callsByUnit[unitId] ?? 0) + 1;
      order.push(unitId);

      activeCount++;
      peakConcurrency = Math.max(peakConcurrency, activeCount);
      // Small delay so ext-a and ext-b genuinely overlap when launched concurrently
      await new Promise(resolvePromise => setTimeout(resolvePromise, 40));
      activeCount--;

      const relFile = `crates/${unitId}/src/lib.rs`;
      const absFile = join(env.ctx.config.target.outputPath, relFile);
      await mkdir(join(env.ctx.config.target.outputPath, 'crates', unitId, 'src'), { recursive: true });
      await writeFile(absFile, `pub fn ${unitId.replace('-', '_')}() {}\n`, 'utf-8');

      return {
        ...(await createMockLauncher()(inv)),
        extensions: {
          outputParsed: true,
          outputFiles: [relFile],
          structuredOutput: {
            status: 'completed',
            outputFiles: [relFile],
            contracts: [{ name: `${unitId}_api`, kind: 'function', modulePath: unitId, signature: `pub fn ${unitId.replace('-', '_')}()` }],
            errorTypes: [],
            sourceFileMappings: {},
          },
        },
      };
    }, {
      target: {
        language: 'rust',
        buildCommand: 'cargo check --workspace',
        unitBuildCommand: 'cargo check -p {unit}',
      },
      execution: {
        maxParallelAgents: 4,
        maxRetriesPerTask: 2,
      },
      pipeline: {
        interfaceContracts: { enabled: true },
      },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify(units));

    // Fail ext-b's first unit build verification so only ext-b is retried in epoch 1
    let extBBuildCount = 0;
    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
      const joined = (args ?? []).join(' ');
      if (joined.includes('-p ext-b') && extBBuildCount === 0) {
        extBBuildCount++;
        return { exitCode: 1, stdout: '', stderr: 'error[E0425]: missing type in ext-b', killed: false, duration: 5 };
      }
      if (joined.includes('-p ext-b')) extBBuildCount++;
      return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 5 };
    });

    try {
      const result = await runPhase3Contracts(env.flowCtx);
      expect(result.unitCount).toBe(4);
      expect(result.contractCount).toBe(4);
      // Disjoint sibling units ext-a and ext-b must execute in parallel within epoch 1
      expect(peakConcurrency).toBeGreaterThanOrEqual(2);
      // Topological ordering: types completes before ext-a/ext-b, and both complete before app
      expect(order[0]).toBe('types');
      expect(order[order.length - 1]).toBe('app');
      // Only ext-b should have been retried after its build failure; ext-a ran once
      expect(callsByUnit['types']).toBe(1);
      expect(callsByUnit['ext-a']).toBe(1);
      expect(callsByUnit['ext-b']).toBe(2);
      expect(callsByUnit['app']).toBe(1);
      // All 4 unit contract slices and consolidated JSON persisted cleanly
      const persisted = JSON.parse(await readFile(result.contractsJsonPath!, 'utf-8')) as Array<{ unitId: string }>;
      expect(persisted.map(p => p.unitId).sort()).toEqual(['app', 'ext-a', 'ext-b', 'types']);
      expect(await fileExists(join(env.ctx.paths.artifactsPlanningDir, 'contracts', 'ext-a.md'))).toBe(true);
      expect(await fileExists(join(env.ctx.paths.artifactsPlanningDir, 'contracts', 'ext-b.md'))).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });
});

// ─── Phase 3.3 — Re-projection Remediation Loop ─────────────────────────────

describe('runPhase3Reproject remediation', () => {
  function seedCrossSymbolFileCycleKb(dbPath: string, sourceRoot: string): void {
    const db = openDb(dbPath);
    try {
      db.prepare(`INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('', 0)`).run();
      const fA = Number(db.prepare('INSERT INTO files (path, language) VALUES (?, ?)').run(`${sourceRoot}/src/a.c`, 'c').lastInsertRowid);
      const fB = Number(db.prepare('INSERT INTO files (path, language) VALUES (?, ?)').run(`${sourceRoot}/src/b.c`, 'c').lastInsertRowid);
      const fExt = Number(db.prepare('INSERT INTO files (path, language) VALUES (?, ?)').run(`${sourceRoot}/src/ext.c`, 'c').lastInsertRowid);
      const sATop = Number(db.prepare(
        'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
      ).run(fA, 'a_top', 'function', presentationLineToStorage(1), presentationLineToStorage(40)).lastInsertRowid);
      const sALeaf = Number(db.prepare(
        'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
      ).run(fA, 'a_leaf', 'function', presentationLineToStorage(41), presentationLineToStorage(80)).lastInsertRowid);
      const sBTop = Number(db.prepare(
        'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
      ).run(fB, 'b_top', 'function', presentationLineToStorage(1), presentationLineToStorage(40)).lastInsertRowid);
      const sBLeaf = Number(db.prepare(
        'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
      ).run(fB, 'b_leaf', 'function', presentationLineToStorage(41), presentationLineToStorage(80)).lastInsertRowid);
      const sExt = Number(db.prepare(
        'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
      ).run(fExt, 'ext_run', 'function', presentationLineToStorage(1), presentationLineToStorage(60)).lastInsertRowid);

      const insertCall = db.prepare(
        `INSERT INTO symbol_refs (caller_id, callee_id, callee_name, call_line, file_id, resolution_method)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      // Cross-symbol file cycle between a.c and b.c, plus one-way ext.c -> a.c
      insertCall.run(sATop, sBLeaf, 'b_leaf', presentationLineToStorage(10), fA, 'scip_definition');
      insertCall.run(sBTop, sALeaf, 'a_leaf', presentationLineToStorage(10), fB, 'scip_definition');
      insertCall.run(sExt, sALeaf, 'a_leaf', presentationLineToStorage(15), fExt, 'scip_definition');
    } finally {
      db.close();
    }
  }

  it('recovers from a compilation-unit cycle by launching migration-planner remediation with fileCallSccs computed directly from kb.db', async () => {
    const seenContexts: AgentContext[] = [];
    const baseLauncher = createMockLauncher();
    const planningUnitsFile = () => join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json');

    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'migration-planner') {
        const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext;
        seenContexts.push(ctxJson);
        // Repair compilation-units.json by keeping {src/a.c, src/b.c} together in core and placing ext above core
        const repaired: CompilationUnit[] = [
          { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/a.c', 'src/b.c'], dependsOn: [] },
          { id: 'ext', name: 'Extension', targetPath: 'crates/ext', sourceFiles: ['src/ext.c'], dependsOn: ['core'] },
        ];
        await writeFile(planningUnitsFile(), JSON.stringify(repaired, null, 2));
      }
      return baseLauncher(inv);
    }, {
      source: { path: '/repo', language: 'c' },
      target: { language: 'rust' },
      execution: { maxRetriesPerTask: 2 },
    });

    seedCrossSymbolFileCycleKb(env.ctx.paths.kbDbFile, '/repo');
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(env.ctx.paths.strategyFile, '# Initial Strategy\n');
    // Simulate a pre-existing dependency-summary.json that predates fileCallSccs
    await writeFile(env.ctx.paths.dependencySummaryFile, JSON.stringify({
      fileCount: 3, totalLines: 220, modules: [], connectedComponents: [], sccs: [], fileMetrics: {},
    }));
    // Initial cyclic plan: splits {a.c, b.c} across unit-a / unit-b
    await writeFile(planningUnitsFile(), JSON.stringify([
      { id: 'unit-a', name: 'A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
      { id: 'unit-b', name: 'B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: ['unit-a'] },
      { id: 'ext', name: 'Ext', targetPath: 'crates/ext', sourceFiles: ['src/ext.c'], dependsOn: ['unit-a'] },
    ] satisfies CompilationUnit[], null, 2));

    const result = await runPhase3Reproject(env.flowCtx);

    expect(result.compilationUnitCount).toBe(2);
    expect(result.reprojectedTaskGraph?.compilationUnitCount).toBe(2);
    expect(env.mockLauncher.invocations).toHaveLength(1);
    const inv = env.mockLauncher.invocations[0]!;
    expect(inv.agent).toBe('migration-planner');
    expect(inv.workItemId).toBe('reproject-repair-1');
    expect(inv.outputPath).toBe(env.ctx.paths.artifactsPlanningDir);
    expect(inv.extensions?.invocationReason).toBe('reproject-remediation');
    expect(inv.extensions?.attemptNumber).toBe(1);
    expect(inv.extensions?.maxAttempts).toBe(2);

    const recordedMetric = env.ctx.metricsCollector.getMetrics()[0]!;
    expect(recordedMetric.invocationReason).toBe('reproject-remediation');
    expect(recordedMetric.attemptNumber).toBe(1);
    expect(recordedMetric.wasRetry).toBe(true);

    const repairCtx = seenContexts[0]!;
    expect(repairCtx.inputFiles).toContain(planningUnitsFile());
    expect(repairCtx.inputFiles).toContain(env.ctx.paths.strategyFile);
    expect(repairCtx.payload?.reprojectionFailure).toMatchObject({
      attempt: 1,
      maxAttempts: 2,
      reason: 'cycle',
      cycles: [['unit-a', 'unit-b']],
      fileCallSccs: [['src/a.c', 'src/b.c']],
      compilationUnitsPath: planningUnitsFile(),
      strategyPath: env.ctx.paths.strategyFile,
    });
    const failurePayload = repairCtx.payload?.reprojectionFailure as { offendingEdges?: string[] } | undefined;
    expect((failurePayload?.offendingEdges ?? []).length).toBeGreaterThan(0);

    const persistedUnits = JSON.parse(await readFile(planningUnitsFile(), 'utf-8')) as CompilationUnit[];
    expect(persistedUnits.map(u => u.id)).toEqual(['core', 'ext']);
    expect(persistedUnits.find(u => u.id === 'ext')?.dependsOn).toEqual(['core']);
  });

  it('fails cleanly after exhausting maxRetriesPerTask remediation attempts on persistent cycle', async () => {
    env = await setupFlowTest(createMockLauncher(), {
      source: { path: '/repo', language: 'c' },
      target: { language: 'rust' },
      execution: { maxRetriesPerTask: 2 },
    });

    seedCrossSymbolFileCycleKb(env.ctx.paths.kbDbFile, '/repo');
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
      { id: 'unit-a', name: 'A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
      { id: 'unit-b', name: 'B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: ['unit-a'] },
      { id: 'ext', name: 'Ext', targetPath: 'crates/ext', sourceFiles: ['src/ext.c'], dependsOn: ['unit-a'] },
    ]));

    await expect(runPhase3Reproject(env.flowCtx)).rejects.toThrow(
      /Failed to re-project task graph: Compilation unit dependency cycle detected: unit-a <-> unit-b/,
    );
    expect(env.mockLauncher.invocations).toHaveLength(2);
    expect(env.mockLauncher.invocations.map(i => i.workItemId)).toEqual([
      'reproject-repair-1',
      'reproject-repair-2',
    ]);
  });

  it('does not invoke migration-planner remediation for non-unit errors such as a corrupted KB database', async () => {
    env = await setupFlowTest(createMockLauncher(), {
      source: { path: '/repo', language: 'c' },
      target: { language: 'rust' },
      execution: { maxRetriesPerTask: 2 },
    });

    await writeFile(env.ctx.paths.kbDbFile, 'not a valid sqlite database');
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/a.c'], dependsOn: [] },
    ]));

    await expect(runPhase3Reproject(env.flowCtx)).rejects.toThrow(/Failed to re-project task graph:/);
    expect(env.mockLauncher.invocations).toHaveLength(0);
  });

  it('does not invoke migration-planner remediation for non-JSON filesystem read errors such as EISDIR', async () => {
    env = await setupFlowTest(createMockLauncher(), {
      source: { path: '/repo', language: 'c' },
      target: { language: 'rust' },
      execution: { maxRetriesPerTask: 2 },
    });

    await mkdir(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), { recursive: true });

    await expect(runPhase3Reproject(env.flowCtx)).rejects.toThrow(/Failed to re-project task graph:.*EISDIR/);
    expect(env.mockLauncher.invocations).toHaveLength(0);
  });

  it('recovers from malformed JSON and invalid schema, and rejects empty array during remediation', async () => {
    let attemptSeen = 0;
    const baseLauncher = createMockLauncher();
    env = await setupFlowTest(async (inv) => {
      attemptSeen++;
      const unitsFile = join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json');
      const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext;
      const failure = ctxJson.payload?.reprojectionFailure as { reason: string; error: string };
      expect(failure.reason).toBe('invalid-schema');
      if (attemptSeen === 1) {
        // First repair writes empty array — must NOT silently return 0 units!
        await writeFile(unitsFile, '[]');
      } else {
        // Second repair writes valid acyclic units
        await writeFile(unitsFile, JSON.stringify([
          { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/a.c', 'src/b.c', 'src/ext.c'], dependsOn: [] },
        ]));
      }
      return baseLauncher(inv);
    }, {
      source: { path: '/repo', language: 'c' },
      target: { language: 'rust' },
      execution: { maxRetriesPerTask: 2 },
    });

    seedCrossSymbolFileCycleKb(env.ctx.paths.kbDbFile, '/repo');
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), '{ malformed json');

    const result = await runPhase3Reproject(env.flowCtx);
    expect(attemptSeen).toBe(2);
    expect(result.compilationUnitCount).toBe(1);
    expect(result.reprojectedTaskGraph?.compilationUnitCount).toBe(1);
  });

  it('resumes directly at phase-3-reproject when phase-3-strategy and phase-3-adjudication are checkpointed, repairs cyclic units, and completes', async () => {
    const { defineFlow, step } = await import('@cadre-dev/framework/flow');
    const { AamfFlowCheckpointAdapter } = await import('../../../src/flow/checkpoint-adapter.js');
    const {
      runPhase3Strategy,
      runPhase3Adjudication,
      runPhase3Scaffold,
    } = await import('../../../src/flow/steps/planning.js');

    const baseLauncher = createMockLauncher();
    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'migration-planner') {
        await writeFile(
          join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
          JSON.stringify([
            { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/a.c', 'src/b.c'], dependsOn: [] },
            { id: 'ext', name: 'Ext', targetPath: 'crates/ext', sourceFiles: ['src/ext.c'], dependsOn: ['core'] },
          ] satisfies CompilationUnit[], null, 2),
        );
      }
      return baseLauncher(inv);
    }, {
      source: { path: '/repo', language: 'c' },
      target: { language: 'rust', buildCommand: undefined },
      execution: { maxRetriesPerTask: 2 },
    });

    seedCrossSymbolFileCycleKb(env.ctx.paths.kbDbFile, '/repo');
    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(env.ctx.paths.strategyFile, '# Strategy\n');
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
      { id: 'unit-a', name: 'A', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
      { id: 'unit-b', name: 'B', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: ['unit-a'] },
      { id: 'ext', name: 'Ext', targetPath: 'crates/ext', sourceFiles: ['src/ext.c'], dependsOn: ['unit-a'] },
    ]));

    // Simulate checkpoint right before phase-3-reproject (as in a failed Git-native run)
    const state = env.checkpoint.getState();
    state.__flowCheckpoint = {
      flowId: 'aamf-migration',
      status: 'running',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        'aamf-migration/phase-3-strategy',
        'aamf-migration/phase-3-adjudication',
      ],
      outputs: {
        'phase-3-strategy': { strategyPath: env.ctx.paths.strategyFile, hasCompetingStrategies: true },
        'phase-3-adjudication': { adjudicationPath: env.ctx.paths.adjudicationResultFile },
      },
      executionOutputs: {},
    };
    await env.checkpoint.save(state);

    const miniFlow = defineFlow('aamf-migration', [
      step({ id: 'phase-3-strategy', run: runPhase3Strategy }),
      step({ id: 'phase-3-adjudication', dependsOn: ['phase-3-strategy'], run: runPhase3Adjudication }),
      step({ id: 'phase-3-reproject', dependsOn: ['phase-3-adjudication'], run: runPhase3Reproject }),
      step({ id: 'phase-3-scaffold', dependsOn: ['phase-3-reproject'], run: runPhase3Scaffold }),
    ]);

    const runner = new FlowRunner<MigrationFlowContext>();
    const runResult = await runner.run(miniFlow, env.ctx, {
      checkpoint: new AamfFlowCheckpointAdapter(env.checkpoint),
    });

    expect(runResult.status).toBe('completed');
    // Only the reproject-repair-1 migration-planner invocation ran (neither initial strategy nor adjudicator re-ran)
    expect(env.mockLauncher.invocations).toHaveLength(1);
    expect(env.mockLauncher.invocations[0]!.agent).toBe('migration-planner');
    expect(env.mockLauncher.invocations[0]!.workItemId).toBe('reproject-repair-1');
  });
});
