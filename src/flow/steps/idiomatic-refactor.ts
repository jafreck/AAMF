/**
 * Phase 7 — Idiomatic Refactor (task-graph approach, scalable)
 *
 * 1. Chunked review: parallel idiomatic-reviewers scoped to compilation units.
 * 2. Planning: idiomatic-planner constructs a dependency-ordered task graph.
 * 3. Parallel execution: idiomatic-refactorer runs for independent tasks concurrently.
 *
 * Findings and tasks are stored as sidecar artifact files to keep
 * checkpoint saves constant-size at any codebase scale.
 */

import { join, resolve } from 'node:path';
import type { FlowExecutionContext } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult, CompilationUnit } from '../../agents/types.js';
import { readJson, writeJson, fileExists } from '../../util/fs.js';
import {
  splitIntoNonOverlappingBatches,
  topologicalSort as sortTaskDag,
} from '../../execution/task-graph.js';
import {
  buildInvocation, launchAgentWithEvents, loadCompilationUnits, recordTokens,
  finalizePhaseTransaction, rollbackPhaseCandidate, runCommand, runParallelInvocations,
  runPhaseVerificationGates, getPhase7Cursor, savePhase7Cursor,
  assertPhaseSuccess, updateTargetIndex,
} from './shared.js';
import { resolveLoopMaxIterations } from '../iteration-policy.js';
import { PHASE } from '../phases.js';

// ─── Types ──────────────────────────────────────────────────────────────────

interface IdiomaticIssue {
  file: string;
  location: string;
  category?: string;
  issue: string;
  suggestion: string;
  details?: string;
  relatedFiles?: string[];
}

interface IdiomaticTask {
  id: string;
  name: string;
  description: string;
  files: string[];
  issues: Array<{ file: string; location: string; issue: string; suggestion: string }>;
  dependencies: string[];
}

// ─── Artifact Helpers ───────────────────────────────────────────────────────

function reviewArtifactPath(ctx: MigrationFlowContext): string {
  return join(ctx.paths.artifactsPlanningDir, 'idiomatic-review.json');
}

function taskArtifactPath(ctx: MigrationFlowContext): string {
  return join(ctx.paths.artifactsPlanningDir, 'idiomatic-tasks.json');
}

async function loadIssuesFromArtifact(ctx: MigrationFlowContext): Promise<IdiomaticIssue[]> {
  const path = reviewArtifactPath(ctx);
  if (!(await fileExists(path))) return [];
  return readJson<IdiomaticIssue[]>(path);
}

async function loadTasksFromArtifact(ctx: MigrationFlowContext): Promise<IdiomaticTask[]> {
  const path = taskArtifactPath(ctx);
  if (!(await fileExists(path))) return [];
  return readJson<IdiomaticTask[]>(path);
}

// ─── Compilation Unit Discovery ─────────────────────────────────────────────

function buildReviewChunks(
  units: CompilationUnit[],
): Array<{ id: string; name: string; targetPath: string }> {
  if (units.length === 0) {
    return [{ id: 'all', name: 'full codebase', targetPath: '.' }];
  }
  return units.map(u => ({
    id: u.id,
    name: u.name,
    targetPath: u.targetPath,
  }));
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Run the full Phase 7 idiomatic refactor pipeline:
 * chunked read-only review → read-only plan → bounded per-batch transactions.
 * Each non-overlapping refactor batch owns its own shadow-Git transaction so
 * a single batch failure never discards previously accepted refactor batches.
 */
export async function runIdiomaticRefactorPipeline(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<{ tasksCompleted: number }> {
  const ctx = flowCtx.context;
  const initialCursor = getPhase7Cursor(ctx);
  const start = Date.now();
  const concurrency = ctx.config.options.maxParallelAgents ?? 3;
  const maxIterations = resolveLoopMaxIterations(
    ctx.config.options.idiomaticRefactor?.maxIterations,
    1,
  );
  const startIteration = Math.max(0, initialCursor.iteration);
  let cumulativeCompleted = 0;

  for (let iter = startIteration; iter < maxIterations; iter++) {
    const isResumingThisIter = iter === startIteration;
    const cursor = isResumingThisIter ? initialCursor : { iteration: iter, issueIndex: 0 };

    // ── Step 1: Chunked Parallel Review ────────────────────────────────────

    let issues: IdiomaticIssue[];

    if (isResumingThisIter && (
      cursor.lastSuccessfulStep === 'plan-complete' ||
      cursor.lastSuccessfulStep === 'task-complete' ||
      cursor.lastSuccessfulStep === 'review-complete'
    )) {
      issues = await loadIssuesFromArtifact(ctx);
      ctx.logger.info(`Resuming Phase 7 iteration ${iter} with ${issues.length} issue(s) from artifact`);
    } else {
      const units = await loadCompilationUnits(ctx);
      const chunks = buildReviewChunks(units);

      ctx.logger.info(`Phase 7 review (iteration ${iter}): ${chunks.length} chunk(s) with concurrency ${concurrency}`);

      // Build invocations — one reviewer per chunk with scoped payload
      const reviewInvocations = await Promise.all(
        chunks.map(async (chunk) => {
          const reviewCtx = await ctx.contextBuilder.buildContext(
            'idiomatic-reviewer', PHASE.IDIOMATIC, chunk.id,
            { scope: { unitId: chunk.id, unitName: chunk.name, targetPath: chunk.targetPath } },
          );
          return buildInvocation(ctx, 'idiomatic-reviewer', reviewCtx, PHASE.IDIOMATIC, chunk.id);
        }),
      );

      const reviewResults = await runParallelInvocations(ctx, PHASE.IDIOMATIC, reviewInvocations, {
        concurrency,
        signal: flowCtx.signal,
      });

      // Merge all findings
      issues = [];
      for (let i = 0; i < reviewResults.length; i++) {
        const result = reviewResults[i]!;
        if (!result.success) {
          assertPhaseSuccess({
            phase: 7, name: 'Idiomatic Refactor', success: false,
            duration: Date.now() - start,
            error: `Idiomatic review failed for chunk ${chunks[i]!.id}: ${result.error ?? 'unknown'}`,
            exitCode: result.exitCode ?? undefined,
            stderr: result.stderr,
          });
        }
        if (result.extensions.outputParsed && Array.isArray(result.extensions.structuredOutput?.['issues'])) {
          const chunkIssues = result.extensions.structuredOutput['issues'] as IdiomaticIssue[];
          issues.push(...chunkIssues);
        } else {
          assertPhaseSuccess({
            phase: 7, name: 'Idiomatic Refactor', success: false,
            duration: Date.now() - start,
            error: `No structured output from reviewer for chunk ${chunks[i]!.id}`,
          });
        }
      }

      if (issues.length === 0) {
        ctx.logger.info('Idiomatic review found no issues — stopping refactor');
        await savePhase7Cursor(ctx, { iteration: iter, issueIndex: 0, lastSuccessfulStep: 'no-issues' });
        break;
      }

      // Deduplicate issues by file+location
      const seen = new Set<string>();
      issues = issues.filter(issue => {
        const key = `${issue.file}:${issue.location}:${issue.issue}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      ctx.logger.info(`Idiomatic review found ${issues.length} issue(s) across ${new Set(issues.map(i => i.file)).size} file(s)`);

      // Write to sidecar artifact (not inline in checkpoint)
      await writeJson(reviewArtifactPath(ctx), issues);
      await savePhase7Cursor(ctx, {
        iteration: iter, issueIndex: 0,
        lastSuccessfulStep: 'review-complete',
        reviewArtifact: reviewArtifactPath(ctx),
      });
    }

    // ── Step 2: Task Graph Construction ────────────────────────────────────

    let tasks: IdiomaticTask[];

    if (isResumingThisIter && cursor.lastSuccessfulStep === 'task-complete' && cursor.taskArtifact) {
      tasks = await loadTasksFromArtifact(ctx);
      const completedSet = new Set(cursor.completedTaskIds ?? []);
      ctx.logger.info(`Resuming Phase 7 execution: ${tasks.length} task(s), ${completedSet.size} completed`);
    } else if (isResumingThisIter && cursor.lastSuccessfulStep === 'plan-complete' && cursor.taskArtifact) {
      tasks = await loadTasksFromArtifact(ctx);
      ctx.logger.info(`Resuming Phase 7 from plan: ${tasks.length} task(s)`);
    } else {
      const planCtx = await ctx.contextBuilder.buildContext('idiomatic-planner', PHASE.IDIOMATIC, undefined, {
        reviewFindings: { issues },
      });
      const planInv = buildInvocation(ctx, 'idiomatic-planner', planCtx, PHASE.IDIOMATIC);
      const planResult = await launchAgentWithEvents(ctx, planInv, flowCtx.signal);
      recordTokens(ctx, planResult, PHASE.IDIOMATIC);

      if (!planResult.success) {
        const failResult: PhaseResult = {
          phase: 7, name: 'Idiomatic Refactor', success: false,
          duration: Date.now() - start, error: planResult.error,
          exitCode: planResult.exitCode ?? undefined, stderr: planResult.stderr,
        };
        assertPhaseSuccess(failResult);
      }

      if (planResult.extensions.outputParsed && Array.isArray(planResult.extensions.structuredOutput?.['tasks'])) {
        tasks = planResult.extensions.structuredOutput['tasks'] as IdiomaticTask[];
      } else {
        ctx.logger.warn('Idiomatic-planner structured output unavailable');
        const failResult: PhaseResult = {
          phase: 7, name: 'Idiomatic Refactor', success: false,
          duration: Date.now() - start, error: 'No structured tasks output',
        };
        assertPhaseSuccess(failResult);
        return { tasksCompleted: cumulativeCompleted }; // unreachable
      }

      if (tasks.length === 0) {
        ctx.logger.info('Idiomatic planner produced no tasks — stopping refactor');
        await savePhase7Cursor(ctx, { iteration: iter, issueIndex: 0, lastSuccessfulStep: 'no-tasks' });
        break;
      }

      try {
        tasks = sortTaskDag(tasks, { missingDependencyPolicy: 'ignore' });
      } catch (err) {
        assertPhaseSuccess({
          phase: 7, name: 'Idiomatic Refactor', success: false,
          duration: Date.now() - start,
          error: `Invalid idiomatic task graph: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      ctx.logger.info(`Idiomatic planner constructed ${tasks.length} task(s) in dependency order`);

      await writeJson(taskArtifactPath(ctx), tasks);
      await savePhase7Cursor(ctx, {
        iteration: iter, issueIndex: 0,
        lastSuccessfulStep: 'plan-complete',
        reviewArtifact: reviewArtifactPath(ctx),
        taskArtifact: taskArtifactPath(ctx),
        completedTaskIds: [],
      });
    }

    // ── Step 3: Execute Tasks (parallel where independent) ─────────────────

    const completedTaskIds = new Set<string>(isResumingThisIter ? (cursor.completedTaskIds ?? []) : []);
    const remaining = tasks.filter(t => !completedTaskIds.has(t.id));

    if (remaining.length === 0) {
      ctx.logger.info(`All idiomatic tasks already completed for iteration ${iter}`);
      cumulativeCompleted += tasks.length;
      continue;
    }

    ctx.logger.info(`Executing ${remaining.length} idiomatic task(s) with concurrency ${concurrency}`);

    const taskMap = new Map(tasks.map(t => [t.id, t]));
    const completed = new Set(completedTaskIds);
    let iterCompleted = completed.size;
    let batchCounter = 0;

    while (true) {
      const ready = tasks.filter(t =>
        !completed.has(t.id) &&
        t.dependencies.every(dep => completed.has(dep) || !taskMap.has(dep)),
      );

      if (ready.length === 0) {
        const unfinished = tasks.filter(t => !completed.has(t.id));
        if (unfinished.length > 0) {
          assertPhaseSuccess({
            phase: 7, name: 'Idiomatic Refactor', success: false,
            duration: Date.now() - start,
            error: `${unfinished.length} idiomatic task(s) have unresolvable dependencies: ${unfinished.map(task => task.id).join(', ')}`,
          });
        }
        break;
      }

      const knownFileTasks = ready.filter(t => t.files.length > 0);
      const unknownFileTasks = ready.filter(t => t.files.length === 0);
      const batches = [
        ...splitIntoNonOverlappingBatches(
          knownFileTasks,
          task => task.files.map(file => resolve(ctx.config.target.outputPath, file)),
        ),
        ...unknownFileTasks.map(task => [task]),
      ];
      ctx.logger.info(
        `Idiomatic wave: ${ready.length} task(s) in ${batches.length} bounded batch(es)`,
      );

      for (const batch of batches) {
        const batchScope = `phase-7-iter-${iter}-batch-${batchCounter++}`;
        const batchModifiedFiles = new Set<string>();
        await ctx.targetChanges.begin(batchScope);
        try {
          const waveInvocations = await Promise.all(
            batch.map(async (task) => {
              const refactorCtx = await ctx.contextBuilder.buildContext(
                'idiomatic-refactorer', PHASE.IDIOMATIC, task.id, { task },
              );
              return buildInvocation(ctx, 'idiomatic-refactorer', refactorCtx, PHASE.IDIOMATIC, task.id);
            }),
          );

          const waveResults = await runParallelInvocations(ctx, PHASE.IDIOMATIC, waveInvocations, {
            concurrency: Math.min(concurrency, batch.length),
            signal: flowCtx.signal,
          });

          for (let i = 0; i < waveResults.length; i++) {
            const task = batch[i]!;
            const result = waveResults[i]!;
            if (!result.success) {
              assertPhaseSuccess({
                phase: 7, name: 'Idiomatic Refactor', success: false,
                duration: Date.now() - start,
                error: `Idiomatic refactorer failed for task ${task.id}: ${result.error ?? 'unknown'}`,
                exitCode: result.exitCode ?? undefined,
                stderr: result.stderr,
              });
            }
            for (const file of result.extensions.outputFiles ?? task.files) {
              if (file) batchModifiedFiles.add(file);
            }
            ctx.logger.info(`Completed idiomatic task ${task.id}: ${task.name}`);
          }

          // Exclusive post-quiescence barrier: format + build/lint/test verification gates
          if (ctx.config.target.formatCommand) {
            const fmtResult = await runCommand(
              ctx,
              'format',
              ctx.config.target.formatCommand,
              batchScope,
              flowCtx.signal,
            );
            if (!fmtResult.success) {
              assertPhaseSuccess({
                phase: 7, name: 'Idiomatic Refactor', success: false,
                duration: Date.now() - start,
                error: `Phase 7 format failed for ${batchScope}: ${fmtResult.error ?? 'unknown'}`,
              });
            }
          }

          await runPhaseVerificationGates(
            ctx,
            PHASE.IDIOMATIC,
            'Idiomatic Refactor',
            batchScope,
            flowCtx.signal,
          );

          await updateTargetIndex(ctx, [...batchModifiedFiles], `Phase 7 target index update (${batchScope})`);

          for (const task of batch) {
            completed.add(task.id);
            iterCompleted++;
          }

          await finalizePhaseTransaction(
            ctx,
            batchScope,
            PHASE.IDIOMATIC,
            `validated idiomatic refactor batch [${batch.map(t => t.id).join(', ')}]`,
            async () => {
              await savePhase7Cursor(ctx, {
                iteration: iter, issueIndex: iterCompleted,
                lastSuccessfulStep: 'task-complete',
                reviewArtifact: reviewArtifactPath(ctx),
                taskArtifact: taskArtifactPath(ctx),
                completedTaskIds: [...completed],
              });
            },
          );
        } catch (error) {
          await rollbackPhaseCandidate(ctx, batchScope, PHASE.IDIOMATIC, { onlyIfPending: true });
          throw error;
        }
      }
    }

    cumulativeCompleted += iterCompleted;
    await savePhase7Cursor(ctx, {
      iteration: iter + 1, issueIndex: 0,
      lastSuccessfulStep: 'iteration-complete',
    });
  }

  ctx.logger.info(`Phase 7 complete: ${cumulativeCompleted} idiomatic refactoring task(s) executed`);
  return { tasksCompleted: cumulativeCompleted };
}
