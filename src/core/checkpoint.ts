import { readFile } from 'node:fs/promises';
import { atomicWrite, ensureDir, fileExists, readJson, writeJson } from '../util/fs.js';
import { Logger } from '../logging/logger.js';
import type { FlowCheckpointSnapshot } from '@cadre-dev/framework/flow';
import type { TerminalReasonCode } from '../agents/types.js';
import { PHASE4_TASK_SUBSTEPS, type Phase4TaskSubstep } from '../flow/phase4-substeps.js';
import {
  MAX_PHASE,
  MIGRATION_FLOW_ID,
  PHASE_BOUNDARY_NODE_IDS,
  PHASE_CURSOR_OUTPUT_KEYS,
  PHASE3A_EXECUTION_NODE,
  PHASE4_TASKS_OUTPUT_KEY,
  SCAFFOLD_EXECUTION_NODE,
  nodeIdToPhase as defaultNodeIdToPhase,
} from '../flow/phase-registry.js';

export interface TerminalExhaustionState {
  reasonCode: TerminalReasonCode;
  wave?: number;
  taskId?: string;
  check?: string;
  summary?: string;
}

export interface Phase4TaskSubstepState {
  completedSubsteps: Phase4TaskSubstep[];
  lastSuccessfulStep?: Phase4TaskSubstep;
  /** Exact Cadre execution IDs keyed by task substep. */
  executionIds?: Partial<Record<Phase4TaskSubstep, string>>;
  /** Exact execution-ID prefix for the task's scheduling scope. */
  scopeExecutionPrefix?: string;
  /** Start of the current task attempt, reset when an incomplete task resumes. */
  startedAtMs?: number;
}

export interface Phase4Cursor {
  tasks: Record<string, Phase4TaskSubstepState>;
}

export interface Phase5Cursor {
  iteration: number;
  fixIndex: number;
  lastSuccessfulStep?: string;
  hadUnresolvedFixes?: boolean;
  failedFixes?: Array<{ taskId: string; description: string; error: string }>;
}

export interface Phase6Cursor {
  completedAgents: string[];
  completedSuites?: string[];
  lastSuccessfulStep?: string;
}

export interface Phase7Cursor {
  iteration: number;
  issueIndex: number;
  currentFile?: string;
  lastSuccessfulStep?: string;
  /** Sidecar containing aggregated idiomatic-review findings. */
  reviewArtifact?: string;
  /** Sidecar containing the dependency-ordered idiomatic task graph. */
  taskArtifact?: string;
  taskIndex?: number;
  /** Idiomatic task IDs completed before the latest checkpoint. */
  completedTaskIds?: string[];
}

export interface PhaseCursorMap {
  '4'?: Phase4Cursor;
  '5'?: Phase5Cursor;
  '6'?: Phase6Cursor;
  '7'?: Phase7Cursor;
}

/** Per-task scheduling metadata stored inside `__phase4FlowCheckpoint.outputs.__phase4Tasks`. */
export interface Phase4TaskMetadata {
  scopeExecutionPrefix?: string;
  startedAtMs?: number;
  executionIds?: Partial<Record<Phase4TaskSubstep, string>>;
}

export type SerialisableFlowSnapshot = FlowCheckpointSnapshot<Record<string, unknown>>;

/**
 * Clean on-disk representation persisted to `checkpoint.json`.
 *
 * Cadre flow snapshots (`__flowCheckpoint` and `__phase4FlowCheckpoint`) are
 * the single source of truth for executable phase/substep/cursor state.
 * Derived views (`completedPhases`, `currentPhase`, `phase3aComplete`,
 * `scaffoldComplete`, `phaseCursors`) are never persisted separately.
 */
export interface PersistedCheckpointState {
  projectName: string;
  version: number;                          // schema version (currently 1)
  currentTask: string | null;
  completedTasks: string[];
  failedTasks: CheckpointFailedTask[];
  blockedTasks: string[];                   // tasks that hit max retries
  phaseOutputs: Record<number, string>;     // phase → output file path
  tokenUsage: {
    total: number;
    byPhase: Record<number, number>;
    byAgent: Record<string, number>;
  };
  startedAt: string;                        // ISO timestamp
  lastCheckpoint: string;                   // ISO timestamp
  resumeCount: number;
  cumulativeDurationMs: number;             // total wall-clock ms across all resume runs
  completedTaskDurationsMs: number[];       // wall-clock ms per completed task, in order
  /** Number of JSONL metric records written; used to skip on resume. */
  metricsCount: number;
  /** Source fingerprint from last successful Phase 0 build; used to skip re-indexing on resume. */
  phase0Fingerprint?: string;
  /** Terminal Phase 4 exhaustion metadata, when execution stopped fail-fast. */
  terminalExhaustion?: TerminalExhaustionState;
  /** Persisted waiver records for adjudicated false-positive findings. */
  adjudicationWaivers?: AdjudicationWaiverRecord[];
  /** Auditable adjudication event history across retries/resume. */
  adjudicationEvents?: AdjudicationEventRecord[];
  /** Top-level Cadre flow checkpoint snapshot (managed by AamfFlowCheckpointAdapter). */
  __flowCheckpoint?: SerialisableFlowSnapshot;
  /** Phase 4 nested Cadre flow checkpoint snapshot (managed by Phase4CheckpointAdapter). */
  __phase4FlowCheckpoint?: SerialisableFlowSnapshot;
  /** Earliest phase whose executable snapshot must remain invalidated until the next load. */
  invalidatedFromPhase?: number;
}

/**
 * In-memory checkpoint state returned by `CheckpointManager`.
 *
 * The readonly execution fields (`completedPhases`, `currentPhase`,
 * `phase3aComplete`, `scaffoldComplete`, `phaseCursors`) are live views
 * derived directly from `__flowCheckpoint` and `__phase4FlowCheckpoint`.
 */
export interface CheckpointState extends PersistedCheckpointState {
  readonly completedPhases: number[];
  readonly currentPhase: number;
  readonly phase3aComplete: boolean;
  readonly scaffoldComplete: boolean;
  readonly phaseCursors: PhaseCursorMap;
}

export interface CheckpointFailedTask {
  taskId: string;
  attempts: number;
  lastError: string;
  recoveryAttempted: boolean;
}

export interface AdjudicationWaiverRecord {
  issueFingerprint: string;
  decision: 'fixed' | 'false_positive' | 'real_gap' | 'inconclusive';
  scope?: string;
  expiresAt?: string;
  taskId?: string;
  createdAt: string;
}

export interface AdjudicationEventRecord {
  decision: 'fixed' | 'false_positive' | 'real_gap' | 'inconclusive';
  issueFingerprint?: string;
  scope?: string;
  expiresAt?: string;
  taskId?: string;
  rationale?: string;
  confidence?: string;
  evidence?: string[];
  createdAt: string;
}

const CHECKPOINT_VERSION = 1;
const PHASE4_SUBSTEP_SET = new Set<string>(PHASE4_TASK_SUBSTEPS);
const INTERNAL_CURSOR_OUTPUT_KEY_SET = new Set<string>(Object.values(PHASE_CURSOR_OUTPUT_KEYS));

// ─── Cadre Snapshot Derivation Helpers ───────────────────────────────────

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

/** Derive sorted completed phase numbers (0–8) from the top-level Cadre snapshot. */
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

/** Derive the next phase pointer from the top-level Cadre snapshot. */
export function deriveCurrentPhase(flowCheckpoint: unknown): number {
  const completed = deriveCompletedPhases(flowCheckpoint);
  if (completed.length === 0) return 0;
  return completed[completed.length - 1]! + 1;
}

/** Derive whether Phase 3a (migration-planner + adjudicator) completed. */
export function derivePhase3aComplete(flowCheckpoint: unknown): boolean {
  if (!isFlowCheckpointSnapshot(flowCheckpoint)) return false;
  const completedNodes = completedTopLevelNodes(flowCheckpoint);
  return completedNodes.has(PHASE3A_EXECUTION_NODE)
    || completedNodes.has('migration-planning')
    || completedNodes.has(PHASE_BOUNDARY_NODE_IDS[3]!);
}

/** Derive whether Phase 3b (target-repo scaffold) completed. */
export function deriveScaffoldComplete(flowCheckpoint: unknown): boolean {
  if (!isFlowCheckpointSnapshot(flowCheckpoint)) return false;
  const completedNodes = completedTopLevelNodes(flowCheckpoint);
  return completedNodes.has(SCAFFOLD_EXECUTION_NODE)
    || completedNodes.has('migration-planning')
    || completedNodes.has(PHASE_BOUNDARY_NODE_IDS[3]!);
}

/** Derive per-task Phase 4 substep state from the nested Phase 4 Cadre snapshot. */
export function derivePhase4Cursor(phase4FlowCheckpoint: unknown): Phase4Cursor {
  const tasks: Record<string, Phase4TaskSubstepState> = {};
  if (!isFlowCheckpointSnapshot(phase4FlowCheckpoint)) return { tasks };

  const completedIds = phase4FlowCheckpoint.completedExecutionIds.filter(
    (id): id is string => typeof id === 'string',
  );
  const completedSet = new Set(completedIds);

  const ensureTask = (taskId: string): Phase4TaskSubstepState => {
    return (tasks[taskId] ??= { completedSubsteps: [] });
  };

  for (const id of completedIds) {
    const segments = id.split('/');
    if (segments.length < 2) continue;
    const substep = segments[segments.length - 1]!;
    const taskId = segments[segments.length - 2]!;
    if (!taskId || !PHASE4_SUBSTEP_SET.has(substep)) continue;
    const typedSubstep = substep as Phase4TaskSubstep;
    const entry = ensureTask(taskId);
    if (!entry.completedSubsteps.includes(typedSubstep)) {
      entry.completedSubsteps.push(typedSubstep);
    }
    entry.lastSuccessfulStep = typedSubstep;
    entry.executionIds ??= {};
    entry.executionIds[typedSubstep] = id;
  }

  const rawMeta = phase4FlowCheckpoint.outputs?.[PHASE4_TASKS_OUTPUT_KEY];
  if (rawMeta && typeof rawMeta === 'object') {
    for (const [taskId, meta] of Object.entries(rawMeta as Record<string, Phase4TaskMetadata>)) {
      if (!meta || typeof meta !== 'object') continue;
      const entry = ensureTask(taskId);
      if (meta.scopeExecutionPrefix !== undefined) {
        entry.scopeExecutionPrefix = meta.scopeExecutionPrefix;
      }
      if (meta.startedAtMs !== undefined) {
        entry.startedAtMs = meta.startedAtMs;
      }
      if (meta.executionIds && typeof meta.executionIds === 'object') {
        for (const [substep, execId] of Object.entries(meta.executionIds)) {
          if (typeof execId !== 'string' || !completedSet.has(execId)) continue;
          if (!PHASE4_SUBSTEP_SET.has(substep)) continue;
          const typedSubstep = substep as Phase4TaskSubstep;
          if (!entry.completedSubsteps.includes(typedSubstep)) {
            entry.completedSubsteps.push(typedSubstep);
          }
          entry.lastSuccessfulStep = typedSubstep;
          entry.executionIds ??= {};
          entry.executionIds[typedSubstep] = execId;
        }
      }
    }
  }

  return { tasks };
}

/** Derive all active phase cursors (Phases 4–7) from the Cadre flow snapshots. */
export function derivePhaseCursors(
  flowCheckpoint: unknown,
  phase4FlowCheckpoint: unknown,
): PhaseCursorMap {
  const cursors: PhaseCursorMap = {};

  const phase4 = derivePhase4Cursor(phase4FlowCheckpoint);
  if (Object.keys(phase4.tasks).length > 0) {
    cursors['4'] = phase4;
  }

  if (isFlowCheckpointSnapshot(flowCheckpoint) && flowCheckpoint.outputs && typeof flowCheckpoint.outputs === 'object') {
    const outputs = flowCheckpoint.outputs;
    const raw5 = outputs[PHASE_CURSOR_OUTPUT_KEYS['5']];
    if (raw5 && typeof raw5 === 'object') {
      const c5 = raw5 as Phase5Cursor;
      cursors['5'] = {
        ...c5,
        iteration: c5.iteration ?? 0,
        fixIndex: c5.fixIndex ?? 0,
      };
    }
    const raw6 = outputs[PHASE_CURSOR_OUTPUT_KEYS['6']];
    if (raw6 && typeof raw6 === 'object') {
      const c6 = raw6 as Phase6Cursor;
      cursors['6'] = {
        ...c6,
        completedAgents: [...(c6.completedAgents ?? [])],
        completedSuites: [...(c6.completedSuites ?? [])],
      };
    }
    const raw7 = outputs[PHASE_CURSOR_OUTPUT_KEYS['7']];
    if (raw7 && typeof raw7 === 'object') {
      const c7 = raw7 as Phase7Cursor;
      cursors['7'] = {
        ...c7,
        iteration: c7.iteration ?? 0,
        issueIndex: c7.issueIndex ?? 0,
      };
    }
  }

  return cursors;
}

/** Extract internal Phase 5–7 cursor outputs from a top-level Cadre snapshot. */
export function extractInternalCursorOutputs(outputs: unknown): Record<string, unknown> {
  if (!outputs || typeof outputs !== 'object') return {};
  const extracted: Record<string, unknown> = {};
  for (const key of INTERNAL_CURSOR_OUTPUT_KEY_SET) {
    if (key in (outputs as Record<string, unknown>)) {
      extracted[key] = (outputs as Record<string, unknown>)[key];
    }
  }
  return extracted;
}

/** Return a shallow copy of top-level outputs without internal cursor keys. */
export function stripInternalCursorOutputs(
  outputs: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!outputs || typeof outputs !== 'object') return {};
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(outputs)) {
    if (!INTERNAL_CURSOR_OUTPUT_KEY_SET.has(key)) cleaned[key] = value;
  }
  return cleaned;
}

/** Preserve Phase 3 mid-step execution IDs across Cadre saves when `migration-planning` is still in flight. */
export function mergePhase3SubstepExecutionIds(
  incoming: readonly string[],
  previous: readonly string[] | undefined,
  flowId: string,
): string[] {
  const result = [...incoming];
  if (!previous || previous.length === 0) return result;
  const incomingSet = new Set(result);
  if (incomingSet.has(`${flowId}/migration-planning`)) return result;
  for (const substepNode of [PHASE3A_EXECUTION_NODE, SCAFFOLD_EXECUTION_NODE]) {
    const fullId = `${flowId}/${substepNode}`;
    if (previous.includes(fullId) && !incomingSet.has(fullId)) {
      result.push(fullId);
      incomingSet.add(fullId);
    }
  }
  return result;
}

/** Extract Phase 4 per-task scheduling metadata from a Phase 4 snapshot's outputs. */
export function extractPhase4TasksOutput(
  outputs: unknown,
): Record<string, Phase4TaskMetadata> | undefined {
  if (!outputs || typeof outputs !== 'object') return undefined;
  const raw = (outputs as Record<string, unknown>)[PHASE4_TASKS_OUTPUT_KEY];
  if (!raw || typeof raw !== 'object') return undefined;
  return raw as Record<string, Phase4TaskMetadata>;
}

/** Return a shallow copy of Phase 4 outputs without internal task metadata. */
export function stripPhase4InternalOutputs(
  outputs: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!outputs || typeof outputs !== 'object') return {};
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(outputs)) {
    if (key !== PHASE4_TASKS_OUTPUT_KEY) cleaned[key] = value;
  }
  return cleaned;
}

/** Preserve synthetic Phase 4 task completion execution IDs across Cadre saves. */
export function mergePhase4CompletionIds(
  incoming: readonly string[],
  previous: readonly string[] | undefined,
  tasksMeta: Record<string, Phase4TaskMetadata> | undefined,
): string[] {
  const result = [...incoming];
  if (!previous || previous.length === 0 || !tasksMeta) return result;
  const prevSet = new Set(previous);
  const incomingSet = new Set(result);
  for (const meta of Object.values(tasksMeta)) {
    const completeId = meta?.executionIds?.complete;
    if (typeof completeId === 'string' && prevSet.has(completeId) && !incomingSet.has(completeId)) {
      result.push(completeId);
      incomingSet.add(completeId);
    }
  }
  return result;
}

function buildSyntheticSubstepExecutionId(
  flowId: string,
  scopeExecutionPrefix: string | undefined,
  taskId: string,
  substep: Phase4TaskSubstep,
): string {
  if (scopeExecutionPrefix) {
    if (scopeExecutionPrefix.endsWith(`/${taskId}/`) || scopeExecutionPrefix === `${taskId}/`) {
      return `${scopeExecutionPrefix}${substep}`;
    }
    const normalized = scopeExecutionPrefix.endsWith('/') ? scopeExecutionPrefix : `${scopeExecutionPrefix}/`;
    return `${normalized}${taskId}/${substep}`;
  }
  return `${flowId || 'phase-4'}/${taskId}/${substep}`;
}

function ensurePhase4TasksMetadata(snapshot: SerialisableFlowSnapshot): Record<string, Phase4TaskMetadata> {
  snapshot.outputs ??= {};
  const existing = snapshot.outputs[PHASE4_TASKS_OUTPUT_KEY];
  if (existing && typeof existing === 'object') {
    return existing as Record<string, Phase4TaskMetadata>;
  }
  const created: Record<string, Phase4TaskMetadata> = {};
  snapshot.outputs[PHASE4_TASKS_OUTPUT_KEY] = created;
  return created;
}

function filterPhase4TasksMetadata(
  outputs: Record<string, unknown> | undefined,
  predicate: (taskId: string) => boolean,
): Record<string, Phase4TaskMetadata> {
  const existing = extractPhase4TasksOutput(outputs);
  if (!existing) return {};
  const retained: Record<string, Phase4TaskMetadata> = {};
  for (const [taskId, meta] of Object.entries(existing)) {
    if (predicate(taskId)) retained[taskId] = meta;
  }
  return retained;
}

function attachDerivedViews(state: PersistedCheckpointState): CheckpointState {
  const raw = state as unknown as Record<string, unknown>;
  delete raw.completedPhases;
  delete raw.currentPhase;
  delete raw.phase3aComplete;
  delete raw.scaffoldComplete;
  delete raw.phaseCursors;
  delete raw.completedPhase2Groups;

  Object.defineProperties(state, {
    completedPhases: {
      get(this: PersistedCheckpointState) {
        return deriveCompletedPhases(this.__flowCheckpoint);
      },
      enumerable: false,
      configurable: true,
    },
    currentPhase: {
      get(this: PersistedCheckpointState) {
        return deriveCurrentPhase(this.__flowCheckpoint);
      },
      enumerable: false,
      configurable: true,
    },
    phase3aComplete: {
      get(this: PersistedCheckpointState) {
        return derivePhase3aComplete(this.__flowCheckpoint);
      },
      enumerable: false,
      configurable: true,
    },
    scaffoldComplete: {
      get(this: PersistedCheckpointState) {
        return deriveScaffoldComplete(this.__flowCheckpoint);
      },
      enumerable: false,
      configurable: true,
    },
    phaseCursors: {
      get(this: PersistedCheckpointState) {
        return derivePhaseCursors(this.__flowCheckpoint, this.__phase4FlowCheckpoint);
      },
      enumerable: false,
      configurable: true,
    },
  });

  return state as CheckpointState;
}

function toPersistedState(state: PersistedCheckpointState): PersistedCheckpointState {
  const persisted: PersistedCheckpointState = {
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
  if (state.terminalExhaustion !== undefined) persisted.terminalExhaustion = state.terminalExhaustion;
  if (state.adjudicationWaivers !== undefined) persisted.adjudicationWaivers = state.adjudicationWaivers;
  if (state.adjudicationEvents !== undefined) persisted.adjudicationEvents = state.adjudicationEvents;
  if (state.__flowCheckpoint !== undefined) persisted.__flowCheckpoint = state.__flowCheckpoint;
  if (state.__phase4FlowCheckpoint !== undefined) persisted.__phase4FlowCheckpoint = state.__phase4FlowCheckpoint;
  if (state.invalidatedFromPhase !== undefined) persisted.invalidatedFromPhase = state.invalidatedFromPhase;
  return persisted;
}

export class CheckpointManager {
  private state: CheckpointState | null = null;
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
    options: { fresh?: boolean; reuseKb?: boolean; readOnly?: boolean } = {},
  ): Promise<CheckpointState> {
    if (options.readOnly) {
      const stored = await this.readStoredState();
      this.state = stored ?? this.buildInitialState(projectName);
      return this.state;
    }

    await ensureDir(this.stateDir);

    if (options.fresh) {
      const previousState = options.reuseKb ? await this.readStoredState() : undefined;
      this.logger.info('Fresh start requested (resume=false) — ignoring prior checkpoint state');
      this.state = this.buildInitialState(projectName);
      if (previousState?.phase0Fingerprint) {
        this.state.phase0Fingerprint = previousState.phase0Fingerprint;
        this.logger.info('Preserved prior KB fingerprint for validated reuse');
      }
      await this.save(this.state);
      await this.syncBackupToCurrent();
      return this.state;
    }

    const checkpointToRead = await this.resolveCheckpointReadPath();
    const backupToRead = await this.resolveBackupReadPath();

    if (checkpointToRead) {
      try {
        const loaded = await readJson<PersistedCheckpointState>(checkpointToRead);
        this.state = this.hydrateLoadedState(loaded);
        this.prepareForResume(this.state);
        this.state.resumeCount += 1;
        this.logger.info(`Loaded checkpoint: Phase ${this.state.currentPhase}, ${this.state.completedTasks.length} tasks completed, resume #${this.state.resumeCount}`);
        await this.save(this.state);
        return this.state;
      } catch (err) {
        this.logger.warn(`Failed to read checkpoint, trying backup: ${(err as Error).message}`);
        if (backupToRead) {
          try {
            const loaded = await readJson<PersistedCheckpointState>(backupToRead);
            this.state = this.hydrateLoadedState(loaded);
            this.prepareForResume(this.state);
            this.state.resumeCount += 1;
            this.logger.info(`Loaded backup checkpoint: Phase ${this.state.currentPhase}`);
            await this.save(this.state);
            return this.state;
          } catch {
            this.logger.error('Backup checkpoint also corrupted, creating fresh state');
          }
        }
      }
    }

    // Create initial state
    this.state = this.buildInitialState(projectName);
    await this.save(this.state);
    return this.state;
  }

  /**
   * Inspect the persisted checkpoint without preparing it for resume, updating
   * manager state, creating directories, rotating backups, or writing bytes.
   */
  async peek(): Promise<CheckpointState | undefined> {
    return this.readStoredState();
  }

  /** Get current state (throws if not loaded) */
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

  /** Derived Phase 3a completion flag from `__flowCheckpoint`. */
  isPhase3aComplete(): boolean {
    return derivePhase3aComplete(this.getState().__flowCheckpoint);
  }

  /** Derived Phase 3b scaffold completion flag from `__flowCheckpoint`. */
  isScaffoldComplete(): boolean {
    return deriveScaffoldComplete(this.getState().__flowCheckpoint);
  }

  /** Derived per-phase cursor with clean defaults when no cursor is recorded. */
  getPhaseCursor(phase: '4'): Phase4Cursor;
  getPhaseCursor(phase: '5'): Phase5Cursor;
  getPhaseCursor(phase: '6'): { completedAgents: string[]; completedSuites: string[]; lastSuccessfulStep?: string };
  getPhaseCursor(phase: '7'): Phase7Cursor;
  getPhaseCursor(phase: keyof PhaseCursorMap): Phase4Cursor | Phase5Cursor | Phase6Cursor | Phase7Cursor {
    const cursors = derivePhaseCursors(this.getState().__flowCheckpoint, this.getState().__phase4FlowCheckpoint);
    switch (phase) {
      case '4':
        return cursors['4'] ?? { tasks: {} };
      case '5':
        return {
          iteration: 0,
          fixIndex: 0,
          hadUnresolvedFixes: false,
          ...(cursors['5'] ?? {}),
        };
      case '6':
        return {
          ...(cursors['6'] ?? {}),
          completedAgents: [...(cursors['6']?.completedAgents ?? [])],
          completedSuites: [...(cursors['6']?.completedSuites ?? [])],
        };
      case '7':
        return {
          iteration: 0,
          issueIndex: 0,
          ...(cursors['7'] ?? {}),
        };
    }
  }

  /** Persist a Phase 5, 6, or 7 cursor inside `__flowCheckpoint.outputs`. */
  async setPhaseCursor(phase: '5', cursor: Phase5Cursor): Promise<void>;
  async setPhaseCursor(phase: '6', cursor: Phase6Cursor): Promise<void>;
  async setPhaseCursor(phase: '7', cursor: Phase7Cursor): Promise<void>;
  async setPhaseCursor(
    phase: '5' | '6' | '7',
    cursor: Phase5Cursor | Phase6Cursor | Phase7Cursor,
  ): Promise<void> {
    const state = this.getState();
    const snapshot = this.ensureFlowSnapshot(state);
    snapshot.outputs ??= {};
    snapshot.outputs[PHASE_CURSOR_OUTPUT_KEYS[phase]] = cursor;
    snapshot.updatedAt = new Date().toISOString();
    await this.save(state);
  }

  /** Derive a single Phase 4 task's substep state from `__phase4FlowCheckpoint`. */
  getPhase4TaskState(taskId: string): Phase4TaskSubstepState {
    const cursor = derivePhase4Cursor(this.getState().__phase4FlowCheckpoint);
    return cursor.tasks[taskId] ?? { completedSubsteps: [] };
  }

  /** Register a task's scheduling scope prefix inside `__phase4FlowCheckpoint`. */
  registerPhase4TaskScope(taskId: string, scopeExecutionPrefix: string): void {
    const state = this.getState();
    const snapshot = this.ensurePhase4FlowSnapshot(state);
    const tasksMeta = ensurePhase4TasksMetadata(snapshot);
    const meta = (tasksMeta[taskId] ??= {});
    meta.scopeExecutionPrefix = scopeExecutionPrefix;
  }

  /** Record the start timestamp for a Phase 4 task attempt inside `__phase4FlowCheckpoint`. */
  async markPhase4TaskStarted(taskId: string): Promise<void> {
    const state = this.getState();
    const snapshot = this.ensurePhase4FlowSnapshot(state);
    const tasksMeta = ensurePhase4TasksMetadata(snapshot);
    const meta = (tasksMeta[taskId] ??= {});
    meta.startedAtMs = Date.now();
    snapshot.updatedAt = new Date().toISOString();
    await this.save(state);
  }

  /** Record a completed Phase 4 task substep inside `__phase4FlowCheckpoint`. */
  async markPhase4Substep(
    taskId: string,
    substep: Phase4TaskSubstep,
    executionId?: string,
  ): Promise<void> {
    const state = this.getState();
    const snapshot = this.ensurePhase4FlowSnapshot(state);
    const tasksMeta = ensurePhase4TasksMetadata(snapshot);
    const meta = (tasksMeta[taskId] ??= {});
    const resolvedExecutionId = executionId ?? buildSyntheticSubstepExecutionId(
      snapshot.flowId,
      meta.scopeExecutionPrefix,
      taskId,
      substep,
    );
    if (!snapshot.completedExecutionIds.includes(resolvedExecutionId)) {
      snapshot.completedExecutionIds.push(resolvedExecutionId);
    }
    meta.executionIds ??= {};
    meta.executionIds[substep] = resolvedExecutionId;
    snapshot.updatedAt = new Date().toISOString();
    await this.save(state);
  }

  /** Atomically write checkpoint (backup old, write to .tmp then rename) */
  async save(state: CheckpointState): Promise<void> {
    this.state = attachDerivedViews(state);
    this.state.lastCheckpoint = new Date().toISOString();

    // Backup current checkpoint before overwriting
    if (await fileExists(this.checkpointPath)) {
      try {
        const existing = await readFile(this.checkpointPath, 'utf-8');
        await atomicWrite(this.backupPath, existing);
      } catch {
        // Backup failed — continue anyway
      }
    }

    await writeJson(this.checkpointPath, toPersistedState(this.state));
    this.logger.debug('Checkpoint saved');
  }

  /** Mark a phase as complete in `__flowCheckpoint` and checkpoint. */
  async completePhase(phase: number, outputPath: string): Promise<void> {
    const state = this.getState();
    const boundaryNode = PHASE_BOUNDARY_NODE_IDS[phase];
    if (boundaryNode) {
      const snapshot = this.ensureFlowSnapshot(state);
      const executionId = `${snapshot.flowId}/${boundaryNode}`;
      if (!snapshot.completedExecutionIds.includes(executionId)) {
        snapshot.completedExecutionIds.push(executionId);
      }
      snapshot.updatedAt = new Date().toISOString();
    }
    state.phaseOutputs[phase] = outputPath;
    state.currentTask = null;
    this.logger.event({ type: 'checkpoint-saved', phase });
    await this.save(state);
  }

  /** Mark a task as complete and checkpoint. */
  async completeTask(taskId: string, durationMs?: number, executionId?: string): Promise<void> {
    await this.completeTasks([{ taskId, durationMs, executionId }]);
  }

  /** Atomically mark a scheduling scope's tasks complete. */
  async completeTasks(
    tasks: Array<{ taskId: string; durationMs?: number; executionId?: string }>,
  ): Promise<void> {
    const state = this.getState();
    const snapshot = this.ensurePhase4FlowSnapshot(state);
    const tasksMeta = ensurePhase4TasksMetadata(snapshot);

    for (const { taskId, durationMs, executionId } of tasks) {
      const newlyCompleted = !state.completedTasks.includes(taskId);
      if (newlyCompleted) {
        state.completedTasks.push(taskId);
        if (durationMs !== undefined) state.completedTaskDurationsMs.push(durationMs);
      }
      state.failedTasks = state.failedTasks.filter(f => f.taskId !== taskId);
      state.blockedTasks = state.blockedTasks.filter(id => id !== taskId);

      const meta = (tasksMeta[taskId] ??= {});
      const resolvedExecutionId = executionId ?? buildSyntheticSubstepExecutionId(
        snapshot.flowId,
        meta.scopeExecutionPrefix,
        taskId,
        'complete',
      );
      if (!snapshot.completedExecutionIds.includes(resolvedExecutionId)) {
        snapshot.completedExecutionIds.push(resolvedExecutionId);
      }
      meta.executionIds ??= {};
      meta.executionIds.complete = resolvedExecutionId;
    }
    snapshot.updatedAt = new Date().toISOString();
    state.currentTask = null;
    await this.save(state);
  }

  /** Remove a task from failedTasks (e.g. after a retry succeeds). */
  async clearFailedTask(taskId: string): Promise<void> {
    const state = this.getState();
    const before = state.failedTasks.length;
    state.failedTasks = state.failedTasks.filter(f => f.taskId !== taskId);
    if (state.failedTasks.length < before) {
      await this.save(state);
    }
  }

  /** Record a task failure */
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

  /** Persist an adjudication waiver for future fingerprint reuse checks. */
  async recordAdjudicationWaiver(waiver: Omit<AdjudicationWaiverRecord, 'createdAt'> & { createdAt?: string }): Promise<void> {
    const state = this.getState();
    state.adjudicationWaivers ??= [];
    state.adjudicationWaivers.push({
      ...waiver,
      createdAt: waiver.createdAt ?? new Date().toISOString(),
    });
    await this.save(state);
  }

  /** Append an auditable adjudication event. */
  async appendAdjudicationEvent(event: Omit<AdjudicationEventRecord, 'createdAt'> & { createdAt?: string }): Promise<void> {
    const state = this.getState();
    state.adjudicationEvents ??= [];
    state.adjudicationEvents.push({
      ...event,
      createdAt: event.createdAt ?? new Date().toISOString(),
    });
    await this.save(state);
  }

  /** Block a task (max retries exceeded) */
  async blockTask(taskId: string): Promise<void> {
    const state = this.getState();
    if (!state.blockedTasks.includes(taskId)) {
      state.blockedTasks.push(taskId);
    }
    await this.save(state);
  }

  /** Set current task being worked on */
  async setCurrentTask(taskId: string): Promise<void> {
    const state = this.getState();
    state.currentTask = taskId;
    await this.save(state);
  }

  /** Persist terminal exhaustion metadata for fail-fast Phase 4 exits. */
  async setTerminalExhaustion(terminalExhaustion: TerminalExhaustionState): Promise<void> {
    const state = this.getState();
    state.terminalExhaustion = terminalExhaustion;
    await this.save(state);
  }

  /**
   * Mark Phase 3 migration strategy (migration-planner) as complete in `__flowCheckpoint`.
   * Subsequent resumes will skip re-running the migration-planner.
   */
  async completePhase3a(): Promise<void> {
    const state = this.getState();
    const snapshot = this.ensureFlowSnapshot(state);
    const executionId = `${snapshot.flowId}/${PHASE3A_EXECUTION_NODE}`;
    if (!snapshot.completedExecutionIds.includes(executionId)) {
      snapshot.completedExecutionIds.push(executionId);
    }
    snapshot.updatedAt = new Date().toISOString();
    await this.save(state);
  }

  /**
   * Mark the target-repo scaffold as generated in `__flowCheckpoint`.
   * Subsequent resumes will skip re-running scaffold generation.
   */
  async completeScaffold(): Promise<void> {
    const state = this.getState();
    const snapshot = this.ensureFlowSnapshot(state);
    const executionId = `${snapshot.flowId}/${SCAFFOLD_EXECUTION_NODE}`;
    if (!snapshot.completedExecutionIds.includes(executionId)) {
      snapshot.completedExecutionIds.push(executionId);
    }
    snapshot.updatedAt = new Date().toISOString();
    await this.save(state);
  }

  /** Determine what phase/task to resume from */
  getResumePoint(): { phase: number; taskId: string | null } {
    const state = this.getState();
    return { phase: state.currentPhase, taskId: state.currentTask };
  }

  /**
   * Reset all checkpoint state from `fromPhase` onward, preserving earlier phases.
   * Used by `--from-phase N` to restart from a fixed phase boundary.
   *
   * @param fromPhase  The phase number to restart from (0-8).
   * @param nodeIdToPhase  Maps flow node IDs to phase numbers (returns -1 for unknown).
   *
   * Requires that all phases 0..fromPhase-1 are already completed (or fromPhase === 0).
   * Throws if the prerequisite phases are missing.
   */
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

    // Validate prerequisites against derived completedPhases from __flowCheckpoint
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

    for (const key of Object.keys(state.phaseOutputs)) {
      if (Number(key) >= fromPhase) {
        delete state.phaseOutputs[Number(key)];
      }
    }

    if (fromPhase <= 4) {
      state.completedTasks = [];
      state.failedTasks = [];
      state.blockedTasks = [];
      state.completedTaskDurationsMs = [];
      state.terminalExhaustion = undefined;
      state.adjudicationWaivers = [];
      state.adjudicationEvents = [];
      state.__phase4FlowCheckpoint = undefined;
    }

    // Explicit reset starts a new accounting window. Per-agent totals cannot
    // be safely partitioned by phase, so reset all aggregate accounting.
    state.tokenUsage = { total: 0, byPhase: {}, byAgent: {} };
    state.metricsCount = 0;
    state.cumulativeDurationMs = 0;

    // Filter the top-level Cadre snapshot — all derived views (completedPhases,
    // currentPhase, phase3aComplete, scaffoldComplete, phaseCursors 5-7)
    // immediately reflect the rolled-back snapshot.
    if (state.__flowCheckpoint && typeof state.__flowCheckpoint === 'object') {
      filterFlowCheckpointFromPhase(
        state.__flowCheckpoint as unknown as Record<string, unknown>,
        fromPhase,
        nodeIdToPhase,
      );
    }

    this.logger.info(`Reset checkpoint from phase ${fromPhase} onward — preserving phases [${state.completedPhases.join(', ')}]`);
    await this.save(state);
    await this.syncBackupToCurrent();
  }

  /** Invalidate executable phase state in the Cadre snapshots after a target rollback. */
  async invalidateExecutionFromPhase(
    fromPhase: number,
    nodeIdToPhase: (id: string) => number = defaultNodeIdToPhase,
  ): Promise<void> {
    const state = this.getState();
    state.invalidatedFromPhase = Math.min(state.invalidatedFromPhase ?? fromPhase, fromPhase);
    for (const key of Object.keys(state.phaseOutputs)) {
      if (Number(key) >= fromPhase) delete state.phaseOutputs[Number(key)];
    }
    if (fromPhase <= 4) {
      state.completedTasks = [];
      state.failedTasks = [];
      state.blockedTasks = [];
      state.completedTaskDurationsMs = [];
      state.__phase4FlowCheckpoint = undefined;
    }

    if (state.__flowCheckpoint && typeof state.__flowCheckpoint === 'object') {
      filterFlowCheckpointFromPhase(
        state.__flowCheckpoint as unknown as Record<string, unknown>,
        fromPhase,
        nodeIdToPhase,
      );
    }
    await this.save(state);
  }

  async invalidatePhase4Tasks(
    taskIds: readonly string[],
    nodeIdToPhase: (id: string) => number = defaultNodeIdToPhase,
  ): Promise<void> {
    if (taskIds.length === 0) {
      await this.invalidateExecutionFromPhase(4, nodeIdToPhase);
      return;
    }
    const state = this.getState();
    const affected = new Set(taskIds);
    const derivedPhase4 = derivePhase4Cursor(state.__phase4FlowCheckpoint);
    const prefixes = taskIds.flatMap(taskId => {
      const taskState = derivedPhase4.tasks[taskId];
      return taskState?.scopeExecutionPrefix ? [taskState.scopeExecutionPrefix] : [];
    });
    const exactIds = new Set(
      taskIds.flatMap(taskId =>
        Object.values(derivedPhase4.tasks[taskId]?.executionIds ?? {})
          .filter((id): id is string => typeof id === 'string'),
      ),
    );

    state.completedTasks = state.completedTasks.filter(taskId => !affected.has(taskId));
    state.failedTasks = state.failedTasks.filter(task => !affected.has(task.taskId));
    state.blockedTasks = state.blockedTasks.filter(taskId => !affected.has(taskId));

    if (isFlowCheckpointSnapshot(state.__phase4FlowCheckpoint)) {
      const snapshot = state.__phase4FlowCheckpoint;
      const shouldRemove = (id: string): boolean =>
        exactIds.has(id) || prefixes.some(prefix => id.startsWith(prefix));
      snapshot.completedExecutionIds = snapshot.completedExecutionIds.filter(
        (id): id is string => typeof id === 'string' && !shouldRemove(id),
      );
      if (snapshot.executionOutputs && typeof snapshot.executionOutputs === 'object') {
        for (const id of Object.keys(snapshot.executionOutputs)) {
          if (shouldRemove(id)) delete snapshot.executionOutputs[id];
        }
      }
      const retainedTasks = filterPhase4TasksMetadata(snapshot.outputs, taskId => !affected.has(taskId));
      snapshot.outputs = Object.keys(retainedTasks).length > 0
        ? { [PHASE4_TASKS_OUTPUT_KEY]: retainedTasks }
        : {};
      snapshot.status = 'running';
      snapshot.error = undefined;
    }

    state.invalidatedFromPhase = Math.min(state.invalidatedFromPhase ?? 4, 4);
    if (state.__flowCheckpoint && typeof state.__flowCheckpoint === 'object') {
      filterFlowCheckpointFromPhase(
        state.__flowCheckpoint as unknown as Record<string, unknown>,
        4,
        nodeIdToPhase,
      );
    }
    await this.save(state);
  }

  /** Replace all executable state with the same state shape as a fresh run. */
  async resetAll(projectName = this.getState().projectName): Promise<void> {
    this.state = this.buildInitialState(projectName);
    this.logger.info('Reset all migration state');
    await this.save(this.state);
    await this.syncBackupToCurrent();
  }

  /** Add token usage */
  async addTokenUsage(agent: string, phase: number, tokens: number): Promise<void> {
    const state = this.getState();
    state.tokenUsage.total += tokens;
    state.tokenUsage.byPhase[phase] = (state.tokenUsage.byPhase[phase] ?? 0) + tokens;
    state.tokenUsage.byAgent[agent] = (state.tokenUsage.byAgent[agent] ?? 0) + tokens;
    await this.save(state);
  }

  /** Check if token budget is exceeded */
  isBudgetExceeded(budget?: number): boolean {
    if (budget === undefined) return false;
    return this.getState().tokenUsage.total > budget;
  }

  private ensureFlowSnapshot(state: PersistedCheckpointState): SerialisableFlowSnapshot {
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

  private ensurePhase4FlowSnapshot(state: PersistedCheckpointState): SerialisableFlowSnapshot {
    if (isFlowCheckpointSnapshot(state.__phase4FlowCheckpoint)) {
      state.__phase4FlowCheckpoint.outputs ??= {};
      state.__phase4FlowCheckpoint.executionOutputs ??= {};
      return state.__phase4FlowCheckpoint;
    }
    const now = new Date().toISOString();
    const snapshot: SerialisableFlowSnapshot = {
      flowId: '',
      status: 'running',
      startedAt: state.startedAt || now,
      updatedAt: now,
      completedExecutionIds: [],
      outputs: {},
      executionOutputs: {},
    };
    state.__phase4FlowCheckpoint = snapshot;
    return snapshot;
  }

  private buildInitialState(projectName: string): CheckpointState {
    const now = new Date().toISOString();
    return attachDerivedViews({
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
      terminalExhaustion: undefined,
      adjudicationWaivers: [],
      adjudicationEvents: [],
    });
  }

  /**
   * Prepare checkpoint state for a resume run.
   *
   * Clears transient failure markers so previously-exhausted tasks get fresh
   * retry budgets instead of immediately failing again:
   *
   * 1. **terminalExhaustion** — cleared so the parity-gate loop re-enters
   *    instead of raising TerminalExhaustionError on the same task.
   * 2. **failedTasks** — retry counters reset so code-migrator and
   *    parity-failure-resolver get fresh attempts.
   * 3. **Blocked tasks** — cleared so previously-blocked tasks re-enter the pool.
   * 4. **Phase 4 flow checkpoint** — `completedExecutionIds` and per-task
   *    metadata are filtered to retain only fully-completed tasks.
   * 5. **Flow checkpoint status** — both top-level and Phase 4 subflow
   *    checkpoints are reset from `'failed'` to `'running'` so the Cadre runner
   *    re-enters failed nodes while skipping completed ones.
   */
  private prepareForResume(state: CheckpointState): void {
    // 1. Clear terminal exhaustion so the run doesn't immediately re-fail.
    if (state.terminalExhaustion) {
      this.logger.info(
        `Clearing terminal exhaustion from prior run: ${state.terminalExhaustion.reasonCode}` +
        (state.terminalExhaustion.taskId ? ` (task=${state.terminalExhaustion.taskId})` : ''),
      );
      state.terminalExhaustion = undefined;
    }

    // 2. Reset failed task retry counters so they get fresh attempts.
    if (state.failedTasks.length > 0) {
      this.logger.info(`Resetting retry counters for ${state.failedTasks.length} failed task(s)`);
      state.failedTasks = [];
    }

    // 3. Clear blocked tasks so they re-enter the pool.
    if (state.blockedTasks.length > 0) {
      this.logger.info(`Unblocking ${state.blockedTasks.length} blocked task(s)`);
      state.blockedTasks = [];
    }

    // 4. Filter Phase 4 flow checkpoint to retain only completed tasks.
    this.filterPhase4CompletedExecutionIds(state);

    // 5. Reset flow checkpoint statuses from 'failed' → 'running' so the
    //    Cadre runner re-enters failed nodes while skipping completed ones.
    this.resetFlowCheckpointStatus(state, '__flowCheckpoint');
    this.resetFlowCheckpointStatus(state, '__phase4FlowCheckpoint');
  }

  /**
   * Filter `__phase4FlowCheckpoint` to retain only execution IDs and metadata
   * for tasks listed in `completedTasks`.
   */
  private filterPhase4CompletedExecutionIds(state: CheckpointState): void {
    if (!isFlowCheckpointSnapshot(state.__phase4FlowCheckpoint)) return;

    const snapshot = state.__phase4FlowCheckpoint;
    const completedSet = new Set(state.completedTasks);
    const derivedTasks = derivePhase4Cursor(snapshot).tasks;
    const incompleteEntries = Object.entries(derivedTasks)
      .filter(([taskId]) => !completedSet.has(taskId));

    if (incompleteEntries.length === 0) return;

    const exactIdsToRemove = new Set(
      incompleteEntries.flatMap(([, taskState]) => Object.values(taskState.executionIds ?? {}))
        .filter((id): id is string => typeof id === 'string'),
    );
    const scopePrefixesToRemove = Array.from(new Set(
      incompleteEntries.map(([, taskState]) => taskState.scopeExecutionPrefix)
        .filter((prefix): prefix is string => typeof prefix === 'string' && prefix.length > 0),
    ));

    const hasUntrackedIncompleteState = incompleteEntries.some(([, taskState]) =>
      !taskState.scopeExecutionPrefix && Object.keys(taskState.executionIds ?? {}).length === 0,
    );
    if (hasUntrackedIncompleteState) {
      state.__phase4FlowCheckpoint = undefined;
      this.logger.info('Discarded Phase 4 flow checkpoint with untracked incomplete task state');
      return;
    }

    const shouldRemove = (id: string): boolean =>
      exactIdsToRemove.has(id) || scopePrefixesToRemove.some(prefix => id.startsWith(prefix));
    const beforeCount = snapshot.completedExecutionIds.length;
    const filtered = snapshot.completedExecutionIds.filter(
      (id): id is string => typeof id === 'string' && !shouldRemove(id),
    );
    const removed = beforeCount - filtered.length;

    if (removed > 0) {
      snapshot.completedExecutionIds = filtered;
      if (snapshot.executionOutputs && typeof snapshot.executionOutputs === 'object') {
        for (const key of Object.keys(snapshot.executionOutputs)) {
          if (shouldRemove(key)) delete snapshot.executionOutputs[key];
        }
      }
    }

    const retainedMeta = filterPhase4TasksMetadata(snapshot.outputs, taskId => completedSet.has(taskId));
    if (removed > 0) {
      // Loop/conditional outputs are addressed by local node ID and can retain
      // stale validation data; retain only completed-task metadata.
      snapshot.outputs = Object.keys(retainedMeta).length > 0
        ? { [PHASE4_TASKS_OUTPUT_KEY]: retainedMeta }
        : {};
      snapshot.status = 'running';
      snapshot.error = undefined;
      this.logger.info(
        `Removed ${removed} Phase 4 execution ID(s) for non-completed tasks ` +
        `(keeping ${filtered.length} for ${completedSet.size} completed task(s))`,
      );
    } else if (snapshot.outputs && PHASE4_TASKS_OUTPUT_KEY in snapshot.outputs) {
      if (Object.keys(retainedMeta).length > 0) {
        snapshot.outputs[PHASE4_TASKS_OUTPUT_KEY] = retainedMeta;
      } else {
        delete snapshot.outputs[PHASE4_TASKS_OUTPUT_KEY];
      }
      this.logger.info(`Cleared Phase 4 metadata for ${incompleteEntries.length} non-completed task(s)`);
    }
  }

  /** Reset a stored flow checkpoint's status from 'failed' to 'running', preserving completedExecutionIds. */
  private resetFlowCheckpointStatus(state: CheckpointState, key: '__flowCheckpoint' | '__phase4FlowCheckpoint'): void {
    const fc = state[key];
    if (fc && typeof fc === 'object' && fc.status === 'failed') {
      fc.status = 'running';
      fc.error = undefined;
      this.logger.info(`Reset ${key} status from 'failed' to 'running'`);
    }
  }

  private hydrateLoadedState(state: PersistedCheckpointState): CheckpointState {
    state.completedTasks ??= [];
    state.failedTasks ??= [];
    state.blockedTasks ??= [];
    state.phaseOutputs ??= {};
    state.tokenUsage ??= { total: 0, byPhase: {}, byAgent: {} };
    state.cumulativeDurationMs ??= 0;
    state.completedTaskDurationsMs ??= [];
    state.metricsCount ??= 0;
    state.phase0Fingerprint ??= undefined;
    state.terminalExhaustion ??= undefined;
    state.adjudicationWaivers ??= [];
    state.adjudicationEvents ??= [];
    state.invalidatedFromPhase ??= undefined;
    return attachDerivedViews(state);
  }

  private async resolveCheckpointReadPath(): Promise<string | undefined> {
    if (await fileExists(this.checkpointPath)) {
      return this.checkpointPath;
    }
    return undefined;
  }

  private async resolveBackupReadPath(): Promise<string | undefined> {
    if (await fileExists(this.backupPath)) {
      return this.backupPath;
    }
    return undefined;
  }

  /** Read primary or backup state and attach derived views without writing. */
  private async readStoredState(): Promise<CheckpointState | undefined> {
    const paths = [await this.resolveCheckpointReadPath(), await this.resolveBackupReadPath()]
      .filter((path): path is string => !!path);
    for (const path of paths) {
      try {
        const state = await readJson<PersistedCheckpointState>(path);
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
  const executionPhase = (executionId: string): number => {
    for (const segment of executionId.split('/')) {
      const phase = nodeIdToPhase(segment);
      if (phase >= 0) return phase;
    }
    return -1;
  };
  const completed = Array.isArray(snapshot.completedExecutionIds)
    ? snapshot.completedExecutionIds.filter((id): id is string =>
        typeof id === 'string' && executionPhase(id) < fromPhase)
    : [];
  const retained = new Set(completed);
  snapshot.completedExecutionIds = completed;
  if (snapshot.executionOutputs && typeof snapshot.executionOutputs === 'object') {
    for (const id of Object.keys(snapshot.executionOutputs as Record<string, unknown>)) {
      if (!retained.has(id)) delete (snapshot.executionOutputs as Record<string, unknown>)[id];
    }
  }
  if (snapshot.outputs && typeof snapshot.outputs === 'object') {
    for (const id of Object.keys(snapshot.outputs as Record<string, unknown>)) {
      if (executionPhase(id) >= fromPhase) delete (snapshot.outputs as Record<string, unknown>)[id];
    }
  }
  snapshot.status = 'running';
  snapshot.error = undefined;
}
