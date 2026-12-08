import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { atomicWrite, ensureDir, fileExists, readJson } from '../util/fs.js';
import { Logger } from '../logging/logger.js';
import { invalidateFlowSnapshot, type FlowCheckpointSnapshot } from '@cadre-dev/framework/flow';
import type { QuarantinedTaskRecord, TerminalReasonCode } from '../agents/types.js';
import type { OwnershipBlocker } from '../agents/scenarios/common.js';
import {
  MAX_PHASE,
  MIGRATION_FLOW_ID,
  PHASE_BOUNDARY_NODE_IDS,
  nodeIdToPhase as defaultNodeIdToPhase,
} from '../flow/phase-registry.js';
import type { TargetGitFingerprint, TransactionCompletionRef } from './target-change-set.js';
import type { StubContract } from './stub-contract.js';
import type { EpochPlanSemanticSettings } from './epoch-plan-settings.js';
export type { EpochPlanSemanticSettings } from './epoch-plan-settings.js';

export interface MigrationIdentity {
  sourcePath: string;
  targetOutputPath: string;
  targetLanguage: string;
  executionMode: string;
  gitRunId?: string;
}

export class CheckpointCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointCorruptionError';
  }
}

export class MigrationIdentityMismatchError extends Error {
  constructor(public readonly mismatches: string[]) {
    super(
      `Cannot resume migration: checkpoint identity does not match the current configuration (${mismatches.join('; ')}). ` +
      'Point to the original source/target configuration or start a fresh run with resume=false.',
    );
    this.name = 'MigrationIdentityMismatchError';
  }
}

export interface TerminalExhaustionState {
  reasonCode: TerminalReasonCode;
  wave?: number;
  taskId?: string;
  check?: string;
  summary?: string;
}

export type SerialisableFlowSnapshot = FlowCheckpointSnapshot<Record<string, unknown>>;

/** Persisted native Cadre snapshot for a dynamic subflow (Phases 4, 5, 6, 7). */
export interface SubflowCheckpointRecord {
  ownerPhase: number;
  snapshot: SerialisableFlowSnapshot;
}

export interface WaivedParityIssue {
  fingerprint: string;
  severity: 'critical' | 'major';
  description: string;
  sourceLocation: string;
  rationale?: string;
  waivedAt: string;
}

/** Parity result data extracted from parity-verifier aamf-json output. */
export interface ParityResultData {
  ownershipBlocker?: OwnershipBlocker;
  status?: 'completed' | 'failed' | 'needs-review';
  parity: 'pass' | 'partial' | 'fail';
  issues: Array<{
    severity: 'critical' | 'major' | 'minor';
    description: string;
    details: string;
    sourceLocation: string;
    targetLocation?: string;
    suggestedFix?: string;
  }>;
  /** True when a parity-failure-resolver adjudicated remaining blocking findings as out-of-scope under an allowed waiver policy. */
  scopeReduced?: boolean;
  /** Durable audit trail of blocking findings previously waived via scopeReduced so subsequent rechecks do not relitigate them. */
  waivedIssues?: WaivedParityIssue[];
}

export interface CheckpointFailedTask {
  taskId: string;
  attempts: number;
  lastError: string;
  recoveryAttempted: boolean;
}

/** Versioned metadata for `frozenEpochPlan` (tracks semantic settings and suffix cutovers). */
export interface FrozenEpochPlanMetadata {
  version: number;
  planFingerprint: string;
  semanticSettings: EpochPlanSemanticSettings;
  /** Serialized once for the joined plan; prefix registrations cannot be changed by a suffix cutover. */
  stubVerifierRegistrationsV1: Record<string, string>;
  prefixSettings?: EpochPlanSemanticSettings[];
  cutoverFromEpoch?: number;
  updatedAt: string;
}

export interface FrozenEpochPlanEntry {
  index: number;
  levels: number[];
  taskIds: string[];
}

export type ResumeMode = 'integrated' | 'epoch';

/** Durable receipt for a provably integrated unit (batch or task) inside an open epoch. */
export interface IntegratedReceipt {
  /** Authoritative private integration commit when using the target Git object store. */
  gitCommit?: string;
  stubContract?: StubContract;
  /** Unique receipt ID (e.g. batch scopeId or task integration ID). */
  receiptId: string;
  /** Kind of integrated unit ('batch' in staged mode; 'task' in isolated/ready-dag mode). */
  kind: 'batch' | 'task' | 'repair';
  /** Epoch index this receipt belongs to. */
  epochIndex: number;
  /** Plan fingerprint tying this receipt to the frozen epoch plan. */
  planFingerprint: string;
  /** Shadow-Git tree OID before this receipt was applied. */
  baseTreeOid: string;
  /** Shadow-Git tree OID after this receipt was integrated. */
  integratedTreeOid: string;
  /** Managed paths changed by this receipt (relative to targetRoot). */
  changedPaths: string[];
  /** Subset of changedPaths modified solely by deterministic runtime module wiring. */
  wiringPaths?: string[];
  /** Undefined means the verifier's target reads were unbounded, not an empty read set. */
  validationPaths?: string[];
  /** Most recent exact tree on which this task was reverified. */
  validatedTreeOid?: string;
  /** Task IDs provably integrated by this receipt (NOT yet completedTasks). */
  taskIds: string[];
  /** Native Cadre execution refs provably satisfied by this receipt. */
  executionRefs: TransactionCompletionRef[];
  /** Optional batch index for staged multi-batch epochs. */
  batchIndex?: number;
  /** ISO timestamp when receipt was durably recorded. */
  recordedAt: string;
  /** True when a subsequent broad/shared exclusive repair invalidated this receipt and requires recheck. */
  stale?: boolean;
  /** ID of the exclusive repair that marked this receipt stale. */
  invalidatedByRepairId?: string;
}

/** Pinned verified epoch baseline anchor (Phase 4 entry = epochIndex -1, or last verified epoch >= 0). */
export interface VerifiedEpochAnchor {
  stubContracts?: Record<string, StubContract>;
  /** Complete, observed validation inputs only; absent entries have unknown reads. */
  validationInputs?: Record<string, { treeOid: string; paths: string[] }>;
  /** -1 = Phase 4 entry before epoch 0; >= 0 = last fully verified and finalized epoch index. */
  epochIndex: number;
  /** Shadow-Git tree OID at this verified boundary. */
  treeOid: string;
  /** Target Git metadata fingerprint at this verified boundary. */
  gitFingerprint?: TargetGitFingerprint;
  /** Plan fingerprint tying this anchor to the frozen epoch plan. */
  planFingerprint: string;
  /** Published Git commit SHA if publication ran for this epoch. */
  publishedCommitSha?: string;
  recordedAt: string;
}

/** Durable integrated state for the currently open (unverified, unpublished) Phase 4 epoch. */
export interface OpenEpochRecoveryState {
  gitGeneration?: string;
  gitIntegratedCommit?: string;
  historicalValidation?: { treeOid: string; taskIds: string[]; deferredTaskIds?: string[] };
  rewindPending?: boolean;
  rewindOperationId?: string;
  eligibilityAtStart?: {
    quarantined: QuarantinedTaskRecord[];
    blocked: string[];
    failed: CheckpointFailedTask[];
  };
  /** Currently open epoch index. */
  epochIndex: number;
  /** Plan fingerprint tying this open epoch state to the frozen epoch plan. */
  planFingerprint: string;
  /** Shadow-Git tree OID captured at the start of this open epoch. */
  epochBaselineTreeOid: string;
  /** Shadow-Git tree OID of the latest durably integrated state in this open epoch. */
  integratedTreeOid: string;
  /** Target Git metadata fingerprint at the open epoch baseline. */
  gitFingerprint?: TargetGitFingerprint;
  /** Durable receipts of provably integrated batches/tasks in this open epoch (set-based, not numeric prefix). */
  receipts: IntegratedReceipt[];
  /** Deduplicated set of task IDs provably integrated in this open epoch (NOT completedTasks). */
  integratedTaskIds: string[];
  /** Tree OID attested by workspace test revalidation during bounded seal parity recovery inside epoch-N-commit. */
  sealWorkspaceTestTreeOid?: string;
  updatedAt: string;
}

/** Compute a deterministic SHA-256 fingerprint of the frozen epoch plan. */
export function computeEpochPlanFingerprint(plan: readonly FrozenEpochPlanEntry[]): string {
  const canonical = plan.map(entry => ({
    index: entry.index,
    levels: [...entry.levels],
    taskIds: [...entry.taskIds],
  }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Persisted checkpoint state stored in `state/checkpoint.json`.
 *
 * Native Cadre flow snapshots (`__flowCheckpoint` and `subflowCheckpoints`)
 * are the sole execution-state authority. This record also holds non-execution
 * accounting (token usage, durations, metrics offset, failed/blocked history,
 * Phase 0 fingerprint, and in-flight parity results).
 */
export interface CheckpointState {
  projectName: string;
  version: number;
  currentTask: string | null;
  completedTasks: string[];
  failedTasks: CheckpointFailedTask[];
  blockedTasks: string[];
  /** Tasks quarantined under `pipeline.migration.onTaskExhaustion = 'quarantine'`. */
  quarantinedTasks?: QuarantinedTaskRecord[];
  phaseOutputs: Record<number, string>;
  tokenUsage: {
    total: number;
    byPhase: Record<number, number>;
    byAgent: Record<string, number>;
  };
  startedAt: string;
  lastCheckpoint: string;
  resumeCount: number;
  cumulativeDurationMs: number;
  completedTaskDurationsMs: number[];
  metricsCount: number;
  phase0Fingerprint?: string;
  migrationIdentity?: MigrationIdentity;
  terminalExhaustion?: TerminalExhaustionState;
  parityResults?: Record<string, ParityResultData>;
  /** Durable cross-epoch audit trail of `scopeReduced` parity waivers keyed by taskId. */
  parityWaivers?: Record<string, WaivedParityIssue[]>;
  /** Top-level Cadre flow checkpoint snapshot. */
  __flowCheckpoint?: SerialisableFlowSnapshot;
  /** Native Cadre checkpoints for dynamic subflows keyed by stable scope key. */
  subflowCheckpoints?: Record<string, SubflowCheckpointRecord>;
  /** Earliest phase whose executable snapshot must remain invalidated until next load. */
  invalidatedFromPhase?: number;
  /** Per-subflow execution prefixes invalidated by scoped rollbacks, stripped during Cadre unwinding saves. */
  invalidatedSubflowPrefixes?: Record<string, string[]>;
  /** Frozen Phase 4 sync-epoch plan persisted on first build so resume preserves epoch numbering. */
  frozenEpochPlan?: FrozenEpochPlanEntry[];
  /** Versioned metadata and semantic settings for `frozenEpochPlan`. */
  frozenEpochPlanMetadata?: FrozenEpochPlanMetadata;
  /** Shadow-Git working tree OID of the last accepted mid-epoch batch (for clean-tree resume checks). */
  acceptedWorkingTreeOid?: string;
  /** Shadow-Git working tree OID captured at the start of a multi-batch epoch (for full epoch Git diff at commit). */
  epochBaselineTreeOid?: string;
  /** Pinned verified Phase 4 epoch baseline (Phase 4 entry before epoch 0, or last finalized epoch). */
  verifiedEpochAnchor?: VerifiedEpochAnchor;
  /** Durable integrated anchor and receipts for the currently open Phase 4 epoch. */
  openEpochRecovery?: OpenEpochRecoveryState;
}

const CHECKPOINT_VERSION = 2;

// ─── Native Snapshot Derivation Helpers ──────────────────────────────────────

export function isFlowCheckpointSnapshot(value: unknown): value is SerialisableFlowSnapshot {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.flowId === 'string' && Array.isArray(candidate.completedExecutionIds);
}

function completedTopLevelNodes(snapshot: SerialisableFlowSnapshot): Set<string> {
  const prefix = `${snapshot.flowId}/`;
  return new Set(
    snapshot.completedExecutionIds
      .filter((id): id is string => typeof id === 'string' && id.startsWith(prefix))
      .map(id => id.slice(prefix.length)),
  );
}

/** Derive sorted completed phase numbers (0–8) from the top-level native Cadre snapshot. */
export function deriveCompletedPhases(flowCheckpoint: unknown): number[] {
  if (!isFlowCheckpointSnapshot(flowCheckpoint)) return [];
  const completedNodes = completedTopLevelNodes(flowCheckpoint);
  const phases: number[] = [];
  for (let phase = 0; phase < PHASE_BOUNDARY_NODE_IDS.length; phase++) {
    if (completedNodes.has(PHASE_BOUNDARY_NODE_IDS[phase]!)) {
      phases.push(phase);
    }
  }
  return phases;
}

/** Derive the next phase pointer from the top-level native Cadre snapshot. */
export function deriveCurrentPhase(flowCheckpoint: unknown): number {
  const completed = deriveCompletedPhases(flowCheckpoint);
  if (completed.length === 0) return 0;
  return completed[completed.length - 1]! + 1;
}

/**
 * Derive Cadre's full checkpoint flowId (`state.checkpointId`) for a live
 * execution context. Inside nested subflows, `flowCtx.flowId` is the short
 * child flow ID (e.g. `phase-4-sync-epoch`), while Cadre checkpoints under
 * `[...executionPathPrefix, flow.id].join('/')`.
 */
export function resolveCheckpointFlowId(
  flowCtx: { flowId: string; executionPath: readonly string[] },
): string {
  const idx = flowCtx.executionPath.lastIndexOf(flowCtx.flowId);
  if (idx >= 0) {
    return flowCtx.executionPath.slice(0, idx + 1).join('/');
  }
  return flowCtx.flowId;
}

function matchesSnapshotFlowId(snapshotFlowId: string, refFlowId: string): boolean {
  return snapshotFlowId === refFlowId || snapshotFlowId.endsWith(`/${refFlowId}`);
}

function normalizeExecutionIdForSnapshot(
  snapshotFlowId: string,
  refFlowId: string,
  executionId: string,
): string {
  if (snapshotFlowId !== refFlowId && executionId.startsWith(`${refFlowId}/`)) {
    return `${snapshotFlowId}${executionId.slice(refFlowId.length)}`;
  }
  return executionId;
}

/** Return whether a Cadre execution/output key matches an invalidated execution prefix. */
export function matchesExecutionPrefix(id: string, prefix: string): boolean {
  if (prefix.endsWith('/') || prefix.endsWith('-')) {
    return id.startsWith(prefix) || id.includes(`/${prefix}`);
  }
  return (
    id === prefix ||
    id.startsWith(`${prefix}/`) ||
    id.endsWith(`/${prefix}`) ||
    id.includes(`/${prefix}/`)
  );
}

function deriveRelativePrefixesForSnapshot(
  snapshotFlowId: string,
  prefixes: readonly string[],
): string[] {
  const relative: string[] = [];
  for (const prefix of prefixes) {
    const slashIdx = prefix.indexOf('/');
    if (slashIdx > 0) {
      const leading = prefix.slice(0, slashIdx);
      if (matchesSnapshotFlowId(snapshotFlowId, leading)) {
        const rest = prefix.slice(slashIdx + 1);
        if (rest.length > 0) relative.push(rest);
        continue;
      }
    }
    if (snapshotFlowId && prefix.startsWith(`${snapshotFlowId}/`)) {
      const rest = prefix.slice(snapshotFlowId.length + 1);
      if (rest.length > 0) relative.push(rest);
    }
  }
  return relative;
}

/**
 * Strip all execution IDs, execution outputs, and step outputs matching any
 * recorded invalidated prefix from a subflow snapshot, preserving all other
 * (previously committed) epochs/batches.
 */
export function stripSubflowSnapshotPrefixes(
  snapshot: SerialisableFlowSnapshot,
  prefixes: readonly string[],
): SerialisableFlowSnapshot {
  if (prefixes.length === 0) return snapshot;
  const matchesAny = (id: string) => prefixes.some(p => matchesExecutionPrefix(id, p));
  const relativePrefixes = deriveRelativePrefixesForSnapshot(snapshot.flowId, prefixes);
  const matchesRelativeOrFull = (key: string) =>
    matchesAny(key) || relativePrefixes.some(p => matchesExecutionPrefix(key, p));

  const removedExecutionIds: string[] = [];
  const completedExecutionIds: string[] = [];
  for (const id of snapshot.completedExecutionIds) {
    if (matchesAny(id)) {
      removedExecutionIds.push(id);
    } else {
      completedExecutionIds.push(id);
    }
  }

  const executionOutputs: Record<string, unknown> = {};
  if (snapshot.executionOutputs) {
    for (const [key, value] of Object.entries(snapshot.executionOutputs)) {
      if (matchesAny(key)) {
        removedExecutionIds.push(key);
      } else {
        executionOutputs[key] = value;
      }
    }
  }

  const outputs: Record<string, unknown> = {};
  if (snapshot.outputs) {
    for (const [key, value] of Object.entries(snapshot.outputs)) {
      if (matchesRelativeOrFull(key)) continue;
      const ownedByRemoved = removedExecutionIds.some(id => id === key || id.endsWith(`/${key}`));
      if (ownedByRemoved) {
        const ownedBySurviving = completedExecutionIds.some(id => id === key || id.endsWith(`/${key}`));
        if (!ownedBySurviving) continue;
      }
      outputs[key] = value;
    }
  }
  return {
    ...snapshot,
    status: snapshot.status === 'failed' ? 'running' : snapshot.status,
    error: snapshot.status === 'failed' ? undefined : snapshot.error,
    completedExecutionIds,
    outputs,
    executionOutputs,
  };
}

function toPersistedState(state: CheckpointState): CheckpointState {
  const persisted: CheckpointState = {
    projectName: state.projectName,
    version: state.version,
    currentTask: state.currentTask,
    completedTasks: state.completedTasks,
    failedTasks: state.failedTasks,
    blockedTasks: state.blockedTasks,
    phaseOutputs: state.phaseOutputs,
    tokenUsage: state.tokenUsage,
    startedAt: state.startedAt,
    lastCheckpoint: state.lastCheckpoint,
    resumeCount: state.resumeCount,
    cumulativeDurationMs: state.cumulativeDurationMs,
    completedTaskDurationsMs: state.completedTaskDurationsMs,
    metricsCount: state.metricsCount,
  };
  if (state.phase0Fingerprint !== undefined) persisted.phase0Fingerprint = state.phase0Fingerprint;
  if (state.migrationIdentity !== undefined) persisted.migrationIdentity = state.migrationIdentity;
  if (state.terminalExhaustion !== undefined) persisted.terminalExhaustion = state.terminalExhaustion;
  if (state.quarantinedTasks && state.quarantinedTasks.length > 0) {
    persisted.quarantinedTasks = state.quarantinedTasks;
  }
  if (state.parityResults !== undefined && Object.keys(state.parityResults).length > 0) {
    persisted.parityResults = state.parityResults;
  }
  if (state.parityWaivers !== undefined && Object.keys(state.parityWaivers).length > 0) {
    persisted.parityWaivers = state.parityWaivers;
  }
  if (state.__flowCheckpoint !== undefined) persisted.__flowCheckpoint = state.__flowCheckpoint;
  if (state.subflowCheckpoints && Object.keys(state.subflowCheckpoints).length > 0) {
    persisted.subflowCheckpoints = state.subflowCheckpoints;
  }
  if (state.invalidatedFromPhase !== undefined) persisted.invalidatedFromPhase = state.invalidatedFromPhase;
  if (state.invalidatedSubflowPrefixes && Object.keys(state.invalidatedSubflowPrefixes).length > 0) {
    persisted.invalidatedSubflowPrefixes = state.invalidatedSubflowPrefixes;
  }
  if (state.frozenEpochPlan && state.frozenEpochPlan.length > 0) {
    persisted.frozenEpochPlan = state.frozenEpochPlan;
  }
  if (state.frozenEpochPlanMetadata !== undefined) {
    persisted.frozenEpochPlanMetadata = state.frozenEpochPlanMetadata;
  }
  if (state.acceptedWorkingTreeOid !== undefined) {
    persisted.acceptedWorkingTreeOid = state.acceptedWorkingTreeOid;
  }
  if (state.epochBaselineTreeOid !== undefined) {
    persisted.epochBaselineTreeOid = state.epochBaselineTreeOid;
  }
  if (state.verifiedEpochAnchor !== undefined) {
    persisted.verifiedEpochAnchor = state.verifiedEpochAnchor;
  }
  if (state.openEpochRecovery !== undefined) {
    persisted.openEpochRecovery = state.openEpochRecovery;
  }
  return persisted;
}

export class CheckpointManager {
  private state: CheckpointState | null = null;
  private saveQueue: Promise<void> = Promise.resolve();
  private readonly checkpointPath: string;
  private readonly backupPath: string;
  private readonly stateDir: string;

  constructor(progressDir: string, private readonly logger: Logger) {
    this.stateDir = `${progressDir}/state`;
    this.checkpointPath = `${this.stateDir}/checkpoint.json`;
    this.backupPath = `${this.stateDir}/checkpoint.backup.json`;
  }

  /** Read the current checkpoint, or create initial state. */
  async load(
    projectName: string,
    options: {
      fresh?: boolean;
      reuseKb?: boolean;
      readOnly?: boolean;
      expectedIdentity?: MigrationIdentity;
    } = {},
  ): Promise<CheckpointState> {
    if (options.readOnly) {
      const stored = await this.readStoredState();
      if (stored && options.expectedIdentity) this.validateMigrationIdentity(stored, options.expectedIdentity);
      this.state = stored ?? this.buildInitialState(projectName, options.expectedIdentity);
      return this.state;
    }

    await ensureDir(this.stateDir);

    if (options.fresh) {
      const previousState = options.reuseKb ? await this.readStoredState() : undefined;
      this.logger.info('Fresh start requested (resume=false) — ignoring prior checkpoint state');
      this.state = this.buildInitialState(projectName, options.expectedIdentity);
      if (previousState?.phase0Fingerprint) {
        this.state.phase0Fingerprint = previousState.phase0Fingerprint;
        this.logger.info('Preserved prior KB fingerprint for validated reuse');
      }
      await this.save(this.state);
      await this.syncBackupToCurrent();
      return this.state;
    }

    const hasPrimary = await fileExists(this.checkpointPath);
    const hasBackup = await fileExists(this.backupPath);
    const candidates: Array<{ path: string; isBackup: boolean }> = [
      ...(hasPrimary ? [{ path: this.checkpointPath, isBackup: false }] : []),
      ...(hasBackup ? [{ path: this.backupPath, isBackup: true }] : []),
    ];

    if (candidates.length > 0) {
      const failures: string[] = [];
      for (const { path, isBackup } of candidates) {
        try {
          const loaded = await readJson<CheckpointState>(path);
          if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded) || typeof loaded.projectName !== 'string') {
            throw new Error('Checkpoint JSON is not a valid checkpoint state object');
          }
          const hydrated = this.hydrateLoadedState(loaded);
          if (options.expectedIdentity) {
            this.validateMigrationIdentity(hydrated, options.expectedIdentity);
          }
          this.state = hydrated;
          this.prepareForResume(this.state);
          this.state.resumeCount += 1;
          this.logger.info(
            isBackup
              ? `Loaded backup checkpoint: Phase ${this.getCurrentPhase()}`
              : `Loaded checkpoint: Phase ${this.getCurrentPhase()}, ${this.state.completedTasks.length} tasks completed, resume #${this.state.resumeCount}`,
          );
          await this.save(this.state);
          return this.state;
        } catch (err) {
          if (err instanceof MigrationIdentityMismatchError) {
            throw err;
          }
          const message = err instanceof Error ? err.message : String(err);
          failures.push(`${isBackup ? 'backup' : 'primary'} (${path}): ${message}`);
          if (!isBackup && hasBackup) {
            this.logger.warn(`Failed to read checkpoint, trying backup: ${message}`);
          } else {
            this.logger.error(`Failed to read ${isBackup ? 'backup ' : ''}checkpoint: ${message}`);
          }
        }
      }

      throw new CheckpointCorruptionError(
        `Failed to resume migration: all existing checkpoint files are corrupt or unreadable (${failures.join('; ')}). ` +
        'Inspect the checkpoint files or explicitly reset/start fresh before retrying.',
      );
    }

    this.state = this.buildInitialState(projectName, options.expectedIdentity);
    await this.save(this.state);
    return this.state;
  }

  /** Inspect persisted checkpoint without mutating state or disk. */
  async peek(): Promise<CheckpointState | undefined> {
    return this.readStoredState();
  }

  /** Cutover must not silently authorize against an older backup or log to disk on inspection failure. */
  async inspectPrimary(): Promise<CheckpointState | undefined> {
    try { return this.hydrateLoadedState(await readJson<CheckpointState>(this.checkpointPath)); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }

  getState(): CheckpointState {
    if (!this.state) throw new Error('Checkpoint not loaded. Call load() first.');
    return this.state;
  }

  /** Derived sorted list of completed phase numbers from `__flowCheckpoint`. */
  getCompletedPhases(): number[] {
    return deriveCompletedPhases(this.getState().__flowCheckpoint);
  }

  /** Derived current phase pointer from `__flowCheckpoint`. */
  getCurrentPhase(): number {
    return deriveCurrentPhase(this.getState().__flowCheckpoint);
  }

  /** Atomically write checkpoint, serialized to avoid concurrent races. */
  async save(state: CheckpointState): Promise<void> {
    this.state = state;
    this.state.lastCheckpoint = new Date().toISOString();
    const serialized = JSON.stringify(toPersistedState(this.state), null, 2) + '\n';

    const next = this.saveQueue.then(async () => {
      if (await fileExists(this.checkpointPath)) {
        try {
          const existing = await readFile(this.checkpointPath, 'utf-8');
          // Never overwrite a good backup with a corrupt primary checkpoint.
          const parsed: unknown = JSON.parse(existing);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            await atomicWrite(this.backupPath, existing);
          }
        } catch {
          // Best-effort backup; preserve prior valid backup if primary is unreadable.
        }
      }
      await atomicWrite(this.checkpointPath, serialized);
      this.logger.debug('Checkpoint saved');
    });
    this.saveQueue = next.catch(() => undefined);
    await next;
  }

  getParityResult(taskId: string): ParityResultData | undefined {
    return this.state?.parityResults?.[taskId];
  }

  async setParityResult(taskId: string, result: ParityResultData): Promise<void> {
    const state = this.getState();
    state.parityResults ??= {};
    state.parityResults[taskId] = result;
    await this.save(state);
  }

  getParityWaivers(taskId: string): WaivedParityIssue[] | undefined {
    return this.state?.parityWaivers?.[taskId];
  }

  async setParityWaivers(taskId: string, waivers: WaivedParityIssue[]): Promise<void> {
    const state = this.getState();
    if (waivers.length === 0) {
      if (state.parityWaivers) {
        delete state.parityWaivers[taskId];
        if (Object.keys(state.parityWaivers).length === 0) state.parityWaivers = undefined;
      }
    } else {
      state.parityWaivers ??= {};
      state.parityWaivers[taskId] = waivers;
    }
    await this.save(state);
  }

  /** Mark a phase boundary node complete in `__flowCheckpoint` and record its output path. */
  async completePhase(phase: number, outputPath: string): Promise<void> {
    const state = this.getState();
    const boundaryNode = PHASE_BOUNDARY_NODE_IDS[phase];
    if (boundaryNode) {
      this.recordTopLevelNodeCompletion(state, boundaryNode);
    }
    state.phaseOutputs[phase] = outputPath;
    state.currentTask = null;
    this.logger.event({ type: 'checkpoint-saved', phase });
    await this.save(state);
  }

  async completeTask(taskId: string, durationMs?: number): Promise<void> {
    await this.completeTasks([{ taskId, durationMs }]);
  }

  /** Record Phase 4 task accounting completion (native subflow adapter owns execution IDs). */
  async completeTasks(
    tasks: Array<{ taskId: string; durationMs?: number }>,
  ): Promise<void> {
    const state = this.getState();
    for (const { taskId, durationMs } of tasks) {
      const newlyCompleted = !state.completedTasks.includes(taskId);
      if (newlyCompleted) {
        state.completedTasks.push(taskId);
        if (durationMs !== undefined) state.completedTaskDurationsMs.push(durationMs);
      }
      state.failedTasks = state.failedTasks.filter(f => f.taskId !== taskId);
      state.blockedTasks = state.blockedTasks.filter(id => id !== taskId);
      if (state.quarantinedTasks) {
        state.quarantinedTasks = state.quarantinedTasks.filter(q => q.taskId !== taskId);
      }
      if (state.parityResults) {
        delete state.parityResults[taskId];
      }
    }
    if (state.quarantinedTasks && state.quarantinedTasks.length === 0) {
      state.quarantinedTasks = undefined;
    }
    if (state.parityResults && Object.keys(state.parityResults).length === 0) {
      state.parityResults = undefined;
    }
    state.currentTask = null;
    await this.save(state);
  }

  async clearFailedTask(taskId: string): Promise<void> {
    const state = this.getState();
    const before = state.failedTasks.length;
    state.failedTasks = state.failedTasks.filter(f => f.taskId !== taskId);
    if (state.failedTasks.length < before) {
      await this.save(state);
    }
  }

  async failTask(taskId: string, error: string, attempt: number, recoveryAttempted: boolean): Promise<void> {
    const state = this.getState();
    const existing = state.failedTasks.find(f => f.taskId === taskId);
    if (existing) {
      existing.attempts = attempt;
      existing.lastError = error;
      existing.recoveryAttempted = recoveryAttempted;
    } else {
      state.failedTasks.push({ taskId, attempts: attempt, lastError: error, recoveryAttempted });
    }
    await this.save(state);
  }

  async blockTask(taskId: string): Promise<void> {
    const state = this.getState();
    if (!state.blockedTasks.includes(taskId)) {
      state.blockedTasks.push(taskId);
    }
    await this.save(state);
  }

  /** Return all quarantined task records persisted in the checkpoint. */
  getQuarantinedTasks(): QuarantinedTaskRecord[] {
    return [...(this.state?.quarantinedTasks ?? [])];
  }

  /** Return whether the specified task has been quarantined. */
  isTaskQuarantined(taskId: string): boolean {
    return this.state?.quarantinedTasks?.some(q => q.taskId === taskId) ?? false;
  }

  /**
   * Persist one or more quarantined tasks, mirror them into `blockedTasks`,
   * remove any stale completed/failed/parity entries for them, and clear
   * `terminalExhaustion` since quarantine absorbed the failure.
   */
  async quarantineTasks(records: readonly QuarantinedTaskRecord[]): Promise<void> {
    if (records.length === 0) return;
    const state = this.getState();
    state.quarantinedTasks ??= [];

    for (const record of records) {
      const existingIdx = state.quarantinedTasks.findIndex(q => q.taskId === record.taskId);
      if (existingIdx >= 0) {
        // Never downgrade a root-cause 'exhausted' record to 'upstream-quarantined'.
        if (state.quarantinedTasks[existingIdx]!.reason !== 'exhausted' || record.reason === 'exhausted') {
          state.quarantinedTasks[existingIdx] = { ...record };
        }
      } else {
        state.quarantinedTasks.push({ ...record });
      }
      if (!state.blockedTasks.includes(record.taskId)) {
        state.blockedTasks.push(record.taskId);
      }
      state.completedTasks = state.completedTasks.filter(id => id !== record.taskId);
      state.failedTasks = state.failedTasks.filter(f => f.taskId !== record.taskId);
      if (state.parityResults) {
        delete state.parityResults[record.taskId];
      }
    }

    if (state.parityResults && Object.keys(state.parityResults).length === 0) {
      state.parityResults = undefined;
    }
    state.terminalExhaustion = undefined;
    state.currentTask = null;
    await this.save(state);
  }

  async setCurrentTask(taskId: string): Promise<void> {
    const state = this.getState();
    state.currentTask = taskId;
    await this.save(state);
  }

  async setTerminalExhaustion(terminalExhaustion: TerminalExhaustionState): Promise<void> {
    const state = this.getState();
    state.terminalExhaustion = terminalExhaustion;
    await this.save(state);
  }

  getResumePoint(): { phase: number; taskId: string | null } {
    const state = this.getState();
    return { phase: this.getCurrentPhase(), taskId: state.currentTask };
  }

  /** Reset all checkpoint state from `fromPhase` onward, preserving earlier phases. */
  async resetFromPhase(
    fromPhase: number,
    nodeIdToPhase: (id: string) => number = defaultNodeIdToPhase,
    options: { requirePrerequisites?: boolean; maxPhase?: number } = {},
  ): Promise<void> {
    const state = this.getState();
    const maxPhase = options.maxPhase ?? MAX_PHASE;
    if (!Number.isInteger(fromPhase) || fromPhase < 0 || fromPhase > maxPhase) {
      throw new Error(`Phase must be an integer from 0 through ${maxPhase}; received ${fromPhase}`);
    }

    if (fromPhase === 0) {
      await this.resetAll(state.projectName);
      return;
    }

    if (options.requirePrerequisites !== false) {
      const completedPhases = this.getCompletedPhases();
      const missing: number[] = [];
      for (let p = 0; p < fromPhase; p++) {
        if (!completedPhases.includes(p)) {
          missing.push(p);
        }
      }
      if (missing.length > 0) {
        throw new Error(
          `Cannot --from-phase ${fromPhase}: prerequisite phase(s) ${missing.join(', ')} ` +
          `not completed. Completed phases: [${completedPhases.join(', ')}]`,
        );
      }
    }

    state.currentTask = null;
    state.invalidatedFromPhase = undefined;
    if (fromPhase <= 4) {
      state.terminalExhaustion = undefined;
    }

    // Preserve prior-phase token accounting (< fromPhase), cumulative duration,
    // and metricsCount; only drop phase >= fromPhase token entries and recompute total.
    for (const phaseKey of Object.keys(state.tokenUsage.byPhase)) {
      if (Number(phaseKey) >= fromPhase) {
        delete state.tokenUsage.byPhase[Number(phaseKey)];
      }
    }
    state.tokenUsage.total = Object.values(state.tokenUsage.byPhase).reduce((sum, n) => sum + n, 0);

    this.clearPhaseStateFrom(state, fromPhase, nodeIdToPhase);

    this.logger.info(
      `Reset checkpoint from phase ${fromPhase} onward — preserving phases [${this.getCompletedPhases().join(', ')}]`,
    );
    await this.save(state);
    await this.syncBackupToCurrent();
  }

  /** Invalidate native execution snapshots from `fromPhase` onward after a target rollback. */
  async invalidateExecutionFromPhase(
    fromPhase: number,
    nodeIdToPhase: (id: string) => number = defaultNodeIdToPhase,
  ): Promise<void> {
    const state = this.getState();
    state.invalidatedFromPhase = Math.min(state.invalidatedFromPhase ?? fromPhase, fromPhase);
    this.clearPhaseStateFrom(state, fromPhase, nodeIdToPhase);
    await this.save(state);
  }

  /**
   * Invalidate a specific native execution scope (a rolled-back node or
   * subflow batch) without discarding already-accepted sibling batches.
   */
  async invalidateExecutionScope(
    options: {
      ownerPhase: number;
      subflowKey?: string;
      executionPrefix?: string;
      executionPrefixes?: readonly string[];
      topLevelNodeId?: string;
      taskIds?: readonly string[];
    },
    nodeIdToPhase: (id: string) => number = defaultNodeIdToPhase,
  ): Promise<void> {
    const state = this.getState();

    // 1. Prune matching execution IDs in the target subflow snapshot (if specified)
    //    and record the invalidated prefix(es) so Cadre's unwinding save strips only
    //    the rolled-back epoch/batch without wiping prior committed epochs/batches.
    if (options.subflowKey) {
      const prefixes = options.executionPrefixes?.length
        ? [...options.executionPrefixes]
        : options.executionPrefix
          ? [options.executionPrefix]
          : [];
      if (prefixes.length > 0) {
        if (state.subflowCheckpoints?.[options.subflowKey]) {
          const record = state.subflowCheckpoints[options.subflowKey]!;
          record.snapshot = stripSubflowSnapshotPrefixes(record.snapshot, prefixes);
          record.snapshot.status = 'running';
          record.snapshot.error = undefined;
        }
        state.invalidatedSubflowPrefixes ??= {};
        const existing = state.invalidatedSubflowPrefixes[options.subflowKey] ?? [];
        const additions = prefixes.filter(p => !existing.includes(p));
        if (additions.length > 0) {
          state.invalidatedSubflowPrefixes[options.subflowKey] = [...existing, ...additions];
        }
      } else if (state.subflowCheckpoints?.[options.subflowKey]) {
        delete state.subflowCheckpoints[options.subflowKey];
      }
    }

    // 2. Remove affected Phase 4 task accounting if provided
    if (options.taskIds && options.taskIds.length > 0) {
      const affected = new Set(options.taskIds);
      state.completedTasks = state.completedTasks.filter(id => !affected.has(id));
      state.failedTasks = state.failedTasks.filter(t => !affected.has(t.taskId));
      state.blockedTasks = state.blockedTasks.filter(id => !affected.has(id));
      if (state.parityResults) {
        for (const id of affected) delete state.parityResults[id];
        if (Object.keys(state.parityResults).length === 0) state.parityResults = undefined;
      }
      if (state.parityWaivers) {
        for (const id of affected) delete state.parityWaivers[id];
        if (Object.keys(state.parityWaivers).length === 0) state.parityWaivers = undefined;
      }
    }

    // 3. Invalidate top-level flow snapshot:
    //    - If a specific topLevelNodeId was rolled back (e.g. phase-3-scaffold),
    //      remove that node + any later-phase nodes, preserving earlier completed nodes in the same phase.
    //    - Otherwise invalidate from ownerPhase onward so Cadre re-enters the subflow (skipping accepted sibling batches).
    if (state.__flowCheckpoint && typeof state.__flowCheckpoint === 'object') {
      if (options.topLevelNodeId) {
        const targetNode = options.topLevelNodeId;
        const invalidated = invalidateFlowSnapshot(
          state.__flowCheckpoint,
          (seg) => {
            if (seg === targetNode) return true;
            const p = nodeIdToPhase(seg);
            return p > options.ownerPhase;
          },
          { forceResetStatus: true },
        );
        // Strip only the exact top-level boundary completion for ownerPhase (not descendant
        // segments, which would wipe sibling branches inside container nodes like
        // `idiomatic-refactor-gate`).
        const boundaryNode = PHASE_BOUNDARY_NODE_IDS[options.ownerPhase];
        if (boundaryNode && boundaryNode !== targetNode) {
          const boundaryExecId = `${invalidated.flowId}/${boundaryNode}`;
          invalidated.completedExecutionIds = invalidated.completedExecutionIds.filter(
            id => id !== boundaryExecId,
          );
          delete invalidated.executionOutputs[boundaryExecId];
          delete invalidated.outputs[boundaryNode];
        }
        state.__flowCheckpoint = invalidated;
      } else {
        filterFlowCheckpointFromPhase(
          state.__flowCheckpoint as unknown as Record<string, unknown>,
          options.ownerPhase,
          nodeIdToPhase,
        );
      }
    }

    // Delete any subflows strictly after ownerPhase
    if (state.subflowCheckpoints) {
      for (const [key, rec] of Object.entries(state.subflowCheckpoints)) {
        if (rec.ownerPhase > options.ownerPhase) {
          delete state.subflowCheckpoints[key];
        }
      }
    }

    // Do NOT set `state.invalidatedFromPhase` for scoped subflow prefix invalidations
    // (which would cause SubflowCheckpointAdapter.save() to delete the entire subflow snapshot),
    // and for topLevelNodeId invalidations only invalidate strictly later phases so earlier
    // completed nodes in the same phase (e.g. phase-3-strategy/reproject before phase-3-scaffold)
    // survive Cadre's unwinding save.
    if (options.subflowKey && (options.executionPrefix || (options.executionPrefixes && options.executionPrefixes.length > 0))) {
      // Scoped subflow prefix invalidation is handled via `invalidatedSubflowPrefixes`.
    } else if (options.topLevelNodeId) {
      const nextPhase = options.ownerPhase + 1;
      if (nextPhase <= MAX_PHASE) {
        state.invalidatedFromPhase = Math.min(state.invalidatedFromPhase ?? nextPhase, nextPhase);
      }
    } else {
      state.invalidatedFromPhase = Math.min(state.invalidatedFromPhase ?? options.ownerPhase, options.ownerPhase);
    }
    await this.save(state);
  }

  /** Convenience helper for invalidating rolled-back Phase 4 task(s) or epoch scope. */
  async invalidatePhase4Tasks(
    taskIds: readonly string[],
    nodeIdToPhase: (id: string) => number = defaultNodeIdToPhase,
    executionPrefix?: string,
    executionPrefixes?: readonly string[],
  ): Promise<void> {
    if (taskIds.length === 0 && !executionPrefix && !executionPrefixes?.length) {
      await this.invalidateExecutionFromPhase(4, nodeIdToPhase);
      return;
    }

    if (executionPrefixes && executionPrefixes.length > 0) {
      await this.invalidateExecutionScope(
        { ownerPhase: 4, subflowKey: 'phase-4', executionPrefixes, taskIds },
        nodeIdToPhase,
      );
      return;
    }

    if (executionPrefix) {
      await this.invalidateExecutionScope(
        { ownerPhase: 4, subflowKey: 'phase-4', executionPrefix, taskIds },
        nodeIdToPhase,
      );
      return;
    }

    for (const taskId of taskIds) {
      await this.invalidateExecutionScope(
        { ownerPhase: 4, subflowKey: 'phase-4', executionPrefix: `${taskId}/`, taskIds: [taskId] },
        nodeIdToPhase,
      );
    }
  }

  /**
   * Durably record a completed Cadre execution ID into `__flowCheckpoint` or
   * `subflowCheckpoints[ref.subflowKey]` BEFORE releasing a transaction journal,
   * preventing replay from re-entering a commit/complete node with a missing journal.
   */
  async recordCompletedExecution(ref: TransactionCompletionRef): Promise<void> {
    if (!ref.executionId || !ref.flowId) return;
    const state = this.getState();
    const now = new Date().toISOString();

    if (ref.subflowKey) {
      state.subflowCheckpoints ??= {};
      const existing = state.subflowCheckpoints[ref.subflowKey];
      if (!existing || !matchesSnapshotFlowId(existing.snapshot.flowId, ref.flowId)) {
        state.subflowCheckpoints[ref.subflowKey] = {
          ownerPhase: ref.ownerPhase,
          snapshot: {
            flowId: ref.flowId,
            status: 'running',
            startedAt: state.startedAt || now,
            updatedAt: now,
            completedExecutionIds: [ref.executionId],
            outputs: {},
            executionOutputs: {},
          },
        };
      } else {
        existing.snapshot.outputs ??= {};
        existing.snapshot.executionOutputs ??= {};
        const normalizedExecId = normalizeExecutionIdForSnapshot(
          existing.snapshot.flowId,
          ref.flowId,
          ref.executionId,
        );
        if (!existing.snapshot.completedExecutionIds.includes(normalizedExecId)) {
          existing.snapshot.completedExecutionIds.push(normalizedExecId);
        }
        existing.snapshot.updatedAt = now;
      }
    } else {
      const snapshot = this.ensureFlowSnapshot(state);
      if (matchesSnapshotFlowId(snapshot.flowId, ref.flowId)) {
        const normalizedExecId = normalizeExecutionIdForSnapshot(
          snapshot.flowId,
          ref.flowId,
          ref.executionId,
        );
        if (!snapshot.completedExecutionIds.includes(normalizedExecId)) {
          snapshot.completedExecutionIds.push(normalizedExecId);
        }
        snapshot.updatedAt = now;
      }
    }

    await this.save(state);
  }

  /** Check whether a Cadre execution ID is already durably recorded in checkpoint snapshots. */
  hasCompletedExecution(ref: TransactionCompletionRef): boolean {
    if (!ref.executionId || !ref.flowId) return false;
    const state = this.getState();
    if (ref.subflowKey) {
      const record = state.subflowCheckpoints?.[ref.subflowKey];
      if (!record || !matchesSnapshotFlowId(record.snapshot.flowId, ref.flowId)) return false;
      const normalizedExecId = normalizeExecutionIdForSnapshot(
        record.snapshot.flowId,
        ref.flowId,
        ref.executionId,
      );
      return (
        record.snapshot.completedExecutionIds.includes(normalizedExecId) ||
        record.snapshot.completedExecutionIds.includes(ref.executionId)
      );
    }
    if (!isFlowCheckpointSnapshot(state.__flowCheckpoint) || !matchesSnapshotFlowId(state.__flowCheckpoint.flowId, ref.flowId)) {
      return false;
    }
    const normalizedExecId = normalizeExecutionIdForSnapshot(
      state.__flowCheckpoint.flowId,
      ref.flowId,
      ref.executionId,
    );
    return (
      state.__flowCheckpoint.completedExecutionIds.includes(normalizedExecId) ||
      state.__flowCheckpoint.completedExecutionIds.includes(ref.executionId)
    );
  }

  /** Record or advance the pinned verified Phase 4 epoch baseline and clear open-epoch recovery state. */
  async recordVerifiedEpochAnchor(anchor: VerifiedEpochAnchor): Promise<void> {
    const state = this.getState();
    const stubs = anchor.epochIndex < 0 ? {} : { ...state.verifiedEpochAnchor?.stubContracts, ...anchor.stubContracts };
    const inputs = new Map(Object.entries(anchor.epochIndex < 0 ? {} : state.verifiedEpochAnchor?.validationInputs ?? {}));
    if (state.openEpochRecovery?.epochIndex === anchor.epochIndex) {
      for (const receipt of state.openEpochRecovery.receipts) {
        const proof = receipt.stubContract;
        if (proof && !receipt.stale && receipt.taskIds.includes(proof.taskId) && state.completedTasks.includes(proof.taskId)) stubs[proof.taskId] = proof;
        if (receipt.kind === 'task' && !receipt.stale && receipt.validationPaths && receipt.validatedTreeOid) {
          for (const id of receipt.taskIds) if (state.completedTasks.includes(id)) {
            inputs.set(id, { treeOid: receipt.validatedTreeOid, paths: [...receipt.validationPaths] });
          }
        }
      }
    }
    state.verifiedEpochAnchor = {
      ...anchor,
      ...(Object.keys(stubs).length ? { stubContracts: stubs } : {}),
      ...(inputs.size ? { validationInputs: Object.fromEntries(inputs) } : {}),
      ...(anchor.gitFingerprint ? { gitFingerprint: { ...anchor.gitFingerprint } } : {}),
    };
    state.openEpochRecovery = undefined;
    state.acceptedWorkingTreeOid = undefined;
    state.epochBaselineTreeOid = undefined;
    await this.save(state);
  }

  /** Initialize open-epoch recovery tracking at epoch start before any mutation. */
  async initializeOpenEpoch(params: {
    epochIndex: number;
    planFingerprint: string;
    epochBaselineTreeOid: string;
    gitFingerprint?: TargetGitFingerprint;
    gitGeneration?: string;
    gitIntegratedCommit?: string;
  }): Promise<void> {
    const state = this.getState();
    if (
      state.openEpochRecovery &&
      state.openEpochRecovery.epochIndex === params.epochIndex &&
      state.openEpochRecovery.planFingerprint === params.planFingerprint &&
      state.openEpochRecovery.epochBaselineTreeOid === params.epochBaselineTreeOid
    ) {
      state.epochBaselineTreeOid = params.epochBaselineTreeOid;
      await this.save(state);
      return;
    }
    const now = new Date().toISOString();
    state.openEpochRecovery = {
      epochIndex: params.epochIndex,
      planFingerprint: params.planFingerprint,
      epochBaselineTreeOid: params.epochBaselineTreeOid,
      integratedTreeOid: params.epochBaselineTreeOid,
      ...(params.gitGeneration ? { gitGeneration: params.gitGeneration, gitIntegratedCommit: params.gitIntegratedCommit } : {}),
      eligibilityAtStart: {
        quarantined: structuredClone(state.quarantinedTasks ?? []),
        blocked: [...state.blockedTasks],
        failed: structuredClone(state.failedTasks),
      },
      ...(params.gitFingerprint ? { gitFingerprint: { ...params.gitFingerprint } } : {}),
      receipts: [],
      integratedTaskIds: [],
      updatedAt: now,
    };
    state.epochBaselineTreeOid = params.epochBaselineTreeOid;
    state.acceptedWorkingTreeOid = undefined;
    await this.save(state);
  }

  /**
   * Durably record an integrated receipt inside the open epoch.
   * Integrating is NOT task completion and does NOT add to completedTasks.
   */
  async recordIntegratedReceipt(
    receipt: IntegratedReceipt,
    options: {
      epochBaselineTreeOid?: string;
      gitFingerprint?: TargetGitFingerprint;
    } = {},
  ): Promise<void> {
    const state = this.getState();
    const now = new Date().toISOString();
    if (!state.openEpochRecovery || state.openEpochRecovery.epochIndex !== receipt.epochIndex) {
      const baseline = options.epochBaselineTreeOid
        ?? state.epochBaselineTreeOid
        ?? state.verifiedEpochAnchor?.treeOid
        ?? receipt.baseTreeOid;
      state.openEpochRecovery = {
        epochIndex: receipt.epochIndex,
        planFingerprint: receipt.planFingerprint,
        epochBaselineTreeOid: baseline,
        integratedTreeOid: receipt.integratedTreeOid,
        ...(options.gitFingerprint
          ? { gitFingerprint: { ...options.gitFingerprint } }
          : state.verifiedEpochAnchor?.gitFingerprint
            ? { gitFingerprint: { ...state.verifiedEpochAnchor.gitFingerprint } }
            : {}),
        receipts: [],
        integratedTaskIds: [],
        updatedAt: now,
      };
      state.epochBaselineTreeOid = baseline;
    }

    const open = state.openEpochRecovery;
    const existingIdx = open.receipts.findIndex(r => r.receiptId === receipt.receiptId);
    const normalizedReceipt: IntegratedReceipt = {
      ...receipt,
      changedPaths: [...receipt.changedPaths],
      ...(receipt.wiringPaths?.length ? { wiringPaths: [...receipt.wiringPaths] } : {}),
      taskIds: [...new Set(receipt.taskIds)],
      executionRefs: receipt.executionRefs.map(ref => ({ ...ref })),
    };
    if (existingIdx >= 0) {
      open.receipts[existingIdx] = normalizedReceipt;
    } else {
      open.receipts.push(normalizedReceipt);
    }

    const integratedSet = new Set<string>(open.integratedTaskIds);
    for (const id of normalizedReceipt.taskIds) {
      integratedSet.add(id);
    }
    open.integratedTaskIds = [...integratedSet].sort();
    open.integratedTreeOid = normalizedReceipt.integratedTreeOid;
    if (normalizedReceipt.gitCommit) open.gitIntegratedCommit = normalizedReceipt.gitCommit;
    delete open.sealWorkspaceTestTreeOid;
    open.updatedAt = now;
    state.acceptedWorkingTreeOid = normalizedReceipt.integratedTreeOid;
    await this.save(state);
  }

  /**
   * Mark impacted open-epoch receipts as stale after an exclusive broad/shared repair
   * and remove their tasks from `integratedTaskIds` unless covered by another valid receipt.
   */
  async invalidateIntegratedReceipts(
    receiptIds: readonly string[],
    repairId: string,
  ): Promise<void> {
    const state = this.getState();
    const open = state.openEpochRecovery;
    if (!open) return;
    const targetIds = new Set(receiptIds);
    const prefixes = new Set<string>();
    for (const receipt of open.receipts) {
      if (targetIds.has(receipt.receiptId) && !receipt.stale) {
        receipt.stale = true;
        receipt.invalidatedByRepairId = repairId;
      }
      if (targetIds.has(receipt.receiptId)) for (const ref of receipt.executionRefs) prefixes.add(ref.executionId);
    }
    const validTasks = new Set<string>();
    for (const receipt of open.receipts) {
      if (receipt.stale) continue;
      for (const taskId of receipt.taskIds) {
        validTasks.add(taskId);
      }
    }
    open.integratedTaskIds = [...validTasks].sort();
    delete open.sealWorkspaceTestTreeOid;
    open.updatedAt = new Date().toISOString();
    const snapshot = state.subflowCheckpoints?.['phase-4']?.snapshot;
    if (snapshot) {
      const epochPrefix = `${snapshot.flowId}/epoch-${open.epochIndex}-`;
      for (const id of [...snapshot.completedExecutionIds, ...Object.keys(snapshot.executionOutputs ?? {})]) {
        if (id.startsWith(epochPrefix) && id !== epochPrefix + 'start') prefixes.add(id);
      }
    }
    if (prefixes.size) {
      await this.invalidateExecutionScope({ ownerPhase: 4, subflowKey: 'phase-4', executionPrefixes: [...prefixes] });
    } else await this.save(state);
  }

  /**
   * Durably record (or clear when `treeOid` is `undefined`) a workspace test
   * attestation produced during bounded seal parity recovery inside
   * `epoch-N-commit` so crash recovery can validate the recovered tree.
   */
  async recordSealWorkspaceTestAttestation(epochIndex: number, treeOid: string | undefined): Promise<void> {
    const state = this.getState();
    const open = state.openEpochRecovery;
    if (!open || open.epochIndex !== epochIndex) return;
    if (treeOid === undefined) {
      if (open.sealWorkspaceTestTreeOid === undefined) return;
      delete open.sealWorkspaceTestTreeOid;
    } else {
      open.sealWorkspaceTestTreeOid = treeOid;
    }
    open.updatedAt = new Date().toISOString();
    await this.save(state);
  }

  /** Clear any recorded seal workspace test attestation on the open epoch. */
  async clearSealWorkspaceTestAttestation(epochIndex?: number): Promise<void> {
    const state = this.getState();
    const open = state.openEpochRecovery;
    if (!open || open.sealWorkspaceTestTreeOid === undefined) return;
    if (epochIndex !== undefined && open.epochIndex !== epochIndex) return;
    delete open.sealWorkspaceTestTreeOid;
    open.updatedAt = new Date().toISOString();
    await this.save(state);
  }

  /** Clear open-epoch recovery state without modifying verifiedEpochAnchor or completedTasks. */
  async clearOpenEpochRecovery(): Promise<void> {
    const state = this.getState();
    if (
      state.openEpochRecovery === undefined &&
      state.acceptedWorkingTreeOid === undefined &&
      state.epochBaselineTreeOid === undefined
    ) {
      return;
    }
    state.openEpochRecovery = undefined;
    state.acceptedWorkingTreeOid = undefined;
    state.epochBaselineTreeOid = undefined;
    await this.save(state);
  }

  /**
   * Scoped invalidation for abandoning ONLY the open epoch (--resume=epoch):
   * strips native Cadre execution IDs/outputs for the open epoch (preserving prior epochs),
   * removes parity/failed/blocked entries for open-epoch tasks without touching completedTasks
   * from prior epochs, clears open-epoch recovery anchors, and preserves token/phase accounting.
   */
  async invalidateOpenEpochScope(
    options: {
      epochIndex: number;
      flowId: string;
      taskIds: readonly string[];
      extraExecutionPrefixes?: readonly string[];
    },
    nodeIdToPhase: (id: string) => number = defaultNodeIdToPhase,
  ): Promise<void> {
    const prefixes = [
      `${options.flowId}/epoch-${options.epochIndex}-`,
      ...(options.extraExecutionPrefixes ?? []),
    ];
    await this.invalidateExecutionScope(
      {
        ownerPhase: 4,
        subflowKey: 'phase-4',
        executionPrefixes: [...new Set(prefixes)],
        taskIds: options.taskIds,
      },
      nodeIdToPhase,
    );
    const state = this.getState();
    const eligibility = state.openEpochRecovery?.eligibilityAtStart;
    if (eligibility) {
      state.quarantinedTasks = eligibility.quarantined;
      state.failedTasks = eligibility.failed;
      state.blockedTasks = eligibility.blocked;
    } else {
      const roots = new Set(options.taskIds);
      const affected = new Set(state.quarantinedTasks?.filter(q => roots.has(q.rootCauseTaskId)).map(q => q.taskId));
      state.quarantinedTasks = state.quarantinedTasks?.filter(q => !affected.has(q.taskId));
      state.failedTasks = state.failedTasks.filter(f => !affected.has(f.taskId));
      state.blockedTasks = [...new Set([...state.blockedTasks.filter(id => !affected.has(id)),
        ...(state.quarantinedTasks ?? []).map(q => q.taskId)])];
    }
    state.openEpochRecovery = undefined;
    state.acceptedWorkingTreeOid = undefined;
    state.epochBaselineTreeOid = undefined;
    state.currentTask = null;
    await this.save(state);
  }

  async resetAll(projectName = this.getState().projectName): Promise<void> {
    const existingIdentity = this.state?.migrationIdentity;
    this.state = this.buildInitialState(projectName, existingIdentity);
    this.logger.info('Reset all migration state');
    await this.save(this.state);
    await this.syncBackupToCurrent();
  }

  async addTokenUsage(agent: string, phase: number, tokens: number): Promise<void> {
    const state = this.getState();
    state.tokenUsage.total += tokens;
    state.tokenUsage.byPhase[phase] = (state.tokenUsage.byPhase[phase] ?? 0) + tokens;
    state.tokenUsage.byAgent[agent] = (state.tokenUsage.byAgent[agent] ?? 0) + tokens;
    await this.save(state);
  }

  isBudgetExceeded(budget?: number): boolean {
    if (budget === undefined) return false;
    return this.getState().tokenUsage.total > budget;
  }

  private recordTopLevelNodeCompletion(state: CheckpointState, nodeId: string): void {
    const snapshot = this.ensureFlowSnapshot(state);
    const executionId = `${snapshot.flowId}/${nodeId}`;
    if (!snapshot.completedExecutionIds.includes(executionId)) {
      snapshot.completedExecutionIds.push(executionId);
    }
    snapshot.updatedAt = new Date().toISOString();
  }

  private clearPhaseStateFrom(
    state: CheckpointState,
    fromPhase: number,
    nodeIdToPhase: (id: string) => number,
  ): void {
    for (const key of Object.keys(state.phaseOutputs)) {
      if (Number(key) >= fromPhase) delete state.phaseOutputs[Number(key)];
    }
    if (fromPhase <= 4) {
      state.completedTasks = [];
      state.failedTasks = [];
      state.blockedTasks = [];
      state.quarantinedTasks = undefined;
      state.completedTaskDurationsMs = [];
      state.parityResults = undefined;
      state.parityWaivers = undefined;
      state.frozenEpochPlan = undefined;
      state.frozenEpochPlanMetadata = undefined;
      state.acceptedWorkingTreeOid = undefined;
      state.epochBaselineTreeOid = undefined;
      state.verifiedEpochAnchor = undefined;
      state.openEpochRecovery = undefined;
    }
    if (state.subflowCheckpoints) {
      for (const [key, rec] of Object.entries(state.subflowCheckpoints)) {
        if (rec.ownerPhase >= fromPhase) {
          delete state.subflowCheckpoints[key];
        }
      }
      if (Object.keys(state.subflowCheckpoints).length === 0) {
        state.subflowCheckpoints = undefined;
      }
    }
    if (state.invalidatedSubflowPrefixes) {
      for (const key of Object.keys(state.invalidatedSubflowPrefixes)) {
        const match = /^phase-(\d+)/.exec(key);
        const phaseNum = match ? Number(match[1]) : undefined;
        if (
          (phaseNum !== undefined && phaseNum >= fromPhase) ||
          !state.subflowCheckpoints?.[key]
        ) {
          delete state.invalidatedSubflowPrefixes[key];
        }
      }
      if (Object.keys(state.invalidatedSubflowPrefixes).length === 0) {
        state.invalidatedSubflowPrefixes = undefined;
      }
    }
    if (state.__flowCheckpoint && typeof state.__flowCheckpoint === 'object') {
      filterFlowCheckpointFromPhase(
        state.__flowCheckpoint as unknown as Record<string, unknown>,
        fromPhase,
        nodeIdToPhase,
      );
    }
  }

  private ensureFlowSnapshot(state: CheckpointState): SerialisableFlowSnapshot {
    if (isFlowCheckpointSnapshot(state.__flowCheckpoint)) {
      state.__flowCheckpoint.outputs ??= {};
      state.__flowCheckpoint.executionOutputs ??= {};
      return state.__flowCheckpoint;
    }
    const now = new Date().toISOString();
    const snapshot: SerialisableFlowSnapshot = {
      flowId: MIGRATION_FLOW_ID,
      status: 'running',
      startedAt: state.startedAt || now,
      updatedAt: now,
      completedExecutionIds: [],
      outputs: {},
      executionOutputs: {},
    };
    state.__flowCheckpoint = snapshot;
    return snapshot;
  }

  private buildInitialState(
    projectName: string,
    migrationIdentity?: MigrationIdentity,
  ): CheckpointState {
    const now = new Date().toISOString();
    return {
      projectName,
      version: CHECKPOINT_VERSION,
      currentTask: null,
      completedTasks: [],
      failedTasks: [],
      blockedTasks: [],
      phaseOutputs: {},
      tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
      startedAt: now,
      lastCheckpoint: now,
      resumeCount: 0,
      cumulativeDurationMs: 0,
      completedTaskDurationsMs: [],
      metricsCount: 0,
      ...(migrationIdentity ? { migrationIdentity: { ...migrationIdentity } } : {}),
      terminalExhaustion: undefined,
    };
  }

  private validateMigrationIdentity(
    state: CheckpointState,
    expected: MigrationIdentity,
  ): void {
    if (!state.migrationIdentity) {
      state.migrationIdentity = { ...expected };
      return;
    }
    const stored = state.migrationIdentity;
    const mismatches: string[] = [];
    if (stored.sourcePath !== expected.sourcePath) {
      mismatches.push(`sourcePath: checkpoint="${stored.sourcePath}" vs config="${expected.sourcePath}"`);
    }
    if (stored.targetOutputPath !== expected.targetOutputPath) {
      mismatches.push(`targetOutputPath: checkpoint="${stored.targetOutputPath}" vs config="${expected.targetOutputPath}"`);
    }
    if (stored.targetLanguage.toLowerCase() !== expected.targetLanguage.toLowerCase()) {
      mismatches.push(`targetLanguage: checkpoint="${stored.targetLanguage}" vs config="${expected.targetLanguage}"`);
    }
    if (stored.executionMode !== expected.executionMode) {
      mismatches.push(`executionMode: checkpoint="${stored.executionMode}" vs config="${expected.executionMode}"`);
    }
    if (stored.gitRunId !== expected.gitRunId) mismatches.push('Git run binding differs');
    if (mismatches.length > 0) {
      throw new MigrationIdentityMismatchError(mismatches);
    }
  }

  private prepareForResume(state: CheckpointState): void {
    if (state.terminalExhaustion) {
      this.logger.info(
        `Clearing terminal exhaustion from prior run: ${state.terminalExhaustion.reasonCode}` +
        (state.terminalExhaustion.taskId ? ` (task=${state.terminalExhaustion.taskId})` : ''),
      );
      state.terminalExhaustion = undefined;
    }
    if (state.failedTasks.length > 0) {
      this.logger.info(`Resetting retry counters for ${state.failedTasks.length} failed task(s)`);
      state.failedTasks = [];
    }
    if (state.blockedTasks.length > 0) {
      const quarantinedIds = new Set((state.quarantinedTasks ?? []).map(q => q.taskId));
      const unblockedCount = state.blockedTasks.filter(id => !quarantinedIds.has(id)).length;
      if (unblockedCount > 0) {
        this.logger.info(`Unblocking ${unblockedCount} blocked task(s)`);
      }
      state.blockedTasks = state.blockedTasks.filter(id => quarantinedIds.has(id));
    }
    if (state.__flowCheckpoint?.status === 'failed') {
      state.__flowCheckpoint.status = 'running';
      state.__flowCheckpoint.error = undefined;
    }
    if (state.subflowCheckpoints) {
      for (const rec of Object.values(state.subflowCheckpoints)) {
        if (rec.snapshot.status === 'failed') {
          rec.snapshot.status = 'running';
          rec.snapshot.error = undefined;
        }
      }
    }
  }

  private hydrateLoadedState(state: CheckpointState): CheckpointState {
    state.completedTasks ??= [];
    state.failedTasks ??= [];
    state.blockedTasks ??= [];
    state.phaseOutputs ??= {};
    state.tokenUsage ??= { total: 0, byPhase: {}, byAgent: {} };
    state.cumulativeDurationMs ??= 0;
    state.completedTaskDurationsMs ??= [];
    state.metricsCount ??= 0;
    state.phase0Fingerprint ??= undefined;
    state.migrationIdentity ??= undefined;
    state.terminalExhaustion ??= undefined;
    state.invalidatedFromPhase ??= undefined;
    if (state.invalidatedSubflowPrefixes && typeof state.invalidatedSubflowPrefixes !== 'object') {
      state.invalidatedSubflowPrefixes = undefined;
    }
    if (state.frozenEpochPlan && !Array.isArray(state.frozenEpochPlan)) {
      state.frozenEpochPlan = undefined;
    }
    if (state.acceptedWorkingTreeOid !== undefined && typeof state.acceptedWorkingTreeOid !== 'string') {
      state.acceptedWorkingTreeOid = undefined;
    }
    if (state.epochBaselineTreeOid !== undefined && typeof state.epochBaselineTreeOid !== 'string') {
      state.epochBaselineTreeOid = undefined;
    }
    if (state.quarantinedTasks && !Array.isArray(state.quarantinedTasks)) {
      state.quarantinedTasks = undefined;
    }
    return state;
  }

  private async readStoredState(): Promise<CheckpointState | undefined> {
    for (const path of [this.checkpointPath, this.backupPath]) {
      if (!(await fileExists(path))) continue;
      try {
        const state = await readJson<CheckpointState>(path);
        return this.hydrateLoadedState(state);
      } catch (err) {
        this.logger.warn(`Failed to inspect checkpoint ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return undefined;
  }

  private async syncBackupToCurrent(): Promise<void> {
    const current = await readFile(this.checkpointPath, 'utf-8');
    await atomicWrite(this.backupPath, current);
  }
}

export function filterFlowCheckpointFromPhase(
  snapshot: Record<string, unknown>,
  fromPhase: number,
  nodeIdToPhase: (id: string) => number,
): void {
  const normalized: SerialisableFlowSnapshot = {
    flowId: typeof snapshot.flowId === 'string' ? snapshot.flowId : '',
    status: (typeof snapshot.status === 'string' ? snapshot.status : 'running') as SerialisableFlowSnapshot['status'],
    startedAt: typeof snapshot.startedAt === 'string' ? snapshot.startedAt : '',
    updatedAt: typeof snapshot.updatedAt === 'string' ? snapshot.updatedAt : '',
    completedExecutionIds: Array.isArray(snapshot.completedExecutionIds)
      ? snapshot.completedExecutionIds.filter((id): id is string => typeof id === 'string')
      : [],
    outputs: snapshot.outputs && typeof snapshot.outputs === 'object'
      ? snapshot.outputs as Record<string, unknown>
      : {},
    executionOutputs: snapshot.executionOutputs && typeof snapshot.executionOutputs === 'object'
      ? snapshot.executionOutputs as Record<string, unknown>
      : {},
  };

  const invalidated = invalidateFlowSnapshot(
    normalized,
    (seg) => {
      const phase = nodeIdToPhase(seg);
      return phase >= 0 && phase >= fromPhase;
    },
    { forceResetStatus: true },
  );

  snapshot.completedExecutionIds = invalidated.completedExecutionIds;
  snapshot.outputs = invalidated.outputs;
  snapshot.executionOutputs = invalidated.executionOutputs;
  snapshot.status = invalidated.status;
  snapshot.error = invalidated.error;
}
