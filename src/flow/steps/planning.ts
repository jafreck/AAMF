/**
 * Phase 3 — Migration Strategy (planning + adjudication + scaffold)
 */

import { join } from 'node:path';
import { readdir, realpath } from 'node:fs/promises';
import type { FlowExecutionContext } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult, CompilationUnit } from '../../agents/types.js';
import { AdjudicatorSchema } from '../../agents/registry.js';
import {
  buildInvocation, launchAgentWithEvents, recordTokens, runCommand,
  assertPhaseSuccess, commitForPhase,
} from './shared.js';
import { atomicWrite, ensureDir, fileExists, readJson } from '../../util/fs.js';
import { generateScaffold } from '../../core/scaffold.js';
import { buildTaskGraph } from '../../core/task-graph-builder.js';
import { PHASE } from '../phases.js';
import { recordAdvisoryFailure } from '../failure-policy.js';
import { nodeIdToPhase } from '../phase-registry.js';

const PHASE3_CHANGE_SCOPE = 'phase-3-scaffold';

export async function launchMigrationPlanner(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<PhaseResult> {
  const ctx = flowCtx.context;
  await ctx.targetChanges.begin(PHASE3_CHANGE_SCOPE, { mode: 'full' });
  try {
    const result = await launchMigrationPlannerCandidate(flowCtx);
    await commitForPhase(ctx, PHASE.PLANNING, 'validated migration scaffold');
    await ctx.targetChanges.accept(PHASE3_CHANGE_SCOPE);
    return result;
  } catch (error) {
    await ctx.targetChanges.rollback(PHASE3_CHANGE_SCOPE);
    if (ctx.targetIndexer) await ctx.targetIndexer.invalidate();
    await ctx.checkpoint.invalidateExecutionFromPhase(PHASE.PLANNING, nodeIdToPhase);
    throw error;
  }
}

async function launchMigrationPlannerCandidate(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<PhaseResult> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const planningDir = ctx.paths.artifactsPlanningDir;
  await ensureDir(planningDir);

  // Step 4a: migration-planner + optional adjudicator
  if (!ctx.checkpoint.isPhase3aComplete()) {
    const planContext = await ctx.contextBuilder.buildContext('migration-planner', PHASE.PLANNING);
    const planInv = buildInvocation(ctx, 'migration-planner', planContext, PHASE.PLANNING);
    const planResult = await launchAgentWithEvents(ctx, planInv, flowCtx.signal);
    recordTokens(ctx, planResult, PHASE.PLANNING);

    if (!planResult.success) {
      const failResult: PhaseResult = {
        phase: 3, name: 'Migration Strategy', success: false, duration: Date.now() - start,
        error: planResult.error, exitCode: planResult.exitCode ?? undefined, stderr: planResult.stderr,
      };
      assertPhaseSuccess(failResult);
    }

    // Adjudicator
    const adjudicationFile = ctx.paths.competingStrategiesFile;
    if (await fileExists(adjudicationFile)) {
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
    } else {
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

    await ctx.checkpoint.completePhase3a();
    ctx.logger.info('Phase 3 step 3a complete: migration-planner wrote strategy');
  } else {
    ctx.logger.info('Resuming Phase 3 — strategy already complete');
  }

  // Step 3b: re-project task graph with compilation units + scaffold
  if (!ctx.checkpoint.isScaffoldComplete()) {
    const compilationUnitsFile = join(planningDir, 'compilation-units.json');
    if (await fileExists(compilationUnitsFile)) {
      try {
        let units = await readJson<CompilationUnit[]>(compilationUnitsFile);
        if (units.length > 0) {
          if (await fileExists(ctx.paths.kbDbFile)) {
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
            units = graphResult.compilationUnits;

            const mergedTasksFile = join(planningDir, 'tasks-merged.json');
            const sccsFile = join(planningDir, 'sccs.json');
            await atomicWrite(mergedTasksFile, JSON.stringify(graphResult.tasks, null, 2));
            await atomicWrite(sccsFile, JSON.stringify(graphResult.sccs, null, 2));
            await atomicWrite(compilationUnitsFile, JSON.stringify(units, null, 2));

            ctx.phase1TaskGraphResult = {
              agent: 'migration-planner',
              exitCode: 0,
              success: true,
              workItemId: '',
              timedOut: false,
              duration: Date.now() - start,
              stdout: '',
              stderr: '',
              tokenUsage: null,
              outputPath: mergedTasksFile,
              outputExists: true,
              extensions: {
                outputFiles: [mergedTasksFile],
                outputParsed: true,
                structuredOutput: {
                  tasks: graphResult.tasks,
                  sccs: graphResult.sccs,
                  compilationUnits: units,
                },
              },
            };
            ctx.logger.info(
              `Re-projected task graph: ${graphResult.tasks.length} task(s), ` +
              `${graphResult.sccs.length} SCC(s), ${units.length} compilation unit(s)`,
            );
          }

          ctx.logger.info(`Scaffolding target repo from ${units.length} compilation unit(s)…`);
          const scaffoldResult = await generateScaffold({
            outputPath: ctx.config.target.outputPath,
            targetLanguage: ctx.config.target.language,
            targetFramework: ctx.config.target.framework,
            projectName: ctx.config.projectName,
            compilationUnits: units,
            buildCommand: ctx.config.target.buildCommand,
          }, ctx.logger);
          if (ctx.config.target.buildCommand && scaffoldResult.filesCreated > 0) {
            ctx.logger.info('Verifying scaffold compiles…');
            const buildResult = await runCommand(
              ctx, 'build', ctx.config.target.buildCommand, 'scaffold-verify', flowCtx.signal,
            );
            if (!buildResult.success) {
              recordAdvisoryFailure(
                ctx,
                'scaffold-verification',
                new Error(`Scaffold build verification failed: ${buildResult.error ?? 'unknown'}`),
              );
            } else {
              ctx.logger.info('Scaffold builds successfully');
            }
          }
        }
      } catch (err) {
        assertPhaseSuccess({
          phase: 3, name: 'Migration Strategy', success: false,
          duration: Date.now() - start,
          error: `Failed to generate required scaffold: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    } else {
      ctx.logger.info('No compilation-units.json — skipping scaffold');
    }
    await ctx.checkpoint.completeScaffold();
  } else {
    ctx.logger.info('Resuming Phase 3 — scaffold already generated');
  }

  return {
    phase: 3, name: 'Migration Strategy', success: true,
    outputPath: ctx.paths.strategyFile, duration: Date.now() - start,
  };
}
