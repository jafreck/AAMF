/**
 * Phase 7 — Idiomatic Refactor (native resumable flow nodes)
 *
 *   idiomatic-review  → chunked read-only reviewers scoped to compilation units
 *   idiomatic-plan    → conditional read-only planner constructing dependency-ordered task graph
 *   idiomatic-batches → dynamic subflow executing dependency-ordered bounded batch transactions
 *
 * Findings and tasks are stored as sidecar planning artifacts to keep native
 * checkpoints compact. No Phase7Cursor exists.
 */

import { join, resolve } from 'node:path';
import {
  FlowRunner,
  defineFlow,
  step,
  type FlowDefinition,
  type FlowExecutionContext,
  type FlowNode,
  type FlowRunnerOptions,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult, CompilationUnit } from '../../agents/types.js';
import { ensureDir, readJson, writeJson, fileExists } from '../../util/fs.js';
import {
  computeTopologicalLayers,
  splitIntoNonOverlappingBatches,
  topologicalSort as sortTaskDag,
} from '../../execution/task-graph.js';
import { SubflowCheckpointAdapter } from '../checkpoint-adapter.js';
import { resolveCheckpointFlowId } from '../../core/checkpoint.js';
import {
  buildInvocation, launchAgentWithInfraRetry, loadCompilationUnits,
  finalizePhaseTransaction, rollbackPhaseCandidate, runCommand, runParallelInvocations,
  runPhaseVerificationGates, assertPhaseSuccess, updateTargetIndex, resolveIndexedTargetFiles,
} from './shared.js';
import { resolveLoopMaxIterations } from '../iteration-policy.js';
import { PHASE } from '../phases.js';

export const IDIOMATIC_REVIEW_FLOW_ID = 'phase-7-review';
export const IDIOMATIC_BATCHES_FLOW_ID = 'phase-7-idiomatic-batches';

export interface IdiomaticIssue {
  file: string;
  location: string;
  category?: string;
  issue: string;
  suggestion: string;
  details?: string;
  relatedFiles?: string[];
}

export interface IdiomaticTask {
  id: string;
  name: string;
  description: string;
  files: string[];
  issues: Array<{ file: string; location: string; issue: string; suggestion: string }>;
  dependencies: string[];
}

export interface IdiomaticReviewOutput {
  issueCount: number;
  reviewArtifact: string;
}

export interface IdiomaticPlanOutput {
  taskCount: number;
  taskArtifact: string;
}

function reviewArtifactPath(ctx: MigrationFlowContext): string {
  return join(ctx.paths.artifactsPlanningDir, 'idiomatic-review.json');
}

function extractIterationTag(executionPath: readonly string[]): string | undefined {
  for (let i = executionPath.length - 1; i >= 0; i--) {
    const seg = executionPath[i]!;
    if (/^(?:iteration-\d+|iter-\d+)$/.test(seg)) return seg;
  }
  return undefined;
}

export function idiomaticReviewUnitArtifactPath(
  ctx: MigrationFlowContext,
  unitId: string,
  iterationTag?: string,
): string {
  const suffix = iterationTag ? `${iterationTag}-${unitId}` : unitId;
  return join(ctx.paths.artifactsPlanningDir, `idiomatic-review-unit-${suffix}.json`);
}

function readIdiomaticReviewOutput(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): IdiomaticReviewOutput | undefined {
  const raw = flowCtx.getStepOutput<unknown>('idiomatic-review');
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['issueCount'] === 'number' && typeof obj['reviewArtifact'] === 'string') {
    return obj as unknown as IdiomaticReviewOutput;
  }
  const container = (obj['outputs'] && typeof obj['outputs'] === 'object')
    ? (obj['outputs'] as Record<string, unknown>)
    : obj;
  const nested = container['idiomatic-review-aggregate'];
  if (nested && typeof nested === 'object') {
    const candidate = nested as Record<string, unknown>;
    if (typeof candidate['issueCount'] === 'number' && typeof candidate['reviewArtifact'] === 'string') {
      return candidate as unknown as IdiomaticReviewOutput;
    }
  }
  return undefined;
}

function taskArtifactPath(ctx: MigrationFlowContext): string {
  return join(ctx.paths.artifactsPlanningDir, 'idiomatic-tasks.json');
}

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

// ─── Step 7.1: Chunked Parallel Review (read-only dynamic subflow) ──────────

export function computePhase7ReviewRunnerOptions(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): FlowRunnerOptions<MigrationFlowContext> {
  const scopeKey = `phase-7-review:${flowCtx.executionPath.join('/')}`;
  return {
    checkpoint: new SubflowCheckpointAdapter(flowCtx.context.checkpoint, scopeKey, PHASE.IDIOMATIC),
    concurrency: flowCtx.context.config.execution.maxParallelAgents ?? 3,
    concurrentNodes: true,
  };
}

export async function buildIdiomaticReviewSubflow(
  parentCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FlowDefinition<MigrationFlowContext>> {
  const ctx = parentCtx.context;
  const concurrency = ctx.config.execution.maxParallelAgents ?? 3;
  const iterationTag = extractIterationTag(parentCtx.executionPath);
  const units = await loadCompilationUnits(ctx);
  const chunks = buildReviewChunks(units);
  await ensureDir(ctx.paths.artifactsPlanningDir);

  ctx.logger.info(`Phase 7 review: ${chunks.length} chunk(s) with concurrency ${concurrency}`);

  let activeChunks = 0;
  const unitStepIds: string[] = [];
  const nodes: FlowNode<MigrationFlowContext>[] = [];

  for (const chunk of chunks) {
    const unitStepId = `review-unit-${chunk.id}`;
    unitStepIds.push(unitStepId);
    nodes.push(step<MigrationFlowContext>({
      id: unitStepId,
      run: async (c) => {
        const innerCtx = c.context;
        const start = Date.now();
        activeChunks++;
        innerCtx.peakConcurrency = Math.max(innerCtx.peakConcurrency, activeChunks);
        try {
          const reviewCtx = await innerCtx.contextBuilder.buildContext(
            'idiomatic-reviewer',
            PHASE.IDIOMATIC,
            chunk.id,
            { scope: { unitId: chunk.id, unitName: chunk.name, targetPath: chunk.targetPath } },
          );
          const inv = buildInvocation(innerCtx, 'idiomatic-reviewer', reviewCtx, PHASE.IDIOMATIC, chunk.id);
          const result = await launchAgentWithInfraRetry(innerCtx, inv, c.signal);

          if (!result.success) {
            assertPhaseSuccess({
              phase: 7,
              name: 'Idiomatic Refactor',
              success: false,
              duration: Date.now() - start,
              error: `Idiomatic review failed for chunk ${chunk.id}: ${result.error ?? 'unknown'}`,
              exitCode: result.exitCode ?? undefined,
              stderr: result.stderr,
            });
          }

          if (!result.extensions.outputParsed || !Array.isArray(result.extensions.structuredOutput?.['issues'])) {
            assertPhaseSuccess({
              phase: 7,
              name: 'Idiomatic Refactor',
              success: false,
              duration: Date.now() - start,
              error: `No structured output from reviewer for chunk ${chunk.id}`,
            });
          }

          const chunkIssues = result.extensions.structuredOutput!['issues'] as IdiomaticIssue[];
          const sidecarPath = idiomaticReviewUnitArtifactPath(innerCtx, chunk.id, iterationTag);
          await ensureDir(innerCtx.paths.artifactsPlanningDir);
          await writeJson(sidecarPath, chunkIssues);
          return { unitId: chunk.id, issueCount: chunkIssues.length };
        } finally {
          activeChunks--;
        }
      },
    }));
  }

  nodes.push(step<MigrationFlowContext>({
    id: 'idiomatic-review-aggregate',
    dependsOn: unitStepIds,
    run: async (c) => {
      const innerCtx = c.context;
      let issues: IdiomaticIssue[] = [];
      for (const chunk of chunks) {
        const sidecarPath = idiomaticReviewUnitArtifactPath(innerCtx, chunk.id, iterationTag);
        if (await fileExists(sidecarPath)) {
          const chunkIssues = await readJson<IdiomaticIssue[]>(sidecarPath);
          if (Array.isArray(chunkIssues)) {
            issues.push(...chunkIssues);
          }
        }
      }

      const seen = new Set<string>();
      issues = issues.filter(issue => {
        const key = `${issue.file}:${issue.location}:${issue.issue}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      const artifact = reviewArtifactPath(innerCtx);
      await ensureDir(innerCtx.paths.artifactsPlanningDir);
      await writeJson(artifact, issues);
      if (issues.length === 0) {
        innerCtx.logger.info('Idiomatic review found no issues — stopping refactor');
      } else {
        innerCtx.logger.info(`Idiomatic review found ${issues.length} issue(s) across ${new Set(issues.map(i => i.file)).size} file(s)`);
      }
      return { issueCount: issues.length, reviewArtifact: artifact } satisfies IdiomaticReviewOutput;
    },
  }));

  return defineFlow<MigrationFlowContext>(IDIOMATIC_REVIEW_FLOW_ID, nodes);
}

export async function runIdiomaticReview(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<IdiomaticReviewOutput> {
  const ctx = flowCtx.context;
  const subflowDef = await buildIdiomaticReviewSubflow(flowCtx);
  const runner = new FlowRunner<MigrationFlowContext>();
  const runResult = await runner.run(subflowDef, ctx, {
    ...computePhase7ReviewRunnerOptions(flowCtx),
    signal: flowCtx.signal,
  });
  if (runResult.status !== 'completed') {
    throw runResult.error ?? new Error('Phase 7 idiomatic review subflow failed');
  }
  const artifact = reviewArtifactPath(ctx);
  const issues = (await fileExists(artifact)) ? await readJson<IdiomaticIssue[]>(artifact) : [];
  return { issueCount: issues.length, reviewArtifact: artifact };
}

export function hasIdiomaticIssues(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): boolean {
  const out = readIdiomaticReviewOutput(flowCtx);
  return (out?.issueCount ?? 0) > 0;
}

// ─── Step 7.2: Task Graph Planning (read-only) ──────────────────────────────

export async function runIdiomaticPlan(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<IdiomaticPlanOutput> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const reviewPath = readIdiomaticReviewOutput(flowCtx)?.reviewArtifact
    ?? reviewArtifactPath(ctx);
  const issues = (await fileExists(reviewPath)) ? await readJson<IdiomaticIssue[]>(reviewPath) : [];

  const planCtx = await ctx.contextBuilder.buildContext('idiomatic-planner', PHASE.IDIOMATIC, undefined, {
    reviewFindings: { issues },
  });
  const planInv = buildInvocation(ctx, 'idiomatic-planner', planCtx, PHASE.IDIOMATIC);
  const planResult = await launchAgentWithInfraRetry(ctx, planInv, flowCtx.signal);

  if (!planResult.success) {
    const failResult: PhaseResult = {
      phase: 7, name: 'Idiomatic Refactor', success: false,
      duration: Date.now() - start, error: planResult.error,
      exitCode: planResult.exitCode ?? undefined, stderr: planResult.stderr,
    };
    assertPhaseSuccess(failResult);
  }

  let tasks: IdiomaticTask[] = [];
  if (planResult.extensions.outputParsed && Array.isArray(planResult.extensions.structuredOutput?.['tasks'])) {
    tasks = planResult.extensions.structuredOutput['tasks'] as IdiomaticTask[];
  } else {
    ctx.logger.warn('Idiomatic-planner structured output unavailable');
    assertPhaseSuccess({
      phase: 7, name: 'Idiomatic Refactor', success: false,
      duration: Date.now() - start, error: 'No structured tasks output',
    });
  }

  if (tasks.length > 0) {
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
  } else {
    ctx.logger.info('Idiomatic planner produced no tasks — stopping refactor');
  }

  const artifact = taskArtifactPath(ctx);
  await writeJson(artifact, tasks);
  return { taskCount: tasks.length, taskArtifact: artifact };
}

export function hasIdiomaticTasks(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): boolean {
  if (!hasIdiomaticIssues(flowCtx)) return false;
  const out = flowCtx.getStepOutput<IdiomaticPlanOutput>('idiomatic-plan');
  return (out?.taskCount ?? 0) > 0;
}

// ─── Step 7.3: Dynamic Subflow for Dependency-Ordered Bounded Batches ───────

export function computePhase7BatchRunnerOptions(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): FlowRunnerOptions<MigrationFlowContext> {
  const scopeKey = `phase-7-refactor:${flowCtx.executionPath.join('/')}`;
  return {
    checkpoint: new SubflowCheckpointAdapter(flowCtx.context.checkpoint, scopeKey, PHASE.IDIOMATIC),
    concurrency: 1,
  };
}

export async function buildIdiomaticBatchesSubflow(
  parentCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FlowDefinition<MigrationFlowContext>> {
  const ctx = parentCtx.context;
  const tasksPath = parentCtx.getStepOutput<IdiomaticPlanOutput>('idiomatic-plan')?.taskArtifact
    ?? taskArtifactPath(ctx);
  if (!(await fileExists(tasksPath))) {
    return defineFlow(IDIOMATIC_BATCHES_FLOW_ID, []);
  }
  const tasks = await readJson<IdiomaticTask[]>(tasksPath);
  if (tasks.length === 0) {
    return defineFlow(IDIOMATIC_BATCHES_FLOW_ID, []);
  }

  const subflowKey = `phase-7-refactor:${parentCtx.executionPath.join('/')}`;
  const concurrency = ctx.config.execution.maxParallelAgents ?? 3;
  const layers = computeTopologicalLayers(tasks, { missingDependencyPolicy: 'ignore' });

  const nodes: FlowNode<MigrationFlowContext>[] = [];
  let prevId: string | undefined;
  let batchCounter = 0;

  for (const layer of layers) {
    const knownFileTasks = layer.filter(t => t.files.length > 0);
    const unknownFileTasks = layer.filter(t => t.files.length === 0);
    const batches = [
      ...splitIntoNonOverlappingBatches(
        knownFileTasks,
        task => task.files.map(file => resolve(ctx.config.target.outputPath, file)),
      ),
      ...unknownFileTasks.map(task => [task]),
    ];

    for (const batch of batches) {
      const batchId = `batch-${batchCounter++}-${batch.map(t => t.id).join('-')}`;
      const batchScope = `phase-7-${batchId}`;

      nodes.push(step<MigrationFlowContext>({
        id: batchId,
        dependsOn: prevId ? [prevId] : undefined,
        run: async (c) => {
          const innerCtx = c.context;
          const start = Date.now();
          const batchModifiedFiles = new Set<string>();
          const batchCompletionRef = {
            executionId: c.executionId,
            flowId: resolveCheckpointFlowId(c),
            ownerPhase: PHASE.IDIOMATIC,
            subflowKey,
          };
          await innerCtx.targetChanges.begin(batchScope, {
            executionScopePrefix: `${IDIOMATIC_BATCHES_FLOW_ID}/${batchId}`,
            completionRef: batchCompletionRef,
          });
          try {
            const invocations = await Promise.all(
              batch.map(async (task) => {
                const refactorCtx = await innerCtx.contextBuilder.buildContext(
                  'idiomatic-refactorer', PHASE.IDIOMATIC, task.id, { task },
                );
                return buildInvocation(innerCtx, 'idiomatic-refactorer', refactorCtx, PHASE.IDIOMATIC, task.id);
              }),
            );

            const results = await runParallelInvocations(innerCtx, PHASE.IDIOMATIC, invocations, {
              concurrency: Math.min(concurrency, batch.length),
              launcher: inv => launchAgentWithInfraRetry(innerCtx, inv, c.signal),
              signal: c.signal,
            });

            for (let i = 0; i < results.length; i++) {
              const task = batch[i]!;
              const result = results[i]!;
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
              innerCtx.logger.info(`Completed idiomatic task ${task.id}: ${task.name}`);
            }

            if (innerCtx.config.target.formatCommand) {
              const fmtResult = await runCommand(
                innerCtx,
                'format',
                innerCtx.config.target.formatCommand,
                batchScope,
                c.signal,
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
              innerCtx,
              PHASE.IDIOMATIC,
              'Idiomatic Refactor',
              batchScope,
              c.signal,
            );

            await finalizePhaseTransaction(
              innerCtx,
              batchScope,
              PHASE.IDIOMATIC,
              `validated idiomatic refactor batch [${batch.map(t => t.id).join(', ')}]`,
              async (accepted) => {
                const indexedFiles = resolveIndexedTargetFiles(
                  innerCtx,
                  accepted.changedPaths,
                  [...batchModifiedFiles],
                );
                await updateTargetIndex(
                  innerCtx,
                  indexedFiles,
                  `Phase 7 target index update (${batchScope})`,
                );
              },
              batchCompletionRef,
            );
            return { tasksCompleted: batch.length };
          } catch (error) {
            await rollbackPhaseCandidate(innerCtx, batchScope, PHASE.IDIOMATIC, {
              onlyIfPending: true,
              subflowKey,
              executionPrefix: `${IDIOMATIC_BATCHES_FLOW_ID}/${batchId}`,
            });
            throw error;
          }
        },
      }));
      prevId = batchId;
    }
  }

  return defineFlow(IDIOMATIC_BATCHES_FLOW_ID, nodes);
}

/** `until` predicate for the Phase 7 loop: stop when no issues or no tasks remain. */
export function idiomaticConverged(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): boolean {
  const review = readIdiomaticReviewOutput(flowCtx);
  if (review && review.issueCount === 0) return true;
  const plan = flowCtx.getStepOutput<IdiomaticPlanOutput>('idiomatic-plan');
  if (plan && plan.taskCount === 0) return true;
  return false;
}

/** Convenience runner executing the Phase 7 native loop directly (for step unit tests). */
export async function runIdiomaticRefactorPipeline(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<{ tasksCompleted: number }> {
  const { FlowRunner } = await import('@cadre-dev/framework/flow');
  const ctx = flowCtx.context;
  const maxIterations = resolveLoopMaxIterations(
    ctx.config.pipeline.idiomaticRefactor?.maxIterations,
    1,
  );
  let cumulativeCompleted = 0;

  for (let iter = 0; iter < maxIterations; iter++) {
    const iterFlowCtx: FlowExecutionContext<MigrationFlowContext> = {
      ...flowCtx,
      executionPath: [...flowCtx.executionPath, `iter-${iter}`],
    };
    const review = await runIdiomaticReview(iterFlowCtx);
    if (review.issueCount === 0) break;

    const plan = await runIdiomaticPlan(iterFlowCtx);
    if (plan.taskCount === 0) break;

    const subflowDef = await buildIdiomaticBatchesSubflow(iterFlowCtx);
    const runner = new FlowRunner<MigrationFlowContext>();
    const runResult = await runner.run(subflowDef, ctx, {
      checkpoint: new SubflowCheckpointAdapter(ctx.checkpoint, `phase-7-refactor:iter-${iter}`, PHASE.IDIOMATIC),
      concurrency: 1,
      signal: flowCtx.signal,
    });
    if (runResult.status !== 'completed') {
      throw runResult.error ?? new Error('Phase 7 idiomatic refactor subflow failed');
    }
    cumulativeCompleted += plan.taskCount;
  }

  return { tasksCompleted: cumulativeCompleted };
}
