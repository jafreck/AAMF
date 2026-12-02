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
import { ParallelExecutor } from '../../execution/parallel-executor.js';
import { readJson, writeJson, fileExists } from '../../util/fs.js';
import {
  buildInvocation, launchAgentWithEvents, recordTokens,
  commitForPhase, runCommand, runPhaseVerificationGates,
  getPhase7Cursor, savePhase7Cursor,
  assertPhaseSuccess,
} from './shared.js';
import { resolveLoopMaxIterations } from '../iteration-policy.js';
import { PHASE } from '../phases.js';
import { nodeIdToPhase } from '../phase-registry.js';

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

const PHASE7_CHANGE_SCOPE = 'phase-7-idiomatic-refactor';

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

async function loadCompilationUnits(ctx: MigrationFlowContext): Promise<CompilationUnit[]> {
  const cuPath = join(ctx.paths.artifactsPlanningDir, 'compilation-units.json');
  if (!(await fileExists(cuPath))) return [];
  try {
    return await readJson<CompilationUnit[]>(cuPath);
  } catch {
    return [];
  }
}

/**
 * Build review chunks from compilation units. Each chunk scopes a reviewer
 * to the target files belonging to one compilation unit.
 * Falls back to a single "all files" chunk when no units are available.
 */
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
 * chunked review → plan → parallel execute.
 */
export async function runIdiomaticRefactorPipeline(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<{ tasksCompleted: number }> {
  const ctx = flowCtx.context;
  await ctx.targetChanges.begin(PHASE7_CHANGE_SCOPE, { mode: 'full' });
  try {
    const result = await runIdiomaticRefactorPipelineCandidate(flowCtx);
    await commitForPhase(ctx, PHASE.IDIOMATIC, 'validated idiomatic refactor');
    await ctx.targetChanges.accept(PHASE7_CHANGE_SCOPE);
    return result;
  } catch (error) {
    if (ctx.targetKbServer) {
      await ctx.targetKbServer.stop();
      ctx.targetKbServer = undefined;
    }
    await ctx.targetChanges.rollback(PHASE7_CHANGE_SCOPE);
    if (ctx.targetIndexer) await ctx.targetIndexer.invalidate();
    await ctx.checkpoint.invalidateExecutionFromPhase(PHASE.IDIOMATIC, nodeIdToPhase);
    throw error;
  }
}

async function runIdiomaticRefactorPipelineCandidate(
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

      const reviewExecutor = new ParallelExecutor(
        concurrency,
        (inv) => launchAgentWithEvents(ctx, inv, flowCtx.signal),
        ctx.logger,
      );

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

      const reviewResults = await reviewExecutor.executeAll(reviewInvocations);
      ctx.peakConcurrency = Math.max(ctx.peakConcurrency, reviewExecutor.peakConcurrency);

      // Merge all findings
      issues = [];
      for (let i = 0; i < reviewResults.length; i++) {
        const result = reviewResults[i]!;
        recordTokens(ctx, result, PHASE.IDIOMATIC);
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

      tasks = topologicalSort(tasks, ctx);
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
    const modifiedFiles = new Set<string>();
    let iterCompleted = completed.size;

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

      const batches = splitIntoNonOverlappingFileBatches(
        ready,
        ctx.config.target.outputPath,
      );
      ctx.logger.info(
        `Idiomatic wave: ${ready.length} task(s) in ${batches.length} non-overlapping batch(es)`,
      );

      for (const batch of batches) {
        const waveExecutor = new ParallelExecutor(
          concurrency,
          (inv) => launchAgentWithEvents(ctx, inv, flowCtx.signal),
          ctx.logger,
        );

        const waveInvocations = await Promise.all(
          batch.map(async (task) => {
            const refactorCtx = await ctx.contextBuilder.buildContext(
              'idiomatic-refactorer', PHASE.IDIOMATIC, task.id, { task },
            );
            return buildInvocation(ctx, 'idiomatic-refactorer', refactorCtx, PHASE.IDIOMATIC, task.id);
          }),
        );

        const waveResults = await waveExecutor.executeAll(waveInvocations);
        ctx.peakConcurrency = Math.max(ctx.peakConcurrency, waveExecutor.peakConcurrency);

        for (let i = 0; i < waveResults.length; i++) {
          const task = batch[i]!;
          const result = waveResults[i]!;
          recordTokens(ctx, result, PHASE.IDIOMATIC);

          if (result.success) {
            if (ctx.config.target.formatCommand) {
              const fmtResult = await runCommand(
                ctx,
                'format',
                ctx.config.target.formatCommand,
                `phase7-${task.id}`,
                flowCtx.signal,
              );
              if (!fmtResult.success) {
                assertPhaseSuccess({
                  phase: 7, name: 'Idiomatic Refactor', success: false,
                  duration: Date.now() - start,
                  error: `Phase 7 format failed for ${task.id}: ${fmtResult.error ?? 'unknown'}`,
                });
              }
            }
            for (const file of result.extensions.outputFiles ?? task.files) {
              if (file) modifiedFiles.add(file);
            }
            ctx.logger.info(`Completed idiomatic task ${task.id}: ${task.name}`);
          } else {
            assertPhaseSuccess({
              phase: 7, name: 'Idiomatic Refactor', success: false,
              duration: Date.now() - start,
              error: `Idiomatic refactorer failed for task ${task.id}: ${result.error ?? 'unknown'}`,
              exitCode: result.exitCode ?? undefined,
              stderr: result.stderr,
            });
          }

          completed.add(task.id);
          iterCompleted++;

          // Persist progress after each task
          await savePhase7Cursor(ctx, {
            iteration: iter, issueIndex: iterCompleted,
            lastSuccessfulStep: 'task-complete',
            reviewArtifact: reviewArtifactPath(ctx),
            taskArtifact: taskArtifactPath(ctx),
            completedTaskIds: [...completed],
          });
        }
      }
    }

    // ── Step 4: Mandatory build/lint/test verification gate ────────────────
    await runPhaseVerificationGates(
      ctx,
      PHASE.IDIOMATIC,
      'Idiomatic Refactor',
      `phase7-iter-${iter}`,
      flowCtx.signal,
    );

    if (ctx.targetIndexer && modifiedFiles.size > 0) {
      const filesToIndex = [...modifiedFiles];
      await ctx.gitLimiter(async () => {
        try {
          await ctx.targetIndexer!.updateForFiles(filesToIndex);
        } catch (err) {
          ctx.logger.warn(
            `Phase 7 target index update failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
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

function splitIntoNonOverlappingFileBatches(
  tasks: IdiomaticTask[],
  targetRoot: string,
): IdiomaticTask[][] {
  const pending = [...tasks];
  const batches: IdiomaticTask[][] = [];
  while (pending.length > 0) {
    const files = new Set<string>();
    const batch: IdiomaticTask[] = [];
    for (let index = 0; index < pending.length;) {
      const task = pending[index]!;
      const canonicalFiles = task.files.map(file => resolve(targetRoot, file));
      if (canonicalFiles.some(file => files.has(file))) {
        index++;
        continue;
      }
      batch.push(task);
      canonicalFiles.forEach(file => files.add(file));
      pending.splice(index, 1);
    }
    batches.push(batch);
  }
  return batches;
}

// ─── Topological Sort ───────────────────────────────────────────────────────

/**
 * Sort tasks in topological order based on their declared dependencies.
 * Tasks with unknown dependency IDs have those dependencies silently dropped.
 * If a cycle is detected, tasks are returned in declaration order with a warning.
 */
function topologicalSort(
  tasks: IdiomaticTask[],
  ctx: MigrationFlowContext,
): IdiomaticTask[] {
  const taskMap = new Map(tasks.map(t => [t.id, t]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const sorted: IdiomaticTask[] = [];

  function visit(id: string): boolean {
    if (visited.has(id)) return true;
    if (visiting.has(id)) return false; // cycle
    visiting.add(id);
    const task = taskMap.get(id);
    if (!task) return true;
    for (const dep of task.dependencies) {
      if (!taskMap.has(dep)) continue; // unknown dep — skip
      if (!visit(dep)) {
        ctx.logger.warn(`Cycle detected in idiomatic task graph involving ${id} → ${dep}`);
        return false;
      }
    }
    visiting.delete(id);
    visited.add(id);
    sorted.push(task);
    return true;
  }

  let hasCycle = false;
  for (const task of tasks) {
    if (!visit(task.id)) {
      hasCycle = true;
      break;
    }
  }

  if (hasCycle) {
    ctx.logger.warn('Cycle in idiomatic task graph — falling back to declaration order');
    return tasks;
  }

  return sorted;
}
