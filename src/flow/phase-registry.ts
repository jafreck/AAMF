import { MAX_PHASE } from './phases.js';

/** Top-level Cadre migration flow identifier. */
export const MIGRATION_FLOW_ID = 'aamf-migration';
export const SYNC_EPOCH_FLOW_ID = 'phase-4-sync-epoch';
export const isSyncEpochFlowId = (id: string): boolean =>
  id === SYNC_EPOCH_FLOW_ID || id === `${MIGRATION_FLOW_ID}/iterative-migration/${SYNC_EPOCH_FLOW_ID}`;

/** Stable node-to-phase metadata shared without importing any flow definition. */
export const NODE_PHASES: Readonly<Record<string, number>> = {
  'kb-index': 0,
  'task-graph-construction': 1,
  'oracle-capture': 1,
  'oracle-capture-run': 1,
  'kb-construction': 2,
  'budget-check-2': 2,
  'phase-3-strategy': 3,
  'phase-3-adjudication': 3,
  'phase-3-adjudicate': 3,
  'phase-3-reproject': 3,
  'phase-3-scaffold': 3,
  'phase-3-contracts': 3,
  'phase-3-contracts-run': 3,
  'phase-3-schedule-report': 3,
  'budget-check-3': 3,
  'iterative-migration': 4,
  'budget-check-4': 4,
  'final-parity-entry-gate': 5,
  'final-parity-loop': 5,
  'final-parity-check': 5,
  'final-parity-fix-gate': 5,
  'final-parity-fix-batches': 5,
  'final-parity-convergence-gate': 5,
  'oracle-verify': 5,
  'oracle-verify-run': 5,
  'e2e-test-plan': 6,
  'e2e-suite-batches': 6,
  'documentation-writer': 6,
  'idiomatic-refactor-gate': 7,
  'idiomatic-refactor-loop': 7,
  'idiomatic-review': 7,
  'idiomatic-plan-gate': 7,
  'idiomatic-plan': 7,
  'idiomatic-execute-gate': 7,
  'idiomatic-batches': 7,
  'post-refactor-oracle-verify': 7,
  'post-refactor-oracle-verify-run': 7,
  completion: 8,
};

export const PHASE_NAMES: readonly string[] = [
  'KB Indexing',
  'Task Graph Construction',
  'Knowledge Base Construction',
  'Migration Strategy',
  'Iterative Migration',
  'Final Parity Verification',
  'E2E Testing & Documentation',
  'Idiomatic Refactor',
  'Completion',
];

/** Last top-level node in each numbered phase. */
export const PHASE_BOUNDARY_NODE_IDS: readonly string[] = [
  'kb-index',
  'task-graph-construction',
  'budget-check-2',
  'budget-check-3',
  'budget-check-4',
  'oracle-verify',
  'documentation-writer',
  'idiomatic-refactor-gate',
  'completion',
];

export function nodeIdToPhase(nodeId: string): number {
  return NODE_PHASES[nodeId] ?? -1;
}

export { MAX_PHASE };
