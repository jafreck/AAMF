/**
 * Phase 2 — Knowledge Base Construction (`architecture-only`)
 *
 * Deterministically generates `modules/*.md` from `dependency-summary.json`
 * and runs a single `knowledge-builder` synthesis invocation for high-level
 * overview documents (`index.md`, `architecture.md`, `patterns.md`, etc.).
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FlowRunner,
  defineFlow,
  step,
  type FlowDefinition,
  type FlowExecutionContext,
  type FlowRunnerOptions,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult } from '../../agents/types.js';
import type { DependencySummary } from '../../core/task-projector.js';
import { SubflowCheckpointAdapter } from '../checkpoint-adapter.js';
import { generateDeterministicModuleDocs } from '../../core/deterministic-kb.js';
import {
  buildInvocation,
  launchAgentWithInfraRetry,
  assertPhaseSuccess,
} from './shared.js';
import { ensureDir, fileExists, readJson } from '../../util/fs.js';
import { PHASE } from '../phases.js';

export const KB_CONSTRUCTION_FLOW_ID = 'phase-2-kb';

async function loadDependencySummary(
  ctx: MigrationFlowContext,
): Promise<DependencySummary | undefined> {
  const summaryPath = ctx.paths.dependencySummaryFile;
  if (!(await fileExists(summaryPath))) return undefined;
  try {
    return await readJson<DependencySummary>(summaryPath);
  } catch (err) {
    ctx.logger.warn(
      `Failed to read dependency summary for deterministic KB module docs: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

async function listModuleDocs(modulesDir: string): Promise<string[]> {
  try {
    const entries = await readdir(modulesDir);
    return entries
      .filter(entry => entry.endsWith('.md'))
      .sort()
      .map(entry => join(modulesDir, entry));
  } catch {
    return [];
  }
}

/** Runner options for the Phase 2 KB construction dynamic subflow. */
export function computePhase2KbRunnerOptions(
  ctx: MigrationFlowContext,
): FlowRunnerOptions<MigrationFlowContext> {
  return {
    checkpoint: new SubflowCheckpointAdapter(
      ctx.checkpoint,
      KB_CONSTRUCTION_FLOW_ID,
      PHASE.KB_CONSTRUCTION,
    ),
    concurrency: 1,
  };
}

/**
 * Build the Phase 2 dynamic subflow (`phase-2-kb`):
 * 1. `kb-deterministic-modules`: generate `modules/*.md` from `dependency-summary.json`
 * 2. `kb-synthesis`: single `knowledge-builder` invocation producing `index.md` / `architecture.md`
 */
export async function buildKbConstructionSubflow(
  parentCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FlowDefinition<MigrationFlowContext>> {
  const ctx = parentCtx.context;
  const outputPath = ctx.paths.knowledgeBaseDir;

  // Pre-create output directories because knowledge-builder has write without execute.
  const modulesDir = join(outputPath, 'modules');
  await ensureDir(modulesDir);

  const summary = await loadDependencySummary(ctx);

  return defineFlow<MigrationFlowContext>(KB_CONSTRUCTION_FLOW_ID, [
    step<MigrationFlowContext>({
      id: 'kb-deterministic-modules',
      run: async (c) => {
        const innerCtx = c.context;
        if (!summary || !Array.isArray(summary.modules) || summary.modules.length === 0) {
          innerCtx.logger.info(
            'Phase 2 KB construction: no dependency summary modules found; proceeding directly to architecture synthesis',
          );
          return { moduleDocs: [] };
        }
        const moduleDocs = await generateDeterministicModuleDocs(summary, outputPath, {
          sourceRoot: innerCtx.config.source.path,
        });
        innerCtx.logger.info(
          `Phase 2 KB construction: generated ${moduleDocs.length} deterministic module doc(s); invoking single architecture synthesis pass`,
        );
        return { moduleDocs };
      },
    }),
    step<MigrationFlowContext>({
      id: 'kb-synthesis',
      dependsOn: ['kb-deterministic-modules'],
      run: async (c) => {
        const start = Date.now();
        const innerCtx = c.context;
        const moduleDocs = await listModuleDocs(modulesDir);
        const synthCtx = await innerCtx.contextBuilder.buildContext(
          'knowledge-builder',
          PHASE.KB_CONSTRUCTION,
          'kb-synthesis',
          {
            synthesisOnly: true,
            architectureOnly: true,
            moduleDocs,
          },
        );
        const synthInv = buildInvocation(
          innerCtx,
          'knowledge-builder',
          synthCtx,
          PHASE.KB_CONSTRUCTION,
          'kb-synthesis',
        );
        const synthResult = await launchAgentWithInfraRetry(innerCtx, synthInv, c.signal);

        if (!synthResult.success) {
          assertPhaseSuccess({
            phase: 2,
            name: 'Knowledge Base Construction',
            success: false,
            duration: Date.now() - start,
            error: `Knowledge base architecture synthesis failed: ${synthResult.error ?? 'unknown'}`,
            exitCode: synthResult.exitCode ?? undefined,
            stderr: synthResult.stderr,
          });
        }

        if (!(await fileExists(join(outputPath, 'index.md')))) {
          assertPhaseSuccess({
            phase: 2,
            name: 'Knowledge Base Construction',
            success: false,
            duration: Date.now() - start,
            error: 'Knowledge base architecture synthesis did not produce index.md',
          });
        }

        return {
          phase: 2,
          name: 'Knowledge Base Construction',
          success: true,
          outputPath,
          duration: Date.now() - start,
        } satisfies PhaseResult;
      },
    }),
  ]);
}

/** Convenience runner executing the Phase 2 KB subflow directly (used by direct step tests). */
export async function launchKnowledgeBuilder(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<PhaseResult> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const subflowDef = await buildKbConstructionSubflow(flowCtx);
  const runner = new FlowRunner<MigrationFlowContext>();
  const runResult = await runner.run(subflowDef, ctx, {
    ...computePhase2KbRunnerOptions(ctx),
    signal: flowCtx.signal,
  });
  if (runResult.status !== 'completed') {
    throw runResult.error ?? new Error('Phase 2 knowledge base construction subflow failed');
  }
  return {
    phase: 2,
    name: 'Knowledge Base Construction',
    success: true,
    outputPath: ctx.paths.knowledgeBaseDir,
    duration: Date.now() - start,
  };
}
