/**
 * Read-only ledger dataset loading and shared projector constants.
 *
 * @module observability/projector/ledger-health
 */

import type { WideUnitModeThresholds } from "../../analysis/index.js";
import type { RunLedger } from '../../workspace/run-ledger.js';
import { readOwnedLedger, type LedgerAvailability } from "../ledger-availability.js";
import type {
  LedgerDegradation,
  ProgressSnapshot,
  UnitProgressStatus,
} from "../progress-types.js";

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

export function projectSafePoints(rows: ReturnType<RunLedger['listSafePointHistory']>) {
  return rows.map(({ point, id, activeLine }) => ({
    id, name: point.name, kind: point.kind, recordedAt: point.createdAt, generation: point.generation,
    commitOid: point.commitOid, treeOid: point.treeOid, activeLine,
  }));
}

export function readLedgerSummary(dbPath: string, bootstrap: boolean) {
  const { availability, data } = readOwnedLedger(dbPath, (ledger, marker) => {
    const meta = ledger.getRunMeta();
    const ownerId = ledger.getOwnerSessionId();
    const owner = ownerId === undefined ? undefined : ledger.getSession(ownerId);
    if (!meta) return { opening: owner && { owner, ...marker } };
    const stage = ledger.getStageRollup(meta.generation);
    const cost = ledger.getCostSummary(false);
    const convergence = (number: 4 | 5) => ({
      summary: ledger.getConvergenceSummary(number, meta.generation, !bootstrap),
      rounds: bootstrap ? undefined : ledger.getConvergenceRounds(number),
    });
    return { dataset: {
      meta,
      revision: marker.revision,
      owner,
      currentStage: ledger.getCurrentStage(),
      plan: ledger.getActivePlan(),
      proposedUnits: ledger.getProposedUnits(),
      units: ledger.listUnits(),
      tasks: ledger.listTasks(),
      activity: ledger.getGraphActivity(meta.generation),
      safePointHistory: bootstrap ? ledger.listSafePointHistory({ page: { offset: 0, limit: 20 }, newest: true }).reverse() : ledger.listSafePointHistory(),
      cost, stage,
      stage4: convergence(4),
      stage5: convergence(5),
      openObligations: ledger.getOpenObligationCounts(),
      obligationItems: bootstrap ? undefined : ledger.listObligations(),
      sessions: ledger.getSessionRollup(bootstrap ? { offset: 0, limit: 20 } : undefined, bootstrap),
      cumulativeMerge: ledger.getCumulativeMergeMetrics(),
    } };
  });
  return { availability, dataset: data?.dataset, opening: data?.opening };
}
