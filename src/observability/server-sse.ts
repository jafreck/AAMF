/**
 * Snapshot loading, normalization, filesystem fingerprinting, and SSE
 * fingerprint helpers for `MigrationVisualizerServer`.
 *
 * @module observability/server-sse
 */

import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { WideUnitModeThresholds } from '../analysis/index.js';
import type { FrozenPlan } from '../spec/contracts.js';
import { readJson } from '../util/fs.js';
import type { InspectRunLockOptions } from '../workspace/run-lock.js';
import type { GraphLayoutTelemetry } from './graph-layout.js';
import {
  normalizeSnapshotMetering,
  type ProgressSnapshot,
  type TaskProgressEntry,
  type UnitProgressEntry,
} from './progress.js';
import {
  buildPlanPreviewSnapshot,
  projectRunState,
  type PlanPreviewFile,
  type PlanWideUnitOptions,
} from './run-state-projector.js';

export const WATCH_DEBOUNCE_MS = 50;

export const WATCHED_STATE_REL_PATHS: readonly string[] = [
  'run.db',
  'run.db-wal',
  'progress.json',
  'run.lock',
  'plan',
  join('plan', 'frozen-plan.json'),
  join('plan', 'architecture-proposal.json'),
  join('logs', 'agents'),
  'stage4-diagnostics',
];

export const WATCHED_STATE_DIRS: readonly string[] = [
  '',
  'plan',
  join('logs', 'agents'),
  'stage4-diagnostics',
];

export interface LoadSnapshotOptions extends InspectRunLockOptions {
  /** Configured Stage 4 & Stage 5 convergence round cap (`spec.verification.maxConvergenceRounds`). */
  readonly maxConvergenceRounds?: number;
  readonly wideUnitThresholds?: WideUnitModeThresholds;
  readonly wideUnit?: WideUnitModeThresholds;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

async function statToken(filePath: string, ignoreZeroByte = false): Promise<string> {
  try {
    const info = await stat(filePath, { bigint: true });
    if (ignoreZeroByte && info.size === 0n) return '-';
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return '-';
  }
}

export async function computeStateDirFingerprint(
  stateDir: string,
  activeAgentIds: readonly string[],
): Promise<string> {
  const entries: Array<readonly [path: string, ignoreZeroByte: boolean]> =
    WATCHED_STATE_REL_PATHS.map((rel) => [join(stateDir, rel), rel === 'run.db-wal'] as const);
  if (activeAgentIds.length > 0) {
    const sortedIds = [...new Set(activeAgentIds)].sort();
    for (const id of sortedIds) {
      entries.push([join(stateDir, 'logs', 'agents', `${id}.meta.json`), false]);
    }
  }
  const tokens = await Promise.all(entries.map(([p, ignoreZero]) => statToken(p, ignoreZero)));
  return tokens.join('|');
}

/**
 * Create a clean placeholder snapshot when the visualizer starts before the
 * migration has written its first progress snapshot.
 */
export function createWaitingSnapshot(
  projectName = 'migration',
  now: () => number = () => Date.now(),
): ProgressSnapshot {
  const iso = new Date(now()).toISOString();
  return {
    projectName,
    runId: 'waiting',
    runStatus: 'waiting',
    currentStage: 0,
    stageLabel: 'Waiting for migration run to start',
    startedAt: iso,
    updatedAt: iso,
    wallTimeMs: 0,
    activeWorkers: 0,
    tasksTotal: 0,
    tasksCompleted: 0,
    tasksFailed: 0,
    tasksRunning: 0,
    unitsTotal: 0,
    unitsCertified: 0,
    unitsProvisional: 0,
    effectiveParallelWidth: 0,
    serializationRatio: 0,
    invocations: 0,
    ...normalizeSnapshotMetering({ invocations: 0 }),
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    cacheHitRate: 0,
    costUsd: 0,
    mergeQueueWaitMs: 0,
    rebaseRetries: 0,
    discardedCandidates: 0,
    safePoints: [],
    units: [],
    tasks: [],
  };
}

/**
 * Normalize a `ProgressSnapshot` loaded from disk, filling in any missing
 * dependency or metadata fields from `FrozenPlan` when available.
 */
export function normalizeSnapshotWithPlan(
  raw: ProgressSnapshot,
  plan?: FrozenPlan,
): ProgressSnapshot {
  const planUnits = new Map(plan?.units.map((u) => [u.id, u]) ?? []);
  const planTasks = new Map(plan?.tasks.map((t) => [t.id, t]) ?? []);

  const units: UnitProgressEntry[] = (raw.units ?? []).map((u) => {
    const pu = planUnits.get(u.unitId);
    const targetPath = u.targetPath ?? pu?.targetPath;
    return {
      unitId: u.unitId,
      name: u.name || pu?.name || u.unitId,
      ...(targetPath !== undefined ? { targetPath } : {}),
      dependsOn:
        Array.isArray(u.dependsOn) && u.dependsOn.length > 0
          ? [...u.dependsOn]
          : [...(pu?.dependsOn ?? [])],
      status: u.status,
      totalTasks: u.totalTasks,
      completedTasks: u.completedTasks,
    };
  });

  const tasks: TaskProgressEntry[] = (raw.tasks ?? []).map((t) => {
    const pt = planTasks.get(t.taskId);
    const difficulty = t.difficulty ?? pt?.difficulty;
    const estimatedLines = t.estimatedLines ?? pt?.estimatedLines;
    const ownedPaths = t.ownedPaths ?? pt?.ownedPaths;
    return {
      taskId: t.taskId,
      unitId: t.unitId,
      name: t.name || pt?.name || t.taskId,
      dependsOn:
        Array.isArray(t.dependsOn) && t.dependsOn.length > 0
          ? [...t.dependsOn]
          : [...(pt?.dependsOn ?? [])],
      ...(difficulty !== undefined ? { difficulty } : {}),
      ...(estimatedLines !== undefined ? { estimatedLines } : {}),
      ...(ownedPaths?.length ? { ownedPaths } : {}),
      status: t.status,
      ...(t.wipCompleted !== undefined ? { wipCompleted: t.wipCompleted } : {}),
      ...(t.lastError !== undefined ? { lastError: t.lastError } : {}),
    };
  });

  const unitsProvisional =
    raw.unitsProvisional ?? units.filter((u) => u.status === 'provisional').length;

  return {
    ...raw,
    ...normalizeSnapshotMetering(raw),
    unitsProvisional,
    units,
    tasks,
  };
}

/**
 * Load a pre-migration visualization snapshot directly from a `frozen-plan.json`
 * or `architecture-proposal.json` file so operators can inspect the full plan
 * before starting Stage 3 execution.
 */
export async function loadSnapshotFromPlanFile(
  planPath: string,
  projectName = 'migration',
  wideUnitThresholds?: PlanWideUnitOptions,
): Promise<ProgressSnapshot> {
  const resolvedPath = resolve(planPath);
  const raw = await readJson<PlanPreviewFile>(resolvedPath);
  return buildPlanPreviewSnapshot(raw, projectName, undefined, wideUnitThresholds);
}

/**
 * Load the latest authoritative `ProgressSnapshot` from an AAMF state directory
 * via `projectRunState` (strictly read-only).
 */
export async function loadSnapshotFromStateDir(
  stateDir: string,
  fallbackProjectName = 'migration',
  options: LoadSnapshotOptions = {},
): Promise<ProgressSnapshot | undefined> {
  return projectRunState(stateDir, {
    ...options,
    fallbackProjectName,
  });
}

/**
 * Best-effort cross-platform browser launcher for `aamf visualize --open`.
 */
export function openVisualizerInBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  spawnFn: typeof spawn = spawn,
): boolean {
  try {
    const [cmd, args]: [string, string[]] =
      platform === 'darwin'
        ? ['open', [url]]
        : platform === 'win32'
          ? ['cmd', ['/c', 'start', '', url]]
          : ['xdg-open', [url]];
    const child = spawnFn(cmd, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function buildTelemetryFromSnapshot(
  snapshot: ProgressSnapshot,
): GraphLayoutTelemetry | undefined {
  if (!snapshot.taskTelemetry && !snapshot.unitTelemetry) return undefined;
  return {
    ...(snapshot.taskTelemetry !== undefined ? { tasks: snapshot.taskTelemetry } : {}),
    ...(snapshot.unitTelemetry !== undefined ? { units: snapshot.unitTelemetry } : {}),
  };
}

export function computeSnapshotFingerprint(
  snapshot: ProgressSnapshot,
  topologyHash: string,
): string {
  const {
    updatedAt: _updatedAt,
    wallTimeMs: _wallTimeMs,
    activeWallTimeMs: _activeWallTimeMs,
    calendarSpanMs: _calendarSpanMs,
    pausedTimeMs: _pausedTimeMs,
    stage4,
    stage5,
    activeAgents,
    sessions,
    stages,
    unitTelemetry,
    taskTelemetry,
    ...rest
  } = snapshot;

  const runningTaskIds = new Set(
    snapshot.tasks.filter((t) => t.status === 'running').map((t) => t.taskId),
  );
  const activeUnitIds = new Set(
    snapshot.units.filter((u) => u.status === 'in-progress').map((u) => u.unitId),
  );

  const stripVolatileConvergence = (view: ProgressSnapshot['stage4']) => {
    if (!view) return undefined;
    const { elapsedMs: _e, activeElapsedMs: _ae, calendarElapsedMs: _ce, ...vRest } = view;
    return vRest;
  };
  const stableStage4 = stripVolatileConvergence(stage4);
  const stableStage5 = stripVolatileConvergence(stage5);

  const stableAgents = activeAgents?.map(({ elapsedMs: _em, ...aRest }) => aRest);
  const stableSessions = sessions?.map(({ durationMs: _dm, ...sRest }) => sRest);
  const stableStages = stages?.map(({ activeDurationMs: _ad, substeps, ...stRest }) => ({
    ...stRest,
    substeps: substeps.map((sub) =>
      sub.status === 'running'
        ? { kind: sub.kind, label: sub.label, status: sub.status, count: sub.count }
        : sub,
    ),
  }));

  const stableUnitTelemetry = unitTelemetry
    ? Object.fromEntries(
        Object.entries(unitTelemetry).map(([uid, tel]) => {
          if (activeUnitIds.has(uid) || tel.activePhase !== undefined) {
            const { activeWallMs: _aw, ...tRest } = tel;
            return [uid, tRest];
          }
          return [uid, tel];
        }),
      )
    : undefined;

  const stableTaskTelemetry = taskTelemetry
    ? Object.fromEntries(
        Object.entries(taskTelemetry).map(([tid, tel]) => {
          if (runningTaskIds.has(tid)) {
            const { durationMs: _dm, ...tRest } = tel;
            return [tid, tRest];
          }
          return [tid, tel];
        }),
      )
    : undefined;

  return JSON.stringify({
    topologyHash,
    snapshot: {
      ...rest,
      ...(stableStage4 !== undefined ? { stage4: stableStage4 } : {}),
      ...(stableStage5 !== undefined ? { stage5: stableStage5 } : {}),
      ...(stableAgents !== undefined ? { activeAgents: stableAgents } : {}),
      ...(stableSessions !== undefined ? { sessions: stableSessions } : {}),
      ...(stableStages !== undefined ? { stages: stableStages } : {}),
      ...(stableUnitTelemetry !== undefined ? { unitTelemetry: stableUnitTelemetry } : {}),
      ...(stableTaskTelemetry !== undefined ? { taskTelemetry: stableTaskTelemetry } : {}),
    },
  });
}
