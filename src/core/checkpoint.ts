import { readFile } from 'node:fs/promises';
import { atomicWrite, ensureDir, fileExists, readJson } from '../util/fs.js';
import { Logger } from '../logging/logger.js';
import { invalidateFlowSnapshot, type FlowCheckpointSnapshot } from '@cadre-dev/framework/flow';
import type { QuarantinedTaskRecord, TerminalReasonCode } from '../agents/types.js';
import {
  MAX_PHASE,
  MIGRATION_FLOW_ID,
  PHASE_BOUNDARY_NODE_IDS,
  nodeIdToPhase as defaultNodeIdToPhase,
} from '../flow/phase-registry.js';
import type { TransactionCompletionRef } from './target-change-set.js';

export interface MigrationIdentity {
  sourcePath: string;
  targetOutputPath: string;
  targetLanguage: string;
  executionMode: string;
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

/** Parity result data extracted from parity-verifier aamf-json output. */
export interface ParityResultData {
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
}

export interface CheckpointFailedTask {
  taskId: string;
  attempts: number;
  lastError: string;
  recoveryAttempted: boolean;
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
  /** Tasks quarantined under `options.onTaskExhaustion = 'quarantine'`. */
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
  /** Top-level Cadre flow checkpoint snapshot. */
  __flowCheckpoint?: SerialisableFlowSnapshot;
  /** Native Cadre checkpoints for dynamic subflows keyed by stable scope key. */
  subflowCheckpoints?: Record<string, SubflowCheckpointRecord>;
  /** Earliest phase whose executable snapshot must remain invalidated until next load. */
  invalidatedFromPhase?: number;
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
  if (state.__flowCheckpoint !== undefined) persisted.__flowCheckpoint = state.__flowCheckpoint;
  if (state.subflowCheckpoints && Object.keys(state.subflowCheckpoints).length > 0) {
    persisted.subflowCheckpoints = state.subflowCheckpoints;
  }
  if (state.invalidatedFromPhase !== undefined) persisted.invalidatedFromPhase = state.invalidatedFromPhase;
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

    state.tokenUsage = { total: 0, byPhase: {}, byAgent: {} };
    state.metricsCount = 0;
    state.cumulativeDurationMs = 0;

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
      topLevelNodeId?: string;
      taskIds?: readonly string[];
    },
    nodeIdToPhase: (id: string) => number = defaultNodeIdToPhase,
  ): Promise<void> {
    const state = this.getState();

    // 1. Prune matching execution IDs in the target subflow snapshot (if specified)
    if (options.subflowKey && state.subflowCheckpoints?.[options.subflowKey]) {
      const record = state.subflowCheckpoints[options.subflowKey]!;
      const prefix = options.executionPrefix;
      if (prefix) {
        const matches = (id: string) => id === prefix || id.startsWith(prefix) || id.includes(`/${prefix}`);
        record.snapshot.completedExecutionIds = record.snapshot.completedExecutionIds.filter(id => !matches(id));
        if (record.snapshot.executionOutputs) {
          for (const key of Object.keys(record.snapshot.executionOutputs)) {
            if (matches(key)) delete record.snapshot.executionOutputs[key];
          }
        }
        if (record.snapshot.outputs) {
          for (const key of Object.keys(record.snapshot.outputs)) {
            if (matches(key)) delete record.snapshot.outputs[key];
          }
        }
        record.snapshot.status = 'running';
        record.snapshot.error = undefined;
      } else {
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
            return p > options.ownerPhase || (p === options.ownerPhase && seg === PHASE_BOUNDARY_NODE_IDS[options.ownerPhase]);
          },
          { forceResetStatus: true },
        );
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

    state.invalidatedFromPhase = Math.min(state.invalidatedFromPhase ?? options.ownerPhase, options.ownerPhase);
    await this.save(state);
  }

  /** Convenience helper for invalidating rolled-back Phase 4 task(s) or epoch scope. */
  async invalidatePhase4Tasks(
    taskIds: readonly string[],
    nodeIdToPhase: (id: string) => number = defaultNodeIdToPhase,
    executionPrefix?: string,
  ): Promise<void> {
    if (taskIds.length === 0 && !executionPrefix) {
      await this.invalidateExecutionFromPhase(4, nodeIdToPhase);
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
      if (!existing || existing.snapshot.flowId !== ref.flowId) {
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
        if (!existing.snapshot.completedExecutionIds.includes(ref.executionId)) {
          existing.snapshot.completedExecutionIds.push(ref.executionId);
        }
        existing.snapshot.updatedAt = now;
      }
    } else {
      const snapshot = this.ensureFlowSnapshot(state);
      if (snapshot.flowId === ref.flowId) {
        if (!snapshot.completedExecutionIds.includes(ref.executionId)) {
          snapshot.completedExecutionIds.push(ref.executionId);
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
      if (!record || record.snapshot.flowId !== ref.flowId) return false;
      return record.snapshot.completedExecutionIds.includes(ref.executionId);
    }
    if (!isFlowCheckpointSnapshot(state.__flowCheckpoint) || state.__flowCheckpoint.flowId !== ref.flowId) {
      return false;
    }
    return state.__flowCheckpoint.completedExecutionIds.includes(ref.executionId);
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
