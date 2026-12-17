/**
 * Authoritative, strictly read-only run-state projector for the AAMF migration
 * visualizer.
 *
 * @module observability/run-state-projector
 */

export { UnreadableLedgerError, type LedgerAvailability } from "./ledger-availability.js";
export {
  projectRunState,
  projectRunStateWithAvailability,
} from "./projector/graph-projection.js";
export {
  loadHistoryPayload,
  loadTimelinePayload,
} from "./projector/history-projection.js";
export type {
  ProjectRunStateOptions,
  ProjectRunStateResult,
} from "./projector/ledger-health.js";
export { buildPlanPreviewSnapshot } from "./projector/plan-preview.js";
export type {
  HistoryFailureItem,
  HistoryInvocationItem,
  HistoryPayload,
  PlanPreviewFile,
  PlanWideUnitOptions,
  TimelineBreakdownEntry,
  TimelinePauseGap,
  TimelinePayload,
  TimelineSpanEntry,
  TimelineUnitRow,
} from "./projector/types.js";
