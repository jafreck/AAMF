/**
 * Read-only ledger dataset loading, run-lock liveness resolution, stage
 * inference, and shared projector constants.
 *
 * @module observability/projector/ledger-health
 */

import type { WideUnitModeThresholds } from "../../analysis/index.js";
import type { CompilationUnitSpec, FrozenPlan, ObligationRecord, SafePointRecord } from "../../spec/contracts.js";
import {
  summarizeInvocationCosts,
  type ActivitySpanRow,
  type AttemptRow,
  type CostSummary,
  type GateResultRow,
  type GateResultSummaryRow,
  type InvocationLedgerRow,
  type MergeMetricsSnapshot,
  type RunMetaRow,
  type RecoveryIntent,
  type RunSessionRow,
  type TaskRow,
  type UnitRow,
  type VerificationExecution,
} from "../../workspace/run-ledger.js";
import type { LedgerPage } from '../../workspace/ledger/types.js';
import type { GenerationChange } from '../../workspace/ledger/types.js';
import { readRunLedger, type LedgerAvailability } from "../ledger-availability.js";
import type {
  LedgerDegradation,
  ProgressSnapshot,
  UnitProgressStatus,
} from "../progress-types.js";
import type { projectSessions } from "./session-projection.js";

export const STAGE_META: readonly { readonly stage: number; readonly shortLabel: string; readonly title: string; readonly fullLabel: string }[] = Object.freeze([
  { stage: 0, shortLabel: 'Stage 0', title: 'Index & Baseline', fullLabel: 'Stage 0: Index & Baseline' },
  { stage: 1, shortLabel: 'Stage 1', title: 'Architect & Propose', fullLabel: 'Stage 1: Architect & Propose' },
  { stage: 2, shortLabel: 'Stage 2', title: 'Scaffold & Freeze DAG', fullLabel: 'Stage 2: Scaffold & Freeze DAG' },
  { stage: 3, shortLabel: 'Stage 3', title: 'Unit Build & Certify', fullLabel: 'Stage 3: Unit-Scoped DAG Build & Certification' },
  { stage: 4, shortLabel: 'Stage 4', title: 'Functional & Oracle', fullLabel: 'Stage 4: Functional & Oracle Convergence' },
  { stage: 5, shortLabel: 'Stage 5', title: 'Parity Audit & Finalize', fullLabel: 'Stage 5: Cross-Unit Parity Audit & Finalization' },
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

export interface ProjectRunStateOptions {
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
  readonly revision?: number;
  readonly ownerSessionId?: string;
  readonly currentStage?: number;
  readonly plan?: FrozenPlan;
  readonly proposedUnits?: readonly CompilationUnitSpec[];
  readonly units: readonly UnitRow[];
  readonly tasks: readonly TaskRow[];
  readonly attempts: readonly AttemptRow[];
  readonly safePoints: readonly SafePointRecord[];
  readonly safePointHistory: readonly { readonly id: string; readonly activeLine: boolean; readonly point: SafePointRecord }[];
  readonly recoveries: readonly RecoveryIntent[];
  readonly generations: readonly GenerationChange[];
  readonly invocations: readonly InvocationLedgerRow[];
  readonly invocationPage?: readonly InvocationLedgerRow[];
  readonly cost: CostSummary;
  readonly gates: readonly GateResultSummaryRow[];
  readonly gateDetails: readonly GateResultRow[];
  readonly verifications: readonly VerificationExecution[];
  readonly obligations: readonly ObligationRecord[];
  readonly sessions: readonly RunSessionRow[];
  readonly spans: readonly ActivitySpanRow[];
  readonly cumulativeMerge: MergeMetricsSnapshot;
}


export function roundNum(value: number, decimals = 6): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

export function mapLedgerUnitStatus(status: string, certStatus?: string): UnitProgressStatus {
  if (certStatus === 'provisional' || status === 'provisional') return 'provisional';
  if (certStatus === 'certified' || status === 'certified') return 'certified';
  if (status === 'failed' || status === 'blocked' || certStatus === 'blocked') return 'failed';
  if (status === 'running' || status === 'in-progress') return 'in-progress';
  return 'pending';
}

export function readLedgerDataset(dbPath: string, invocationPage?: LedgerPage): { readonly availability: LedgerAvailability; readonly dataset?: LedgerDataset } {
  const { availability, data } = readRunLedger(dbPath, (ledger, meta) => {
    const invocations = ledger.listInvocations();
    return {
      meta,
      revision: ledger.getRevision()?.revision,
      ownerSessionId: ledger.getOwnerSessionId(),
      currentStage: ledger.getCurrentStage(),
      plan: ledger.getActivePlan(),
      proposedUnits: ledger.getProposedUnits(),
      units: ledger.listUnits(),
      tasks: ledger.listTasks(),
      attempts: ledger.listAttempts(),
      safePoints: ledger.listSafePoints(),
      safePointHistory: ledger.listSafePointHistory(),
      recoveries: ledger.listRecoveries(),
      generations: ledger.listGenerationChanges(),
      invocations,
      invocationPage: invocationPage && ledger.listInvocations({ page: invocationPage }),
      cost: summarizeInvocationCosts(invocations),
      gates: ledger.listGateResultSummaries(),
      gateDetails: ledger.listGateResults(),
      verifications: ledger.listVerifications(),
      obligations: ledger.listObligations(),
      sessions: ledger.listSessions(),
      spans: ledger.listSpans(),
      cumulativeMerge: ledger.getCumulativeMergeMetrics(),
    };
  });
  return { availability, ...(data ? { dataset: data } : {}) };
}

export interface InternalProjectRunStateResult {
  readonly snapshot?: ProgressSnapshot;
  readonly dataset?: LedgerDataset;
  readonly ledger: LedgerAvailability;
  readonly sessionProj?: ReturnType<typeof projectSessions>;
}

/**
 * Project state and report ledger availability explicitly, including failures.
 * Uninitialized ledgers may use other state files; failed ledgers supply no snapshot.
 */
