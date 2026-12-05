/**
 * migration-flow.ts — The declarative migration pipeline.
 *
 * Defines the complete runtime-owned pipeline in a single defineFlow()
 * declaration. Phase ordering, budget enforcement,
 * conditional execution, convergence loops, and parallel fan-out are
 * expressed via the @cadre-dev/framework flow DSL.
 */

import {
  defineFlow,
  step,
  gate,
  conditional,
  loop,
  subflow,
  type FlowDefinition,
  type FlowNode,
} from '@cadre-dev/framework/flow';

import type { MigrationFlowContext } from './context.js';
import type { TaskGraphOutput } from './steps/task-graph.js';
import type { Phase3ReprojectOutput } from './steps/planning.js';
import { checkBudget } from './steps/shared.js';
import { PHASE_BOUNDARY_NODE_IDS, nodeIdToPhase } from './phase-registry.js';
import { PHASE } from './phases.js';
import { resolveLoopMaxIterations } from './iteration-policy.js';
import {
  hasOracleVerification,
  runOracleCapture,
  runOracleVerifyWithRecovery,
} from '../core/oracle.js';

// Step implementations
import { buildKbIndex } from './steps/kb-indexing.js';
import { buildTaskGraphStep } from './steps/task-graph.js';
import {
  buildKbConstructionSubflow,
  computePhase2KbRunnerOptions,
} from './steps/kb-construction.js';
import {
  runPhase3Strategy,
  shouldRunPhase3Adjudication,
  runPhase3Adjudication,
  runPhase3Reproject,
  runPhase3Scaffold,
  shouldRunPhase3Contracts,
  buildPhase3ContractsSubflow,
  computePhase3ContractsRunnerOptions,
} from './steps/planning.js';
import { runPhase3ScheduleReport } from './steps/schedule-report.js';
import { buildPhase4Subflow, computePhase4RunnerOptions } from './steps/migration.js';
import {
  runFinalParityEntryGate,
  buildFinalParityCheckSubflow,
  computePhase5CheckRunnerOptions,
  hasFinalParityFixes,
  buildFinalParityFixSubflow,
  computePhase5FixRunnerOptions,
  noFixesNeeded,
  finalParityConverged,
  resolveFinalParityLoopMaxIterations,
} from './steps/final-parity.js';
import {
  launchE2eTestCrafter,
  buildE2eSuiteBatchesSubflow,
  computePhase6SuiteRunnerOptions,
  launchDocWriter,
} from './steps/finalization.js';
import {
  buildIdiomaticReviewSubflow,
  computePhase7ReviewRunnerOptions,
  hasIdiomaticIssues,
  runIdiomaticPlan,
  hasIdiomaticTasks,
  buildIdiomaticBatchesSubflow,
  computePhase7BatchRunnerOptions,
  idiomaticConverged,
} from './steps/idiomatic-refactor.js';
import { finalizeAndReport } from './steps/completion.js';

/**
 * Budget gate evaluator — returns true when budget is OK.
 */
function budgetOk(ctx: { context: MigrationFlowContext }): boolean {
  return checkBudget(ctx.context);
}

export interface CreateMigrationFlowOptions {
  /** Max Phase 5 final parity check-fix iterations (0 = unlimited). */
  finalParityMaxIterations?: number;
  /** Max Phase 7 idiomatic review-plan-refactor iterations (0 = unlimited). */
  idiomaticMaxIterations?: number;
}

/**
 * The AAMF migration pipeline expressed as a declarative native flow.
 *
 * All phases are critical — a failure in any phase halts the flow.
 * Native Cadre snapshots are the sole execution-state authority across all
 * phases and dynamic fan-out subflows.
 */
export function createMigrationFlow(
  options: CreateMigrationFlowOptions = {},
): FlowDefinition<MigrationFlowContext> {
  const finalParityMaxIterations = resolveFinalParityLoopMaxIterations(options.finalParityMaxIterations);
  const idiomaticMaxIterations = resolveLoopMaxIterations(options.idiomaticMaxIterations, 2);

  return defineFlow<MigrationFlowContext>(
  'aamf-migration',
  [
    // ── Phase 0 — KB Indexing (deterministic) ──
    step<MigrationFlowContext>({
      id: 'kb-index',
      run: buildKbIndex,
    }),

    // ── Phase 1 — Task Graph Construction (deterministic) ──
    step<MigrationFlowContext>({
      id: 'task-graph-construction',
      dependsOn: ['kb-index'],
      run: buildTaskGraphStep,
    }),
    conditional<MigrationFlowContext>({
      id: 'oracle-capture',
      dependsOn: ['task-graph-construction'],
      when: (ctx) => Boolean(ctx.context.config.oracle?.captureCommand),
      then: [
        step<MigrationFlowContext>({
          id: 'oracle-capture-run',
          run: async (ctx) => runOracleCapture(ctx.context, ctx.signal),
        }),
      ],
    }),

    // ── Phase 2 — Knowledge Base Construction (native resumable subflow) + budget gate ──
    subflow<MigrationFlowContext, MigrationFlowContext>({
      id: 'kb-construction',
      dependsOn: ['oracle-capture'],
      flow: buildKbConstructionSubflow,
      contextMap: (ctx) => ctx.context,
      runnerOptions: (ctx) => computePhase2KbRunnerOptions(ctx.context),
    }),
    gate<MigrationFlowContext>({
      id: 'budget-check-2',
      dependsOn: ['kb-construction'],
      evaluate: budgetOk,
    }),

    // ── Phase 3 — Migration Strategy (native resumable nodes) + budget gate ──
    step<MigrationFlowContext>({
      id: 'phase-3-strategy',
      dependsOn: ['budget-check-2'],
      run: runPhase3Strategy,
    }),
    conditional<MigrationFlowContext>({
      id: 'phase-3-adjudication',
      dependsOn: ['phase-3-strategy'],
      when: shouldRunPhase3Adjudication,
      then: [
        step<MigrationFlowContext>({
          id: 'phase-3-adjudicate',
          run: runPhase3Adjudication,
        }),
      ],
    }),
    step<MigrationFlowContext>({
      id: 'phase-3-reproject',
      dependsOn: ['phase-3-adjudication'],
      run: runPhase3Reproject,
    }),
    step<MigrationFlowContext>({
      id: 'phase-3-scaffold',
      dependsOn: ['phase-3-reproject'],
      run: runPhase3Scaffold,
    }),
    conditional<MigrationFlowContext>({
      id: 'phase-3-contracts',
      dependsOn: ['phase-3-scaffold'],
      when: shouldRunPhase3Contracts,
      then: [
        subflow<MigrationFlowContext, MigrationFlowContext>({
          id: 'phase-3-contracts-run',
          flow: buildPhase3ContractsSubflow,
          contextMap: (ctx) => ctx.context,
          runnerOptions: (ctx) => computePhase3ContractsRunnerOptions(ctx.context),
        }),
      ],
    }),
    step<MigrationFlowContext>({
      id: 'phase-3-schedule-report',
      dependsOn: ['phase-3-contracts'],
      run: runPhase3ScheduleReport,
    }),
    gate<MigrationFlowContext>({
      id: 'budget-check-3',
      dependsOn: ['phase-3-schedule-report'],
      evaluate: budgetOk,
    }),

    // ── Phase 4 — Iterative Migration + budget gate ──
    subflow<MigrationFlowContext, MigrationFlowContext>({
      id: 'iterative-migration',
      dependsOn: ['budget-check-3'],
      flow: async (ctx) => {
        const phase1Graph = ctx.getStepOutput<TaskGraphOutput>('task-graph-construction')?.taskGraph;
        const phase3Graph = ctx.getStepOutput<Phase3ReprojectOutput>('phase-3-reproject')?.reprojectedTaskGraph;
        return buildPhase4Subflow(ctx, phase3Graph ?? phase1Graph);
      },
      contextMap: (ctx) => ctx.context,
      runnerOptions: (ctx) => computePhase4RunnerOptions(ctx.context),
    }),
    gate<MigrationFlowContext>({
      id: 'budget-check-4',
      dependsOn: ['iterative-migration'],
      evaluate: budgetOk,
    }),

    // ── Phase 5 — Final Parity Verification (entry build/lint/test gate -> check -> fix batches -> fresh check) ──
    step<MigrationFlowContext>({
      id: 'final-parity-entry-gate',
      dependsOn: ['budget-check-4'],
      run: runFinalParityEntryGate,
    }),
    loop<MigrationFlowContext>({
      id: 'final-parity-loop',
      dependsOn: ['final-parity-entry-gate'],
      maxIterations: finalParityMaxIterations,
      requireConvergence: true,
      do: [
        subflow<MigrationFlowContext, MigrationFlowContext>({
          id: 'final-parity-check',
          flow: buildFinalParityCheckSubflow,
          contextMap: (ctx) => ctx.context,
          runnerOptions: computePhase5CheckRunnerOptions,
        }),
        conditional<MigrationFlowContext>({
          id: 'final-parity-fix-gate',
          dependsOn: ['final-parity-check'],
          when: hasFinalParityFixes,
          then: [
            subflow<MigrationFlowContext, MigrationFlowContext>({
              id: 'final-parity-fix-batches',
              flow: buildFinalParityFixSubflow,
              contextMap: (ctx) => ctx.context,
              runnerOptions: computePhase5FixRunnerOptions,
            }),
          ],
        }),
      ],
      until: noFixesNeeded,
    }),
    gate<MigrationFlowContext>({
      id: 'final-parity-convergence-gate',
      dependsOn: ['final-parity-loop'],
      evaluate: finalParityConverged,
    }),
    conditional<MigrationFlowContext>({
      id: 'oracle-verify',
      dependsOn: ['final-parity-convergence-gate'],
      when: (ctx) => hasOracleVerification(ctx.context.config.oracle),
      then: [
        step<MigrationFlowContext>({
          id: 'oracle-verify-run',
          run: async (ctx) => runOracleVerifyWithRecovery(ctx.context, ctx.signal, {
            executionId: ctx.executionId,
            flowId: ctx.flowId,
            ownerPhase: PHASE.FINAL_PARITY,
          }),
        }),
      ],
    }),

    // ── Phase 6 — E2E Testing & Documentation (structured plan -> dynamic suite batches -> docs) ──
    step<MigrationFlowContext>({
      id: 'e2e-test-plan',
      dependsOn: ['oracle-verify'],
      run: launchE2eTestCrafter,
    }),
    subflow<MigrationFlowContext, MigrationFlowContext>({
      id: 'e2e-suite-batches',
      dependsOn: ['e2e-test-plan'],
      flow: buildE2eSuiteBatchesSubflow,
      contextMap: (ctx) => ctx.context,
      runnerOptions: (ctx) => computePhase6SuiteRunnerOptions(ctx.context),
    }),
    step<MigrationFlowContext>({
      id: 'documentation-writer',
      dependsOn: ['e2e-suite-batches'],
      run: launchDocWriter,
    }),

    // ── Phase 7 — Idiomatic Refactor (optional native review -> plan -> dynamic batches) ──
    conditional<MigrationFlowContext>({
      id: 'idiomatic-refactor-gate',
      dependsOn: ['documentation-writer'],
      when: (ctx) => ctx.context.config.pipeline.idiomaticRefactor?.enabled === true,
      then: [
        loop<MigrationFlowContext>({
          id: 'idiomatic-refactor-loop',
          maxIterations: idiomaticMaxIterations,
          do: [
            subflow<MigrationFlowContext, MigrationFlowContext>({
              id: 'idiomatic-review',
              flow: buildIdiomaticReviewSubflow,
              contextMap: (ctx) => ctx.context,
              runnerOptions: computePhase7ReviewRunnerOptions,
            }),
            conditional<MigrationFlowContext>({
              id: 'idiomatic-plan-gate',
              dependsOn: ['idiomatic-review'],
              when: hasIdiomaticIssues,
              then: [
                step<MigrationFlowContext>({
                  id: 'idiomatic-plan',
                  run: runIdiomaticPlan,
                }),
              ],
            }),
            conditional<MigrationFlowContext>({
              id: 'idiomatic-execute-gate',
              dependsOn: ['idiomatic-plan-gate'],
              when: hasIdiomaticTasks,
              then: [
                subflow<MigrationFlowContext, MigrationFlowContext>({
                  id: 'idiomatic-batches',
                  flow: buildIdiomaticBatchesSubflow,
                  contextMap: (ctx) => ctx.context,
                  runnerOptions: computePhase7BatchRunnerOptions,
                }),
              ],
            }),
          ],
          until: idiomaticConverged,
        }),
        conditional<MigrationFlowContext>({
          id: 'post-refactor-oracle-verify',
          dependsOn: ['idiomatic-refactor-loop'],
          when: (ctx) => hasOracleVerification(ctx.context.config.oracle),
          then: [
            step<MigrationFlowContext>({
              id: 'post-refactor-oracle-verify-run',
              run: async (ctx) => runOracleVerifyWithRecovery(
                ctx.context,
                ctx.signal,
                {
                  executionId: ctx.executionId,
                  flowId: ctx.flowId,
                  ownerPhase: PHASE.IDIOMATIC,
                },
                {
                  phase: PHASE.IDIOMATIC,
                  phaseName: 'Idiomatic Refactor',
                  scopeId: 'phase-7-oracle-recovery',
                  taskId: 'post-refactor-oracle-verify',
                },
              ),
            }),
          ],
        }),
      ],
    }),

    // ── Phase 8 — Completion ──
    step<MigrationFlowContext>({
      id: 'completion',
      dependsOn: ['idiomatic-refactor-gate'],
      run: finalizeAndReport,
    }),
  ],
  'AAMF migration pipeline — 9 phases (0-8) from KB indexing through completion',
  );
}

/** Stable definition for visualization and static inspection only. */
export const migrationFlow: FlowDefinition<MigrationFlowContext> = createMigrationFlow();

/**
 * Build a flow definition truncated to include only phases 0..maxPhase.
 * Used to implement `--phase N` (run/resume up to and including phase N).
 */
export function buildFlowUpToPhase(
  maxPhase: number,
  sourceFlow: FlowDefinition<MigrationFlowContext> = createMigrationFlow(),
): FlowDefinition<MigrationFlowContext> {
  if (maxPhase >= 8) return sourceFlow;

  const lastNodeId = PHASE_BOUNDARY_NODE_IDS[maxPhase];
  if (!lastNodeId) return sourceFlow;

  const truncated: FlowNode<MigrationFlowContext>[] = [];
  for (const node of sourceFlow.nodes) {
    const phase = nodeIdToPhase(node.id);
    if (phase > maxPhase) break;
    truncated.push(node);
  }

  return defineFlow<MigrationFlowContext>(
    sourceFlow.id,
    truncated,
    sourceFlow.description,
  );
}
