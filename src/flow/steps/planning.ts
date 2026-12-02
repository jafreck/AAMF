/**
 * Phase 3 — Migration Strategy (native resumable nodes)
 *
 *   phase-3-strategy     → migration-planner writes strategy & compilation units
 *   phase-3-adjudication → conditional adjudicator when competing-strategies.md exists
 *   phase-3-reproject    → re-projects task graph when compilation-units.json exists
 *   phase-3-scaffold     → bounded shadow-Git transaction generating & verifying scaffold
 */

import { join } from 'node:path';
import { readdir, realpath } from 'node:fs/promises';
import type { FlowExecutionContext } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult, CompilationUnit } from '../../agents/types.js';
import { AdjudicatorSchema } from '../../agents/registry.js';
import {
  buildInvocation, launchAgentWithEvents, recordTokens, runCommand,
  assertPhaseSuccess, finalizePhaseTransaction, rollbackPhaseCandidate,
} from './shared.js';
import { atomicWrite, ensureDir, fileExists, readJson } from '../../util/fs.js';
import { generateScaffold } from '../../core/scaffold.js';
import { buildTaskGraph } from '../../core/task-graph-builder.js';
import { persistTaskGraphArtifacts, type TaskGraphArtifactRef } from './task-graph.js';
import { PHASE } from '../phases.js';

const PHASE3_SCAFFOLD_SCOPE = 'phase-3-scaffold';

export interface Phase3StrategyOutput {
  strategyPath: string;
  hasCompetingStrategies: boolean;
}

export interface Phase3ReprojectOutput {
  reprojectedTaskGraph?: TaskGraphArtifactRef;
  compilationUnitCount: number;
}

/** Phase 3 aggregate output for callers running the full Phase 3 sequence directly. */
export interface PlanningOutput extends PhaseResult {
  reprojectedTaskGraph?: TaskGraphArtifactRef;
}

/** Step 3.1: Invoke migration-planner to produce strategy & optional compilation units. */
export async function runPhase3Strategy(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<Phase3StrategyOutput> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const planningDir = ctx.paths.artifactsPlanningDir;
  await ensureDir(planningDir);

  const planContext = await ctx.contextBuilder.buildContext('migration-planner', PHASE.PLANNING);
  const planInv = buildInvocation(ctx, 'migration-planner', planContext, PHASE.PLANNING);
  const planResult = await launchAgentWithEvents(ctx, planInv, flowCtx.signal);
  recordTokens(ctx, planResult, PHASE.PLANNING);

  if (!planResult.success) {
    assertPhaseSuccess({
      phase: 3, name: 'Migration Strategy', success: false, duration: Date.now() - start,
      error: planResult.error, exitCode: planResult.exitCode ?? undefined, stderr: planResult.stderr,
    });
  }

  const hasCompetingStrategies = await fileExists(ctx.paths.competingStrategiesFile);
  if (!hasCompetingStrategies) {
    try {
      const planningEntries = await readdir(planningDir);
      const progressEntries = await readdir(ctx.paths.root);
      const hasVariants = [...planningEntries, ...progressEntries]
        .some(name => /^strategy-[a-z0-9_-]+\.md$/i.test(name));
      if (hasVariants) {
        ctx.logger.warn('Detected strategy-* artifacts but missing competing-strategies.md; skipping adjudicator.');
      } else {
        ctx.logger.info('No competing-strategies.md found; adjudicator not invoked.');
      }
    } catch {
      ctx.logger.info('No competing-strategies.md found; adjudicator not invoked.');
    }
  }

  return {
    strategyPath: ctx.paths.strategyFile,
    hasCompetingStrategies,
  };
}

/** Conditional predicate for `phase-3-adjudication`. */
export function shouldRunPhase3Adjudication(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): boolean {
  const strategyOut = flowCtx.getStepOutput<Phase3StrategyOutput>('phase-3-strategy');
  return strategyOut?.hasCompetingStrategies === true;
}

/** Step 3.2 (conditional): Adjudicate competing strategies and persist adjudication.md. */
export async function runPhase3Adjudication(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<{ adjudicationPath: string }> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const adjudicationFile = ctx.paths.competingStrategiesFile;

  const adjCtx = await ctx.contextBuilder.buildContext('adjudicator', PHASE.PLANNING, undefined, {
    competingStrategiesFile: adjudicationFile, decisionType: 'migration-strategy',
  });
  const adjInv = buildInvocation(ctx, 'adjudicator', adjCtx, PHASE.PLANNING);
  const adjResult = await launchAgentWithEvents(ctx, adjInv, flowCtx.signal);
  recordTokens(ctx, adjResult, PHASE.PLANNING);

  if (!adjResult.success) {
    assertPhaseSuccess({
      phase: 3, name: 'Migration Strategy', success: false,
      duration: Date.now() - start,
      error: adjResult.error ?? 'adjudicator failed',
      exitCode: adjResult.exitCode ?? undefined,
      stderr: adjResult.stderr,
    });
  }

  const adjudication = AdjudicatorSchema.safeParse(adjResult.extensions.structuredOutput);
  if (!adjudication.success) {
    throw new Error(`Invalid adjudicator decision: ${adjudication.error.message}`);
  }
  const { status, decision } = adjudication.data;
  if (status !== 'completed' || !decision) {
    throw new Error('Adjudicator did not return a completed decision');
  }
  await atomicWrite(adjCtx.outputPath, [
    '# Adjudication', '',
    '## Selected Option', '', decision.selectedOption, '',
    '## Rationale', '', decision.rationale, '',
    '## Trade-offs Accepted', '',
    ...(decision.tradeOffs.length > 0 ? decision.tradeOffs.map(tradeOff => `- ${tradeOff}`) : ['None.']),
    '', '## Risks', '',
    ...(decision.risks.length > 0
      ? decision.risks.map(risk => `- ${risk.description} Mitigation: ${risk.mitigation}`)
      : ['None.']),
    '',
  ].join('\n'));
  ctx.logger.info(`Persisted adjudicator decision: ${adjCtx.outputPath}`);
  return { adjudicationPath: adjCtx.outputPath };
}

/** Step 3.3: Re-project task graph when compilation-units.json exists. */
export async function runPhase3Reproject(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<Phase3ReprojectOutput> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const planningDir = ctx.paths.artifactsPlanningDir;
  const compilationUnitsFile = join(planningDir, 'compilation-units.json');

  if (!(await fileExists(compilationUnitsFile))) {
    ctx.logger.info('No compilation-units.json — skipping task-graph reprojection');
    return { compilationUnitCount: 0 };
  }

  try {
    const units = await readJson<CompilationUnit[]>(compilationUnitsFile);
    if (units.length === 0) {
      return { compilationUnitCount: 0 };
    }

    if (!(await fileExists(ctx.paths.kbDbFile))) {
      return { compilationUnitCount: units.length };
    }

    ctx.logger.info(`Re-projecting task graph with ${units.length} compilation unit(s)…`);
    const canonicalSourceRoot = await realpath(ctx.config.source.path).catch(() => ctx.config.source.path);
    const graphResult = await buildTaskGraph({
      kbDbPath: ctx.paths.kbDbFile,
      sourceRoot: canonicalSourceRoot,
      maxLinesPerTask: ctx.config.options.maxLinesPerTask,
      targetLanguage: ctx.config.target.language,
      outputPath: ctx.config.target.outputPath,
      compilationUnits: units,
    });
    const reprojectedTaskGraph = await persistTaskGraphArtifacts(ctx, graphResult);
    ctx.logger.info(
      `Re-projected task graph: ${graphResult.tasks.length} task(s), ` +
      `${graphResult.sccs.length} SCC(s), ${graphResult.compilationUnits.length} compilation unit(s)`,
    );

    return {
      reprojectedTaskGraph,
      compilationUnitCount: graphResult.compilationUnits.length,
    };
  } catch (err) {
    assertPhaseSuccess({
      phase: 3, name: 'Migration Strategy', success: false,
      duration: Date.now() - start,
      error: `Failed to generate required scaffold: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { compilationUnitCount: 0 }; // unreachable
  }
}

/** Step 3.4: Generate & verify target-repo scaffold inside a bounded shadow-Git transaction. */
export async function runPhase3Scaffold(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<PlanningOutput> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const planningDir = ctx.paths.artifactsPlanningDir;
  const compilationUnitsFile = join(planningDir, 'compilation-units.json');
  const reprojectedTaskGraph = flowCtx.getStepOutput<Phase3ReprojectOutput>('phase-3-reproject')?.reprojectedTaskGraph;

  if (!(await fileExists(compilationUnitsFile))) {
    ctx.logger.info('No compilation-units.json — skipping scaffold');
    return {
      phase: 3, name: 'Migration Strategy', success: true,
      outputPath: ctx.paths.strategyFile, duration: Date.now() - start,
      ...(reprojectedTaskGraph ? { reprojectedTaskGraph } : {}),
    };
  }

  const scaffoldCompletionRef = {
    executionId: flowCtx.executionId,
    flowId: flowCtx.flowId,
    ownerPhase: PHASE.PLANNING,
  };
  await ctx.targetChanges.begin(PHASE3_SCAFFOLD_SCOPE, { completionRef: scaffoldCompletionRef });
  try {
    const units = await readJson<CompilationUnit[]>(compilationUnitsFile);
    if (units.length > 0) {
      ctx.logger.info(`Scaffolding target repo from ${units.length} compilation unit(s)…`);
      await generateScaffold({
        outputPath: ctx.config.target.outputPath,
        targetLanguage: ctx.config.target.language,
        targetFramework: ctx.config.target.framework,
        projectName: ctx.config.projectName,
        compilationUnits: units,
        buildCommand: ctx.config.target.buildCommand,
      }, ctx.logger);

      if (ctx.config.target.buildCommand) {
        ctx.logger.info('Verifying scaffold compiles…');
        const buildResult = await runCommand(
          ctx, 'build', ctx.config.target.buildCommand, 'scaffold-verify', flowCtx.signal,
        );
        if (!buildResult.success) {
          assertPhaseSuccess({
            phase: 3,
            name: 'Migration Strategy',
            success: false,
            duration: Date.now() - start,
            error: `Scaffold build verification failed: ${buildResult.error ?? 'unknown'}`,
          });
        }
        ctx.logger.info('Scaffold builds successfully');
      }
    }

    await finalizePhaseTransaction(
      ctx,
      PHASE3_SCAFFOLD_SCOPE,
      PHASE.PLANNING,
      'validated migration scaffold',
      undefined,
      scaffoldCompletionRef,
    );
    return {
      phase: 3, name: 'Migration Strategy', success: true,
      outputPath: ctx.paths.strategyFile, duration: Date.now() - start,
      ...(reprojectedTaskGraph ? { reprojectedTaskGraph } : {}),
    };
  } catch (error) {
    await rollbackPhaseCandidate(ctx, PHASE3_SCAFFOLD_SCOPE, PHASE.PLANNING, {
      stopTargetKbServer: false,
      topLevelNodeId: 'phase-3-scaffold',
    });
    if (error instanceof Error && error.name === 'MigrationError') throw error;
    assertPhaseSuccess({
      phase: 3, name: 'Migration Strategy', success: false,
      duration: Date.now() - start,
      error: `Failed to generate required scaffold: ${error instanceof Error ? error.message : String(error)}`,
    });
    throw error;
  }
}

/** Convenience runner executing the 4 Phase 3 steps in sequence (used by direct step tests). */
export async function launchMigrationPlanner(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<PlanningOutput> {
  const strategy = await runPhase3Strategy(flowCtx);
  if (strategy.hasCompetingStrategies) {
    await runPhase3Adjudication(flowCtx);
  }
  const reproject = await runPhase3Reproject(flowCtx);
  const scaffold = await runPhase3Scaffold(flowCtx);
  return {
    ...scaffold,
    ...(reproject.reprojectedTaskGraph ? { reprojectedTaskGraph: reproject.reprojectedTaskGraph } : {}),
  };
}
