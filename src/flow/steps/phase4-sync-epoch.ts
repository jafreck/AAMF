/**
 * Phase 4 sync-epoch execution mode: epoch scheduling with compilation-unit
 * closure, epoch validation, exclusive post-quiescence minor repasses,
 * convergence loop, and transaction lifecycle.
 */

import {
  defineFlow,
  step,
  loop,
  parallel,
  conditional,
  type FlowDefinition,
  type FlowExecutionContext,
  type FlowNode,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext, EpochValidationResult } from '../context.js';
import type { CompilationUnit, MigrationTask, PriorRecoveryAttempt, RemediationContext } from '../../agents/types.js';
import { computeTopologicalLayers } from '../../execution/task-graph.js';
import { computeEpochPlanFingerprint, resolveCheckpointFlowId } from '../../core/checkpoint.js';
import { IsolatedWorkspaceManager } from '../../core/isolated-workspace.js';
import { replayGitEpoch, rewindGitEpoch } from '../../core/native-epoch-recovery.js';
import { checkedWorkerDelta, generationContext, reusableCandidateTree } from '../../core/git-task-candidate.js';
import { filterSemanticChangedPaths, isDedicatedTestPath } from '../../core/production-diff.js';
import {
  normalizeDeclaredPaths,
  SingleWriterIntegrator,
  type PriorRevalidationContext,
} from '../../core/single-writer-integrator.js';
import { requireCleanReceiptLineage } from '../../core/epoch-seal.js';
import {
  analyzeReceiptDrift,
  authoredChangedPaths,
  EpochContractScope,
  historicalProof,
  isExcludableUnownedTestPath,
  openEpochScopedInputs,
  reusableHistoricalInputs,
  touchesValidationInput,
} from '../../core/epoch-history.js';
import {
  captureStubContract,
  preservesStubContract,
  proveUnwitnessedStubPreserved,
  type StubContract,
} from '../../core/stub-contract.js';
import { RecoveryAnchorIntegrityError, type EpochSeal } from '../../core/target-change-set.js';
import { runUnitOracleVerifyWithRecovery } from '../../core/oracle.js';
import { resolveTargetLanguagePack, syncTargetModuleTree } from '../../languages/index.js';
import { resolveLoopMaxIterations } from '../iteration-policy.js';
import { PHASE } from '../phases.js';
import { SYNC_EPOCH_FLOW_ID } from '../phase-registry.js';
import {
  assertBudgetAvailable,
  assertPhaseSuccess,
  buildRemediationContext,
  checkBudget,
  checkParityResult,
  finalizeEpochTransaction,
  findCompletedCompilationUnits,
  getQualityGateMode,
  loadCompilationUnits,
  raiseTerminalExhaustion,
  rebuildTargetIndexWithScip,
  resolveIndexedTargetFiles,
  runCommand,
  updateTargetIndex,
} from './shared.js';
import { resolveUnitCommandTemplate, resolveUnitPackageName } from './unit-command.js';
import {
  buildEpochMigrateBranch,
  buildEpochParityVerifyBranch,
  completePhase4Tasks,
  enforceParityGateOutcome,
  extractPhase4FailureSummary,
  isQuarantinablePhase4Error,
  isStubsTask,
  quarantinePhase4Tasks,
  recoverEpochValidationFailure,
  resolveTaskCommand,
  rollbackScopeCandidate,
  runMigrateSubstep,
  runMinorRepassSubstep,
  runParityGateSubstep,
  runParityRecheckAttempt,
  runParityResolveAttempt,
  runParitySubstep,
  runSealParityRecoveryAttempt,
  verifyPrivateParity,
  verifyPrivateParityDetailed,
  runTestWriterSubstep,
  runTrackedPhase4TaskSubstep,
  splitTasksIntoSafeParallelBatches,
  type EpochTaskBranchOptions,
  type ParityRecheckRoundOutput,
  type ParityResolveRoundOutput,
  type PrivateParityRegressionScope,
  type PrivateParityResult,
} from './phase4-substeps.js';

export { SYNC_EPOCH_FLOW_ID };

/**
 * Epoch metadata produced by {@link computeEpochs}.
 * Contains the tasks in the epoch and which topological levels it spans.
 */
export interface Epoch {
  /** Zero-based epoch index. */
  index: number;
  /** Tasks in this epoch. */
  tasks: MigrationTask[];
  /** Topological level indices included in this epoch. */
  levels: number[];
}

function computeEpochsForSlice(
  tasks: MigrationTask[],
  levelsPerSync: number,
  preferCompilationUnitClosure: boolean,
  startEpochIndex: number,
  startLevelOffset: number,
): { epochs: Epoch[]; levelsUsed: number } {
  const levels = computeTopologicalLayers(tasks, { missingDependencyPolicy: 'ignore' });
  if (levels.length === 0) return { epochs: [], levelsUsed: 0 };

  const taskSet = new Set(tasks.map(t => t.id));
  const assigned = new Set<string>();
  const epochs: Epoch[] = [];
  let levelIdx = 0;

  while (levelIdx < levels.length) {
    const endIdx = Math.min(levelIdx + levelsPerSync, levels.length);
    const epochLevels: number[] = [];
    const epochTasks: MigrationTask[] = [];

    for (let i = levelIdx; i < endIdx; i++) {
      epochLevels.push(startLevelOffset + i);
      for (const t of levels[i]!) {
        if (!assigned.has(t.id)) {
          epochTasks.push(t);
        }
      }
    }

    let nextLevelIdx = endIdx;

    if (preferCompilationUnitClosure && nextLevelIdx < levels.length) {
      const epochTaskIds = new Set(epochTasks.map(t => t.id));
      const epochUnits = new Set<string>();
      for (const t of epochTasks) {
        if (t.compilationUnit) epochUnits.add(t.compilationUnit);
      }

      let expanded = true;
      while (expanded && nextLevelIdx < levels.length) {
        expanded = false;
        const candidateLevel = levels[nextLevelIdx]!;
        const pulled: MigrationTask[] = [];

        for (const candidate of candidateLevel) {
          if (assigned.has(candidate.id)) continue;
          if (!candidate.compilationUnit || !epochUnits.has(candidate.compilationUnit)) continue;
          const depsOk = candidate.dependencies
            .filter(d => taskSet.has(d))
            .every(d => epochTaskIds.has(d) || assigned.has(d));
          if (depsOk) {
            pulled.push(candidate);
          }
        }

        if (pulled.length > 0) {
          for (const t of pulled) {
            epochTasks.push(t);
            epochTaskIds.add(t.id);
          }
          epochLevels.push(startLevelOffset + nextLevelIdx);

          const remainingInLevel = candidateLevel.filter(
            t => !assigned.has(t.id) && !epochTaskIds.has(t.id),
          ).length;

          if (remainingInLevel === 0) {
            nextLevelIdx++;
            expanded = true;
          } else {
            break;
          }
        }
      }
    }

    for (const t of epochTasks) {
      assigned.add(t.id);
    }

    epochs.push({
      index: startEpochIndex + epochs.length,
      tasks: epochTasks,
      levels: epochLevels,
    });

    levelIdx = nextLevelIdx;
  }

  return { epochs, levelsUsed: levels.length };
}

/**
 * Group tasks into sync-epochs from topological levels.
 *
 * When `respectCompilationUnitOrder` is true and `compilationUnits` defines a
 * multi-layer unit DAG, tasks are partitioned bottom-up by compilation-unit
 * topological layer first so lower-layer units finish migrating, building, and
 * testing before dependent upper-layer units begin. Independent sibling units
 * within the same unit layer still execute in parallel.
 *
 * Per-level wave-barrier behavior is represented by:
 *   `levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false`.
 */
export function computeEpochs(
  tasks: MigrationTask[],
  levelsPerSync: number,
  preferCompilationUnitClosure: boolean,
  compilationUnits?: readonly CompilationUnit[],
  respectCompilationUnitOrder: boolean = true,
): Epoch[] {
  if (tasks.length === 0) return [];

  if (!respectCompilationUnitOrder || !compilationUnits || compilationUnits.length <= 1) {
    return computeEpochsForSlice(tasks, levelsPerSync, preferCompilationUnitClosure, 0, 0).epochs;
  }

  const unitLayerById = new Map<string, number>();
  const unitLayers = computeTopologicalLayers(
    compilationUnits.map(unit => ({ id: unit.id, dependencies: unit.dependsOn })),
    { missingDependencyPolicy: 'ignore' },
  );
  for (let layerIdx = 0; layerIdx < unitLayers.length; layerIdx++) {
    for (const unit of unitLayers[layerIdx]!) {
      unitLayerById.set(unit.id, layerIdx);
    }
  }
  if (unitLayers.length <= 1) {
    return computeEpochsForSlice(tasks, levelsPerSync, preferCompilationUnitClosure, 0, 0).epochs;
  }

  // Compute effective unit layer per task while preserving strict task-dependency
  // validity even if any task depends on a task in a higher unit layer.
  const taskById = new Map(tasks.map(t => [t.id, t]));
  const effectiveLayerMemo = new Map<string, number>();
  const visiting = new Set<string>();
  const resolveEffectiveLayer = (taskId: string): number => {
    const cached = effectiveLayerMemo.get(taskId);
    if (cached !== undefined) return cached;
    if (visiting.has(taskId)) return 0;
    visiting.add(taskId);
    const task = taskById.get(taskId);
    let layer = task?.compilationUnit ? (unitLayerById.get(task.compilationUnit) ?? 0) : 0;
    for (const depId of task?.dependencies ?? []) {
      if (taskById.has(depId)) {
        layer = Math.max(layer, resolveEffectiveLayer(depId));
      }
    }
    visiting.delete(taskId);
    effectiveLayerMemo.set(taskId, layer);
    return layer;
  };

  const tasksByLayer = new Map<number, MigrationTask[]>();
  for (const task of tasks) {
    const layer = resolveEffectiveLayer(task.id);
    const bucket = tasksByLayer.get(layer) ?? [];
    bucket.push(task);
    tasksByLayer.set(layer, bucket);
  }

  const sortedLayerIndices = [...tasksByLayer.keys()].sort((a, b) => a - b);
  const allEpochs: Epoch[] = [];
  let levelOffset = 0;

  for (const layerIdx of sortedLayerIndices) {
    const layerTasks = tasksByLayer.get(layerIdx)!;
    const { epochs, levelsUsed } = computeEpochsForSlice(
      layerTasks,
      levelsPerSync,
      preferCompilationUnitClosure,
      allEpochs.length,
      levelOffset,
    );
    allEpochs.push(...epochs);
    levelOffset += levelsUsed;
  }

  return allEpochs;
}

export async function runEpochValidation(
  ctx: MigrationFlowContext,
  options: {
    label: string;
    taskId: string;
    runTests: boolean;
    runBuild?: boolean;
    runLint?: boolean;
    tasks?: MigrationTask[];
    totalCompilationUnits?: number;
    fullWorkspace?: boolean;
    attestWorkspaceTest?: boolean;
    /**
     * Whether all non-quarantined tasks/compilation units in the migration are
     * complete at this validation point (defaults to `true` for strict lint).
     */
    allUnitsComplete?: boolean;
    /**
     * Compilation units completing in this epoch (strictly linted without
     * dead-code relaxation even while other units remain incomplete).
     */
    completingUnits?: readonly string[];
  },
  signal: AbortSignal,
): Promise<EpochValidationResult> {
  if (ctx.phase4Snapshot) ctx.phase4Snapshot.epochValidationRuns++;

  const runBuild = options.runBuild ?? true;
  const runLint = options.runLint ?? true;
  const runTests = options.runTests;

  if (runBuild && ctx.config.target.formatCommand) {
    const format = await runCommand(
      ctx, 'format', ctx.config.target.formatCommand, options.taskId, signal,
    );
    if (!format.success) ctx.logger.warn(`${options.label} format failed: ${format.error ?? 'unknown'}`);
  }

  const tasks = options.tasks ?? [];
  const allTasksHaveUnit = tasks.length > 0 && tasks.every(t => Boolean(t.compilationUnit));
  const affectedUnits = allTasksHaveUnit
    ? [...new Set(tasks.map(t => t.compilationUnit!))]
    : [];

  const allUnitsComplete = options.allUnitsComplete ?? true;
  const completingUnits = options.completingUnits ? [...new Set(options.completingUnits)] : [];
  const needsCompletingUnitLint = Boolean(
    runLint
    && completingUnits.length > 0
    && (ctx.config.target.unitLintCommand || (!allUnitsComplete && ctx.config.target.lintCommand)),
  );

  let useUnitScoped = false;
  let unitPathsById = new Map<string, string>();
  const hasUnitCommands = Boolean(
    (runBuild && ctx.config.target.unitBuildCommand) ||
    (runTests && ctx.config.target.unitTestCommand),
  );
  const shouldCheckUnitScoped = !options.fullWorkspace && affectedUnits.length > 0 && hasUnitCommands;
  if (shouldCheckUnitScoped || needsCompletingUnitLint) {
    const persistedUnits = await loadCompilationUnits(ctx);
    unitPathsById = new Map(persistedUnits.map(u => [u.id, u.targetPath]));
    if (shouldCheckUnitScoped) {
      const knownUnitIds = new Set<string>([
        ...persistedUnits.map(u => u.id),
        ...affectedUnits,
      ]);
      const totalUnits = Math.max(knownUnitIds.size, options.totalCompilationUnits ?? 0);
      useUnitScoped = totalUnits > affectedUnits.length;
    }
  }

  const checks: Array<{ label: 'build' | 'lint' | 'test'; command: string; taskId: string; workspaceTest?: boolean }> = [];

  if (runBuild) {
    if (useUnitScoped && ctx.config.target.unitBuildCommand) {
      for (const unitId of affectedUnits) {
        checks.push({
          label: 'build',
          command: await resolveUnitCommandTemplate(ctx.config.target.unitBuildCommand, {
            targetRoot: ctx.config.target.outputPath,
            unitId,
            unitTargetPath: unitPathsById.get(unitId),
            targetLanguage: ctx.config.target.language,
            customPacks: ctx.config.languages,
          }),
          taskId: `${options.taskId}-${unitId}`,
        });
      }
    } else if (ctx.config.target.buildCommand) {
      checks.push({ label: 'build', command: ctx.config.target.buildCommand, taskId: options.taskId });
    }
  }

  if (runLint && (ctx.config.target.lintCommand || ctx.config.target.unitLintCommand)) {
    const lintCommand = ctx.config.target.lintCommand;
    const unitLintCommand = ctx.config.target.unitLintCommand;
    if (allUnitsComplete) {
      if (lintCommand) {
        checks.push({ label: 'lint', command: lintCommand, taskId: options.taskId });
      } else if (unitLintCommand) {
        for (const unitId of completingUnits) {
          checks.push({
            label: 'lint',
            command: await resolveUnitCommandTemplate(unitLintCommand, {
              targetRoot: ctx.config.target.outputPath,
              unitId,
              unitTargetPath: unitPathsById.get(unitId),
              targetLanguage: ctx.config.target.language,
              customPacks: ctx.config.languages,
            }),
            taskId: `${options.taskId}-${unitId}`,
          });
        }
      }
    } else {
      const pack = resolveTargetLanguagePack(ctx.config.target.language, ctx.config.languages);
      for (const unitId of completingUnits) {
        const unitOpts = {
          targetRoot: ctx.config.target.outputPath,
          unitId,
          unitTargetPath: unitPathsById.get(unitId),
          targetLanguage: ctx.config.target.language,
          customPacks: ctx.config.languages,
        };
        let unitCmd: string | undefined;
        if (unitLintCommand) {
          unitCmd = await resolveUnitCommandTemplate(unitLintCommand, unitOpts);
        } else if (lintCommand && pack.scopeUnitLintCommand) {
          const pkgName = await resolveUnitPackageName(unitOpts);
          unitCmd = pack.scopeUnitLintCommand(lintCommand, pkgName);
        }
        if (unitCmd) {
          checks.push({ label: 'lint', command: unitCmd, taskId: `${options.taskId}-${unitId}` });
        }
      }
      if (lintCommand) {
        const workspaceLintCmd = pack.relaxDeadCodeLintCommand?.(lintCommand) ?? lintCommand;
        if (!checks.some(check => check.label === 'lint' && check.command === workspaceLintCmd)) {
          checks.push({ label: 'lint', command: workspaceLintCmd, taskId: options.taskId });
        }
      }
    }
  }

  if (runTests) {
    if (useUnitScoped && ctx.config.target.unitTestCommand) {
      for (const unitId of affectedUnits) {
        checks.push({
          label: 'test',
          command: await resolveUnitCommandTemplate(ctx.config.target.unitTestCommand, {
            targetRoot: ctx.config.target.outputPath,
            unitId,
            unitTargetPath: unitPathsById.get(unitId),
            targetLanguage: ctx.config.target.language,
            customPacks: ctx.config.languages,
          }),
          taskId: `${options.taskId}-${unitId}`,
        });
      }
    }
    if (ctx.config.target.testCommand && (options.attestWorkspaceTest || !useUnitScoped || !ctx.config.target.unitTestCommand)) {
      const existing = checks.find(check => check.label === 'test' && check.command === ctx.config.target.testCommand);
      if (existing) existing.workspaceTest = true;
      else checks.push({ label: 'test', command: ctx.config.target.testCommand, taskId: options.taskId, workspaceTest: true });
    }
  }

  let workspaceTestTreeOid: string | undefined;
  for (const check of checks) {
    const tree = options.attestWorkspaceTest && check.workspaceTest
      ? await ctx.targetChanges.captureSnapshotTree() : undefined;
    const result = await runCommand(ctx, check.label, check.command, check.taskId, signal);
    if (!result.success) {
      return { success: false, failedLabel: check.label, failedCommand: check.command, failure: result };
    }
    if (tree && await ctx.targetChanges.matchesSnapshotTree(tree)) workspaceTestTreeOid = tree;
  }
  return { success: true, ...(workspaceTestTreeOid ? { workspaceTestTreeOid } : {}) };
}

function hasFailedDependencyInSet(
  taskId: string,
  failedIds: ReadonlySet<string>,
  taskById: ReadonlyMap<string, MigrationTask>,
): boolean {
  if (failedIds.size === 0) return false;
  const visited = new Set<string>();
  const stack = [...(taskById.get(taskId)?.dependencies ?? [])];
  while (stack.length > 0) {
    const depId = stack.pop()!;
    if (failedIds.has(depId)) return true;
    if (visited.has(depId)) continue;
    visited.add(depId);
    const depTask = taskById.get(depId);
    if (depTask) {
      for (const parentDep of depTask.dependencies) {
        if (!visited.has(parentDep)) stack.push(parentDep);
      }
    }
  }
  return false;
}

function getActiveEpochTasks(
  ctx: MigrationFlowContext,
  epochTasks: MigrationTask[],
): MigrationTask[] {
  return epochTasks.filter(t => !ctx.checkpoint.isTaskQuarantined(t.id));
}

function isEpochAlreadyCompleted(
  ctx: MigrationFlowContext,
  epochTasks: MigrationTask[],
): boolean {
  const active = getActiveEpochTasks(ctx, epochTasks);
  if (active.length === 0) return false;
  const completed = new Set(ctx.checkpoint.getState().completedTasks);
  return active.every(t => completed.has(t.id));
}

async function rollbackMultiBatchEpochToBaseline(
  ctx: MigrationFlowContext,
  abandon = false,
): Promise<void> {
  const state = ctx.checkpoint.getState();
  const native = ctx.targetChanges.nativeGit;
  if (native) {
    const tip = await native.currentEpoch();
    if (abandon && tip && state.openEpochRecovery) {
      state.openEpochRecovery.eligibilityAtStart = { quarantined: structuredClone(state.quarantinedTasks ?? []),
        failed: structuredClone(state.failedTasks), blocked: [...state.blockedTasks] };
      await rewindGitEpoch(ctx.checkpoint, native, tip);
    }
    const point = (!abandon && tip) || await native.verified();
    await ctx.targetChanges.materializeTreeToDirectory(point.tree, native.controlDir, point.commit);
    return;
  }
  const baselineOid = state.openEpochRecovery?.epochBaselineTreeOid ?? state.epochBaselineTreeOid;
  if (baselineOid) {
    await ctx.targetChanges.restoreSnapshotTree(baselineOid);
    await ctx.checkpoint.clearOpenEpochRecovery();
  }
}

const COMPLEXITY_RANK: Record<MigrationTask['complexity'], number> = {
  simple: 0,
  moderate: 1,
  complex: 2,
};

function buildConsolidatedUnitTestTask(
  activeUnitTasks: readonly MigrationTask[],
  options: {
    id: string;
    unitLabel: string;
    scopeDescription: string;
  },
): MigrationTask {
  const representative = activeUnitTasks[0]!;
  if (activeUnitTasks.length === 1) {
    return representative;
  }
  const consolidatedTotalLines = activeUnitTasks.reduce(
    (sum, t) => sum + (t.totalLines ?? (t.lineRange ? Math.max(0, t.lineRange.end - t.lineRange.start + 1) : 0)),
    0,
  );
  return {
    id: options.id,
    name: `Unit tests for ${options.unitLabel} (${activeUnitTasks.map(t => t.id).join(', ')})`,
    sourceFiles: [...new Set(activeUnitTasks.flatMap(t => t.sourceFiles))],
    targetFiles: [...new Set(activeUnitTasks.flatMap(t => t.targetFiles))],
    knowledgeBaseRef: [...new Set(activeUnitTasks.map(t => t.knowledgeBaseRef).filter(Boolean))].join(', '),
    dependencies: [],
    complexity: activeUnitTasks.reduce<MigrationTask['complexity']>(
      (best, t) => COMPLEXITY_RANK[t.complexity] > COMPLEXITY_RANK[best] ? t.complexity : best,
      'simple',
    ),
    ...(consolidatedTotalLines > 0 ? { totalLines: consolidatedTotalLines } : {}),
    description: `Write unit tests for compilation unit "${options.unitLabel}" covering ${options.scopeDescription}: ${activeUnitTasks.map(t => t.id).join(', ')}`,
    acceptanceCriteria: [...new Set(activeUnitTasks.flatMap(t => t.acceptanceCriteria))],
    parityChecks: [...new Set(activeUnitTasks.flatMap(t => t.parityChecks))],
    ...(representative.compilationUnit ? { compilationUnit: representative.compilationUnit } : {}),
  };
}

/**
 * Append crash-safe batch-level parity recovery round nodes for a sync-epoch stage:
 *   For each round r = 1..maxRetries:
 *     1. Strictly serial `parity-failure-resolver` steps across tasks still failing parity
 *     2. Quiescent `syncTargetModuleTree` when any resolver edited files
 *     3. Parallel read-only `parity-recheck` across repaired tasks (respecting maxParallelAgents)
 *   Followed by per-task terminal parity-gate enforcement steps (`${stagePrefix}-parity-gate-${task.id}`).
 */
function appendParityRecoveryRoundNodes(
  nodes: FlowNode<MigrationFlowContext>[],
  options: {
    stagePrefix: string;
    initialDependsOn: string;
    parityTasks: readonly MigrationTask[];
    maxRetries: number;
    maxParallelAgents: number;
    isEpochSkipped: (flowContext: MigrationFlowContext) => boolean;
    branchOptions: EpochTaskBranchOptions;
  },
): string {
  const {
    stagePrefix,
    initialDependsOn,
    parityTasks,
    maxRetries,
    maxParallelAgents,
    isEpochSkipped,
    branchOptions,
  } = options;

  const resolveStepId = (round: number, taskId: string) =>
    `${stagePrefix}-parity-resolve-r${round}-${taskId}`;
  const syncStepId = (round: number) =>
    `${stagePrefix}-parity-sync-r${round}`;
  const recheckParallelId = (round: number) =>
    `${stagePrefix}-parity-recheck-r${round}`;
  const recheckStepId = (round: number, taskId: string) =>
    `${stagePrefix}-parity-recheck-r${round}-${taskId}`;
  const roundNodeId = (round: number) =>
    `${stagePrefix}-parity-round-${round}`;

  const getPriorTaskRoundState = (
    c: FlowExecutionContext<MigrationFlowContext>,
    round: number,
    taskId: string,
  ): {
    continueRecovery: boolean;
    terminalStatus?: ParityResolveRoundOutput['status'];
    priorAttempts?: PriorRecoveryAttempt[];
    priorBlockingFingerprints?: string[];
  } => {
    const prevResolve = c.getStepOutput<ParityResolveRoundOutput>(resolveStepId(round - 1, taskId));
    const prevRecheck = c.getStepOutput<ParityRecheckRoundOutput>(recheckStepId(round - 1, taskId));
    if (!prevResolve) {
      return { continueRecovery: false, terminalStatus: 'skipped' };
    }
    if (
      prevResolve.status === 'passed' ||
      prevResolve.status === 'scope-reduced' ||
      prevResolve.status === 'halted' ||
      prevResolve.status === 'skipped'
    ) {
      return { continueRecovery: false, terminalStatus: prevResolve.status };
    }
    if (prevResolve.status === 'retry-next') {
      return {
        continueRecovery: true,
        priorAttempts: prevResolve.priorAttempts,
        priorBlockingFingerprints: prevResolve.priorBlockingFingerprints,
      };
    }
    // prevResolve.status === 'needs-recheck'
    if (prevRecheck?.status === 'passed') {
      return { continueRecovery: false, terminalStatus: 'passed' };
    }
    if (prevRecheck?.status === 'halted') {
      return { continueRecovery: false, terminalStatus: 'halted' };
    }
    if (prevRecheck?.status === 'failed') {
      return {
        continueRecovery: true,
        priorAttempts: prevRecheck.priorAttempts,
        priorBlockingFingerprints: prevRecheck.blockingFingerprints,
      };
    }
    return { continueRecovery: false, terminalStatus: 'skipped' };
  };

  const isTaskParityResolvedAcrossRounds = (
    c: FlowExecutionContext<MigrationFlowContext>,
    taskId: string,
  ): boolean => {
    for (let r = 1; r <= maxRetries; r++) {
      const res = c.getStepOutput<ParityResolveRoundOutput>(resolveStepId(r, taskId));
      if (res?.status === 'passed' || res?.status === 'scope-reduced') return true;
      const rec = c.getStepOutput<ParityRecheckRoundOutput>(recheckStepId(r, taskId));
      if (rec?.status === 'passed') return true;
    }
    return checkParityResult(c.context, taskId);
  };

  let prevId = initialDependsOn;
  for (let round = 1; round <= maxRetries; round++) {
    const roundNodes: FlowNode<MigrationFlowContext>[] = [];
    let prevInRound: string | undefined;

    // 1. Write phase (strictly serial / exclusive across failing tasks in this round).
    for (const task of parityTasks) {
      const stepId = resolveStepId(round, task.id);
      roundNodes.push(step<MigrationFlowContext>({
        id: stepId,
        dependsOn: prevInRound ? [prevInRound] : undefined,
        run: async (c): Promise<ParityResolveRoundOutput> => {
          if (
            isEpochSkipped(c.context) ||
            (branchOptions.shouldSkipTask?.(task.id) ?? false) ||
            c.context.checkpoint.isTaskQuarantined(task.id)
          ) {
            return { status: 'skipped' };
          }
          if (getQualityGateMode(c.context) !== 'enforce') {
            return { status: 'skipped' };
          }

          let priorAttempts: PriorRecoveryAttempt[] | undefined;
          let priorBlockingFingerprints: string[] | undefined;
          if (round === 1) {
            if (checkParityResult(c.context, task.id)) {
              return { status: 'passed' };
            }
          } else {
            const prev = getPriorTaskRoundState(c, round, task.id);
            if (!prev.continueRecovery) {
              return { status: prev.terminalStatus ?? 'skipped' };
            }
            if (checkParityResult(c.context, task.id)) {
              return { status: 'passed' };
            }
            priorAttempts = prev.priorAttempts;
            priorBlockingFingerprints = prev.priorBlockingFingerprints;
          }

          const outcome = await runTrackedPhase4TaskSubstep<ParityResolveRoundOutput>(
            c,
            task,
            'parity-gate',
            async () => {
              const res = await runParityResolveAttempt(c.context, task, c.signal, {
                exclusive: true,
                attempt: round,
                maxAttempts: maxRetries,
                priorAttempts,
                priorBlockingFingerprints,
              });
              if (res.status === 'halted') {
                await enforceParityGateOutcome(c.context, task, maxRetries, false);
                return { ...res, status: 'passed' };
              }
              return res;
            },
            {
              shouldSkip: () => branchOptions.shouldSkipTask?.(task.id) ?? false,
              onQuarantinedFailure: branchOptions.onTaskQuarantineFailure,
            },
          );
          return outcome ?? { status: 'halted' };
        },
      }));
      prevInRound = stepId;
    }

    // 2. Quiescent module sync after all resolvers in round `round` complete.
    const rSyncId = syncStepId(round);
    roundNodes.push(step<MigrationFlowContext>({
      id: rSyncId,
      dependsOn: prevInRound ? [prevInRound] : undefined,
      run: async (c) => {
        if (isEpochSkipped(c.context)) return;
        const anyModified = parityTasks.some((task) => {
          if (
            (branchOptions.shouldSkipTask?.(task.id) ?? false) ||
            c.context.checkpoint.isTaskQuarantined(task.id)
          ) {
            return false;
          }
          const out = c.getStepOutput<ParityResolveRoundOutput>(resolveStepId(round, task.id));
          return out?.resolverModifiedFiles === true
            && (out.status === 'needs-recheck' || out.status === 'retry-next');
        });
        if (anyModified) {
          await syncTargetModuleTree(
            c.context.config.target.language,
            c.context.config.target.outputPath,
            c.context.logger,
            undefined, c.context.config.languages,
          );
        }
      },
    }));

    // 3. Verify phase (parallel, read-only `parity-recheck` across repaired tasks).
    const rRecheckId = recheckParallelId(round);
    roundNodes.push(parallel<MigrationFlowContext>({
      id: rRecheckId,
      dependsOn: [rSyncId],
      concurrency: maxParallelAgents,
      branches: Object.fromEntries(parityTasks.map(task => [
        task.id,
        [step<MigrationFlowContext>({
          id: recheckStepId(round, task.id),
          run: async (c): Promise<ParityRecheckRoundOutput> => {
            if (
              isEpochSkipped(c.context) ||
              (branchOptions.shouldSkipTask?.(task.id) ?? false) ||
              c.context.checkpoint.isTaskQuarantined(task.id)
            ) {
              return { status: 'skipped' };
            }
            const resolveOut = c.getStepOutput<ParityResolveRoundOutput>(resolveStepId(round, task.id));
            if (!resolveOut || resolveOut.status !== 'needs-recheck') {
              return { status: 'skipped' };
            }
            const outcome = await runTrackedPhase4TaskSubstep<ParityRecheckRoundOutput>(
              c,
              task,
              'parity-gate',
              async () => {
                const res = await runParityRecheckAttempt(c.context, task, c.signal, {
                  attempt: round,
                  maxAttempts: maxRetries,
                  resolveOutput: resolveOut,
                });
                if (res.status === 'halted') {
                  await enforceParityGateOutcome(c.context, task, maxRetries, false);
                  return { ...res, status: 'passed' };
                }
                return res;
              },
              {
                shouldSkip: () => branchOptions.shouldSkipTask?.(task.id) ?? false,
                onQuarantinedFailure: branchOptions.onTaskQuarantineFailure,
              },
            );
            return outcome ?? { status: 'halted' };
          },
        })],
      ])),
    }));

    const rNodeId = roundNodeId(round);
    nodes.push(conditional<MigrationFlowContext>({
      id: rNodeId,
      dependsOn: [prevId],
      when: (c) => {
        if (isEpochSkipped(c.context) || getQualityGateMode(c.context) !== 'enforce') {
          return false;
        }
        if (round === 1) {
          return parityTasks.some(
            task => !(branchOptions.shouldSkipTask?.(task.id) ?? false)
              && !c.context.checkpoint.isTaskQuarantined(task.id)
              && !checkParityResult(c.context, task.id),
          );
        }
        return parityTasks.some(
          task => !(branchOptions.shouldSkipTask?.(task.id) ?? false)
            && !c.context.checkpoint.isTaskQuarantined(task.id)
            && getPriorTaskRoundState(c, round, task.id).continueRecovery,
        );
      },
      then: roundNodes,
    }));
    prevId = rNodeId;
  }

  // Finalize parity gate per task (enforces exhaustion after all rounds or logs advisory warning).
  for (const task of parityTasks) {
    const parityGateStepId = `${stagePrefix}-parity-gate-${task.id}`;
    nodes.push(step<MigrationFlowContext>({
      id: parityGateStepId,
      dependsOn: [prevId],
      run: async (c) => {
        if (
          isEpochSkipped(c.context) ||
          (branchOptions.shouldSkipTask?.(task.id) ?? false) ||
          c.context.checkpoint.isTaskQuarantined(task.id)
        ) {
          return;
        }
        const parityPassed = isTaskParityResolvedAcrossRounds(c, task.id);
        if (parityPassed) return;
        if (getQualityGateMode(c.context) !== 'enforce') {
          c.context.logger.warn(
            `Parity check failed for ${task.id}, deferring enforcement (qualityPolicy=${c.context.config.pipeline.migration.qualityPolicy})`,
          );
          return;
        }
        await runTrackedPhase4TaskSubstep(
          c,
          task,
          'parity-gate',
          () => enforceParityGateOutcome(c.context, task, maxRetries, false),
          {
            shouldSkip: () => branchOptions.shouldSkipTask?.(task.id) ?? false,
            onQuarantinedFailure: branchOptions.onTaskQuarantineFailure,
          },
        );
      },
    }));
    prevId = parityGateStepId;
  }

  return prevId;
}

/**
 * Build a sync-epoch nested flow from pre-computed epochs.
 *
 * Each epoch owns a bounded shadow-Git transaction lifecycle:
 *   budget gate + snapshot -> parallel non-overlapping generation batches
 *   (with per-batch shadow-Git checkpoints when multi-batch) ->
 *   quiesce -> chained per-task minor repasses -> build/lint convergence ->
 *   chained per-task test-writer -> optional test convergence -> durable accept ->
 *   optional Git publication -> target index & completion checkpoint -> release.
 */
async function hasDurableIntegratedReceipt(
  ctx: MigrationFlowContext,
  epochIndex: number,
  planFingerprint: string,
  taskId: string,
): Promise<boolean> {
  const open = ctx.checkpoint.getState().openEpochRecovery;
  if (!open || open.epochIndex !== epochIndex || open.planFingerprint !== planFingerprint) {
    return false;
  }
  const matching = open.receipts.find(
    r => !r.stale && r.kind === 'task' && r.epochIndex === epochIndex && r.planFingerprint === planFingerprint && r.taskIds.includes(taskId),
  );
  if (!matching) return false;
  return ctx.targetChanges.hasTreeObject(matching.integratedTreeOid);
}

export function computeReadyDagInEpochDependencies(
  epochTasks: readonly MigrationTask[],
  targetRoot: string,
): Map<string, string[]> {
  const ordered = computeTopologicalLayers([...epochTasks], { missingDependencyPolicy: 'ignore' }).flat();
  const epochTaskIdSet = new Set(ordered.map(t => t.id));
  const depsByTask = new Map<string, string[]>();
  const lastOwnerByPath = new Map<string, string>();

  for (const task of ordered) {
    const depSet = new Set<string>(
      task.dependencies.filter(dep => dep !== task.id && epochTaskIdSet.has(dep)),
    );
    const normalizedPaths = normalizeDeclaredPaths(targetRoot, task.targetFiles);
    for (const p of normalizedPaths) {
      const exactOwner = lastOwnerByPath.get(p);
      if (exactOwner && exactOwner !== task.id) {
        depSet.add(exactOwner);
      }
      for (const [otherPath, otherOwner] of lastOwnerByPath) {
        if (otherOwner === task.id || otherPath === p) continue;
        if (otherPath.startsWith(`${p}/`) || p.startsWith(`${otherPath}/`)) {
          depSet.add(otherOwner);
        }
      }
    }
    for (const p of normalizedPaths) {
      lastOwnerByPath.set(p, task.id);
    }
    depsByTask.set(task.id, [...depSet]);
  }

  return depsByTask;
}

export function buildSyncEpochFlow(
  ctx: MigrationFlowContext,
  epochs: Epoch[],
): FlowDefinition<MigrationFlowContext> {
  const nodes: FlowNode<MigrationFlowContext>[] = [];
  const epochConfig = ctx.config.pipeline.migration.epochs;
  const metadata = ctx.checkpoint.getState().frozenEpochPlanMetadata;
  const needsWorkers = epochConfig?.scheduler === 'ready-dag' || metadata?.prefixSettings?.some(s => s.scheduler === 'ready-dag');
  const workspaceManager = needsWorkers
    ? new IsolatedWorkspaceManager(
        ctx.targetChanges,
        ctx.paths.stateDir,
        ctx.config.target.outputPath,
        ctx.config.source.path,
      )
    : undefined;
  const allEpochTasks = epochs.flatMap(ep => ep.tasks);
  const native = ctx.targetChanges.nativeGit;
  let savedContext: Promise<string> | undefined;
  const contractScope = needsWorkers
    ? new EpochContractScope(allEpochTasks, ctx.config.target.outputPath, ctx.config.languages, ctx.phase4TaskGraph?.compilationUnits)
    : undefined;
  const singleWriter = needsWorkers
    ? new SingleWriterIntegrator(
        ctx.config.target.outputPath,
        ctx.paths.stateDir,
        ctx.targetChanges,
        ctx.checkpoint,
        contractScope,
      )
    : undefined;
  const taskById = new Map(allEpochTasks.map(t => [t.id, t]));
  const verifiedTreeCommands = new Map<string, Promise<{ ok: boolean; error?: string }>>();
  const verifyPinnedCommand = async (flow: MigrationFlowContext, tree: string, dir: string, taskId: string, signal: AbortSignal, kind: 'build' | 'test') => {
    const command = kind === 'build' ? flow.config.target.buildCommand : flow.config.target.testCommand;
    if (!command) return { ok: false, error: `No configured workspace ${kind} command for ${taskId}` };
    const result = await runCommand(flow, kind, command, taskId, signal, dir);
    if (!await flow.targetChanges.matchesSnapshotTreeFrom(dir, tree)) {
      throw new RecoveryAnchorIntegrityError(`Combined-tree ${kind} changed managed files for ${taskId}. Configure outputs outside managed source, or declare generated files as migration work.`);
    }
    return result.success ? { ok: true } : { ok: false, error: `${result.error}: ${(result.rawError ?? '').slice(0, 500)}` };
  };
  const verifyPinnedCommandMemoized = (flow: MigrationFlowContext, tree: string, dir: string, taskId: string, signal: AbortSignal, kind: 'build' | 'test') => {
    const command = kind === 'build' ? flow.config.target.buildCommand : flow.config.target.testCommand;
    if (!command) return Promise.resolve({ ok: false, error: `No configured workspace ${kind} command for ${taskId}` });
    const cacheKey = `${tree}\0${kind}\0${command}`;
    const cached = verifiedTreeCommands.get(cacheKey);
    if (cached) return cached;
    const pending = verifyPinnedCommand(flow, tree, dir, taskId, signal, kind);
    verifiedTreeCommands.set(cacheKey, pending);
    const forget = () => { if (verifiedTreeCommands.get(cacheKey) === pending) verifiedTreeCommands.delete(cacheKey); };
    void pending.then(res => { if (!res.ok) forget(); }, forget);
    return pending;
  };
  /**
   * Deterministically verify an unmodified transitive dependent on `tree` via workspace
   * build + test when both commands are configured. Returns `undefined` when either command
   * is unconfigured so callers fall back to diff-scoped parity verification.
   */
  const verifyTransitiveDeterministically = async (
    flow: MigrationFlowContext,
    tree: string,
    dir: string | undefined,
    taskId: string,
    signal: AbortSignal,
  ): Promise<boolean | undefined> => {
    const buildCmd = flow.config.target.buildCommand;
    const testCmd = flow.config.target.testCommand;
    if (!buildCmd || !testCmd) return undefined;
    const buildCached = verifiedTreeCommands.get(`${tree}\0build\0${buildCmd}`);
    const testCached = verifiedTreeCommands.get(`${tree}\0test\0${testCmd}`);
    if (buildCached && testCached) {
      const [b, t] = await Promise.all([buildCached, testCached]);
      return b.ok && t.ok;
    }
    if (dir) {
      const b = await verifyPinnedCommandMemoized(flow, tree, dir, taskId, signal, 'build');
      if (!b.ok) return false;
      const t = await verifyPinnedCommandMemoized(flow, tree, dir, taskId, signal, 'test');
      return t.ok;
    }
    const ws = await workspaceManager!.createWorkspace(taskId, tree);
    try {
      const b = await verifyPinnedCommandMemoized(flow, tree, ws.targetDir, taskId, signal, 'build');
      if (!b.ok) return false;
      const t = await verifyPinnedCommandMemoized(flow, tree, ws.targetDir, taskId, signal, 'test');
      return t.ok;
    } finally { await ws.cleanup(); }
  };
  const checkedContracts = new Map<string, Promise<boolean>>();
  const historicalParity = new Map<string, { tree: string; result: Promise<boolean> }>();
  const stubOrigin = (flow: MigrationFlowContext, task: MigrationTask): StubContract | undefined => {
    const state = flow.checkpoint.getState();
    const receipt = state.openEpochRecovery?.receipts.find(r => r.kind === 'task' && !r.stale && r.taskIds.includes(task.id));
    if (receipt) return receipt.stubContract ?? { taskId: task.id, originTreeOid: receipt.integratedTreeOid };
    const anchor = state.verifiedEpochAnchor;
    if (anchor?.stubContracts?.[task.id]) return anchor.stubContracts[task.id];
    // A legacy anchor certifies its actual boundary only; never infer a
    // historical interface from a subsequent successful whole-project build.
    if (anchor && state.frozenEpochPlan?.find(e => e.taskIds.includes(task.id))?.index === anchor.epochIndex) {
      return { taskId: task.id, originTreeOid: anchor.treeOid };
    }
    return undefined;
  };
  const verifyTaskOnTree = async (
    flow: MigrationFlowContext,
    task: MigrationTask,
    tree: string,
    signal: AbortSignal,
    initialStub?: StubContract,
    regressionScope?: PrivateParityRegressionScope,
  ) => {
    if (isStubsTask(task)) {
      const origin = initialStub ?? stubOrigin(flow, task);
      const registered = flow.config.oracle?.stubContractWitnesses?.[task.id]?.sha256;
      if (origin && origin.witness?.sha256 !== registered) {
        throw new RecoveryAnchorIntegrityError(`Historical stub ${task.id} has no matching proof for its frozen verifier registration; restore its original witnessed checkpoint.`);
      }
      if (origin?.originTreeOid === tree) return true;
      if (!origin?.witness) {
        if (!origin) {
          throw new RecoveryAnchorIntegrityError(`No matching pinned signature witness for historical stub ${task.id} on a changed tree. ` +
            'Preserve the original verified tree, configure oracle.stubContractWitnesses before verifying the stub, or use staged scheduling at a verified boundary.');
        }
        const key = JSON.stringify([task.id, origin.originTreeOid, 'unwitnessed', tree]);
        let proof = checkedContracts.get(key);
        if (!proof) {
          proof = (async () => {
            const cpState = flow.checkpoint.getState();
            const preservation = await proveUnwitnessedStubPreserved({
              task,
              originTreeOid: origin.originTreeOid,
              candidateTreeOid: tree,
              targetRoot: flow.config.target.outputPath,
              targetLanguage: flow.config.target.language,
              hasBuildCommand: Boolean(flow.config.target.buildCommand),
              requireBuildCommand: true,
              targetChanges: flow.targetChanges,
              scope: contractScope,
              open: cpState.openEpochRecovery,
              anchor: cpState.verifiedEpochAnchor,
              customPacks: flow.config.languages,
            });
            if (!preservation.preserved) {
              throw new RecoveryAnchorIntegrityError(`No matching pinned signature witness for historical stub ${task.id} on a changed tree. ` +
                'Preserve the original verified tree, configure oracle.stubContractWitnesses before verifying the stub, or use staged scheduling at a verified boundary.');
            }
            const buildCmd = flow.config.target.buildCommand;
            if (buildCmd) {
              const cachedBuild = verifiedTreeCommands.get(`${tree}\0build\0${buildCmd}`);
              let build: { ok: boolean; error?: string };
              if (cachedBuild) {
                build = await cachedBuild;
              } else {
                const ws = await workspaceManager!.createWorkspace(task.id, tree);
                try {
                  build = await verifyPinnedCommandMemoized(flow, tree, ws.targetDir, task.id, signal, 'build');
                } finally { await ws.cleanup(); }
              }
              if (!build.ok) throw new RecoveryAnchorIntegrityError(`Historical task ${task.id} failed validation: ${build.error}`);
            }
            return true;
          })();
          checkedContracts.set(key, proof);
          const forget = () => { if (checkedContracts.get(key) === proof) checkedContracts.delete(key); };
          void proof.then(ok => { if (!ok) forget(); }, forget);
        }
        return proof;
      }
      const key = JSON.stringify([task.id, origin.originTreeOid, origin.witness.sha256, tree]);
      let proof = checkedContracts.get(key);
      if (!proof) {
        proof = (async () => {
          const ws = await workspaceManager!.createWorkspace(task.id, tree);
          try {
            if (flow.config.target.buildCommand) {
              const build = await verifyPinnedCommandMemoized(flow, tree, ws.targetDir, task.id, signal, 'build');
              if (!build.ok) throw new RecoveryAnchorIntegrityError(`Historical task ${task.id} failed validation: ${build.error}`);
            }
            return preservesStubContract(origin, await captureStubContract(flow, task, ws, tree, signal));
          } finally { await ws.cleanup(); }
        })();
        checkedContracts.set(key, proof);
      }
      return proof;
    }
    const workspace = await workspaceManager!.createWorkspace(task.id, tree);
    try {
      const passed = await verifyPrivateParity(flow, task, signal, workspace, regressionScope);
      if (!await workspace.matchesTree(tree)) throw new RecoveryAnchorIntegrityError(`Private parity verifier changed managed files for ${task.id}; refusing integration.`);
      return passed;
    } finally { await workspace.cleanup(); }
  };
  const verifyTaskOnTreeDetailed = async (
    flow: MigrationFlowContext,
    task: MigrationTask,
    tree: string,
    signal: AbortSignal,
    regressionScope?: PrivateParityRegressionScope,
  ): Promise<PrivateParityResult> => {
    if (isStubsTask(task)) {
      const passed = await verifyTaskOnTree(flow, task, tree, signal);
      return { passed, issues: [] };
    }
    const cached = historicalParity.get(task.id);
    if (cached?.tree === tree) {
      const passed = await cached.result;
      if (passed) return { passed: true, issues: [] };
    }
    assertBudgetAvailable(flow, PHASE.MIGRATION, 'Iterative Migration', `revalidating ${task.id}`);
    const workspace = await workspaceManager!.createWorkspace(task.id, tree);
    try {
      const detailed = await verifyPrivateParityDetailed(flow, task, signal, workspace, regressionScope);
      if (!await workspace.matchesTree(tree)) {
        throw new RecoveryAnchorIntegrityError(`Private parity verifier changed managed files for ${task.id}; refusing integration.`);
      }
      if (detailed.passed) {
        historicalParity.set(task.id, { tree, result: Promise.resolve(true) });
      }
      return detailed;
    } finally { await workspace.cleanup(); }
  };
  const verifyHistorical = (
    flow: MigrationFlowContext,
    task: MigrationTask,
    tree: string,
    signal: AbortSignal,
    regressionScope?: PrivateParityRegressionScope,
  ) => {
    if (isStubsTask(task)) return verifyTaskOnTree(flow, task, tree, signal);
    const cached = historicalParity.get(task.id);
    if (cached?.tree === tree) return cached.result;
    assertBudgetAvailable(flow, PHASE.MIGRATION, 'Iterative Migration', `revalidating ${task.id}`);
    const result = verifyTaskOnTree(flow, task, tree, signal, undefined, regressionScope);
    historicalParity.set(task.id, { tree, result });
    const forget = () => { if (historicalParity.get(task.id)?.result === result) historicalParity.delete(task.id); };
    void result.then(passed => { if (!passed) forget(); }, forget);
    return result;
  };
  const totalCompilationUnits = new Set(
    allEpochTasks.map(t => t.compilationUnit).filter((u): u is string => Boolean(u)),
  ).size;
  const computeLintCompletionContext = (
    flowContext: MigrationFlowContext,
    prospectiveTasks: readonly MigrationTask[],
    touchedTasks: readonly MigrationTask[] = prospectiveTasks,
  ): { allUnitsComplete: boolean; completingUnits: string[] } => {
    if (totalCompilationUnits === 0) {
      return { allUnitsComplete: true, completingUnits: [] };
    }
    const prospectiveCompleted = new Set<string>([
      ...flowContext.checkpoint.getState().completedTasks,
      ...prospectiveTasks.map(t => t.id),
    ]);
    const completingUnits = findCompletedCompilationUnits(
      allEpochTasks,
      touchedTasks,
      prospectiveCompleted,
    );
    const hasIncompleteTask = allEpochTasks.some(
      t => !flowContext.checkpoint.isTaskQuarantined(t.id) && !prospectiveCompleted.has(t.id),
    );
    return { allUnitsComplete: !hasIncompleteTask, completingUnits };
  };
  // Precompute compilation-unit completion boundaries across the full epoch plan
  // for `testWriterScope === 'per-unit'`. Each named compilation unit runs
  // `test-writer` once at the last epoch containing tasks for that unit; tasks
  // without a `compilationUnit` fall back to the final epoch.
  const perUnitNonStubTasks = new Map<string, MigrationTask[]>();
  const perUnitFinalEpoch = new Map<string, number>();
  for (let epochIdx = 0; epochIdx < epochs.length; epochIdx++) {
    for (const task of epochs[epochIdx]!.tasks) {
      const mapKey = task.compilationUnit !== undefined
        ? `unit:${task.compilationUnit}`
        : '__unassigned__';
      if (task.compilationUnit !== undefined) {
        perUnitFinalEpoch.set(mapKey, epochIdx);
      }
      if (!isStubsTask(task)) {
        const list = perUnitNonStubTasks.get(mapKey) ?? [];
        list.push(task);
        perUnitNonStubTasks.set(mapKey, list);
      }
    }
  }
  if (perUnitNonStubTasks.has('__unassigned__') && epochs.length > 0) {
    perUnitFinalEpoch.set('__unassigned__', epochs.length - 1);
  }
  const skippedEpochs = new Set<number>();
  const resolvePlanFingerprint = (flowCtx: MigrationFlowContext): string => {
    const frozen = flowCtx.checkpoint.getState().frozenEpochPlan;
    if (frozen && frozen.length > 0) {
      return computeEpochPlanFingerprint(frozen);
    }
    return computeEpochPlanFingerprint(
      epochs.map(ep => ({
        index: ep.index,
        levels: [...ep.levels],
        taskIds: ep.tasks.map(t => t.id),
      })),
    );
  };

  for (let e = 0; e < epochs.length; e++) {
    const epoch = epochs[e]!;
    const settings = metadata?.prefixSettings?.[e] ?? metadata?.semanticSettings;
    const isReadyDag = (settings?.scheduler ?? epochConfig?.scheduler) === 'ready-dag';
    const configuredMaxConvergence = settings?.maxConvergenceIterations ?? epochConfig?.maxConvergenceIterations ?? 3;
    const maxConvergence = resolveLoopMaxIterations(configuredMaxConvergence, 3);
    const maxConvergenceLabel = configuredMaxConvergence === 0 ? 'unlimited' : String(configuredMaxConvergence);
    const testEveryN = settings?.testEveryNEpochs ?? epochConfig?.testEveryNEpochs ?? 2;
    const maxParityRetries = settings?.maxRetriesPerTask ?? ctx.config.execution.maxRetriesPerTask;
    const maxParallelAgents = settings?.maxParallelAgents ?? ctx.config.execution.maxParallelAgents;
    const epochTasks = epoch.tasks;
    const epochTaskIds = epochTasks.map(t => t.id);
    const epochTaskIdSet = new Set(epochTaskIds);
    const subLevels = computeTopologicalLayers(epochTasks, { missingDependencyPolicy: 'ignore' });
    const epochStages = subLevels.flatMap(level => splitTasksIntoSafeParallelBatches(level));
    const isMultiBatch = epochStages.length > 1;
    const isLastEpoch = e === epochs.length - 1;
    const testWriterScope = settings?.testWriterScope ?? ctx.config.pipeline.migration.testWriterScope;
    const completingPerUnitEntries: Array<{ mapKey: string; unitTasks: MigrationTask[] }> =
      testWriterScope === 'per-unit'
        ? [...perUnitNonStubTasks.entries()]
            .filter(([mapKey]) => perUnitFinalEpoch.get(mapKey) === e)
            .map(([mapKey, unitTasks]) => ({ mapKey, unitTasks }))
        : [];
    const hasPerUnitTestsThisEpoch = testWriterScope === 'per-unit' && completingPerUnitEntries.length > 0;
    const isPeriodicTestEpoch = (e + 1) % testEveryN === 0;
    const runTestsThisEpoch = isLastEpoch || isPeriodicTestEpoch || hasPerUnitTestsThisEpoch;
    // Periodic full-test epochs (when testEveryN > 1) and the final epoch always
    // validate against the full workspace; other non-final epochs (including
    // non-periodic per-unit completion epochs) may use unit-scoped build/test
    // commands when tasks touch a strict subset of units.
    const fullWorkspaceValidation = isLastEpoch || (testEveryN > 1 && isPeriodicTestEpoch);
    const needsWorkspaceRegression = async (flow: MigrationFlowContext) => {
      if (!isReadyDag || !flow.config.target.testCommand) return false;
      const open = flow.checkpoint.getState().openEpochRecovery;
      if (!open) return false;
      if (open.historicalValidation?.deferredTaskIds?.length) return true;
      if (open.receipts.some(
        r => r.kind === 'task' && !r.stale && r.validatedTreeOid !== open.integratedTreeOid,
      )) {
        return true;
      }
      return !(await flow.targetChanges.matchesSnapshotTree(open.integratedTreeOid));
    };

    const idPrefix = `epoch-${e}`;
    const label = `Epoch ${e}`;
    const targetChangeScope = `phase-4-epoch-${e}`;
    const executionPrefix = `${SYNC_EPOCH_FLOW_ID}/epoch-${e}-`;
    const startId = `${idPrefix}-start`;
    const tasksId = `${idPrefix}-tasks`;
    const quarantineReconcileId = `${idPrefix}-quarantine-reconcile`;
    const minorRepassId = `${idPrefix}-minor-repass`;
    const syncEnterId = `${idPrefix}-sync-enter`;
    const convergenceId = `${idPrefix}-convergence`;
    const validateId = `${idPrefix}-validate`;
    const recoveryId = `${idPrefix}-recovery`;
    const fixId = `${idPrefix}-fix`;
    const checkId = `${idPrefix}-check`;
    const testWritersId = `${idPrefix}-test-writers`;
    const testConvergenceId = `${idPrefix}-test-convergence`;
    const testValidateId = `${idPrefix}-test-validate`;
    const testRecoveryId = `${idPrefix}-test-recovery`;
    const testFixId = `${idPrefix}-test-fix`;
    const testCheckId = `${idPrefix}-test-check`;
    const commitId = `${idPrefix}-commit`;
    const makeEpochCompletionRef = (flowCtx: { flowId: string; executionPath: readonly string[] }) => {
      const checkpointFlowId = resolveCheckpointFlowId(flowCtx);
      return {
        executionId: `${checkpointFlowId}/${commitId}`,
        flowId: checkpointFlowId,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      };
    };
    const failedInEpoch = new Map<string, string>();
    let perUnitFinalizationSkipped = false;
    const getCompletingPerUnitTasks = (flowContext: MigrationFlowContext): MigrationTask[] => {
      if (completingPerUnitEntries.length === 0) return [];
      const completed = new Set(flowContext.checkpoint.getState().completedTasks);
      const seen = new Set<string>();
      const result: MigrationTask[] = [];
      for (const { unitTasks } of completingPerUnitEntries) {
        for (const task of unitTasks) {
          if (seen.has(task.id)) continue;
          if (flowContext.checkpoint.isTaskQuarantined(task.id)) continue;
          if (!epochTaskIdSet.has(task.id) && !completed.has(task.id)) continue;
          seen.add(task.id);
          result.push(task);
        }
      }
      return result;
    };
    const getEpochTestValidationTasks = (flowContext: MigrationFlowContext): MigrationTask[] => {
      const activeEpochTasks = getActiveEpochTasks(flowContext, epochTasks);
      const completingUnitTasks = getCompletingPerUnitTasks(flowContext);
      if (completingUnitTasks.length === 0) return activeEpochTasks;
      const seen = new Set(activeEpochTasks.map(t => t.id));
      const merged = [...activeEpochTasks];
      for (const task of completingUnitTasks) {
        if (!seen.has(task.id)) {
          seen.add(task.id);
          merged.push(task);
        }
      }
      return merged;
    };
    const isEpochSkipped = (flowContext: MigrationFlowContext): boolean =>
      skippedEpochs.has(e) ||
      getActiveEpochTasks(flowContext, epochTasks).length === 0 ||
      isEpochAlreadyCompleted(flowContext, epochTasks);
    const isPerUnitOnlyEpoch = (c: FlowExecutionContext<MigrationFlowContext>): boolean =>
      !perUnitFinalizationSkipped &&
      !isEpochAlreadyCompleted(c.context, epochTasks) &&
      !c.context.checkpoint.hasCompletedExecution(makeEpochCompletionRef(c)) &&
      getActiveEpochTasks(c.context, epochTasks).length === 0 &&
      getCompletingPerUnitTasks(c.context).length > 0;
    const ensureEpochTransactionForPerUnitTests = async (
      c: FlowExecutionContext<MigrationFlowContext>,
    ): Promise<void> => {
      if (await c.context.targetChanges.has(targetChangeScope)) return;
      assertBudgetAvailable(c.context, PHASE.MIGRATION, 'Iterative Migration', `epoch ${e}`);
      if (native) {
        // All of this epoch's tasks were quarantined, but earlier members of the
        // unit still need tested output. Seal that work from a clean generation.
        await replayGitEpoch(c.context.checkpoint, c.context.targetChanges, await native.beginEpoch(e, resolvePlanFingerprint(c.context)));
      }
      await c.context.targetChanges.begin(targetChangeScope, {
        taskIds: [],
        executionScopePrefix: executionPrefix,
        completionRef: makeEpochCompletionRef(c),
      });
    };
    const branchOptions = {
      shouldSkipTask: (taskId: string) =>
        skippedEpochs.has(e) ||
        ctx.checkpoint.getState().completedTasks.includes(taskId) ||
        failedInEpoch.has(taskId) ||
        hasFailedDependencyInSet(taskId, new Set(failedInEpoch.keys()), taskById),
      onTaskQuarantineFailure: async (taskId: string, summary: string) => {
        if (isReadyDag) await quarantinePhase4Tasks(ctx, allEpochTasks, [{ taskId, summary }]);
        if (!failedInEpoch.has(taskId)) {
          failedInEpoch.set(taskId, summary);
        }
      },
    };

    nodes.push(step<MigrationFlowContext>({
      id: startId,
      dependsOn: e > 0 ? [`epoch-${e - 1}-commit`] : undefined,
      run: async (c) => {
        failedInEpoch.clear();
        perUnitFinalizationSkipped = false;
        const activeTasks = getActiveEpochTasks(c.context, epochTasks);
        if (activeTasks.length === 0) {
          skippedEpochs.add(e);
          c.context.logger.warn(
            `${label}: all ${epochTasks.length} task(s) are quarantined — skipping epoch`,
          );
          return;
        }
        if (isEpochAlreadyCompleted(c.context, epochTasks)) {
          skippedEpochs.add(e);
          c.context.logger.info(
            `${label}: all ${activeTasks.length} active task(s) already completed in checkpoint — skipping epoch`,
          );
          return;
        }
        const activeTaskIds = activeTasks.map(t => t.id);
        assertBudgetAvailable(c.context, PHASE.MIGRATION, 'Iterative Migration', `epoch ${e}`);
        const planFingerprint = resolvePlanFingerprint(c.context);
        const stateBeforeEpoch = c.context.checkpoint.getState();
        const alreadyOpen = stateBeforeEpoch.openEpochRecovery;
        if (isReadyDag && alreadyOpen?.epochIndex === e) {
          const matches = native ? (await native.currentEpoch())?.commit === alreadyOpen.gitIntegratedCommit
            : await c.context.targetChanges.matchesSnapshotTree(alreadyOpen.integratedTreeOid);
          if (alreadyOpen.planFingerprint !== planFingerprint || !matches) {
            throw new Error(`Cannot reopen ${label}: durable integration baseline does not match the target`);
          }
          return;
        }
        const baselineTree = await c.context.targetChanges.captureSnapshotTree();
        const baselineGitFp = await c.context.targetChanges.captureGitMetadataFingerprint({ logicalIndex: !stateBeforeEpoch.verifiedEpochAnchor && e === 0 });
        if (
          !stateBeforeEpoch.verifiedEpochAnchor &&
          e === 0 &&
          stateBeforeEpoch.completedTasks.length === 0 &&
          !stateBeforeEpoch.openEpochRecovery &&
          !stateBeforeEpoch.acceptedWorkingTreeOid
        ) {
          await c.context.checkpoint.recordVerifiedEpochAnchor({
            epochIndex: -1,
            treeOid: baselineTree,
            gitFingerprint: baselineGitFp,
            planFingerprint,
            recordedAt: new Date().toISOString(),
          });
        }
        if (native) {
          const verified = await native.verified();
          if (!isReadyDag || baselineTree !== verified.tree) throw new RecoveryAnchorIntegrityError('Git epoch must begin from the exact verified branch tree.');
          await replayGitEpoch(c.context.checkpoint, c.context.targetChanges, await native.beginEpoch(e, planFingerprint));
        } else await c.context.checkpoint.initializeOpenEpoch({
          epochIndex: e,
          planFingerprint,
          epochBaselineTreeOid: baselineTree,
          gitFingerprint: baselineGitFp,
        });
        if (!isMultiBatch && !isReadyDag) {
          await c.context.targetChanges.begin(targetChangeScope, {
            taskIds: activeTaskIds,
            executionScopePrefix: executionPrefix,
            completionRef: makeEpochCompletionRef(c),
          });
        }
        if (c.context.phase4Snapshot) c.context.phase4Snapshot.epochCount++;
        c.context.logger.info(
          `Epoch ${e}: migrating ${activeTasks.length} task(s) spanning level(s) [${epoch.levels.join(', ')}]`,
        );
        if (isMultiBatch || isReadyDag) {
          c.context.logger.info(
            `Epoch ${e}: split into ${epochStages.length} sequential stage(s) across ${subLevels.length} dependency level(s)`,
          );
        }
        c.context.logger.event({ type: 'epoch-started', epoch: e, taskIds: activeTaskIds, levels: epoch.levels });
        await c.context.progress.appendEpochLifecycle({ epoch: e, milestone: 'started' });
      },
    }));

    let postTasksGateId = tasksId;
    const workspaceRegressions = new Map<string, Promise<void>>();
    const checkWorkspaceBeforeRelease = (flow: MigrationFlowContext, tree: string, signal: AbortSignal) => {
      const cached = workspaceRegressions.get(tree);
      if (cached) return cached;
      const testCmd = flow.config.target.testCommand;
      const check = (async () => {
        const alreadyVerified = testCmd ? verifiedTreeCommands.get(`${tree}\0test\0${testCmd}`) : undefined;
        if (alreadyVerified) {
          const result = await alreadyVerified;
          if (result.ok) return;
        }
        const label = `epoch-${e}-dependencies-${tree.slice(0, 12)}`;
        const ws = await workspaceManager!.createWorkspace(label, tree);
        try {
          const result = await verifyPinnedCommandMemoized(flow, tree, ws.targetDir, label, signal, 'test');
          if (!result.ok) throw new RecoveryAnchorIntegrityError(`Cannot release dependents: workspace regression failed on ${tree}: ${result.error}`);
        } finally { await ws.cleanup(); }
      })();
      workspaceRegressions.set(tree, check);
      void check.catch(() => {
        if (workspaceRegressions.get(tree) === check) workspaceRegressions.delete(tree);
      });
      return check;
    };
    const requireDependencyProofs = async (flow: MigrationFlowContext, task: MigrationTask, fingerprint: string, dispatch: boolean) => {
      const state = flow.checkpoint.getState(), proof = historicalProof(state, e);
      const tree = state.openEpochRecovery?.integratedTreeOid;
      if (!tree) throw new RecoveryAnchorIntegrityError(`Missing open epoch for ${task.id}.`);
      for (const dep of task.dependencies.filter(id => id !== task.id)) {
        const proved = epochTaskIdSet.has(dep) ? await hasDurableIntegratedReceipt(flow, e, fingerprint, dep)
          : proof.ids.includes(dep);
        if (!proved || flow.checkpoint.isTaskQuarantined(dep)) throw new Error(`No durable predecessor result for ${task.id} dependency ${dep}`);
      }
      if (dispatch) {
        const deferred = new Set(proof.deferred);
        const prerequisites = contractScope!.prerequisites(task.id);
        const affected = flow.config.target.testCommand && [...prerequisites].some(id => deferred.has(id))
          ? await contractScope!.affectedSince(state.verifiedEpochAnchor!, tree, flow.targetChanges) : undefined;
        const inEpochScopedInputs = openEpochScopedInputs(state.openEpochRecovery, state.verifiedEpochAnchor);
        let needsRegression = false;
        for (const id of prerequisites) {
          const dep = taskById.get(id);
          if (!dep) continue;
          if (deferred.has(id) || (isStubsTask(dep) && (proof.ids.includes(id) || task.dependencies.includes(id)))) {
            if (!isStubsTask(dep) && affected && !affected.has(id)) { needsRegression = true; continue; }
            if (!await verifyHistorical(flow, dep, tree, flow.signal)) {
              throw new RecoveryAnchorIntegrityError(`Cannot release ${task.id}: prerequisite ${id} failed validation on its worker base.`);
            }
            continue;
          }
          const receipt = state.openEpochRecovery?.receipts.find(
            r => !r.stale && r.kind === 'task' && r.epochIndex === e && r.planFingerprint === fingerprint && r.taskIds.includes(id),
          );
          if (!receipt || receipt.validatedTreeOid === tree) continue;
          if (isStubsTask(dep)) {
            if (!await verifyTaskOnTree(flow, dep, tree, flow.signal, receipt.stubContract)) {
              throw new RecoveryAnchorIntegrityError(`Cannot release ${task.id}: prerequisite ${id} failed validation on its worker base.`);
            }
            continue;
          }
          const deltaSince = receipt.validatedTreeOid
            ? (await flow.targetChanges.diffTrees(receipt.validatedTreeOid, tree)).allChanged
            : undefined;
          const drift = deltaSince !== undefined && receipt.validatedTreeOid
            ? analyzeReceiptDrift(state.openEpochRecovery, receipt.validatedTreeOid, tree, deltaSince, contractScope)
            : undefined;
          if (
            flow.config.target.testCommand &&
            deltaSince !== undefined &&
            drift &&
            !drift.hasUnsafeDrift &&
            !contractScope!.hasUnknownOwnership(id) &&
            !contractScope!.hasUnownedPath(drift.authoredPaths) &&
            !contractScope!.affected(deltaSince, inEpochScopedInputs).has(id) &&
            !touchesValidationInput(authoredChangedPaths(receipt), deltaSince) &&
            !touchesValidationInput(receipt.changedPaths, drift.authoredPaths) &&
            !(receipt.validationPaths && touchesValidationInput(receipt.validationPaths, deltaSince))
          ) {
            needsRegression = true;
            continue;
          }
          if (!await verifyHistorical(flow, dep, tree, flow.signal)) {
            throw new RecoveryAnchorIntegrityError(`Cannot release ${task.id}: prerequisite ${id} failed validation on its worker base.`);
          }
        }
        if (needsRegression) await checkWorkspaceBeforeRelease(flow, tree, flow.signal);
      }
      return tree;
    };
    const requireEpochProofs = async (flow: MigrationFlowContext, active: readonly MigrationTask[]) => {
      const fingerprint = resolvePlanFingerprint(flow);
      for (const task of active) {
        await requireDependencyProofs(flow, task, fingerprint, false);
        if (!await hasDurableIntegratedReceipt(flow, e, fingerprint, task.id)) throw new Error(`Cannot close ${label}: no validated receipt for ${task.id}`);
      }
    };
    if (isReadyDag) {
      const integrateNodeIds: string[] = [];
      const maxIntegrationAttempts = Math.max(1, ctx.config.execution.maxRetriesPerTask);
      const readyDagDepsByTask = computeReadyDagInEpochDependencies(epochTasks, ctx.config.target.outputPath);

      for (const task of epochTasks) {
        const integrateId = `${idPrefix}-task-${task.id}-integrate`;
        integrateNodeIds.push(integrateId);
        const inEpochDeps = readyDagDepsByTask.get(task.id) ?? [];
        const dependsOn = inEpochDeps.length > 0
          ? inEpochDeps.map(dep => `${idPrefix}-task-${dep}-integrate`)
          : [startId];

        nodes.push(step<MigrationFlowContext>({
          id: integrateId,
          dependsOn,
          run: async (c) => {
            if (
              isEpochSkipped(c.context) ||
              branchOptions.shouldSkipTask(task.id) ||
              c.context.checkpoint.isTaskQuarantined(task.id)
            ) {
              return;
            }
            const planFingerprint = resolvePlanFingerprint(c.context);
            if (await hasDurableIntegratedReceipt(c.context, e, planFingerprint, task.id)) {
              c.context.logger.info(
                `${label}: skipping ${task.id} (durable matching integrated receipt present)`,
              );
              return;
            }

            const checkpointFlowId = resolveCheckpointFlowId(c);
            const integrateCompletionRef = {
              executionId: `${checkpointFlowId}/${integrateId}`,
              flowId: checkpointFlowId,
              ownerPhase: 4,
              subflowKey: 'phase-4',
            };

            let integrated = false;
            let lastFailureReason = '';
            const integrationPriorAttempts: PriorRecoveryAttempt[] = [];
            let integrationRemediation: RemediationContext | undefined;

            for (let attempt = 1; attempt <= maxIntegrationAttempts; attempt++) {
              assertBudgetAvailable(c.context, PHASE.MIGRATION, 'Iterative Migration', `${task.id}`);
              // Use the very tree for which predecessor evidence was checked, even if a sibling publishes meanwhile.
              c.signal.throwIfAborted();
              const eligibleCommit = c.context.checkpoint.getState().openEpochRecovery?.gitIntegratedCommit;
              const baseTreeOid = await requireDependencyProofs(c.context, task, planFingerprint, true);
              const tip = native ? await singleWriter!.checkedGitTip(e, planFingerprint) : undefined;
              if (tip && (tip.commit !== eligibleCommit || tip.tree !== baseTreeOid)) { attempt--; continue; }
              const ws = await workspaceManager!.createWorkspace(task.id, baseTreeOid, tip?.commit);
              const isolatedOpts = {
                workspace: ws,
                enforcementMode: native ? 'os-sandbox' as const : 'tool-restricted-no-shell' as const,
              };
              try {
                const inputs = native && task.targetFiles.length ? await (savedContext ??= generationContext(c.context, allEpochTasks)) : undefined;
                // A failed integration can require different output on the *same* base.
                // Keep its retry in a distinct immutable slot, including on replay.
                const contextHash = inputs && (attempt === 1 ? inputs : `${inputs}:attempt:${attempt}`);
                const verifiedContextHash = contextHash ? `${contextHash}:verified` : undefined;
                const savedVerified = native && tip && verifiedContextHash
                  ? await native.savedTask(tip, task.id, verifiedContextHash)
                  : undefined;
                const restoredVerified = savedVerified
                  ? await reusableCandidateTree(c.context.targetChanges, c.context.config.target.outputPath, task, savedVerified, baseTreeOid)
                  : undefined;
                const savedRaw = native && tip && contextHash
                  ? await native.savedTask(tip, task.id, contextHash)
                  : undefined;
                // Fall back to savedRaw whenever savedVerified is absent/unusable, or when a
                // newer raw candidate already exists at tip.commit (prevents overwriting tip's immutable ref on resume).
                const preferRawOverVerified = Boolean(
                  savedRaw && (
                    !restoredVerified ||
                    (savedVerified && savedRaw.baseCommit === tip!.commit && savedVerified.baseCommit !== tip!.commit)
                  ),
                );
                const restoredRaw = preferRawOverVerified && savedRaw
                  ? await reusableCandidateTree(c.context.targetChanges, c.context.config.target.outputPath, task, savedRaw, baseTreeOid)
                  : undefined;
                const usedVerified = Boolean(restoredVerified && !restoredRaw);
                const saved = usedVerified ? savedVerified : (restoredRaw ? savedRaw : undefined);
                const restored = usedVerified ? restoredVerified : restoredRaw;
                if (restored) {
                  await c.context.targetChanges.materializeTreeToDirectory(restored, ws.targetDir);
                  c.context.logger.info(
                    `Reusing saved ${usedVerified ? 'post-parity ' : ''}generation for ${task.id}; parity and integration are still required.`,
                  );
                }
                const migration = restored ? { ownershipBlocker: saved?.ownershipBlocker } : await runTrackedPhase4TaskSubstep(
                  c,
                  task,
                  'migrate',
                  () => runMigrateSubstep(c.context, task, c.signal, integrationRemediation, isolatedOpts),
                  {
                    shouldSkip: () => branchOptions.shouldSkipTask(task.id),
                    onQuarantinedFailure: branchOptions.onTaskQuarantineFailure,
                  },
                );
                if (failedInEpoch.has(task.id)) return;

                // Capture pure worker writes BEFORE runtime module wiring so declared
                // worker ownership is validated strictly without mixing in runtime barrel edits.
                let workerOnlyCandidateTreeOid = await ws.captureTree();
                if (native && tip && contextHash && !restored) {
                  await checkedWorkerDelta(c.context.targetChanges, c.context.config.target.outputPath, task, baseTreeOid, workerOnlyCandidateTreeOid);
                  await native.saveTask(tip, task.id, workerOnlyCandidateTreeOid, contextHash, migration?.ownershipBlocker);
                }
                // Ignored build products and other unpublished files are not part of
                // the candidate. Wiring and parity must see the same inputs on a fresh
                // generation as they do after restoring it.
                if (native && !restored) await c.context.targetChanges.materializeTreeToDirectory(workerOnlyCandidateTreeOid, ws.targetDir);
                let verifiedRepairPaths: string[] | undefined;

                // Run deterministic module wiring inside the private workspace ONLY for parity verification.
                await syncTargetModuleTree(
                  c.context.config.target.language,
                  ws.targetDir,
                  c.context.logger,
                  undefined, c.context.config.languages,
                );
                let verifiedWorkerTreeOid = await ws.captureTree();
                let parityResolved = false;

                if (!isStubsTask(task)) {
                  await runTrackedPhase4TaskSubstep(
                    c,
                    task,
                    'parity',
                    () => runParitySubstep(c.context, task, c.signal, isolatedOpts, migration?.ownershipBlocker),
                    {
                      shouldSkip: () => branchOptions.shouldSkipTask(task.id),
                      onQuarantinedFailure: branchOptions.onTaskQuarantineFailure,
                    },
                  );
                  if (failedInEpoch.has(task.id)) return;
                  if (!await ws.matchesTree(verifiedWorkerTreeOid)) throw new Error(`Private parity verifier changed managed files for ${task.id}; refusing integration.`);

                  // Under strict policy, enforce parity BEFORE granting an IntegratedReceipt
                  // or releasing dependent child tasks!
                  if (getQualityGateMode(c.context) === 'enforce' && !checkParityResult(c.context, task.id)) {
                    let priorAttempts: PriorRecoveryAttempt[] | undefined;
                    let priorBlockingFingerprints: string[] | undefined;

                    for (let round = 1; round <= maxParityRetries; round++) {
                      const preRoundWorkerTree = workerOnlyCandidateTreeOid;
                      const resolveOut = await runTrackedPhase4TaskSubstep<ParityResolveRoundOutput>(
                        c,
                        task,
                        'parity-gate',
                        async () => {
                          // Restore pure worker tree before resolver edits so barrel edits stay separate
                          await c.context.targetChanges.materializeTreeToDirectory(workerOnlyCandidateTreeOid, ws.targetDir);
                          const res = await runParityResolveAttempt(c.context, task, c.signal, {
                            attempt: round,
                            maxAttempts: maxParityRetries,
                            priorAttempts,
                            priorBlockingFingerprints,
                            isolated: isolatedOpts,
                            isolatedHandoff: migration?.ownershipBlocker,
                          });
                          return res;
                        },
                        {
                          shouldSkip: () => branchOptions.shouldSkipTask(task.id),
                          onQuarantinedFailure: branchOptions.onTaskQuarantineFailure,
                        },
                      );
                      if (failedInEpoch.has(task.id)) return;
                      if (!resolveOut || resolveOut.status === 'halted') break;
                      if (resolveOut.status === 'passed' || resolveOut.status === 'scope-reduced') {
                        const nextWorkerTree = await ws.captureTree();
                        if (verifiedRepairPaths && !resolveOut.ownershipBlocker) {
                          await checkedWorkerDelta(c.context.targetChanges, c.context.config.target.outputPath, task, preRoundWorkerTree, nextWorkerTree);
                        }
                        workerOnlyCandidateTreeOid = nextWorkerTree;
                        if (native) await c.context.targetChanges.materializeTreeToDirectory(workerOnlyCandidateTreeOid, ws.targetDir);
                        await syncTargetModuleTree(
                          c.context.config.target.language,
                          ws.targetDir,
                          c.context.logger,
                          undefined, c.context.config.languages,
                        );
                        verifiedWorkerTreeOid = await ws.captureTree();
                        parityResolved = true;
                        break;
                      }
                      if (resolveOut.status === 'retry-next') {
                        priorAttempts = resolveOut.priorAttempts;
                        priorBlockingFingerprints = resolveOut.priorBlockingFingerprints;
                        continue;
                      }
                      // status === 'needs-recheck': capture pure worker writes, sync module tree, recheck
                      const nextWorkerTree = await ws.captureTree();
                      if (verifiedRepairPaths && !resolveOut.ownershipBlocker) {
                        await checkedWorkerDelta(c.context.targetChanges, c.context.config.target.outputPath, task, preRoundWorkerTree, nextWorkerTree);
                      }
                      workerOnlyCandidateTreeOid = nextWorkerTree;
                      if (native) await c.context.targetChanges.materializeTreeToDirectory(workerOnlyCandidateTreeOid, ws.targetDir);
                      await syncTargetModuleTree(
                        c.context.config.target.language,
                        ws.targetDir,
                        c.context.logger,
                        undefined, c.context.config.languages,
                      );
                      verifiedWorkerTreeOid = await ws.captureTree();
                      const recheckOut = await runTrackedPhase4TaskSubstep<ParityRecheckRoundOutput>(
                        c,
                        task,
                        'parity-gate',
                        () => runParityRecheckAttempt(c.context, task, c.signal, {
                          attempt: round,
                          maxAttempts: maxParityRetries,
                          resolveOutput: resolveOut,
                          isolated: isolatedOpts,
                        }),
                        {
                          shouldSkip: () => branchOptions.shouldSkipTask(task.id),
                          onQuarantinedFailure: branchOptions.onTaskQuarantineFailure,
                        },
                      );
                      if (failedInEpoch.has(task.id)) return;
                      if (recheckOut?.status === 'passed') {
                        if (!await ws.matchesTree(verifiedWorkerTreeOid)) throw new Error(`Private parity recheck changed managed files for ${task.id}; refusing integration.`);
                        if (resolveOut.ownershipBlocker) {
                          verifiedRepairPaths = resolveOut.modifiedFiles;
                        } else if (verifiedRepairPaths) {
                          await runTrackedPhase4TaskSubstep(
                            c,
                            task,
                            'parity-gate',
                            async () => {
                              const repairTestCmd = await resolveTaskCommand(c.context, 'test', task, ws.targetDir);
                              if (!repairTestCmd) {
                                throw new Error(`No unit or target test command configured for isolated ownership repair of ${task.id}`);
                              }
                              const repairTest = await runCommand(c.context, 'test', repairTestCmd, task.id, c.signal, ws.targetDir);
                              if (!repairTest.success || !await ws.matchesTree(verifiedWorkerTreeOid)) {
                                await raiseTerminalExhaustion(c.context, {
                                  reasonCode: 'parity-non-minor-exhausted',
                                  taskId: task.id,
                                  check: 'ownership-repair-test',
                                  summary: repairTest.error ?? `Ownership repair test changed managed files for ${task.id}`,
                                });
                              }
                            },
                            {
                              shouldSkip: () => branchOptions.shouldSkipTask(task.id),
                              onQuarantinedFailure: branchOptions.onTaskQuarantineFailure,
                            },
                          );
                          if (failedInEpoch.has(task.id)) return;
                        }
                        parityResolved = true;
                        break;
                      }
                      if (resolveOut.ownershipBlocker) {
                        if (recheckOut?.status === 'failed') {
                          verifiedRepairPaths = resolveOut.modifiedFiles;
                        } else {
                          break;
                        }
                      }
                      if (!recheckOut || recheckOut.status === 'halted') break;
                      priorAttempts = recheckOut.priorAttempts;
                      priorBlockingFingerprints = recheckOut.blockingFingerprints;
                    }

                    if (!parityResolved && !checkParityResult(c.context, task.id)) {
                      await runTrackedPhase4TaskSubstep(
                        c,
                        task,
                        'parity-gate',
                        () => enforceParityGateOutcome(c.context, task, maxParityRetries, false),
                        {
                          shouldSkip: () => branchOptions.shouldSkipTask(task.id),
                          onQuarantinedFailure: branchOptions.onTaskQuarantineFailure,
                        },
                      );
                      // Never integrate or unblock dependents if parity gate failed/quarantined!
                      return;
                    }
                  }
                }

                // Persist post-parity candidate so resume after a crash or later rejection
                // restores resolver fixes rather than replaying a broken pre-parity snapshot.
                if (
                  native &&
                  tip &&
                  verifiedContextHash &&
                  !verifiedRepairPaths &&
                  task.targetFiles.length > 0 &&
                  (!savedVerified || savedVerified.baseCommit !== tip.commit || savedVerified.tree === workerOnlyCandidateTreeOid)
                ) {
                  await checkedWorkerDelta(c.context.targetChanges, c.context.config.target.outputPath, task, baseTreeOid, workerOnlyCandidateTreeOid);
                  await native.saveTask(tip, task.id, workerOnlyCandidateTreeOid, verifiedContextHash, migration?.ownershipBlocker);
                }

                const stubContract = isStubsTask(task) ? await captureStubContract(c.context, task, ws, verifiedWorkerTreeOid, c.signal) : undefined;
                const deterministicBuildFailureIds = new Set<string>();
                const outcome = await singleWriter!.integrate({
                  signal: c.signal,
                  taskId: task.id,
                  epochIndex: e,
                  planFingerprint,
                  baseTreeOid,
                  baseGitCommit: tip?.commit,
                  rebasedGeneration: Boolean(restored && saved?.baseTree !== baseTreeOid),
                  candidateTreeOid: workerOnlyCandidateTreeOid,
                  verifiedWorkerTreeOid,
                  stubContract,
                  // Never pass a pretend read set: any concurrent sibling drift from baseTreeOid
                  // MUST trigger real combined-tree revalidation below.
                  ownership: {
                    taskId: task.id,
                    declaredTargetFiles: task.targetFiles,
                    allowedSharedPaths: verifiedRepairPaths,
                    unknownWritePolicy: task.targetFiles.length === 0 ? 'exclusive-revalidate' : 'reject',
                  },
                  executionRefs: [integrateCompletionRef],
                  revalidateHistoricalTask: async (id, tree, priorTreeOid, priorCtx?: PriorRevalidationContext) => {
                    const historical = taskById.get(id);
                    if (!historical) throw new Error(`Historical task ${id} has no frozen task definition; restore the matching plan.`);
                    if (!isStubsTask(historical) && priorCtx?.kind === 'transitive-dependent') {
                      const det = await verifyTransitiveDeterministically(c.context, tree, undefined, `${task.id}-reval-${id}`, c.signal);
                      if (det !== undefined) {
                        if (!det) deterministicBuildFailureIds.add(id);
                        return det;
                      }
                    }
                    const regressionScope: PrivateParityRegressionScope | undefined = priorCtx
                      ? {
                          reason: `Historical task regression check after ${priorCtx.candidateTaskId} modified [${priorCtx.authoredChangedPaths.join(', ')}]`,
                          previousTreeOid: priorTreeOid,
                          currentTreeOid: tree,
                          changedPaths: priorCtx.changedPaths,
                          candidateTaskId: priorCtx.candidateTaskId,
                        }
                      : undefined;
                    return verifyHistorical(c.context, historical, tree, c.signal, regressionScope);
                  },
                  revalidatePriorTask: async (receipt, tree, dir, priorCtx?: PriorRevalidationContext) => {
                    for (const id of receipt.taskIds) {
                      const previous = taskById.get(id);
                      if (!previous) return false;
                      if (!isStubsTask(previous) && priorCtx?.kind === 'transitive-dependent') {
                        const det = await verifyTransitiveDeterministically(c.context, tree, dir, `${task.id}-reval-${id}`, c.signal);
                        if (det !== undefined) {
                          if (!det) {
                            deterministicBuildFailureIds.add(id);
                            return false;
                          }
                          continue;
                        }
                      }
                      const regressionScope: PrivateParityRegressionScope | undefined = priorCtx
                        ? {
                            reason: `Prior in-epoch task regression check (${priorCtx.kind}) after ${priorCtx.candidateTaskId} modified [${priorCtx.authoredChangedPaths.join(', ')}]`,
                            previousTreeOid: priorCtx.previousTreeOid,
                            currentTreeOid: tree,
                            changedPaths: priorCtx.changedPaths,
                            candidateTaskId: priorCtx.candidateTaskId,
                          }
                        : undefined;
                      if (!await verifyTaskOnTree(c.context, previous, tree, c.signal, receipt.stubContract, regressionScope)) return false;
                    }
                    return true;
                  },
                  revalidateCombinedTree: async (combinedTreeOid, checkDir, revalCtx) => {
                    // The integrator already wired and pinned the candidate. Build and parity
                    // must observe this image; generated managed sources are not accepted writes.
                    const buildCmd = c.context.config.target.buildCommand;
                    if (buildCmd) {
                      const build = await verifyPinnedCommandMemoized(c.context, combinedTreeOid, checkDir, task.id, c.signal, 'build');
                      if (!build.ok) return build;
                    }

                    // Verify the exact same managed tree without copying build side effects.
                    if (!isStubsTask(task)) {
                      const treeDelta = verifiedWorkerTreeOid
                        ? (await c.context.targetChanges.diffTrees(verifiedWorkerTreeOid, combinedTreeOid)).allChanged
                        : undefined;
                      const parityAlreadyVerified = checkParityResult(c.context, task.id) || parityResolved;
                      if (parityAlreadyVerified && treeDelta !== undefined && !revalCtx?.hasUnknownOwnership) {
                        if (treeDelta.length === 0) {
                          if (c.context.config.target.testCommand) {
                            return verifyPinnedCommandMemoized(c.context, combinedTreeOid, checkDir, task.id, c.signal, 'test');
                          }
                          return { ok: true };
                        }
                        const wiringOnly = new Set(revalCtx?.wiringOnlyPaths ?? []);
                        const authoredTreeDelta = treeDelta.filter(p => !wiringOnly.has(p));
                        const cpState = c.context.checkpoint.getState();
                        const scopedInputs = openEpochScopedInputs(cpState.openEpochRecovery, cpState.verifiedEpochAnchor);
                        if (
                          contractScope &&
                          !revalCtx?.hasUnsafeConcurrentDrift &&
                          !contractScope.hasUnownedPath(authoredTreeDelta) &&
                          !contractScope.affected(treeDelta, scopedInputs).has(task.id) &&
                          c.context.config.target.testCommand
                        ) {
                          return verifyPinnedCommandMemoized(c.context, combinedTreeOid, checkDir, task.id, c.signal, 'test');
                        }
                      }
                      try {
                        const combinedRegressionScope: PrivateParityRegressionScope | undefined =
                          verifiedWorkerTreeOid && treeDelta && treeDelta.length > 0
                            ? {
                                reason: `Combined-tree drift revalidation after concurrent sibling integration on [${treeDelta.join(', ')}]`,
                                previousTreeOid: verifiedWorkerTreeOid,
                                currentTreeOid: combinedTreeOid,
                                changedPaths: treeDelta,
                              }
                            : undefined;
                        if (!await verifyTaskOnTree(c.context, task, combinedTreeOid, c.signal, undefined, combinedRegressionScope)) {
                          return { ok: false, error: `Combined-tree parity revalidation failed for ${task.id}` };
                        }
                      } catch (err) {
                        if (err instanceof RecoveryAnchorIntegrityError) throw err;
                        return {
                          ok: false,
                          error: `Combined-tree parity revalidation error: ${err instanceof Error ? err.message : String(err)}`,
                        };
                      }
                      return { ok: true };
                    }

                    // A new worker can retry on the exact fresh base. A plain
                    // build is never a signature witness for an older image.
                    if (stubContract?.originTreeOid === combinedTreeOid) {
                      return { ok: true };
                    }
                    if (stubContract?.witness) {
                      return { ok: await verifyTaskOnTree(c.context, task, combinedTreeOid, c.signal, stubContract) };
                    }
                    if (stubContract) {
                      const cpState = c.context.checkpoint.getState();
                      const proof = await proveUnwitnessedStubPreserved({
                        task,
                        originTreeOid: stubContract.originTreeOid,
                        candidateTreeOid: combinedTreeOid,
                        targetRoot: c.context.config.target.outputPath,
                        targetLanguage: c.context.config.target.language,
                        hasBuildCommand: Boolean(buildCmd),
                        requireBuildCommand: true,
                        targetChanges: c.context.targetChanges,
                        scope: contractScope,
                        open: cpState.openEpochRecovery,
                        anchor: cpState.verifiedEpochAnchor,
                        customPacks: c.context.config.languages,
                      });
                      if (proof.preserved) {
                        return { ok: true, stubContract: { taskId: task.id, originTreeOid: combinedTreeOid } };
                      }
                    }
                    return {
                      ok: false,
                      error: `Stale verified tree for stubs task ${task.id}; retry on fresh snapshot or configure a pinned contract witness`,
                    };
                  },
                  syncModuleWiring: async (dir) => {
                    await syncTargetModuleTree(
                      c.context.config.target.language,
                      dir,
                      c.context.logger,
                      undefined, c.context.config.languages,
                    );
                  },
                });

                if (outcome.status === 'integrated') {
                  await c.context.checkpoint.clearFailedTask(task.id);
                  integrated = true;
                  break;
                }

                lastFailureReason = outcome.reason;

                // Fail fast on unwinnable non-stub transitive prior-task parity rejections when
                // this task has declared ownership that does not overlap the failing task's files
                // and no deterministic build/test regression occurred.
                if (
                  outcome.status === 'stale-revalidation-failed' &&
                  (outcome.failureOrigin === 'prior-transitive' || outcome.failureOrigin === 'historical-transitive') &&
                  task.targetFiles.length > 0 &&
                  outcome.failingTaskId &&
                  outcome.failingTaskId !== task.id &&
                  !deterministicBuildFailureIds.has(outcome.failingTaskId)
                ) {
                  const failingTask = taskById.get(outcome.failingTaskId);
                  if (failingTask && !isStubsTask(failingTask)) {
                    const ownPaths = normalizeDeclaredPaths(c.context.config.target.outputPath, task.targetFiles);
                    const failingPaths = normalizeDeclaredPaths(c.context.config.target.outputPath, [
                      ...failingTask.targetFiles,
                      ...(failingTask.facadeFiles ?? []),
                    ]);
                    const hasOwnershipOverlap = [...ownPaths].some(p => failingPaths.has(p));
                    if (!hasOwnershipOverlap) {
                      c.context.logger.warn(
                        `${label} ${task.id}: failing fast after ${outcome.failureOrigin} revalidation failure on ${outcome.failingTaskId} ` +
                        `(${outcome.reason}); ${task.id} does not own ${outcome.failingTaskId}'s target files`,
                      );
                      break;
                    }
                  }
                }

                if (
                  (outcome.status === 'conflict' || outcome.status === 'stale-revalidation-failed') &&
                  attempt < maxIntegrationAttempts
                ) {
                  integrationPriorAttempts.push({
                    attempt,
                    issueCount: 1,
                    unresolvedIssues: [outcome.reason],
                  });
                  integrationRemediation = buildRemediationContext({
                    failureKind: 'task-retry',
                    failureSummary: `Integration attempt ${attempt}/${maxIntegrationAttempts} rejected (${outcome.status}): ${outcome.reason}`,
                    taskId: task.id,
                    check: 'single-writer-integrator',
                    artifactPaths: [...task.sourceFiles, ...task.targetFiles],
                    expectedSuccessCondition: `Preserve existing verified implementations and pass integration for ${task.id}`,
                  });
                  integrationRemediation.priorAttempts = [...integrationPriorAttempts];
                  c.context.logger.warn(
                    `${label} ${task.id}: integration attempt ${attempt}/${maxIntegrationAttempts} rejected (${outcome.status}: ${outcome.reason}); retrying on fresh integrated tree`,
                  );
                  continue;
                }
                break;
              } finally {
                await ws.cleanup();
              }
            }

            if (!integrated) {
              const summary = `Integration failed for ${task.id}: ${lastFailureReason || 'unknown error'}`;
              if (
                c.context.config.pipeline.migration.onTaskExhaustion === 'quarantine' &&
                !c.signal.aborted &&
                !c.context.signal.aborted &&
                checkBudget(c.context)
              ) {
                await branchOptions.onTaskQuarantineFailure(task.id, summary);
                return;
              }
              await c.context.checkpoint.failTask(task.id, summary, maxIntegrationAttempts, false);
              assertPhaseSuccess({
                phase: PHASE.MIGRATION,
                name: 'Iterative Migration',
                success: false,
                duration: 0,
                error: summary,
              });
            }
          },
        }));
      }

      nodes.push(step<MigrationFlowContext>({
        id: tasksId,
        dependsOn: integrateNodeIds.length > 0 ? integrateNodeIds : [startId],
        run: async (c) => {
          if (isEpochSkipped(c.context)) {
            if (getActiveEpochTasks(c.context, epochTasks).length === 0) {
              await rollbackMultiBatchEpochToBaseline(c.context, true);
            }
            return;
          }
          const activeTasks = getActiveEpochTasks(c.context, epochTasks);
          if (activeTasks.length === 0) {
            skippedEpochs.add(e);
            await rollbackMultiBatchEpochToBaseline(c.context, true);
            return;
          }
          const epochCompletionRef = makeEpochCompletionRef(c);
          await requireEpochProofs(c.context, activeTasks);
          if (native) {
            const tip = await native.currentEpoch();
            const open = c.context.checkpoint.getState().openEpochRecovery;
            if (!tip || tip.commit !== open?.gitIntegratedCommit || tip.tree !== open.integratedTreeOid) {
              throw new RecoveryAnchorIntegrityError('Cannot validate epoch: Git head and integration receipts differ.');
            }
            await c.context.targetChanges.materializeTreeToDirectory(tip.tree, native.controlDir, tip.commit);
          }
          for (const task of activeTasks) {
            c.context.targetChanges.bindTask(task.id, targetChangeScope, executionPrefix, epochCompletionRef);
          }
          await c.context.targetChanges.begin(targetChangeScope, {
            taskIds: activeTasks.map(t => t.id),
            executionScopePrefix: executionPrefix,
            executionScopePrefixes: [
              `${SYNC_EPOCH_FLOW_ID}/${tasksId}`,
              `${SYNC_EPOCH_FLOW_ID}/${idPrefix}-parity-`,
              `${SYNC_EPOCH_FLOW_ID}/${quarantineReconcileId}`,
              `${SYNC_EPOCH_FLOW_ID}/${minorRepassId}`,
              `${SYNC_EPOCH_FLOW_ID}/${idPrefix}-minor-repass-`,
              `${SYNC_EPOCH_FLOW_ID}/${syncEnterId}`,
              `${SYNC_EPOCH_FLOW_ID}/${convergenceId}`,
              `${SYNC_EPOCH_FLOW_ID}/${checkId}`,
              `${SYNC_EPOCH_FLOW_ID}/${idPrefix}-test-`,
              `${SYNC_EPOCH_FLOW_ID}/${commitId}`,
            ],
            completionRef: epochCompletionRef,
          });
        },
      }));

    } else if (!isMultiBatch) {
      const stageTasks = epochStages[0]!;
      const migrateId = `${idPrefix}-migrate`;
      const moduleSyncId = `${idPrefix}-module-sync`;
      const parityVerifyId = `${idPrefix}-parity-verify`;
      nodes.push(parallel<MigrationFlowContext>({
        id: migrateId,
        dependsOn: [startId],
        branches: Object.fromEntries(stageTasks.map(task => [
          task.id,
          buildEpochMigrateBranch(task, branchOptions),
        ])),
      }));
      // Quiescent module-tree sync between parallel code generation and parity verification
      // so compilers with explicit module registration (e.g. Rust mod declarations) compile
      // newly created files before parity-verifier inspects them.
      nodes.push(step<MigrationFlowContext>({
        id: moduleSyncId,
        dependsOn: [migrateId],
        run: async (c) => {
          if (isEpochSkipped(c.context)) return;
          await syncTargetModuleTree(
            c.context.config.target.language,
            c.context.config.target.outputPath,
            c.context.logger,
            undefined, c.context.config.languages,
          );
        },
      }));
      const parityTasks = stageTasks.filter(task => !isStubsTask(task));
      if (parityTasks.length > 0) {
        // Read-only parity verification runs in parallel across all tasks in the stage.
        nodes.push(parallel<MigrationFlowContext>({
          id: parityVerifyId,
          dependsOn: [moduleSyncId],
          branches: Object.fromEntries(parityTasks.map(task => [
            task.id,
            buildEpochParityVerifyBranch(task, branchOptions, migrateId),
          ])),
        }));
        // Batch-level parity recovery rounds: serial resolvers -> quiescent module sync
        // -> parallel read-only parity-recheck -> terminal per-task gate enforcement.
        const parityGatePrevId = appendParityRecoveryRoundNodes(nodes, {
          stagePrefix: idPrefix,
          initialDependsOn: parityVerifyId,
          parityTasks,
          maxRetries: maxParityRetries,
          maxParallelAgents,
          isEpochSkipped,
          branchOptions,
        });
        nodes.push(step<MigrationFlowContext>({
          id: tasksId,
          dependsOn: [parityGatePrevId],
          run: async () => undefined,
        }));
      } else {
        nodes.push(step<MigrationFlowContext>({
          id: tasksId,
          dependsOn: [moduleSyncId],
          run: async () => undefined,
        }));
      }
    } else {
      let batchDependency = startId;
      for (let batchIndex = 0; batchIndex < epochStages.length; batchIndex++) {
        const batch = epochStages[batchIndex]!;
        const batchTaskIds = batch.map(t => t.id);
        const batchScope = `${targetChangeScope}-batch-${batchIndex}`;
        const batchPrefix = `${SYNC_EPOCH_FLOW_ID}/${idPrefix}-tasks-batch-${batchIndex}-`;
        const batchBeginId = `${idPrefix}-tasks-batch-${batchIndex}-begin`;
        const batchMigrateId = `${idPrefix}-tasks-batch-${batchIndex}-migrate`;
        const batchModuleSyncId = `${idPrefix}-tasks-batch-${batchIndex}-module-sync`;
        const batchAcceptId = `${idPrefix}-tasks-batch-${batchIndex}-accept`;
        const makeBatchAcceptRef = (flowCtx: { flowId: string; executionPath: readonly string[] }) => {
          const checkpointFlowId = resolveCheckpointFlowId(flowCtx);
          return {
            executionId: `${checkpointFlowId}/${batchAcceptId}`,
            flowId: checkpointFlowId,
            ownerPhase: 4,
            subflowKey: 'phase-4',
          };
        };

        nodes.push(step<MigrationFlowContext>({
          id: batchBeginId,
          dependsOn: [batchDependency],
          run: async (c) => {
            if (isEpochSkipped(c.context)) return;
            const completed = new Set(c.context.checkpoint.getState().completedTasks);
            const activeBatchTasks = batch.filter(
              t => !c.context.checkpoint.isTaskQuarantined(t.id) && !completed.has(t.id),
            );
            if (activeBatchTasks.length === 0) return;
            const batchAcceptRef = makeBatchAcceptRef(c);
            for (const task of activeBatchTasks) {
              c.context.targetChanges.bindTask(task.id, batchScope, batchPrefix, batchAcceptRef);
            }
            await c.context.targetChanges.begin(batchScope, {
              taskIds: activeBatchTasks.map(t => t.id),
              executionScopePrefix: batchPrefix,
              completionRef: batchAcceptRef,
            });
          },
        }));

        nodes.push(parallel<MigrationFlowContext>({
          id: batchMigrateId,
          dependsOn: [batchBeginId],
          branches: Object.fromEntries(batch.map(task => [
            task.id,
            buildEpochMigrateBranch(task, branchOptions),
          ])),
        }));

        nodes.push(step<MigrationFlowContext>({
          id: batchModuleSyncId,
          dependsOn: [batchMigrateId],
          run: async (c) => {
            if (isEpochSkipped(c.context)) return;
            await syncTargetModuleTree(
              c.context.config.target.language,
              c.context.config.target.outputPath,
              c.context.logger,
              undefined, c.context.config.languages,
            );
          },
        }));

        const parityTasks = batch.filter(task => !isStubsTask(task));
        let batchAcceptDependsOn = batchModuleSyncId;
        if (parityTasks.length > 0) {
          const batchParityVerifyId = `${idPrefix}-tasks-batch-${batchIndex}-parity-verify`;
          nodes.push(parallel<MigrationFlowContext>({
            id: batchParityVerifyId,
            dependsOn: [batchModuleSyncId],
            branches: Object.fromEntries(parityTasks.map(task => [
              task.id,
              buildEpochParityVerifyBranch(task, branchOptions, batchMigrateId),
            ])),
          }));

          batchAcceptDependsOn = appendParityRecoveryRoundNodes(nodes, {
            stagePrefix: `${idPrefix}-tasks-batch-${batchIndex}`,
            initialDependsOn: batchParityVerifyId,
            parityTasks,
            maxRetries: maxParityRetries,
            maxParallelAgents,
            isEpochSkipped,
            branchOptions,
          });
        }

        nodes.push(step<MigrationFlowContext>({
          id: batchAcceptId,
          dependsOn: [batchAcceptDependsOn],
          run: async (c) => {
            if (isEpochSkipped(c.context)) return;
            const batchAcceptRef = makeBatchAcceptRef(c);
            while (failedInEpoch.size > 0) {
              const failures = [...failedInEpoch.entries()].map(([taskId, summary]) => ({ taskId, summary }));
              failedInEpoch.clear();
              await rollbackScopeCandidate(c.context, batchScope, batchTaskIds, batchPrefix, {
                preserveFlowCheckpoint: true,
              });
              await quarantinePhase4Tasks(c.context, allEpochTasks, failures);

              const completed = new Set(c.context.checkpoint.getState().completedTasks);
              const remaining = batch.filter(
                t => !c.context.checkpoint.isTaskQuarantined(t.id) && !completed.has(t.id),
              );
              if (remaining.length === 0) break;

              c.context.logger.info(
                `${label} batch ${batchIndex}: replaying ${remaining.length} unaffected task(s) on clean batch transaction after quarantining [${failures.map(f => f.taskId).join(', ')}]`,
              );
              for (const task of remaining) {
                c.context.targetChanges.bindTask(task.id, batchScope, batchPrefix, batchAcceptRef);
              }
              await c.context.targetChanges.begin(batchScope, {
                taskIds: remaining.map(t => t.id),
                executionScopePrefix: batchPrefix,
                completionRef: batchAcceptRef,
              });

              const replayOpts = {
                onQuarantinedFailure: (taskId: string, summary: string) => {
                  if (!failedInEpoch.has(taskId)) failedInEpoch.set(taskId, summary);
                },
              };
              for (const task of remaining) {
                if (c.context.checkpoint.isTaskQuarantined(task.id)) continue;
                const migration = await runTrackedPhase4TaskSubstep(c, task, 'migrate', () =>
                  runMigrateSubstep(c.context, task, c.signal), replayOpts);
                if (failedInEpoch.size > 0) break;
                await syncTargetModuleTree(
                  c.context.config.target.language,
                  c.context.config.target.outputPath,
                  c.context.logger,
                  undefined, c.context.config.languages,
                );
                if (!isStubsTask(task)) {
                  await runTrackedPhase4TaskSubstep(c, task, 'parity', () =>
                    runParitySubstep(c.context, task, c.signal, undefined, migration?.ownershipBlocker), replayOpts);
                  if (failedInEpoch.size > 0) break;
                  await runTrackedPhase4TaskSubstep(c, task, 'parity-gate', () =>
                    runParityGateSubstep(c.context, task, c.signal, true), replayOpts);
                  if (failedInEpoch.size > 0) break;
                }
              }
            }

            if (await c.context.targetChanges.has(batchScope)) {
              const accepted = await c.context.targetChanges.accept(batchScope, {
                completionRef: batchAcceptRef,
              });
              const acceptedBatchTasks = batch
                .filter(t => !c.context.checkpoint.isTaskQuarantined(t.id) && !c.context.checkpoint.getState().completedTasks.includes(t.id))
                .map(t => t.id);
              await c.context.checkpoint.recordIntegratedReceipt({
                receiptId: batchScope,
                kind: 'batch',
                epochIndex: e,
                batchIndex,
                planFingerprint: resolvePlanFingerprint(c.context),
                baseTreeOid: accepted.baselineTree,
                integratedTreeOid: accepted.candidateTree,
                changedPaths: accepted.changedPaths,
                taskIds: acceptedBatchTasks,
                executionRefs: [batchAcceptRef],
                recordedAt: new Date().toISOString(),
              });
              await c.context.checkpoint.recordCompletedExecution(batchAcceptRef);
              await c.context.targetChanges.release(batchScope);
            }
          },
        }));

        batchDependency = batchAcceptId;
      }

      nodes.push(step<MigrationFlowContext>({
        id: tasksId,
        dependsOn: [batchDependency],
        run: async (c) => {
          if (isEpochSkipped(c.context)) {
            if (getActiveEpochTasks(c.context, epochTasks).length === 0) {
              await rollbackMultiBatchEpochToBaseline(c.context);
            }
            return;
          }
          const activeTasks = getActiveEpochTasks(c.context, epochTasks);
          if (activeTasks.length === 0) {
            skippedEpochs.add(e);
            await rollbackMultiBatchEpochToBaseline(c.context);
            return;
          }
          const epochCompletionRef = makeEpochCompletionRef(c);
          for (const task of activeTasks) {
            c.context.targetChanges.bindTask(task.id, targetChangeScope, executionPrefix, epochCompletionRef);
          }
          await c.context.targetChanges.begin(targetChangeScope, {
            taskIds: activeTasks.map(t => t.id),
            executionScopePrefix: executionPrefix,
            executionScopePrefixes: [
              `${SYNC_EPOCH_FLOW_ID}/${tasksId}`,
              `${SYNC_EPOCH_FLOW_ID}/${quarantineReconcileId}`,
              `${SYNC_EPOCH_FLOW_ID}/${minorRepassId}`,
              `${SYNC_EPOCH_FLOW_ID}/${idPrefix}-minor-repass-`,
              `${SYNC_EPOCH_FLOW_ID}/${syncEnterId}`,
              `${SYNC_EPOCH_FLOW_ID}/${convergenceId}`,
              `${SYNC_EPOCH_FLOW_ID}/${checkId}`,
              `${SYNC_EPOCH_FLOW_ID}/${idPrefix}-test-`,
              `${SYNC_EPOCH_FLOW_ID}/${commitId}`,
            ],
            completionRef: epochCompletionRef,
          });
        },
      }));
    }

    // Exclusive post-quiescence barrier: reconcile any quarantined parallel task
    // failures (single-batch mode) before running chained per-task minor repasses.
    nodes.push(step<MigrationFlowContext>({
      id: quarantineReconcileId,
      dependsOn: [postTasksGateId],
      run: async (c) => {
        if (isReadyDag || isEpochSkipped(c.context)) return;

        while (failedInEpoch.size > 0) {
          const failures = [...failedInEpoch.entries()].map(([taskId, summary]) => ({ taskId, summary }));
          failedInEpoch.clear();
          await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix, {
            preserveFlowCheckpoint: true,
          });
          await quarantinePhase4Tasks(c.context, allEpochTasks, failures);

          const remaining = getActiveEpochTasks(c.context, epochTasks);
          if (remaining.length === 0) {
            skippedEpochs.add(e);
            return;
          }

          c.context.logger.info(
            `${label}: replaying ${remaining.length} unaffected task(s) on clean transaction after quarantining [${failures.map(f => f.taskId).join(', ')}]`,
          );
          const epochCompletionRef = makeEpochCompletionRef(c);
          for (const task of remaining) {
            c.context.targetChanges.bindTask(task.id, targetChangeScope, executionPrefix, epochCompletionRef);
          }
          await c.context.targetChanges.begin(targetChangeScope, {
            taskIds: remaining.map(t => t.id),
            executionScopePrefix: executionPrefix,
            completionRef: epochCompletionRef,
          });

          const replayOpts = {
            onQuarantinedFailure: (taskId: string, summary: string) => {
              if (!failedInEpoch.has(taskId)) failedInEpoch.set(taskId, summary);
            },
          };
          for (const task of remaining) {
            if (c.context.checkpoint.isTaskQuarantined(task.id)) continue;
            const migration = await runTrackedPhase4TaskSubstep(c, task, 'migrate', () =>
              runMigrateSubstep(c.context, task, c.signal), replayOpts);
            if (failedInEpoch.size > 0) break;
            await syncTargetModuleTree(
              c.context.config.target.language,
              c.context.config.target.outputPath,
              c.context.logger,
              undefined, c.context.config.languages,
            );
            if (!isStubsTask(task)) {
              await runTrackedPhase4TaskSubstep(c, task, 'parity', () =>
                runParitySubstep(c.context, task, c.signal, undefined, migration?.ownershipBlocker), replayOpts);
              if (failedInEpoch.size > 0) break;
              await runTrackedPhase4TaskSubstep(c, task, 'parity-gate', () =>
                runParityGateSubstep(c.context, task, c.signal, true), replayOpts);
              if (failedInEpoch.size > 0) break;
            }
          }
        }
      },
    }));

    const postBatchExecutionPrefixes = [
      `${SYNC_EPOCH_FLOW_ID}/${tasksId}`,
      `${SYNC_EPOCH_FLOW_ID}/${quarantineReconcileId}`,
      `${SYNC_EPOCH_FLOW_ID}/${minorRepassId}`,
      `${SYNC_EPOCH_FLOW_ID}/${idPrefix}-minor-repass-`,
      `${SYNC_EPOCH_FLOW_ID}/${syncEnterId}`,
      `${SYNC_EPOCH_FLOW_ID}/${convergenceId}`,
      `${SYNC_EPOCH_FLOW_ID}/${checkId}`,
      `${SYNC_EPOCH_FLOW_ID}/${idPrefix}-test-`,
      `${SYNC_EPOCH_FLOW_ID}/${commitId}`,
    ];

    const runEpochExclusiveStep = async (
      c: FlowExecutionContext<MigrationFlowContext>,
      rootTask: MigrationTask,
      substepName: 'minor-repass' | 'test-writer',
      fn: () => Promise<void>,
    ): Promise<void> => {
      try {
        await runTrackedPhase4TaskSubstep(c, rootTask, substepName, fn, { managedByEpoch: true });
      } catch (error) {
        const activeTasks = getActiveEpochTasks(c.context, epochTasks);
        if (isQuarantinablePhase4Error(c.context, error, c.signal)) {
          const summary = extractPhase4FailureSummary(error);
          await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix, {
            preserveFlowCheckpoint: true,
          });
          const rolledBackSiblings = activeTasks
            .filter(t => t.id !== rootTask.id)
            .map(t => ({
              taskId: t.id,
              rootCauseTaskId: rootTask.id,
              summary: `Rolled back with ${label} after sibling task ${rootTask.id} failed`,
            }));
          await quarantinePhase4Tasks(
            c.context,
            allEpochTasks,
            [{ taskId: rootTask.id, summary }],
            rolledBackSiblings,
          );
          await rollbackMultiBatchEpochToBaseline(c.context, true);
          skippedEpochs.add(e);
          if (substepName === 'test-writer') {
            perUnitFinalizationSkipped = true;
          }
          return;
        }
        if (isMultiBatch || isReadyDag) {
          // Preserve already-accepted batch-0..K migrations on disk and in the
          // checkpoint; roll back only the post-batch transaction so resume
          // retries post-batch steps without duplicating completed batches.
          await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, undefined, {
            executionPrefixes: postBatchExecutionPrefixes, preserveTaskAccounting: isReadyDag,
          });
        } else {
          await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix);
        }
        throw error;
      }
    };

    // Individual chained per-task minor-repass steps so a crash/failure on task K
    // never re-runs tasks 1..K-1 on resume.
    let minorRepassPrevId = quarantineReconcileId;
    for (const task of epochTasks) {
      if (isStubsTask(task)) continue;
      const stepId = `${idPrefix}-minor-repass-${task.id}`;
      nodes.push(step<MigrationFlowContext>({
        id: stepId,
        dependsOn: [minorRepassPrevId],
        run: async (c) => {
          if (isEpochSkipped(c.context)) return;
          if (
            c.context.checkpoint.isTaskQuarantined(task.id) ||
            c.context.checkpoint.getState().completedTasks.includes(task.id)
          ) {
            return;
          }
          await runEpochExclusiveStep(c, task, 'minor-repass', () =>
            runMinorRepassSubstep(c.context, task, c.signal));
        },
      }));
      minorRepassPrevId = stepId;
    }

    nodes.push(step<MigrationFlowContext>({
      id: minorRepassId,
      dependsOn: [minorRepassPrevId],
      run: async (c) => {
        if (getActiveEpochTasks(c.context, epochTasks).length === 0) {
          skippedEpochs.add(e);
        }
      },
    }));

    nodes.push(step<MigrationFlowContext>({
      id: syncEnterId,
      dependsOn: [minorRepassId],
      run: async (c) => {
        if (isEpochSkipped(c.context)) return;
        await syncTargetModuleTree(
          c.context.config.target.language,
          c.context.config.target.outputPath,
          c.context.logger,
          undefined, c.context.config.languages,
        );
        const activeTaskIds = getActiveEpochTasks(c.context, epochTasks).map(t => t.id);
        c.context.logger.event({ type: 'epoch-completed', epoch: e, taskIds: activeTaskIds, duration: 0 });
        c.context.logger.event({ type: 'epoch-sync-entered', epoch: e });
        await c.context.progress.appendEpochLifecycle({ epoch: e, milestone: 'completed' });
        await c.context.progress.appendEpochLifecycle({ epoch: e, milestone: 'sync-entered' });
      },
    }));

    // Build & lint convergence runs before test-writer so tests are only authored
    // and executed against code that already compiles cleanly.
    nodes.push(loop<MigrationFlowContext>({
      id: convergenceId,
      dependsOn: [syncEnterId],
      maxIterations: maxConvergence,
      do: [
        step<MigrationFlowContext>({
          id: validateId,
          run: async (c) => {
            if (isEpochSkipped(c.context)) return { success: true };
            const activeTasks = getActiveEpochTasks(c.context, epochTasks);
            return runEpochValidation(
              c.context,
              {
                label,
                taskId: idPrefix,
                runBuild: true,
                runLint: true,
                runTests: false,
                tasks: activeTasks,
                totalCompilationUnits,
                fullWorkspace: fullWorkspaceValidation,
                ...computeLintCompletionContext(c.context, activeTasks),
              },
              c.signal,
            );
          },
        }),
        conditional<MigrationFlowContext>({
          id: recoveryId,
          dependsOn: [validateId],
          when: (c) => {
            if (isEpochSkipped(c.context)) return false;
            const result = c.getStepOutput<EpochValidationResult>(validateId);
            return result?.success === false;
          },
          then: [step<MigrationFlowContext>({
            id: fixId,
            run: async (c) => {
              if (isEpochSkipped(c.context)) return true;
              const validation = c.getStepOutput<EpochValidationResult>(validateId);
              if (!validation) {
                throw new Error(
                  `${label} recovery triggered but no validation result found for step ${validateId}.`,
                );
              }
              return recoverEpochValidationFailure(
                c.context, e, getActiveEpochTasks(c.context, epochTasks), validation, c.signal,
              );
            },
          })],
        }),
      ],
      until: (c) => {
        if (isEpochSkipped(c.context)) return true;
        const result = c.getStepOutput<EpochValidationResult>(validateId);
        return result?.success === true;
      },
    }));

    nodes.push(step<MigrationFlowContext>({
      id: checkId,
      dependsOn: [convergenceId],
      run: async (c) => {
        if (isEpochSkipped(c.context)) return;
        const activeTasks = getActiveEpochTasks(c.context, epochTasks);
        let result = c.getStepOutput<EpochValidationResult>(validateId);
        if (result && !result.success && c.getStepOutput<boolean>(fixId) === true) {
          result = await runEpochValidation(
            c.context,
            {
              label,
              taskId: idPrefix,
              runBuild: true,
              runLint: true,
              runTests: false,
              tasks: activeTasks,
              totalCompilationUnits,
              fullWorkspace: fullWorkspaceValidation,
              ...computeLintCompletionContext(c.context, activeTasks),
            },
            c.signal,
          );
        }
        if (result && !result.success) {
          const failureSummary = `${label} failed to converge after ${maxConvergenceLabel} iteration(s)`;
          if (
            c.context.config.pipeline.migration.onTaskExhaustion === 'quarantine' &&
            !c.signal.aborted &&
            !c.context.signal.aborted &&
            checkBudget(c.context)
          ) {
            await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix, {
              preserveFlowCheckpoint: true,
            });
            await quarantinePhase4Tasks(
              c.context,
              allEpochTasks,
              activeTasks.map(t => ({ taskId: t.id, summary: failureSummary })),
            );
            await rollbackMultiBatchEpochToBaseline(c.context, true);
            skippedEpochs.add(e);
            return;
          }
          await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix);
          await rollbackMultiBatchEpochToBaseline(c.context);
          await raiseTerminalExhaustion(c.context, {
            reasonCode: 'wave-convergence-exhausted',
            wave: e,
            check: 'epoch-validation',
            summary: failureSummary,
          });
        }
      },
    }));

    // Exclusive post-compilation test-writer stage: individual chained Cadre
    // steps (per-task, per-epoch-unit, or per-unit) so a crash/failure on step K
    // never re-runs steps 1..K-1 on resume.
    let testWriterPrevId = checkId;
    if (testWriterScope === 'per-unit') {
      for (const { mapKey, unitTasks } of completingPerUnitEntries) {
        const unitLabel = unitTasks[0]!.compilationUnit ?? 'default';
        const safeUnitSlug = unitLabel.replace(/[^a-zA-Z0-9._-]/g, '_');
        const stepId = `${idPrefix}-test-writer-unit-${mapKey === '__unassigned__' ? 'unassigned' : safeUnitSlug}`;
        nodes.push(step<MigrationFlowContext>({
          id: stepId,
          dependsOn: [testWriterPrevId],
          run: async (c) => {
            const perUnitOnly = isPerUnitOnlyEpoch(c);
            if (isEpochSkipped(c.context) && !perUnitOnly) return;
            // Include all non-stub, non-quarantined tasks for this unit across its
            // epochs (earlier epochs' tasks are already in completedTasks).
            const completed = new Set(c.context.checkpoint.getState().completedTasks);
            const activeUnitTasks = unitTasks.filter((t) => {
              if (c.context.checkpoint.isTaskQuarantined(t.id)) return false;
              return epochTaskIdSet.has(t.id) || completed.has(t.id);
            });
            if (activeUnitTasks.length === 0) return;

            if (perUnitOnly) {
              await ensureEpochTransactionForPerUnitTests(c);
            }

            const activeEpochTaskIds = new Set(getActiveEpochTasks(c.context, epochTasks).map(t => t.id));
            // Prefer an active task from this unit in the current epoch, otherwise
            // attribute to an earlier-epoch task of this same unit — never an
            // unrelated sibling unit's task.
            const representative = activeUnitTasks.find(t => activeEpochTaskIds.has(t.id))
              ?? activeUnitTasks[0]!;
            const consolidatedTask = buildConsolidatedUnitTestTask(activeUnitTasks, {
              id: `${idPrefix}-unit-${safeUnitSlug}`,
              unitLabel,
              scopeDescription: 'unit tasks',
            });
            await runEpochExclusiveStep(c, representative, 'test-writer', () =>
              runTestWriterSubstep(c.context, consolidatedTask, c.signal));
          },
        }));
        testWriterPrevId = stepId;
      }
    } else if (testWriterScope === 'per-epoch-unit') {
      const nonStubTasks = epochTasks.filter(t => !isStubsTask(t));
      const byUnit = new Map<string, MigrationTask[]>();
      for (const task of nonStubTasks) {
        const mapKey = task.compilationUnit !== undefined
          ? `unit:${task.compilationUnit}`
          : '__unassigned__';
        const list = byUnit.get(mapKey) ?? [];
        list.push(task);
        byUnit.set(mapKey, list);
      }
      for (const [mapKey, unitTasks] of byUnit.entries()) {
        const unitLabel = unitTasks[0]!.compilationUnit ?? 'default';
        const safeUnitSlug = unitLabel.replace(/[^a-zA-Z0-9._-]/g, '_');
        const stepId = `${idPrefix}-test-writer-unit-${mapKey === '__unassigned__' ? 'unassigned' : safeUnitSlug}`;
        nodes.push(step<MigrationFlowContext>({
          id: stepId,
          dependsOn: [testWriterPrevId],
          run: async (c) => {
            if (isEpochSkipped(c.context)) return;
            const completed = new Set(c.context.checkpoint.getState().completedTasks);
            const activeUnitTasks = unitTasks.filter(
              t => !c.context.checkpoint.isTaskQuarantined(t.id) && !completed.has(t.id),
            );
            if (activeUnitTasks.length === 0) return;

            const representative = activeUnitTasks[0]!;
            const consolidatedTask = buildConsolidatedUnitTestTask(activeUnitTasks, {
              id: `${idPrefix}-unit-${safeUnitSlug}`,
              unitLabel,
              scopeDescription: `epoch ${e} tasks`,
            });
            await runEpochExclusiveStep(c, representative, 'test-writer', () =>
              runTestWriterSubstep(c.context, consolidatedTask, c.signal));
          },
        }));
        testWriterPrevId = stepId;
      }
    } else {
      for (const task of epochTasks) {
        if (isStubsTask(task)) continue;
        const stepId = `${idPrefix}-test-writer-${task.id}`;
        nodes.push(step<MigrationFlowContext>({
          id: stepId,
          dependsOn: [testWriterPrevId],
          run: async (c) => {
            if (isEpochSkipped(c.context)) return;
            if (
              c.context.checkpoint.isTaskQuarantined(task.id) ||
              c.context.checkpoint.getState().completedTasks.includes(task.id)
            ) {
              return;
            }
            await runEpochExclusiveStep(c, task, 'test-writer', () =>
              runTestWriterSubstep(c.context, task, c.signal));
          },
        }));
        testWriterPrevId = stepId;
      }
    }

    nodes.push(step<MigrationFlowContext>({
      id: testWritersId,
      dependsOn: [testWriterPrevId],
      run: async (c) => {
        if (getActiveEpochTasks(c.context, epochTasks).length === 0) {
          skippedEpochs.add(e);
        }
      },
    }));

    if (runTestsThisEpoch) {
      nodes.push(loop<MigrationFlowContext>({
        id: testConvergenceId,
        dependsOn: [testWritersId],
        maxIterations: maxConvergence,
        do: [
          step<MigrationFlowContext>({
            id: testValidateId,
            run: async (c) => {
              const perUnitOnly = isPerUnitOnlyEpoch(c);
              if (isEpochSkipped(c.context) && !perUnitOnly) return { success: true };
              const hasPriorTestFix = c.getStepOutput<boolean>(testFixId) !== undefined;
              const validationTasks = getEpochTestValidationTasks(c.context);
              return runEpochValidation(
                c.context,
                {
                  label,
                  taskId: `${idPrefix}-test`,
                  runBuild: hasPriorTestFix || perUnitOnly,
                  runLint: hasPriorTestFix || perUnitOnly,
                  runTests: true,
                  tasks: validationTasks,
                  totalCompilationUnits,
                  fullWorkspace: fullWorkspaceValidation,
                  attestWorkspaceTest: await needsWorkspaceRegression(c.context),
                  ...computeLintCompletionContext(c.context, validationTasks),
                },
                c.signal,
              );
            },
          }),
          conditional<MigrationFlowContext>({
            id: testRecoveryId,
            dependsOn: [testValidateId],
            when: (c) => {
              if (isEpochSkipped(c.context) && !isPerUnitOnlyEpoch(c)) return false;
              const result = c.getStepOutput<EpochValidationResult>(testValidateId);
              return result?.success === false;
            },
            then: [step<MigrationFlowContext>({
              id: testFixId,
              run: async (c) => {
                if (isEpochSkipped(c.context) && !isPerUnitOnlyEpoch(c)) return true;
                const validation = c.getStepOutput<EpochValidationResult>(testValidateId);
                if (!validation) {
                  throw new Error(
                    `${label} test recovery triggered but no validation result found for step ${testValidateId}.`,
                  );
                }
                return recoverEpochValidationFailure(
                  c.context, e, getEpochTestValidationTasks(c.context), validation, c.signal,
                );
              },
            })],
          }),
        ],
        until: (c) => {
          if (isEpochSkipped(c.context) && !isPerUnitOnlyEpoch(c)) return true;
          const result = c.getStepOutput<EpochValidationResult>(testValidateId);
          return result?.success === true;
        },
      }));

      nodes.push(step<MigrationFlowContext>({
        id: testCheckId,
        dependsOn: [testConvergenceId],
        run: async (c) => {
          const perUnitOnly = isPerUnitOnlyEpoch(c);
          if (isEpochSkipped(c.context) && !perUnitOnly) return;
          const validationTasks = getEpochTestValidationTasks(c.context);
          let result = c.getStepOutput<EpochValidationResult>(testValidateId);
          if (result && !result.success && c.getStepOutput<boolean>(testFixId) === true) {
            result = await runEpochValidation(
              c.context,
              {
                label,
                taskId: `${idPrefix}-test`,
                runBuild: true,
                runLint: true,
                runTests: true,
                tasks: validationTasks,
                totalCompilationUnits,
                fullWorkspace: fullWorkspaceValidation,
                attestWorkspaceTest: await needsWorkspaceRegression(c.context),
                ...computeLintCompletionContext(c.context, validationTasks),
              },
              c.signal,
            );
          }
          if (result && !result.success) {
            const failureSummary = `${label} failed to converge after ${maxConvergenceLabel} iteration(s)`;
            if (
              c.context.config.pipeline.migration.onTaskExhaustion === 'quarantine' &&
              !c.signal.aborted &&
              !c.context.signal.aborted &&
              checkBudget(c.context)
            ) {
              await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix, {
                preserveFlowCheckpoint: true,
              });
              await quarantinePhase4Tasks(
                c.context,
                allEpochTasks,
                validationTasks.map(t => ({ taskId: t.id, summary: failureSummary })),
              );
              await rollbackMultiBatchEpochToBaseline(c.context, true);
              skippedEpochs.add(e);
              perUnitFinalizationSkipped = true;
              return;
            }
            await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix);
            await rollbackMultiBatchEpochToBaseline(c.context);
            await raiseTerminalExhaustion(c.context, {
              reasonCode: 'wave-convergence-exhausted',
              wave: e,
              check: 'epoch-validation',
              summary: failureSummary,
            });
          }
          return result;
        },
      }));
    }

    nodes.push(step<MigrationFlowContext>({
      id: commitId,
      dependsOn: [runTestsThisEpoch ? testCheckId : testWritersId],
      run: async (c) => {
        const perUnitOnly = isPerUnitOnlyEpoch(c);
        if (isEpochSkipped(c.context) && !perUnitOnly) return;
        const activeTasks = getActiveEpochTasks(c.context, epochTasks);
        if (activeTasks.length === 0 && !perUnitOnly) return;
        if (activeTasks.length === 0 && !(await c.context.targetChanges.has(targetChangeScope))) return;
        const activeTaskIds = activeTasks.map(t => t.id);

        const existingCompleted = new Set(c.context.checkpoint.getState().completedTasks);
        if (isReadyDag && !perUnitOnly) await requireEpochProofs(c.context, activeTasks);
        const alreadyFinalized = activeTaskIds.length > 0
          ? (activeTaskIds.every(id => existingCompleted.has(id))
            && !(await c.context.targetChanges.getJournalEntry(targetChangeScope)))
          : (!(await c.context.targetChanges.getJournalEntry(targetChangeScope))
            && c.context.checkpoint.hasCompletedExecution(makeEpochCompletionRef(c)));
        const unitVerifyCommands = c.context.config.oracle?.unitVerifyCommands;
        if (!alreadyFinalized && unitVerifyCommands && activeTasks.length > 0) {
          const prospectiveCompleted = new Set<string>([...existingCompleted, ...activeTaskIds]);
          const completingUnits = findCompletedCompilationUnits(
            allEpochTasks,
            activeTasks,
            prospectiveCompleted,
          );
          const milestoneUnits = completingUnits.filter(unitId => Boolean(unitVerifyCommands[unitId]));
          if (milestoneUnits.length > 0) {
            try {
              for (const unitId of milestoneUnits) {
                const unitTasks = allEpochTasks.filter(t => t.compilationUnit === unitId);
                await runUnitOracleVerifyWithRecovery(c.context, unitId, c.signal, {
                  tasks: unitTasks,
                  revalidateAfterFix: async () => {
                    const recheck = await runEpochValidation(
                      c.context,
                      {
                        label,
                        taskId: `${idPrefix}-unit-oracle-${unitId}`,
                        runBuild: true,
                        runLint: true,
                        runTests: true,
                        tasks: unitTasks,
                        totalCompilationUnits,
                        fullWorkspace: fullWorkspaceValidation,
                        ...computeLintCompletionContext(c.context, activeTasks, unitTasks),
                      },
                      c.signal,
                    );
                    if (!recheck.success) {
                      assertPhaseSuccess({
                        phase: PHASE.MIGRATION,
                        name: 'Iterative Migration',
                        success: false,
                        duration: 0,
                        outputPath: recheck.failure?.logPath,
                        error: `Unit "${unitId}" post-recovery ${recheck.failedLabel ?? 'validation'} failed: ${recheck.failure?.error ?? 'unknown'}`,
                        stderr: recheck.failure?.rawError,
                      });
                    }
                  },
                });
              }
            } catch (error) {
              if (isQuarantinablePhase4Error(c.context, error, c.signal)) {
                const summary = extractPhase4FailureSummary(error);
                await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix, {
                  preserveFlowCheckpoint: true,
                });
                await quarantinePhase4Tasks(
                  c.context,
                  allEpochTasks,
                  activeTasks.map(t => ({ taskId: t.id, summary })),
                );
                await rollbackMultiBatchEpochToBaseline(c.context, true);
                skippedEpochs.add(e);
                return;
              }
              await rollbackScopeCandidate(c.context, targetChangeScope, epochTaskIds, executionPrefix);
              await rollbackMultiBatchEpochToBaseline(c.context);
              throw error;
            }
          }
        }
        const plannedTargetFiles = [
          ...new Set(
            (activeTasks.length > 0 ? activeTasks : getCompletingPerUnitTasks(c.context))
              .flatMap(t => t.targetFiles),
          ),
        ];
        const cpBeforeCommit = c.context.checkpoint.getState();
        let epochSeal: EpochSeal | undefined;
        if (isReadyDag && !alreadyFinalized) {
          const open = cpBeforeCommit.openEpochRecovery;
          if (open) requireCleanReceiptLineage(open, new Set(cpBeforeCommit.quarantinedTasks?.map(q => q.taskId)));
          const integratedTreeOid = open?.integratedTreeOid ?? cpBeforeCommit.verifiedEpochAnchor?.treeOid;
          if (!integratedTreeOid) throw new Error(`Cannot certify ${label} without a durable integration base.`);
          const activeTaskIdSet = new Set(activeTaskIds);
          const maxSealRecoveryAttempts = Math.min(2, maxParityRetries);
          let sealRecoveryAttempts = 0;
          let sealWorkspaceTestTreeOid: string | undefined = open?.sealWorkspaceTestTreeOid;

          while (true) {
            const candidateTreeOid = await c.context.targetChanges.captureSnapshotTree();
            const reverifiedTaskIds: string[] = [];
            const proof = historicalProof(cpBeforeCommit, e, perUnitOnly ? integratedTreeOid : undefined);
            const changedAfterIntegration = candidateTreeOid !== integratedTreeOid;
            const postIntegrationDelta = changedAfterIntegration
              ? (await c.context.targetChanges.diffTrees(integratedTreeOid, candidateTreeOid)).allChanged
              : [];
            const semanticPostIntegrationDelta = changedAfterIntegration
              ? await filterSemanticChangedPaths(integratedTreeOid, candidateTreeOid, postIntegrationDelta, c.context.targetChanges)
              : [];
            const semanticProductionPostDelta = semanticPostIntegrationDelta.filter(
              p => !isExcludableUnownedTestPath(p, contractScope!, open, cpBeforeCommit.verifiedEpochAnchor),
            );
            const hasUnownedProductionPostDelta = semanticProductionPostDelta.some(
              p => contractScope!.hasUnownedPath([p]),
            );
            const pending = changedAfterIntegration && semanticProductionPostDelta.length > 0 ? proof.ids : proof.deferred;
            const toCheck = new Set<string>();
            const postIntegrationOnlyCheck = new Set<string>();
            const workspaceCovered: string[] = [];
            const gate = c.getStepOutput<EpochValidationResult>(testCheckId);
            const workspaceTestAttested = Boolean(
              (gate?.success && gate.workspaceTestTreeOid === candidateTreeOid) ||
              (sealWorkspaceTestTreeOid !== undefined && sealWorkspaceTestTreeOid === candidateTreeOid),
            );
            const inEpochDeltas = new Map<string, string[]>();
            const inEpochReceiptByTask = new Map<string, typeof open extends undefined ? never : NonNullable<typeof open>['receipts'][number]>();
            for (const taskId of activeTaskIds) {
              const receipt = open?.receipts.find(r => !r.stale && r.kind === 'task' && r.taskIds.includes(taskId));
              if (!receipt) continue;
              inEpochReceiptByTask.set(taskId, receipt);
              if (!changedAfterIntegration && receipt.validatedTreeOid === candidateTreeOid) continue;
              const task = taskById.get(taskId);
              if (!task) throw new RecoveryAnchorIntegrityError(`Missing task definition for ${taskId}.`);
              if (isStubsTask(task) || contractScope!.hasUnknownOwnership(taskId) || !receipt.validatedTreeOid) {
                toCheck.add(taskId);
                continue;
              }
              let preSealDirectOverlap = false;
              if (receipt.validatedTreeOid !== integratedTreeOid) {
                let preSealDelta = inEpochDeltas.get(receipt.validatedTreeOid);
                if (!preSealDelta) {
                  preSealDelta = (await c.context.targetChanges.diffTrees(receipt.validatedTreeOid, integratedTreeOid)).allChanged;
                  inEpochDeltas.set(receipt.validatedTreeOid, preSealDelta);
                }
                if (receipt.validationPaths && !touchesValidationInput(receipt.validationPaths, preSealDelta) && !changedAfterIntegration) {
                  continue;
                }
                preSealDirectOverlap =
                  contractScope!.ownsOrUsesFacade(taskId, preSealDelta) ||
                  touchesValidationInput(authoredChangedPaths(receipt), preSealDelta) ||
                  (receipt.validationPaths !== undefined && touchesValidationInput(receipt.validationPaths, preSealDelta));
              }
              const directPostOverlap =
                semanticProductionPostDelta.length > 0 &&
                (
                  contractScope!.ownsOrUsesFacade(taskId, semanticProductionPostDelta) ||
                  touchesValidationInput(authoredChangedPaths(receipt), semanticProductionPostDelta) ||
                  (receipt.validationPaths !== undefined && touchesValidationInput(receipt.validationPaths, semanticProductionPostDelta))
                );
              if (hasUnownedProductionPostDelta || directPostOverlap) {
                toCheck.add(taskId);
                if (!preSealDirectOverlap && (workspaceTestAttested || receipt.validatedTreeOid === integratedTreeOid)) {
                  postIntegrationOnlyCheck.add(taskId);
                }
                continue;
              }
              if (preSealDirectOverlap || !workspaceTestAttested) {
                toCheck.add(taskId);
              } else {
                workspaceCovered.push(taskId);
              }
            }
            let anchorTreeOidForSeal: string | undefined;
            let anchorDeltaForSeal: string[] | undefined;
            if (pending.length) {
              const anchor = cpBeforeCommit.verifiedEpochAnchor!;
              anchorTreeOidForSeal = anchor.treeOid;
              anchorDeltaForSeal = (await c.context.targetChanges.diffTrees(anchor.treeOid, candidateTreeOid)).allChanged;
              const semanticAnchorDelta = await filterSemanticChangedPaths(anchor.treeOid, candidateTreeOid, anchorDeltaForSeal, c.context.targetChanges);
              const preSealAnchorDelta = anchor.treeOid === integratedTreeOid
                ? []
                : (await c.context.targetChanges.diffTrees(anchor.treeOid, integratedTreeOid)).allChanged;
              const anchorDrift = analyzeReceiptDrift(open, anchor.treeOid, integratedTreeOid, preSealAnchorDelta, contractScope);
              const semanticPostSet = new Set(semanticProductionPostDelta);
              const wiringOnlyFromAnchor = new Set(
                anchorDrift.hasUnsafeDrift
                  ? []
                  : anchorDrift.wiringOnlyPaths.filter(p => !semanticPostSet.has(p)),
              );
              const hasUnownedProductionAnchorDelta = semanticAnchorDelta.some(
                p => !wiringOnlyFromAnchor.has(p) && contractScope!.hasUnownedPath([p]) && !isDedicatedTestPath(p),
              );
              const affected = contractScope!.affected(semanticAnchorDelta, anchor.validationInputs);
              const reusable = await reusableHistoricalInputs(anchor.validationInputs, candidateTreeOid, c.context.targetChanges);
              for (const id of pending) {
                const task = taskById.get(id);
                if (!task) throw new RecoveryAnchorIntegrityError(`Missing historical definition for ${id}.`);
                const anchorInputPaths = anchor.validationInputs?.[id]?.paths;
                const directAnchorOverlap =
                  contractScope!.ownsOrUsesFacade(id, semanticAnchorDelta) ||
                  (anchorInputPaths !== undefined && touchesValidationInput(anchorInputPaths, semanticAnchorDelta));
                if (
                  hasUnownedProductionAnchorDelta ||
                  hasUnownedProductionPostDelta ||
                  directAnchorOverlap ||
                  isStubsTask(task) ||
                  contractScope!.hasUnknownOwnership(id)
                ) {
                  toCheck.add(id);
                } else if (!affected.has(id) && (reusable.has(id) || candidateTreeOid === anchor.treeOid)) {
                  continue;
                } else if (workspaceTestAttested) {
                  workspaceCovered.push(id);
                } else {
                  toCheck.add(id);
                }
              }
            }
            const fullDeltaFromBase = new Map<string, string[]>();
            let restartSealCertification = false;
            for (const id of toCheck) {
              const task = taskById.get(id);
              let taskRegressionScope: PrivateParityRegressionScope | undefined;
              if (postIntegrationOnlyCheck.has(id) && changedAfterIntegration) {
                const postPaths = semanticProductionPostDelta.length > 0
                  ? semanticProductionPostDelta
                  : postIntegrationDelta;
                if (postPaths.length > 0) {
                  taskRegressionScope = {
                    reason: `Epoch ${e} seal revalidation for ${id} across post-integration changes`,
                    previousTreeOid: integratedTreeOid,
                    currentTreeOid: candidateTreeOid,
                    changedPaths: postPaths,
                  };
                }
              } else {
                const receipt = inEpochReceiptByTask.get(id);
                const lastVerifiedTree = receipt ? receipt.validatedTreeOid : anchorTreeOidForSeal;
                if (lastVerifiedTree && lastVerifiedTree !== candidateTreeOid) {
                  let fullChanged = lastVerifiedTree === anchorTreeOidForSeal && anchorDeltaForSeal
                    ? anchorDeltaForSeal
                    : fullDeltaFromBase.get(lastVerifiedTree);
                  if (!fullChanged) {
                    fullChanged = (await c.context.targetChanges.diffTrees(lastVerifiedTree, candidateTreeOid)).allChanged;
                    fullDeltaFromBase.set(lastVerifiedTree, fullChanged);
                  }
                  if (fullChanged.length > 0) {
                    taskRegressionScope = {
                      reason: `Epoch ${e} seal revalidation for ${id} across changes since last verified tree`,
                      previousTreeOid: lastVerifiedTree,
                      currentTreeOid: candidateTreeOid,
                      changedPaths: fullChanged,
                    };
                  }
                }
              }
              const parityOutcome = task
                ? await verifyTaskOnTreeDetailed(c.context, task, candidateTreeOid, c.signal, taskRegressionScope)
                : { passed: false, issues: [], error: `Missing task definition for ${id}` };
              if (!parityOutcome.passed) {
                const canRecoverSealParity = Boolean(
                  task &&
                  changedAfterIntegration &&
                  activeTaskIdSet.has(id) &&
                  !isStubsTask(task) &&
                  getQualityGateMode(c.context) === 'enforce' &&
                  !c.signal.aborted &&
                  !c.context.signal.aborted &&
                  sealRecoveryAttempts < maxSealRecoveryAttempts,
                );
                if (canRecoverSealParity && task) {
                  let recoveredAndValidated = false;
                  let lastValidationFailure: string | undefined;
                  while (
                    sealRecoveryAttempts < maxSealRecoveryAttempts &&
                    !c.signal.aborted &&
                    !c.context.signal.aborted
                  ) {
                    sealRecoveryAttempts++;
                    const attemptResult = await runSealParityRecoveryAttempt(c.context, task, c.signal, {
                      epoch: e,
                      attempt: sealRecoveryAttempts,
                      maxAttempts: maxSealRecoveryAttempts,
                      parityResult: parityOutcome,
                      validationFailure: lastValidationFailure,
                    });
                    if (!attemptResult.recovered) {
                      break;
                    }
                    const revalidationTasks = getEpochTestValidationTasks(c.context);
                    const revalidation = await runEpochValidation(
                      c.context,
                      {
                        label,
                        taskId: `${idPrefix}-seal-recovery-${sealRecoveryAttempts}`,
                        runBuild: true,
                        runLint: true,
                        runTests: runTestsThisEpoch,
                        tasks: revalidationTasks,
                        totalCompilationUnits,
                        fullWorkspace: fullWorkspaceValidation,
                        attestWorkspaceTest: runTestsThisEpoch && Boolean(c.context.config.target.testCommand),
                        ...computeLintCompletionContext(c.context, revalidationTasks),
                      },
                      c.signal,
                    );
                    if (!revalidation.success) {
                      lastValidationFailure = `${revalidation.failedLabel ?? 'validation'} failed: ${revalidation.failure?.error ?? 'unknown'}`;
                      c.context.logger.warn(
                        `${label} seal parity recovery attempt ${sealRecoveryAttempts}/${maxSealRecoveryAttempts} for ${id} failed revalidation (${lastValidationFailure})`,
                      );
                      continue;
                    }
                    const updatedCandidateTree = await c.context.targetChanges.captureSnapshotTree();
                    if (revalidation.workspaceTestTreeOid === updatedCandidateTree) {
                      sealWorkspaceTestTreeOid = updatedCandidateTree;
                      await c.context.checkpoint.recordSealWorkspaceTestAttestation(e, updatedCandidateTree);
                    } else {
                      sealWorkspaceTestTreeOid = undefined;
                      await c.context.checkpoint.recordSealWorkspaceTestAttestation(e, undefined);
                    }
                    for (const [cachedId, cachedEntry] of historicalParity.entries()) {
                      if (cachedEntry.tree !== updatedCandidateTree) {
                        historicalParity.delete(cachedId);
                      }
                    }
                    recoveredAndValidated = true;
                    break;
                  }
                  if (recoveredAndValidated) {
                    restartSealCertification = true;
                    break;
                  }
                }
                throw new Error(`Cannot certify ${label}: final candidate failed parity for ${id}. No publication was accepted. ` +
                  `Back up post-task edits, restore integrated tree ${integratedTreeOid} from the shadow store, then --resume.`);
              }
              reverifiedTaskIds.push(id);
            }
            if (restartSealCertification) {
              continue;
            }
            const stubContractChecks: NonNullable<EpochSeal['stubContractChecks']> = {};
            for (const id of new Set([...activeTaskIds, ...cpBeforeCommit.completedTasks])) {
              const stub = taskById.get(id);
              if (!stub || !isStubsTask(stub)) continue;
              const origin = stubOrigin(c.context, stub);
              if (!origin || !await verifyTaskOnTree(c.context, stub, candidateTreeOid, c.signal)) {
                throw new RecoveryAnchorIntegrityError(`Cannot certify ${label}: missing stub signature proof for ${id}.`);
              }
              stubContractChecks[id] = { originTreeOid: origin.originTreeOid, verifierSha256: origin.witness?.sha256 };
            }
            epochSeal = { epochIndex: e, planFingerprint: resolvePlanFingerprint(c.context), integratedTreeOid, candidateTreeOid, stubContractChecks,
              ...(workspaceCovered.length ? { workspaceRegression: { treeOid: candidateTreeOid, taskIds: workspaceCovered } } : {}),
              receipts: activeTaskIds.map(taskId => {
                const receipt = open?.receipts.find(r => !r.stale && r.kind === 'task' && r.taskIds.includes(taskId));
                if (!receipt) throw new Error(`Missing validated receipt for ${taskId} during ${label} seal.`);
                return { taskId, receiptId: receipt.receiptId };
              }), reverifiedTaskIds };
            break;
          }
        }
        const epochBaselineTreeOid = !perUnitOnly
          ? (cpBeforeCommit.openEpochRecovery?.epochBaselineTreeOid ?? (isMultiBatch ? cpBeforeCommit.epochBaselineTreeOid : undefined))
          : undefined;
        await finalizeEpochTransaction(
          c.context,
          targetChangeScope,
          e,
          activeTaskIds,
          async (accepted) => {
            const indexedFiles = resolveIndexedTargetFiles(
              c.context,
              accepted.changedPaths,
              plannedTargetFiles,
            );
            await updateTargetIndex(c.context, indexedFiles, `Target index update for epoch ${e}`);
            if (activeTasks.length > 0) {
              await completePhase4Tasks(c.context, activeTasks);
              const completedUnits = findCompletedCompilationUnits(
                allEpochTasks,
                activeTasks,
                new Set(c.context.checkpoint.getState().completedTasks),
              );
              if (completedUnits.length > 0) {
                await rebuildTargetIndexWithScip(
                  c.context,
                  `Target index SCIP rebuild after epoch ${e} completed unit(s) [${completedUnits.join(', ')}]`,
                );
              }
            }
            const journalAfterPublish = await c.context.targetChanges.getJournalEntry(targetChangeScope);
            const verifiedGitFp = await c.context.targetChanges.captureGitMetadataFingerprint({ logicalIndex: true });
            await c.context.checkpoint.recordVerifiedEpochAnchor({
              epochIndex: e,
              treeOid: accepted.candidateTree,
              gitFingerprint: verifiedGitFp,
              planFingerprint: resolvePlanFingerprint(c.context),
              ...(journalAfterPublish?.publication?.publishedCommitSha
                ? { publishedCommitSha: journalAfterPublish.publication.publishedCommitSha }
                : {}),
              recordedAt: new Date().toISOString(),
            });
          },
          {
            executionId: c.executionId,
            flowId: resolveCheckpointFlowId(c),
            ownerPhase: 4,
            subflowKey: 'phase-4',
          },
          { diffBaselineTree: epochBaselineTreeOid, epochSeal },
        );
        c.context.logger.event({ type: 'epoch-sync-released', epoch: e, duration: 0 });
        await c.context.progress.appendEpochLifecycle({ epoch: e, milestone: 'sync-released' });
      },
    }));
  }

  return defineFlow(SYNC_EPOCH_FLOW_ID, nodes);
}
