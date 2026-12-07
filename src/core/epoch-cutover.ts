import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { CompilationUnit, MigrationTask } from '../agents/types.js';
import type { MigrationConfig } from '../config/schema.js';
import {
  computeTopologicalLayers,
  stripSccInternalDependencies,
  topologicalSort,
} from '../execution/task-graph.js';
import { computeEpochs, SYNC_EPOCH_FLOW_ID } from '../flow/steps/phase4-sync-epoch.js';
import { splitTasksIntoSafeParallelBatches } from '../flow/steps/phase4-substeps.js';
import { fileExists, readJson } from '../util/fs.js';
import {
  computeEpochPlanFingerprint,
  stripSubflowSnapshotPrefixes,
  type CheckpointManager,
  type CheckpointState,
  type FrozenEpochPlanEntry,
} from './checkpoint.js';
import type { RuntimePaths } from './runtime-paths.js';
import type { TargetChangeSetManager } from './target-change-set.js';
import { epochPlanSettings, stubVerifierRegistrations, validateEpochMetadata } from './epoch-plan-settings.js';
import { nativeTaskGraphDigest } from './git-task-candidate.js';

export class UnsafeEpochCutoverError extends Error {
  constructor(
    public readonly blockingReasons: string[],
    public readonly remediationSteps: string[],
  ) {
    const details = blockingReasons.map(r => `  - ${r}`).join('\n');
    const remedies = remediationSteps.length > 0
      ? `\nHow to reach a clean boundary:\n${remediationSteps.map(r => `  - ${r}`).join('\n')}`
      : '';
    super(`Refusing unsafe Phase 4 epoch cutover:\n${details}${remedies}`);
    this.name = 'UnsafeEpochCutoverError';
  }
}

export interface EpochPlanComparisonStats {
  totalEpochs: number;
  preservedPrefixEpochs: number;
  suffixEpochs: number;
  /** Number of intra-epoch stages (parallel non-overlapping batches for staged; per-epoch DAG waves for ready-dag). */
  suffixStages: number;
  suffixTasks: number;
  scheduler: 'staged' | 'ready-dag';
  levelsPerSync: number;
  testEveryNEpochs: number;
  preferCompilationUnitClosure: boolean;
  respectCompilationUnitOrder: boolean;
  planFingerprint: string;
}

export interface EpochCutoverPreview {
  safe: boolean;
  applied: boolean;
  projectName: string;
  blockingReasons: string[];
  remediationSteps: string[];
  previousVersion: number;
  nextVersion: number;
  /** First epoch index eligible for suffix replanning (prefix 0..cutoverFromEpoch-1 preserved verbatim). */
  cutoverFromEpoch: number;
  preservedPrefix: FrozenEpochPlanEntry[];
  previousSuffix: FrozenEpochPlanEntry[];
  replannedSuffix: FrozenEpochPlanEntry[];
  joinedPlan: FrozenEpochPlanEntry[];
  before: EpochPlanComparisonStats;
  after: EpochPlanComparisonStats;
  legacyCheckpoint: boolean;
}

export interface EpochCutoverAppliedResult extends EpochCutoverPreview {
  applied: true;
  reconciledStrippedExecutionIds: number;
}

function estimateSuffixStages(
  entries: readonly FrozenEpochPlanEntry[],
  taskById: ReadonlyMap<string, MigrationTask>,
  scheduler: 'staged' | 'ready-dag',
): number {
  let stages = 0;
  for (const entry of entries) {
    const tasks = entry.taskIds
      .map(id => taskById.get(id))
      .filter((t): t is MigrationTask => Boolean(t));
    if (tasks.length === 0) continue;
    if (scheduler === 'ready-dag') {
      // In ready-dag mode, tasks execute inside a single concurrent Cadre DAG per epoch
      // (1 concurrent integration wave per epoch, bounded only by explicit predecessor edges).
      stages += 1;
    } else {
      const subLevels = computeTopologicalLayers(tasks, { missingDependencyPolicy: 'ignore' });
      const batches = subLevels.flatMap(level => splitTasksIntoSafeParallelBatches(level));
      stages += batches.length;
    }
  }
  return stages;
}

async function loadPhase4PlanningInputs(paths: RuntimePaths): Promise<{
  tasks: MigrationTask[];
  sccs: string[][];
  compilationUnits: CompilationUnit[];
}> {
  const mergedPlanPath = join(paths.artifactsPlanningDir, 'tasks-merged.json');
  if (!(await fileExists(mergedPlanPath))) {
    throw new Error(`Cannot preview/apply epoch cutover: ${mergedPlanPath} not found.`);
  }
  const rawTasks = await readJson<MigrationTask[]>(mergedPlanPath);
  const taskIdSet = new Set(rawTasks.map(t => t.id));
  const tasks = rawTasks.map(t => ({
    ...t,
    dependencies: t.dependencies.filter(dep => taskIdSet.has(dep)),
  }));

  const sccsPath = join(paths.artifactsPlanningDir, 'sccs.json');
  const sccs = (await fileExists(sccsPath)) ? await readJson<string[][]>(sccsPath) : [];

  const unitsPath = join(paths.artifactsPlanningDir, 'compilation-units.json');
  let compilationUnits: CompilationUnit[] = [];
  if (await fileExists(unitsPath)) {
    const parsed = await readJson<unknown>(unitsPath);
    if (Array.isArray(parsed)) {
      compilationUnits = parsed as CompilationUnit[];
    }
  }

  return { tasks, sccs, compilationUnits };
}

/**
 * Determine which epochs in `frozenPlan` have verified/started history and MUST
 * be preserved verbatim, and detect any open/in-progress epoch that blocks cutover.
 * Never infers task completion from files on disk.
 */
function classifyFrozenPlanBoundary(
  state: CheckpointState,
  frozenPlan: readonly FrozenEpochPlanEntry[],
): {
  preservedPrefixEnd: number;
  openEpochIndex?: number;
} {
  const completedTasks = new Set(state.completedTasks);
  const failedTasks = new Set(state.failedTasks.map(f => f.taskId));
  const phase4Snapshot = state.subflowCheckpoints?.['phase-4']?.snapshot;
  const completedExecIds = phase4Snapshot?.completedExecutionIds ?? [];
  const completedExecSet = new Set(completedExecIds);
  const flowId = phase4Snapshot?.flowId ?? SYNC_EPOCH_FLOW_ID;

  let preservedPrefixEnd = state.verifiedEpochAnchor?.epochIndex ?? -1;
  let openEpochIndex: number | undefined = state.openEpochRecovery?.epochIndex;

  for (const entry of frozenPlan) {
    const commitExecId = `${flowId}/epoch-${entry.index}-commit`;
    const epochPrefix = `${flowId}/epoch-${entry.index}-`;
    const isCommittedInFlow = completedExecSet.has(commitExecId);
    const hasAnyExecInFlow = completedExecIds.some(id => id.startsWith(epochPrefix));
    // Quarantine/blocked rows describe eligibility; they can propagate across
    // any number of untouched future epochs before their start nodes run.
    const hasTaskExecution = entry.taskIds.some(id => completedTasks.has(id) || failedTasks.has(id));
    if (isCommittedInFlow) {
      preservedPrefixEnd = Math.max(preservedPrefixEnd, entry.index);
    } else if (hasAnyExecInFlow || hasTaskExecution) {
      openEpochIndex ??= entry.index;
    }
  }

  return { preservedPrefixEnd, openEpochIndex };
}

function validateJoinedEpochPlan(options: {
  originalPlan: readonly FrozenEpochPlanEntry[];
  preservedPrefix: readonly FrozenEpochPlanEntry[];
  joinedPlan: readonly FrozenEpochPlanEntry[];
  dagTasks: readonly MigrationTask[];
}): string[] {
  const errors: string[] = [];
  const { originalPlan, preservedPrefix, joinedPlan, dagTasks } = options;

  // 1. Prefix must remain byte-for-byte identical
  for (let i = 0; i < preservedPrefix.length; i++) {
    const orig = originalPlan[i];
    const joined = joinedPlan[i];
    if (
      !orig ||
      !joined ||
      orig.index !== joined.index ||
      orig.taskIds.length !== joined.taskIds.length ||
      orig.taskIds.some((id, idx) => joined.taskIds[idx] !== id)
    ) {
      errors.push(`Preserved prefix epoch ${i} diverged from original frozen plan.`);
    }
  }

  // 2. Contiguous epoch indices 0..N-1
  for (let i = 0; i < joinedPlan.length; i++) {
    if (joinedPlan[i]!.index !== i) {
      errors.push(`Joined epoch plan has non-contiguous epoch index ${joinedPlan[i]!.index} at position ${i}.`);
    }
  }

  // 3. Every task in originalPlan scheduled EXACTLY ONCE
  const originalTaskIds = new Set(originalPlan.flatMap(e => e.taskIds));
  const seen = new Set<string>();
  const epochByTask = new Map<string, number>();
  for (const entry of joinedPlan) {
    for (const id of entry.taskIds) {
      if (seen.has(id)) {
        errors.push(`Task "${id}" is scheduled more than once in joined epoch plan.`);
      }
      seen.add(id);
      epochByTask.set(id, entry.index);
    }
  }
  for (const id of originalTaskIds) {
    if (!seen.has(id)) {
      errors.push(`Task "${id}" was dropped from joined epoch plan.`);
    }
  }
  for (const id of seen) {
    if (!originalTaskIds.has(id)) {
      errors.push(`Unexpected task "${id}" appeared in joined epoch plan.`);
    }
  }

  // 4. Every dependency edge (after SCC stripping) satisfies epoch(dep) <= epoch(task)
  for (const task of dagTasks) {
    const taskEpoch = epochByTask.get(task.id);
    if (taskEpoch === undefined) continue;
    for (const dep of task.dependencies) {
      const depEpoch = epochByTask.get(dep);
      if (depEpoch !== undefined && depEpoch > taskEpoch) {
        errors.push(
          `Dependency violation in joined plan: task "${task.id}" (epoch ${taskEpoch}) depends on "${dep}" (epoch ${depEpoch}).`,
        );
      }
    }
  }

  return errors;
}

/**
 * Strictly read-only preview of a safe suffix cutover/replan for Phase 4.
 * Never mutates checkpoint state, target files, or shadow-Git store.
 */
interface CutoverInputs {
  config: MigrationConfig;
  paths: RuntimePaths;
  checkpoint: CheckpointManager;
  targetChanges: TargetChangeSetManager;
}

export async function previewEpochCutover(options: CutoverInputs): Promise<EpochCutoverPreview> {
  return evaluateCutover(options, await options.checkpoint.inspectPrimary());
}

async function evaluateCutover(options: CutoverInputs, state: CheckpointState | undefined): Promise<EpochCutoverPreview> {
  const { config, paths, targetChanges } = options;
  if (!state) {
    throw new Error(`No checkpoint found for project "${config.projectName}"; nothing to cut over.`);
  }
  if (config.pipeline.migration.mode !== 'sync-epoch') {
    throw new Error(
      `Epoch cutover is only supported in pipeline.migration.mode="sync-epoch" (current: "${config.pipeline.migration.mode}").`,
    );
  }
  const frozenPlan = state.frozenEpochPlan;
  if (!frozenPlan || frozenPlan.length === 0) {
    throw new Error(
      'No frozen Phase 4 epoch plan exists in checkpoint yet; run Phase 4 first or start with desired settings.',
    );
  }

  const { tasks, sccs, compilationUnits } = await loadPhase4PlanningInputs(paths);
  const sccStripped = stripSccInternalDependencies(tasks, sccs);
  const sortedTasks = topologicalSort(sccStripped);
  const taskById = new Map(sortedTasks.map(t => [t.id, t]));

  const blockingReasons: string[] = [];
  const remediationSteps: string[] = [];
  const native = targetChanges.nativeGit;
  if (native && (!config.target.git.enabled || config.pipeline.migration.epochs.scheduler !== 'ready-dag')) {
    blockingReasons.push('A Git-native run cannot cut over to a non-ready-DAG scheduler or disable Git.');
  }
  if (native && await native.currentEpoch()) blockingReasons.push('The Git integration ref still has an open epoch; rewind or finish it before cutover.');
  const frozenIds = frozenPlan.flatMap(e => e.taskIds);
  if (frozenPlan.some((e, i) => e.index !== i || !e.taskIds.length) || frozenIds.length !== taskById.size ||
      new Set(frozenIds).size !== frozenIds.length || frozenIds.some(id => !taskById.has(id))) {
    blockingReasons.push('Original frozen epoch plan does not match the current task graph.');
  }

  // 1. No active or pending transaction journals
  try {
    const pending = await targetChanges.inspectPending();
    if (pending) {
      blockingReasons.push(`Pending target transaction journal present: ${pending.scopeId} (${pending.status}).`);
      remediationSteps.push('Run "aamf migrate -c <original-config> --resume=epoch --stop-at-boundary" to recover the WAL without dispatching the suffix.');
    }
  } catch (err) {
    blockingReasons.push(`Cannot inspect transaction journal: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    validateEpochMetadata(state, 'cutover');
    const id = state.migrationIdentity;
    if (native) await native.assertTaskGraph(nativeTaskGraphDigest(state.phase0Fingerprint, sortedTasks, compilationUnits));
    if (state.projectName !== config.projectName || !id || id.gitRunId !== native?.runId || id.sourcePath !== await realpath(config.source.path) ||
        id.targetOutputPath !== await realpath(native?.targetRoot ?? config.target.outputPath) || id.targetLanguage !== config.target.language ||
        id.executionMode !== config.pipeline.migration.mode) {
      blockingReasons.push('Migration identity does not prove the configured source and target.');
    }
  } catch (err) {
    blockingReasons.push(err instanceof Error ? err.message : String(err));
  }

  // 2. Must be at a clean verified/released boundary (no open epoch)
  const { preservedPrefixEnd, openEpochIndex } = classifyFrozenPlanBoundary(state, frozenPlan);
  if (openEpochIndex !== undefined || state.openEpochRecovery || state.acceptedWorkingTreeOid || state.epochBaselineTreeOid) {
    const openLabel = openEpochIndex !== undefined ? `epoch ${openEpochIndex}` : 'an open epoch';
    blockingReasons.push(`Mid-epoch state detected (${openLabel} is open/unverified); cutover is only allowed at a verified/released epoch boundary.`);
    remediationSteps.push(
      'Abandon only the open epoch with "aamf migrate -c <original-config> --resume=epoch --stop-at-boundary", then preview the new config.',
    );
  }

  // 3. No staged user edits and verified tree integrity
  if (await targetChanges.hasStagedGitChanges()) {
    blockingReasons.push('Target Git repository has staged changes; refusing cutover to protect user edits.');
    remediationSteps.push('Unstage or commit manual edits in target.outputPath before applying cutover.');
  }
  if (state.verifiedEpochAnchor) {
    const anchor = state.verifiedEpochAnchor;
    if (anchor.planFingerprint !== computeEpochPlanFingerprint(frozenPlan) ||
        !Number.isInteger(anchor.epochIndex) || anchor.epochIndex < -1 || anchor.epochIndex >= frozenPlan.length ||
        preservedPrefixEnd !== anchor.epochIndex) {
      blockingReasons.push('Verified boundary or anchor fingerprint disagrees with frozen plan and checkpoint history.');
    }
    const snapshot = state.subflowCheckpoints?.['phase-4']?.snapshot;
    for (const epoch of frozenPlan.filter(e => e.index <= anchor.epochIndex)) {
      const finalized = epoch.taskIds.every(id => state.completedTasks.includes(id) || state.quarantinedTasks?.some(q => q.taskId === id));
      if (!finalized || !snapshot?.completedExecutionIds.includes(`${snapshot.flowId}/epoch-${epoch.index}-commit`)) {
        blockingReasons.push(`Epoch ${epoch.index} lacks matching durable completion evidence at the verified boundary.`);
      }
    }
    if (!anchor.gitFingerprint || (anchor.publishedCommitSha && anchor.gitFingerprint.headSha !== anchor.publishedCommitSha)) {
      blockingReasons.push('Verified anchor has no matching target Git identity.');
    } else {
      try { await targetChanges.assertReleasedGitMetadata('cutover boundary', anchor.gitFingerprint); }
      catch (err) { blockingReasons.push(err instanceof Error ? err.message : String(err)); }
    }
    if (!(await targetChanges.hasTreeObject(anchor.treeOid))) {
      blockingReasons.push(`Verified epoch anchor shadow-Git tree ${anchor.treeOid} is missing or corrupt.`);
    } else if (!(native ? (await native.verified()).tree === anchor.treeOid : await targetChanges.matchesSnapshotTree(anchor.treeOid))) {
      blockingReasons.push(`Target working tree does not match verified epoch anchor (${anchor.treeOid.slice(0, 12)}).`);
      remediationSteps.push('Restore or reconcile unexpected working-tree edits before applying cutover.');
    }
  } else blockingReasons.push('No verified target tree/Git boundary proof; a legacy task list is not a recovery anchor.');

  const cutoverFromEpoch = preservedPrefixEnd + 1;
  const preservedPrefix = frozenPlan
    .filter(e => e.index <= preservedPrefixEnd)
    .map(e => ({ index: e.index, levels: [...e.levels], taskIds: [...e.taskIds] }));
  const previousSuffix = frozenPlan
    .filter(e => e.index >= cutoverFromEpoch)
    .map(e => ({ index: e.index, levels: [...e.levels], taskIds: [...e.taskIds] }));

  const suffixTaskIdSet = new Set(previousSuffix.flatMap(e => e.taskIds));
  const previousVerifiers = new Map(Object.entries(state.frozenEpochPlanMetadata?.stubVerifierRegistrationsV1 ?? {}));
  const nextVerifiers = new Map(Object.entries(stubVerifierRegistrations(config)));
  for (const id of new Set([...previousVerifiers.keys(), ...nextVerifiers.keys()])) {
    if (!suffixTaskIdSet.has(id) && previousVerifiers.get(id) !== nextVerifiers.get(id)) {
      blockingReasons.push(`Cannot change the stub verifier for ${id} outside the untouched suffix; preserve its frozen registration.`);
    }
  }
  const suffixTasks = sortedTasks.filter(t => suffixTaskIdSet.has(t.id));

  const targetSettings = epochPlanSettings(config);
  const previousSettings = state.frozenEpochPlanMetadata?.semanticSettings ?? { ...targetSettings, scheduler: 'staged' as const };

  const prefixMaxLevel = preservedPrefix.reduce(
    (max, e) => Math.max(max, ...e.levels),
    -1,
  );
  const levelOffset = prefixMaxLevel + 1;

  const replannedRaw = suffixTasks.length > 0
    ? computeEpochs(
        suffixTasks,
        targetSettings.levelsPerSync,
        targetSettings.preferCompilationUnitClosure,
        compilationUnits,
        targetSettings.respectCompilationUnitOrder,
      )
    : [];

  const replannedSuffix: FrozenEpochPlanEntry[] = replannedRaw.map((ep, idx) => ({
    index: cutoverFromEpoch + idx,
    levels: ep.levels.map(lvl => lvl + levelOffset),
    taskIds: ep.tasks.map(t => t.id),
  }));

  const joinedPlan: FrozenEpochPlanEntry[] = [...preservedPrefix, ...replannedSuffix];
  const validationErrors = validateJoinedEpochPlan({
    originalPlan: frozenPlan,
    preservedPrefix,
    joinedPlan,
    dagTasks: sortedTasks,
  });
  for (const err of validationErrors) {
    blockingReasons.push(err);
  }

  const prevFp = computeEpochPlanFingerprint(frozenPlan);
  const nextFp = computeEpochPlanFingerprint(joinedPlan);
  const previousVersion = state.frozenEpochPlanMetadata?.version ?? 1;

  const before: EpochPlanComparisonStats = {
    totalEpochs: frozenPlan.length,
    preservedPrefixEpochs: preservedPrefix.length,
    suffixEpochs: previousSuffix.length,
    suffixStages: estimateSuffixStages(previousSuffix, taskById, previousSettings.scheduler),
    suffixTasks: suffixTasks.length,
    ...previousSettings,
    planFingerprint: prevFp,
  };

  const after: EpochPlanComparisonStats = {
    totalEpochs: joinedPlan.length,
    preservedPrefixEpochs: preservedPrefix.length,
    suffixEpochs: replannedSuffix.length,
    suffixStages: estimateSuffixStages(replannedSuffix, taskById, targetSettings.scheduler),
    suffixTasks: suffixTasks.length,
    ...targetSettings,
    planFingerprint: nextFp,
  };

  return {
    safe: blockingReasons.length === 0,
    applied: false,
    projectName: config.projectName,
    blockingReasons,
    remediationSteps,
    previousVersion,
    nextVersion: previousVersion + 1,
    cutoverFromEpoch,
    preservedPrefix,
    previousSuffix,
    replannedSuffix,
    joinedPlan,
    before,
    after,
    legacyCheckpoint: !state.verifiedEpochAnchor || !state.frozenEpochPlanMetadata,
  };
}

/**
 * Explicitly apply a validated suffix cutover/replan atomically to `checkpoint.json`.
 * Caller MUST hold both run and target locks before calling.
 */
export async function applyEpochCutover(options: CutoverInputs): Promise<EpochCutoverAppliedResult> {
  const state = await options.checkpoint.inspectPrimary();
  const preview = await evaluateCutover(options, state);
  if (!preview.safe || !state) {
    throw new UnsafeEpochCutoverError(preview.blockingReasons, preview.remediationSteps);
  }

  const oldMetadata = validateEpochMetadata(state, 'cutover');
  const targetSettings = epochPlanSettings(options.config);
  const now = new Date().toISOString();

  // Reconcile native Cadre Phase 4 subflow snapshot: strip any node IDs for epochs >= cutoverFromEpoch
  // while preserving all verified prefix epochs 0..cutoverFromEpoch-1 verbatim.
  let strippedCount = 0;
  const phase4Rec = state.subflowCheckpoints?.['phase-4'];
  if (phase4Rec && preview.previousSuffix.length > 0) {
    const flowId = phase4Rec.snapshot.flowId;
    const suffixPrefixes = preview.previousSuffix.map(e => `${flowId}/epoch-${e.index}-`);
    const beforeCount = phase4Rec.snapshot.completedExecutionIds.length;
    phase4Rec.snapshot = stripSubflowSnapshotPrefixes(phase4Rec.snapshot, suffixPrefixes);
    strippedCount = Math.max(0, beforeCount - phase4Rec.snapshot.completedExecutionIds.length);
  }

  state.frozenEpochPlan = preview.joinedPlan.map(e => ({
    index: e.index,
    levels: [...e.levels],
    taskIds: [...e.taskIds],
  }));
  state.frozenEpochPlanMetadata = {
    version: preview.nextVersion,
    planFingerprint: preview.after.planFingerprint,
    semanticSettings: targetSettings,
    stubVerifierRegistrationsV1: stubVerifierRegistrations(options.config),
    prefixSettings: preview.preservedPrefix.map(e => oldMetadata.prefixSettings?.[e.index] ?? oldMetadata.semanticSettings),
    cutoverFromEpoch: preview.cutoverFromEpoch,
    updatedAt: now,
  };
  if (state.verifiedEpochAnchor) {
    state.verifiedEpochAnchor = {
      ...state.verifiedEpochAnchor,
      planFingerprint: preview.after.planFingerprint,
    };
  }

  // Durable atomic replacement
  await options.checkpoint.save(state);

  return {
    ...preview,
    applied: true,
    reconciledStrippedExecutionIds: strippedCount,
  };
}

/** Format a human-readable operator report for preview or applied cutover. */
export function formatEpochCutoverReport(result: EpochCutoverPreview): string {
  const lines: string[] = [];
  lines.push(`Phase 4 Epoch Cutover — ${result.projectName}`);
  lines.push(`Mode: ${result.applied ? 'APPLIED' : 'PREVIEW (read-only)'}`);
  lines.push(`Safety: ${result.safe ? 'SAFE (verified boundary)' : 'BLOCKED (unsafe boundary)'}`);
  if (result.legacyCheckpoint) {
    lines.push('Checkpoint Origin: Legacy frozen run (incomplete boundary or execution settings; no file-based inference)');
  }
  lines.push(`Plan Version: v${result.previousVersion} -> v${result.nextVersion}`);
  lines.push(`Preserved Verified Prefix: ${result.preservedPrefix.length} epoch(s) (0..${result.cutoverFromEpoch - 1})`);
  lines.push(`Untouched Suffix Scope: ${result.before.suffixTasks} task(s) starting at epoch ${result.cutoverFromEpoch}`);
  lines.push('');
  lines.push('Suffix Comparison (same remaining task set):');
  lines.push(
    `  Before: scheduler=${result.before.scheduler}, levelsPerSync=${result.before.levelsPerSync}, ` +
    `testEvery=${result.before.testEveryNEpochs} -> ${result.before.suffixEpochs} suffix epoch(s), ` +
    `${result.before.suffixStages} estimated stage(s) (${result.before.totalEpochs} total epochs)`,
  );
  lines.push(
    `  After:  scheduler=${result.after.scheduler}, levelsPerSync=${result.after.levelsPerSync}, ` +
    `testEvery=${result.after.testEveryNEpochs} -> ${result.after.suffixEpochs} suffix epoch(s), ` +
    `${result.after.suffixStages} estimated stage(s) (${result.after.totalEpochs} total epochs)`,
  );

  if (result.blockingReasons.length > 0) {
    lines.push('');
    lines.push('Blocking Reasons:');
    for (const reason of result.blockingReasons) {
      lines.push(`  - ${reason}`);
    }
  }
  if (result.remediationSteps.length > 0) {
    lines.push('');
    lines.push('How to reach a clean boundary:');
    for (const step of result.remediationSteps) {
      lines.push(`  - ${step}`);
    }
  }
  return lines.join('\n') + '\n';
}
