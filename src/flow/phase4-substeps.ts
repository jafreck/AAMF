/** Task-scoped Phase 4 steps persisted for deterministic resume. */
export const PHASE4_TASK_SUBSTEPS = [
  'migrate',
  'format',
  'build',
  'lint',
  'parity',
  'parity-gate',
  'minor-repass',
  'test-writer',
  'test',
  'target-index',
  'complete',
] as const;

export type Phase4TaskSubstep = (typeof PHASE4_TASK_SUBSTEPS)[number];
