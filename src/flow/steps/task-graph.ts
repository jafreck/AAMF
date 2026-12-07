/**
 * Phase 1 — Task Graph Construction (deterministic)
 *
 * Builds the dependency-aware task graph from the Lore KB using symbol-graph
 * analysis. Persists tasks, SCCs, and compilation units as JSON artifacts.
 */

import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { FlowExecutionContext } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult, MigrationTask, CompilationUnit } from '../../agents/types.js';
import { fileExists, atomicWrite, ensureDir, readJson, writeJson } from '../../util/fs.js';
import { assertPhaseSuccess } from './shared.js';
import { buildTaskGraph, buildDependencySummary, type TaskGraphResult } from '../../core/task-graph-builder.js';

/** Compact, checkpoint-safe reference to persisted task-graph artifacts. */
export const TaskGraphArtifactRefSchema = z.object({
  tasksPath: z.string().min(1),
  sccsPath: z.string().min(1),
  compilationUnitsPath: z.string().min(1),
  taskCount: z.number().int().min(0),
  sccCount: z.number().int().min(0),
  compilationUnitCount: z.number().int().min(0),
});

export type TaskGraphArtifactRef = z.infer<typeof TaskGraphArtifactRefSchema>;

/** Persist tasks, SCCs, and compilation units and return a validated artifact reference. */
export async function persistTaskGraphArtifacts(
  ctx: MigrationFlowContext,
  graphResult: TaskGraphResult,
): Promise<TaskGraphArtifactRef> {
  const planningDir = ctx.paths.artifactsPlanningDir;
  await ensureDir(planningDir);
  const tasksPath = join(planningDir, 'tasks-merged.json');
  const sccsPath = join(planningDir, 'sccs.json');
  const compilationUnitsPath = join(planningDir, 'compilation-units.json');

  await writeJson(tasksPath, graphResult.tasks);
  await writeJson(sccsPath, graphResult.sccs);
  await writeJson(compilationUnitsPath, graphResult.compilationUnits);

  return TaskGraphArtifactRefSchema.parse({
    tasksPath,
    sccsPath,
    compilationUnitsPath,
    taskCount: graphResult.tasks.length,
    sccCount: graphResult.sccs.length,
    compilationUnitCount: graphResult.compilationUnits.length,
  });
}

/** Validate a {@link TaskGraphArtifactRef} and load its persisted graph data from disk. */
export async function loadTaskGraphArtifact(
  ref: TaskGraphArtifactRef,
): Promise<TaskGraphResult> {
  const validated = TaskGraphArtifactRefSchema.parse(ref);
  const tasks = await readJson<MigrationTask[]>(validated.tasksPath);
  const sccs = (await fileExists(validated.sccsPath))
    ? await readJson<string[][]>(validated.sccsPath)
    : [];
  const compilationUnits = (await fileExists(validated.compilationUnitsPath))
    ? await readJson<CompilationUnit[]>(validated.compilationUnitsPath)
    : [];
  return { tasks, sccs, compilationUnits };
}

/** Extended PhaseResult carrying a compact, validated task-graph artifact reference. */
export interface TaskGraphOutput extends PhaseResult {
  taskGraph?: TaskGraphArtifactRef;
}

export async function buildTaskGraphStep(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<TaskGraphOutput> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const planningDir = ctx.paths.artifactsPlanningDir;
  await ensureDir(planningDir);

  // Verify KB exists
  if (!(await fileExists(ctx.paths.kbDbFile))) {
    const failResultNoKb: TaskGraphOutput = {
      phase: 1, name: 'Task Graph Construction', success: false, duration: Date.now() - start,
      error: 'Lore KB database (kb.db) not found — Phase 0 must complete first',
    };
    assertPhaseSuccess(failResultNoKb);
    return failResultNoKb;
  }

  const canonicalSourceRoot = await realpath(ctx.config.source.path).catch(() => ctx.config.source.path);

  // Dependency summary
  const depSummaryFile = ctx.paths.dependencySummaryFile;
  if (!(await fileExists(depSummaryFile))) {
    ctx.logger.info('Computing dependency summary from Lore KB…');
    try {
      const depSummary = await buildDependencySummary(
        ctx.paths.kbDbFile,
        ctx.config.pipeline.maxLinesPerTask,
        canonicalSourceRoot,
      );
      await atomicWrite(depSummaryFile, JSON.stringify(depSummary, null, 2));
      ctx.logger.info(
        `Dependency summary: ${depSummary.fileCount} files, ${depSummary.totalLines} lines, ` +
        `${depSummary.connectedComponents.length} CC(s), ${depSummary.sccs.length} SCC(s), ` +
        `${depSummary.fileCallSccs?.length ?? 0} file-call SCC(s)`,
      );
    } catch (err) {
      ctx.logger.warn(`Failed to compute dependency summary: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Build task graph
  ctx.logger.info('Phase 1: building task graph from Lore KB');
  try {
    const graphResult = await buildTaskGraph({
      kbDbPath: ctx.paths.kbDbFile,
      sourceRoot: canonicalSourceRoot,
      maxLinesPerTask: ctx.config.pipeline.maxLinesPerTask,
      targetLanguage: ctx.config.target.language,
      outputPath: ctx.config.target.outputPath,
      customPacks: ctx.config.languages,
    });
    const allTasks = graphResult.tasks;
    const taskGraphSCCs = graphResult.sccs;
    const compilationUnits = graphResult.compilationUnits;

    if (taskGraphSCCs.length > 0) {
      ctx.logger.info(`Detected ${taskGraphSCCs.length} SCC(s) with cyclic deps`);
    }
    ctx.logger.info(
      `Task graph built: ${allTasks.length} task(s) with ${allTasks.reduce((n, t) => n + t.dependencies.length, 0)} dependency edge(s)`,
    );

    const taskGraph = await persistTaskGraphArtifacts(ctx, graphResult);
    if (taskGraphSCCs.length > 0) {
      ctx.logger.info(`Persisted ${taskGraphSCCs.length} SCC(s) → ${taskGraph.sccsPath}`);
    }
    if (compilationUnits.length > 0) {
      ctx.logger.info(`Persisted ${compilationUnits.length} compilation unit(s)`);
    }

    return {
      phase: 1, name: 'Task Graph Construction', success: true,
      outputPath: taskGraph.tasksPath, duration: Date.now() - start,
      taskGraph,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.logger.error(`Failed to build task graph: ${msg}`);
    const failResultBuild: TaskGraphOutput = {
      phase: 1, name: 'Task Graph Construction', success: false,
      duration: Date.now() - start, error: `Lore task-graph build failed: ${msg}`,
    };
    assertPhaseSuccess(failResultBuild);
    return failResultBuild;
  }
}
