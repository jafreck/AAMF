/**
 * Read-only ledger dataset loading, run-lock liveness resolution, stage
 * inference, and shared projector constants.
 *
 * @module observability/projector/ledger-health
 */

import { join, resolve } from "node:path";
import type { WideUnitModeThresholds } from "../../analysis/index.js";
import type { ObligationRecord, SafePointRecord } from "../../spec/contracts.js";
import { fileExists, readJson } from "../../util/fs.js";
import {
  summarizeInvocationCosts,
  type ActivitySpanRow,
  type AttemptRow,
  type CostSummary,
  type FlowStatusSummary,
  type GateResultSummaryRow,
  type InvocationLedgerRow,
  type MergeMetricsSnapshot,
  type RunMetaRow,
  type RunSessionRow,
  type TaskRow,
  type UnitRow,
} from "../../workspace/run-ledger.js";
import type { InspectRunLockOptions, RunLockInspection } from "../../workspace/run-lock.js";
import { STAGE4_LABEL, STAGE5_LABEL } from "../convergence/progress-types.js";
import { readRunLedger, type LedgerAvailability } from "../ledger-availability.js";
import type {
  ActiveAgentSummary,
  LedgerDegradation,
  ProgressSnapshot,
  RunProcessStatus,
  SafePointSummary,
  TaskProgressEntry,
  UnitProgressEntry,
  UnitProgressStatus,
} from "../progress-types.js";
import type { projectSessions } from "./session-projection.js";

export const PROGRESS_JSON_LOCK_GRACE_MS = 2_000;
export const PROGRESS_JSON_WIP_GRACE_MS = 5_000;
export const RECENT_META_LIMIT = 32;

export const STAGE_META: readonly { readonly stage: number; readonly shortLabel: string; readonly title: string; readonly fullLabel: string }[] = Object.freeze([
  { stage: 0, shortLabel: 'Stage 0', title: 'Index & Baseline', fullLabel: 'Stage 0: Index & Baseline' },
  { stage: 1, shortLabel: 'Stage 1', title: 'Architect & Propose', fullLabel: 'Stage 1: Architect & Propose' },
  { stage: 2, shortLabel: 'Stage 2', title: 'Scaffold & Freeze DAG', fullLabel: 'Stage 2: Scaffold & Freeze DAG' },
  { stage: 3, shortLabel: 'Stage 3', title: 'Unit Build & Certify', fullLabel: 'Stage 3: Unit-Scoped DAG Build & Certification' },
  { stage: 4, shortLabel: 'Stage 4', title: 'Functional & Oracle', fullLabel: STAGE4_LABEL },
  { stage: 5, shortLabel: 'Stage 5', title: 'Parity Audit & Finalize', fullLabel: STAGE5_LABEL },
]);

export const SUBSTEP_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'stage0-index': 'Source Indexing',
  'stage0-oracle': 'Baseline Oracle Capture',
  'stage1-architect': 'Architecture Proposal',
  'stage2-scaffold': 'Workspace Scaffolding',
  'stage2-build': 'Scaffold Build Gate',
  'unit': 'Unit Execution',
  'unit-wip-health': 'WIP Health Checks',
  'unit-gate-det': 'Unit Deterministic Gates',
  'unit-gate-audit': 'Unit Semantic Audit',
  'unit-audit-shard': 'Unit Audit Shards',
  'unit-resolver': 'Unit Resolver',
  'unit-publish': 'Unit Publish',
  'api-evolution': 'API Evolution',
  'stage4-round': 'Oracle Convergence Rounds',
  'stage4-verify': 'Workspace Verification',
  'stage4-diff-audit': 'Diff-Scoped Audit',
  'stage4-resolver': 'Stage 4 Resolver',
  'stage4-merge-resolve': 'Stage 4 Merge Resolution',
  'stage4-wave': 'Parallel Waves',
  'stage4-wave-worker': 'Wave Cluster Workers',
  'stage4-wave-merge': 'Wave 3-Way Merge',
  'stage5-round': 'Audit Convergence Rounds',
  'stage5-verify': 'Cold Certification',
  'stage5-audit': 'Cross-Unit Audit',
  'stage5-audit-shard': 'Cross-Unit Audit Shards',
  'stage5-resolver': 'Stage 5 Resolver',
  'stage5-merge-resolve': 'Stage 5 Merge Resolution',
  'stage5-e2e': 'E2E Verification',
  'stage5-docs': 'Documentation',
});

/** Span kinds that wrap a single LLM agent invocation (excluding container, task, and deterministic spans). */
export const AGENT_SPAN_ROLES: Readonly<Record<string, string>> = Object.freeze({
  'stage1-architect': 'architect',
  'stage2-scaffold': 'scaffolder',
  'unit-audit-shard': 'auditor',
  'unit-resolver': 'resolver',
  'stage4-diff-audit': 'auditor',
  'stage4-resolver': 'resolver',
  'stage4-merge-resolve': 'resolver',
  'stage4-wave-worker': 'resolver',
  'stage5-audit-shard': 'auditor',
  'stage5-resolver': 'resolver',
  'stage5-merge-resolve': 'resolver',
  'stage5-e2e': 'e2e-tester',
  'stage5-docs': 'doc-writer',
});


export interface ProjectRunStateOptions extends InspectRunLockOptions {
  readonly fallbackProjectName?: string;
  readonly maxConvergenceRounds?: number;
  readonly wideUnitThresholds?: WideUnitModeThresholds;
  readonly wideUnit?: WideUnitModeThresholds;
  readonly now?: () => number;
}

export type ProjectRunStateResult =
  | { readonly ledger: Extract<LedgerAvailability, { state: 'absent' | 'ready' }>; readonly snapshot?: ProgressSnapshot; readonly degradation?: never }
  | { readonly ledger: Extract<LedgerAvailability, { state: 'uninitialized' }>; readonly snapshot?: ProgressSnapshot; readonly degradation: LedgerDegradation }
  | { readonly ledger: Extract<LedgerAvailability, { state: 'unreadable' | 'unsupported' }>; readonly snapshot?: never; readonly degradation: LedgerDegradation };


export interface LedgerDataset {
  readonly meta: RunMetaRow;
  readonly units: readonly UnitRow[];
  readonly tasks: readonly TaskRow[];
  readonly attempts: readonly AttemptRow[];
  readonly safePoints: readonly SafePointRecord[];
  readonly invocations: readonly InvocationLedgerRow[];
  readonly cost: CostSummary;
  readonly gates: readonly GateResultSummaryRow[];
  readonly obligations: readonly ObligationRecord[];
  readonly sessions: readonly RunSessionRow[];
  readonly spans: readonly ActivitySpanRow[];
  readonly flow?: FlowStatusSummary;
  readonly cumulativeMerge: MergeMetricsSnapshot;
}


export function roundNum(value: number, decimals = 6): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

export async function readConfiguredWideUnitThresholds(stateDir: string): Promise<WideUnitModeThresholds | undefined> {
  for (const file of [join(stateDir, 'migration.config.json'), resolve(stateDir, '..', 'migration.config.json')]) {
    const raw = await readOptionalJson<{ readonly pipeline?: { readonly wideUnit?: WideUnitModeThresholds } }>(file);
    if (raw?.pipeline?.wideUnit) return raw.pipeline.wideUnit;
  }
  return undefined;
}

export function maxIsoTimestamp(a: string, b?: string): string {
  if (!b) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(tb) && (!Number.isFinite(ta) || tb > ta)) {
    return b;
  }
  return a;
}

export function mapLedgerUnitStatus(status: string, certStatus?: string): UnitProgressStatus {
  if (certStatus === 'provisional' || status === 'provisional') return 'provisional';
  if (certStatus === 'certified' || status === 'certified') return 'certified';
  if (status === 'failed' || status === 'blocked' || certStatus === 'blocked') return 'failed';
  if (status === 'running' || status === 'in-progress') return 'in-progress';
  return 'pending';
}

export function readLedgerDataset(dbPath: string): { readonly availability: LedgerAvailability; readonly dataset?: LedgerDataset } {
  const { availability, data } = readRunLedger(dbPath, (ledger, meta) => {
    const invocations = ledger.listInvocations();
    return {
      meta,
      units: ledger.listUnits(),
      tasks: ledger.listTasks(),
      attempts: ledger.listAttempts(),
      safePoints: ledger.listSafePoints(),
      invocations,
      cost: summarizeInvocationCosts(invocations),
      gates: ledger.listGateResultSummaries(),
      obligations: ledger.listObligations(),
      sessions: ledger.listSessions(),
      spans: ledger.listSpans(),
      flow: ledger.getLatestFlowStatus(meta.generation),
      cumulativeMerge: ledger.getCumulativeMergeMetrics(),
    };
  });
  return { availability, ...(data ? { dataset: data } : {}) };
}

export async function readOptionalJson<T>(filePath: string): Promise<T | undefined> {
  if (!(await fileExists(filePath))) return undefined;
  try {
    return await readJson<T>(filePath);
  } catch {
    return undefined;
  }
}


export function inferStageFromState(params: {
  readonly activeSafePoints: readonly SafePointSummary[];
  readonly hasPlan: boolean;
  readonly hasTaskProgress: boolean;
  readonly maxCurrentGenStage: number;
  readonly activeAgents: readonly ActiveAgentSummary[];
}): { readonly stage: number; readonly label: string } {
  const spNames = new Set(params.activeSafePoints.map((sp) => sp.name));
  const maxActiveAgentStage = params.activeAgents.reduce((m, a) => Math.max(m, a.stage), -1);
  const highestObserved = Math.max(params.maxCurrentGenStage, maxActiveAgentStage);

  if (spNames.has('final') || spNames.has('verified') || highestObserved >= 5) {
    return { stage: 5, label: STAGE_META[5]!.fullLabel };
  }
  if (spNames.has('oracle') || highestObserved === 4) {
    return { stage: 4, label: STAGE_META[4]!.fullLabel };
  }
  if (
    params.hasTaskProgress
    || params.activeSafePoints.some((sp) => sp.kind === 'cut')
    || highestObserved === 3
  ) {
    return { stage: 3, label: STAGE_META[3]!.fullLabel };
  }
  if (spNames.has('skeleton') || params.hasPlan || highestObserved === 2) {
    return { stage: 2, label: STAGE_META[2]!.fullLabel };
  }
  if (spNames.has('plan') || highestObserved === 1) {
    return { stage: 1, label: STAGE_META[1]!.fullLabel };
  }
  return { stage: 0, label: STAGE_META[0]!.fullLabel };
}


function deriveFailureReason(units: readonly UnitProgressEntry[], tasks: readonly TaskProgressEntry[]): string | undefined {
  const failedUnits = units.filter((u) => u.status === 'failed');
  if (failedUnits.length > 0) {
    const ids = failedUnits.slice(0, 4).map((u) => u.unitId).join(', ');
    const extra = failedUnits.length > 4 ? ` (+${failedUnits.length - 4} more)` : '';
    return `Unit${failedUnits.length > 1 ? 's' : ''} blocked/failed: ${ids}${extra}`;
  }
  const failedTasks = tasks.filter((t) => t.status === 'failed');
  if (failedTasks.length > 0) {
    const firstWithError = failedTasks.find((t) => t.lastError);
    if (firstWithError?.lastError) {
      return `Task "${firstWithError.taskId}" failed: ${firstWithError.lastError}`;
    }
    const ids = failedTasks.slice(0, 4).map((t) => t.taskId).join(', ');
    const extra = failedTasks.length > 4 ? ` (+${failedTasks.length - 4} more)` : '';
    return `Task${failedTasks.length > 1 ? 's' : ''} failed: ${ids}${extra}`;
  }
  return undefined;
}


export function resolveRunLivenessStatus(params: {
  readonly lock: RunLockInspection;
  readonly runId: string;
  readonly meta?: RunMetaRow;
  readonly flow?: FlowStatusSummary;
  readonly activeSafePoints: readonly SafePointSummary[];
  readonly units: readonly UnitProgressEntry[];
  readonly tasks: readonly TaskProgressEntry[];
  readonly progressJsonStatus?: RunProcessStatus;
  readonly progressJsonReason?: string;
  readonly baselineUpdatedAt: string;
}): { readonly runStatus: RunProcessStatus; readonly runStatusReason?: string; readonly runPid?: number } {
  const {
    lock,
    runId,
    meta,
    flow,
    activeSafePoints,
    units,
    tasks,
    progressJsonStatus,
    progressJsonReason,
    baselineUpdatedAt,
  } = params;

  if (lock.state === 'active') {
    const pid = typeof lock.metadata.pid === 'number' ? lock.metadata.pid : undefined;
    return {
      runStatus: 'running',
      ...(pid !== undefined ? { runPid: pid } : {}),
    };
  }

  if (runId === 'waiting') return { runStatus: 'waiting' };
  if (runId === 'plan-preview') return { runStatus: 'plan-preview' };

  const baselineMs = Date.parse(baselineUpdatedAt);
  const flowMs = flow ? Date.parse(flow.updatedAt) : Number.NaN;
  const isFlowCurrent =
    flow !== undefined
    && (!Number.isFinite(baselineMs) || (Number.isFinite(flowMs) && flowMs + 5_000 >= baselineMs));

  const hasActiveFinalSafePoint = activeSafePoints.some((sp) => sp.name === 'final');
  const failedReason = deriveFailureReason(units, tasks);

  if (lock.state === 'stale') {
    const pidLabel = typeof lock.metadata.pid === 'number' ? ` (PID ${lock.metadata.pid})` : '';
    const staleMsg = `Migration process${pidLabel} exited unexpectedly (stale run.lock)`;
    if (
      meta?.status === 'failed'
      || (isFlowCurrent && flow?.status === 'failed')
      || progressJsonStatus === 'failed'
    ) {
      return {
        runStatus: 'failed',
        runStatusReason:
          (isFlowCurrent ? flow?.error : undefined)
          ?? progressJsonReason
          ?? failedReason
          ?? staleMsg,
      };
    }
    return { runStatus: 'stopped', runStatusReason: staleMsg };
  }

  if (meta?.status === 'completed' || hasActiveFinalSafePoint || progressJsonStatus === 'completed') {
    return {
      runStatus: 'completed',
      ...(progressJsonReason !== undefined ? { runStatusReason: progressJsonReason } : {}),
    };
  }

  if (
    meta?.status === 'failed'
    || (isFlowCurrent && flow?.status === 'failed')
    || progressJsonStatus === 'failed'
  ) {
    return {
      runStatus: 'failed',
      runStatusReason:
        (isFlowCurrent ? flow?.error : undefined)
        ?? progressJsonReason
        ?? failedReason
        ?? 'Migration exited with failure',
    };
  }

  if (meta?.status === 'cancelled' || (isFlowCurrent && flow?.status === 'cancelled')) {
    return {
      runStatus: 'stopped',
      runStatusReason: progressJsonReason ?? 'Migration run was cancelled',
    };
  }

  if (isFlowCurrent && flow?.status === 'completed') {
    return {
      runStatus: 'stopped',
      runStatusReason: progressJsonReason ?? 'Migration stopped cleanly at configured stage boundary',
    };
  }

  if (failedReason !== undefined) {
    return {
      runStatus: 'failed',
      runStatusReason: progressJsonReason ?? failedReason,
    };
  }

  return {
    runStatus: 'stopped',
    runStatusReason: progressJsonReason ?? 'No active migration process detected (run.lock absent)',
  };
}


export interface InternalProjectRunStateResult {
  readonly snapshot?: ProgressSnapshot;
  readonly dataset?: LedgerDataset;
  readonly ledger: LedgerAvailability;
  readonly lock: RunLockInspection;
  readonly sessionProj?: ReturnType<typeof projectSessions>;
  readonly nowMs: number;
}

/**
 * Project state and report ledger availability explicitly, including failures.
 * Uninitialized ledgers may use other state files; failed ledgers supply no snapshot.
 */
