import { MAX_PHASE } from './phases.js';

/** Top-level Cadre migration flow identifier. */
export const MIGRATION_FLOW_ID = 'aamf-migration';

/** Sub-execution node identifiers recorded under Phase 3 (`migration-planning`). */
export const PHASE3A_EXECUTION_NODE = 'migration-planning/phase-3a';
export const SCAFFOLD_EXECUTION_NODE = 'migration-planning/scaffold';

/**
 * Phase-scoped keys inside `__flowCheckpoint.outputs` that store mid-phase
 * resume cursors for Phases 5–7. Each key begins with a registered phase node
 * ID so `filterFlowCheckpointFromPhase` clears it automatically on reset or
 * rollback.
 */
export const PHASE_CURSOR_OUTPUT_KEYS = {
  '5': 'final-parity-loop/__cursor',
  '6': 'finalization/__cursor',
  '7': 'idiomatic-refactor-pipeline/__cursor',
} as const;

/** Key inside `__phase4FlowCheckpoint.outputs` storing per-task scheduling metadata. */
export const PHASE4_TASKS_OUTPUT_KEY = '__phase4Tasks';

/** Stable node-to-phase metadata shared without importing any flow definition. */
export const NODE_PHASES: Readonly<Record<string, number>> = {
  'kb-index': 0,
  'task-graph-construction': 1,
  'oracle-capture': 1,
  'oracle-capture-run': 1,
  'kb-construction': 2,
  'budget-check-2': 2,
  'migration-planning': 3,
  'budget-check-3': 3,
  'iterative-migration': 4,
  'phase-4-teardown': 4,
  'budget-check-4': 4,
  'final-parity-loop': 5,
  'final-parity-iteration': 5,
  'final-parity-convergence-gate': 5,
  'oracle-verify': 5,
  'oracle-verify-run': 5,
  'e2e-test-plan': 6,
  finalization: 6,
  'e2e-suite-writers': 6,
  'documentation-writer': 6,
  'phase-6-promote': 6,
  'idiomatic-refactor-gate': 7,
  'idiomatic-refactor-pipeline': 7,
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
  'final-parity-convergence-gate',
  'phase-6-promote',
  'idiomatic-refactor-gate',
  'completion',
];

export function nodeIdToPhase(nodeId: string): number {
  return NODE_PHASES[nodeId] ?? -1;
}

export { MAX_PHASE };
